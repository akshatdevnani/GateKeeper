import { useAuth } from '../hooks/auth.tsx';

export function LoginPage() {
  const { auth } = useAuth();
  return (
    <div className="page narrow">
      <h1>Admin sign-in</h1>
      {auth.status === 'anon' && !auth.configured ? (
        <p className="muted">Login is not configured on this gateway.</p>
      ) : (
        <>
          <p className="muted">
            Requests, tenants and keys are visible to allowlisted GitHub accounts only.
          </p>
          <a className="btn" href="/api/auth/login">
            Sign in with GitHub
          </a>
        </>
      )}
    </div>
  );
}
