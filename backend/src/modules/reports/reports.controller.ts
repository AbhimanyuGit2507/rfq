import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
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
  ) {}

  @Post('replay')
  @RequirePermission('audit:view')
  async replay(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(ReplaySchema)) body: z.infer<typeof ReplaySchema>) {
    return this.replays.run(session.tenantId, body);
  }

  @Post('past-quotes')
  @RequirePermission('audit:view')
  async pastQuotes(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(PastQuotesSchema)) body: z.infer<typeof PastQuotesSchema>) {
    return { lines: await this.replays.pastQuotes(session.tenantId, body.lines) };
  }

  @Get(':name')
  @RequirePermission('audit:view')
  async getReport(
    @CurrentSession() session: AuthenticatedSession,
    @Param('name') name: string,
    @Query('format') format?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const data = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const [rfqs, quotations, versions, exceptions, meters, llmAgg] = await Promise.all([
        tx.rfq.findMany({ select: { id: true, received_at: true, drafted_at: true, status: true } }),
        tx.quotation.findMany({ select: { id: true, status: true, outcome: true, owner_user_id: true } }),
        tx.quoteVersion.findMany({
          where: { status: { in: ['approved', 'sent'] } },
          select: {
            total: true,
            blended_margin: true,
            sent_at: true,
            approved_at: true,
            created_at: true,
            lines: { select: { match_stage: true } },
          },
        }),
        tx.quoteException.findMany({ select: { code: true, severity: true } }),
        tx.usageMeter.findMany({ orderBy: { period: 'desc' } }),
        tx.$queryRaw<Array<{ calls: string; cost: string | null }>>`
          SELECT count(*)::text AS calls, coalesce(sum(cost_usd), 0)::text AS cost FROM public.llm_calls
        `,
      ]);

      const timeToDraftMins = rfqs
        .filter((r) => r.drafted_at)
        .map((r) => (r.drafted_at!.getTime() - r.received_at.getTime()) / 60_000)
        .sort((a, b) => a - b);
      const medianDraftMins =
        timeToDraftMins.length > 0 ? timeToDraftMins[Math.floor(timeToDraftMins.length / 2)]! : 0;

      const decided = quotations.filter((q) => q.outcome !== null);
      const wonCount = decided.filter((q) => q.outcome === 'won').length;
      const winRate = decided.length > 0 ? Number((wonCount / decided.length).toFixed(4)) : null;

      const totalSentValue = versions.reduce((acc, v) => acc + Number(v.total ?? 0), 0);
      const avgMargin =
        versions.length > 0
          ? Number(
              (
                versions.reduce((acc, v) => acc + Number(v.blended_margin ?? 0), 0) / versions.length
              ).toFixed(4),
            )
          : 0;

      const totalLines = versions.reduce((acc, v) => acc + v.lines.length, 0);
      const nonManualLines = versions.reduce(
        (acc, v) => acc + v.lines.filter((l) => l.match_stage !== 'MANUAL').length,
        0,
      );
      // The share of lines the rep left as drafted. It is not accuracy: a wrong line nobody noticed counts too.
      const untouchedLineShare = totalLines > 0 ? Number((nonManualLines / totalLines).toFixed(4)) : null;

      const exceptionCounts: Record<string, number> = {};
      for (const e of exceptions) {
        exceptionCounts[e.code] = (exceptionCounts[e.code] ?? 0) + 1;
      }

      return {
        report: name,
        rfqCount: rfqs.length,
        quoteCount: quotations.length,
        approvedOrSentCount: versions.length,
        medianTimeToDraftMins: Number(medianDraftMins.toFixed(2)),
        winRate,
        untouchedLineShare,
        totalSentValue: totalSentValue.toFixed(2),
        avgBlendedMargin: avgMargin,
        exceptionCounts,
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

