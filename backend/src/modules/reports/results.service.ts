import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../tenancy/tenancy.service.js';

export interface Results {
  rfqCount: number;
  quoteCount: number;
  approvedOrSentCount: number;
  medianTimeToDraftMins: number;
  winRate: number | null;
  wonCount: number;
  untouchedLineShare: number | null;
  totalSentValue: string;
  avgBlendedMargin: number | null;
}

/** What came in, what was quoted and what was won, counted by the database. */
@Injectable()
export class ResultsService {
  async between(tx: TenantTx, from: Date | null, to: Date = new Date()): Promise<Results> {
    const since = from ?? new Date(0);
    const [requests] = await tx.$queryRaw<Array<{ n: number; mins: number | null }>>`
      SELECT count(*)::int AS n,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM drafted_at - received_at) / 60)
               FILTER (WHERE drafted_at IS NOT NULL)::float8 AS mins
      FROM public.rfqs WHERE received_at >= ${since} AND received_at < ${to}`;
    const [quotes] = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM public.quotations WHERE created_at >= ${since} AND created_at < ${to}`;
    const [decided] = await tx.$queryRaw<Array<{ n: number; won: number }>>`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE outcome = 'won')::int AS won
      FROM public.quotations WHERE outcome IS NOT NULL AND updated_at >= ${since} AND updated_at < ${to}`;
    const [sent] = await tx.$queryRaw<Array<{ n: number; total: string; margin: number | null }>>`
      SELECT count(*)::int AS n, coalesce(sum(total), 0)::numeric(18,2)::text AS total, avg(blended_margin)::float8 AS margin
      FROM public.quote_versions
      WHERE status IN ('approved', 'sent') AND coalesce(approved_at, created_at) >= ${since} AND coalesce(approved_at, created_at) < ${to}`;
    const [lines] = await tx.$queryRaw<Array<{ n: number; untouched: number }>>`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE l.match_stage IS DISTINCT FROM 'MANUAL')::int AS untouched
      FROM public.quote_lines l JOIN public.quote_versions v ON v.id = l.version_id
      WHERE v.status IN ('approved', 'sent') AND coalesce(v.approved_at, v.created_at) >= ${since} AND coalesce(v.approved_at, v.created_at) < ${to}`;
    const share = (part: number, of: number) => (of > 0 ? Number((part / of).toFixed(4)) : null);
    return {
      rfqCount: requests!.n,
      quoteCount: quotes!.n,
      approvedOrSentCount: sent!.n,
      medianTimeToDraftMins: Number((requests!.mins ?? 0).toFixed(2)),
      winRate: share(decided!.won, decided!.n),
      wonCount: decided!.won,
      // The share of lines the rep left as drafted. It is not accuracy: a wrong line nobody noticed counts too.
      untouchedLineShare: share(lines!.untouched, lines!.n),
      totalSentValue: sent!.total,
      avgBlendedMargin: sent!.margin === null ? null : Number(sent!.margin.toFixed(4)),
    };
  }
}
