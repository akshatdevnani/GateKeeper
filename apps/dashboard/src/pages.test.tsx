import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminGuard } from './components/AdminGuard.tsx';
import { AuthProvider } from './hooks/auth.tsx';
import { LoginPage } from './pages/Login.tsx';
import { OverviewPage } from './pages/Overview.tsx';
import { json, mockFetch } from './test/helpers.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AdminGuard', () => {
  it('redirects to /login when /api/auth/me is 401', async () => {
    mockFetch((url) =>
      url === '/api/auth/me' ? json({ error: { message: 'no' } }, { status: 401 }) : json({}),
    );
    render(
      <MemoryRouter initialEntries={['/tenants']}>
        <AuthProvider>
          <Routes>
            <Route
              path="/tenants"
              element={
                <AdminGuard>
                  <p>secret tenants</p>
                </AdminGuard>
              }
            />
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Sign in with GitHub')).toBeTruthy();
    expect(screen.queryByText('secret tenants')).toBeNull();
  });

  it('renders children for a signed-in admin', async () => {
    mockFetch(() => json({ login: 'octo' }));
    render(
      <MemoryRouter initialEntries={['/tenants']}>
        <AuthProvider>
          <Routes>
            <Route
              path="/tenants"
              element={
                <AdminGuard>
                  <p>secret tenants</p>
                </AdminGuard>
              }
            />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText('secret tenants')).toBeTruthy();
  });
});

describe('OverviewPage', () => {
  it('renders KPIs from the public overview fixture', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    mockFetch((url) => {
      if (url === '/api/auth/me') return json({ error: { message: 'no' } }, { status: 401 });
      if (url.startsWith('/api/public/stats/overview')) {
        return json({
          requests: 1234,
          errors: 12,
          spend_micros: 2_500_000,
          saved_micros: 340,
          cache: { hit: 100, semantic: 50, miss: 50, bypass: 0 },
          overhead_ms: { p50: 4.2, p95: 11 },
          latency_ms: { p50: 420, p95: 1500 },
          fallbacks: 3,
        });
      }
      if (url.startsWith('/api/public/stats/models')) return json({ models: [], routes: [] });
      return json([]);
    });
    render(
      <MemoryRouter>
        <AuthProvider>
          <OverviewPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText('1,234')).toBeTruthy();
    expect(screen.getByText('$2.50')).toBeTruthy();
    expect(screen.getByText('$0.00034')).toBeTruthy();
    expect(screen.getByText('75.0%')).toBeTruthy();
    expect(screen.getByText('4.2 ms')).toBeTruthy();
    expect(screen.getByText('Public demo tenant')).toBeTruthy();
  });
});
