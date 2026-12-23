import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell } from './components/AppShell';
import { ToastProvider } from './components/ui';
import { AuthProvider, useAuth } from './lib/auth';
import { AdminPage, OnboardingPage, SettingsPage } from './routes/AdminPages';
import { ApprovalsPage } from './routes/ApprovalsPage';
import { InboxPage } from './routes/InboxPage';
import { LoginPage } from './routes/LoginPage';
import { AliasesPage, CatalogPage, CustomersPage, PriceRulesPage } from './routes/MasterDataPages';
import { QuotePreviewPage } from './routes/QuotePreviewPage';
import { FollowupsPage, OrderReviewPage, OrdersPage, ReportsPage } from './routes/Phase2Pages';
import { BuyerQuoteLinkPage, CopilotPage, PartnerPage, SourcingPage } from './routes/Phase3And4Pages';
import { WorkbenchPage } from './routes/WorkbenchPage';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000 } },
});

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { session, loading } = useAuth();
  if (loading) return <div className="p-8 text-xs text-slate-500">Loading session...</div>;
  if (!session) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter>
          <AuthProvider>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/q/:token" element={<BuyerQuoteLinkPage />} />
              <Route
                path="/"
                element={
                  <ProtectedRoute>
                    <AppShell />
                  </ProtectedRoute>
                }
              >
                <Route index element={<Navigate to="/inbox" replace />} />
                <Route path="inbox" element={<InboxPage />} />
                <Route path="orders" element={<OrdersPage />} />
                <Route path="orders/:id" element={<OrderReviewPage />} />
                <Route path="followups" element={<FollowupsPage />} />
                <Route path="sourcing" element={<SourcingPage />} />
                <Route path="reports" element={<ReportsPage />} />
                <Route path="copilot" element={<CopilotPage />} />
                <Route path="partner" element={<PartnerPage />} />
                <Route path="rfq/:id" element={<WorkbenchPage />} />
                <Route path="quote/:id/preview" element={<QuotePreviewPage />} />
                <Route path="approvals" element={<ApprovalsPage />} />
                <Route path="customers" element={<CustomersPage />} />
                <Route path="catalog" element={<CatalogPage />} />
                <Route path="aliases" element={<AliasesPage />} />
                <Route path="price-rules" element={<PriceRulesPage />} />
                <Route path="onboarding" element={<OnboardingPage />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="admin" element={<AdminPage />} />
              </Route>
            </Routes>
          </AuthProvider>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}

