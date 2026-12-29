import { createHash } from 'node:crypto';

/** A parsed chat-completions request body. Fields are validated by the gateway, not here. */
export type ChatBody = Readonly<Record<string, unknown>>;

/** Request fields that never change the answer and therefore never take part in a key. */
const EXCLUDED_FIELDS: readonly string[] = [
  'model',
  'stream',
  'stream_options',
  'user',
  'metadata',
  'store',
  'service_tier',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted recursively and `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const member = value[key];
      if (member === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(member)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return isPlainObject(part) && part['type'] === 'text' && typeof part['text'] === 'string';
}

/**
 * The text of a string content, or of an array with exactly one plain text part. Multi-part
 * arrays are NOT joined: PII masking scans each part separately, so part boundaries change
 * which placeholders are issued and must stay part of the key.
 */
function singleText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const part: unknown = content[0];
  if (!isTextPart(part) || Object.keys(part).length !== 2) return null;
  return part.text;
}

/** A content array with exactly one text part becomes the plain string; anything else is kept. */
export function normalizeMessage(message: unknown): unknown {
  if (!isPlainObject(message)) return message;
  const text = Array.isArray(message['content']) ? singleText(message['content']) : null;
  return text === null ? message : { ...message, content: text };
}

function normalizedBody(body: ChatBody): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!EXCLUDED_FIELDS.includes(key)) out[key] = value;
  }
  if (Array.isArray(out['messages'])) out['messages'] = out['messages'].map(normalizeMessage);
  return out;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface CacheKeyInput {
  tenantId: string;
  /** The resolved public model id (what the gateway will serve), not the alias the client sent. */
  model: string;
  /** The request body with the effective `max_tokens` already filled in. */
  body: ChatBody;
}

/**
 * Exact-cache key: SHA-256 hex of the canonical request. Tenant and model are part of the hash,
 * so entries can never cross tenants. No trimming or lowercasing: a different string is a different prompt.
 */
export function cacheKey(input: CacheKeyInput): string {
  return sha256Hex(
    canonicalJson({ ...normalizedBody(input.body), tenantId: input.tenantId, model: input.model }),
  );
}

/** True for the messages that make up the "context" rather than the question. */
function isContextMessage(message: unknown): boolean {
  return (
    isPlainObject(message) && (message['role'] === 'system' || message['role'] === 'developer')
  );
}

/**
 * Hash of everything except the user message: system prompt, sampling params, `response_format`,
 * `max_tokens`. Two requests with different context must never share a semantic entry.
 */
export function contextHash(body: ChatBody): string {
  const normalized = normalizedBody(body);
  const messages = Array.isArray(normalized['messages']) ? normalized['messages'] : [];
  normalized['messages'] = messages.filter(isContextMessage);
  return sha256Hex(canonicalJson(normalized));
}

/**
 * The text that is embedded for the semantic cache: the single user message's text.
 * Returns null when the request is not single-turn plain text: more than one text part, or any
 * message field besides `role` and `content` (e.g. `name`, which the user-less context hash
 * would otherwise ignore). See `eligibility`.
 */
export function semanticInput(body: ChatBody): string | null {
  const messages: unknown[] = Array.isArray(body['messages']) ? body['messages'] : [];
  if (messages.length === 0) return null;
  const plain = messages.every(
    (m) => isPlainObject(m) && Object.keys(m).every((k) => k === 'role' || k === 'content'),
  );
  if (!plain) return null;
  const rest = messages.filter((m) => !isContextMessage(m));
  if (rest.length !== 1 || messages.length - rest.length > 1) return null;
  if (messages.length > 1 && !isContextMessage(messages[0])) return null;
  const only = rest[0];
  if (!isPlainObject(only) || only['role'] !== 'user') return null;
  const text = singleText(only['content']);
  return text !== null && text.length > 0 ? text : null;
}

/** Whether a message's content is text only (a string, or an array of text parts). */
export function isTextOnly(message: unknown): boolean {
  if (!isPlainObject(message)) return false;
  const content = message['content'];
  return typeof content === 'string' || (Array.isArray(content) && content.every(isTextPart));
}
