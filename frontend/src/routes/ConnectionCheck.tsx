import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConnectionCheck as Report, ConnectionCheckRow } from '@cd/contracts';
import { Download } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { HexMark } from '../components/HexMark';
import { formatDateTime, formatMoney } from '../lib/format';

const monthName = (month: string) => new Date(`${month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

/** What arrived from the ERP, to hold against its own reports before anybody relies on it. */
export function ConnectionCheck() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['erp-check'], queryFn: () => apiFetch<{ report: Report | null }>('/v1/erp/check') });
  const report = data?.report;

  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      qc.setQueryData(['erp-check'], await apiFetch<{ report: Report }>('/v1/erp/check', { method: 'POST' }));
      void qc.invalidateQueries({ queryKey: ['erp-health'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const areas = [...new Set(report?.rows.map((r) => r.area))];
  const open = report?.rows.filter((r) => r.state !== 'ok').length ?? 0;
  return (
    <section className="mt-6 border-t border-slate-200 pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-prose">
          <h3 className="font-semibold">Connection check</h3>
          <p className="text-slate-600">
            {report
              ? `Checked ${formatDateTime(report.checkedAt)}. ${open === 0 ? 'Nothing needs attention.' : `${open} ${open === 1 ? 'point needs' : 'points need'} attention.`}`
              : 'Shows what arrived from your ERP, so you can compare it with your own reports. It changes nothing in the ERP.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {report && (
            <a href="/v1/erp/check.csv" className="btn">
              <Download className="h-3.5 w-3.5" /> Download CSV
            </a>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => void check()}>
            {busy ? 'Checking…' : report ? 'Check again' : 'Check the connection'}
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-red-700">
          {error}
        </p>
      )}
      {report && (
        <div className="mt-4 space-y-5">
          {areas.map((area) => (
            <div key={area}>
              <h4 className="font-semibold">{area}</h4>
              <ul className="mt-1 divide-y divide-slate-200">
                {report.rows.filter((r) => r.area === area).map((r) => (
                  <Row key={r.name} row={r} />
                ))}
              </ul>
            </div>
          ))}
          {report.months.length > 0 && <Months months={report.months} />}
        </div>
      )}
    </section>
  );
}

function Row({ row }: { row: ConnectionCheckRow }) {
  return (
    <li className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] gap-x-3 py-2">
      <HexMark state={row.state === 'ok' ? 'settled' : 'open'} className="mt-0.5 h-4 w-4" />
      <span className="min-w-0">
        {row.name}
        {row.state === 'stop' && <span className="font-semibold text-red-700"> (fix this first)</span>}
        {row.hint && <span className="block text-slate-600">{row.hint}</span>}
      </span>
      <span className="text-right font-semibold tabular-nums">{row.value}</span>
    </li>
  );
}

function Months({ months }: { months: Report['months'] }) {
  return (
    <div>
      <h4 className="font-semibold">Monthly totals</h4>
      <p className="max-w-prose text-slate-600">In your ERP, total invoices and bills by month over the same dates. The amounts should match to the cent. Tax is included and credits are not taken off.</p>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-slate-200 text-left text-slate-600">
              <th className="py-1.5 pr-4 font-medium">Month</th>
              <th className="py-1.5 pr-4 text-right font-medium">Invoices</th>
              <th className="py-1.5 pr-4 text-right font-medium">Invoiced</th>
              <th className="py-1.5 pr-4 text-right font-medium">Bills</th>
              <th className="py-1.5 text-right font-medium">Billed</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 tabular-nums">
            {months.map((m, i) => (
              <tr key={m.month}>
                <td className="whitespace-nowrap py-1.5 pr-4">
                  {monthName(m.month)}
                  {i === 0 && ' so far'}
                </td>
                <td className="py-1.5 pr-4 text-right">{m.invoices.count.toLocaleString('en-US')}</td>
                <td className="py-1.5 pr-4 text-right">{formatMoney(m.invoices.total)}</td>
                <td className="py-1.5 pr-4 text-right">{m.bills.count.toLocaleString('en-US')}</td>
                <td className="py-1.5 text-right">{formatMoney(m.bills.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
