import React, { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { apiFetch } from '../api/client';
import { HexMark } from '../components/HexMark';
import { type Over, QuotedChart } from '../components/QuotedChart';
import { Loading, LoadFailed, PageHeader } from '../components/ui';
import { formatMinutes, formatMoney } from '../lib/format';

export function ReportsPage() {
  const [days, setDays] = useState('30');
  const { data, isError, refetch } = useQuery({
    queryKey: ['reports', 'executive', days],
    placeholderData: keepPreviousData,
    queryFn: () =>
      apiFetch<{
        rfqCount: number;
        quoteCount: number;
        approvedOrSentCount: number;
        medianTimeToDraftMins: number;
        winRate: number | null;
        untouchedLineShare: number | null;
        totalSentValue: string;
        avgBlendedMargin: number | null;
        llmCalls: string;
        llmCostUsd: string;
        over: Over;
      }>(`/v1/reports/executive?days=${days}`),
  });

  return (
    <div className="min-h-full">
      <PageHeader
        title="Results"
        actions={
          <>
            <select aria-label="Period" className="field w-auto py-1.5" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="365">Last 12 months</option>
              <option value="0">All time</option>
            </select>
            <a href={`/v1/reports/executive?format=csv&days=${days}`} className="btn">
              <Download className="h-3.5 w-3.5" /> Download CSV
            </a>
          </>
        }
      />

      <div className="page space-y-5">
        {!data && (isError ? <LoadFailed what="the results" onRetry={() => void refetch()} /> : <Loading what="the results" />)}
        {data && (
          <section aria-label="Results" className="sheet">
            <dl className="grid divide-slate-200 max-sm:divide-y sm:grid-cols-2 lg:grid-cols-4 lg:divide-x">
              <Figure
                label="Quoted value"
                value={formatMoney(data.totalSentValue)}
                hint={data.avgBlendedMargin === null ? 'Margin unknown' : `${(data.avgBlendedMargin * 100).toFixed(1)}% average margin`}
              />
              <Figure
                label="Quotes approved or sent"
                value={data.approvedOrSentCount.toLocaleString()}
                hint={`${data.rfqCount.toLocaleString()} requests in, ${data.quoteCount.toLocaleString()} quotes drafted`}
              />
              <Figure
                label="Median time to draft"
                value={formatMinutes(Number(data.medianTimeToDraftMins))}
                hint="From email received to quote drafted"
              />
              <Figure
                label="Lines accepted without changes"
                value={data.untouchedLineShare === null ? 'No lines yet' : `${Math.round(data.untouchedLineShare * 100)}%`}
                hint={data.winRate === null ? 'No quotes won or lost yet' : `${Math.round(data.winRate * 100)}% of decided quotes won`}
              />
            </dl>
            <QuotedChart over={data.over} />
          </section>
        )}
        <ErpState />
      </div>
    </div>
  );
}

/** For managers, who cannot open the settings of the connection. */
function ErpState() {
  const { data } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });
  if (!data?.provider || data.provider === 'CSV') return null;
  return (
    <p className="flex flex-wrap items-center gap-2">
      <HexMark state={data.ok ? 'settled' : 'manager'} className="h-4 w-4 shrink-0" />
      <span className="font-semibold">
        {data.provider === 'ODOO' ? 'Odoo' : 'QuickBooks Desktop'} {data.ok ? 'is connected' : 'cannot be reached'}
      </span>
      {!data.ok && <span className="text-slate-600">{data.message}</span>}
    </p>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="px-5 py-4">
      <dt className="text-slate-600">{label}</dt>
      <dd className="mt-0.5 text-xl font-semibold">{value}</dd>
      <dd className="text-xs text-slate-600">{hint}</dd>
    </div>
  );
}
