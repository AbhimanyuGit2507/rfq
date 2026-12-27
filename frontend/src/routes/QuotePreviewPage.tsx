import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { SendEmailModal } from '../components/SendEmailModal';
import { useMail } from '../lib/mail';
import { Modal, Problem } from '../components/Modal';
import { StatusBadge, Unopened, usePageTitle, useToast } from '../components/ui';
import { docName, type ErpWriteResult, finishErpWrite } from '../lib/erp';
import { formatDate, formatMoney, formatQty, formatRelativeAge, formatUnitPrice } from '../lib/format';
import { useAuth } from '../lib/auth';

/** Every question, acceptance and email about this quote. */
function BuyerReplies({ quotationId }: { quotationId: string }) {
  const { data } = useQuery({
    queryKey: ['quote', quotationId, 'replies'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; rfqId: string | null; action: string; version: number | null; buyerName: string | null; note: string | null; createdAt: string }> }>(
        `/v1/quotes/${quotationId}/buyer-responses`,
      ),
  });
  if (!data?.items.length) return null;
  return (
    <section aria-label="From the buyer" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4">
      <h2 className="mb-2 text-sm font-semibold">From the buyer</h2>
      <ul className="space-y-2 text-sm">
        {data.items.map((r) => (
          <li key={r.id}>
            <span className="font-semibold">
              {r.buyerName || 'The buyer'} {r.action === 'accept' ? 'accepted the quote' : r.action === 'email' ? 'wrote' : 'asked'}
            </span>{' '}
            <span className="text-slate-600">
              {formatRelativeAge(r.createdAt)} ago{r.version ? `, version ${r.version}` : ''}
            </span>{' '}
            {r.rfqId && (
              <Link to={`/rfq/${r.rfqId}`} className="text-blue-700 underline">
                Open the email
              </Link>
            )}
            {r.note && <p className="whitespace-pre-line">{r.note}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function QuotePreviewPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { session, can } = useAuth();
  const canSend = can('quote:send');
  const qc = useQueryClient();
  const { notify } = useToast();
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [buyerLinkUrl, setBuyerLinkUrl] = useState<string | null>(null);

  const { data, error: loadError, refetch } = useQuery({
    queryKey: ['quote', id],
    queryFn: () =>
      apiFetch<{
        quotation: {
          id: string;
          rfq_id: string | null;
          quote_number: string;
          current_version: number;
          status: string;
          outcome: string | null;
        };
        version: {
          id: string;
          version: number;
          status: string;
          subtotal: string;
          freight_amount: string;
          total: string;
          header: Record<string, string | null>;
          lines: Array<{
            id: string;
            line_no: number;
            sku_snapshot: string | null;
            description_snapshot: string | null;
            qty: string;
            uom: string;
            unit_price: string;
            extended_price: string;
            note: string | null;
            differs: string | null;
            lead_time_days: number | null;
          }>;
        };
      }>(`/v1/quotes/${id}`),
  });

  const { data: writesData } = useQuery({
    queryKey: ['quote-writes', id],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; target_doc_type: string; status: string; erp_reference: string | null }> }>(
        `/v1/quotes/${id}/writes`,
      ),
  });

  const { data: link } = useQuery({
    queryKey: ['quote', id, 'buyer-link'],
    queryFn: () => apiFetch<{ openUntil: string | null }>(`/v1/quotes/${id}/buyer-link`),
  });

  const { data: mail } = useMail();
  const mailbox = mail?.account?.status === 'connected' ? mail.account.address : null;
  const [sendOpen, setSendOpen] = useState(false);

  const handleRenderPdf = async () => {
    const res = await apiFetch<{ url: string }>(`/v1/quotes/${id}/render`, { method: 'POST' });
    setPdfUrl(res.url);
    return res.url;
  };

  const approved = data?.version.status === 'approved';

  const makeLink = async () => {
    const res = await apiFetch<{ token: string }>(`/v1/quotes/${id}/buyer-link`, { method: 'POST' });
    const url = `${window.location.origin}/q/${res.token}`;
    setBuyerLinkUrl(url);
    void qc.invalidateQueries({ queryKey: ['quote', id, 'buyer-link'] });
    return url;
  };

  const handleCopyReply = async () => {
    try {
      const reply = await apiFetch<{ text: string; html: string }>(`/v1/quotes/${id}/reply-text`);
      const url = buyerLinkUrl ?? (await makeLink());
      reply.text += `\n\nYou can also see and accept the quote online: ${url}`;
      reply.html += `<p>You can also <a href="${url}">see and accept the quote online</a>.</p>`;
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([reply.text], { type: 'text/plain' }),
            'text/html': new Blob([reply.html], { type: 'text/html' }),
          }),
        ]);
      } catch {
        await navigator.clipboard.writeText(reply.text);
      }
      notify('success', approved ? 'Reply copied, with a link to the quote. Paste it into your email, attach the PDF, and mark the quote as sent.' : 'Reply copied, with a link to the quote.');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The reply could not be copied. Try again.');
    }
  };

  const handleDownloadPdf = async () => {
    try {
      const url = pdfUrl ?? (await handleRenderPdf());
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The PDF could not be made. Try again.');
    }
  };

  const handleMarkSent = async () => {
    try {
      await apiFetch(`/v1/quotes/${id}/mark-sent`, { method: 'POST' });
      notify('success', 'Marked as sent. Follow-ups are scheduled.');
      void qc.invalidateQueries({ queryKey: ['quote', id] });
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Could not mark it as sent. Try again.');
    }
  };

  const [asking, setAsking] = useState<'won' | 'lost' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const handleOutcome = async (outcome: 'won' | 'lost', reason: string) => {
    try {
      await apiFetch(`/v1/quotes/${id}/outcome`, {
        method: 'POST',
        body: JSON.stringify({ outcome, ...(reason ? { reason } : {}) }),
      });
      notify('success', `Quote marked ${outcome}`);
      setAsking(null);
      void qc.invalidateQueries({ queryKey: ['quote', id] });
    } catch (e) {
      setProblem(e instanceof ApiError ? e.message : 'The result was not saved. Check your connection and try again.');
    }
  };

  const ask = (outcome: 'won' | 'lost') => {
    setProblem(null);
    setAsking(outcome);
  };

  const handleWriteToErp = async () => {
    try {
      const res = await apiFetch<ErpWriteResult>(`/v1/quotes/${id}/write`, {
        method: 'POST',
        body: JSON.stringify({ docType: 'ESTIMATE' }),
      });
      const { kind, message } = finishErpWrite('Estimate', res);
      notify(kind, message);
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The estimate was not written. Try again.');
    } finally {
      void qc.invalidateQueries({ queryKey: ['quote-writes', id] });
    }
  };

  const handleCreateBuyerLink = async () => {
    try {
      const fullUrl = await makeLink();
      try {
        await navigator.clipboard.writeText(fullUrl);
      } catch {
        // Optional in headless contexts
      }
      notify('success', approved ? 'Link copied. Once the buyer has it, mark the quote as sent, so that follow-ups start.' : 'Link copied');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The link could not be made. Try again.');
    }
  };

  const handleWithdrawLink = async () => {
    try {
      await apiFetch(`/v1/quotes/${id}/buyer-link`, { method: 'DELETE' });
      setBuyerLinkUrl(null);
      notify('success', 'Link withdrawn. The buyer can no longer open or accept it.');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The link was not withdrawn. Try again.');
    } finally {
      void qc.invalidateQueries({ queryKey: ['quote', id, 'buyer-link'] });
    }
  };

  const handleNewVersion = async () => {
    try {
      await apiFetch(`/v1/quotes/${id}/new-version`, { method: 'POST' });
      notify('success', 'New version ready to edit');
      if (data?.quotation.rfq_id) navigate(`/rfq/${data.quotation.rfq_id}`);
      else void qc.invalidateQueries({ queryKey: ['quote', id] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'A new version could not be made. Try again.');
    }
  };

  usePageTitle(data?.quotation.quote_number);
  if (!data) return <Unopened what="the quote" error={loadError} onRetry={() => void refetch()} back={{ to: '/inbox', label: 'Back to requests' }} />;

  const { quotation, version } = data;
  const currency = version.header.currency ?? undefined;
  const emlEnabled = Boolean(session?.settings?.featureFlags?.eml_draft);
  const final = approved || version.status === 'sent';

  return (
    <div className="page max-w-5xl pt-6 sm:pt-8">
      <header className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3">
        {quotation.rfq_id && (
          <Link to={`/rfq/${quotation.rfq_id}`} aria-label="Back to the request" className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-200">
            <ArrowLeft className="h-5 w-5" />
          </Link>
        )}
        <div className="flex flex-1 basis-60 items-center gap-2">
          <h1 className="text-xl font-semibold tabular-nums">{quotation.quote_number}</h1>
          {version.version > 1 && <span className="text-sm text-slate-600">version {version.version}</span>}
          <StatusBadge value={version.status} />
          {quotation.outcome && <StatusBadge value={quotation.outcome} />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void handleDownloadPdf()} className="btn">
            {final ? 'Download PDF' : 'Draft PDF'}
          </button>
          {final && canSend && mailbox && (
            <button type="button" onClick={() => setSendOpen(true)} className={`btn ${approved ? 'btn-primary' : ''}`}>
              {approved ? 'Send the quote' : 'Send again'}
            </button>
          )}
          {final && canSend && (
            <button type="button" onClick={() => void handleCopyReply()} className={`btn ${approved && !mailbox ? 'btn-primary' : ''}`}>
              Copy the reply
            </button>
          )}
          {approved && canSend && (
            <button type="button" onClick={() => void handleMarkSent()} className="btn">
              Mark as sent
            </button>
          )}
          {version.status === 'sent' && !quotation.outcome && canSend && (
            <>
              <button type="button" onClick={() => ask('won')} className="btn btn-primary">
                Won
              </button>
              <button type="button" onClick={() => ask('lost')} className="btn">
                Lost
              </button>
            </>
          )}
        </div>
      </header>

      {!final && (
        <p className="mb-4 rounded-lg bg-amber-200 px-4 py-2.5 text-sm font-medium">
          This is a draft. It can be sent once it is approved.
        </p>
      )}
      {link?.openUntil && (
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-blue-50 px-4 py-2.5 text-sm">
          <p className="min-w-0 flex-1 basis-60">
            The buyer can open and accept this quote from their link until {formatDate(link.openUntil)}.
            {buyerLinkUrl && (
              <a href={buyerLinkUrl} className="block break-all font-medium text-blue-700 underline">
                {buyerLinkUrl}
              </a>
            )}
          </p>
          {approved && canSend && (
            <button type="button" className="btn btn-primary" onClick={() => void handleMarkSent()}>
              I have sent it
            </button>
          )}
          {canSend && (
            <button type="button" className="btn" onClick={() => void handleWithdrawLink()}>
              Withdraw the link
            </button>
          )}
        </div>
      )}

      {approved && canSend && !mailbox && mail?.providers.some((p) => p.configured) && (
        <p className="mb-4 text-sm text-slate-700">
          <Link to="/email" className="font-medium text-blue-700 underline">
            Connect your email
          </Link>{' '}
          to send quotes from here.
        </p>
      )}
      {mailbox && <SendEmailModal quotationId={id!} from={mailbox} open={sendOpen} onClose={() => setSendOpen(false)} />}

      <BuyerReplies quotationId={id!} />

      <article className="sheet overflow-x-auto p-4 sm:p-9">
        <div className="mb-7 flex flex-wrap justify-between gap-6">
          <div>
            <div className="text-lg font-semibold">{version.header.customerName ?? 'Customer not chosen'}</div>
            <div className="text-sm text-slate-600">{version.header.shipTo ? `Ship to ${version.header.shipTo}` : 'No ship-to address'}</div>
          </div>
          <dl className="grid grid-cols-[auto_auto] gap-x-4 text-sm">
            <dt className="text-slate-600">Valid until</dt>
            <dd className="text-right tabular-nums">{version.header.validUntil ? formatDate(version.header.validUntil) : 'Not set'}</dd>
            <dt className="text-slate-600">Terms</dt>
            <dd className="text-right">{version.header.terms ?? 'Not set'}</dd>
          </dl>
        </div>
        <table className="w-full text-left text-sm">
          <thead className="border-b-2 border-blue-900">
            <tr>
              <th className="py-2 pr-3 font-semibold">Item</th>
              <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Quantity</th>
              <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Unit price</th>
              <th className="py-2 pl-3 text-right font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {version.lines.map((l) => (
              <tr key={l.id} className="align-top">
                <td className="py-2.5 pr-3">
                  <div className="font-semibold">{l.sku_snapshot ?? (Number(l.unit_price) > 0 ? l.description_snapshot : 'Item not chosen')}</div>
                  {(l.sku_snapshot || Number(l.unit_price) === 0) && <div className="text-slate-600">{l.description_snapshot}</div>}
                  {l.differs && <div className="font-medium text-amber-800">{l.differs}</div>}
                  {l.note && <div className="whitespace-pre-line text-slate-600">{l.note}</div>}
                  {Boolean(l.lead_time_days) && <div className="text-slate-600">Ships in about {l.lead_time_days === 1 ? '1 day' : `${l.lead_time_days} days`}</div>}
                  <div className="tabular-nums sm:hidden">
                    {formatQty(l.qty)} {l.uom.toUpperCase()} at {formatUnitPrice(l.unit_price, currency)}
                  </div>
                </td>
                <td className="hidden whitespace-nowrap px-3 py-2.5 text-right tabular-nums sm:table-cell">
                  {formatQty(l.qty)} {l.uom.toUpperCase()}
                </td>
                <td className="hidden px-3 py-2.5 text-right tabular-nums sm:table-cell">{formatUnitPrice(l.unit_price, currency)}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{formatMoney(l.extended_price, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="ml-auto mt-4 grid w-64 grid-cols-2 gap-y-1 border-t-2 border-blue-900 pt-3 text-sm tabular-nums">
          <dt className="text-slate-600">Subtotal</dt>
          <dd className="text-right">{formatMoney(version.subtotal, currency)}</dd>
          {Number(version.freight_amount) > 0 && (
            <>
              <dt className="text-slate-600">Freight</dt>
              <dd className="text-right">{formatMoney(version.freight_amount, currency)}</dd>
            </>
          )}
          <dt className="text-lg font-semibold">Total</dt>
          <dd className="text-right text-lg font-semibold">{formatMoney(version.total, currency)}</dd>
        </dl>
        {version.header.notes && <p className="mt-6 whitespace-pre-line text-sm">{version.header.notes}</p>}
      </article>
      {asking && <OutcomeDialog outcome={asking} quote={quotation.quote_number} problem={problem} onSave={(reason) => handleOutcome(asking, reason)} onClose={() => setAsking(null)} />}

      {final && canSend && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void handleWriteToErp()} className="btn">
            Write the estimate to the ERP
          </button>
          <button type="button" onClick={() => void handleCreateBuyerLink()} className="btn">
            Make a link for the buyer
          </button>
          {emlEnabled && (
            <a href={`/v1/quotes/${id}/eml`} className="btn">
              Download as an email draft
            </a>
          )}
          <button type="button" onClick={() => void handleNewVersion()} className="btn">
            Change this quote
          </button>
        </div>
      )}
      {Boolean(writesData?.items.length) && (
        <ul className="mt-4 space-y-1 text-sm">
          {writesData!.items.map((w) => (
            <li key={w.id} className="flex items-center gap-2">
              {docName(w.target_doc_type)} {w.erp_reference} <StatusBadge value={w.status} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const WHY_LOST = ['Price', 'Lead time', 'Not in stock', 'Bought elsewhere', 'Project cancelled', 'No answer'];

/** Won and lost end the follow-ups, so they are asked once more. Why a quote was lost is worth knowing, and may be left out. */
function OutcomeDialog({
  outcome,
  quote,
  problem,
  onSave,
  onClose,
}: {
  outcome: 'won' | 'lost';
  quote: string;
  problem: string | null;
  onSave: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    await onSave([reason, note.trim()].filter(Boolean).join(': '));
    setBusy(false);
  };
  return (
    <Modal open onClose={onClose} title={`Mark ${quote} as ${outcome}?`} subtitle="Its follow-ups stop. You can still open the quote." maxWidthClass="max-w-md">
      <Problem text={problem} />
      <form onSubmit={(e) => void save(e)} className="space-y-4">
        {outcome === 'lost' && (
          <label className="block">
            <span className="label">Why was it lost? (optional)</span>
            <select value={reason} onChange={(e) => setReason(e.target.value)} className="field">
              <option value="">Not known</option>
              {WHY_LOST.map((w) => (
                <option key={w}>{w}</option>
              ))}
            </select>
          </label>
        )}
        <label className="block">
          <span className="label">Note (optional)</span>
          <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} className="field" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            Mark as {outcome}
          </button>
        </div>
      </form>
    </Modal>
  );
}
