import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { page, pageLimit } from '../../common/page-limit.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { CustomerMemoryService } from './customer-memory.service.js';
import { MatchingService } from './matching.service.js';

const PatchAliasSchema = z.object({
  status: z.enum(['active', 'conflict', 'retired']).optional(),
  catalogItemId: z.string().uuid().optional(),
});

const BootstrapSchema = z.object({
  entries: z
    .array(
      z.object({
        customerId: z.string().uuid().nullable().optional(),
        sku: z.string().min(1),
        buyerDescription: z.string().min(1),
      }),
    )
    .min(1),
});

@Controller('v1/aliases')
export class AliasesController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly matching: MatchingService,
  ) {}

  @Get()
  async list(
    @CurrentSession() session: AuthenticatedSession,
    @Query('status') status?: string,
    @Query('source') source?: string,
    @Query('customerId') customerId?: string,
    @Query('limit') limitRaw?: string,
    @Query('q') q = '',
  ) {
    const limit = pageLimit(limitRaw, 100);
    const words = q.trim().toLowerCase().slice(0, 100).split(/\s+/).filter(Boolean);
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rows = await tx.skuAlias.findMany({
        where: {
          ...(status ? { status } : {}),
          ...(source ? { source } : {}),
          ...(customerId ? { customer_id: customerId } : {}),
          AND: words.map((w) => {
            const has = { contains: w, mode: 'insensitive' as const };
            return { OR: [{ raw_text_norm: has }, { catalog_item: { OR: [{ sku: has }, { name: has }] } }] };
          }),
        },
        include: { catalog_item: { select: { sku: true, name: true } } },
        orderBy: [{ status: 'asc' }, { updated_at: 'desc' }],
        take: limit + 1,
      });
      const { items, hasMore } = page(rows, limit);
      const customers = await tx.customer.findMany({
        where: { id: { in: items.flatMap((a) => a.customer_id ?? []) } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(customers.map((c) => [c.id, c.name]));
      return { items: items.map((a) => ({ ...a, customerName: nameOf.get(a.customer_id ?? '') ?? null })), hasMore };
    });
  }

  @Patch(':id')
  @RequirePermission('aliases:manage')
  async patch(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PatchAliasSchema)) body: z.infer<typeof PatchAliasSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const existing = await tx.skuAlias.findUnique({ where: { id } });
      if (!existing) throw new AppError('NOT_FOUND', 'Alias not found', HttpStatus.NOT_FOUND);
      return tx.skuAlias.update({
        where: { id },
        data: {
          ...(body.status ? { status: body.status } : {}),
          ...(body.catalogItemId ? { catalog_item_id: body.catalogItemId } : {}),
          verified_by: session.userId,
          updated_at: new Date(),
        },
      });
    });
  }

  @Post('bootstrap')
  @RequirePermission('aliases:manage')
  async bootstrap(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(BootstrapSchema)) body: z.infer<typeof BootstrapSchema>,
  ) {
    return this.matching.bootstrapFromPastQuotes({
      tenantId: session.tenantId,
      entries: body.entries,
    });
  }
}

const MemorySchema = z.object({ on: z.boolean() });
const KindSchema = z.enum(['wordings', 'numbers']);

/** What is remembered about one customer. */
@Controller('v1/customers/:customerId/memory')
export class CustomerMemoryController {
  constructor(private readonly memory: CustomerMemoryService) {}

  @Get()
  view(@CurrentSession() session: AuthenticatedSession, @Param('customerId') customerId: string) {
    return this.memory.view(session.tenantId, customerId);
  }

  @Patch()
  @RequirePermission('aliases:manage')
  async setOn(
    @CurrentSession() session: AuthenticatedSession,
    @Param('customerId') customerId: string,
    @Body(new ZodValidationPipe(MemorySchema)) body: z.infer<typeof MemorySchema>,
  ) {
    await this.memory.setOn(session, customerId, body.on);
    return { on: body.on };
  }

  @Delete()
  @RequirePermission('aliases:manage')
  forgetAll(@CurrentSession() session: AuthenticatedSession, @Param('customerId') customerId: string) {
    return this.memory.forgetAll(session, customerId);
  }

  @Delete(':kind/:id')
  @RequirePermission('aliases:manage')
  async forgetOne(
    @CurrentSession() session: AuthenticatedSession,
    @Param('customerId') customerId: string,
    @Param('kind', new ZodValidationPipe(KindSchema)) kind: z.infer<typeof KindSchema>,
    @Param('id') id: string,
  ) {
    await this.memory.forgetOne(session, customerId, kind, id);
    return { ok: true };
  }
}
