import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { page, pageLimit } from '../../common/page-limit.js';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { visiblePage } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { FollowupsService } from './followups.service.js';

const TextSchema = z.object({ subject: z.string().trim().min(1).max(300), body: z.string().trim().min(1).max(10_000) });

@Controller('v1/followups')
export class FollowupsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly followups: FollowupsService,
  ) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession, @Query('status') status?: string, @Query('limit') limitRaw?: string) {
    const limit = pageLimit(limitRaw, 50);
    // What is still to do: the most overdue first. What has been: the latest first.
    const oldestFirst = status === 'drafted' || status === 'scheduled';
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const visible = await visiblePage(tx, session, 'followup', { limit: limit + 1, oldestFirst, status });
      const rows = await tx.followup.findMany({
        where: { ...(status ? { status } : {}), ...(visible ? { id: { in: visible } } : {}) },
        orderBy: [{ due_at: oldestFirst ? 'asc' : 'desc' }],
        take: limit + 1,
      });
      const { items, hasMore } = page(rows, limit);
      const quotes = await tx.quotation.findMany({
        where: { id: { in: items.map((f) => f.quotation_id) } },
        select: {
          id: true,
          quote_number: true,
          customer_id: true,
          versions: { orderBy: { version: 'desc' }, take: 1, select: { total: true } },
        },
      });
      const customers = await tx.customer.findMany({
        where: { id: { in: quotes.flatMap((q) => q.customer_id ?? []) } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(customers.map((c) => [c.id, c.name]));
      const quoteOf = new Map(quotes.map((q) => [q.id, q]));
      return {
        items: items.map((f) => {
          const q = quoteOf.get(f.quotation_id);
          return {
            ...f,
            quoteNumber: q?.quote_number ?? null,
            customerName: nameOf.get(q?.customer_id ?? '') ?? null,
            total: q?.versions[0]?.total?.toFixed(2) ?? null,
          };
        }),
        hasMore,
      };
    });
  }

  @Post('tick')
  @RequirePermission('quote:edit')
  async tick(@CurrentSession() session: AuthenticatedSession) {
    return this.followups.runTick(session.tenantId);
  }

  /** The wording, before it goes out. */
  @Patch(':id')
  @RequirePermission('quote:edit')
  async edit(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string, @Body(new ZodValidationPipe(TextSchema)) body: z.infer<typeof TextSchema>) {
    return this.followups.editText(session.tenantId, id, session.userId, body);
  }

  @Post(':id/skip')
  @RequirePermission('quote:edit')
  async skip(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.followups.updateStatus(session.tenantId, id, session.userId, 'skip');
  }

  @Post(':id/cancel')
  @RequirePermission('quote:edit')
  async cancel(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.followups.updateStatus(session.tenantId, id, session.userId, 'cancel');
  }

  @Post(':id/mark-sent')
  @RequirePermission('quote:send')
  async markSent(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.followups.updateStatus(session.tenantId, id, session.userId, 'mark-sent');
  }
}

