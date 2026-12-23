import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router-dom';
import {
  BarChart3,
  Bot,
  Briefcase,
  Building2,
  CheckSquare,
  ClipboardCheck,
  Clock,
  FileSpreadsheet,
  Inbox,
  LogOut,
  Menu,
  Package,
  Scale,
  Settings,
  Shield,
  Tags,
  Truck,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import { apiFetch, setCsrfToken } from '../api/client';
import { useAuth } from '../lib/auth';

export function AppShell() {
  const { session, can, logout, refetch } = useAuth();
  const qc = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);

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

  const approvalCount = approvalQueue?.items.length ?? 0;
  const openOrdersCount = orderQueue?.items.filter((o) => o.status === 'pending_review').length ?? 0;

  const groups = [
    {
      heading: 'Quote & Order Desk',
      items: [
        { to: '/inbox', label: 'Inbox', icon: Inbox, show: true, badge: 0 },
        {
          to: '/approvals',
          label: 'Approvals',
          icon: CheckSquare,
          show: can('quote:approve_exceptions'),
          badge: approvalCount,
        },
        { to: '/orders', label: 'Order Desk', icon: ClipboardCheck, show: true, badge: openOrdersCount },
        { to: '/followups', label: 'Follow-ups', icon: Clock, show: true, badge: 0 },
        { to: '/sourcing', label: 'Source Desk', icon: Truck, show: true, badge: 0 },
      ],
    },
    {
      heading: 'Catalog & Pricing',
      items: [
        { to: '/customers', label: 'Customers', icon: Users, show: true, badge: 0 },
        { to: '/catalog', label: 'Catalog', icon: Package, show: true, badge: 0 },
        { to: '/aliases', label: 'Aliases', icon: Tags, show: can('aliases:manage') || can('aliases:suggest'), badge: 0 },
        { to: '/price-rules', label: 'Price Rules', icon: Scale, show: can('rules:manage'), badge: 0 },
      ],
    },
    {
      heading: 'Intelligence',
      items: [
        { to: '/copilot', label: 'AI Copilot', icon: Bot, show: true, badge: 0 },
        { to: '/reports', label: 'Insights & Billing', icon: BarChart3, show: can('audit:view'), badge: 0 },
      ],
    },
    {
      heading: 'Administration',
      items: [
        { to: '/onboarding', label: 'Onboarding', icon: Wand2, show: can('admin:users'), badge: 0 },
        {
          to: '/settings',
          label: 'Settings & ERP',
          icon: Settings,
          show: can('thresholds:manage') || can('admin:users'),
          badge: 0,
        },
        { to: '/partner', label: 'Partner Portal', icon: Briefcase, show: can('audit:view'), badge: 0 },
        { to: '/admin', label: 'System Admin', icon: Shield, show: can('audit:view') || can('admin:replay'), badge: 0 },
      ],
    },
  ];

  const handleTenantSwitch = async (tenantId: string) => {
    if (!tenantId || tenantId === session?.user.tenantId) return;
    const res = await apiFetch<{ csrfToken: string }>('/v1/auth/switch-tenant', {
      method: 'POST',
      body: JSON.stringify({ tenantId }),
    });
    setCsrfToken(res.csrfToken);
    await qc.invalidateQueries();
    refetch();
  };

  const initials = (session?.user.name ?? 'CD')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  const SidebarBody = () => (
    <div className="flex h-full flex-col bg-[#0F172A] text-slate-200">
      <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm">
            <FileSpreadsheet className="h-4 w-4" />
          </div>
          <div>
            <div className="text-xs font-semibold tracking-tight text-white">
              {session?.productName ?? 'Counterdesk'}
            </div>
            <div className="text-[10px] text-slate-400 uppercase tracking-wider">Quote Workbench</div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="rounded p-1 text-slate-400 hover:bg-slate-800 lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {(tenantsData?.items.length ?? 0) > 1 && (
        <div className="border-b border-slate-800/80 px-3 py-2">
          <label className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-slate-400">
            <Building2 className="h-3 w-3" /> Workspace
          </label>
          <select
            value={session?.user.tenantId ?? ''}
            onChange={(e) => void handleTenantSwitch(e.target.value)}
            className="w-full rounded-md border border-slate-700 bg-slate-800/80 px-2 py-1 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
          >
            {tenantsData?.items.map((t) => (
              <option key={t.tenant_id} value={t.tenant_id}>
                {t.tenant_name ?? t.tenant_slug ?? t.tenant_id.slice(0, 8)}
              </option>
            ))}
          </select>
        </div>
      )}

      <nav className="flex-1 space-y-4 overflow-y-auto px-2.5 py-3">
        {groups.map((grp) => {
          const visible = grp.items.filter((i) => i.show);
          if (visible.length === 0) return null;
          return (
            <div key={grp.heading}>
              <div className="mb-1 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {grp.heading}
              </div>
              <div className="space-y-0.5">
                {visible.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        `flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          isActive
                            ? 'bg-blue-600/95 text-white shadow-sm'
                            : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                        }`
                      }
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon className="h-3.5 w-3.5 shrink-0 opacity-85" />
                        <span>{item.label}</span>
                      </span>
                      {item.badge > 0 && (
                        <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums">
                          {item.badge}
                        </span>
                      )}
                    </NavLink>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>

      <div className="border-t border-slate-800/80 p-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-800 text-[11px] font-semibold text-blue-300 ring-1 ring-slate-700">
            {initials}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-white">{session?.user.name}</div>
            <div className="truncate text-[10px] uppercase tracking-wider text-slate-400">
              {session?.user.role} · {session?.settings?.verticalPack ?? 'fasteners'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void logout()}
            title="Sign out"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#F8FAFC]">
      <aside className="hidden w-60 shrink-0 border-r border-slate-200/80 lg:block">
        <SidebarBody />
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-slate-950/50" onClick={() => setMobileOpen(false)} />
          <div className="relative z-10 w-64 max-w-[80vw]">
            <SidebarBody />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5 lg:hidden">
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            className="rounded-lg border border-slate-200 p-1.5 text-slate-700"
          >
            <Menu className="h-4 w-4" />
          </button>
          <span className="text-xs font-semibold text-slate-900">{session?.productName ?? 'Counterdesk'}</span>
          <span className="text-[11px] text-slate-500">{session?.user.role}</span>
        </header>
        <main className="flex-1 overflow-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
