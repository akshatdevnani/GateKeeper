import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { admit, onUsageRecorded } from '../routes/admission.ts';
import type { UsageRecord } from '../usage.ts';
import { createLimits } from './limits.ts';
import type { AdmitInput, Limits, Reservation } from './limits.ts';

const log = { info() {}, warn() {}, error() {} };

function input(over: Partial<AdmitInput> = {}): AdmitInput {
  return {
    tenantId: 't1',
    keyId: 'k1',
    rpm: 600,
    burst: 100,
    budgetMicros: 1_000n,
    reserveMicros: 10n,
    at: new Date('2026-03-15T12:00:00Z'),
    ...over,
  };
}

describe('local mode baseline', () => {
  it('does not cache a failed Postgres read: provisional spend, retried at most every 5 s', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(new Error('pg down'))
      .mockResolvedValue({ rows: [{ spent: '995' }] });
    const limits = createLimits({
      redisUrl: undefined,
      redisCommandTimeoutMs: 100,
      replicas: 1,
      log,
      pool: { query },
    });
    // Failed read: provisional view (nothing known) admits the first request.
    const first = await limits.admit(input());
    expect(first.allowed).toBe(true);
    // Within the throttle window the read is not retried, even though it was never cached.
    const second = await limits.admit(input());
    expect(second.allowed).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 6000);
      const third = await limits.admit(input());
      expect(query).toHaveBeenCalledTimes(2);
      // The baseline (995) plus the earlier local reservations (20) leave no room for 10 more.
      expect(third).toMatchObject({ allowed: false, reason: 'budget' });
    } finally {
      vi.useRealTimers();
    }
    await limits.close();
  });

  it('keys the month and the budget Retry-After off the request start time', async () => {
    const limits = createLimits({
      redisUrl: undefined,
      redisCommandTimeoutMs: 100,
      replicas: 1,
      log,
    });
    const denied = await limits.admit(
      input({ budgetMicros: 1n, reserveMicros: 5n, at: new Date('2026-03-31T23:59:30Z') }),
    );
    expect(denied).toMatchObject({ allowed: false, reason: 'budget', retryAfterMs: 30_000 });
    const ok = await limits.admit(input());
    expect(ok.allowed && ok.reservation.month).toBe('202603');
    await limits.close();
  });
});

function fakeRequest(settle: Limits['settle']): FastifyRequest {
  return {
    auth: {
      tenantId: 't1',
      keyId: 'k1',
      rpm: 60,
      burst: 10,
      monthlyBudgetMicros: 1000n,
    },
    server: {
      prices: undefined,
      limits: {
        admit: () =>
          Promise.resolve({
            allowed: true,
            reservation: {
              tenantId: 't1',
              month: '202603',
              reservedMicros: 50n,
              via: 'redis',
            } satisfies Reservation,
            limit: 60,
            remaining: 9,
            resetMs: 1000,
          }),
        settle,
      },
    },
  } as unknown as FastifyRequest;
}

const ctxFor = (request: FastifyRequest): Parameters<typeof admit>[0] => ({
  request,
  plan: 'internal',
  candidates: [],
  body: {},
  at: new Date(),
  maxTokens: 10,
});

describe('order-independent settlement', () => {
  const record = {} as UsageRecord;

  it('settles with the actual cost when usage is recorded after admission', async () => {
    const settle = vi.fn();
    const request = fakeRequest(settle);
    await admit(ctxFor(request));
    onUsageRecorded(request, record, 7n);
    onUsageRecorded(request, record, 9n);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0]?.[1]).toBe(7n);
  });

  it('releases the reservation when usage was recorded before admission returned', async () => {
    const settle = vi.fn();
    const request = fakeRequest(settle);
    onUsageRecorded(request, record, 0n);
    expect(settle).not.toHaveBeenCalled();
    await expect(admit(ctxFor(request))).rejects.toMatchObject({ status: 499 });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0]?.[1]).toBe(0n);
  });
});
