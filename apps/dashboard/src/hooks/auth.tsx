import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { fetchMe, logout as apiLogout } from '../api/client.ts';
import type { AuthState } from '../api/client.ts';

export type Auth = { status: 'loading' } | AuthState;

interface AuthContextValue {
  auth: Auth;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<Auth>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    fetchMe()
      .then((state) => {
        if (!cancelled) setAuth(state);
      })
      .catch(() => {
        if (!cancelled) setAuth({ status: 'anon', configured: true });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const logout = useCallback(async () => {
    await apiLogout().catch(() => undefined);
    setAuth({ status: 'anon', configured: true });
  }, []);

  const value = useMemo(() => ({ auth, logout }), [auth, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
