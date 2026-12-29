/**
 * Gates between the guardrails and the cache: what may be stored, and whether a stored answer may
 * still be served. Both judge the content the client would actually see (placeholders restored).
 */
import { scan } from '@gatekeeper/pii-scrub';
import type { PiiSession } from '@gatekeeper/pii-scrub';
import type { CacheEntry } from '@gatekeeper/semcache';
import { restoreText } from './output.ts';
import { validateResponseFormat } from './response-format.ts';

export function wantsJson(responseFormat: unknown): boolean {
  if (typeof responseFormat !== 'object' || responseFormat === null) return false;
  const type = (responseFormat as { type?: unknown }).type;
  return type === 'json_object' || type === 'json_schema';
}

function satisfiesFormat(entry: CacheEntry, session: PiiSession, responseFormat: unknown): boolean {
  const content = restoreText(entry.content, session, wantsJson(responseFormat));
  return validateResponseFormat(responseFormat, { choices: [{ message: { content } }] }).ok;
}

/** An entry is stored only if the provider's own text holds no raw PII and fits `response_format`. */
export function entryStorable(
  entry: CacheEntry,
  session: PiiSession,
  responseFormat: unknown,
): boolean {
  if (scan(entry.content, session).length > 0) return false;
  return satisfiesFormat(entry, session, responseFormat);
}

/** A hit is served only if it still satisfies this request's `response_format`. */
export function hitUsable(
  entry: CacheEntry,
  session: PiiSession,
  responseFormat: unknown,
): boolean {
  return satisfiesFormat(entry, session, responseFormat);
}
