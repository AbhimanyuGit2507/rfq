import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { MONEY_KINDS } from '@cd/contracts';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { MoneyService } from './money.service.js';

const ListSchema = z.object({
  kind: z.enum(MONEY_KINDS).optional(),
  status: z.enum(['open', 'done', 'dismissed']).default('open'),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const CsvSchema = ListSchema.pick({ status: true }).extend({ kind: z.enum(MONEY_KINDS) });
const SettleSchema = z.object({ status: z.enum(['open', 'done', 'dismissed']), note: z.string().trim().max(500).nullish() });
const TurnSchema = z.object({ on: z.boolean() });

@Controller('v1/money')
export class MoneyController {
  constructor(private readonly money: MoneyService) {}

  @Get()
  @RequirePermission('money:view')
  overview(@CurrentSession() session: AuthenticatedSession) {
    return this.money.overview(session.tenantId);
  }

  @Get('findings')
  @RequirePermission('money:view')
  list(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(ListSchema)) q: z.infer<typeof ListSchema>) {
    return this.money.list(session.tenantId, q);
  }

  @Get('findings.csv')
  @RequirePermission('money:view')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="exceptions.csv"')
  csv(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(CsvSchema)) q: z.infer<typeof CsvSchema>) {
    return this.money.csv(session.tenantId, q.kind, q.status);
  }

  @Post('findings/:id')
  @HttpCode(200)
  @RequirePermission('money:view')
  async settle(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(SettleSchema)) body: z.infer<typeof SettleSchema>,
  ) {
    await this.money.settle({ tenantId: session.tenantId, userId: session.userId, id, ...body });
    return { ok: true };
  }

  /** Whether the app may read and keep invoices, bills and orders at all. */
  @Post('records')
  @HttpCode(200)
  @RequirePermission('admin:connectors')
  async turn(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(TurnSchema)) body: z.infer<typeof TurnSchema>) {
    await this.money.turn(session.tenantId, session.userId, body.on);
    return { ok: true };
  }
}
