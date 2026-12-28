import type { FastifyRequest } from 'fastify';
import { ApiError } from '../errors.ts';
import { createKeyResolver } from './cache.ts';
import type { KeyResolver } from './cache.ts';
import { hashApiKey, isWellFormedKey } from './keys.ts';
import type { AuthContext, KeyStore } from './store.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook on every /v1/* request that got past it. */
    auth: AuthContext | undefined;
  }
}

export interface AuthOptions {
  store: KeyStore;
  ttlMs: number;
  negativeTtlMs: number;
  maxEntries: number;
  /** Called for every successful authentication (feeds the batched last_used_at update). */
  touch?: ((keyId: string) => void) | undefined;
  now?: (() => number) | undefined;
}

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;

const UNAUTHENTICATED_HEADERS = { 'www-authenticate': 'Bearer' };

function missingKey(): ApiError {
  return new ApiError(
    401,
    "You didn't provide an API key. Send it as `Authorization: Bearer gk_…`.",
    { headers: UNAUTHENTICATED_HEADERS },
  );
}

// One message for malformed, unknown, revoked and disabled-tenant keys, so a response never
// reveals which case it was.
function invalidKey(): ApiError {
  return new ApiError(401, 'Invalid API key provided.', { headers: UNAUTHENTICATED_HEADERS });
}

/**
 * Builds the tenant-key auth hook. Register it with `addHook('onRequest', …)` inside the plugin
 * scope that holds the /v1/* routes, so it runs for every route there no matter how the router
 * normalised the URL (percent-encoding, absolute-form targets, trailing slashes).
 */
export function createAuth(opts: AuthOptions): {
  resolver: KeyResolver;
  authenticate: (request: FastifyRequest) => Promise<void>;
} {
  const resolver = createKeyResolver({
    store: opts.store,
    ttlMs: opts.ttlMs,
    negativeTtlMs: opts.negativeTtlMs,
    maxEntries: opts.maxEntries,
    ...(opts.now && { now: opts.now }),
  });

  async function authenticate(request: FastifyRequest): Promise<void> {
    const header = request.headers.authorization;
    const token = header === undefined ? undefined : BEARER.exec(header)?.[1];
    if (token === undefined) throw missingKey();
    if (!isWellFormedKey(token)) throw invalidKey();

    let context: AuthContext | undefined;
    try {
      context = await resolver.resolve(hashApiKey(token));
    } catch (err) {
      request.log.error({ err }, 'api key lookup failed');
      throw new ApiError(503, 'Authentication is temporarily unavailable. Retry shortly.', {
        code: 'service_unavailable',
        expose: true,
      });
    }
    if (!context) throw invalidKey();
    request.auth = context;
    opts.touch?.(context.keyId);
  }
  return { resolver, authenticate };
}
