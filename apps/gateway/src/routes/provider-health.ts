/**
 * GET /api/health/providers: public, secret-free view of this replica's provider health, for the
 * dashboard's Health page. It reads in-memory state only (circuit breakers and the latency
 * EWMA), so like those it is per replica (ADR-013): behind a load balancer each call may answer
 * for a different replica, which is why the body names the replica.
 */
import { randomUUID } from 'node:crypto';
import type { BreakerSnapshot } from '@gatekeeper/providers';
import type { FastifyInstance } from 'fastify';
import type { Catalogue } from '../catalogue.ts';
import type { LatencyTracker } from '../latency.ts';
import type { BreakerRegistry } from './upstream.ts';

export interface ProviderHealth {
  id: string;
  state: BreakerSnapshot['state'];
  recentFailures: number;
  /** Only while open: ms until a probe request is allowed. */
  reopensInMs?: number;
}

export interface ProviderHealthBody {
  replica: string;
  providers: ProviderHealth[];
  models: { id: string; ttfbEwmaMs: number }[];
}

export interface ProviderHealthDeps {
  catalogue: Pick<Catalogue, 'list'>;
  breakers: Pick<BreakerRegistry, 'snapshot'>;
  latency: Pick<LatencyTracker, 'snapshot'>;
  /** Fixed per process; overridable in tests. */
  replica?: string;
}

export function providerHealth(deps: ProviderHealthDeps, replica: string): ProviderHealthBody {
  const known = new Map(deps.breakers.snapshot().map((b) => [b.id, b.snapshot]));
  const ids = new Set<string>();
  for (const model of deps.catalogue.list()) ids.add(model.provider.id);
  const providers = [...ids].map((id): ProviderHealth => {
    const snap = known.get(id);
    if (!snap) return { id, state: 'closed', recentFailures: 0 };
    return {
      id,
      state: snap.state,
      recentFailures: snap.recentFailures,
      ...(snap.state === 'open' ? { reopensInMs: Math.round(snap.retryInMs) } : {}),
    };
  });
  const catalogueIds = new Set(deps.catalogue.list().map((m) => m.publicId));
  const models = deps.latency
    .snapshot()
    .filter((m) => catalogueIds.has(m.id))
    .map((m) => ({ id: m.id, ttfbEwmaMs: Math.round(m.ewmaMs * 10) / 10 }));
  return { replica, providers, models };
}

export function providerHealthRoutes(app: FastifyInstance, deps: ProviderHealthDeps): void {
  const replica = deps.replica ?? randomUUID().slice(0, 8);
  app.get('/api/health/providers', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    return providerHealth(deps, replica);
  });
}
