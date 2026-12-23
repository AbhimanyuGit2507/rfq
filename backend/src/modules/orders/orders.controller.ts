import { Body, Controller, Get, HttpStatus, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { OrdersService } from './orders.service.js';

const ResolveDiffSchema = z.object({
  diffId: z.string().uuid(),
  resolution: z.string().min(1),
});

@Controller('v1/orders')
export class OrdersController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly orders: OrdersService,
  ) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.inboundOrder.findMany({
        include: { differences: true, lines: true },
        orderBy: { created_at: 'desc' },
        take: 100,
      });
      return { items };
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
      return { ...order, linkedQuote };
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
      body.diffId,
      body.resolution,
      session.userId,
    );
  }

  @Post(':id/approve')
  @RequirePermission('quote:submit')
  async approve(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.approveOrder(session.tenantId, orderId, session.userId);
  }

  @Post(':id/write')
  @RequirePermission('erp:write')
  async write(@CurrentSession() session: AuthenticatedSession, @Param('id') orderId: string) {
    return this.orders.writeSalesOrder(session.tenantId, orderId, session.userId);
  }
}

