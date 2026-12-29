/**
 * Fake `/v1/embeddings` payloads: deterministic, unit-length vectors seeded from the input text,
 * so the same input always gives the same vector and different inputs differ. Honours
 * `dimensions` (default 768, the gateway's fixed size) and `encoding_format` (float | base64).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const DEFAULT_DIMENSIONS = 768;
const MAX_DIMENSIONS = 4096;

export const embeddingsBodySchema = z.looseObject({
  model: z.string(),
  input: z.union([
    z.string().min(1),
    z.array(z.string().min(1)).min(1),
    z.array(z.number().int()).min(1),
    z.array(z.array(z.number().int()).min(1)).min(1),
  ]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().int().min(1).max(MAX_DIMENSIONS).optional(),
});

export type EmbeddingsBody = z.infer<typeof embeddingsBodySchema>;

function items(input: EmbeddingsBody['input']): string[] {
  if (typeof input === 'string') return [input];
  // A flat number[] is ONE pre-tokenised input; only string[] and number[][] are batches.
  if (input.every((x): x is number => typeof x === 'number')) return [JSON.stringify(input)];
  return (input as Array<string | number[]>).map((x) =>
    typeof x === 'string' ? x : JSON.stringify(x),
  );
}

function vectorFor(text: string, dimensions: number): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < dimensions; block++) {
    const digest = createHash('sha256').update(`${block}:${text}`).digest();
    for (let i = 0; i + 4 <= digest.length && values.length < dimensions; i += 4) {
      values.push(digest.readInt32LE(i) / 2 ** 31);
    }
  }
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0)) || 1;
  return values.map((v) => v / norm);
}

export function buildEmbeddings(body: EmbeddingsBody): Record<string, unknown> {
  const dimensions = body.dimensions ?? DEFAULT_DIMENSIONS;
  const texts = items(body.input);
  const data = texts.map((text, index) => {
    const vector = vectorFor(text, dimensions);
    const embedding =
      body.encoding_format === 'base64'
        ? Buffer.from(new Float32Array(vector).buffer).toString('base64')
        : vector;
    return { object: 'embedding', index, embedding };
  });
  // Rough token count (about 4 characters each), like the chat mock's estimate.
  const tokens = texts.reduce((sum, t) => sum + Math.max(1, Math.ceil(t.length / 4)), 0);
  return {
    object: 'list',
    data,
    model: body.model,
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  };
}
