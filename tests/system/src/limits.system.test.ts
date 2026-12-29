import { afterAll, describe, expect, it } from 'vitest';
import { eventually, startSystem, uniqueRequestId } from './harness.ts';
import type { System } from './harness.ts';

const MODEL = 'mock/mock-small';

function chat(
  baseURL: string,
  apiKey: string,
  body: Record<string, unknown>,
  requestId: string,
): Promise<Response> {
  return fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'x-request-id': requestId,
    },
    body: JSON.stringify({ model: MODEL, ...body }),
    signal: AbortSignal.timeout(30_000),
  });
}

describe('rate limit across 3 gateways sharing Redis', () => {
  let system: System | undefined;

  afterAll(async () => {
    await system?.stop();
  });

  it('admits burst (+ refill) requests and rejects the rest with 429 and headers', async () => {
    const BURST = 10;
    const TOTAL = 60;
    system = await startSystem({
      gateways: 3,
      mocks: { mock: {} },
      tenantBudgetMicros: 100_000_000,
      rpm: 60,
      burst: BURST,
    });
    const sys = system;

    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: TOTAL }, (_, i) =>
        chat(
          sys.baseURLs[i % 3] as string,
          sys.apiKey,
          { messages: [{ role: 'user', content: 'hello' }], max_tokens: 5 },
          uniqueRequestId(`lim-${i}`),
        ),
      ),
    );
    const elapsedMs = Date.now() - started;

    const allowed = responses.filter((r) => r.status === 200);
    const limited = responses.filter((r) => r.status === 429);
    expect(allowed.length + limited.length).toBe(TOTAL);

    // 1 token/s refill (rpm 60): at most one extra admission per started second.
    const refillTolerance = Math.ceil(elapsedMs / 1000);
    expect(allowed.length).toBeGreaterThanOrEqual(BURST);
    expect(allowed.length).toBeLessThanOrEqual(BURST + refillTolerance);

    for (const res of limited) {
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(res.headers.get('x-ratelimit-limit-requests')).not.toBeNull();
      expect(res.headers.get('x-ratelimit-remaining-requests')).toBe('0');
      expect(res.headers.get('x-ratelimit-reset-requests')).not.toBeNull();
      const body = (await res.json()) as { error: { code: string; type: string } };
      expect(body.error).toMatchObject({
        code: 'rate_limit_exceeded',
        type: 'rate_limit_error',
      });
    }
    await Promise.all(allowed.map((r) => r.arrayBuffer()));
  });
});

describe('monthly budget across 3 gateways sharing Redis', () => {
  let system: System | undefined;

  afterAll(async () => {
    await system?.stop();
  });

  it('never overspends the budget by more than one reservation; Redis equals Postgres', async () => {
    // Prompt "a b ... l" = 6 tokens; max_tokens 10 -> reply cut at 10 tokens. Mock price is
    // 1 / 2 micro-dollars per input / output token, so each request costs 6 + 2 * 10 = 26 and
    // reserves the same amount.
    const PER_REQUEST = 26;
    const BUDGET = 130;
    const TOTAL = 40;
    system = await startSystem({
      gateways: 3,
      mocks: { mock: {} },
      tenantBudgetMicros: BUDGET,
      rpm: 6000,
      burst: 1000,
    });
    const sys = system;

    const responses = await Promise.all(
      Array.from({ length: TOTAL }, (_, i) =>
        chat(
          sys.baseURLs[i % 3] as string,
          sys.apiKey,
          {
            messages: [{ role: 'user', content: 'a b c d e f g h i j k l' }],
            max_tokens: 10,
          },
          uniqueRequestId(`bud-${i}`),
        ),
      ),
    );
    const refused: string[] = [];
    let admitted = 0;
    for (const res of responses) {
      if (res.status === 200) {
        admitted += 1;
        await res.arrayBuffer();
      } else {
        expect(res.status).toBe(429);
        const body = (await res.json()) as { error: { code: string } };
        refused.push(body.error.code);
      }
    }
    expect(admitted).toBeGreaterThanOrEqual(1);
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(new Set(refused)).toEqual(new Set(['budget_exceeded']));

    // One usage row per authenticated request, written asynchronously.
    const spent = await eventually(
      async () => {
        const { rows } = await sys.pool.query<{ n: string; total: string }>(
          'SELECT count(*) AS n, COALESCE(sum(cost_micros), 0) AS total FROM usage WHERE tenant_id = $1',
          [sys.tenantId],
        );
        return rows[0]?.n === String(TOTAL) ? BigInt(rows[0].total) : -1n;
      },
      (value) => value >= 0n,
      'usage rows',
    );

    expect(spent).toBeGreaterThan(0n);
    expect(spent).toBeLessThanOrEqual(BigInt(BUDGET + PER_REQUEST));
    expect(spent).toBe(BigInt(admitted * PER_REQUEST));

    // Reservations are reconciled to the actual cost once everything has settled.
    const redisSpend = await eventually(
      () => sys.redisSpend(),
      (value) => value === spent,
      'redis spend',
    );
    expect(redisSpend).toBe(spent);
  });
});
