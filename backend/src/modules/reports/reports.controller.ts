import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { ResultsService } from './results.service.js';
import { ReplayService } from './replay.service.js';
import type { Response } from 'express';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

/** A few at a time, so the page can show progress and no request runs for minutes. */
const ReplaySchema = z.object({
  offset: z.number().int().min(0).max(500).default(0),
  limit: z.number().int().min(1).max(5).default(5),
  useWording: z.boolean().default(false),
});

/** Read from a file by /v1/lists, a few at a time. */
const PastQuotesSchema = z.object({
  lines: z
    .array(
      z.object({
        row: z.number().int(),
        quote: z.string().max(200).nullable(),
        customer: z.string().max(300).nullable(),
        asked: z.string().min(1).max(2_000),
        partNumber: z.string().max(200).nullable(),
        qty: z.string().regex(/^\d+(\.\d+)?$/).nullable(),
        uom: z.string().max(50).nullable(),
        item: z.string().min(1).max(200),
        price: z.string().regex(/^\d+(\.\d+)?$/).nullable(),
      }),
    )
    .min(1)
    .max(50),
});

@Controller('v1/reports')
export class ReportsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly replays: ReplayService,
    private readonly results: ResultsService,
  ) {}

  @Post('replay')
  @RequirePermission('audit:view')
  async replay(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(ReplaySchema)) body: z.infer<typeof ReplaySchema>) {
    return this.replays.run(session.tenantId, body);
  }

  @Post('past-quotes')
  @RequirePermission('audit:view')
  async pastQuotes(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(PastQuotesSchema)) body: z.infer<typeof PastQuotesSchema>) {
    return { lines: await this.replays.pastQuotes(session.tenantId, body.lines), pricesOnlyIn: await this.replays.pricesOnlyIn(session.tenantId) };
  }

  @Get(':name')
  @RequirePermission('audit:view')
  async getReport(
    @CurrentSession() session: AuthenticatedSession,
    @Param('name') name: string,
    @Query('format') format?: string,
    @Query('days') period?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const data = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const days = Number(period);
      const from = Number.isInteger(days) && days > 0 && days <= 3650 ? new Date(Date.now() - days * 86_400_000) : null;
      const [exceptions, meters, llmAgg] = [
        await tx.quoteException.groupBy({ by: ['code'], _count: { _all: true }, ...(from ? { where: { created_at: { gte: from } } } : {}) }),
        await tx.usageMeter.findMany({ orderBy: { period: 'desc' }, take: 120 }),
        await tx.$queryRaw<Array<{ calls: string; cost: string | null }>>`
          SELECT count(*)::text AS calls, coalesce(sum(cost_usd), 0)::text AS cost FROM public.llm_calls
          WHERE created_at >= ${from ?? new Date(0)}`,
      ];
      return {
        report: name,
        ...(await this.results.between(tx, from)),
        over: await this.results.over(tx, from ? days : null),
        exceptionCounts: Object.fromEntries(exceptions.map((e) => [e.code, e._count._all])),
        usageMeters: meters.map((m) => ({ period: m.period, metric: m.metric, value: m.value.toString() })),
        llmCalls: llmAgg[0]?.calls ?? '0',
        llmCostUsd: llmAgg[0]?.cost ?? '0',
      };
    });

    if (format === 'csv' && res) {
      const esc = (v: unknown) => {
        const s = String(v ?? '');
        const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
        return `"${safe.replace(/"/g, '""')}"`;
      };
      const csv = [
        'metric,value',
        `rfqCount,${esc(data.rfqCount)}`,
        `quoteCount,${esc(data.quoteCount)}`,
        `approvedOrSentCount,${esc(data.approvedOrSentCount)}`,
        `medianTimeToDraftMins,${esc(data.medianTimeToDraftMins)}`,
        `winRate,${esc(data.winRate)}`,
        `untouchedLineShare,${esc(data.untouchedLineShare)}`,
        `totalSentValue,${esc(data.totalSentValue)}`,
        `avgBlendedMargin,${esc(data.avgBlendedMargin)}`,
        `llmCostUsd,${esc(data.llmCostUsd)}`,
      ].join('\n');
      const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="report-${safeName}.csv"`);
      return csv;
    }

    return data;
  }
}

