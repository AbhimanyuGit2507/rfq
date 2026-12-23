import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { visiblePage } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { FollowupsService } from './followups.service.js';

@Controller('v1/followups')
export class FollowupsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly followups: FollowupsService,
  ) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession, @Query('status') status?: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const visible = await visiblePage(tx, session, 'followup', { limit: 100, oldestFirst: true, status });
      const items = await tx.followup.findMany({
        where: { ...(status ? { status } : {}), ...(visible ? { id: { in: visible } } : {}) },
        orderBy: [{ due_at: 'asc' }],
        take: 100,
      });
      return { items };
    });
  }

  @Post('tick')
  @RequirePermission('quote:edit')
  async tick(@CurrentSession() session: AuthenticatedSession) {
    return this.followups.runTick(session.tenantId);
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

