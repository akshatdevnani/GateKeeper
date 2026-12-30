import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json, mockFetch } from '../../test/helpers.ts';
import {
  BURST_SIZE,
  BurstScenario,
  PII_PROMPT,
  PiiScenario,
  summarizeBurst,
} from './scenarios.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('summarizeBurst', () => {
  it('counts 200s, 429s and the longest Retry-After', () => {
    const s = summarizeBurst([
      { status: 200, retryAfter: null },
      { status: 200, retryAfter: null },
      { status: 429, retryAfter: '3' },
      { status: 429, retryAfter: '7' },
      { status: 502, retryAfter: null },
    ]);
    expect(s).toEqual({ ok: 2, limited: 2, other: 1, maxRetryAfterSec: 7 });
  });
});

describe('BurstScenario', () => {
  it('fires 20 parallel requests and reports 200/429 counts', async () => {
    let n = 0;
    const fetchMock = mockFetch(() => {
      n++;
      return n <= 12
        ? json(
            { model: 'm', choices: [{ message: { content: 'ok' } }] },
            { headers: { 'x-ratelimit-remaining-requests': String(20 - n) } },
          )
        : json(
            { error: { message: 'slow down', code: 'rate_limit_exceeded' } },
            {
              status: 429,
              headers: { 'retry-after': '4' },
            },
          );
    });
    render(<BurstScenario ready onExpired={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: `Send ${BURST_SIZE}` }));
    await waitFor(() => expect(screen.getByLabelText('Burst results')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(BURST_SIZE);
    expect(screen.getByText(/× 429/).textContent).toContain('12 × 200');
    expect(screen.getByText(/× 429/).textContent).toContain('8 × 429');
    expect(screen.getByText(/× 429/).textContent).toContain('Retry-After 4s');
  });
});

describe('PiiScenario', () => {
  it('renders sent / provider saw / returned panels', async () => {
    const trace = JSON.stringify([
      {
        s: 'guardrails',
        ms: 0.3,
        d: {
          pii: { EMAIL: 1, CARD: 1 },
          masked_preview: 'My email is <EMAIL_1> and card <CARD_1>',
        },
      },
    ]);
    mockFetch(() =>
      json(
        { model: 'm', choices: [{ message: { content: 'Got it, jane.doe@example.com.' } }] },
        { headers: { 'x-gatekeeper-trace': trace, 'x-request-id': 'r1' } },
      ),
    );
    render(<PiiScenario ready onExpired={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await screen.findByText('Provider saw');
    expect(screen.getByText(PII_PROMPT)).toBeTruthy();
    expect(screen.getByText('My email is <EMAIL_1> and card <CARD_1>')).toBeTruthy();
    expect(screen.getAllByText('Got it, jane.doe@example.com.').length).toBeGreaterThan(0);
    expect(screen.getByText(/CARD: 1/)).toBeTruthy();
  });
});
