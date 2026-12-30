import { describe, expect, it } from 'vitest';
import { LatencyTracker } from '../latency.ts';
import { BreakerRegistry } from './upstream.ts';
import { providerHealth } from './provider-health.ts';

const model = (provider: string, name: string): { publicId: string; provider: { id: string } } => ({
  publicId: `${provider}/${name}`,
  provider: { id: provider },
});

describe('providerHealth', () => {
  it('lists every catalogue provider, closed when it has no breaker yet', () => {
    const breakers = new BreakerRegistry(
      { failureThreshold: 1, windowMs: 60_000, cooldownMs: 15_000 },
      { warn() {}, info() {} },
    );
    const latency = new LatencyTracker();
    const catalogue = {
      list: () => [model('a', 'x'), model('a', 'y'), model('b', 'x')] as never,
    };
    const deps = { catalogue, breakers, latency };

    expect(providerHealth(deps, 'r1')).toEqual({
      replica: 'r1',
      providers: [
        { id: 'a', state: 'closed', recentFailures: 0 },
        { id: 'b', state: 'closed', recentFailures: 0 },
      ],
      models: [],
    });

    const breaker = breakers.for('a');
    const permit = breaker.tryAcquire();
    if (!permit) throw new Error('expected a permit');
    breaker.report(permit, 'failure');
    latency.observe('a/x', 123.456);
    latency.observe('gone/model', 5);

    const body = providerHealth(deps, 'r1');
    expect(body.providers[0]).toMatchObject({ id: 'a', state: 'open' });
    expect(body.providers[0]?.reopensInMs).toBeGreaterThan(0);
    expect(body.providers[1]).toEqual({ id: 'b', state: 'closed', recentFailures: 0 });
    expect(body.models).toEqual([{ id: 'a/x', ttfbEwmaMs: 123.5 }]);
  });
});
