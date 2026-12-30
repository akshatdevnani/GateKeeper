/**
 * /api/auth/*: dashboard login (ADR-044). GitHub OAuth web flow, or, in local development only,
 * `ADMIN_DEV_LOGIN` which signs the configured user in without GitHub.
 *
 * Flow: /login -> GitHub (random `state`, also in a short-lived signed cookie) -> /callback checks
 * the state, exchanges the code (5 s timeout), reads the GitHub login, checks the allowlist and
 * sets the signed session cookie, then redirects to the dashboard. Codes, tokens and cookies are
 * never logged.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors.ts';
import type { Config } from '../config.ts';
import {
  addSetCookie,
  assertSameSiteMutation,
  clearCookie,
  parseCookies,
  serializeCookie,
  signValue,
  verifyValue,
} from '../auth/session.ts';
import type { Sessions, Signed } from '../auth/session.ts';

export const OAUTH_STATE_COOKIE = 'gk_oauth_state';
const STATE_TTL_S = 600;
const GITHUB_TIMEOUT_MS = 5000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AuthRouteOptions {
  config: Pick<Config, 'oauth' | 'adminDevLogin' | 'dashboardUrl' | 'nodeEnv'>;
  sessions: Sessions;
  secret: string;
  /** Tests inject a stub GitHub here. */
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
}

const callbackQuery = z.object({ code: z.string().min(1).max(512), state: z.string().min(1) });
const tokenResponse = z.object({ access_token: z.string().min(1) });
const userResponse = z.object({ login: z.string().min(1) });

interface StatePayload extends Signed {
  s: string;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function authRoutes(app: FastifyInstance, opts: AuthRouteOptions): void {
  const { config, sessions, secret } = opts;
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const secure = config.nodeEnv === 'production';
  const home = config.dashboardUrl ?? '/';

  app.addHook('onRequest', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
  });

  app.get('/api/auth/login', async (_request, reply) => {
    if (config.adminDevLogin !== undefined) {
      sessions.setCookie(reply, config.adminDevLogin);
      return reply.redirect(home, 302);
    }
    const oauth = config.oauth;
    if (!oauth) throw new ApiError(404, 'Login is not configured.', { code: 'not_found' });
    const state = randomBytes(16).toString('hex');
    addSetCookie(
      reply,
      serializeCookie(
        OAUTH_STATE_COOKIE,
        signValue(secret, 'oauth', { s: state, exp: Math.floor(now() / 1000) + STATE_TTL_S }),
        { maxAgeS: STATE_TTL_S, secure },
      ),
    );
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', oauth.clientId);
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'false');
    return reply.redirect(url.toString(), 302);
  });

  app.get('/api/auth/callback', async (request, reply) => {
    const oauth = config.oauth;
    if (!oauth) throw new ApiError(404, 'Login is not configured.', { code: 'not_found' });
    const query = callbackQuery.safeParse(request.query);
    const cookieState = verifyValue<StatePayload>(
      secret,
      'oauth',
      parseCookies(request.headers.cookie).get(OAUTH_STATE_COOKIE),
      now(),
    );
    addSetCookie(reply, clearCookie(OAUTH_STATE_COOKIE, secure));
    if (!query.success || !cookieState || !safeEqual(cookieState.s, query.data.state)) {
      throw new ApiError(400, 'Invalid or expired login state. Start the login again.', {
        code: 'invalid_oauth_state',
      });
    }

    let login: string;
    try {
      const tokenRes = await doFetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: oauth.clientId,
          client_secret: oauth.clientSecret,
          code: query.data.code,
        }),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      });
      const token = tokenResponse.safeParse(await tokenRes.json());
      if (!tokenRes.ok || !token.success) {
        throw new ApiError(400, 'GitHub rejected the login code.', { code: 'oauth_code_rejected' });
      }
      const userRes = await doFetch('https://api.github.com/user', {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token.data.access_token}`,
          'user-agent': 'gatekeeper-gateway',
        },
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      });
      const user = userResponse.safeParse(await userRes.json());
      if (!userRes.ok || !user.success) {
        throw new ApiError(502, 'Could not read the GitHub profile.', {
          code: 'oauth_upstream_error',
          expose: true,
        });
      }
      login = user.data.login;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // The error text can embed URLs; log the class only.
      request.log.warn(
        { errName: err instanceof Error ? err.name : 'unknown' },
        'github oauth failed',
      );
      throw new ApiError(502, 'GitHub is unavailable. Try again shortly.', {
        code: 'oauth_upstream_error',
        expose: true,
      });
    }

    if (!oauth.adminLogins.includes(login.toLowerCase())) {
      request.log.warn({ login }, 'oauth login not on the allowlist');
      throw new ApiError(403, 'This GitHub account is not allowed.', {
        code: 'login_not_allowed',
      });
    }
    sessions.setCookie(reply, login);
    return reply.redirect(home, 302);
  });

  app.get('/api/auth/me', (request) => {
    if (!config.oauth && config.adminDevLogin === undefined) {
      throw new ApiError(404, 'Login is not configured.', { code: 'not_found' });
    }
    const login = sessions.read(request);
    if (login === undefined) {
      throw new ApiError(401, 'Not signed in.', { code: 'not_signed_in' });
    }
    return { login };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (!config.oauth && config.adminDevLogin === undefined) {
      throw new ApiError(404, 'Login is not configured.', { code: 'not_found' });
    }
    assertSameSiteMutation(request, config.dashboardUrl, { requireJson: false });
    sessions.clear(reply);
    return { ok: true };
  });
}
