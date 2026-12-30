import { NavLink, Outlet } from 'react-router';
import { useAuth } from '../hooks/auth.tsx';

const LINKS = [
  { to: '/', label: 'Playground', end: true },
  { to: '/overview', label: 'Overview' },
  { to: '/requests', label: 'Requests' },
  { to: '/tenants', label: 'Tenants' },
  { to: '/health', label: 'Health' },
];

export function Layout() {
  const { auth, logout } = useAuth();
  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">Gatekeeper</span>
        <nav aria-label="Main">
          {LINKS.map((l) => (
            <NavLink key={l.to} to={l.to} end={l.end ?? false}>
              {l.label}
            </NavLink>
          ))}
        </nav>
        <span className="spacer" />
        {auth.status === 'user' ? (
          <span className="user">
            {auth.login}
            <button type="button" className="link" onClick={() => void logout()}>
              Sign out
            </button>
          </span>
        ) : auth.status === 'anon' && auth.configured ? (
          <a className="btn small" href="/api/auth/login">
            Sign in
          </a>
        ) : null}
      </header>
      <main>
        <Outlet />
      </main>
    </div>
  );
}
