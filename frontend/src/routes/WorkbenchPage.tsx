import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import DOMPurify from 'dompurify';
import { useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  FilePlus2,
  HelpCircle,
  Layers,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Truck,
} from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { StatusBadge, useToast } from '../components/ui';
import { formatMoney, formatPct, formatQty } from '../lib/format';

interface QuoteLineRow {
  id: string;
  line_no: number;
  raw_buyer_text: string | null;
  catalog_item_id: string | null;
  sku_snapshot: string | null;
  description_snapshot: string | null;
  requested_qty: string | null;
  requested_uom: string | null;
  qty: string;
  uom: string;
  conversion_factor: string;
  unit_price: string;
  price_source: string;
  price_explanation: string | null;
  extended_price: string;
  margin: string | null;
  stock_available: string | null;
  match_stage: string | null;
  match_confidence: string | null;
  alternatives: Array<{
    catalogItemId: string;
    sku?: string;
    name?: string;
    score: number;
    stage: string;
    conflicts: Array<{ attribute: string; requested: string; item: string }>;
  }> | null;
  note: string | null;
}

interface QuoteExceptionRow {
  id: string;
  line_id: string | null;
  code: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
}

interface RfqDetailResponse {
  rfq: {
    id: string;
    status: string;
    customer_id: string | null;
    message: {
      subject: string | null;
      sender_address: string;
      sender_name: string | null;
      body_text: string;
      bodyHtml: string | null;
      attachments: Array<{ id: string; filename: string; mime_type: string; kind: string | null }>;
    };
    lines: Array<{ id: string; line_no: number; source: Record<string, unknown> }>;
  };
  quote: {
    quotation: { id: string; quote_number: string; status: string };
    version: {
      id: string;
      version: number;
      status: string;
      row_version: number;
      frozen_at: string | null;
      prices_live?: boolean;
      subtotal: string | null;
      freight_amount: string | null;
      total: string | null;
      blended_margin: string | null;
      header: Record<string, string | null>;
      lines: QuoteLineRow[];
      exceptions: QuoteExceptionRow[];
    };
  } | null;
}

export function WorkbenchPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();

  const [sourceTab, setSourceTab] = useState<string>('email');
  const [attachmentUrl, setAttachmentUrl] = useState<string | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [editingField, setEditingField] = useState<{ lineId: string; field: 'qty' | 'uom' | 'unitPrice'; value: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [addMode, setAddMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const [headerOpen, setHeaderOpen] = useState(false);
  const [shipToDraft, setShipToDraft] = useState('');
  const [termsDraft, setTermsDraft] = useState('');
  const [freightValDraft, setFreightValDraft] = useState('');
  const [clarifyDraft, setClarifyDraft] = useState<{ subject: string; body: string } | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<Array<{ lineId: string; qty?: string; uom?: string; unitPrice?: string }>>([]);
  const [subsForLine, setSubsForLine] = useState<{ lineId: string; itemId: string } | null>(null);
  const [sourcingOpen, setSourcingOpen] = useState(false);
  const [selectedLineIds, setSelectedLineIds] = useState<string[]>([]);
  const [selectedVendorIds, setSelectedVendorIds] = useState<string[]>([]);

  const gridParentRef = useRef<HTMLDivElement>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['rfq', id],
    queryFn: () => apiFetch<RfqDetailResponse>(`/v1/rfqs/${id}`),
  });

  const { data: customersData } = useQuery({
    queryKey: ['customers', 'all'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; name: string }> }>('/v1/customers?limit=100'),
  });

  const { data: catalogSearchData } = useQuery({
    queryKey: ['catalog', 'search', searchQuery],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; sku: string; name: string; base_uom: string; list_price: string | null }> }>(
        `/v1/catalog/search?q=${encodeURIComponent(searchQuery)}`,
      ),
    enabled: searchOpen,
  });

  const { data: subsData } = useQuery({
    queryKey: ['catalog', 'subs', subsForLine?.itemId],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; sku: string; name: string; list_price: string | null; reason: string }> }>(
        `/v1/catalog/items/${subsForLine!.itemId}/substitutes`,
      ),
    enabled: Boolean(subsForLine?.itemId),
  });

  const { data: vendorsData } = useQuery({
    queryKey: ['vendors'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; erp_vendor_id: string; name: string }> }>('/v1/vendors'),
    enabled: sourcingOpen,
  });

  const quote = data?.quote;
  const lines = quote?.version.lines ?? [];
  const exceptions = quote?.version.exceptions ?? [];
  const selectedLine = lines[selectedIdx];
  const isFrozen = Boolean(quote?.version.frozen_at);

  const rowVirtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => gridParentRef.current,
    estimateSize: () => 74,
    overscan: 8,
  });

  const sanitisedHtml = useMemo(() => {
    const raw = data?.rfq.message.bodyHtml;
    if (!raw) return null;
    return DOMPurify.sanitize(raw, { FORBID_TAGS: ['script', 'img', 'iframe', 'object', 'embed'] });
  }, [data?.rfq.message.bodyHtml]);

  useEffect(() => {
    if (sourceTab === 'email' || !id) {
      setAttachmentUrl(null);
      return;
    }
    void apiFetch<{ url: string }>(`/v1/rfqs/${id}/source/${sourceTab}`).then((r) => setAttachmentUrl(r.url));
  }, [sourceTab, id]);

  const mutateQuote = async (fn: () => Promise<unknown>, successMsg?: string) => {
    setBannerError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['rfq', id] });
      if (successMsg) notify('success', successMsg);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        setBannerError('Quote was updated elsewhere; refreshed to latest version.');
        await qc.invalidateQueries({ queryKey: ['rfq', id] });
      } else {
        const msg = err instanceof ApiError ? err.message : 'Action failed';
        setBannerError(msg);
        notify('error', msg);
      }
    }
  };

  const commitCellEdit = async () => {
    if (!editingField || !quote) return;
    const prev = lines.find((l) => l.id === editingField.lineId);
    if (prev) {
      setUndoStack((s) => [
        ...s.slice(-19),
        {
          lineId: prev.id,
          qty: prev.requested_qty ?? prev.qty,
          uom: prev.requested_uom ?? prev.uom,
          unitPrice: prev.unit_price,
        },
      ]);
    }
    const payload: Record<string, unknown> = { rowVersion: quote.version.row_version };
    if (editingField.field === 'qty') payload.qty = editingField.value;
    if (editingField.field === 'uom') payload.uom = editingField.value;
    if (editingField.field === 'unitPrice') {
      payload.unitPrice = editingField.value;
      payload.manualPriceReason = 'Rep workbench edit';
    }
    setEditingField(null);
    await mutateQuote(() =>
      apiFetch(`/v1/quotes/${quote.quotation.id}/lines/${editingField.lineId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    );
  };

  const handleSwap = async (lineId: string, catalogItemId: string) => {
    if (!quote || isFrozen) return;
    await mutateQuote(
      () =>
        apiFetch(`/v1/quotes/${quote.quotation.id}/lines/${lineId}/swap`, {
          method: 'POST',
          body: JSON.stringify({ rowVersion: quote.version.row_version, catalogItemId }),
        }),
      'SKU swapped & repriced',
    );
    setSearchOpen(false);
  };

  const handleAddLineFromCatalog = async (item: { id: string; base_uom: string; list_price: string | null }) => {
    if (!quote || isFrozen) return;
    await mutateQuote(
      () =>
        apiFetch(`/v1/quotes/${quote.quotation.id}/lines`, {
          method: 'POST',
          body: JSON.stringify({
            rowVersion: quote.version.row_version,
            catalogItemId: item.id,
            qty: '1',
            uom: item.base_uom,
            ...(item.list_price ? { unitPrice: item.list_price } : {}),
          }),
        }),
      'Line added to quote',
    );
    setSearchOpen(false);
    setAddMode(false);
  };

  const handleDeleteLine = async (lineId: string) => {
    if (!quote || isFrozen) return;
    await mutateQuote(
      () =>
        apiFetch(`/v1/quotes/${quote.quotation.id}/lines/${lineId}`, {
          method: 'DELETE',
          body: JSON.stringify({ rowVersion: quote.version.row_version }),
        }),
      'Line removed',
    );
  };

  const handleSubmitQuote = async () => {
    if (!quote || isFrozen) return;
    await mutateQuote(async () => {
      await apiFetch(`/v1/quotes/${quote.quotation.id}/submit`, {
        method: 'POST',
        body: JSON.stringify({ rowVersion: quote.version.row_version }),
      });
    }, 'Quote submitted');
    void qc.invalidateQueries({ queryKey: ['rfqs'] });
  };

  const handleUndo = async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last || !quote || isFrozen) return;
    setUndoStack((s) => s.slice(0, -1));
    await mutateQuote(() =>
      apiFetch(`/v1/quotes/${quote.quotation.id}/lines/${last.lineId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          rowVersion: quote.version.row_version,
          qty: last.qty,
          uom: last.uom,
        }),
      }),
    );
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');

      if (e.key === 'Escape') {
        setEditingField(null);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleSubmitQuote();
        return;
      }
      if (inInput) return;

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setHelpOpen((o) => !o);
      } else if (e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setSelectedIdx((i) => Math.min(lines.length - 1, i + 1));
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        const exLineIds = new Set(exceptions.filter((ex) => ex.line_id).map((ex) => ex.line_id!));
        const nextIdx = lines.findIndex((l, idx) => idx > selectedIdx && exLineIds.has(l.id));
        if (nextIdx >= 0) setSelectedIdx(nextIdx);
      } else if (e.key === '/') {
        e.preventDefault();
        setAddMode(false);
        setSearchOpen(true);
      } else if (['1', '2', '3'].includes(e.key) && selectedLine && !isFrozen) {
        const alt = selectedLine.alternatives?.[Number(e.key) - 1];
        if (alt) void handleSwap(selectedLine.id, alt.catalogItemId);
      } else if (e.key.toLowerCase() === 'q' && selectedLine && !isFrozen) {
        e.preventDefault();
        setEditingField({ lineId: selectedLine.id, field: 'qty', value: selectedLine.requested_qty ?? selectedLine.qty });
      } else if (e.key.toLowerCase() === 'u' && selectedLine && !isFrozen) {
        e.preventDefault();
        setEditingField({ lineId: selectedLine.id, field: 'uom', value: selectedLine.uom });
      } else if (e.key.toLowerCase() === 'p' && selectedLine && !isFrozen) {
        e.preventDefault();
        setEditingField({ lineId: selectedLine.id, field: 'unitPrice', value: selectedLine.unit_price });
      } else if (e.key === 'Delete' && selectedLine && !isFrozen) {
        e.preventDefault();
        void handleDeleteLine(selectedLine.id);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        void handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (isLoading || !data) {
    return <div className="p-8 text-xs text-slate-500">Loading workbench...</div>;
  }

  return (
    <div className="flex h-full flex-col bg-[#F8FAFC]">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/90 bg-white px-5 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => navigate('/inbox')}
            className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900"
            title="Back to Inbox"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-semibold text-slate-900">
                {quote?.quotation.quote_number ?? 'Pending Draft'}
              </span>
              <StatusBadge value={quote?.version.status ?? data.rfq.status} />
              {quote && (
                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                  v{quote.version.version} · rev {quote.version.row_version}
                </span>
              )}
              {quote?.version.prices_live && (
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                  Live ERP
                </span>
              )}
            </div>
            <div className="truncate text-xs text-slate-500">{data.rfq.message.subject ?? '(No subject)'}</div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            title="Keyboard shortcuts (?)"
            className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={async () => {
              try {
                const draft = await apiFetch<{ subject: string; body: string }>(`/v1/rfqs/${data.rfq.id}/clarify`, {
                  method: 'POST',
                });
                setClarifyDraft(draft);
              } catch (e) {
                notify('error', e instanceof ApiError ? e.message : 'Unable to generate clarification');
              }
            }}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <MessageSquare className="h-3.5 w-3.5" /> Clarify
          </button>
          {quote && (
            <button
              type="button"
              onClick={() => navigate(`/quote/${quote.quotation.id}/preview`)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Preview Quote
            </button>
          )}
          {quote && isFrozen && (
            <button
              type="button"
              onClick={() =>
                void mutateQuote(
                  () => apiFetch(`/v1/quotes/${quote.quotation.id}/new-version`, { method: 'POST' }),
                  'Created editable new version',
                )
              }
              className="flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <FilePlus2 className="h-3.5 w-3.5" /> New Version
            </button>
          )}
          {quote && !isFrozen && (
            <>
              <button
                type="button"
                onClick={() =>
                  void mutateQuote(
                    () => apiFetch(`/v1/quotes/${quote.quotation.id}/refresh-live`, { method: 'POST' }),
                    'Refreshed live ERP pricing & stock',
                  )
                }
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Refresh Live
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedLineIds(selectedLine ? [selectedLine.id] : lines.slice(0, 1).map((l) => l.id));
                  setSourcingOpen(true);
                }}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Truck className="h-3.5 w-3.5" /> Source Desk
              </button>
              <button
                type="button"
                onClick={() => void handleSubmitQuote()}
                className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700"
              >
                <Check className="h-3.5 w-3.5" /> Submit Quote
              </button>
            </>
          )}
        </div>
      </div>

      {bannerError && (
        <div className="border-b border-red-200 bg-red-50 px-5 py-2 text-xs font-medium text-red-700">{bannerError}</div>
      )}

      {/* Split View */}
      <div className="flex flex-1 min-h-0 flex-col lg:flex-row overflow-hidden">
        {/* Left: Source Documents */}
        <div className="flex h-64 lg:h-auto lg:w-[35%] flex-col border-b lg:border-b-0 lg:border-r border-slate-200 bg-white">
          <div className="flex gap-1 overflow-x-auto border-b border-slate-200 bg-slate-50/70 px-3 pt-2">
            <button
              type="button"
              onClick={() => setSourceTab('email')}
              className={`rounded-t-lg px-3 py-1.5 text-xs font-medium ${
                sourceTab === 'email'
                  ? 'border border-b-0 border-slate-200 bg-white text-blue-600'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Email Body
            </button>
            {data.rfq.message.attachments.map((att) => (
              <button
                key={att.id}
                type="button"
                onClick={() => setSourceTab(att.id)}
                className={`max-w-[160px] truncate rounded-t-lg px-3 py-1.5 text-xs font-medium ${
                  sourceTab === att.id
                    ? 'border border-b-0 border-slate-200 bg-white text-blue-600'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {att.filename}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-auto p-4 text-xs">
            {sourceTab === 'email' ? (
              <div>
                <div className="mb-3 rounded-lg border border-slate-100 bg-slate-50 p-3 text-slate-600 space-y-0.5">
                  <div>
                    <span className="font-medium text-slate-700">From:</span>{' '}
                    {data.rfq.message.sender_name ?? data.rfq.message.sender_address} &lt;{data.rfq.message.sender_address}&gt;
                  </div>
                  <div>
                    <span className="font-medium text-slate-700">Subject:</span> {data.rfq.message.subject ?? '—'}
                  </div>
                </div>
                {sanitisedHtml ? (
                  <div className="prose prose-xs max-w-none leading-relaxed" dangerouslySetInnerHTML={{ __html: sanitisedHtml }} />
                ) : (
                  <pre className="whitespace-pre-wrap font-sans leading-relaxed text-slate-800">
                    {data.rfq.message.body_text}
                  </pre>
                )}
              </div>
            ) : attachmentUrl ? (
              <div className="space-y-3 h-full flex flex-col">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-500">Original Source Document</span>
                  <a
                    href={attachmentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-blue-600 hover:underline"
                  >
                    Open full screen ↗
                  </a>
                </div>
                {data.rfq.message.attachments.find((a) => a.id === sourceTab)?.mime_type.startsWith('image/') ? (
                  <img src={attachmentUrl} alt="RFQ attachment" className="max-w-full rounded-lg border border-slate-200" />
                ) : (
                  <iframe src={attachmentUrl} title="RFQ source" className="flex-1 min-h-[300px] w-full rounded-lg border border-slate-200" />
                )}
              </div>
            ) : (
              <div className="text-slate-400">Loading document preview...</div>
            )}
          </div>
        </div>

        {/* Right: Commercial Quote Grid */}
        <div className="flex flex-1 flex-col min-w-0">
          {/* Commercial Header Strip */}
          {quote && (
            <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2.5 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="text-slate-500">Customer:</span>
                <select
                  disabled={isFrozen}
                  aria-label="Customer"
                  value={data.rfq.customer_id ?? ''}
                  onChange={(e) =>
                    void mutateQuote(() =>
                      apiFetch(`/v1/quotes/${quote.quotation.id}/header`, {
                        method: 'PATCH',
                        body: JSON.stringify({
                          rowVersion: quote.version.row_version,
                          customerId: e.target.value || null,
                        }),
                      }),
                    )
                  }
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-500 focus:outline-none"
                >
                  <option value="">-- Select Customer --</option>
                  {customersData?.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="text-slate-600">
                <span className="text-slate-400">Ship To:</span>{' '}
                <span className="font-medium text-slate-800">{quote.version.header.shipTo ?? 'TBD'}</span>
              </div>
              <div className="text-slate-600">
                <span className="text-slate-400">Terms:</span>{' '}
                <span className="font-medium text-slate-800">{quote.version.header.terms ?? 'Net 30'}</span>
              </div>
              <div className="text-slate-600">
                <span className="text-slate-400">Valid:</span>{' '}
                <span className="tabular-nums">{quote.version.header.validUntil ?? '—'}</span>
              </div>
              {!isFrozen && (
                <div className="ml-auto flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setShipToDraft(quote.version.header.shipTo ?? '');
                      setTermsDraft(quote.version.header.terms ?? 'Net 30');
                      setFreightValDraft(quote.version.freight_amount ?? '0.00');
                      setHeaderOpen(true);
                    }}
                    className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Edit Header / Freight
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddMode(true);
                      setSearchOpen(true);
                    }}
                    className="flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
                  >
                    <Plus className="h-3 w-3" /> Add Line
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddMode(false);
                      setSearchOpen(true);
                    }}
                    className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <Search className="h-3 w-3" /> Swap (/)
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Virtualised Line Grid */}
          <div className="flex-1 overflow-auto bg-white" ref={gridParentRef}>
            <div className="sticky top-0 z-10 grid grid-cols-12 border-b border-slate-200 bg-slate-50/95 px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500 backdrop-blur">
              <div className="col-span-1">#</div>
              <div className="col-span-3">Buyer Request</div>
              <div className="col-span-3">Matched SKU &amp; Alternatives</div>
              <div className="col-span-1 text-right">Qty</div>
              <div className="col-span-2 text-right">Unit Price</div>
              <div className="col-span-1 text-right">Ext / Mgn</div>
              <div className="col-span-1 text-right">Actions</div>
            </div>
            <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const l = lines[vRow.index]!;
                const isSelected = vRow.index === selectedIdx;
                const conf = l.match_confidence ? Number(l.match_confidence) : 0;
                const lineEx = exceptions.filter((e) => e.line_id === l.id);
                const hasCrit = lineEx.some((e) => e.severity === 'critical');
                const bandColor = hasCrit || conf < 0.6 ? 'bg-red-500' : conf < 0.85 ? 'bg-amber-400' : 'bg-emerald-500';

                return (
                  <div
                    key={l.id}
                    onClick={() => setSelectedIdx(vRow.index)}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className={`grid grid-cols-12 items-center border-b border-slate-100 px-4 text-xs transition-colors ${
                      isSelected ? 'bg-blue-50/70 ring-1 ring-inset ring-blue-300' : 'hover:bg-slate-50/80'
                    }`}
                  >
                    <div className="col-span-1 flex items-center gap-2">
                      <span className={`h-2.5 w-2.5 rounded-full ${bandColor}`} title={`Match confidence ${(conf * 100).toFixed(0)}%`} />
                      <span className="font-mono text-slate-500 tabular-nums">{l.line_no}</span>
                    </div>

                    <div className="col-span-3 pr-2 min-w-0" title={l.raw_buyer_text ?? ''}>
                      <div className="truncate font-medium text-slate-900">{l.raw_buyer_text ?? 'Manual line'}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1">
                        {Boolean(data.rfq.lines[vRow.index]?.source?.bbox) && (
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">OCR region</span>
                        )}
                        {l.requested_uom && l.requested_uom.toUpperCase() !== l.uom && (
                          <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 tabular-nums">
                            {formatQty(l.requested_qty)} {l.requested_uom} → {formatQty(l.qty)} {l.uom}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="col-span-3 pr-2 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-semibold text-slate-900 truncate">
                          {l.sku_snapshot ?? 'UNMATCHED'}
                        </span>
                        {l.stock_available && (
                          <span className="rounded bg-emerald-50 px-1 text-[10px] text-emerald-700 tabular-nums">
                            {formatQty(l.stock_available)} avail
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-slate-500">{l.description_snapshot}</div>
                      {!isFrozen && l.alternatives && l.alternatives.length > 0 && (
                        <div className="mt-0.5 flex gap-1 overflow-hidden">
                          {l.alternatives.slice(0, 3).map((alt, idx) => (
                            <button
                              key={alt.catalogItemId}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSwap(l.id, alt.catalogItemId);
                              }}
                              title={`Shortcut [${idx + 1}] — swap (${Math.round(alt.score * 100)}%)`}
                              className="rounded border border-slate-200 bg-slate-50 px-1 text-[10px] font-mono text-slate-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                            >
                              [{idx + 1}] {alt.sku ?? alt.stage}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="col-span-1 text-right font-mono tabular-nums">
                      {editingField?.lineId === l.id && editingField.field === 'qty' ? (
                        <input
                          autoFocus
                          value={editingField.value}
                          onChange={(e) => setEditingField({ ...editingField, value: e.target.value })}
                          onKeyDown={(e) => e.key === 'Enter' && void commitCellEdit()}
                          onBlur={() => void commitCellEdit()}
                          className="w-16 rounded border border-blue-500 px-1.5 py-0.5 text-right"
                        />
                      ) : (
                        <span
                          title="Double-click or press Q to edit"
                          onDoubleClick={() =>
                            !isFrozen && setEditingField({ lineId: l.id, field: 'qty', value: l.requested_qty ?? l.qty })
                          }
                          className="cursor-text rounded px-1 hover:bg-slate-100"
                        >
                          {formatQty(l.qty)} {l.uom}
                        </span>
                      )}
                    </div>

                    <div className="col-span-2 text-right font-mono tabular-nums">
                      {editingField?.lineId === l.id && editingField.field === 'unitPrice' ? (
                        <input
                          autoFocus
                          value={editingField.value}
                          onChange={(e) => setEditingField({ ...editingField, value: e.target.value })}
                          onKeyDown={(e) => e.key === 'Enter' && void commitCellEdit()}
                          onBlur={() => void commitCellEdit()}
                          className="w-24 rounded border border-blue-500 px-1.5 py-0.5 text-right"
                        />
                      ) : (
                        <div
                          onDoubleClick={() =>
                            !isFrozen && setEditingField({ lineId: l.id, field: 'unitPrice', value: l.unit_price })
                          }
                          title={l.price_explanation ?? 'Double-click or press P to override'}
                          className="cursor-text"
                        >
                          <div className="font-semibold text-slate-900">{formatMoney(l.unit_price)}</div>
                          <div className="text-[10px] text-slate-400">{l.price_source}</div>
                        </div>
                      )}
                    </div>

                    <div className="col-span-1 text-right font-mono tabular-nums">
                      <div className="font-semibold text-slate-900">{formatMoney(l.extended_price)}</div>
                      <div className="text-[10px] text-slate-500">{formatPct(l.margin)}</div>
                    </div>

                    <div className="col-span-1 flex justify-end gap-1">
                      {!isFrozen && l.catalog_item_id && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSubsForLine({ lineId: l.id, itemId: l.catalog_item_id! });
                          }}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-blue-50 hover:text-blue-600"
                          title="Find catalog substitutes"
                        >
                          <Layers className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {!isFrozen && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteLine(l.id);
                          }}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                          title="Delete line (Del)"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Exceptions & Commercial Totals Footer */}
          <div className="border-t border-slate-200 bg-white px-4 py-3">
            {exceptions.length > 0 && (
              <div className="mb-2.5 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                {exceptions.map((ex) => (
                  <button
                    key={ex.id}
                    type="button"
                    onClick={() => {
                      if (!ex.line_id) return;
                      const idx = lines.findIndex((l) => l.id === ex.line_id);
                      if (idx >= 0) setSelectedIdx(idx);
                    }}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-left ring-1 ring-inset ${
                      ex.severity === 'critical'
                        ? 'bg-red-50 text-red-800 ring-red-200'
                        : ex.severity === 'warning'
                          ? 'bg-amber-50 text-amber-800 ring-amber-200'
                          : 'bg-slate-50 text-slate-700 ring-slate-200'
                    }`}
                  >
                    {ex.severity === 'critical' ? <AlertCircle className="h-3 w-3 shrink-0" /> : <AlertTriangle className="h-3 w-3 shrink-0" />}
                    <strong>{ex.code}:</strong> {ex.message}
                  </button>
                ))}
              </div>
            )}
            {quote && (
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="text-slate-600">
                  <span className="font-mono font-medium">{lines.length}</span> line(s) · Blended Margin:{' '}
                  <strong className="font-mono text-slate-900 tabular-nums">{formatPct(quote.version.blended_margin)}</strong>
                </div>
                <div className="flex items-center gap-5 font-mono tabular-nums">
                  <span className="text-slate-600">Subtotal: {formatMoney(quote.version.subtotal)}</span>
                  <span className="text-slate-600">Freight: {formatMoney(quote.version.freight_amount)}</span>
                  <span className="text-sm font-bold text-slate-900">
                    Total: {formatMoney(quote.version.total)}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Catalog Search / Add / Swap Modal */}
      <Modal
        open={searchOpen && Boolean(quote)}
        onClose={() => setSearchOpen(false)}
        title={addMode ? 'Add Catalog Line to Quote' : `Swap SKU for Line #${selectedLine?.line_no ?? 1}`}
      >
        <input
          autoFocus
          type="search"
          placeholder="Search SKU, MPN, thread, or description..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none"
        />
        <div className="mt-3 max-h-72 divide-y divide-slate-100 overflow-y-auto">
          {catalogSearchData?.items.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                if (addMode) {
                  void handleAddLineFromCatalog(item);
                } else if (selectedLine) {
                  void handleSwap(selectedLine.id, item.id);
                }
              }}
              className="flex w-full items-center justify-between px-2 py-2.5 text-left text-xs hover:bg-blue-50/70"
            >
              <div>
                <div className="font-mono font-semibold text-slate-900">{item.sku}</div>
                <div className="text-slate-500">{item.name}</div>
              </div>
              <span className="font-mono font-medium text-slate-700 tabular-nums">
                {formatMoney(item.list_price)}/{item.base_uom}
              </span>
            </button>
          ))}
        </div>
      </Modal>

      {/* Header & Freight Modal */}
      <Modal
        open={headerOpen && Boolean(quote)}
        onClose={() => setHeaderOpen(false)}
        title="Edit Commercial Header & Freight"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!quote) return;
            await mutateQuote(
              () =>
                apiFetch(`/v1/quotes/${quote.quotation.id}/header`, {
                  method: 'PATCH',
                  body: JSON.stringify({
                    rowVersion: quote.version.row_version,
                    shipTo: shipToDraft || null,
                    terms: termsDraft || null,
                    freight: { mode: 'flat', value: freightValDraft || '0.00', label: 'Freight' },
                  }),
                }),
              'Quote header updated',
            );
            setHeaderOpen(false);
          }}
          className="space-y-3 text-xs"
        >
          <div>
            <label className="block font-medium text-slate-700">Ship To Address</label>
            <input
              autoFocus
              value={shipToDraft}
              onChange={(e) => setShipToDraft(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700">Payment Terms</label>
              <input
                value={termsDraft}
                onChange={(e) => setTermsDraft(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700">Flat Freight ($)</label>
              <input
                value={freightValDraft}
                onChange={(e) => setFreightValDraft(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setHeaderOpen(false)} className="rounded-lg border px-3 py-1.5">
              Cancel
            </button>
            <button type="submit" className="rounded-lg bg-blue-600 px-4 py-1.5 font-semibold text-white">
              Save Changes
            </button>
          </div>
        </form>
      </Modal>

      {/* Keyboard Shortcuts Modal */}
      <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Workbench Keyboard Shortcuts" maxWidthClass="max-w-sm">
        <ul className="space-y-2 text-xs text-slate-700">
          {[
            ['J / K', 'Move to next / previous line'],
            ['E', 'Jump to next exception line'],
            ['1 / 2 / 3', 'Swap to alternative candidate 1–3'],
            ['/', 'Search catalog to swap SKU'],
            ['Q / U / P', 'Edit quantity / unit / unit price'],
            ['Del', 'Remove selected line'],
            ['Ctrl+Z', 'Undo last edit'],
            ['Ctrl+Enter', 'Submit quote'],
          ].map(([k, desc]) => (
            <li key={k} className="flex items-center justify-between border-b border-slate-100 pb-1.5 last:border-0">
              <span>{desc}</span>
              <kbd className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-800">{k}</kbd>
            </li>
          ))}
        </ul>
      </Modal>

      {/* Clarification Draft Modal */}
      <Modal
        open={Boolean(clarifyDraft)}
        onClose={() => setClarifyDraft(null)}
        title="Buyer Clarification Draft"
      >
        {clarifyDraft && (
          <div className="space-y-3 text-xs">
            <div className="font-semibold text-slate-800">{clarifyDraft.subject}</div>
            <pre className="whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3 font-sans leading-relaxed text-slate-700">
              {clarifyDraft.body}
            </pre>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(`${clarifyDraft.subject}\n\n${clarifyDraft.body}`);
                  notify('success', 'Clarification copied to clipboard');
                  setClarifyDraft(null);
                }}
                className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 font-semibold text-white"
              >
                <Copy className="h-3.5 w-3.5" /> Copy &amp; Close
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Substitutes Modal */}
      <Modal
        open={Boolean(subsForLine)}
        onClose={() => setSubsForLine(null)}
        title="Compatible Catalog Substitutes"
      >
        <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto text-xs">
          {subsData?.items.map((sub) => (
            <button
              key={sub.id}
              type="button"
              onClick={() => {
                if (subsForLine) void handleSwap(subsForLine.lineId, sub.id);
                setSubsForLine(null);
              }}
              className="flex w-full items-center justify-between px-2 py-2.5 text-left hover:bg-blue-50/70"
            >
              <div>
                <div className="font-mono font-semibold text-slate-900">{sub.sku}</div>
                <div className="text-slate-600">{sub.name}</div>
                <div className="text-[11px] text-slate-400">{sub.reason}</div>
              </div>
              <span className="font-mono font-medium text-slate-700 tabular-nums">{formatMoney(sub.list_price)}</span>
            </button>
          ))}
          {!subsData?.items.length && <div className="py-6 text-center text-slate-400">No matching substitutes found.</div>}
        </div>
      </Modal>

      {/* Send to Source Desk Modal (Multi-line selection) */}
      <Modal
        open={sourcingOpen && Boolean(quote)}
        onClose={() => setSourcingOpen(false)}
        title="Send Lines to Source Desk"
        subtitle="Select quote lines and suppliers to request cost quotes"
      >
        {quote && (
          <div className="space-y-4 text-xs">
            <div>
              <div className="mb-1.5 font-semibold text-slate-700">1. Select Quote Lines</div>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
                {lines.map((l) => (
                  <label key={l.id} className="flex items-center gap-2 py-0.5">
                    <input
                      type="checkbox"
                      checked={selectedLineIds.includes(l.id)}
                      onChange={(e) =>
                        setSelectedLineIds((prev) =>
                          e.target.checked ? [...prev, l.id] : prev.filter((x) => x !== l.id),
                        )
                      }
                    />
                    <span className="font-mono text-slate-500">#{l.line_no}</span>
                    <span className="truncate">{l.description_snapshot ?? l.raw_buyer_text}</span>
                  </label>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1.5 font-semibold text-slate-700">2. Select Suppliers</div>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
                {vendorsData?.items.map((v) => (
                  <label key={v.id} className="flex items-center gap-2 py-0.5">
                    <input
                      type="checkbox"
                      checked={selectedVendorIds.includes(v.id)}
                      onChange={(e) =>
                        setSelectedVendorIds((prev) =>
                          e.target.checked ? [...prev, v.id] : prev.filter((x) => x !== v.id),
                        )
                      }
                    />
                    <span className="font-medium">{v.name}</span>
                    <span className="font-mono text-slate-400">({v.erp_vendor_id})</span>
                  </label>
                ))}
                {!vendorsData?.items.length && (
                  <div className="text-slate-400">No vendors yet — add suppliers on Source Desk first.</div>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={!selectedVendorIds.length || !selectedLineIds.length}
              onClick={async () => {
                try {
                  await apiFetch(`/v1/quotes/${quote.quotation.id}/vendor-requests`, {
                    method: 'POST',
                    body: JSON.stringify({
                      lineIds: selectedLineIds,
                      vendorIds: selectedVendorIds,
                    }),
                  });
                  setSourcingOpen(false);
                  notify('success', `Drafted vendor RFQ for ${selectedLineIds.length} line(s)`);
                  navigate('/sourcing');
                } catch (e) {
                  notify('error', e instanceof ApiError ? e.message : 'Failed to create vendor request');
                }
              }}
              className="w-full rounded-lg bg-blue-600 py-2 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              Create Vendor RFQ ({selectedLineIds.length} line(s))
            </button>
          </div>
        )}
      </Modal>
    </div>
  );
}
