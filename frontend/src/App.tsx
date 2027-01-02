import React, { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { Permission } from '@cd/contracts';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HexMark } from './components/HexMark';
import { AppShell } from './components/AppShell';
import { Brand, PublicNotice } from './components/PublicPage';
import { ApiError } from './api/client';
import { ToastProvider, usePageTitle } from './components/ui';
import { AuthProvider, useAuth } from './lib/auth';
import { rememberPlace, signedIn } from './lib/return-to';
import { InboxPage } from './routes/InboxPage';
import { TwoStepCard } from './routes/TwoStepCard';
import { LoginPage } from './routes/LoginPage';
import { WorkbenchPage } from './routes/WorkbenchPage';

// The daily screens load up front. The rest load when someone opens them.
const page = <M, K extends keyof M>(load: () => Promise<M>, name: K) =>
  lazy(async () => ({ default: (await load())[name] as React.ComponentType }));
const settings = () => import('./routes/SettingsPages');
const ActivityPage = page(() => import('./routes/ActivityPage'), 'ActivityPage');
const TodayPage = page(() => import('./routes/TodayPage'), 'TodayPage');
const EmailPage = page(() => import('./routes/EmailPage'), 'EmailPage');
const CustomerPage = page(() => import('./routes/CustomerPage'), 'CustomerPage');
const OnboardingPage = page(() => import('./routes/SetupPage'), 'SetupPage');
const TeamPage = page(() => import('./routes/TeamPage'), 'TeamPage');
const LearningPage = page(() => import('./routes/LearningPage'), 'LearningPage');
const PlanPage = page(() => import('./routes/PlanPage'), 'PlanPage');
const SuperAdmin = page(() => import('./superadmin/SuperAdmin'), 'SuperAdmin');
const CompanyPage = page(settings, 'CompanyPage');
const QuotingPage = page(settings, 'QuotingPage');
const EmailIntakePage = page(settings, 'EmailIntakePage');
const ErpPage = page(settings, 'ErpPage');
const WordingPage = page(() => import('./routes/WordingPage'), 'WordingPage');
const CatalogPage = page(() => import('./routes/CatalogPage'), 'CatalogPage');
const CustomersPage = page(() => import('./routes/CustomersPage'), 'CustomersPage');
const PriceRulesPage = page(() => import('./routes/PriceRulesPage'), 'PriceRulesPage');
const OrderReviewPage = page(() => import('./routes/OrderReviewPage'), 'OrderReviewPage');
const OrdersPage = page(() => import('./routes/OrdersPage'), 'OrdersPage');
const ReportsPage = page(() => import('./routes/ReportsPage'), 'ReportsPage');
const ExceptionsPage = page(() => import('./routes/ExceptionsPage'), 'ExceptionsPage');
const BuyerQuoteLinkPage = page(() => import('./routes/BuyerPage'), 'BuyerQuoteLinkPage');
const SourcingPage = page(() => import('./routes/SourcingPage'), 'SourcingPage');
const SetPasswordPage = page(() => import('./routes/SetPasswordPage'), 'SetPasswordPage');
const SignInCallbackPage = page(() => import('./routes/SignInCallbackPage'), 'SignInCallbackPage');
const updates = () => import('./routes/UpdatesPages');
const ConfirmUpdatesPage = page(updates, 'ConfirmUpdatesPage');
const LeaveUpdatesPage = page(updates, 'LeaveUpdatesPage');
const QuotePreviewPage = page(() => import('./routes/QuotePreviewPage'), 'QuotePreviewPage');

const answered = (err: unknown) => err instanceof ApiError && err.status < 500;

const queryClient: QueryClient = new QueryClient({
  // The session ran out while a page was open: ask who is signed in, which leads to the sign-in page.
  queryCache: new QueryCache({
    onError: (err, query) => {
      if (err instanceof ApiError && err.status === 401 && query.queryKey[0] !== 'auth') void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
    },
  }),
  // A clear answer does not change by asking again.
  defaultOptions: { queries: { staleTime: 5_000, retry: (failures, err) => !answered(err) && failures < 2 } },
});

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { session, loading, unreachable, refetch } = useAuth();
  const { pathname, search } = useLocation();
  const isIn = Boolean(session);
  useEffect(() => {
    if (isIn) signedIn();
  }, [isIn]);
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
  if (!session) {
    rememberPlace(pathname + search);
    return <Navigate to="/login" replace />;
  }
  if (session.user.mustAddTwoStep) return <AddTwoStep />;
  return <>{children}</>;
}

/** Shown in place of the app until the person has the sign-in codes their company asks for. */
function AddTwoStep() {
  const { session, logout } = useAuth();
  return (
    <main className="flex min-h-dvh items-center justify-center bg-white px-6 py-12">
      <div className="w-full max-w-md">
        <Brand />
        <h1 className="text-xl font-semibold">Add a sign-in code first</h1>
        <p className="mb-5 mt-2 text-slate-600">
          {session!.workspace.name} asks everyone to sign in with a code from their phone as well. You need an authenticator app, for example
          Google Authenticator or Microsoft Authenticator.
        </p>
        <TwoStepCard />
        <button type="button" className="btn btn-quiet mt-3" onClick={() => void logout()}>
          Sign out
        </button>
      </div>
    </main>
  );
}

/** Pages for managers and admins. Their menu entries are hidden from everybody else, and so is the page. */
function For({ any, children }: { any: Permission[]; children: React.ReactNode }) {
  const { can } = useAuth();
  return any.some(can) ? <>{children}</> : <Navigate to="/today" replace />;
}

/** An unknown address: with the menu for people who are signed in, and with the way home for everybody else. */
function UnknownAddress() {
  const { session, loading } = useAuth();
  usePageTitle('No page at this address');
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
          <Suspense fallback={null}>
            <Routes>
              <Route path="/super-admin/*" element={<SuperAdmin />} />
              <Route path="/updates/confirm" element={<ConfirmUpdatesPage />} />
              <Route path="/updates/leave" element={<LeaveUpdatesPage />} />
              <Route path="*" element={<CustomerApp />} />
            </Routes>
          </Suspense>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}

function CustomerApp() {
  return (
    <AuthProvider>
      <Suspense fallback={null}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/set-password" element={<SetPasswordPage />} />
        <Route path="/sign-in/callback" element={<SignInCallbackPage />} />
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
          <Route path="approvals" element={<Navigate to="/inbox?tab=awaiting_approval" replace />} />
          <Route path="followups" element={<Navigate to="/inbox?tab=followups" replace />} />
          <Route path="sourcing" element={<SourcingPage />} />
          <Route path="reports" element={<For any={['audit:view']}><ReportsPage /></For>} />
          <Route path="exceptions" element={<For any={['money:assigned']}><ExceptionsPage /></For>} />
          <Route path="money" element={<Navigate to="/exceptions" replace />} />
          <Route path="rfq/:id" element={<WorkbenchPage />} />
          <Route path="quote/:id/preview" element={<QuotePreviewPage />} />
          <Route path="email" element={<EmailPage />} />
          <Route path="connect-email" element={<EmailPage />} />
          <Route path="customers" element={<CustomersPage />} />
          <Route path="customers/:id" element={<CustomerPage />} />
          <Route path="catalog" element={<CatalogPage />} />
          <Route path="wording" element={<For any={['aliases:manage', 'aliases:suggest']}><WordingPage /></For>} />
          <Route path="aliases" element={<Navigate to="/wording" replace />} />
          <Route path="knowledge" element={<Navigate to="/wording" replace />} />
          <Route path="price-rules" element={<For any={['rules:manage']}><PriceRulesPage /></For>} />
          <Route path="onboarding" element={<For any={['admin:users']}><OnboardingPage /></For>} />
          <Route path="team" element={<For any={['admin:users']}><TeamPage /></For>} />
          <Route path="learning" element={<For any={['aliases:manage']}><LearningPage /></For>} />
          <Route path="plan" element={<For any={['admin:billing']}><PlanPage /></For>} />
          <Route path="settings" element={<For any={['thresholds:manage', 'admin:users']}><CompanyPage /></For>} />
          <Route path="settings/quoting" element={<For any={['thresholds:manage', 'admin:users']}><QuotingPage /></For>} />
          <Route path="settings/email" element={<For any={['admin:mailboxes']}><EmailIntakePage /></For>} />
          <Route path="settings/erp" element={<For any={['admin:connectors']}><ErpPage /></For>} />
          <Route path="admin" element={<For any={['audit:view', 'admin:replay']}><ActivityPage /></For>} />
        </Route>
        <Route path="*" element={<UnknownAddress />} />
      </Routes>
      </Suspense>
    </AuthProvider>
  );
}

