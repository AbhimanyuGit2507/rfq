import React, { Suspense, useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { ChevronDown, LogOut, Menu, Search, X } from 'lucide-react';
import { apiFetch, setCsrfToken } from '../api/client';
import { useAuth } from '../lib/auth';
import { DeletionNotice } from '../routes/WorkspaceData';
import { Logo } from './HexMark';
import { NotificationBell } from './Notifications';
import { SearchPalette } from './SearchPalette';

interface NavItem {
  to: string;
  label: string;
  show: boolean;
  count?: number;
}

function NavList({ items, onNavigate }: { items: NavItem[]; onNavigate: () => void }) {
  return (
    <ul className="space-y-px">
      {items.map((item) => (
        <li key={item.to}>
          <NavLink
            to={item.to}
            onClick={onNavigate}
            className={({ isActive }) =>
              `flex items-center justify-between rounded-lg px-3 py-1.5 text-sm ${
                isActive ? 'bg-white font-semibold text-blue-700' : 'text-slate-700 hover:bg-slate-200/70'
              }`
            }
          >
            {item.label}
            {Boolean(item.count) && (
              <span className="min-w-6 rounded-md bg-amber-300 px-1.5 text-center text-xs font-semibold text-slate-900 tabular-nums">
                {item.count}
              </span>
            )}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

/** The daily screens stay in view; everything else is one click further. */
function Nav({ main, more, onNavigate }: { main: NavItem[]; more: NavItem[]; onNavigate: () => void }) {
  const { pathname } = useLocation();
  const inMore = more.some((i) => pathname.startsWith(i.to));
  const [open, setOpen] = useState(false);
  const waiting = more.reduce((n, i) => n + (i.count ?? 0), 0);
  const expanded = open || inMore;

  return (
    <nav className="flex-1 overflow-y-auto px-2 py-2" aria-label="Main">
      <NavList items={main.filter((i) => i.show)} onNavigate={onNavigate} />
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
        className="mt-4 flex w-full items-center justify-between rounded-lg px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-200/70"
      >
        <span>More{!expanded && waiting > 0 ? ` (${waiting})` : ''}</span>
        <ChevronDown className={`h-4 w-4 ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && <NavList items={more.filter((i) => i.show)} onNavigate={onNavigate} />}
    </nav>
  );
}

export function AppShell() {
  const { session, can, logout, refetch } = useAuth();
  const qc = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);

  const { data: tenantsData } = useQuery({
    queryKey: ['auth', 'tenants'],
    queryFn: () =>
      apiFetch<{ items: Array<{ tenant_id: string; tenant_slug?: string; tenant_name?: string; role: string }> }>(
        '/v1/auth/tenants',
      ),
    enabled: Boolean(session),
  });
  const { data: approvalQueue } = useQuery({
    queryKey: ['rfqs', 'awaiting_approval', 'badge'],
    queryFn: () => apiFetch<{ items: Array<{ id: string }> }>('/v1/rfqs?tab=awaiting_approval'),
    enabled: can('quote:approve_exceptions'),
    staleTime: 15_000,
  });
  const { data: orderQueue } = useQuery({
    queryKey: ['orders', 'badge'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; status: string }> }>('/v1/orders'),
    enabled: Boolean(session),
    staleTime: 15_000,
  });

  const main: NavItem[] = [
    { to: '/today', label: 'Today', show: true },
    { to: '/inbox', label: 'Requests', show: true },
    { to: '/approvals', label: 'Approvals', show: can('quote:approve_exceptions'), count: approvalQueue?.items.length },
    {
      to: '/orders',
      label: 'Orders',
      show: true,
      count: orderQueue?.items.filter((o) => o.status === 'pending_review').length,
    },
    { to: '/customers', label: 'Customers', show: true },
    { to: '/catalog', label: 'Catalog', show: true },
  ];
  const more: NavItem[] = [
    { to: '/followups', label: 'Follow-ups', show: true },
    { to: '/sourcing', label: 'Supplier quotes', show: true },
    { to: '/aliases', label: 'Remembered wording', show: can('aliases:manage') || can('aliases:suggest') },
    { to: '/copilot', label: 'Ask a question', show: true },
    { to: '/email', label: 'Your email', show: can('quote:send') },
    { to: '/price-rules', label: 'Price rules', show: can('rules:manage') },
    { to: '/reports', label: 'Reports', show: can('audit:view') },
    { to: '/onboarding', label: 'Setup', show: can('admin:users') },
    { to: '/settings', label: 'Settings', show: can('thresholds:manage') || can('admin:users') },
    { to: '/partner', label: 'Partners', show: can('audit:view') },
    { to: '/admin', label: 'System', show: can('audit:view') || can('admin:replay') },
  ];
  const screens = [...main, ...more].filter((i) => i.show).map(({ to, label }) => ({ to, label }));

  const switchTenant = async (tenantId: string) => {
    if (!tenantId || tenantId === session?.user.tenantId) return;
    const res = await apiFetch<{ csrfToken: string }>('/v1/auth/switch-tenant', {
      method: 'POST',
      body: JSON.stringify({ tenantId }),
    });
    setCsrfToken(res.csrfToken);
    await qc.invalidateQueries();
    await refetch();
  };

  const tenants = tenantsData?.items ?? [];
  const tenantName = session?.workspace.name;

  const rail = (
    <div className="flex h-full flex-col bg-slate-100">
      <div className="flex items-center gap-2.5 px-4 pb-3 pt-4">
        <Logo />
        <div className="min-w-0">
          <div className="font-semibold leading-tight">{session?.productName ?? 'Counterdesk'}</div>
          {tenants.length < 2 && tenantName && <div className="truncate text-xs text-slate-500">{tenantName}</div>}
        </div>
        <div className="ml-auto hidden lg:block">
          <NotificationBell />
        </div>
        <button type="button" onClick={() => setMobileOpen(false)} aria-label="Close menu" className="ml-auto p-1 lg:hidden">
          <X className="h-5 w-5" />
        </button>
      </div>

      {tenants.length > 1 && (
        <div className="px-3 pb-3">
          <select
            aria-label="Company"
            value={session?.user.tenantId ?? ''}
            onChange={(e) => void switchTenant(e.target.value)}
            className="field py-1.5"
          >
            {tenants.map((t) => (
              <option key={t.tenant_id} value={t.tenant_id}>
                {t.tenant_name ?? t.tenant_slug ?? t.tenant_id.slice(0, 8)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="px-2">
        <button
          type="button"
          onClick={() => {
            setMobileOpen(false);
            setSearchOpen(true);
          }}
          className="flex w-full items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-600 hover:border-slate-400"
        >
          <Search className="h-4 w-4" />
          Search
          <kbd className="ml-auto hidden text-xs text-slate-500 lg:inline">Ctrl K</kbd>
        </button>
      </div>

      <Nav main={main} more={more} onNavigate={() => setMobileOpen(false)} />

      <div className="flex items-center gap-2 border-t border-slate-200 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{session?.user.name}</div>
          <div className="truncate text-xs text-slate-500">{session?.user.email}</div>
        </div>
        <button
          type="button"
          onClick={() => void logout()}
          aria-label="Sign out"
          title="Sign out"
          className="rounded-lg p-2 text-slate-600 hover:bg-slate-200"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh overflow-hidden bg-slate-100">
      <aside className="hidden w-54 shrink-0 lg:block">{rail}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-slate-950/50" onClick={() => setMobileOpen(false)} />
          <div className="relative z-10 w-64 max-w-[80vw]">{rail}</div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden lg:border-l lg:border-slate-200">
        <header className="flex items-center gap-3 border-b border-slate-200 bg-white px-3 py-2 lg:hidden">
          <button type="button" onClick={() => setMobileOpen(true)} aria-label="Open menu" className="p-1.5">
            <Menu className="h-5 w-5" />
          </button>
          <Logo className="h-6 w-6" />
          <span className="font-semibold">{session?.productName ?? 'Counterdesk'}</span>
          <button type="button" onClick={openSearch} aria-label="Search" className="ml-auto p-1.5">
            <Search className="h-5 w-5" />
          </button>
          <div>
            <NotificationBell align="right" />
          </div>
        </header>
        <SearchPalette open={searchOpen} onOpen={openSearch} onClose={() => setSearchOpen(false)} screens={screens} />
        <DeletionNotice />
        <main className="flex-1 overflow-auto bg-slate-50">
          <Suspense fallback={null}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  );
}
