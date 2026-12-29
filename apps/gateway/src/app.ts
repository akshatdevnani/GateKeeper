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
    redact: ['req.headers.authorization', 'req.headers["x-api-key"]'],
    serializers: {
      // Headers are only logged at debug/trace; redaction above covers credentials.
      req: (req: FastifyRequest) => ({
        method: req.method,
        url: req.url,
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
  const app = Fastify({
    logger: buildLoggerOptions(config, opts.logStream),
    bodyLimit: config.bodyLimitBytes,
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    genReqId: generateRequestId,
    // The draining hook below replies with an OpenAI-shaped 503 instead.
    return503OnClosing: false,
    frameworkErrors: (error, req, reply) => {
      void reply.header('x-request-id', req.id || generateRequestId(req));
      replyWithError(error, req, reply);
    },
  });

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
  // Auth is a hook of this encapsulated scope, not a URL test: it runs for every route
  // registered here, however the router normalised the request target.
  void app.register((v1, _options, done) => {
    v1.addHook('onRequest', authenticate);
    modelRoutes(v1, catalogue);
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
    chatRoutes(v1, { ...shared, cache: cache.stage });
    embeddingsRoutes(v1, shared);
    done();
  });
  if (config.adminToken !== undefined && pool) {
    adminRoutes(app, {
      pool,
      adminToken: config.adminToken,
      evictKeyHash: (hash) => resolver.evictKeyHash(hash),
    });
  }
  return app;
}
