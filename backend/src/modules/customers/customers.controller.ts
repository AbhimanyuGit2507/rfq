import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { PaginationQuerySchema } from '@cd/contracts';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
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
          ? { name: { contains: search, mode: 'insensitive' } }
          : undefined,
        take: q.limit + 1,
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        orderBy: { name: 'asc' },
      });
      const hasMore = rows.length > q.limit;
      const items = hasMore ? rows.slice(0, q.limit) : rows;
      return {
        items,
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
        take: 50,
      });
      return { customer, rules, aliases, history };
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

