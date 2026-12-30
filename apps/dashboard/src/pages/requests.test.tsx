import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, mockFetch } from '../test/helpers.ts';
import { FreeForm } from './playground/Playground.tsx';
import { PROVIDER_DEBOUNCE_MS, RequestsPage } from './Requests.tsx';

function row(id: string, model: string) {
  return {
    request_id: id,
    ts: '2026-12-01T00:00:00Z',
    tenant_name: 'acme',
    key_prefix: null,
    route: null,
    model,
    status: 200,
    cache: 'miss',
    input_tokens: 1,
    output_tokens: 1,
    cost_micros: 1,
    ttft_ms: null,
    latency_ms: 5,
    overhead_ms: 1,
    fallback: false,
    client_aborted: false,
    attempts: 1,
    error_code: null,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RequestsPage', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  it('drops stale responses, debounces the provider filter and passes next_before verbatim', async () => {
    let releaseSlow: (r: Response) => void = () => undefined;
    const urls: string[] = [];
    mockFetch((url) => {
      if (url.startsWith('/api/admin/tenants')) return json({ object: 'list', data: [] });
      urls.push(url);
      if (url.includes('provider=groq'))
        return json({ object: 'list', data: [row('new', 'groq-model')], next_before: 'c|9' });
      return new Promise<Response>((resolve) => {
        releaseSlow = resolve;
      });
    });

    render(<RequestsPage />);
    const input = screen.getByPlaceholderText('e.g. groq');
    fireEvent.change(input, { target: { value: 'g' } });
    fireEvent.change(input, { target: { value: 'groq' } });
    expect(urls.filter((u) => u.includes('provider=')).length).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROVIDER_DEBOUNCE_MS + 10);
    });
    expect(await screen.findByText('groq-model')).toBeTruthy();
    expect(urls.filter((u) => u.includes('provider=g')).length).toBe(1);

    // The first (unfiltered) request resolves late and must not overwrite the filtered rows.
    await act(async () => {
      releaseSlow(
        json({ object: 'list', data: [row('old', 'stale-model')], next_before: 'stale|1' }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByText('stale-model')).toBeNull();
    expect(screen.getByText('groq-model')).toBeTruthy();

    mockFetch(() => json({ object: 'list', data: [], next_before: null }));
    const loadMore = await screen.findByText('Load more');
    const spy = vi.mocked(fetch);
    fireEvent.click(loadMore);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(String(spy.mock.calls[0]?.[0] as string)).toContain(
      `before=${encodeURIComponent('c|9')}`,
    );
  });
});

describe('FreeForm models', () => {
  it('fetches the concrete model list only once the session is ready', async () => {
    vi.useRealTimers();
    const fn = mockFetch(() => json({ data: [{ id: 'groq/llama-x' }] }));
    const { rerender } = render(<FreeForm ready={false} onExpired={() => undefined} />);
    await Promise.resolve();
    expect(fn).not.toHaveBeenCalled();
    rerender(<FreeForm ready onExpired={() => undefined} />);
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('groq/llama-x')).toBeTruthy();
  });
});
