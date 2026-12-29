/**
 * Embedder for the semantic cache: calls the catalogue's embedding model through its provider
 * adapter directly (no HTTP round trip to ourselves, no rate limiting or usage row: it is an
 * internal call). Every failure, including the timeout, resolves to null so the cache degrades to
 * a miss instead of failing the request. The vector width is fixed at 768 (ADR-011).
 */
import { EMBEDDING_DIMENSIONS } from '@gatekeeper/semcache';
import type { ResolvedModel } from '../catalogue.ts';
import { isRecord, readJsonObject } from '../routes/chat-attempt.ts';

export interface Embedder {
  /** Public id of the embedding model; stored with every row so models never mix. */
  readonly model: string;
  /** The vector for `text`, or null on timeout, provider error or a malformed answer. */
  embed(text: string, timeoutMs: number): Promise<number[] | null>;
}

function vectorOf(json: Record<string, unknown>): number[] | null {
  const data = json['data'];
  const first: unknown = Array.isArray(data) ? data[0] : undefined;
  const embedding = isRecord(first) ? first['embedding'] : undefined;
  if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS) return null;
  return embedding.every((x) => typeof x === 'number' && Number.isFinite(x))
    ? (embedding as number[])
    : null;
}

export function createEmbedder(model: ResolvedModel): Embedder | undefined {
  const call = model.client.embeddings?.bind(model.client);
  if (!call) return undefined;
  return {
    model: model.publicId,
    async embed(text, timeoutMs) {
      try {
        const upstream = await call(
          { model: model.upstreamModel, input: text, dimensions: EMBEDDING_DIMENSIONS },
          { signal: AbortSignal.timeout(timeoutMs), stream: false },
        );
        if (!upstream.ok) return null;
        return vectorOf((await readJsonObject(upstream)).json);
      } catch {
        return null;
      }
    },
  };
}
