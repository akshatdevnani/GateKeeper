import { Navigate, Route, Routes } from 'react-router';
import { AdminGuard } from './components/AdminGuard.tsx';
import { Layout } from './components/Layout.tsx';
import { HealthPage } from './pages/Health.tsx';
import { LoginPage } from './pages/Login.tsx';
import { OverviewPage } from './pages/Overview.tsx';
import { PlaygroundPage } from './pages/playground/Playground.tsx';
import { RequestsPage } from './pages/Requests.tsx';
import { TenantsPage } from './pages/Tenants.tsx';

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<PlaygroundPage />} />
        <Route path="overview" element={<OverviewPage />} />
        <Route
          path="requests"
          element={
            <AdminGuard>
              <RequestsPage />
            </AdminGuard>
          }
        />
        <Route
          path="tenants"
          element={
            <AdminGuard>
              <TenantsPage />
            </AdminGuard>
          }
        />
        <Route path="health" element={<HealthPage />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
