import type { FastifyInstance } from 'fastify';

export type ReadinessCheck = (signal: AbortSignal) => Promise<void>;

export interface Readiness {
  setDraining(): void;
  isDraining(): boolean;
  register(name: string, check: ReadinessCheck): void;
  run(timeoutMs: number): Promise<Record<string, 'ok' | 'fail'>>;
}

export function createReadiness(): Readiness {
  const checks = new Map<string, ReadinessCheck>();
  let draining = false;

  return {
    setDraining() {
      draining = true;
    },
    isDraining: () => draining,
    register(name, check) {
      checks.set(name, check);
    },
    async run(timeoutMs) {
      const entries = await Promise.all(
        [...checks].map(async ([name, check]): Promise<[string, 'ok' | 'fail']> => {
          const controller = new AbortController();
          let timer: NodeJS.Timeout | undefined;
          // Race against the timeout so a check that ignores the signal cannot hang /readyz.
          const timedOut = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('readiness check timed out');
              controller.abort(err);
              reject(err);
            }, timeoutMs);
          });
          try {
            // Starting the check inside a then() routes synchronous throws into the race.
            await Promise.race([Promise.resolve().then(() => check(controller.signal)), timedOut]);
            return [name, 'ok'];
          } catch {
            return [name, 'fail'];
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      return Object.fromEntries(entries);
    },
  };
}

// Probe bodies are plain status objects ({ status: ... }), not OpenAI error envelopes, on
// purpose: they are consumed by the platform's probes, not by OpenAI API clients.
// `redis` is informational: Redis trouble never makes the gateway unready (ADR-009).
export function healthRoutes(
  app: FastifyInstance,
  readinessCheckTimeoutMs: number,
  redisState: () => 'ok' | 'degraded' | 'disabled' = () => 'disabled',
): void {
  app.get('/healthz', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    return { status: 'ok' };
  });

  app.get('/readyz', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    if (app.readiness.isDraining()) {
      return reply.code(503).send({ status: 'draining' });
    }
    const checks = await app.readiness.run(readinessCheckTimeoutMs);
    // Draining may have started while the checks were in flight.
    if (app.readiness.isDraining()) {
      return reply.code(503).send({ status: 'draining' });
    }
    const redis = redisState();
    if (Object.values(checks).every((r) => r === 'ok')) {
      return { status: 'ready', checks, redis };
    }
    return reply.code(503).send({ status: 'not_ready', checks, redis });
  });
}
