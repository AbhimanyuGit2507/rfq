import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { Bot, CheckCircle2, Copy, FileText, Send, Sparkles, Truck } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, PageHeader, SectionCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';

export function SourcingPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [vendorName, setVendorName] = useState('');
  const [vendorCode, setVendorCode] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [replyMap, setReplyMap] = useState<Record<string, { text: string; freight: string }>>({});
  const [markupMap, setMarkupMap] = useState<Record<string, string>>({});

  const { data: vendors } = useQuery({
    queryKey: ['vendors'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; erp_vendor_id: string; name: string; emails: string[] }> }>('/v1/vendors'),
  });

  const { data: requests } = useQuery({
    queryKey: ['vendor-requests'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          status: string;
          needed_by: string | null;
          email_subject: string | null;
          email_body: string | null;
          lines: Array<{ id: string; line_ref: string; description: string; qty: string; uom: string }>;
          quotes: Array<{
            id: string;
            status: string;
            freight_amount: string | null;
            lines: Array<{ unit_price: string; lead_time_days: number | null }>;
          }>;
        }>;
      }>('/v1/vendor-requests'),
  });

  const createVendor = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/vendors', {
        method: 'POST',
        body: JSON.stringify({
          erpVendorId: vendorCode,
          name: vendorName,
          emails: vendorEmail ? [vendorEmail] : [],
        }),
      });
      setVendorName('');
      setVendorCode('');
      setVendorEmail('');
      notify('success', 'Supplier added');
      void qc.invalidateQueries({ queryKey: ['vendors'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to create vendor');
    }
  };

  const parseReply = async (vrId: string) => {
    const entry = replyMap[vrId] ?? { text: '', freight: '' };
    if (!entry.text.trim()) return;
    try {
      await apiFetch(`/v1/vendor-requests/${vrId}/parse-reply`, {
        method: 'POST',
        body: JSON.stringify({
          replyText: entry.text,
          ...(entry.freight.trim() ? { freightAmount: entry.freight.trim() } : {}),
        }),
      });
      notify('success', 'Vendor quote parsed cleanly');
      void qc.invalidateQueries({ queryKey: ['vendor-requests'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to parse vendor reply');
    }
  };

  const applyQuote = async (vqId: string) => {
    const markupPct = markupMap[vqId] ?? '25';
    try {
      await apiFetch(`/v1/vendor-quotes/${vqId}/apply`, {
        method: 'POST',
        body: JSON.stringify({ markupPct }),
      });
      notify('success', `Applied vendor cost with ${markupPct}% markup to draft quote`);
      void qc.invalidateQueries({ queryKey: ['vendor-requests'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to apply vendor quote');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Source Desk (Vendor RFQs)"
        subtitle="Manage supplier quote requests, parse unstructured vendor email replies, and apply marked-up costs to buyer quotes"
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6">
        <SectionCard title={`Approved Suppliers (${vendors?.items.length ?? 0})`}>
          <form onSubmit={createVendor} className="mb-3 flex flex-wrap gap-2 text-xs">
            <input
              required
              placeholder="Vendor ERP ID (e.g. V-200)"
              value={vendorCode}
              onChange={(e) => setVendorCode(e.target.value)}
              className="w-40 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <input
              required
              placeholder="Supplier Name"
              value={vendorName}
              onChange={(e) => setVendorName(e.target.value)}
              className="min-w-[200px] flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <input
              type="email"
              placeholder="sales@supplier.com"
              value={vendorEmail}
              onChange={(e) => setVendorEmail(e.target.value)}
              className="w-52 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <button type="submit" className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
              Add Supplier
            </button>
          </form>
          <div className="flex flex-wrap gap-2 text-xs">
            {vendors?.items.map((v) => (
              <span key={v.id} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-slate-700">
                <strong>{v.erp_vendor_id}</strong> · {v.name}
              </span>
            ))}
          </div>
        </SectionCard>

        {!requests?.items.length ? (
          <EmptyState
            icon={Truck}
            title="No vendor requests yet"
            description="Open any draft quote in the Workbench and click 'Source Desk' to request supplier pricing."
          />
        ) : (
          <div className="space-y-4 text-xs">
            {requests.items.map((vr) => (
              <div
                key={vr.id}
                className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-semibold text-slate-900">Request {vr.id.slice(0, 8)}</span>
                    <StatusBadge value={vr.status} />
                  </div>
                  {vr.email_body && (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(`${vr.email_subject ?? ''}\n\n${vr.email_body ?? ''}`);
                        notify('success', 'Vendor RFQ email copied');
                      }}
                      className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="h-3 w-3" /> Copy Outbound RFQ Email
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                    <div className="font-semibold text-slate-700">Requested Lines</div>
                    {vr.lines.map((l) => (
                      <div key={l.id} className="flex justify-between font-mono text-[11px] text-slate-600">
                        <span>{l.line_ref} · {l.description}</span>
                        <span>{l.qty} {l.uom}</span>
                      </div>
                    ))}
                  </div>

                  {vr.email_body && (
                    <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                      <div className="font-semibold text-slate-700">{vr.email_subject}</div>
                      <pre className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] text-slate-600">
                        {vr.email_body}
                      </pre>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <input
                    placeholder="Paste supplier email reply (e.g. 'VR-123 at $4.25 EA, 5 days lead time')"
                    value={replyMap[vr.id]?.text ?? ''}
                    onChange={(e) =>
                      setReplyMap((m) => ({
                        ...m,
                        [vr.id]: { text: e.target.value, freight: m[vr.id]?.freight ?? '' },
                      }))
                    }
                    className="min-w-[260px] flex-1 rounded-lg border border-slate-300 px-3 py-1.5"
                  />
                  <input
                    placeholder="Freight ($)"
                    value={replyMap[vr.id]?.freight ?? ''}
                    onChange={(e) =>
                      setReplyMap((m) => ({
                        ...m,
                        [vr.id]: { text: m[vr.id]?.text ?? '', freight: e.target.value },
                      }))
                    }
                    className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => void parseReply(vr.id)}
                    className="rounded-lg bg-slate-900 px-3.5 py-1.5 font-semibold text-white hover:bg-slate-800"
                  >
                    Parse Reply
                  </button>
                </div>

                {vr.quotes.map((vq) => (
                  <div
                    key={vq.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"
                  >
                    <div className="flex items-center gap-2">
                      <StatusBadge value={vq.status} />
                      <span className="font-mono text-slate-700">
                        Unit Cost(s): {vq.lines.map((l) => `${formatMoney(l.unit_price)}${l.lead_time_days ? ` (${l.lead_time_days}d)` : ''}`).join(', ')}
                      </span>
                    </div>
                    {vq.status !== 'applied' && (
                      <div className="flex items-center gap-2">
                        <span className="text-slate-500">Markup %</span>
                        <input
                          value={markupMap[vq.id] ?? '25'}
                          onChange={(e) => setMarkupMap((m) => ({ ...m, [vq.id]: e.target.value }))}
                          className="w-16 rounded border border-slate-300 bg-white px-2 py-1 text-right font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => void applyQuote(vq.id)}
                          className="rounded-lg bg-emerald-600 px-3 py-1 font-semibold text-white hover:bg-emerald-700"
                        >
                          Apply to Buyer Quote
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

interface CopilotMessageRow {
  id: string;
  role: string;
  content: string;
  pending_action?: { type?: string; summary?: string } | null;
  action_status?: string | null;
}

export function CopilotPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [question, setQuestion] = useState('');
  const [convId, setConvId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<CopilotMessageRow[]>([]);
  const [sending, setSending] = useState(false);

  const { data: docs } = useQuery({
    queryKey: ['copilot-docs'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; title: string; chunk_count: number }> }>('/v1/copilot/documents'),
  });

  const { data: conversations } = useQuery({
    queryKey: ['copilot-conversations'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; title: string | null; messages: CopilotMessageRow[] }> }>(
        '/v1/copilot/conversations',
      ),
  });

  useEffect(() => {
    if (!convId && conversations?.items[0]) {
      setConvId(conversations.items[0].id);
      setMessages(conversations.items[0].messages);
    }
  }, [conversations, convId]);

  const ingestDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/copilot/documents', {
        method: 'POST',
        body: JSON.stringify({ title, content }),
      });
      setTitle('');
      setContent('');
      notify('success', 'Knowledge document indexed');
      void qc.invalidateQueries({ queryKey: ['copilot-docs'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to index document');
    }
  };

  const ask = async (promptText: string) => {
    if (!promptText.trim()) return;
    setSending(true);
    try {
      const res = await apiFetch<{
        conversationId: string;
        message: CopilotMessageRow;
      }>('/v1/copilot/chat', {
        method: 'POST',
        body: JSON.stringify({ conversationId: convId, question: promptText }),
      });
      setConvId(res.conversationId);
      setMessages((prev) => [
        ...prev,
        { id: `${Date.now()}-u`, role: 'user', content: promptText },
        res.message,
      ]);
      setQuestion('');
      void qc.invalidateQueries({ queryKey: ['copilot-conversations'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Copilot request failed');
    } finally {
      setSending(false);
    }
  };

  const confirmAction = async (messageId: string) => {
    try {
      const res = await apiFetch<{ ok: boolean; message: { action_status: string | null }; result?: { quoteNumber?: string } }>(
        `/v1/copilot/actions/${messageId}/confirm`,
        { method: 'POST' },
      );
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, action_status: res.message.action_status ?? 'confirmed' } : m)),
      );
      notify(
        'success',
        res.result?.quoteNumber ? `Executed: created ${res.result.quoteNumber}` : 'Guarded action executed',
      );
      void qc.invalidateQueries({ queryKey: ['copilot-conversations'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Action confirmation failed');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="AI Operations Copilot"
        subtitle="Grounded in your live shadow catalog, open quotes, and indexed SOPs with explicit confirmation for writes"
      />

      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5 p-6 text-xs lg:grid-cols-3">
        <div className="space-y-4">
          <SectionCard title="Tenant Knowledge Base (RAG)" subtitle="Policies, freight rules, and SOPs">
            <form onSubmit={ingestDoc} className="space-y-2.5">
              <input
                required
                placeholder="Document title (e.g. Freight Policy)"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
              <textarea
                required
                rows={4}
                placeholder="Paste SOP, shipping policy, or product notes..."
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
              <button type="submit" className="w-full rounded-lg bg-blue-600 py-2 font-semibold text-white hover:bg-blue-700">
                Index Document
              </button>
            </form>
            <div className="mt-4 space-y-1.5 border-t border-slate-100 pt-3">
              {docs?.items.map((d) => (
                <div key={d.id} className="flex items-center justify-between text-slate-600">
                  <span className="flex items-center gap-1.5 truncate">
                    <FileText className="h-3.5 w-3.5 text-slate-400" /> {d.title}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">{d.chunk_count} chunks</span>
                </div>
              ))}
            </div>
          </SectionCard>

          <SectionCard
            title="Conversations"
            action={
              <button
                type="button"
                onClick={() => {
                  setConvId(undefined);
                  setMessages([]);
                }}
                className="text-[11px] font-semibold text-blue-600 hover:underline"
              >
                + New Thread
              </button>
            }
          >
            <div className="space-y-1">
              {conversations?.items.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setConvId(c.id);
                    setMessages(c.messages);
                  }}
                  className={`block w-full truncate rounded-lg px-2.5 py-1.5 text-left ${
                    c.id === convId ? 'bg-blue-50 font-semibold text-blue-700' : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {c.title ?? 'Conversation'}
                </button>
              ))}
            </div>
          </SectionCard>
        </div>

        <div className="flex min-h-[520px] flex-col justify-between rounded-xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] lg:col-span-2">
          <div className="flex-1 space-y-3 overflow-y-auto max-h-[400px] pr-1">
            {messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center py-8 text-center">
                <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-blue-50 text-blue-600">
                  <Bot className="h-5 w-5" />
                </div>
                <div className="text-sm font-semibold text-slate-900">Ask Copilot anything about your quotes or SOPs</div>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {[
                    'Summarize our freight policy and active SKUs',
                    'Please create draft quote for 304 SS hex bolt',
                    'Schedule follow up on our latest sent quote',
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void ask(prompt)}
                      className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-slate-700 hover:border-blue-300 hover:bg-blue-50"
                    >
                      <Sparkles className="h-3 w-3 text-blue-600" /> {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-xl p-3.5 ${
                    m.role === 'user' ? 'ml-12 bg-blue-600 text-white' : 'mr-8 border border-slate-100 bg-slate-50 text-slate-800'
                  }`}
                >
                  <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
                  {Boolean(m.pending_action) && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-amber-950">
                      <div>
                        <div className="font-semibold">
                          Guarded Action: {m.pending_action?.summary ?? m.pending_action?.type ?? 'Confirm execution'}
                        </div>
                        <div className="text-[11px] text-amber-800">Status: {m.action_status ?? 'pending'}</div>
                      </div>
                      {m.action_status === 'pending' ? (
                        <button
                          type="button"
                          onClick={() => void confirmAction(m.id)}
                          className="flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> Confirm &amp; Execute
                        </button>
                      ) : (
                        <StatusBadge value={m.action_status === 'confirmed' ? 'SUCCESS' : m.action_status} />
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void ask(question);
            }}
            className="mt-4 flex gap-2 border-t border-slate-100 pt-3"
          >
            <input
              required
              placeholder="Ask about SOPs, stock, open quotes, or request a draft quote..."
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending}
              className="flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" /> {sending ? 'Thinking...' : 'Send'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

export function PartnerPage() {
  const [partnerId, setPartnerId] = useState('');
  const { data, error } = useQuery({
    queryKey: ['partner-tenants', partnerId],
    queryFn: () =>
      apiFetch<{ items: Array<{ tenant_id: string; slug: string; name: string; status: string; plan: string; consented_data: boolean }> }>(
        `/v1/partners/${partnerId}/tenants`,
      ),
    enabled: Boolean(partnerId.trim()),
  });

  return (
    <div className="min-h-full">
      <PageHeader
        title="Reseller Partner Portal"
        subtitle="Inspect managed tenant health, plan tiers, and onboarding status without exposing commercial quote data"
      />
      <div className="mx-auto max-w-4xl space-y-4 p-6 text-xs">
        <SectionCard title="Partner Lookup">
          <input
            placeholder="Enter affiliated Partner UUID..."
            value={partnerId}
            onChange={(e) => setPartnerId(e.target.value)}
            className="w-full max-w-md rounded-lg border border-slate-300 px-3 py-2 font-mono"
          />
          {error && (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
              Unable to load partner tenants (check partner affiliation or UUID).
            </div>
          )}
          <div className="mt-4 divide-y divide-slate-100">
            {data?.items.map((t) => (
              <div key={t.tenant_id} className="flex items-center justify-between py-2.5">
                <div>
                  <span className="font-semibold text-slate-900">{t.name}</span>{' '}
                  <span className="font-mono text-slate-400">({t.slug})</span>
                  <div className="text-[11px] text-slate-500">
                    Plan: {t.plan} · Data consent: {t.consented_data ? 'Granted' : 'Health only'}
                  </div>
                </div>
                <StatusBadge value={t.status} />
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

export function BuyerQuoteLinkPage() {
  const { token } = useParams<{ token: string }>();
  const qc = useQueryClient();
  const [buyerName, setBuyerName] = useState('');
  const [note, setNote] = useState('');
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const { data, error } = useQuery({
    queryKey: ['buyer-link', token],
    queryFn: () =>
      apiFetch<{
        linkStatus: string;
        expiresAt: string;
        quoteNumber: string;
        version: number;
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
        }>;
      }>(`/v1/buyer-links/${token}`),
  });

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] p-6">
        <div className="max-w-md rounded-xl border border-red-200 bg-white p-8 text-center text-sm font-medium text-red-700 shadow-sm">
          This quotation link is invalid or has expired.
        </div>
      </div>
    );
  }
  if (!data) return <div className="p-12 text-center text-xs text-slate-500">Loading quotation...</div>;

  const respond = async (action: 'accept' | 'comment') => {
    setErrMsg(null);
    try {
      await apiFetch(`/v1/buyer-links/${token}/respond`, {
        method: 'POST',
        body: JSON.stringify({ action, buyerName: buyerName || undefined, note: note || undefined }),
      });
      setDoneMsg(action === 'accept' ? 'Quote accepted! Thank you for your order.' : 'Comment submitted to your rep.');
      void qc.invalidateQueries({ queryKey: ['buyer-link', token] });
    } catch (e) {
      setErrMsg(e instanceof ApiError ? e.message : 'Unable to submit response');
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] px-4 py-10">
      <div className="mx-auto max-w-4xl space-y-5 rounded-2xl border border-slate-200/90 bg-white p-8 shadow-sm text-xs">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Customer Quotation</div>
            <h1 className="mt-1 font-mono text-xl font-bold text-slate-900">
              {data.quoteNumber} (v{data.version})
            </h1>
            <div className="mt-1 flex items-center gap-2 text-slate-500">
              <StatusBadge value={data.linkStatus} />
              <span>Expires {new Date(data.expiresAt).toLocaleDateString()}</span>
            </div>
          </div>
          <div className="text-right">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Quote Total</div>
            <div className="font-mono text-2xl font-bold text-slate-900 tabular-nums">{formatMoney(data.total)}</div>
          </div>
        </div>

        <table className="w-full text-left">
          <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <tr>
              <th className="px-3 py-2.5">#</th>
              <th className="px-3 py-2.5">SKU</th>
              <th className="px-3 py-2.5">Description</th>
              <th className="px-3 py-2.5 text-right">Qty</th>
              <th className="px-3 py-2.5 text-right">Unit Price</th>
              <th className="px-3 py-2.5 text-right">Extended</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.lines.map((l) => (
              <tr key={l.lineNo}>
                <td className="px-3 py-2.5 font-mono text-slate-500">{l.lineNo}</td>
                <td className="px-3 py-2.5 font-mono font-semibold text-slate-900">{l.sku ?? '—'}</td>
                <td className="px-3 py-2.5 text-slate-700">{l.description}</td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">{l.qty} {l.uom}</td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">{formatMoney(l.unitPrice)}</td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900">
                  {formatMoney(l.extendedPrice)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {errMsg && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">{errMsg}</div>}
        {doneMsg && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 font-medium text-emerald-800">
            {doneMsg}
          </div>
        )}

        {data.linkStatus !== 'accepted' && (
          <div className="space-y-3 border-t border-slate-200 pt-5">
            <div className="flex flex-wrap gap-2.5">
              <input
                placeholder="Your full name"
                value={buyerName}
                onChange={(e) => setBuyerName(e.target.value)}
                className="w-56 rounded-lg border border-slate-300 px-3 py-2"
              />
              <input
                placeholder="PO number or question for your sales rep (optional)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="min-w-[240px] flex-1 rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => void respond('accept')}
                className="rounded-lg bg-emerald-600 px-5 py-2 font-semibold text-white hover:bg-emerald-700"
              >
                Accept Quote
              </button>
              <button
                type="button"
                onClick={() => void respond('comment')}
                className="rounded-lg border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
              >
                Send Question / Comment
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
