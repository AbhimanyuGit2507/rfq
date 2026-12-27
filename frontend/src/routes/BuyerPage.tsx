import React, { useEffect, useState } from 'react';
import { Logo } from '../components/HexMark';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { PublicNotice } from '../components/PublicPage';
import { linkProblem } from '../lib/buyer-link';
import { formatMoney, formatQty, formatUnitPrice } from '../lib/format';

interface BuyerQuote {
  linkStatus: 'active' | 'viewed' | 'commented' | 'accepted' | string;
  expiresAt: string;
  quoteNumber: string;
  version: number;
  seller: {
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    logo: string | null;
    footerNote: string | null;
    termsText: string | null;
    repName: string | null;
    repEmail: string | null;
  };
  header: {
    customerName: string | null;
    contactName: string | null;
    shipTo: string | null;
    terms: string | null;
    validUntil: string | null;
    buyerReference: string | null;
    notes: string | null;
  };
  currency: string;
  subtotal: string;
  freightAmount: string;
  total: string;
  lines: Array<{
    lineNo: number;
    sku: string | null;
    description: string | null;
    qty: string;
    uom: string;
    unitPrice: string;
    extendedPrice: string;
    leadTimeDays: number | null;
    note: string | null;
    /** Where the item is not what they asked for. */
    differs: string | null;
  }>;
}

const day = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

export function BuyerQuoteLinkPage() {
  const { token } = useParams<{ token: string }>();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [poNumber, setPoNumber] = useState('');
  const [note, setNote] = useState('');
  const [done, setDone] = useState<'accept' | 'comment' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const { data, error, refetch, isFetching } = useQuery({
    queryKey: ['buyer-link', token],
    queryFn: () => apiFetch<BuyerQuote>(`/v1/buyer-links/${token}`),
    retry: (count, e) => linkProblem(e).retry && count < 2,
  });

  const respond = useMutation({
    mutationFn: (action: 'accept' | 'comment') =>
      apiFetch(`/v1/buyer-links/${token}/respond`, {
        method: 'POST',
        body: JSON.stringify({ action, buyerName: name.trim() || undefined, poNumber: poNumber.trim() || undefined, note: note.trim() || undefined }),
      }).then(() => action),
    onSuccess: (action) => {
      setDone(action);
      setProblem(null);
      if (action === 'comment') setNote('');
      void qc.invalidateQueries({ queryKey: ['buyer-link', token] });
    },
    onError: (e) => setProblem(e instanceof ApiError ? e.message : 'That could not be sent. Please try again.'),
  });

  const send = (action: 'accept' | 'comment') => {
    if (action === 'accept' && !name.trim()) return setProblem('Enter your name to accept the quote.');
    if (action === 'comment' && !note.trim()) return setProblem('Write your question first.');
    respond.mutate(action);
  };

  // The buyer knows their supplier, not us.
  const tab = data && `Quote ${data.quoteNumber}, ${data.seller.name}`;
  useEffect(() => {
    document.title = tab ?? 'Your quote';
  }, [tab]);

  // A failed refresh must not take away a quote that is already on the screen.
  if (error && !data) {
    const problem = linkProblem(error);
    return (
      <PublicNotice title={problem.title} text={problem.text}>
        {problem.retry && (
          <button type="button" className="btn btn-primary mt-6" disabled={isFetching} onClick={() => void refetch()}>
            Try again
          </button>
        )}
      </PublicNotice>
    );
  }
  if (!data) return <main className="p-12 text-center text-slate-600">Opening your quote…</main>;

  const { seller, header } = data;
  const money = (v: string) => formatMoney(v, data.currency);
  const accepted = data.linkStatus === 'accepted';
  const expired = header.validUntil !== null && Date.parse(`${header.validUntil}T23:59:59`) < Date.now();

  return (
    <main className="min-h-screen px-3 py-4 sm:px-6 sm:py-10">
      <article className="sheet mx-auto max-w-3xl">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 p-5 sm:p-8">
          <div className="min-w-0">
            {seller.logo && <img src={seller.logo} alt="" className="mb-3 max-h-14 max-w-48" />}
            <p className="text-xl font-semibold">{seller.name}</p>
            {seller.address && <p className="whitespace-pre-line text-sm text-slate-600">{seller.address}</p>}
            <p className="text-sm text-slate-600">
              {[seller.phone, seller.email].filter(Boolean).join(', ')}
            </p>
          </div>
          <div className="sm:text-right">
            <h1 className="text-lg font-semibold tabular-nums">
              Quote {data.quoteNumber}
              {data.version > 1 && <span className="font-normal text-slate-600">, version {data.version}</span>}
            </h1>
            {header.validUntil && (
              <p className="text-sm text-slate-600">
                {expired ? 'Prices expired on ' : 'Prices good until '}
                {day(header.validUntil)}
              </p>
            )}
          </div>
        </header>

        <dl className="grid gap-4 border-b border-slate-200 p-5 text-sm sm:grid-cols-3 sm:px-8">
          <div>
            <dt className="text-slate-500">For</dt>
            <dd className="font-medium">{header.customerName ?? 'You'}</dd>
            {header.contactName && <dd>{header.contactName}</dd>}
            {header.buyerReference && <dd>Your reference {header.buyerReference}</dd>}
          </div>
          <div>
            <dt className="text-slate-500">Ship to</dt>
            <dd>{header.shipTo ?? 'To be confirmed'}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Payment terms</dt>
            <dd>{header.terms ?? 'To be confirmed'}</dd>
          </div>
        </dl>

        <ul className="divide-y divide-slate-200 px-5 sm:px-8">
          {data.lines.map((l) => (
            <li key={l.lineNo} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <p className="font-semibold">{l.sku ?? l.description}</p>
                {l.sku && <p className="text-sm text-slate-600">{l.description}</p>}
                {l.differs && <p className="text-sm font-medium text-amber-800">{l.differs}</p>}
                {l.note && <p className="text-sm text-slate-600">{l.note}</p>}
                {l.leadTimeDays !== null && l.leadTimeDays > 0 && (
                  <p className="text-sm text-amber-700">Ships in about {l.leadTimeDays === 1 ? '1 day' : `${l.leadTimeDays} days`}</p>
                )}
              </div>
              <p className="text-sm text-slate-600 tabular-nums">
                {formatQty(l.qty)} {l.uom.toUpperCase()} at {formatUnitPrice(l.unitPrice, data.currency)}
              </p>
              <p className="ml-auto w-24 text-right font-semibold tabular-nums">{money(l.extendedPrice)}</p>
            </li>
          ))}
        </ul>

        <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-y-1 px-5 py-4 tabular-nums sm:px-8">
          <dt className="text-slate-600">Subtotal</dt>
          <dd className="text-right">{money(data.subtotal)}</dd>
          {Number(data.freightAmount) > 0 && (
            <>
              <dt className="text-slate-600">Freight</dt>
              <dd className="text-right">{money(data.freightAmount)}</dd>
            </>
          )}
          <dt className="text-lg font-semibold">Total</dt>
          <dd className="text-right text-lg font-semibold">{money(data.total)}</dd>
        </dl>

        {header.notes && <p className="border-t border-slate-200 px-5 py-3 text-sm sm:px-8">{header.notes}</p>}

        <section aria-label="Your answer" className="space-y-3 border-t border-slate-200 bg-slate-50 p-5 sm:p-8">
          {done === 'accept' || accepted ? (
            <p role="status" className="font-semibold text-emerald-700">
              Accepted. Thank you. {seller.repName ? `${seller.repName} has been told` : 'Your supplier has been told'} and will
              confirm the order.
            </p>
          ) : (
            <>
              {done === 'comment' && (
                <p role="status" className="font-semibold text-emerald-700">
                  Sent. {seller.repName ?? 'Your supplier'} will get back to you.
                </p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="label">Your name</span>
                  <input className="field w-full" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
                </label>
                <label className="block text-sm">
                  <span className="label">PO number, if you have one</span>
                  <input className="field w-full" value={poNumber} onChange={(e) => setPoNumber(e.target.value)} maxLength={25} autoComplete="off" />
                </label>
              </div>
              <label className="block text-sm">
                <span className="label">Question or note</span>
                <textarea className="field w-full" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              {problem && (
                <p role="alert" className="text-sm font-medium text-red-700">
                  {problem}
                </p>
              )}
              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  disabled={respond.isPending || expired}
                  onClick={() => send('accept')}
                  className="btn btn-primary min-h-11 px-6 text-sm"
                >
                  Accept quote
                </button>
                <button type="button" disabled={respond.isPending} onClick={() => send('comment')} className="btn min-h-11 text-sm">
                  Ask a question
                </button>
              </div>
            </>
          )}
        </section>

        <footer className="space-y-1 border-t border-slate-200 p-5 text-sm text-slate-600 sm:px-8">
          {seller.repName && (
            <p>
              Your contact is {seller.repName}
              {seller.repEmail && (
                <>
                  {' '}
                  at <a className="font-medium text-blue-700 underline" href={`mailto:${seller.repEmail}`}>{seller.repEmail}</a>
                </>
              )}
            </p>
          )}
          {seller.termsText && <p className="whitespace-pre-line">{seller.termsText}</p>}
          {seller.footerNote && <p>{seller.footerNote}</p>}
        </footer>
      </article>
      <p className="mt-6 flex items-center justify-center gap-2 text-xs text-slate-600">
        <Logo className="h-4 w-4" /> Sent with Counterdesk
      </p>
    </main>
  );
}
