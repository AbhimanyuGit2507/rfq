import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { page, pageLimit } from '../../common/page-limit.js';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { assertVisible, visiblePage } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { OrdersService } from './orders.service.js';

const ResolveDiffSchema = z.object({
  diffId: z.string().uuid(),
  /** accept_po, keep_quote, remove_line or waive. Not needed when an item is chosen. */
  resolution: z.string().min(1).default('choose_item'),
  /** The item a person chose for a line that could not be matched with certainty. */
  catalogItemId: z.string().uuid().optional(),
});

const LinkQuoteSchema = z.object({ quotationId: z.string().uuid() });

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
        where: { ...(status ? { status } : {}), ...(visible ? { id: { in: visible } } : {}) },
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
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const order = await tx.inboundOrder.findUnique({
        where: { id },
        include: { lines: { orderBy: { line_no: 'asc' } }, differences: true },
      });
      if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      const linkedQuote = order.quote_id
        ? await tx.quotation.findUnique({
            where: { id: order.quote_id },
            select: { id: true, quote_number: true, rfq_id: true, status: true },
          })
        : null;
      const customer = order.customer_id
        ? await tx.customer.findUnique({ where: { id: order.customer_id }, select: { id: true, name: true } })
        : null;
      return { ...order, linkedQuote, customer };
    });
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

  @Post(':id/link')
  @RequirePermission('quote:edit')
  async link(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') orderId: string,
    @Body(new ZodValidationPipe(LinkQuoteSchema)) body: z.infer<typeof LinkQuoteSchema>,
  ) {
    await this.tenancy.withTenant(session.tenantId, (tx) => assertVisible(tx, session, 'quotation', body.quotationId));
    return this.orders.linkQuote(session.tenantId, orderId, body.quotationId, session.userId);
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
}

