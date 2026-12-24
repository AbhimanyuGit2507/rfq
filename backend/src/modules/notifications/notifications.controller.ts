import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const ReadSchema = z.object({ ids: z.array(z.string().uuid()).max(100).optional() });

/** What happened that this person should know about: theirs, and what belongs to nobody yet. */
@Controller('v1/notifications')
export class NotificationsController {
  constructor(private readonly tenancy: TenancyService) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const mine = { OR: [{ user_id: session.userId }, { user_id: null }] };
      const [items, unread] = await Promise.all([
        tx.notification.findMany({ where: mine, orderBy: { created_at: 'desc' }, take: 30 }),
        tx.notification.count({ where: { ...mine, read_at: null } }),
      ]);
      return {
        unread,
        items: items.map((n) => ({ id: n.id, kind: n.kind, payload: n.payload, readAt: n.read_at, createdAt: n.created_at })),
      };
    });
  }

  @Post('read')
  async markRead(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ReadSchema)) body: z.infer<typeof ReadSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const { count } = await tx.notification.updateMany({
        where: {
          OR: [{ user_id: session.userId }, { user_id: null }],
          read_at: null,
          ...(body.ids ? { id: { in: body.ids } } : {}),
        },
        data: { read_at: new Date() },
      });
      return { count };
    });
  }
}
