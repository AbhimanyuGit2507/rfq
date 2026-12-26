import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';

/** Someone who has joined and may quote. */
export async function canOwn(tx: TenantTx, userId: string): Promise<boolean> {
  return (await tx.user.count({ where: { id: userId, status: 'active', role: { not: 'readonly' } } })) > 0;
}

export async function assertCanOwn(tx: TenantTx, userId: string | null): Promise<void> {
  if (userId && !(await canOwn(tx, userId))) throw new AppError('VALIDATION_FAILED', 'That person cannot be given requests', HttpStatus.BAD_REQUEST);
}

/** Customers can be shared out before everyone has joined. Until then their requests belong to nobody. */
export async function assertCanHaveCustomers(tx: TenantTx, userId: string | null): Promise<void> {
  if (!userId) return;
  const user = await tx.user.findFirst({ where: { id: userId, status: { not: 'disabled' }, role: { not: 'readonly' } } });
  if (!user) throw new AppError('VALIDATION_FAILED', 'That person cannot be given customers', HttpStatus.BAD_REQUEST);
}

export async function namesOf(tx: TenantTx, ids: Array<string | null>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => /^[0-9a-f-]{36}$/i.test(id ?? '')))];
  if (!wanted.length) return new Map();
  return new Map((await tx.user.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
}

/** Gives requests, and the quotes made from them, to someone or to nobody, and tells them. */
export async function giveRequests(tx: TenantTx, by: AuthenticatedSession, ids: string[], to: string | null): Promise<void> {
  await assertCanOwn(tx, to);
  const before = await tx.rfq.findMany({ where: { id: { in: ids } }, select: { id: true, owner_user_id: true } });
  const moved = before.filter((r) => r.owner_user_id !== to);
  await tx.rfq.updateMany({ where: { id: { in: ids } }, data: { owner_user_id: to } });
  await tx.quotation.updateMany({ where: { rfq_id: { in: ids } }, data: { owner_user_id: to } });
  if (!to || to === by.userId || !moved.length) return;
  await tx.notification.create({
    data: { tenant_id: by.tenantId, user_id: to, kind: 'rfq.assigned', payload: { rfqId: moved[0]!.id, count: moved.length, by: by.name } },
  });
}

/** Whose customer it is. New requests from them go to that person. */
export async function giveCustomer(tx: TenantTx, audit: AuditService, by: AuthenticatedSession, id: string, to: string | null): Promise<void> {
  await assertCanHaveCustomers(tx, to);
  const { count } = await tx.customer.updateMany({ where: { id }, data: { owner_user_id: to, updated_at: new Date() } });
  if (!count) throw new AppError('NOT_FOUND', 'Customer not found', HttpStatus.NOT_FOUND);
  await audit.log(tx, { tenantId: by.tenantId, actorType: 'user', actorId: by.userId, action: 'customer.rep', entity: 'customer', entityId: id, after: { ownerUserId: to } });
}

/** What still needs someone: not put away, and the quote neither won nor lost. */
const OPEN_REQUESTS = Prisma.sql`
  public.rfqs r LEFT JOIN public.quotations q ON q.tenant_id = r.tenant_id AND q.rfq_id = r.id
  WHERE r.status <> 'closed' AND q.outcome IS NULL`;

export async function workLoad(tx: TenantTx): Promise<Record<'requests' | 'customers' | 'exceptions', Map<string, number>>> {
  type Row = { id: string; n: number };
  const requests = await tx.$queryRaw<Row[]>`
    SELECT r.owner_user_id AS id, count(DISTINCT r.id)::int AS n FROM ${OPEN_REQUESTS} AND r.owner_user_id IS NOT NULL GROUP BY 1
  `;
  const customers = await tx.$queryRaw<Row[]>`
    SELECT owner_user_id AS id, count(*)::int AS n FROM public.customers WHERE owner_user_id IS NOT NULL AND is_active GROUP BY 1
  `;
  const exceptions = await tx.$queryRaw<Row[]>`
    SELECT assigned_to AS id, count(*)::int AS n FROM public.money_findings WHERE assigned_to IS NOT NULL AND status = 'open' GROUP BY 1
  `;
  const map = (rows: Row[]) => new Map(rows.map((r) => [r.id, r.n]));
  return { requests: map(requests), customers: map(customers), exceptions: map(exceptions) };
}

/** Moves everything someone still has to do, their customers and their exceptions, to a colleague or to nobody. */
export async function handOver(
  tx: TenantTx,
  p: { tenantId: string; from: { id: string; name: string }; to: string | null; byUserId: string },
): Promise<{ requests: number; customers: number; exceptions: number }> {
  if (p.to === p.from.id) throw new AppError('VALIDATION_FAILED', 'Choose someone else to take over', HttpStatus.BAD_REQUEST);
  await assertCanOwn(tx, p.to);
  const open = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT r.id FROM ${OPEN_REQUESTS} AND r.owner_user_id = ${p.from.id}::uuid
  `;
  const ids = open.map((r) => r.id);
  await tx.rfq.updateMany({ where: { id: { in: ids } }, data: { owner_user_id: p.to } });
  await tx.quotation.updateMany({
    where: { OR: [{ rfq_id: { in: ids } }, { rfq_id: null, owner_user_id: p.from.id, outcome: null }] },
    data: { owner_user_id: p.to },
  });
  const { count: customers } = await tx.customer.updateMany({ where: { owner_user_id: p.from.id }, data: { owner_user_id: p.to } });
  const { count: exceptions } = await tx.moneyFinding.updateMany({
    where: { assigned_to: p.from.id, status: 'open' },
    data: { assigned_to: p.to, assigned_at: p.to ? new Date() : null },
  });
  const moved = { requests: ids.length, customers, exceptions };
  if (p.to && p.to !== p.byUserId && ids.length + customers + exceptions > 0) {
    await tx.notification.create({
      data: { tenant_id: p.tenantId, user_id: p.to, kind: 'work.handed_over', payload: { from: p.from.name, ...moved } },
    });
  }
  return moved;
}
