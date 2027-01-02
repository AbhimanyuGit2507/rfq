import { describe, expect, it } from 'vitest';
import { type Permission, ROLE_PERMISSIONS, type UserRole } from '@cd/contracts';
import { placeAt, placesFor } from './places';

const menu = (role: UserRole, more = {}) => placesFor((p: Permission) => (ROLE_PERMISSIONS[role] as readonly string[]).includes(p), { settingUp: false, hasOwnExceptions: false, ...more });

describe('the menu', () => {
  it('has seven places for an admin and five for a rep', () => {
    expect(menu('admin').map((p) => p.label)).toEqual(['Today', 'Requests', 'Orders', 'Customers', 'Items', 'Reports', 'Settings']);
    expect(menu('rep').map((p) => p.label)).toEqual(['Today', 'Requests', 'Orders', 'Customers', 'Items']);
  });

  it('offers the setup only while there is some left, and only to an admin', () => {
    expect(menu('admin', { settingUp: true })[0]!.label).toBe('Setup');
    expect(menu('rep', { settingUp: true }).map((p) => p.label)).not.toContain('Setup');
  });

  it('calls a place with one page by the name of that page', () => {
    const place = menu('rep', { hasOwnExceptions: true }).at(-1)!;
    expect(place).toMatchObject({ label: 'Exceptions', to: '/exceptions' });
  });

  it('opens the first page a person may see', () => {
    for (const role of ['admin', 'manager', 'rep', 'readonly'] as const) for (const p of menu(role)) expect(p.to).toBe(p.pages[0]!.to);
  });
});

describe('where an address belongs', () => {
  const places = menu('admin');
  it.each([
    ['/learning', 'Settings'],
    ['/settings/email', 'Settings'],
    ['/settings', 'Settings'],
    ['/price-rules', 'Items'],
    ['/rfq/123', 'Requests'],
    ['/quote/123/preview', 'Requests'],
    ['/orders/5', 'Orders'],
    ['/customers/5', 'Customers'],
  ])('%s is under %s', (path, label) => expect(placeAt(places, path)?.label).toBe(label));
  it('knows that someone’s own account is under none', () => expect(placeAt(places, '/email')).toBeUndefined());
});
