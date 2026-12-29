import React, { Suspense, useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router-dom';
import {
  Activity,
  BookA,
  Boxes,
  Building2,
  CalendarClock,
  ChartColumn,
  FileWarning,
  GraduationCap,
  Library,
  CreditCard,
  Inbox,
  ListChecks,
  ListTodo,
  LogOut,
  Menu,
  MessageCircleQuestion,
  PackageCheck,
  Search,
  Settings2,
  ShieldCheck,
  Tags,
  Truck,
  Users,
  X,
} from 'lucide-react';
import { apiFetch, setCsrfToken } from '../api/client';
import { useAuth } from '../lib/auth';
import { DeletionNotice } from '../routes/WorkspaceData';
import { PlanNotice } from './PlanNotice';
import { AssistantPanel } from './AssistantPanel';
import { Logo } from './HexMark';
import { NotificationBell } from './Notifications';
import { SearchPalette } from './SearchPalette';
import { SetupBar } from './SetupBar';

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  show: boolean;
  count?: number;
}

interface NavGroup {
  /** The first group, the day's work, needs no name. */
  title?: string;
  items: NavItem[];
}

function Nav({ groups, onNavigate }: { groups: NavGroup[]; onNavigate: () => void }) {
  return (
    <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3" aria-label="Main">
      {groups.map(({ title, items }) => (
        <div key={title ?? 'work'}>
          {title && <h2 className="px-2.5 pb-1 text-xs text-blue-300">{title}</h2>}
          <ul className="space-y-0.5">
            {items.map(({ to, label, icon: Icon, count }) => (
              <li key={to}>
                <NavLink
                  to={to}
                  onClick={onNavigate}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 ${
                      isActive ? 'bg-blue-700 font-semibold text-white' : 'text-blue-100 hover:bg-blue-800 hover:text-white'
                    }`
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{label}</span>
                  {Boolean(count) && (
                    <span className="ml-auto min-w-6 rounded-md bg-amber-300 px-1.5 text-center text-xs font-semibold text-slate-900 tabular-nums">
                      {count}
                    </span>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function AppShell({ children }: { children?: React.ReactNode }) {
  const { session, can, logout, refetch } = useAuth();
  const qc = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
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
    queryFn: () => apiFetch<{ items: Array<{ id: string }> }>('/v1/orders?status=open'),
    enabled: Boolean(session),
    staleTime: 15_000,
  });

  const { data: exceptions } = useQuery({
    queryKey: ['money', 'overview'],
    queryFn: () => apiFetch<{ checks: Array<Record<'mine' | 'done' | 'dismissed', { count: number }>> }>('/v1/money'),
    enabled: can('money:assigned'),
    staleTime: 60_000,
  });
  const mine = exceptions?.checks.reduce((n, c) => n + c.mine.count, 0);
  // Somebody who sees only their own has no use for the page before the first one.
  const hasOwn = exceptions?.checks.some((c) => c.mine.count + c.done.count + c.dismissed.count > 0) ?? false;

  const groups: NavGroup[] = [
    {
      items: [
        { to: '/today', label: 'Today', icon: ListTodo, show: true },
        { to: '/inbox', label: 'Requests', icon: Inbox, show: true },
        {
          to: '/approvals',
          label: 'Approvals',
          icon: ShieldCheck,
          show: can('quote:approve_exceptions'),
          count: approvalQueue?.items.length,
        },
        {
          to: '/orders',
          label: 'Orders',
          icon: PackageCheck,
          show: true,
          count: orderQueue?.items.length,
        },
        { to: '/followups', label: 'Follow-ups', icon: CalendarClock, show: true },
      ],
    },
    {
      title: 'Customers and catalog',
      items: [
        { to: '/customers', label: 'Customers', icon: Building2, show: true },
        { to: '/catalog', label: 'Catalog', icon: Boxes, show: true },
        { to: '/price-rules', label: 'Price rules', icon: Tags, show: can('rules:manage') },
        { to: '/sourcing', label: 'Supplier quotes', icon: Truck, show: true },
        { to: '/aliases', label: 'Cross-references', icon: BookA, show: can('aliases:manage') || can('aliases:suggest') },
        { to: '/knowledge', label: 'Parts knowledge', icon: Library, show: can('aliases:manage') },
        { to: '/learning', label: 'Learning', icon: GraduationCap, show: can('aliases:manage') },
      ],
    },
    {
      title: 'Company',
      items: [
        { to: '/exceptions', label: 'Exceptions', icon: FileWarning, show: can('money:view') || hasOwn, count: mine },
        { to: '/reports', label: 'Reports', icon: ChartColumn, show: can('audit:view') },
        { to: '/onboarding', label: 'Setup', icon: ListChecks, show: can('admin:users') },
        { to: '/team', label: 'Team', icon: Users, show: can('admin:users') },
        { to: '/settings', label: 'Settings', icon: Settings2, show: can('thresholds:manage') || can('admin:users') },
        { to: '/plan', label: 'Plan', icon: CreditCard, show: can('admin:billing') },
        { to: '/admin', label: 'System', icon: Activity, show: can('audit:view') || can('admin:replay') },
      ],
    },
  ]
    .map((g) => ({ ...g, items: g.items.filter((i) => i.show) }))
    .filter((g) => g.items.length > 0);
  const screens = [...groups.flatMap((g) => g.items.map(({ to, label }) => ({ to, label }))), { to: '/email', label: 'Your account' }];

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

  const initials = (session?.user.name ?? '')
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  const rail = (
    <div className="rail flex h-full flex-col bg-blue-900 text-white">
      <div className="flex items-center gap-2.5 px-5 pb-4 pt-5">
        <Logo reversed className="h-8 w-8" />
        <div className="min-w-0">
          <div className="wide text-base font-semibold leading-tight">{session?.productName ?? 'Counterdesk'}</div>
          {tenants.length < 2 && tenantName && <div className="truncate text-xs text-blue-200">{tenantName}</div>}
        </div>
        <div className="-mr-2 ml-auto hidden lg:block">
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

      <div className="px-3">
        <button
          type="button"
          onClick={() => {
            setMobileOpen(false);
            setSearchOpen(true);
          }}
          className="flex w-full items-center gap-2.5 rounded-lg bg-blue-950 px-2.5 py-2 text-blue-200 hover:text-white"
        >
          <Search className="h-4 w-4" />
          Search
          <kbd className="ml-auto hidden font-sans text-xs text-blue-300 lg:inline">Ctrl K</kbd>
        </button>
        <button
          type="button"
          aria-expanded={assistantOpen}
          onClick={() => {
            setMobileOpen(false);
            setAssistantOpen(!assistantOpen);
          }}
          className="mt-1.5 flex w-full items-center gap-2.5 rounded-lg bg-blue-950 px-2.5 py-2 text-blue-200 hover:text-white"
        >
          <MessageCircleQuestion className="h-4 w-4" />
          Ask the assistant
        </button>
      </div>

      <Nav groups={groups} onNavigate={() => setMobileOpen(false)} />

      <div className="flex items-center gap-1 border-t border-blue-800 p-3">
        <NavLink
          to="/email"
          title="Your account"
          onClick={() => setMobileOpen(false)}
          className={({ isActive }) => `flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-1.5 ${isActive ? 'bg-blue-700' : 'hover:bg-blue-800'}`}
        >
          <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-blue-100 text-xs font-semibold text-blue-900">
            {initials}
          </span>
          <span className="min-w-0">
            <span className="block truncate font-medium leading-tight">{session?.user.name}</span>
            <span className="block truncate text-xs text-blue-200">Your account</span>
          </span>
        </NavLink>
        <button
          type="button"
          onClick={() => void logout()}
          aria-label="Sign out"
          title="Sign out"
          className="rounded-lg p-2 text-blue-200 hover:bg-blue-800 hover:text-white"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh overflow-hidden bg-slate-50">
      <aside className="hidden w-60 shrink-0 lg:block">{rail}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-blue-950/60" onClick={() => setMobileOpen(false)} />
          <div className="relative z-10 w-72 max-w-[80vw]">{rail}</div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center gap-3 border-b border-slate-200 bg-white px-3 py-2 lg:hidden">
          <button type="button" onClick={() => setMobileOpen(true)} aria-label="Open menu" className="p-1.5">
            <Menu className="h-5 w-5" />
          </button>
          <Logo className="h-6 w-6" />
          <span className="wide font-semibold">{session?.productName ?? 'Counterdesk'}</span>
          <button type="button" onClick={openSearch} aria-label="Search" className="ml-auto p-1.5">
            <Search className="h-5 w-5" />
          </button>
          <button type="button" onClick={() => setAssistantOpen(true)} aria-label="Ask the assistant" className="p-1.5">
            <MessageCircleQuestion className="h-5 w-5" />
          </button>
          <div>
            <NotificationBell align="right" />
          </div>
        </header>
        <SearchPalette open={searchOpen} onOpen={openSearch} onClose={() => setSearchOpen(false)} screens={screens} />
        <DeletionNotice />
        <PlanNotice />
        {can('admin:users') && <SetupBar />}
        <main tabIndex={0} className="relative flex-1 overflow-auto bg-slate-50 -outline-offset-2">
          <Suspense fallback={null}>
            {children ?? <Outlet />}
          </Suspense>
        </main>
      </div>
      {assistantOpen && <AssistantPanel onClose={() => setAssistantOpen(false)} />}
    </div>
  );
}
