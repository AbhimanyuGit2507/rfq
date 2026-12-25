import React, { lazy, Suspense } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HexMark } from './components/HexMark';
import { AppShell } from './components/AppShell';
import { PublicNotice } from './components/PublicPage';
import { ToastProvider } from './components/ui';
import { AuthProvider, useAuth } from './lib/auth';
import { InboxPage } from './routes/InboxPage';
import { LoginPage } from './routes/LoginPage';
import { WorkbenchPage } from './routes/WorkbenchPage';

// The daily screens load up front. The rest load when someone opens them.
const page = <M, K extends keyof M>(load: () => Promise<M>, name: K) =>
  lazy(async () => ({ default: (await load())[name] as React.ComponentType }));
const admin = () => import('./routes/AdminPages');
const master = () => import('./routes/MasterDataPages');
const phase2 = () => import('./routes/Phase2Pages');
const phase3 = () => import('./routes/Phase3And4Pages');
const AdminPage = page(admin, 'AdminPage');
const TodayPage = page(() => import('./routes/TodayPage'), 'TodayPage');
const EmailPage = page(() => import('./routes/EmailPage'), 'EmailPage');
const CustomerPage = page(() => import('./routes/CustomerPage'), 'CustomerPage');
const OnboardingPage = page(admin, 'OnboardingPage');
const SettingsPage = page(admin, 'SettingsPage');
const AliasesPage = page(master, 'AliasesPage');
const CatalogPage = page(master, 'CatalogPage');
const CustomersPage = page(master, 'CustomersPage');
const PriceRulesPage = page(master, 'PriceRulesPage');
const FollowupsPage = page(phase2, 'FollowupsPage');
const OrderReviewPage = page(() => import('./routes/OrderReviewPage'), 'OrderReviewPage');
const OrdersPage = page(phase2, 'OrdersPage');
const ReportsPage = page(phase2, 'ReportsPage');
const BuyerQuoteLinkPage = page(() => import('./routes/BuyerPage'), 'BuyerQuoteLinkPage');
const SourcingPage = page(phase3, 'SourcingPage');
const ApprovalsPage = page(() => import('./routes/ApprovalsPage'), 'ApprovalsPage');
const SetPasswordPage = page(() => import('./routes/SetPasswordPage'), 'SetPasswordPage');
const QuotePreviewPage = page(() => import('./routes/QuotePreviewPage'), 'QuotePreviewPage');

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000 } },
});

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { session, loading, unreachable, refetch } = useAuth();
  if (loading) return null;
  if (unreachable) {
    return (
      <main className="mx-auto max-w-md p-8 text-center">
        <h1 className="text-xl font-semibold">Counterdesk can’t be reached</h1>
        <p className="mt-2 text-slate-600">Your work is saved. Check your connection, then try again.</p>
        <button type="button" className="btn btn-primary mt-4" onClick={() => void refetch()}>
          Try again
        </button>
      </main>
    );
  }
  if (!session) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

/** An unknown address: with the menu for people who are signed in, and with the way home for everybody else. */
function UnknownAddress() {
  const { session, loading } = useAuth();
  if (loading) return null;
  const title = 'There is no page at this address';
  const text = 'The link may be old, or cut off when it was copied.';
  if (!session)
    return (
      <PublicNotice title={title} text={text}>
        <a href="/" className="btn btn-primary mt-6">
          Go to the home page
        </a>
        <Link to="/login" className="btn ml-2 mt-6">
          Sign in
        </Link>
      </PublicNotice>
    );
  return (
    <AppShell>
      <div className="mx-auto flex max-w-md flex-col items-center px-6 py-24 text-center">
        <HexMark state="open" label="Nothing here" className="h-14 w-14" />
        <h1 className="mt-6 text-xl font-semibold">{title}</h1>
        <p className="mt-2 text-slate-600">{text}</p>
        <Link to="/today" className="btn btn-primary mt-4">
          Go to Today
        </Link>
      </div>
    </AppShell>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter>
          <AuthProvider>
            <Suspense fallback={null}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/set-password" element={<SetPasswordPage />} />
              <Route path="/q/:token" element={<BuyerQuoteLinkPage />} />
              <Route
                path="/"
                element={
                  <ProtectedRoute>
                    <AppShell />
                  </ProtectedRoute>
                }
              >
                <Route index element={<Navigate to="/today" replace />} />
                <Route path="today" element={<TodayPage />} />
                <Route path="inbox" element={<InboxPage />} />
                <Route path="orders" element={<OrdersPage />} />
                <Route path="orders/:id" element={<OrderReviewPage />} />
                <Route path="followups" element={<FollowupsPage />} />
                <Route path="sourcing" element={<SourcingPage />} />
                <Route path="reports" element={<ReportsPage />} />
                <Route path="rfq/:id" element={<WorkbenchPage />} />
                <Route path="quote/:id/preview" element={<QuotePreviewPage />} />
                <Route path="approvals" element={<ApprovalsPage />} />
                <Route path="email" element={<EmailPage />} />
                <Route path="connect-email" element={<EmailPage />} />
                <Route path="customers" element={<CustomersPage />} />
                <Route path="customers/:id" element={<CustomerPage />} />
                <Route path="catalog" element={<CatalogPage />} />
                <Route path="aliases" element={<AliasesPage />} />
                <Route path="price-rules" element={<PriceRulesPage />} />
                <Route path="onboarding" element={<OnboardingPage />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="admin" element={<AdminPage />} />
              </Route>
              <Route path="*" element={<UnknownAddress />} />
            </Routes>
            </Suspense>
          </AuthProvider>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}

