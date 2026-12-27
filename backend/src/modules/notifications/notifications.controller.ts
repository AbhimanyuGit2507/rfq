import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AfterPlanEnded, CurrentSession } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

/** Someone who can only look cannot act on what belongs to nobody, and must not clear it for the others. */
const theirs = (s: AuthenticatedSession) => ({ OR: [{ user_id: s.userId }, ...(s.role === 'readonly' ? [] : [{ user_id: null }])] });

const ReadSchema = z.object({ ids: z.array(z.string().uuid()).max(100).optional() });

/** What happened that this person should know about: theirs, and what belongs to nobody yet. */
@Controller('v1/notifications')
export class NotificationsController {
  constructor(private readonly tenancy: TenancyService) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const mine = theirs(session);
      const [items, unread] = await Promise.all([
        tx.notification.findMany({ where: mine, orderBy: { created_at: 'desc' }, take: 30 }),
        tx.notification.count({ where: { ...mine, read_at: null } }),
      ]);
      // One notice a week says that there are exceptions. How many are open changes in between, so it is counted again.
      const found = items.filter((n) => n.kind === 'money.found');
      const count = found.length > 0 ? await tx.moneyFinding.count({ where: { status: 'open' } }) : 0;
      const gone = found.filter((n, i) => i > 0 || count === 0);
      return {
        unread: unread - gone.filter((n) => !n.read_at).length,
        items: items.filter((n) => !gone.includes(n)).map((n) => ({ id: n.id, kind: n.kind, payload: n.kind === 'money.found' ? { ...(n.payload as object), count } : n.payload, readAt: n.read_at, createdAt: n.created_at })),
      };
    });
  }

  @AfterPlanEnded()
  @Post('read')
  async markRead(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ReadSchema)) body: z.infer<typeof ReadSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const { count } = await tx.notification.updateMany({
        where: {
          ...theirs(session),
          read_at: null,
          ...(body.ids ? { id: { in: body.ids } } : {}),
        },
        data: { read_at: new Date() },
      });
      return { count };
    });
  }
}
