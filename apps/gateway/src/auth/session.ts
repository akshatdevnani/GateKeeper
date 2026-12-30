/**
 * Signed cookies for the dashboard session, the OAuth `state` and the playground (ADR-044/046).
 *
 * Value = base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, kind + "." + body)).
 * Stateless: nothing is stored server-side, so a replica restart or a second replica keeps
 * sessions valid; the price is that a session cannot be revoked before `exp` except by rotating
 * SESSION_SECRET (which logs everyone out). `kind` is mixed into the MAC so a cookie of one kind
 * can never be replayed as another.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../errors.ts';

export type CookieKind = 'session' | 'oauth' | 'play';

export interface Signed {
  /** Expiry, epoch seconds. */
  exp: number;
}

const mac = (secret: string, kind: CookieKind, body: string): Buffer =>
  createHmac('sha256', secret).update(`${kind}.${body}`).digest();

export function signValue(
  secret: string,
  kind: CookieKind,
  payload: Record<string, unknown> & Signed,
): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(secret, kind, body).toString('base64url')}`;
}

/** The payload when the signature is valid and not expired; otherwise undefined. */
export function verifyValue<T extends Signed>(
  secret: string,
  kind: CookieKind,
  value: string | undefined,
  nowMs: number,
): T | undefined {
  if (value === undefined) return undefined;
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  const given = Buffer.from(parts[1], 'base64url');
  const expected = mac(secret, kind, parts[0]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (typeof payload !== 'object' || payload === null) return undefined;
    const exp = (payload as { exp?: unknown }).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp * 1000 <= nowMs) return undefined;
    return payload as T;
  } catch {
    return undefined;
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!out.has(name)) out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

export interface CookieOptions {
  maxAgeS: number;
  secure: boolean;
}

export function serializeCookie(name: string, value: string, o: CookieOptions): string {
  return `${name}=${value}; Max-Age=${o.maxAgeS}; Path=/; HttpOnly; SameSite=Lax${o.secure ? '; Secure' : ''}`;
}

export const clearCookie = (name: string, secure: boolean): string =>
  serializeCookie(name, '', { maxAgeS: 0, secure });

/** Appends a Set-Cookie without clobbering ones already on the reply. */
export function addSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader('set-cookie');
  const list = Array.isArray(existing)
    ? existing
    : existing === undefined
      ? []
      : [String(existing)];
  void reply.header('set-cookie', [...list, cookie]);
}

export const SESSION_COOKIE = 'gk_session';
export const SESSION_TTL_S = 8 * 3600;

interface SessionPayload extends Signed {
  login: string;
}

export interface Sessions {
  /** Cookie value for a freshly signed-in user. */
  issue(login: string): string;
  /** The signed-in login, if the request carries a valid, unexpired session cookie. */
  read(request: FastifyRequest): string | undefined;
  setCookie(reply: FastifyReply, login: string): void;
  clear(reply: FastifyReply): void;
}

export function createSessions(opts: {
  secret: string;
  secure: boolean;
  now?: () => number;
}): Sessions {
  const now = opts.now ?? Date.now;
  const issue = (login: string): string =>
    signValue(opts.secret, 'session', {
      login,
      exp: Math.floor(now() / 1000) + SESSION_TTL_S,
    });
  return {
    issue,
    read(request) {
      const value = parseCookies(request.headers.cookie).get(SESSION_COOKIE);
      return verifyValue<SessionPayload>(opts.secret, 'session', value, now())?.login;
    },
    setCookie(reply, login) {
      addSetCookie(
        reply,
        serializeCookie(SESSION_COOKIE, issue(login), {
          maxAgeS: SESSION_TTL_S,
          secure: opts.secure,
        }),
      );
    },
    clear(reply) {
      addSetCookie(reply, clearCookie(SESSION_COOKIE, opts.secure));
    },
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF guard for cookie-authenticated mutations. Browsers cannot send `application/json`
 * cross-site without a CORS preflight (which this server never approves), and a present Origin
 * must be the dashboard's. Without DASHBOARD_URL (local dev) the Origin must match the Host.
 */
export function assertSameSiteMutation(
  request: FastifyRequest,
  dashboardUrl: string | undefined,
  opts: { requireJson: boolean },
): void {
  if (SAFE_METHODS.has(request.method)) return;
  if (opts.requireJson) {
    const type = request.headers['content-type'];
    if (typeof type !== 'string' || !/^application\/json\s*(;|$)/i.test(type)) {
      throw new ApiError(415, 'Send a JSON body with content-type: application/json.', {
        code: 'unsupported_media_type',
      });
    }
  }
  const origin = request.headers.origin;
  if (origin === undefined) return;
  let allowed: string | undefined;
  if (dashboardUrl !== undefined) allowed = new URL(dashboardUrl).origin;
  else if (request.headers.host !== undefined) {
    try {
      const o = new URL(origin);
      if (o.host === request.headers.host) allowed = o.origin;
    } catch {
      allowed = undefined;
    }
  }
  if (origin !== allowed) {
    throw new ApiError(403, 'Cross-origin request rejected.', { code: 'origin_not_allowed' });
  }
}
