import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell.js';
import { AuthProvider, getDefaultRouteForRole, useAuth } from './lib/auth.js';
import { SyncProvider } from './lib/sync-engine.js';
import './index.css';

const LandingPage = lazy(() => import('./pages/LandingPage.js'));
const LoginPage = lazy(() => import('./pages/LoginPage.js'));
const RegisterPage = lazy(() => import('./pages/RegisterPage.js'));
const AcceptInvitePage = lazy(() => import('./pages/AcceptInvitePage.js'));
const DashboardPage = lazy(() => import('./pages/DashboardPage.js'));
const PosPage = lazy(() => import('./pages/PosPage.js'));
const SalesPage = lazy(() => import('./pages/SalesPage.js'));
const ProductsPage = lazy(() => import('./pages/ProductsPage.js'));
const PurchasesPage = lazy(() => import('./pages/PurchasesPage.js'));
const InventoryPage = lazy(() => import('./pages/InventoryPage.js'));
const CreditPage = lazy(() => import('./pages/CreditPage.js'));
const ReportsPage = lazy(() => import('./pages/ReportsPage.js'));
const StoresPage = lazy(() => import('./pages/StoresPage.js'));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage.js'));
const AdminOrganisationsPage = lazy(() => import('./pages/AdminOrganisationsPage.js'));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function RouteLoader() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center bg-[#020617] text-sm font-semibold text-[#94A3B8]">
      Loading workspace…
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#020617] text-sm font-semibold text-[#94A3B8]">
        Restoring counter session…
      </div>
    );
  }
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  return <AppShell>{children}</AppShell>;
}

function LoginGate() {
  const { isAuthenticated, isLoading, user, memberships } = useAuth();
  if (isLoading) {
    return <RouteLoader />;
  }
  if (isAuthenticated) {
    return <Navigate to={getDefaultRouteForRole(user, memberships)} replace />;
  }
  return <LoginPage />;
}

export function AppRoutes() {
  return (
    <Suspense fallback={<RouteLoader />}>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginGate />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/accept-invite" element={<AcceptInvitePage />} />
        <Route
          path="/dashboard"
          element={
            <RequireAuth>
              <DashboardPage />
            </RequireAuth>
          }
        />
        <Route
          path="/pos"
          element={
            <RequireAuth>
              <PosPage />
            </RequireAuth>
          }
        />
        <Route
          path="/sales"
          element={
            <RequireAuth>
              <SalesPage />
            </RequireAuth>
          }
        />
        <Route
          path="/products"
          element={
            <RequireAuth>
              <ProductsPage />
            </RequireAuth>
          }
        />
        <Route
          path="/purchases"
          element={
            <RequireAuth>
              <PurchasesPage />
            </RequireAuth>
          }
        />
        <Route
          path="/inventory"
          element={
            <RequireAuth>
              <InventoryPage />
            </RequireAuth>
          }
        />
        <Route
          path="/credit"
          element={
            <RequireAuth>
              <CreditPage />
            </RequireAuth>
          }
        />
        <Route
          path="/reports"
          element={
            <RequireAuth>
              <ReportsPage />
            </RequireAuth>
          }
        />
        <Route
          path="/stores"
          element={
            <RequireAuth>
              <StoresPage />
            </RequireAuth>
          }
        />
        <Route
          path="/notifications"
          element={
            <RequireAuth>
              <NotificationsPage />
            </RequireAuth>
          }
        />
        <Route
          path="/admin/organisations"
          element={
            <RequireAuth>
              <AdminOrganisationsPage />
            </RequireAuth>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthProvider>
            <SyncProvider>
              <AppRoutes />
            </SyncProvider>
          </AuthProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
