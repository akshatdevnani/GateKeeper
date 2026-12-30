/**
 * Public playground (ADR-046). Visitors get a short signed cookie after passing Cloudflare
 * Turnstile, then call a prefixed copy of the normal /v1 routes. The demo tenant's key stays on
 * the server: a scope hook resolves it through the normal key resolver and sets `request.auth`, so
 * limits, budgets, guardrails, cache, trace and fault injection behave exactly as for API clients.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors.ts';
import type { Config } from '../config.ts';
import type { AuthContext } from '../auth/store.ts';
import {
  addSetCookie,
  assertSameSiteMutation,
  parseCookies,
  serializeCookie,
  signValue,
  verifyValue,
} from '../auth/session.ts';
import type { Signed } from '../auth/session.ts';
import type { IpLimiter } from '../limits/ip-limiter.ts';
import type { FetchLike } from './auth.ts';

export const PLAYGROUND_COOKIE = 'gk_play';
export const PLAYGROUND_TTL_S = 30 * 60;
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 3000;
// Session creation costs a Cloudflare call; cap it per client IP (best effort behind proxies).
const SESSIONS_PER_MINUTE = 10;

export interface PlaygroundOptions {
  config: Pick<
    Config,
    'nodeEnv' | 'turnstileSecret' | 'dashboardUrl' | 'playgroundIpRpm' | 'demoApiKey'
  >;
  secret: string;
  limiter: IpLimiter;
  /** Resolves the demo key to its tenant context (the normal resolver, with its cache). */
  resolveDemo: () => Promise<AuthContext | undefined>;
  /** Registers the /v1 routes (chat, models) inside the prefixed scope. */
  registerV1: (scope: FastifyInstance) => void;
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
}

// The cookie names a random session, not an IP: behind Vercel → Cloudflare → Render the
// client IP resolves to rotating Vercel egress addresses, so IP binding broke every session.
interface PlayPayload extends Signed {
  sid: string;
}

const sessionBody = z.object({ turnstileToken: z.string().max(2048).optional() });
const siteverify = z.object({ success: z.boolean() });

export function playgroundRoutes(app: FastifyInstance, opts: PlaygroundOptions): void {
  const { config, secret, limiter } = opts;
  const production = config.nodeEnv === 'production';
  const turnstileSecret = config.turnstileSecret;
  if (production && turnstileSecret === undefined) {
    app.log.warn('playground disabled: TURNSTILE_SECRET is required in production');
    return;
  }
  if (turnstileSecret === undefined) {
    app.log.warn(
      'playground: Turnstile verification is SKIPPED (non-production, no TURNSTILE_SECRET)',
    );
  }
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const ipHash = (ip: string): string =>
    createHash('sha256').update(`${secret}|ip|${ip}`).digest('hex').slice(0, 16);

  async function verifyTurnstile(token: string | undefined, ip: string): Promise<void> {
    if (turnstileSecret === undefined) return;
    if (!token) {
      throw new ApiError(403, 'Complete the human check first.', { code: 'turnstile_failed' });
    }
    let ok: boolean;
    try {
      const res = await doFetch(TURNSTILE_URL, {
        method: 'POST',
        body: new URLSearchParams({ secret: turnstileSecret, response: token, remoteip: ip }),
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      });
      ok = res.ok && siteverify.safeParse(await res.json()).data?.success === true;
    } catch {
      throw new ApiError(503, 'The human check is unavailable. Try again shortly.', {
        code: 'service_unavailable',
        expose: true,
      });
    }
    if (!ok) throw new ApiError(403, 'The human check failed.', { code: 'turnstile_failed' });
  }

  app.post('/api/playground/session', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    assertSameSiteMutation(request, config.dashboardUrl, { requireJson: true });
    const ip = request.ip || 'unknown';
    const gate = await limiter.hit('pg-session', ipHash(ip), SESSIONS_PER_MINUTE);
    if (!gate.allowed) throw tooMany(gate.retryAfterS);
    const body = sessionBody.safeParse(request.body ?? {});
    if (!body.success) {
      throw new ApiError(400, 'turnstileToken must be a string.', {
        code: 'invalid_request_body',
        param: 'turnstileToken',
      });
    }
    await verifyTurnstile(body.data.turnstileToken, ip);
    addSetCookie(
      reply,
      serializeCookie(
        PLAYGROUND_COOKIE,
        signValue(secret, 'play', {
          sid: randomBytes(16).toString('base64url'),
          exp: Math.floor(now() / 1000) + PLAYGROUND_TTL_S,
        }),
        { maxAgeS: PLAYGROUND_TTL_S, secure: production },
      ),
    );
    return { ok: true, expires_in: PLAYGROUND_TTL_S };
  });

  void app.register(
    (scope, _options, done) => {
      scope.addHook('onRequest', async (request, reply) => {
        void reply.header('cache-control', 'no-store');
        const play = verifyValue<PlayPayload>(
          secret,
          'play',
          parseCookies(request.headers.cookie).get(PLAYGROUND_COOKIE),
          now(),
        );
        // Cookies from before the switch carry `ip` instead of `sid`: treated as expired.
        if (!play || typeof play.sid !== 'string' || play.sid === '') {
          throw new ApiError(401, 'Playground session missing or expired.', {
            code: 'playground_session_required',
          });
        }
        if (request.method === 'POST') {
          const gate = await limiter.hit('pg-chat', play.sid);
          if (!gate.allowed) throw tooMany(gate.retryAfterS);
        }
        const auth = await opts.resolveDemo();
        if (!auth) {
          throw new ApiError(503, 'The playground is temporarily unavailable.', {
            code: 'service_unavailable',
            expose: true,
          });
        }
        request.auth = auth;
      });
      opts.registerV1(scope);
      done();
    },
    { prefix: '/api/playground' },
  );
}

function tooMany(retryAfterS: number): ApiError {
  return new ApiError(429, 'Too many playground requests from your address. Slow down.', {
    code: 'rate_limit_exceeded',
    headers: { 'retry-after': retryAfterS },
  });
}
