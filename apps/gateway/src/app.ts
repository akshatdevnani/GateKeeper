import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from 'fastify';
import { createAuth } from './auth/authenticate.ts';
import { buildCatalogue } from './catalogue.ts';
import type { Config } from './config.ts';
import type { AppDatabase } from './db/database.ts';
import { installErrorHandlers, replyWithError, sendOpenAIError } from './errors.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import type { FetchLike } from './routes/auth.ts';
import { playgroundRoutes } from './routes/playground.ts';
import { statsRoutes } from './routes/stats.ts';
import { createAdminGuard } from './auth/admin-guard.ts';
import { hashApiKey } from './auth/keys.ts';
import { createSessions } from './auth/session.ts';
import { createIpLimiter } from './limits/ip-limiter.ts';
import { chatRoutes } from './routes/chat.ts';
import { embeddingsRoutes } from './routes/embeddings.ts';
import { BreakerRegistry } from './routes/upstream.ts';
import { LatencyTracker } from './latency.ts';
import { createLimits } from './limits/limits.ts';
import { setupCache } from './cache/setup.ts';
import { createInflightTracker } from './usage/inflight.ts';
import type { ChatRouteOptions } from './routes/chat.ts';
import { createReadiness, healthRoutes } from './routes/health.ts';
import type { Readiness } from './routes/health.ts';
import { modelRoutes } from './routes/models.ts';
import { providerHealthRoutes } from './routes/provider-health.ts';

declare module 'fastify' {
  interface FastifyInstance {
    readiness: Readiness;
  }
}

export interface BuildAppOptions {
  /** Key store (and, in production, the pool). Auth is always on; there is no bypass. */
  db: AppDatabase;
  /** Send log lines here instead of stdout (tests). */
  logStream?: Writable;
  /** Tests only: extra headers for upstream requests (e.g. mock fault knobs). */
  upstreamHeaders?: ChatRouteOptions['upstreamHeaders'];
  /** Tests only: replaces `fetch` for GitHub OAuth and Cloudflare Turnstile calls. */
  fetch?: FetchLike;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
// Upper bound on waiting for background cache stores at shutdown.
const CACHE_CLOSE_CAP_MS = 2000;

function buildLoggerOptions(
  config: Config,
  stream: Writable | undefined,
): FastifyServerOptions['logger'] {
  const options = {
    level: config.logLevel,
    redact: [
      'req.headers.authorization',
      'req.headers["x-api-key"]',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
    ],
    serializers: {
      // Headers are only logged at debug/trace; redaction above covers credentials.
      req: (req: FastifyRequest) => ({
        method: req.method,
        // OAuth callbacks carry a one-time code and the state in the query string.
        url: req.url.replace(/([?&](?:code|state)=)[^&]*/g, '$1[redacted]'),
        host: req.host,
        remoteAddress: req.ip,
        ...(config.logLevel === 'debug' || config.logLevel === 'trace'
          ? { headers: req.headers }
          : {}),
      }),
    },
  };
  if (stream) return { ...options, stream };
  if (config.nodeEnv === 'development' && process.stdout.isTTY) {
    return { ...options, transport: { target: 'pino-pretty' } };
  }
  return options;
}

function generateRequestId(req: { headers: IncomingHttpHeaders }): string {
  const incoming = req.headers['x-request-id'];
  return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
    ? incoming
    : randomUUID();
}

export function buildApp(config: Config, opts: BuildAppOptions): FastifyInstance {
  const serverOptions: FastifyServerOptions = {
    logger: buildLoggerOptions(config, opts.logStream),
    bodyLimit: config.bodyLimitBytes,
    trustProxy: config.trustProxyHops > 0 ? (_addr, hop) => hop < config.trustProxyHops : false,
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    genReqId: generateRequestId,
    // The draining hook below replies with an OpenAI-shaped 503 instead.
    return503OnClosing: false,
    frameworkErrors: (error, req, reply) => {
      void reply.header('x-request-id', req.id || generateRequestId(req));
      replyWithError(error, req, reply);
    },
  };
  const app = Fastify(serverOptions);

  app.decorate('readiness', createReadiness());

  // server.close() only closes connections that are idle at that instant. A keep-alive connection
  // whose response (e.g. a stream) finishes during shutdown would otherwise hold close() open until
  // its keep-alive timeout, so close connections as they go idle until the server has closed.
  let idleSweep: NodeJS.Timeout | undefined;
  app.addHook('preClose', (done) => {
    idleSweep = setInterval(() => app.server.closeIdleConnections(), 100);
    idleSweep.unref();
    done();
  });
  app.addHook('onClose', (_instance, done) => {
    clearInterval(idleSweep);
    done();
  });

  app.addHook('onRequest', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?', 1)[0];
    if (!app.readiness.isDraining() || path === '/healthz' || path === '/readyz') return;
    void reply.header('connection', 'close');
    return sendOpenAIError(reply, 503, 'The server is shutting down. Retry shortly.', {
      code: 'service_unavailable',
      expose: true,
    });
  });

  const { db } = opts;
  const { resolver, authenticate } = createAuth({
    store: db.keyStore,
    ttlMs: config.authCacheTtlMs,
    negativeTtlMs: config.authNegativeCacheTtlMs,
    maxEntries: config.authCacheMaxEntries,
    touch: db.touchKey,
  });
  app.decorateRequest('auth', undefined);
  const { pool } = db;
  if (pool) {
    app.readiness.register('postgres', async () => {
      await pool.query('SELECT 1');
    });
  }
  // Redis is deliberately not a readiness check: without it the gateway still serves, limiting
  // per replica (ADR-009). /readyz only reports its state.
  const limits = createLimits({
    redisUrl: config.redisUrl,
    redisCommandTimeoutMs: config.redisCommandTimeoutMs,
    replicas: config.gatewayReplicas,
    log: app.log,
    pool,
  });
  app.decorate('limits', limits);
  app.decorate('prices', db.priceBook);
  app.addHook('onReady', () => limits.ready());
  const inflight = createInflightTracker();
  // onClose hooks run after the server has drained, so in-flight requests finish first. A handler
  // can still be recording its usage after the response ended, hence the explicit drain before the
  // limits (pending reconciles) and the usage writer close (bounded: shutdown has its own deadline).
  // Background cache stores need Redis and Postgres, so they are awaited (briefly) here too.
  let closeCache: () => Promise<void> = () => Promise.resolve();
  app.addHook('onClose', async () => {
    const drained = await inflight.drain(Math.max(1, Math.floor(config.shutdownTimeoutMs / 2)));
    if (!drained) {
      app.log.warn({ inflight: inflight.size() }, 'shutdown: requests still unrecorded; closing');
    }
    await closeCache();
    await limits.close();
    await db.close?.();
  });

  installErrorHandlers(app);
  healthRoutes(app, config.readinessCheckTimeoutMs, () => limits.state());
  const catalogue = buildCatalogue(config);
  const cache = setupCache(config, catalogue, limits, pool, app.log);
  const stopPurge = cache.startPurge();
  closeCache = () => cache.stage.close(CACHE_CLOSE_CAP_MS);
  app.addHook('onClose', (_instance, done) => {
    stopPurge();
    done();
  });
  // In-memory per replica (ADR-013): one breaker per provider and one latency EWMA per model.
  const breakers = new BreakerRegistry(config.breaker, app.log);
  const latency = new LatencyTracker();
  providerHealthRoutes(app, { catalogue, breakers, latency });
  const shared = {
    catalogue,
    config,
    breakers,
    latency,
    usage: db.usageWriter,
    prices: db.priceBook,
    inflight,
    upstreamHeaders: opts.upstreamHeaders,
  };
  // Auth is a hook of this encapsulated scope, not a URL test: it runs for every route
  // registered here, however the router normalised the request target.
  void app.register((v1, _options, done) => {
    v1.addHook('onRequest', authenticate);
    modelRoutes(v1, catalogue);
    chatRoutes(v1, { ...shared, cache: cache.stage });
    embeddingsRoutes(v1, shared);
    done();
  });

  // Dashboard login and operator routes (ADR-044). Cookie features need SESSION_SECRET.
  const secret = config.sessionSecret;
  const sessions =
    secret !== undefined && (config.oauth || config.adminDevLogin !== undefined)
      ? createSessions({ secret, secure: config.nodeEnv === 'production' })
      : undefined;
  if (secret !== undefined && sessions) {
    authRoutes(app, { config, sessions, secret, fetch: opts.fetch });
  }
  const guard =
    config.adminToken !== undefined || sessions
      ? createAdminGuard({
          adminToken: config.adminToken,
          sessions,
          dashboardUrl: config.dashboardUrl,
        })
      : undefined;
  // Demo key and tenant resolution: server-side only (ADR-046).
  const demoKey = config.demoApiKey;
  let warnedNotDemo = false;
  // Only a demo-plan tenant with a debug_trace key may ever be served publicly.
  const resolveDemo =
    demoKey === undefined
      ? undefined
      : async () => {
          try {
            const ctx = await resolver.resolve(hashApiKey(demoKey));
            if (ctx && (ctx.plan !== 'demo' || !ctx.debugTrace)) {
              if (!warnedNotDemo) {
                warnedNotDemo = true;
                app.log.error(
                  'DEMO_API_KEY does not belong to a demo-plan tenant with a debug_trace key; playground and public stats are disabled',
                );
              }
              return undefined;
            }
            return ctx;
          } catch (err) {
            app.log.error({ err }, 'demo key lookup failed');
            return undefined;
          }
        };
  if (pool) {
    if (guard) {
      adminRoutes(app, { pool, guard, evictKeyHash: (hash) => resolver.evictKeyHash(hash) });
    }
    if (guard || resolveDemo) {
      statsRoutes(app, {
        pool,
        guard,
        resolveDemoTenant: resolveDemo && (async () => (await resolveDemo())?.tenantId),
      });
    }
  }

  // Public playground (ADR-046).
  if (secret !== undefined && resolveDemo) {
    playgroundRoutes(app, {
      config,
      secret,
      limiter: createIpLimiter({
        limit: config.playgroundIpRpm,
        redis: () => limits.redis,
        healthy: () => limits.state() === 'ok',
      }),
      resolveDemo,
      registerV1: (scope) => {
        modelRoutes(scope, catalogue);
        chatRoutes(scope, { ...shared, cache: cache.stage });
      },
      fetch: opts.fetch,
    });
  }
  return app;
}
