import { Controller, Get, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CurrentSession } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { isLimitedToOwn } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

/** Quotes are shown this many days before their prices run out. */
const STALE_WITHIN_DAYS = 7;

/** What the Today page, the search box and the owner menus read. */
@Controller('v1')
export class WorkspaceController {
  constructor(private readonly tenancy: TenancyService) {}

  @Get('team')
  async team(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => ({
      items: await tx.user.findMany({
        where: { status: 'active', role: { not: 'readonly' } },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    }));
  }

  /**
   * Mail that arrived but has no request yet, because the model or the document reader does not answer.
   * Normally that lasts seconds; without this list nobody would know a buyer is waiting.
   */
  @Get('today/unread-mail')
  async unreadMail(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      // Whose quote an answer belongs to is only settled when it is read, so a rep who sees only their
      // own requests is not shown answers. Managers are.
      const quoteNumber = { contains: 'Q-', mode: 'insensitive' as const };
      const notAnAnswer = (await isLimitedToOwn(tx, session))
        ? { in_reply_to: null, references_ids: { isEmpty: true }, NOT: { OR: [{ subject: quoteNumber }, { body_text: quoteNumber }] } }
        : {};
      const rows = await tx.message.findMany({
        where: {
          ...notAnAnswer,
          rfqs: { none: {} },
          created_at: { gt: new Date(Date.now() - 14 * 86_400_000), lt: new Date(Date.now() - 2 * 60_000) },
        },
        select: { id: true, subject: true, sender_address: true, body_text: true, received_at: true },
        orderBy: { created_at: 'desc' },
        take: 50,
      });
      return {
        items: rows.map((m) => ({
          id: m.id,
          subject: m.subject,
          from: m.sender_address,
          text: m.body_text.slice(0, 4000),
          receivedAt: m.received_at,
        })),
      };
    });
  }

  /** Sent quotes nobody has won or lost, whose prices run out soon or already have. */
  @Get('today/stale-quotes')
  async staleQuotes(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const limited = await isLimitedToOwn(tx, session);
      const items = await tx.$queryRaw<
        Array<{ id: string; quoteNumber: string; customerName: string | null; total: string | null; validUntil: string; version: number }>
      >`
        SELECT q.id, q.quote_number AS "quoteNumber", c.name AS "customerName", v.total::text AS total,
               v.header->>'validUntil' AS "validUntil", v.version
        FROM public.quotations q
        JOIN public.quote_versions v ON v.tenant_id = q.tenant_id AND v.quotation_id = q.id AND v.version = q.current_version
        LEFT JOIN public.rfqs r ON r.tenant_id = q.tenant_id AND r.id = q.rfq_id
        LEFT JOIN public.customers c ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
        WHERE q.status = 'sent' AND q.outcome IS NULL
          AND v.header->>'validUntil' ~ '^\d{4}-\d{2}-\d{2}$'
          AND (v.header->>'validUntil')::date <= current_date + ${STALE_WITHIN_DAYS}::int
          AND (v.header->>'validUntil')::date >= current_date - 30
          ${limited ? Prisma.sql`AND (coalesce(q.owner_user_id, r.owner_user_id) IS NULL OR coalesce(q.owner_user_id, r.owner_user_id) = ${session.userId}::uuid)` : Prisma.empty}
        ORDER BY (v.header->>'validUntil')::date ASC
        LIMIT 20
      `;
      return { items };
    });
  }

  /** One box for quote numbers, requests, customers and items. */
  @Get('search')
  async search(@CurrentSession() session: AuthenticatedSession, @Query('q') raw = '') {
    const q = raw.trim().slice(0, 100);
    if (q.length < 2) return { quotes: [], requests: [], customers: [], items: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const limited = await isLimitedToOwn(tx, session);
      const [requests, customers, items] = await Promise.all([
        tx.$queryRaw<
          Array<{ id: string; subject: string | null; sender: string; quoteId: string | null; quoteNumber: string | null }>
        >`
          SELECT r.id, m.subject, m.sender_address AS sender, q.id AS "quoteId", q.quote_number AS "quoteNumber"
          FROM public.rfqs r
          JOIN public.messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id
          LEFT JOIN public.quotations q ON q.tenant_id = r.tenant_id AND q.rfq_id = r.id
          WHERE (m.subject ILIKE ${like} OR m.sender_address ILIKE ${like} OR q.quote_number ILIKE ${like})
            ${limited ? Prisma.sql`AND (r.owner_user_id IS NULL OR r.owner_user_id = ${session.userId}::uuid)` : Prisma.empty}
          ORDER BY r.received_at DESC LIMIT 6
        `,
        tx.customer.findMany({
          where: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { erp_customer_id: { contains: q, mode: 'insensitive' } }] },
          select: { id: true, name: true },
          take: 5,
          orderBy: { name: 'asc' },
        }),
        tx.catalogItem.findMany({
          where: { OR: [{ sku: { contains: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] },
          select: { id: true, sku: true, name: true },
          take: 5,
          orderBy: { sku: 'asc' },
        }),
      ]);
      return {
        quotes: requests.filter((r) => r.quoteId && r.quoteNumber?.toLowerCase().includes(q.toLowerCase())),
        requests,
        customers,
        items,
      };
    });
  }
}
