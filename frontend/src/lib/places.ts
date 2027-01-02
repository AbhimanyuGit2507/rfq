import type { Permission } from '@cd/contracts';

export interface Page {
  to: string;
  label: string;
}
export interface Place extends Page {
  id: PlaceId;
  /** The pages of it this person may see, shown as tabs. */
  pages: Page[];
}
export type PlaceId = 'setup' | 'today' | 'requests' | 'orders' | 'customers' | 'items' | 'reports' | 'settings';

interface Now {
  settingUp: boolean;
  /** Somebody who sees only their own exceptions has no use for the page before the first one. */
  hasOwnExceptions: boolean;
}

/** The menu: few places, each with its pages as tabs. A page somebody may not see is left out. */
export function placesFor(can: (p: Permission) => boolean, now: Now): Place[] {
  const page = (to: string, label: string, ...any: Permission[]) => (any.length === 0 || any.some(can) ? [{ to, label }] : []);
  const all: Array<{ id: PlaceId; label: string; pages: Page[] }> = [
    { id: 'setup', label: 'Setup', pages: now.settingUp ? page('/onboarding', 'Setup', 'admin:users') : [] },
    { id: 'today', label: 'Today', pages: page('/today', 'Today') },
    { id: 'requests', label: 'Requests', pages: page('/inbox', 'Requests') },
    { id: 'orders', label: 'Orders', pages: page('/orders', 'Orders') },
    { id: 'customers', label: 'Customers', pages: page('/customers', 'Customers') },
    {
      id: 'items',
      label: 'Items',
      pages: [
        ...page('/catalog', 'Items'),
        ...page('/price-rules', 'Prices', 'rules:manage'),
        ...page('/wording', 'Buyer wording', 'aliases:manage', 'aliases:suggest'),
        ...page('/sourcing', 'Supplier quotes'),
      ],
    },
    {
      id: 'reports',
      label: 'Reports',
      pages: [...page('/reports', 'Results', 'audit:view'), ...(can('money:view') || now.hasOwnExceptions ? page('/exceptions', 'Exceptions') : [])],
    },
    {
      id: 'settings',
      label: 'Settings',
      pages: [
        ...page('/settings', 'Company', 'thresholds:manage', 'admin:users'),
        ...page('/settings/quoting', 'Quoting', 'thresholds:manage', 'admin:users'),
        ...page('/settings/email', 'Email', 'admin:mailboxes'),
        ...page('/settings/erp', 'ERP', 'admin:connectors'),
        ...page('/team', 'Team', 'admin:users'),
        ...page('/learning', 'Learning', 'aliases:manage'),
        ...page('/plan', 'Plan', 'admin:billing'),
        ...page('/admin', 'Activity', 'audit:view', 'admin:replay'),
      ],
    },
  ];
  return all.flatMap(({ id, label, pages }) => (pages[0] ? [{ id, label: pages.length === 1 ? pages[0].label : label, to: pages[0].to, pages }] : []));
}

/** Pages that are opened from a list and have no tab of their own. */
const INSIDE: Array<[string, PlaceId]> = [
  ['/rfq/', 'requests'],
  ['/quote/', 'requests'],
  ['/orders/', 'orders'],
  ['/customers/', 'customers'],
];

export function placeAt(places: Place[], path: string): Place | undefined {
  const id = INSIDE.find(([start]) => path.startsWith(start))?.[1];
  return places.find((p) => p.id === id || p.pages.some((x) => x.to === path));
}
