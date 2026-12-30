import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  assertSameSiteMutation,
  createSessions,
  parseCookies,
  serializeCookie,
  signValue,
  verifyValue,
} from './session.ts';

const SECRET = 's'.repeat(40);
const NOW = 1_800_000_000_000;
const req = (headers: Record<string, string>, method = 'POST'): FastifyRequest =>
  ({ method, headers }) as unknown as FastifyRequest;

describe('signed values', () => {
  const exp = NOW / 1000 + 60;

  it('round-trips and rejects expiry, tampering, wrong secret and wrong kind', () => {
    const value = signValue(SECRET, 'session', { login: 'ann', exp });
    expect(verifyValue<{ login: string; exp: number }>(SECRET, 'session', value, NOW)?.login).toBe(
      'ann',
    );
    expect(verifyValue(SECRET, 'session', value, NOW + 61_000)).toBeUndefined();
    expect(verifyValue('t'.repeat(40), 'session', value, NOW)).toBeUndefined();
    expect(verifyValue(SECRET, 'play', value, NOW)).toBeUndefined();
    const [body, sig] = value.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ login: 'root', exp })).toString('base64url');
    expect(verifyValue(SECRET, 'session', `${forged}.${sig}`, NOW)).toBeUndefined();
    expect(verifyValue(SECRET, 'session', `${body}.${sig.slice(0, -2)}`, NOW)).toBeUndefined();
    expect(verifyValue(SECRET, 'session', 'garbage', NOW)).toBeUndefined();
    expect(verifyValue(SECRET, 'session', undefined, NOW)).toBeUndefined();
  });

  it('rejects a payload without a numeric exp', () => {
    const value = signValue(SECRET, 'session', { login: 'a' } as unknown as {
      exp: number;
    });
    expect(verifyValue(SECRET, 'session', value, NOW)).toBeUndefined();
  });

  it('sessions expire after their TTL', () => {
    let clock = NOW;
    const sessions = createSessions({ secret: SECRET, secure: false, now: () => clock });
    const cookie = `gk_session=${sessions.issue('ann')}`;
    expect(sessions.read(req({ cookie }))).toBe('ann');
    clock += 8 * 3600 * 1000 + 1000;
    expect(sessions.read(req({ cookie }))).toBeUndefined();
  });
});

describe('cookies', () => {
  it('parses a header and sets the security attributes', () => {
    expect(parseCookies('a=1; b=2').get('b')).toBe('2');
    const lax = serializeCookie('n', 'v', { maxAgeS: 5, secure: false });
    expect(lax).toContain('HttpOnly');
    expect(lax).toContain('SameSite=Lax');
    expect(lax).not.toContain('Secure');
    expect(serializeCookie('n', 'v', { maxAgeS: 5, secure: true })).toContain('; Secure');
  });
});

describe('assertSameSiteMutation', () => {
  const json = { 'content-type': 'application/json' };
  const dash = 'https://dash.example.com/app';

  it('allows safe methods without checks', () => {
    expect(() => assertSameSiteMutation(req({}, 'GET'), dash, { requireJson: true })).not.toThrow();
  });

  it('requires a JSON content type', () => {
    expect(() =>
      assertSameSiteMutation(req({ 'content-type': 'text/plain' }), dash, { requireJson: true }),
    ).toThrow(/application\/json/);
    expect(() => assertSameSiteMutation(req(json), dash, { requireJson: true })).not.toThrow();
  });

  it('rejects a foreign Origin and accepts the dashboard origin or none', () => {
    const check = (headers: Record<string, string>, url?: string) =>
      assertSameSiteMutation(req({ ...json, ...headers }), url, { requireJson: true });
    expect(() => check({ origin: 'https://evil.example' }, dash)).toThrow(/Cross-origin/);
    expect(() => check({ origin: 'https://dash.example.com' }, dash)).not.toThrow();
    expect(() => check({}, dash)).not.toThrow();
    expect(() => check({ origin: 'http://localhost:8080', host: 'localhost:8080' })).not.toThrow();
    expect(() => check({ origin: 'http://evil.test', host: 'localhost:8080' })).toThrow();
  });
});
