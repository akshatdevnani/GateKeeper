import { detect } from './detectors.ts';
import type { PiiFinding } from './detectors.ts';
import type { PiiSession } from './session.ts';

/**
 * Output leak check: returns PII found in `text`, ignoring values the given session masked
 * (those legitimately reappear after `restore`). Callers should log counts only, never values.
 */
export function scan(text: string, session?: PiiSession): PiiFinding[] {
  const findings = detect(text);
  return session ? findings.filter((f) => !session.issued(f.type, f.value)) : findings;
}

/** Minimal chat message shape; extra fields (role, name, tool_calls…) are preserved. */
export interface MaskableMessage {
  content?: unknown;
}

function textOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const part of content as unknown[]) {
    if (isTextPart(part)) out.push(part.text);
  }
  return out;
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as { type?: unknown }).type === 'text' &&
    typeof (part as { text?: unknown }).text === 'string'
  );
}

/**
 * Masks string content and `text` parts of every message (any role) and returns new messages;
 * the input is not mutated. Placeholder-like literals in any message are reserved first so
 * numbering never collides with them. Images, tool-call arguments and other fields are untouched.
 */
export function maskMessages<M extends MaskableMessage>(
  messages: readonly M[],
  session: PiiSession,
): M[] {
  for (const m of messages) for (const t of textOf(m.content)) session.reserve(t);
  return messages.map((m) => {
    const content = m.content;
    if (typeof content === 'string') return { ...m, content: session.mask(content) };
    if (Array.isArray(content)) {
      const parts = (content as unknown[]).map((part) =>
        isTextPart(part) ? { ...part, text: session.mask(part.text) } : part,
      );
      return { ...m, content: parts };
    }
    return m;
  });
}
