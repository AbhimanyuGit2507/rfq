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

export interface Period {
  /** The first day of the period, such as 2026-12-01. */
  from: string;
  requests: number;
  /** Quotes approved or sent, and what they add up to. */
  quotes: number;
  value: string;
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
      SELECT count(*)::int AS n, count(*) FILTER (WHERE coalesce(l.match_stage, '') NOT IN ('MANUAL', 'SUBSTITUTE'))::int AS untouched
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

  /** The same counts for each day, week or month, whichever reads best, with the empty ones kept. */
  async over(tx: TenantTx, days: number | null): Promise<{ step: 'day' | 'week' | 'month'; rows: Period[] }> {
    const step = days === null || days > 180 ? 'month' : days > 31 ? 'week' : 'day';
    const since = days === null ? null : new Date(Date.now() - days * 86_400_000);
    const rows = await tx.$queryRaw<Period[]>`
      WITH came AS (
        SELECT date_trunc(${step}, received_at AT TIME ZONE 'UTC') AS p, count(*)::int AS n
        FROM public.rfqs WHERE received_at >= coalesce(${since}::timestamptz, '-infinity') GROUP BY 1
      ), quoted AS (
        SELECT date_trunc(${step}, coalesce(approved_at, created_at) AT TIME ZONE 'UTC') AS p, count(*)::int AS n, sum(total) AS total
        FROM public.quote_versions
        WHERE status IN ('approved', 'sent') AND coalesce(approved_at, created_at) >= coalesce(${since}::timestamptz, '-infinity') GROUP BY 1
      ), span AS (
        SELECT generate_series(
          date_trunc(${step}, coalesce(${since}::timestamptz AT TIME ZONE 'UTC', (SELECT min(p) FROM (SELECT p FROM came UNION SELECT p FROM quoted) b), now() AT TIME ZONE 'UTC')),
          date_trunc(${step}, now() AT TIME ZONE 'UTC'),
          ('1 ' || ${step})::interval) AS p
      )
      SELECT to_char(span.p, 'YYYY-MM-DD') AS "from", coalesce(came.n, 0)::int AS requests, coalesce(quoted.n, 0)::int AS quotes,
             coalesce(quoted.total, 0)::numeric(18,2)::text AS value
      FROM span LEFT JOIN came USING (p) LEFT JOIN quoted USING (p) ORDER BY span.p`;
    return { step, rows };
  }
}
