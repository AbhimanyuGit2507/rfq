import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import {
  PriceRuleCreateSchema,
  RulePayloadByType,
  ItemPricingData,
} from '@cd/contracts';
import { resolvePrice } from '@cd/pricing';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { assertCustomer, assertItem } from '../tenancy/belongs.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const TestRuleSchema = z.object({
  ruleType: PriceRuleCreateSchema.shape.ruleType,
  rulePayload: z.record(z.string(), z.unknown()),
  sampleQty: z.string().default('10'),
  sampleUom: z.string().default('EA'),
  listPrice: z.string().default('20.00'),
  standardCost: z.string().default('12.00'),
  priceLevel: z.string().nullable().optional(),
});

const { ruleType, rulePayload } = PriceRuleCreateSchema.shape;
// Without the default a create has: leaving the priority out must not change it.
const PatchRuleSchema = z.object({ ruleType, rulePayload }).partial().extend({ priority: z.number().int().min(0).max(10000).optional() });

const FROM_FILE = {
  everyone: { source: 'FILE_IMPORT', customer_id: null },
  customers: { source: 'FILE_IMPORT', customer_id: { not: null } },
} as const;

@Controller('v1/price-rules')
export class PriceRulesController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.customerPriceRule.findMany({
        orderBy: [{ priority: 'asc' }, { created_at: 'desc' }],
        where: { source: 'ADMIN' },
        take: 1000,
      });
      // Rules read from the ERP are replaced on every sync, so they are counted here and changed there.
      const fromErp = await tx.customerPriceRule.count({ where: { source: 'ERP_IMPORT' } });
      const fromFile = await tx.customerPriceRule.count({ where: { source: 'FILE_IMPORT' } });
      const fromFileForAll = await tx.customerPriceRule.count({ where: FROM_FILE.everyone });
      const levels = await tx.customer.findMany({ where: { is_active: true, price_level: { not: null } }, distinct: ['price_level'], select: { price_level: true }, orderBy: { price_level: 'asc' } });
      const categories = await tx.catalogItem.findMany({ where: { is_active: true, category_code: { not: null } }, distinct: ['category_code'], select: { category_code: true }, orderBy: { category_code: 'asc' }, take: 500 });
      const customers = await tx.customer.findMany({ where: { id: { in: items.flatMap((r) => r.customer_id ?? []) } }, select: { id: true, name: true } });
      const goods = await tx.catalogItem.findMany({ where: { id: { in: items.flatMap((r) => r.catalog_item_id ?? []) } }, select: { id: true, sku: true } });
      const nameOf = new Map(customers.map((c) => [c.id, c.name]));
      const skuOf = new Map(goods.map((g) => [g.id, g.sku]));
      return {
        items: items.map((r) => ({ ...r, customerName: nameOf.get(r.customer_id ?? '') ?? null, itemSku: skuOf.get(r.catalog_item_id ?? '') ?? null })),
        fromErp,
        fromFile,
        fromFileForAll,
        levels: levels.map((l) => l.price_level!),
        categories: categories.map((c) => c.category_code!),
      };
    });
  }

  @Post()
  @RequirePermission('rules:manage')
  async create(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(PriceRuleCreateSchema)) body: z.infer<typeof PriceRuleCreateSchema>,
  ) {
    const payloadSchema = RulePayloadByType[body.ruleType];
    const parsedPayload = payloadSchema.safeParse(body.rulePayload);
    if (!parsedPayload.success) {
      throw new AppError('VALIDATION_FAILED', 'Invalid rule payload for rule type', HttpStatus.BAD_REQUEST, {
        issues: parsedPayload.error.issues,
      });
    }
    if (body.catalogItemId && body.categoryCode) {
      throw new AppError('VALIDATION_FAILED', 'Cannot specify both catalogItemId and categoryCode', HttpStatus.BAD_REQUEST);
    }

    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      await assertCustomer(tx, body.customerId);
      await assertItem(tx, body.catalogItemId);
      const created = await tx.customerPriceRule.create({
        data: {
          tenant_id: session.tenantId,
          customer_id: body.customerId ?? null,
          catalog_item_id: body.catalogItemId ?? null,
          category_code: body.categoryCode ?? null,
          rule_type: body.ruleType,
          rule_payload: parsedPayload.data as object,
          priority: body.priority,
          effective_from: body.effectiveFrom ? new Date(body.effectiveFrom) : null,
          effective_to: body.effectiveTo ? new Date(body.effectiveTo) : null,
          source: 'ADMIN',
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'price_rule.create',
        entity: 'customer_price_rule',
        entityId: created.id,
        after: created,
      });
      return created;
    });
  }

  @Patch(':id')
  @RequirePermission('rules:manage')
  async patch(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PatchRuleSchema)) body: z.infer<typeof PatchRuleSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const existing = await tx.customerPriceRule.findUnique({ where: { id } });
      if (!existing) throw new AppError('NOT_FOUND', 'Price rule not found', HttpStatus.NOT_FOUND);
      const nextType = (body.ruleType ?? existing.rule_type) as keyof typeof RulePayloadByType;
      const nextPayload = body.rulePayload ?? (existing.rule_payload as Record<string, unknown>);
      const parsedPayload = RulePayloadByType[nextType].safeParse(nextPayload);
      if (!parsedPayload.success) {
        throw new AppError('VALIDATION_FAILED', 'Invalid rule payload', HttpStatus.BAD_REQUEST);
      }
      const updated = await tx.customerPriceRule.update({
        where: { id },
        data: {
          rule_type: nextType,
          rule_payload: parsedPayload.data as object,
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          updated_at: new Date(),
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'price_rule.update',
        entity: 'customer_price_rule',
        entityId: id,
        before: existing,
        after: updated,
      });
      return updated;
    });
  }

  /** Prices of a file cannot be told apart one by one, so they go together: those for everyone, or those of customers. */
  @Delete('from-file')
  @RequirePermission('rules:manage')
  async removeFromFile(@CurrentSession() session: AuthenticatedSession, @Query('for') who?: string) {
    const where = FROM_FILE[who as keyof typeof FROM_FILE];
    if (!where) throw new AppError('VALIDATION_FAILED', 'Say whose prices: everyone or customers', HttpStatus.BAD_REQUEST);
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const { count } = await tx.customerPriceRule.deleteMany({ where });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'price_rule.file_removed',
        entity: 'customer_price_rule',
        entityId: who!,
        before: { prices: count },
      });
      return { removed: count };
    });
  }

  @Delete(':id')
  @RequirePermission('rules:manage')
  async remove(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const existing = await tx.customerPriceRule.findUnique({ where: { id } });
      if (!existing) throw new AppError('NOT_FOUND', 'Price rule not found', HttpStatus.NOT_FOUND);
      await tx.customerPriceRule.delete({ where: { id } });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'price_rule.delete',
        entity: 'customer_price_rule',
        entityId: id,
        before: existing,
      });
      return { ok: true };
    });
  }

  @Post('test')
  @RequirePermission('rules:manage')
  async testRule(
    @Body(new ZodValidationPipe(TestRuleSchema)) body: z.infer<typeof TestRuleSchema>,
  ) {
    const parsed = RulePayloadByType[body.ruleType].safeParse(body.rulePayload);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', 'Invalid rule payload', HttpStatus.BAD_REQUEST, {
        issues: parsed.error.issues,
      });
    }
    const sampleItem: ItemPricingData = {
      catalogItemId: '00000000-0000-0000-0000-000000000001',
      sku: 'TEST-SKU',
      baseUom: 'EA',
      conversions: [{ uom: body.sampleUom.toUpperCase(), factor: '1', sellable: true }],
      listPrice: body.listPrice,
      standardCost: body.standardCost,
      costUpdatedAt: null,
      categoryCode: 'test',
      isActive: true,
    };
    return resolvePrice(
      sampleItem,
      { id: 'test-cust', priceLevel: body.priceLevel ?? null },
      body.sampleQty,
      body.sampleUom,
      null,
      [
        {
          id: 'preview',
          customerId: 'test-cust',
          catalogItemId: sampleItem.catalogItemId,
          categoryCode: null,
          ruleType: body.ruleType,
          rulePayload: parsed.data as Record<string, unknown>,
          priority: 1,
          effectiveFrom: null,
          effectiveTo: null,
          source: 'ADMIN',
        },
      ],
      new Date().toISOString().slice(0, 10),
    );
  }
}

