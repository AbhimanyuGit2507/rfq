import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { page, pageLimit } from '../../common/page-limit.js';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { assertVisible, visiblePage } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { OrdersService } from './orders.service.js';

const ResolveDiffSchema = z.object({
  diffId: z.string().uuid(),
  /** accept_po, keep_quote, remove_line or waive. Not needed when an item or a quoted line is chosen. */
  resolution: z.string().min(1).default('choose_item'),
  /** The item a person chose for a line that could not be matched with certainty. */
  catalogItemId: z.string().uuid().optional(),
  /** The quoted line without a catalog item that this one is. */
  quoteLineId: z.string().uuid().optional(),
});

const LinkQuoteSchema = z.object({ quotationId: z.string().uuid(), version: z.number().int().positive().optional() });

const ChangeLineSchema = z
  .object({
    qty: z.string().trim().regex(/^\d{1,12}(\.\d{1,4})?$/, 'Give the quantity as a number').refine((q) => Number(q) > 0, 'The quantity has to be more than zero').optional(),
    uom: z.string().trim().min(1).max(40).optional(),
    catalogItemId: z.string().uuid().optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), 'Nothing to change');
const said = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
const ChangeDetailsSchema = z.object({ buyerPoNumber: said(100), shipTo: said(500) });
const ReconsiderSchema = z.object({ diffId: z.string().uuid() });

@Controller('v1/orders')
export class OrdersController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly orders: OrdersService,
  ) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession, @Query('status') status?: string, @Query('limit') limitRaw?: string) {
    const limit = pageLimit(limitRaw, 100);
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const visible = await visiblePage(tx, session, 'order', { limit: limit + 1, status });
      const rows = await tx.inboundOrder.findMany({
        where: {
          ...(status === 'open' ? { OR: [{ status: 'pending_review' }, { status: 'approved', exported_at: null }] } : status ? { status } : {}),
          ...(visible ? { id: { in: visible } } : {}) },
        include: { differences: true, lines: true },
        orderBy: { created_at: 'desc' },
        take: limit + 1,
      });
      const { items, hasMore } = page(rows, limit);
      const customers = await tx.customer.findMany({
        where: { id: { in: items.flatMap((o) => o.customer_id ?? []) } },
        select: { id: true, name: true },
      });
      return { items: items.map((o) => ({ ...o, customer: customers.find((c) => c.id === o.customer_id) ?? null })), hasMore };
    });
  }

  @Get(':id')
  async detail(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.orders.view(session.tenantId, id);
  }

  @Get(':id/quotes')
  async quotes(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.orders.linkableQuotes(session, id);
  }

  @Post(':id/resolve')
  @RequirePermission('quote:edit')
  async resolve(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') orderId: string,
    @Body(new ZodValidationPipe(ResolveDiffSchema)) body: z.infer<typeof ResolveDiffSchema>,
  ) {
    return this.orders.resolveDifference(
      session.tenantId,
      orderId,
      body,
      session.userId,
      session.permissions.includes('quote:approve_exceptions'),
    );
  }

  @Post(':id/reconsider')
  @RequirePermission('quote:edit')
  async reconsider(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string, @Body(new ZodValidationPipe(ReconsiderSchema)) body: z.infer<typeof ReconsiderSchema>) {
    return this.orders.reconsider(session.tenantId, id, body.diffId);
  }

  @Patch(':id')
  @RequirePermission('quote:edit')
  async change(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string, @Body(new ZodValidationPipe(ChangeDetailsSchema)) body: z.infer<typeof ChangeDetailsSchema>) {
    return this.orders.changeDetails(session.tenantId, id, body, session.userId);
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('quote:edit')
  async changeLine(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(new ZodValidationPipe(ChangeLineSchema)) body: z.infer<typeof ChangeLineSchema>,
  ) {
    return this.orders.changeLine(session.tenantId, id, lineId, body, session.userId);
  }

  @Post(':id/cancel')
  @RequirePermission('quote:edit')
  async cancel(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.orders.cancelOrder(session.tenantId, id, session.userId);
  }

  @Post(':id/reopen')
  @RequirePermission('quote:edit')
  async reopen(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.orders.reopenOrder(session.tenantId, id, session.userId);
  }

  @Post(':id/link')
  @RequirePermission('quote:edit')
  async link(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') orderId: string,
    @Body(new ZodValidationPipe(LinkQuoteSchema)) body: z.infer<typeof LinkQuoteSchema>,
  ) {
    await this.tenancy.withTenant(session.tenantId, (tx) => assertVisible(tx, session, 'quotation', body.quotationId));
    return this.orders.linkQuote(session.tenantId, orderId, body.quotationId, session.userId, body.version);
  }

  @Post(':id/approve')
  @RequirePermission('quote:submit')
  async approve(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.approveOrder(session.tenantId, orderId, session.userId);
  }

  @Get(':id/confirmation')
  async confirmation(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.confirmation(session.tenantId, orderId);
  }

  @Post(':id/write')
  @RequirePermission('erp:write')
  async write(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.writeSalesOrder(session.tenantId, orderId, session.userId);
  }

  /** A person entered the order in the ERP by hand. */
  @Post(':id/entered')
  @RequirePermission('quote:edit')
  async entered(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.markEntered(session.tenantId, orderId, session.userId);
  }
}

