import { z } from 'zod';

export const UserRoleSchema = z.enum(['rep', 'manager', 'admin', 'readonly']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const PermissionSchema = z.enum([
  'rfq:view_all',
  'rfq:view_own',
  'quote:edit',
  'quote:submit',
  'quote:approve_exceptions',
  'quote:send',
  'erp:write',
  'rules:manage',
  'thresholds:manage',
  'aliases:suggest',
  'aliases:manage',
  'admin:users',
  'admin:mailboxes',
  'admin:connectors',
  'admin:billing',
  'admin:export',
  'admin:delete_workspace',
  'admin:replay',
  'audit:view',
  'money:view',
  'money:assigned',
]);
export type Permission = z.infer<typeof PermissionSchema>;

export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  rep: [
    'rfq:view_own',
    'quote:edit',
    'quote:submit',
    'quote:send',
    'erp:write',
    'aliases:suggest',
    'money:assigned',
  ],
  manager: [
    'rfq:view_all',
    'rfq:view_own',
    'quote:edit',
    'quote:submit',
    'quote:approve_exceptions',
    'quote:send',
    'erp:write',
    'rules:manage',
    'thresholds:manage',
    'aliases:suggest',
    'aliases:manage',
    'audit:view',
    'money:view',
    'money:assigned',
  ],
  admin: [
    'rfq:view_all',
    'rfq:view_own',
    'quote:edit',
    'quote:submit',
    'quote:approve_exceptions',
    'quote:send',
    'erp:write',
    'rules:manage',
    'thresholds:manage',
    'aliases:suggest',
    'aliases:manage',
    'admin:users',
    'admin:mailboxes',
    'admin:connectors',
    'admin:billing',
    'admin:export',
    'admin:delete_workspace',
    'admin:replay',
    'audit:view',
    'money:view',
    'money:assigned',
  ],
  readonly: ['rfq:view_all'],
};

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}


/** What each role is called and may do, in the words of the people who hand it out. */
export const ROLE_WORDS: Record<UserRole, { name: string; can: string }> = {
  rep: { name: 'Sales rep', can: 'Makes and sends quotes, and asks a manager where your rules say so. Sees ERP exceptions only when a manager assigns them.' },
  manager: { name: 'Manager', can: 'Everything a rep does. Also approves quotes, sets prices, assigns customers to reps, and sees all reports, including the exception reports.' },
  admin: { name: 'Admin', can: 'Everything a manager does. Also adds people and looks after the ERP, the email address and your data.' },
  readonly: { name: 'Can only look', can: 'Sees every request, quote and order. Changes nothing.' },
};
