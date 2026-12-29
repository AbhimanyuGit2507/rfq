import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import type { RequestWithSession } from './auth.guard.js';
import type { AuthenticatedSession } from './auth.service.js';

export type RequestKind = 'rfq' | 'quotation' | 'order' | 'followup' | 'vendor_request' | 'vendor_quote';

/** Routes whose `:id` is a buyer's request, or something made from one. */
const ROUTES: ReadonlyArray<readonly [prefix: string, kind: RequestKind]> = [
  ['/v1/rfqs/:id', 'rfq'],
  ['/v1/quotes/:id', 'quotation'],
  ['/v1/orders/:id', 'order'],
  ['/v1/followups/:id', 'followup'],
  ['/v1/vendor-requests/:id', 'vendor_request'],
  ['/v1/vendor-quotes/:id', 'vendor_quote'],
];

/** Other routes that name a record. A test fails for a route that is in neither list. */
export const NOT_ABOUT_A_REQUEST = [
  '/v1/admin/',
  '/v1/aliases/',
  // Conversations and proposed changes belong to one person. A change checks the request it is about.
  '/v1/assistant/',
  // Names Google or Microsoft, for the person's own sign-in.
  '/v1/auth/providers/',
  '/v1/catalog/',
  '/v1/customers/',
  '/v1/erp/connect/',
  '/v1/exports/',
  // Only for managers and admins, who see every request.
  '/v1/knowledge/',
  '/v1/learning/',
  '/v1/mailboxes/',
  // Operators have a sign-in of their own.
  '/v1/operator/',
  '/v1/money/',
  '/v1/partners/',
  '/v1/price-rules/',
  '/v1/reports/',
  '/v1/rfqs/upload/',
  '/v1/users/',
] as const;

export function requestKindOf(routePath: string): RequestKind | null {
  return ROUTES.find(([prefix]) => routePath === prefix || routePath.startsWith(`${prefix}/`))?.[1] ?? null;
}

const QUOTE_OWNER = Prisma.sql`
  LEFT JOIN public.rfqs qr ON qr.tenant_id = q.tenant_id AND qr.id = q.rfq_id`;

/** Every row of a kind as (id, owner, at), where owner is the rep the request belongs to. */
const OWNERS: Record<RequestKind, Prisma.Sql> = {
  rfq: Prisma.sql`SELECT r.id, r.owner_user_id AS owner, r.received_at AS at, r.status FROM public.rfqs r`,
  quotation: Prisma.sql`
    SELECT q.id, coalesce(q.owner_user_id, qr.owner_user_id) AS owner, q.created_at AS at, q.status
    FROM public.quotations q ${QUOTE_OWNER}`,
  order: Prisma.sql`
    SELECT o.id, coalesce(r.owner_user_id, q.owner_user_id, qr.owner_user_id) AS owner, o.created_at AS at,
      CASE WHEN o.status = 'pending_review' OR (o.status = 'approved' AND o.exported_at IS NULL) THEN 'open' ELSE o.status END AS open_status, o.status
    FROM public.inbound_orders o
    LEFT JOIN public.rfqs r ON r.tenant_id = o.tenant_id AND r.id = o.rfq_id
    LEFT JOIN public.quotations q ON q.tenant_id = o.tenant_id AND q.id = o.quote_id ${QUOTE_OWNER}`,
  followup: Prisma.sql`
    SELECT f.id, coalesce(q.owner_user_id, qr.owner_user_id) AS owner, f.due_at AS at, f.status
    FROM public.followups f
    JOIN public.quotations q ON q.tenant_id = f.tenant_id AND q.id = f.quotation_id ${QUOTE_OWNER}`,
  vendor_request: Prisma.sql`
    SELECT v.id, coalesce(q.owner_user_id, qr.owner_user_id) AS owner, v.created_at AS at, v.status
    FROM public.vendor_requests v
    JOIN public.quotations q ON q.tenant_id = v.tenant_id AND q.id = v.quotation_id ${QUOTE_OWNER}`,
  vendor_quote: Prisma.sql`
    SELECT vq.id, coalesce(q.owner_user_id, qr.owner_user_id) AS owner, vq.received_at AS at, v.status
    FROM public.vendor_quotes vq
    JOIN public.vendor_requests v ON v.tenant_id = vq.tenant_id AND v.id = vq.vendor_request_id
    JOIN public.quotations q ON q.tenant_id = v.tenant_id AND q.id = v.quotation_id ${QUOTE_OWNER}`,
};

type Who = Pick<AuthenticatedSession, 'tenantId' | 'userId' | 'role'>;

/** A rep sees their own and unassigned requests, unless the workspace lets reps see everything (§9.4). */
export async function isLimitedToOwn(tx: TenantTx, who: Who): Promise<boolean> {
  if (who.role !== 'rep') return false;
  const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: who.tenantId }, select: { rep_view_all: true } });
  return !(settings?.rep_view_all ?? false);
}

/** The ids one page of a list may show, or undefined when this person sees everything. */
export async function visiblePage(
  tx: TenantTx,
  who: Who,
  kind: RequestKind,
  /** `open` is for orders: to be checked, or approved and not in the ERP yet. */
  opts: { limit: number; oldestFirst?: boolean; status?: string },
): Promise<string[] | undefined> {
  if (!(await isLimitedToOwn(tx, who))) return undefined;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT x.id FROM (${OWNERS[kind]}) x
    WHERE (x.owner IS NULL OR x.owner = ${who.userId}::uuid)
      ${!opts.status ? Prisma.empty : kind === 'order' && opts.status === 'open' ? Prisma.sql`AND x.open_status = 'open'` : Prisma.sql`AND x.status = ${opts.status}`}
    ORDER BY x.at ${opts.oldestFirst ? Prisma.sql`ASC` : Prisma.sql`DESC`}
    LIMIT ${opts.limit}
  `;
  return rows.map((r) => r.id);
}

/** Answers "not found" for a record this person may not see, so the reply does not confirm it exists. */
export async function assertVisible(tx: TenantTx, who: Who, kind: RequestKind, id: string): Promise<void> {
  if (!(await isLimitedToOwn(tx, who))) return;
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM (${OWNERS[kind]}) x
    WHERE x.id::text = ${id.toLowerCase()} AND (x.owner IS NULL OR x.owner = ${who.userId}::uuid)
  `;
  if (rows.length === 0) throw new AppError('NOT_FOUND', 'Not found', HttpStatus.NOT_FOUND);
}

/** Runs after the session guard, on every route in ROUTES. */
@Injectable()
export class RequestVisibilityGuard implements CanActivate {
  constructor(private readonly tenancy: TenancyService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithSession>();
    const session = req.session;
    const kind = requestKindOf((req.route as { path?: string } | undefined)?.path ?? '');
    if (!session || !kind || session.role !== 'rep') return true;
    await this.tenancy.withTenant(session.tenantId, (tx) => assertVisible(tx, session, kind, String(req.params.id)));
    return true;
  }
}
