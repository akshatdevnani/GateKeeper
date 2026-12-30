import { Navigate } from 'react-router';
import type { ReactNode } from 'react';
import { useAuth } from '../hooks/auth.tsx';

/** Admin pages need a GitHub session; anonymous visitors are sent to /login. */
export function AdminGuard({ children }: { children: ReactNode }) {
  const { auth } = useAuth();
  if (auth.status === 'loading') return <p className="muted pad">Checking session…</p>;
  if (auth.status === 'anon') return <Navigate to="/login" replace />;
  return <>{children}</>;
}
