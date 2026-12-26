import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { hasPermission, MONEY_KINDS } from '@cd/contracts';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { MoneyService } from './money.service.js';

const ListSchema = z.object({
  kind: z.enum(MONEY_KINDS).optional(),
  status: z.enum(['open', 'done', 'dismissed']).default('open'),
  /** Only what was assigned to whoever asks. */
  mine: z.enum(['true', 'false']).default('false'),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const CsvSchema = ListSchema.pick({ status: true, mine: true }).extend({ kind: z.enum(MONEY_KINDS) });
const SettleSchema = z.object({ status: z.enum(['open', 'done', 'dismissed']), note: z.string().trim().max(500).nullish() });
const TurnSchema = z.object({ on: z.boolean() });
const LimitsSchema = z.object({ kind: z.enum(MONEY_KINDS), on: z.boolean(), amount: z.number(), value: z.number().nullable() });
const AssignSchema = z.union([z.strictObject({ id: z.uuid(), to: z.uuid().nullable() }), z.strictObject({ kind: z.enum(MONEY_KINDS), to: z.uuid().nullable() })]);

/** Whoever may not see the reports sees the exceptions they were given, whatever they ask for. */
const ownOnly = (session: AuthenticatedSession, mine: string) => (mine === 'true' || !hasPermission(session.role, 'money:view') ? session.userId : undefined);

@Controller('v1/money')
export class MoneyController {
  constructor(private readonly money: MoneyService) {}

  @Get()
  @RequirePermission('money:assigned')
  overview(@CurrentSession() session: AuthenticatedSession) {
    return this.money.overviewFor(session);
  }

  @Get('findings')
  @RequirePermission('money:assigned')
  list(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(ListSchema)) q: z.infer<typeof ListSchema>) {
    const { mine, ...rest } = q;
    return this.money.list(session.tenantId, { ...rest, assignedTo: ownOnly(session, mine) });
  }

  @Get('findings.csv')
  @RequirePermission('money:assigned')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="exceptions.csv"')
  csv(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(CsvSchema)) q: z.infer<typeof CsvSchema>) {
    return this.money.csv(session.tenantId, q.kind, q.status, ownOnly(session, q.mine));
  }

  @Post('findings/:id')
  @HttpCode(200)
  @RequirePermission('money:assigned')
  async settle(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(SettleSchema)) body: z.infer<typeof SettleSchema>,
  ) {
    await this.money.settle(session, { id, ...body });
    return { ok: true };
  }

  @Post('assign')
  @HttpCode(200)
  @RequirePermission('money:view')
  async assign(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(AssignSchema)) { to, ...what }: z.infer<typeof AssignSchema>) {
    await this.money.assign(session, what, to);
    return { ok: true };
  }

  @Post('limits')
  @HttpCode(200)
  @RequirePermission('thresholds:manage')
  async limits(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(LimitsSchema)) { kind, ...limits }: z.infer<typeof LimitsSchema>) {
    await this.money.setLimits(session, kind, limits);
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
