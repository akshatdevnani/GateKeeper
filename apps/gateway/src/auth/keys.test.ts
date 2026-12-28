import { describe, expect, it } from 'vitest';
import { generateApiKey, hashApiKey, isWellFormedKey, keyPrefix } from './keys.ts';

describe('api keys', () => {
  it('generates gk_ + 43 base64url characters, unique each time', () => {
    const a = generateApiKey();
    expect(a).toMatch(/^gk_[A-Za-z0-9_-]{43}$/);
    expect(isWellFormedKey(a)).toBe(true);
    expect(generateApiKey()).not.toBe(a);
  });

  it('hashes to a stable 32-byte SHA-256 and takes an 8-character prefix', () => {
    const key = generateApiKey();
    expect(hashApiKey(key)).toHaveLength(32);
    expect(hashApiKey(key).equals(hashApiKey(key))).toBe(true);
    expect(hashApiKey(key).equals(hashApiKey(`${key}x`))).toBe(false);
    expect(keyPrefix(key)).toBe(key.slice(0, 8));
    expect(keyPrefix(key)).toHaveLength(8);
  });

  it.each([
    '',
    'gk_',
    `gk_${'a'.repeat(42)}`,
    `gk_${'a'.repeat(44)}`,
    `sk_${'a'.repeat(43)}`,
    `gk_${'a'.repeat(42)}!`,
    ` gk_${'a'.repeat(43)}`,
  ])('rejects malformed key %j', (raw) => {
    expect(isWellFormedKey(raw)).toBe(false);
  });
});
