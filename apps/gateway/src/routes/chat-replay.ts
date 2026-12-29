/**
 * Replays a cached answer as a stream: the same response headers as a live stream, the chunks
 * from `toChunks`, then `data: [DONE]`. Time to first content is marked just before the first
 * content chunk is written, so a hit's TTFT is recorded like a live one.
 */
import { randomUUID } from 'node:crypto';
import { createSseWriter, formatData } from '@gatekeeper/sse-proxy';
import type { CacheEntry, ReplayChunk } from '@gatekeeper/semcache';
import { toChunks, toCompletion } from '@gatekeeper/semcache';
import type { PiiSession } from '@gatekeeper/pii-scrub';
import type { FastifyReply } from 'fastify';
import { restoreText } from '../guardrails/output.ts';
import type { RequestTimer } from '../timing.ts';

export interface ReplayContext {
  id: string;
  created: number;
}

export function newReplayContext(): ReplayContext {
  return {
    id: `chatcmpl-${randomUUID().replaceAll('-', '')}`,
    created: Math.floor(Date.now() / 1000),
  };
}

/** The entry with this request's placeholders put back (a hit may hold masked text). */
export function restoreEntry(entry: CacheEntry, session: PiiSession, json = false): CacheEntry {
  return session.isEmpty ? entry : { ...entry, content: restoreText(entry.content, session, json) };
}

export function completionBody(entry: CacheEntry, ctx: ReplayContext): string {
  return JSON.stringify(toCompletion(entry, ctx));
}

/** Writes the whole replay. Rejects with `SseClosedError` when the client is gone. */
export async function sendStreamReplay(
  reply: FastifyReply,
  headers: Record<string, string>,
  entry: CacheEntry,
  ctx: ReplayContext,
  includeUsage: boolean,
  timer: RequestTimer,
): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...headers,
  });
  const writer = createSseWriter(reply.raw);
  const chunks: ReplayChunk[] = toChunks(entry, { ...ctx, includeUsage });
  for (const chunk of chunks) {
    if (chunk.choices[0]?.delta.content) timer.markFirstContent();
    await timer.downstream(() => writer.write(formatData(chunk)));
  }
  await timer.downstream(() => writer.write(formatData('[DONE]')));
  writer.end();
}
