import { Body, Controller, Get, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { PaginationQuerySchema } from '@cd/contracts';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { isLimitedToOwn } from '../auth/request-visibility.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { AuditService } from '../audit/audit.service.js';
import { assertCanHaveCustomers, namesOf } from '../workspace/ownership.js';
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

const PatchCustomerSchema = z.object({ ownerUserId: z.string().uuid().nullable() });

@Controller('v1/customers')
export class CustomersController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
  ) {}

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
      const names = await namesOf(tx, items.map((c) => c.owner_user_id));
      const quotedOf = new Map(quoted.map((c) => [c.customer_id, c]));
      return {
        items: items.map((c) => ({
          ...c,
          owner_name: c.owner_user_id ? names.get(c.owner_user_id) ?? null : null,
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

  /** Whose customer it is. New requests from them go to that person. */
  @Patch(':id')
  @RequirePermission('rules:manage')
  async patch(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PatchCustomerSchema)) body: z.infer<typeof PatchCustomerSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      await assertCanHaveCustomers(tx, body.ownerUserId);
      const { count } = await tx.customer.updateMany({ where: { id }, data: { owner_user_id: body.ownerUserId, updated_at: new Date() } });
      if (!count) throw new AppError('NOT_FOUND', 'Customer not found', HttpStatus.NOT_FOUND);
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'customer.rep',
        entity: 'customer',
        entityId: id,
        after: body,
      });
      return { ok: true };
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
      const owner = customer.owner_user_id;
      return { customer: { ...customer, owner_name: owner ? ((await namesOf(tx, [owner])).get(owner) ?? null) : null }, rules, history, quotes, orders };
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

