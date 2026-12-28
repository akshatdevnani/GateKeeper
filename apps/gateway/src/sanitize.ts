/** Upstream-derived text is untrusted: redact credential-shaped strings before it leaves us. */

export const MAX_UPSTREAM_MESSAGE_CHARS = 500;

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+\S+/gi,
  /sk-[A-Za-z0-9_-]{8,}/g,
  /gsk_[A-Za-z0-9]{8,}/g,
  /gk_[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
];

/** Redacts known secret shapes and the configured provider key, then truncates. */
export function sanitizeUpstreamText(
  text: string,
  apiKey?: string,
  maxChars = MAX_UPSTREAM_MESSAGE_CHARS,
): string {
  let out = text;
  if (apiKey) out = out.split(apiKey).join('[redacted]');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}
