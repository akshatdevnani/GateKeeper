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
  return validVector(embedding);
}

function validVector(embedding: unknown): number[] | null {
  if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS) return null;
  return embedding.every((x) => typeof x === 'number' && Number.isFinite(x))
    ? (embedding as number[])
    : null;
}

export const GEMINI_NATIVE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_TASK_TYPE = 'SEMANTIC_SIMILARITY';

/**
 * Gemini through its native `embedContent` endpoint with `taskType: SEMANTIC_SIMILARITY` (ADR-047).
 * The OpenAI-compatible endpoint cannot pass a task type, and without one paraphrases only score
 * about 0.78 against each other. The model id carries the task type so vectors from the old,
 * untyped space are never compared with these (they are a different vector space).
 */
function createGeminiNativeEmbedder(model: ResolvedModel, baseUrl: string): Embedder {
  const url = `${baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model.upstreamModel)}:embedContent`;
  return {
    model: `${model.publicId}#${GEMINI_TASK_TYPE.toLowerCase()}`,
    async embed(text, timeoutMs) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': model.provider.apiKey },
          body: JSON.stringify({
            content: { parts: [{ text }] },
            taskType: GEMINI_TASK_TYPE,
            outputDimensionality: EMBEDDING_DIMENSIONS,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const json: unknown = await res.json();
        const embedding = isRecord(json) ? json['embedding'] : undefined;
        return validVector(isRecord(embedding) ? embedding['values'] : undefined);
      } catch {
        return null;
      }
    },
  };
}

export function createEmbedder(
  model: ResolvedModel,
  options: { geminiNativeBaseUrl?: string } = {},
): Embedder | undefined {
  if (model.provider.id === 'gemini') {
    return createGeminiNativeEmbedder(model, options.geminiNativeBaseUrl ?? GEMINI_NATIVE_BASE_URL);
  }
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
