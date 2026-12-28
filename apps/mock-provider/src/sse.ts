/**
 * SSE writer with pacing and backpressure. Real providers stream tokens over time, and the
 * gateway's abort and backpressure handling can only be tested against a source that is slow
 * and that notices when the client goes away.
 */
import type { ServerResponse } from 'node:http';

export type StreamOutcome = 'done' | 'limit' | 'closed';

/** Resolves after `ms`, or immediately if the response closes first; timers never leak. */
export function sleep(res: ServerResponse, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      res.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    res.once('close', finish);
  });
}

/** Waits for 'drain' (kernel buffer emptied) or for the client to vanish. */
function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      res.off('drain', finish);
      res.off('close', finish);
      resolve();
    };
    res.once('drain', finish);
    res.once('close', finish);
  });
}

export function sseFrame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

/**
 * Writes `frames` as SSE data events, `delayMs` apart (no delay before the first).
 * Stops early with 'closed' if the client disconnects, or 'limit' after `limit` frames
 * (used to simulate a provider dying mid-stream).
 */
export async function writeFrames(
  res: ServerResponse,
  frames: Iterable<unknown>,
  delayMs: number,
  limit: number = Infinity,
): Promise<StreamOutcome> {
  let written = 0;
  for (const frame of frames) {
    if (written >= limit) {
      return (await flushed(res)) === 'closed' ? 'closed' : 'limit';
    }
    if (written > 0) await sleep(res, delayMs);
    if (res.destroyed || res.writableEnded) return 'closed';
    if (!res.write(sseFrame(frame))) await drained(res);
    if (res.destroyed) return 'closed';
    written++;
  }
  // Frames ran out at or before the limit: the caller may still destroy the socket next.
  if (limit !== Infinity && (await flushed(res)) === 'closed') return 'closed';
  return 'done';
}

/** Lets already-written frames reach the socket; settles on close too (the write callback may never fire then). */
function flushed(res: ServerResponse): Promise<'flushed' | 'closed'> {
  return new Promise((resolve) => {
    const settle = (outcome: 'flushed' | 'closed'): void => {
      res.off('close', onClose);
      resolve(outcome);
    };
    const onClose = (): void => settle('closed');
    res.once('close', onClose);
    if (res.destroyed) return settle('closed');
    res.write('', () => settle('flushed'));
  });
}
