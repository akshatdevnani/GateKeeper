/**
 * Cache stage of the chat pipeline: decides whether a request may use the exact and/or semantic
 * cache, looks an answer up, and stores a finished answer afterwards.
 *
 * Failure policy: a cache problem is never a request problem. Redis errors are swallowed by
 * `ExactCache`; semantic lookup/insert errors, embedder failures and timeouts are logged here and
 * become a miss. Stores are fire-and-forget (the response never waits for them).
 *
 * Which model a key is built for: lookups use the first routed candidate (`lookupModel`), stores
 * use the model that actually served the answer, so a fallback answer is only ever replayed when
 * that same model would be chosen first again.
 */
import { cacheKey, contextHash, eligibility, semanticInput } from '@gatekeeper/semcache';
import type { CacheEntry, ExactCache, SemanticCache } from '@gatekeeper/semcache';
import type { SemanticReason } from '../trace.ts';
import type { CacheStatus } from '../usage.ts';
import type { Embedder } from './embedder.ts';
import type { Verdict, Verifier } from './verifier.ts';

// The store path embeds again when the lookup embed timed out; it is off the response path.
const BACKGROUND_EMBED_TIMEOUT_MS = 2000;

export interface CacheLogger {
  warn(obj: object, msg: string): void;
}

export interface CacheStageOptions {
  exact?: ExactCache | undefined;
  semantic?: Pick<SemanticCache, 'nearest' | 'insert' | 'recordHit'> | undefined;
  embedder?: Embedder | undefined;
  /** False while Redis is absent or degraded (ADR-009): the exact cache is then skipped. */
  redisHealthy: () => boolean;
  maxTemperature: number;
  threshold: number;
  embedTimeoutMs: number;
  /** Second stage: without one, candidates above the threshold are never served (`no_verifier`). */
  verifier?: Verifier | undefined;
  verifierTimeoutMs: number;
  /** Client-side deadline for the pgvector lookup; on expiry the request goes upstream. */
  lookupTimeoutMs: number;
  log: CacheLogger;
}

export interface CacheRequest {
  tenantId: string;
  /** Public model id of the first routed candidate. */
  lookupModel: string;
  /** The RAW normalised body (not PII-masked) with the effective `max_tokens`. */
  body: Record<string, unknown>;
  noStore: boolean;
  tenantExact: boolean;
  tenantSemantic: boolean;
  /** PII found in the prompt, whether or not masking is on: such prompts never use the semantic cache. */
  piiDetected: boolean;
  /** The masking policy, part of the exact key so entries are never shared across policies. */
  masking: boolean;
}

export interface CacheHit {
  kind: 'hit' | 'semantic';
  entry: CacheEntry;
  /** Cosine similarity of a semantic hit (exact hits have none). */
  similarity?: number;
}

/** What the semantic cache did for a request, for the trace (ADR-047). */
export interface SemanticOutcome {
  result: 'hit' | 'miss' | 'skipped' | 'bypass';
  /** Set whenever `result` is not `hit`. */
  reason?: SemanticReason;
  /** Nearest stored similarity: set on `hit`, `below_threshold` and the verifier reasons. */
  similarity?: number;
  /** The judge's decision, when a candidate was sent to it (ADR-048). */
  verifier?: Verdict;
  verifierMs?: number | undefined;
}

export interface CacheContext {
  status: CacheStatus;
  semantic: SemanticOutcome;
  hit: CacheHit | undefined;
  /** True when a finished answer may be stored (decides whether a stream is accumulated). */
  storable: boolean;
  /** Stores `entry` in every eligible cache, in the background. Never throws, never awaited. */
  store(servedModel: string, entry: CacheEntry): void;
}

export interface CacheStage {
  begin(request: CacheRequest): Promise<CacheContext>;
  /** Stops accepting stores and waits (up to `capMs`) for the ones in flight. */
  close(capMs: number): Promise<void>;
}

export const BYPASS_CONTEXT: CacheContext = {
  status: 'bypass',
  semantic: { result: 'bypass', reason: 'unavailable' },
  hit: undefined,
  storable: false,
  store: () => undefined,
};

export function createCacheStage(options: CacheStageOptions): CacheStage {
  const { exact, semantic, embedder, log } = options;
  const semanticAvailable = semantic !== undefined && embedder !== undefined;
  const jobs = new Set<Promise<void>>();
  let closed = false;

  return {
    async close(capMs) {
      closed = true;
      if (jobs.size === 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...jobs]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, capMs);
        }),
      ]);
      clearTimeout(timer);
    },
    async begin(req) {
      const exactOn = exact !== undefined && options.redisHealthy();
      const elig = eligibility(req.body, {
        maxTemperature: options.maxTemperature,
        tenantExact: exactOn && req.tenantExact,
        tenantSemantic: semanticAvailable && req.tenantSemantic,
        noStore: req.noStore,
        piiDetected: req.piiDetected,
      });
      const useExact = exactOn && elig.exact;
      const useSemantic = semanticAvailable && elig.semantic && !req.piiDetected;
      if (!useExact && !useSemantic) {
        return {
          ...BYPASS_CONTEXT,
          semantic: {
            result: 'bypass',
            reason: req.noStore
              ? 'no_store'
              : !semanticAvailable
                ? 'unavailable'
                : !req.tenantSemantic
                  ? 'tenant_disabled'
                  : req.piiDetected
                    ? 'pii'
                    : 'not_eligible',
          },
        };
      }
      const keyBody = { ...req.body, gk_pii_masking: req.masking };

      let hit: CacheHit | undefined;
      if (useExact) {
        const entry = await exact.get(
          req.tenantId,
          cacheKey({ tenantId: req.tenantId, model: req.lookupModel, body: keyBody }),
        );
        if (entry) hit = { kind: 'hit', entry };
      }

      let semanticOutcome: SemanticOutcome = useSemantic
        ? { result: 'miss', reason: 'no_entry' }
        : {
            result: 'skipped',
            reason: req.piiDetected
              ? 'pii'
              : !semanticAvailable
                ? 'unavailable'
                : !req.tenantSemantic
                  ? 'tenant_disabled'
                  : 'not_eligible',
          };
      if (hit && useSemantic) semanticOutcome = { result: 'skipped', reason: 'exact_hit' };

      const text = useSemantic ? semanticInput(req.body) : null;
      let embedding: number[] | null | undefined;
      const context = useSemantic ? contextHash(req.body) : '';
      if (useSemantic && text === null && !hit) {
        semanticOutcome = { result: 'skipped', reason: 'not_eligible' };
      }
      if (!hit && useSemantic && text !== null) {
        embedding = await embedder.embed(text, options.embedTimeoutMs);
        if (!embedding) semanticOutcome = { result: 'miss', reason: 'embed_failed' };
        else {
          try {
            const found = await withDeadline(
              semantic.nearest({
                tenantId: req.tenantId,
                model: req.lookupModel,
                contextHash: context,
                embeddingModel: embedder.model,
                embedding,
                threshold: options.threshold,
              }),
              options.lookupTimeoutMs,
            );
            if (found?.entry) {
              const candidate = found.entry;
              let verdict: Verdict | undefined;
              let verifierMs: number | undefined;
              if (found.promptText === null) {
                semanticOutcome = {
                  result: 'miss',
                  reason: 'unverifiable',
                  similarity: found.similarity,
                };
              } else if (!options.verifier) {
                semanticOutcome = {
                  result: 'miss',
                  reason: 'no_verifier',
                  similarity: found.similarity,
                };
              } else {
                const started = performance.now();
                verdict = await options.verifier.verify(
                  found.promptText,
                  text,
                  options.verifierTimeoutMs,
                );
                verifierMs = performance.now() - started;
                if (verdict === 'same') {
                  hit = { kind: 'semantic', entry: candidate, similarity: found.similarity };
                  semanticOutcome = { result: 'hit', similarity: found.similarity };
                  void semantic.recordHit(found.id).catch((err: unknown) => {
                    log.warn({ err: errorText(err) }, 'semantic cache hit count failed');
                  });
                } else {
                  semanticOutcome = {
                    result: 'miss',
                    reason: verdict === 'different' ? 'verifier_rejected' : 'verifier_failed',
                    similarity: found.similarity,
                  };
                }
              }
              if (verdict !== undefined) {
                semanticOutcome = { ...semanticOutcome, verifier: verdict, verifierMs };
              }
            } else if (found && !found.aboveThreshold) {
              semanticOutcome = {
                result: 'miss',
                reason: 'below_threshold',
                similarity: found.similarity,
              };
            } else if (found) {
              semanticOutcome = { result: 'miss', reason: 'lookup_failed' };
            }
          } catch (err) {
            semanticOutcome = { result: 'miss', reason: 'lookup_failed' };
            log.warn({ err: errorText(err) }, 'semantic cache lookup failed; treating as a miss');
          }
        }
      }

      return {
        status: hit ? hit.kind : 'miss',
        semantic: semanticOutcome,
        hit,
        storable: true,
        store(servedModel, entry) {
          if (closed) return;
          const job = (async () => {
            if (useExact) {
              await exact.set(
                req.tenantId,
                cacheKey({ tenantId: req.tenantId, model: servedModel, body: keyBody }),
                entry,
              );
            }
            if (useSemantic && text !== null) {
              // The lookup embed may have timed out; try once more here, off the response path.
              embedding ??= await embedder.embed(text, BACKGROUND_EMBED_TIMEOUT_MS);
              if (!embedding) return;
              await semantic.insert({
                tenantId: req.tenantId,
                model: servedModel,
                contextHash: context,
                embeddingModel: embedder.model,
                embedding,
                entry,
                promptText: text,
              });
            }
          })().catch((err: unknown) => {
            log.warn({ err: errorText(err) }, 'cache store failed');
          });
          jobs.add(job);
          void job.finally(() => jobs.delete(job));
        },
      };
    },
  };
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms} ms`));
    }, ms);
  });
  // A lookup that loses the race must not become an unhandled rejection.
  promise.catch(() => undefined);
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
