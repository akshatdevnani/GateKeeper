/**
 * Backpressure-aware SSE writer over a Node Writable (normally an http.ServerResponse).
 * `write()` resolves once the data is accepted: immediately, or after `drain` when the socket
 * buffer was full. It rejects with SseClosedError when the client is gone, which is the
 * signal for a proxy to abort its upstream call.
 */
import type { Writable } from 'node:stream';

export class SseClosedError extends Error {
  constructor() {
    super('SSE client disconnected');
    this.name = 'SseClosedError';
  }
}

/** Formats one `data:` event. Strings are sent verbatim, objects as JSON. */
export function formatData(payload: unknown): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return `data: ${text.replace(/\r\n|\r|\n/g, '\ndata: ')}\n\n`;
}

export interface SseWriter {
  readonly closed: boolean;
  write(text: string): Promise<void>;
  /** Ends the stream; safe to call more than once. */
  end(): void;
}

export function createSseWriter(out: Writable): SseWriter {
  let closed = out.destroyed || out.writableEnded;
  const markClosed = (): void => {
    closed = true;
  };
  out.once('close', markClosed);
  out.once('error', markClosed);

  return {
    get closed() {
      return closed || out.destroyed;
    },
    write(text) {
      if (closed || out.destroyed || out.writableEnded) return Promise.reject(new SseClosedError());
      if (out.write(text)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          out.off('drain', onDrain);
          out.off('close', onClose);
          out.off('error', onClose);
        };
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onClose = (): void => {
          cleanup();
          reject(new SseClosedError());
        };
        out.once('drain', onDrain);
        out.once('close', onClose);
        out.once('error', onClose);
      });
    },
    end() {
      if (!closed && !out.destroyed && !out.writableEnded) out.end();
    },
  };
}
