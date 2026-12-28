import { createHash, randomBytes } from 'node:crypto';

const KEY_PATTERN = /^gk_[A-Za-z0-9_-]{43}$/;

/** `gk_` + 43 base64url characters (32 random bytes). Shown to the tenant once, never stored. */
export function generateApiKey(): string {
  return `gk_${randomBytes(32).toString('base64url')}`;
}

/**
 * Plain SHA-256 is enough: the keys carry 256 bits of entropy, so brute force is impossible and
 * a slow password hash (bcrypt, argon2) would only add latency to every request.
 */
export function hashApiKey(raw: string): Buffer {
  return createHash('sha256').update(raw).digest();
}

/** First 8 characters of the full key (e.g. `gk_AbCdE`), safe to display and log. */
export function keyPrefix(raw: string): string {
  return raw.slice(0, 8);
}

export function isWellFormedKey(raw: string): boolean {
  return KEY_PATTERN.test(raw);
}
