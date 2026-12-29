import type { PiiSession } from './session.ts';

export interface StreamRestorer {
  /** Feeds the next text delta; returns the text that is safe to emit now. */
  push(delta: string): string;
  /** Returns whatever is still held back (call once, when the stream ends). */
  flush(): string;
}

/**
 * Restores placeholders in a stream of text deltas. It holds back only a trailing fragment that
 * could still grow into a placeholder this session issued (it starts at a `<`), so ordinary text
 * is emitted immediately and TTFT is unaffected. Use one restorer per output field (content, reasoning).
 */
export function createStreamRestorer(session: PiiSession): StreamRestorer {
  let pending = '';

  const heldFrom = (text: string): number => {
    const placeholders = session.placeholders;
    const windowStart = Math.max(0, text.length - (session.maxPlaceholderLength - 1));
    for (let i = text.indexOf('<', windowStart); i !== -1; i = text.indexOf('<', i + 1)) {
      const tail = text.slice(i);
      if (placeholders.some((p) => p.length > tail.length && p.startsWith(tail))) return i;
    }
    return text.length;
  };

  return {
    push(delta) {
      if (session.isEmpty) return delta;
      const text = pending + delta;
      const cut = heldFrom(text);
      pending = text.slice(cut);
      return session.restore(text.slice(0, cut));
    },
    flush() {
      const rest = pending;
      pending = '';
      return session.restore(rest);
    },
  };
}
