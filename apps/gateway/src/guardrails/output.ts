/**
 * Output guardrails: put masked PII back into what the client receives.
 *
 * Non-stream: `restoreCompletion` rewrites the text fields of every choice's message.
 * Stream: `createStreamRewriter` rewrites content/reasoning deltas through one restorer per
 * choice and field (a placeholder may be split across chunks), holding back only a possible
 * partial placeholder so ordinary text is never delayed. Callers use it only when the session
 * issued placeholders; otherwise upstream bytes are forwarded untouched.
 */
import { createStreamRestorer, scan } from '@gatekeeper/pii-scrub';
import type { PiiSession, StreamRestorer } from '@gatekeeper/pii-scrub';

const TEXT_FIELDS = ['content', 'reasoning', 'reasoning_content'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function restoreStrings(value: unknown, session: PiiSession): unknown {
  if (typeof value === 'string') return session.restore(value);
  if (Array.isArray(value)) return value.map((v) => restoreStrings(v, session));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, restoreStrings(v, session)]),
    );
  }
  return value;
}

/**
 * Restores placeholders in `text`. With `json` set and parseable content, restoration happens on
 * the parsed string values and the result is re-serialised, so a raw value containing quotes or
 * newlines cannot break the JSON. Anything else falls back to plain text restoration.
 */
export function restoreText(text: string, session: PiiSession, json: boolean): string {
  if (session.isEmpty) return text;
  if (json) {
    try {
      return JSON.stringify(restoreStrings(JSON.parse(text), session));
    } catch {
      // not JSON: plain restore below
    }
  }
  return session.restore(text);
}

/** Returns the completion with placeholders restored in each choice's text fields (input untouched). */
export function restoreCompletion(
  completion: Record<string, unknown>,
  session: PiiSession,
  json = false,
): Record<string, unknown> {
  const choices = completion['choices'];
  if (session.isEmpty || !Array.isArray(choices)) return completion;
  return {
    ...completion,
    choices: choices.map((choice: unknown) => {
      if (!isRecord(choice) || !isRecord(choice['message'])) return choice;
      const message: Record<string, unknown> = { ...choice['message'] };
      for (const field of TEXT_FIELDS) {
        const value = message[field];
        if (typeof value === 'string') {
          message[field] = restoreText(value, session, json && field === 'content');
        }
      }
      return { ...choice, message };
    }),
  };
}

/** Counts, per PII type, of values in the output that the session did not issue (never the values). */
export function leakCounts(
  completion: Record<string, unknown>,
  session: PiiSession,
): Record<string, number> {
  const counts: Record<string, number> = {};
  const choices = completion['choices'];
  if (!Array.isArray(choices)) return counts;
  for (const choice of choices as unknown[]) {
    const message = isRecord(choice) ? choice['message'] : undefined;
    const content = isRecord(message) ? message['content'] : undefined;
    if (typeof content !== 'string') continue;
    for (const finding of scan(content, session)) {
      counts[finding.type] = (counts[finding.type] ?? 0) + 1;
    }
  }
  return counts;
}

export interface StreamRewriter {
  /**
   * Rewrites one parsed chunk. Returns the chunk to send, preceded by a synthetic chunk carrying
   * held-back text when this chunk finishes a choice (the held text must precede `finish_reason`).
   */
  rewrite(chunk: Record<string, unknown>): Record<string, unknown>[];
  /** Chunks carrying whatever is still held (stream ended without a finish chunk). */
  flush(): Record<string, unknown>[];
}

export function createStreamRewriter(session: PiiSession): StreamRewriter {
  const restorers = new Map<string, StreamRestorer>();
  let template: Record<string, unknown> | undefined;
  const restorerFor = (index: number, field: string): StreamRestorer => {
    const key = `${index}:${field}`;
    let r = restorers.get(key);
    if (!r) {
      r = createStreamRestorer(session);
      restorers.set(key, r);
    }
    return r;
  };

  /** A chunk shell (same id/model/created) carrying `delta` text for one choice. */
  const carrier = (
    base: Record<string, unknown>,
    index: number,
    delta: Record<string, string>,
  ): Record<string, unknown> => ({
    ...base,
    choices: [{ index, delta, finish_reason: null }],
    usage: undefined,
  });

  const heldFor = (index: number): Record<string, string> => {
    const held: Record<string, string> = {};
    for (const field of TEXT_FIELDS) {
      const r = restorers.get(`${index}:${field}`);
      const text = r?.flush() ?? '';
      if (text.length > 0) held[field] = text;
    }
    return held;
  };

  return {
    rewrite(chunk) {
      const choices = chunk['choices'];
      if (!Array.isArray(choices)) return [chunk];
      template = { ...chunk, choices: undefined, usage: undefined };
      // Held text must come after this chunk's own text and before its finish marker, so a
      // finishing choice with held text is split: text chunk, held-text chunk, finish chunk.
      const held: Record<string, unknown>[] = [];
      const finishing: Record<string, unknown>[] = [];
      const rewritten = choices.map((choice: unknown, position: number) => {
        if (!isRecord(choice)) return choice;
        const index = typeof choice['index'] === 'number' ? choice['index'] : position;
        const out: Record<string, unknown> = { ...choice };
        if (isRecord(choice['delta'])) {
          const delta: Record<string, unknown> = { ...choice['delta'] };
          for (const field of TEXT_FIELDS) {
            const value = delta[field];
            if (typeof value === 'string') delta[field] = restorerFor(index, field).push(value);
          }
          out['delta'] = delta;
        }
        if (typeof choice['finish_reason'] === 'string') {
          const rest = heldFor(index);
          if (Object.keys(rest).length > 0) {
            held.push(carrier(chunk, index, rest));
            finishing.push({ ...out, delta: {} });
            out['finish_reason'] = null;
          }
        }
        return out;
      });
      if (held.length === 0) return [{ ...chunk, choices: rewritten }];
      return [
        { ...chunk, choices: rewritten, usage: undefined },
        ...held,
        { ...chunk, choices: finishing },
      ];
    },
    flush() {
      if (!template) return [];
      const base = template;
      const out: Record<string, unknown>[] = [];
      const indexes = new Set([...restorers.keys()].map((k) => Number(k.split(':')[0])));
      for (const index of indexes) {
        const held = heldFor(index);
        if (Object.keys(held).length > 0) out.push(carrier(base, index, held));
      }
      return out;
    },
  };
}
