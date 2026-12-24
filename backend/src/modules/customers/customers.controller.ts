import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { PaginationQuerySchema } from '@cd/contracts';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { isLimitedToOwn } from '../auth/request-visibility.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { normEmail } from '../catalog/normalise.js';

const AddContactSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().optional(),
  phoneE164: z.string().optional(),
});

const CreateCustomerSchema = z.object({
  erpCustomerId: z.string().min(1),
  name: z.string().min(1),
  emailDomains: z.array(z.string()).default([]),
  priceLevel: z.string().nullable().optional(),
  terms: z.string().nullable().optional(),
  creditLimit: z.string().nullable().optional(),
});

@Controller('v1/customers')
export class CustomersController {
  constructor(private readonly tenancy: TenancyService) {}

  @Get()
  async list(
    @CurrentSession() session: AuthenticatedSession,
    @Query(new ZodValidationPipe(PaginationQuerySchema)) q: z.infer<typeof PaginationQuerySchema>,
    @Query('search') search?: string,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rows = await tx.customer.findMany({
        where: search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { erp_customer_id: { contains: search, mode: 'insensitive' } },
                { email_domains: { has: search.toLowerCase() } },
              ],
            }
          : undefined,
        take: q.limit + 1,
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      const hasMore = rows.length > q.limit;
      const items = hasMore ? rows.slice(0, q.limit) : rows;
      const quoted = await tx.quotation.groupBy({
        by: ['customer_id'],
        where: { customer_id: { in: items.map((c) => c.id) } },
        _count: { _all: true },
        _max: { created_at: true },
      });
      const quotedOf = new Map(quoted.map((c) => [c.customer_id, c]));
      return {
        items: items.map((c) => ({
          ...c,
          quote_count: quotedOf.get(c.id)?._count._all ?? 0,
          last_quoted_at: quotedOf.get(c.id)?._max.created_at ?? null,
        })),
        nextCursor: hasMore ? items[items.length - 1]?.id ?? null : null,
      };
    });
  }

  @Post()
  @RequirePermission('rules:manage')
  async create(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateCustomerSchema)) body: z.infer<typeof CreateCustomerSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.customer.create({
        data: {
          tenant_id: session.tenantId,
          erp_customer_id: body.erpCustomerId,
          name: body.name,
          email_domains: body.emailDomains.map((d) => d.toLowerCase()),
          price_level: body.priceLevel ?? null,
          terms: body.terms ?? null,
          credit_limit_cache: body.creditLimit ?? null,
        },
      });
    });
  }

  @Get(':id')
  async detail(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id },
        include: { contacts: true, ship_tos: true },
      });
      if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', HttpStatus.NOT_FOUND);
      const rules = await tx.customerPriceRule.findMany({ where: { customer_id: id } });
      const aliases = await tx.skuAlias.findMany({
        where: { customer_id: id },
        include: { catalog_item: { select: { sku: true, name: true } } },
        take: 100,
      });
      const history = await tx.customerItemHistory.findMany({
        where: { customer_id: id },
        include: { catalog_item: { select: { sku: true, name: true } } },
        orderBy: [{ order_count: 'desc' }, { last_date: 'desc' }],
        take: 50,
      });
      const limited = await isLimitedToOwn(tx, session);
      const quotes = await tx.$queryRaw<
        Array<{ id: string; rfqId: string | null; quoteNumber: string; status: string; outcome: string | null; total: string | null; createdAt: Date }>
      >`
        SELECT q.id, q.rfq_id AS "rfqId", q.quote_number AS "quoteNumber", q.status, q.outcome, v.total::text AS total, q.created_at AS "createdAt"
        FROM public.quotations q
        JOIN public.quote_versions v ON v.tenant_id = q.tenant_id AND v.quotation_id = q.id AND v.version = q.current_version
        LEFT JOIN public.rfqs r ON r.tenant_id = q.tenant_id AND r.id = q.rfq_id
        WHERE q.customer_id = ${id}::uuid
          AND (${!limited} OR coalesce(q.owner_user_id, r.owner_user_id) IS NULL OR coalesce(q.owner_user_id, r.owner_user_id) = ${session.userId}::uuid)
        ORDER BY q.created_at DESC LIMIT 50
      `;
      const orders = await tx.inboundOrder.findMany({
        where: { customer_id: id, ...(limited ? { quote_id: { in: quotes.map((q) => q.id) } } : {}) },
        select: { id: true, buyer_po_number: true, status: true, created_at: true },
        orderBy: { created_at: 'desc' },
        take: 20,
      });
      return { customer, rules, aliases, history, quotes, orders };
    });
  }

  @Post(':id/contacts')
  @RequirePermission('quote:edit')
  async addContact(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') customerId: string,
    @Body(new ZodValidationPipe(AddContactSchema)) body: z.infer<typeof AddContactSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.customerContact.create({
        data: {
          tenant_id: session.tenantId,
          customer_id: customerId,
          name: body.name,
          email_norm: body.email ? normEmail(body.email) : null,
          phone_e164: body.phoneE164 ?? null,
        },
      });
    });
  }
}

