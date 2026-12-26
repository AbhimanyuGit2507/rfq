import { Injectable } from '@nestjs/common';
import { ERP_DOCUMENT_KINDS, hasPermission, MONEY_KINDS, MONEY_WORDS, type MoneyKind, type Permission } from '@cd/contracts';
import { Prisma } from '@prisma/client';
import { isLimitedToOwn, visiblePage } from '../auth/request-visibility.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { EmbeddingService, formatPgVector } from '../catalog/embedding.service.js';
import { MoneyService } from '../money/money.service.js';
import { ResultsService } from '../reports/results.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';

export type Args = Record<string, string>;
/** A record an answer can rest on, and where to see it. */
export interface Source {
  label: string;
  to: string;
}
export interface Looked {
  data: unknown;
  sources?: Source[];
}
export interface ToolText {
  name: string;
  /** For the model: what it gives back, and its arguments. */
  about: string;
  args: Record<string, string>;
  needs?: Permission;
}
interface Tool extends ToolText {
  /** For the person waiting: "Looked at quotes". */
  said: string;
  run(who: AuthenticatedSession, args: Args): Promise<Looked>;
}

const MOST = 20;
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const isDay = (s: string | undefined): s is string => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') && !Number.isNaN(Date.parse(s!));
const has = Prisma.sql;
const none = Prisma.empty;

/** Quotes with their total, customer and owner, only those this person may see. */
const QUOTES = (who: AuthenticatedSession, limited: boolean) => has`
  SELECT q.id, q.rfq_id, q.quote_number AS number, c.name AS customer, u.name AS owner, coalesce(q.outcome, q.status) AS status, q.outcome_reason AS reason,
         v.total::numeric(18,2) AS total, round(v.blended_margin, 4) AS margin, q.created_at::date AS made, v.sent_at::date AS sent, v.header->>'validUntil' AS valid_until, v.id AS version_id,
         (SELECT count(*)::int FROM public.quote_lines l WHERE l.version_id = v.id AND l.catalog_item_id IS NULL AND l.unit_price = 0) AS lines_without_a_price
  FROM public.quotations q
  JOIN public.quote_versions v ON v.quotation_id = q.id AND v.version = q.current_version
  LEFT JOIN public.rfqs r ON r.id = q.rfq_id
  LEFT JOIN public.customers c ON c.id = q.customer_id
  LEFT JOIN public.users u ON u.id = coalesce(q.owner_user_id, r.owner_user_id)
  ${limited ? has`WHERE coalesce(q.owner_user_id, r.owner_user_id) IS NULL OR coalesce(q.owner_user_id, r.owner_user_id) = ${who.userId}::uuid` : none}`;

const quoteLink = (q: { rfq_id: string | null; id: string }) => (q.rfq_id ? `/rfq/${q.rfq_id}` : `/quote/${q.id}/preview`);

/**
 * What the assistant can look up. Everything goes through the same limits as the pages: a rep who sees only their own
 * requests gets only those here, and the exception reports are for managers. Nothing in here changes anything.
 */
@Injectable()
export class AssistantTools {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly results: ResultsService,
    private readonly money: MoneyService,
    private readonly catalog: CatalogService,
    private readonly embeddings: EmbeddingService,
  ) {}

  private in<T>(who: AuthenticatedSession, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return this.tenancy.withTenant(who.tenantId, async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
      return fn(tx);
    });
  }

  for(who: AuthenticatedSession): Tool[] {
    return this.all.filter((t) => !t.needs || hasPermission(who.role, t.needs));
  }

  /** What there is that this person's role does not see. */
  hidden(who: AuthenticatedSession): string[] {
    return this.all.filter((t) => t.needs && !hasPermission(who.role, t.needs)).map((t) => t.said.replace('your ', 'the '));
  }

  private readonly all: Tool[] = [
    {
      name: 'find_quotes', said: 'quotes',
      about: 'Quotes, with how many there are, what they add up to and the first 20. A total leaves out lines_without_a_price. margin is a share, 0.25 is 25%.',
      args: {
        customer: 'part of the customer’s name', text: 'part of the quote number, or of an item number or description on it',
        status: 'draft, awaiting_approval, approved, sent, won, lost, or open for everything not won or lost', from: 'made on or after, YYYY-MM-DD', to: 'made on or before, YYYY-MM-DD',
        expires_before: 'sent quotes whose prices end on or before, YYYY-MM-DD', sort: 'newest, oldest, largest or lowest_margin',
      },
      run: (who, a) => this.in(who, async (tx) => {
        const where = [
          a.customer ? has`x.customer ILIKE ${like(a.customer)}` : null,
          a.text ? has`(x.number ILIKE ${like(a.text)} OR EXISTS (SELECT 1 FROM public.quote_lines l WHERE l.version_id = x.version_id AND (l.sku_snapshot ILIKE ${like(a.text)} OR l.description_snapshot ILIKE ${like(a.text)})))` : null,
          a.status === 'open' ? has`x.status NOT IN ('won', 'lost', 'superseded')` : a.status === 'draft' ? has`x.status IN ('draft', 'in_review')` : a.status ? has`x.status = ${a.status}` : null,
          isDay(a.from) ? has`x.made >= ${a.from}::date` : null,
          isDay(a.to) ? has`x.made <= ${a.to}::date` : null,
          isDay(a.expires_before) ? has`x.status = 'sent' AND x.valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND x.valid_until <= ${a.expires_before}` : null,
        ].filter((w) => w !== null);
        const order = { oldest: has`made ASC`, largest: has`total DESC NULLS LAST`, lowest_margin: has`margin ASC NULLS LAST` }[a.sort ?? ''] ?? has`made DESC, number DESC`;
        const rows = await tx.$queryRaw<any[]>`
          WITH x AS (${QUOTES(who, await isLimitedToOwn(tx, who))}), f AS (SELECT * FROM x ${where.length ? has`WHERE ${Prisma.join(where, ' AND ')}` : none})
          SELECT f.*, count(*) OVER ()::int AS n, sum(total) OVER ()::text AS sum FROM f ORDER BY ${order} LIMIT ${MOST}`;
        return {
          data: { count: rows[0]?.n ?? 0, total_of_all: rows[0]?.sum ?? '0', quotes: rows.map(({ id: _, rfq_id: _r, version_id: _v, n: _n, sum: _s, made, sent, total, ...q }) => ({ ...q, total: dollars(total), made: day(made), sent: day(sent) })) },
          sources: rows.map((q) => ({ label: q.number, to: quoteLink(q) })),
        };
      }),
    },
    {
      name: 'quote_details', said: 'a quote',
      about: 'One quote line by line: prices, costs, margins, notes and why it waits for approval.',
      args: { number: 'the quote number' },
      run: (who, a) => this.in(who, async (tx) => {
        const [q] = await tx.$queryRaw<any[]>`WITH x AS (${QUOTES(who, await isLimitedToOwn(tx, who))}) SELECT * FROM x WHERE lower(number) = lower(${a.number ?? ''}) LIMIT 1`;
        if (!q) return { data: { found: false } };
        const lines = await tx.quoteLine.findMany({ where: { version_id: q.version_id }, orderBy: { line_no: 'asc' }, take: 60 });
        const exceptions = await tx.quoteException.findMany({ where: { version_id: q.version_id, resolved_at: null }, select: { severity: true, message: true }, take: 30 });
        const followups = await tx.followup.findMany({ where: { quotation_id: q.id }, orderBy: { due_at: 'asc' }, select: { status: true, due_at: true } });
        const { id: _, rfq_id: _r, version_id: _v, made, sent, total, ...head } = q;
        return {
          data: {
            ...head, total: dollars(total), made: day(made), sent: day(sent),
            lines: lines.map((l) => ({
              line: l.line_no, asked: cut(l.raw_buyer_text), item: l.sku_snapshot, description: cut(l.description_snapshot), qty: str(l.qty), unit: l.uom,
              ...(!l.catalog_item_id && l.unit_price.isZero()
                ? { state: 'No item chosen yet, so no price' }
                : { unit_price: str(l.unit_price), unit_cost: str(l.unit_cost), line_total: str(l.extended_price), margin: str(l.margin), in_stock: str(l.stock_available), price_from: l.price_explanation }),
            })),
            flags: exceptions.map((e) => `${e.message} (${e.severity})`),
            reminders: followups.map((f) => ({ day: day(f.due_at), status: f.status })),
          },
          sources: [{ label: q.number, to: quoteLink(q) }],
        };
      }),
    },
    {
      name: 'find_customers', said: 'customers',
      about: 'Customers with terms, credit, balance, their rep, and how their quotes went.',
      args: { text: 'part of the name or account number', rep: 'name of the rep they belong to, or nobody' },
      run: (who, a) => this.in(who, async (tx) => {
        const limited = await isLimitedToOwn(tx, who);
        const rows = await tx.$queryRaw<any[]>`
          WITH x AS (${QUOTES(who, limited)}), w AS (
            SELECT q.customer_id, count(*)::int AS quotes, count(*) FILTER (WHERE x.status = 'won')::int AS won, count(*) FILTER (WHERE x.status = 'lost')::int AS lost, max(x.made) AS last_quote
            FROM x JOIN public.quotations q ON q.id = x.id GROUP BY 1
          )
          SELECT c.id, c.name, regexp_replace(c.erp_customer_id, '^odoo:[0-9a-f]+:', '') AS account, c.terms, c.credit_limit_cache::numeric(18,2)::text AS credit_limit, c.open_balance_cache::numeric(18,2)::text AS open_balance,
                 c.credit_hold_cache AS on_credit_hold, u.name AS rep, coalesce(w.quotes, 0) AS quotes, coalesce(w.won, 0) AS won, coalesce(w.lost, 0) AS lost, w.last_quote, count(*) OVER ()::int AS n
          FROM public.customers c LEFT JOIN w ON w.customer_id = c.id LEFT JOIN public.users u ON u.id = c.owner_user_id
          WHERE c.is_active ${a.text ? has`AND (c.name ILIKE ${like(a.text)} OR c.erp_customer_id ILIKE ${like(a.text)})` : none}
            ${a.rep ? (/^(nobody|none|no one)$/i.test(a.rep) ? has`AND c.owner_user_id IS NULL` : has`AND u.name ILIKE ${like(a.rep)}`) : none}
          ORDER BY coalesce(w.quotes, 0) DESC, c.name LIMIT ${MOST}`;
        return {
          data: { count: rows[0]?.n ?? 0, customers: rows.map(({ id: _, n: _n, last_quote, ...c }) => ({ ...c, last_quote: day(last_quote) })) },
          sources: rows.map((c) => ({ label: c.name, to: `/customers/${c.id}` })),
        };
      }),
    },
    {
      name: 'find_items', said: 'the catalog',
      about: 'Items from the catalog: number, name, stock, list price and cost. Finds them by number or by describing them.',
      args: { text: 'item number or description' },
      run: async (who, a) => {
        const found = ((await this.catalog.searchManual({ tenantId: who.tenantId, q: a.text ?? '' })) as Array<{ id: string }>).slice(0, 10).map((i) => i.id);
        const rows = await this.in(who, (tx) => tx.catalogItem.findMany({ where: { id: { in: found } } }));
        return {
          data: {
            items: rows.toSorted((x, y) => found.indexOf(x.id) - found.indexOf(y.id)).map((i) => ({
              item: i.sku, name: i.name, unit: i.base_uom, available: str(i.qty_available_cache), stock_read: day(i.stock_cached_at), list_price: str(i.list_price), cost: str(i.standard_cost),
            })),
          },
          sources: rows.map((i) => ({ label: i.sku, to: '/catalog' })),
        };
      },
    },
    {
      name: 'price_history', said: 'earlier prices',
      about: 'What an item was quoted for before, to whom, and whether the quote was won. Newest first.',
      args: { item: 'the item number', customer: 'part of the customer’s name' },
      run: (who, a) => this.in(who, async (tx) => {
        const rows = await tx.$queryRaw<any[]>`
          WITH x AS (${QUOTES(who, await isLimitedToOwn(tx, who))})
          SELECT x.id, x.rfq_id, x.number, x.customer, x.made, x.status, l.sku_snapshot AS item, l.qty::text, l.uom AS unit, l.unit_price::text, l.unit_cost::text, round(l.margin, 4) AS margin
          FROM x JOIN public.quote_lines l ON l.version_id = x.version_id
          WHERE l.sku_snapshot ILIKE ${like(a.item ?? '')} ${a.customer ? has`AND x.customer ILIKE ${like(a.customer)}` : none}
          ORDER BY x.made DESC, x.number DESC LIMIT ${MOST}`;
        return { data: { quoted: rows.map(({ id: _, rfq_id: _r, made, ...r }) => ({ ...r, quoted_on: day(made) })) }, sources: rows.map((q) => ({ label: q.number, to: quoteLink(q) })) };
      }),
    },
    {
      name: 'waiting', said: 'what is waiting',
      about: 'What waits for this person now: requests to check, approvals, follow-ups to send, quotes about to expire, purchase orders to check.',
      args: {},
      run: (who) => this.in(who, async (tx) => {
        const limited = await isLimitedToOwn(tx, who);
        const mine = limited ? has`AND (r.owner_user_id IS NULL OR r.owner_user_id = ${who.userId}::uuid)` : none;
        const requests = await tx.$queryRaw<any[]>`
          SELECT r.id, m.subject, m.sender_address AS sender, q.quote_number AS quote, r.received_at::date AS received, u.name AS owner, count(*) OVER ()::int AS n
          FROM public.rfqs r JOIN public.messages m ON m.id = r.message_id LEFT JOIN public.quotations q ON q.rfq_id = r.id LEFT JOIN public.users u ON u.id = r.owner_user_id
          WHERE r.status NOT IN ('closed', 'failed') AND r.intent <> 'PURCHASE_ORDER' AND (q.id IS NULL OR (q.status IN ('draft', 'in_review') AND q.outcome IS NULL)) ${mine}
          ORDER BY r.received_at LIMIT 10`;
        const quotes = await tx.$queryRaw<any[]>`
          WITH x AS (${QUOTES(who, limited)})
          SELECT *, CASE WHEN status = 'awaiting_approval' THEN 'approval' ELSE 'expiring' END AS why FROM x
          WHERE status = 'awaiting_approval' OR (status = 'sent' AND valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND valid_until BETWEEN to_char(current_date - 30, 'YYYY-MM-DD') AND to_char(current_date + 7, 'YYYY-MM-DD'))
          ORDER BY valid_until LIMIT 30`;
        const followups = await tx.$queryRaw<any[]>`
          WITH x AS (${QUOTES(who, limited)}) SELECT x.number, x.customer, x.total::text, f.due_at::date AS due FROM public.followups f JOIN x ON x.id = f.quotation_id WHERE f.status = 'drafted' ORDER BY f.due_at LIMIT 20`;
        const orderIds = await visiblePage(tx, who, 'order', { limit: 20, oldestFirst: true, status: 'pending_review' });
        const orders = await tx.$queryRaw<any[]>`
          SELECT o.id, o.buyer_po_number AS purchase_order, c.name AS customer FROM public.inbound_orders o LEFT JOIN public.customers c ON c.id = o.customer_id
          WHERE o.status = 'pending_review' ${orderIds ? has`AND o.id = ANY(${orderIds}::uuid[])` : none} ORDER BY o.created_at LIMIT 20`;
        const brief = (q: any) => ({ number: q.number, customer: q.customer, total: dollars(q.total), lines_without_a_price: q.lines_without_a_price, margin: q.margin, valid_until: q.valid_until });
        return {
          data: {
            requests_to_check: { count: requests[0]?.n ?? 0, oldest: requests.map(({ id: _, n: _n, received, subject, ...r }) => ({ ...r, subject: cut(subject), received: day(received) })) },
            quotes_waiting_for_a_managers_approval: quotes.filter((q) => q.why === 'approval').map(brief),
            sent_quotes_about_to_expire: quotes.filter((q) => q.why === 'expiring').map(brief),
            follow_ups_ready_to_send: followups.map((f) => ({ ...f, due: day(f.due) })),
            purchase_orders_to_check: orders.map(({ id: _, ...o }) => o),
          },
          sources: [
            ...quotes.map((q) => ({ label: q.number, to: quoteLink(q) })),
            ...requests.map((r) => ({ label: r.quote ?? r.subject ?? r.sender, to: `/rfq/${r.id}` })),
            ...orders.map((o) => ({ label: o.purchase_order ?? 'Order', to: `/orders/${o.id}` })),
          ],
        };
      }),
    },
    {
      name: 'results', said: 'the reports', needs: 'audit:view',
      about: 'How quoting went in a period: requests, quotes, what was sent and won, win rate, margin and minutes to a draft. Shares are 0 to 1.',
      args: { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' },
      run: (who, a) => this.in(who, async (tx) => {
        const from = isDay(a.from) ? new Date(a.from) : null;
        const to = isDay(a.to) ? new Date(Date.parse(a.to) + 86_400_000) : new Date();
        const r = await this.results.between(tx, from, to);
        const people = await tx.$queryRaw<any[]>`
          SELECT u.name AS rep, count(*)::int AS quotes, count(*) FILTER (WHERE q.outcome = 'won')::int AS won, count(*) FILTER (WHERE q.outcome = 'lost')::int AS lost,
                 coalesce(sum(v.total) FILTER (WHERE q.outcome = 'won'), 0)::numeric(18,2)::text AS won_total
          FROM public.quotations q JOIN public.quote_versions v ON v.quotation_id = q.id AND v.version = q.current_version JOIN public.users u ON u.id = q.owner_user_id
          WHERE q.created_at >= ${from ?? new Date(0)} AND q.created_at < ${to} GROUP BY u.name ORDER BY 2 DESC LIMIT 30`;
        return {
          data: {
            requests: r.rfqCount, quotes_made: r.quoteCount, quotes_approved_or_sent: r.approvedOrSentCount, value_of_those: r.totalSentValue, average_margin_of_those: r.avgBlendedMargin,
            won: r.wonCount, win_rate: r.winRate, middle_minutes_to_a_draft: r.medianTimeToDraftMins, by_rep: people,
          },
          sources: [{ label: 'Reports', to: '/reports' }],
        };
      }),
    },
    {
      name: 'sales_figures', said: 'your invoices', needs: 'money:view',
      about: 'What was really sold, from the ERP’s invoices less its credit memos, added up. Needs the copy of the ERP’s records.',
      args: { by: 'customer, item, month or total', from: 'YYYY-MM-DD', to: 'YYYY-MM-DD', customer: 'part of the customer’s name', item: 'part of the item number', order: 'most or least' },
      run: (who, a) => this.in(who, async (tx) => {
        const copy = await this.copyOf(who.tenantId, ['INVOICE', 'CREDIT_MEMO'], a.from);
        if ('unavailable' in copy) return { data: copy, sources: [{ label: 'Exceptions', to: '/exceptions' }] };
        const by = { customer: has`d.party_name`, item: has`coalesce(c.sku, l.description)`, month: has`to_char(d.doc_date, 'YYYY-MM')` }[a.by ?? ''] ?? has`'all'`;
        const rows = await tx.$queryRaw<any[]>`
          SELECT ${by} AS name, sum(CASE WHEN d.kind = 'INVOICE' THEN l.amount ELSE -l.amount END)::numeric(18,2)::text AS sales, count(DISTINCT d.id) FILTER (WHERE d.kind = 'INVOICE')::int AS invoices,
                 sum(CASE WHEN d.kind = 'INVOICE' THEN l.qty * l.unit_size ELSE -l.qty * l.unit_size END)::text AS qty, max(d.doc_date) FILTER (WHERE d.kind = 'INVOICE') AS last_sale, count(*) OVER ()::int AS n
          FROM public.erp_documents d JOIN public.erp_document_lines l ON l.document_id = d.id LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
          WHERE d.kind IN ('INVOICE', 'CREDIT_MEMO') AND d.foreign_currency IS NULL
            ${isDay(a.from) ? has`AND d.doc_date >= ${a.from}::date` : none} ${isDay(a.to) ? has`AND d.doc_date <= ${a.to}::date` : none}
            ${a.customer ? has`AND d.party_name ILIKE ${like(a.customer)}` : none} ${a.item ? has`AND (c.sku ILIKE ${like(a.item)} OR l.description ILIKE ${like(a.item)})` : none}
          GROUP BY 1 ORDER BY ${a.by === 'month' ? has`1` : a.order === 'least' ? has`sum(CASE WHEN d.kind = 'INVOICE' THEN l.amount ELSE -l.amount END) ASC` : has`sum(CASE WHEN d.kind = 'INVOICE' THEN l.amount ELSE -l.amount END) DESC`} LIMIT 30`;
        return { data: { ...copy, groups: rows[0]?.n ?? 0, note: 'Before tax. qty adds up only for one item.', rows: rows.map(({ n: _, last_sale, ...r }) => ({ ...r, last_sale: day(last_sale) })) }, sources: [{ label: 'Exceptions', to: '/exceptions' }] };
      }),
    },
    {
      name: 'erp_records', said: 'your ERP’s invoices, bills and orders', needs: 'money:view',
      about: 'Invoices, bills, credits and orders from the ERP, with how many there are, their total, what is open, and the first 20 with their lines.',
      args: {
        kind: ERP_DOCUMENT_KINDS.join(', '), party: 'part of the customer’s or supplier’s name', number: 'its number, or the supplier’s', item: 'part of an item number on it', from: 'YYYY-MM-DD', to: 'YYYY-MM-DD',
        only: 'open for unpaid or not complete, overdue for past the due or expected day',
      },
      run: (who, a) => this.in(who, async (tx) => {
        const kind = ERP_DOCUMENT_KINDS.find((k) => k === a.kind) ?? 'INVOICE';
        const copy = await this.copyOf(who.tenantId, [kind], a.from);
        if ('unavailable' in copy) return { data: copy, sources: [{ label: 'Exceptions', to: '/exceptions' }] };
        const rows = await tx.$queryRaw<any[]>`
          SELECT d.id, d.party_name AS party, d.number, d.their_number, d.doc_date AS date, d.due_date AS due, d.expected_date AS expected, d.total::numeric(18,2)::text AS total,
                 d.open_amount::numeric(18,2)::text AS open, d.is_open, d.foreign_currency, count(*) OVER ()::int AS n, count(d.foreign_currency) OVER ()::int AS foreign_n,
                 (sum(d.total) FILTER (WHERE d.foreign_currency IS NULL) OVER ())::numeric(18,2)::text AS sum, (sum(d.open_amount) FILTER (WHERE d.foreign_currency IS NULL) OVER ())::numeric(18,2)::text AS open_sum
          FROM public.erp_documents d
          WHERE d.kind = ${kind} ${a.party ? has`AND d.party_name ILIKE ${like(a.party)}` : none} ${a.number ? has`AND (d.number ILIKE ${like(a.number)} OR d.their_number ILIKE ${like(a.number)})` : none}
            ${isDay(a.from) ? has`AND d.doc_date >= ${a.from}::date` : none} ${isDay(a.to) ? has`AND d.doc_date <= ${a.to}::date` : none}
            ${a.only === 'open' || a.only === 'overdue' ? has`AND d.is_open` : none} ${a.only === 'overdue' ? has`AND coalesce(d.due_date, d.expected_date) < current_date` : none}
            ${a.item ? has`AND EXISTS (SELECT 1 FROM public.erp_document_lines l LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id WHERE l.document_id = d.id AND (c.sku ILIKE ${like(a.item)} OR l.description ILIKE ${like(a.item)}))` : none}
          ORDER BY d.doc_date DESC, d.id LIMIT ${MOST}`;
        const lines = await tx.$queryRaw<any[]>`
          SELECT l.document_id, coalesce(c.sku, left(l.description, 80)) AS item, l.qty::text, l.uom AS unit, l.unit_price::text, l.amount::text
          FROM public.erp_document_lines l LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
          WHERE l.document_id = ANY(${rows.map((r) => r.id)}::uuid[]) ORDER BY l.document_id, l.line_no LIMIT 150`;
        return {
          data: {
            ...copy, kind, count: rows[0]?.n ?? 0, in_other_currencies: rows[0]?.foreign_n ?? 0, total_of_all: rows[0]?.sum ?? '0', open_of_all: rows[0]?.open_sum ?? null,
            records: rows.map(({ id, n: _n, sum: _s, open_sum: _o, foreign_n: _f, date, due, expected, ...r }) => ({
              ...r, date: day(date), due: day(due), expected: day(expected), lines: lines.filter((l) => l.document_id === id).map(({ document_id: _, ...l }) => l),
            })),
          },
          sources: [{ label: 'Exceptions', to: '/exceptions' }],
        };
      }),
    },
    {
      name: 'money_findings', said: 'your exception reports', needs: 'money:view',
      about: `The exception reports: duplicate or overbilled supplier bills, shipments not invoiced, past-due invoices, sales below cost, cost increases not passed on, overdue purchase orders, dead stock and inactive customers. Without kind: how many of each and their amount. With kind: the largest 15, their proof and whom each is assigned to. The amounts of different kinds must not be added up. Kinds: ${MONEY_KINDS.map((k) => `${k} (${MONEY_WORDS[k].name})`).join(', ')}.`,
      args: { kind: 'one of the kinds' },
      run: async (who, a) => {
        const kind = MONEY_KINDS.find((k) => k === a.kind);
        const sources = [{ label: 'Exceptions', to: '/exceptions' }];
        if (kind) {
          const { items, total } = await this.money.list(who.tenantId, { kind, status: 'open', limit: 15 });
          const { limits } = (await this.money.overview(who.tenantId)).checks.find((c) => c.kind === kind)!;
          return {
            data: {
              kind, how: MONEY_WORDS[kind].how(limits), count: total,
              findings: items.map((f) => ({ id: f.id, title: f.proof.title, detail: f.proof.detail, amount: f.amount, assigned_to: f.assignedTo?.name, columns: f.proof.columns.map((c) => c.name), rows: f.proof.rows.slice(0, 8) })),
            },
            sources,
          };
        }
        const o = await this.money.overview(who.tenantId);
        if (!o.coverage.on) return { data: { unavailable: OFF }, sources };
        return { data: o.checks.map((c) => ({ kind: c.kind, name: MONEY_WORDS[c.kind as MoneyKind].name, count: c.open.count, amount: c.open.amount, amount_means: MONEY_WORDS[c.kind as MoneyKind].amount, cannot_say: c.limits.on ? c.whyNot : 'This report is turned off.' })), sources };
      },
    },
    {
      name: 'search_documents', said: 'your documents',
      about: 'Passages from the company’s own documents given to the assistant, such as its freight or returns policy.',
      args: { text: 'what to look for' },
      run: (who, a) => this.in(who, async (tx) => {
        const vector = formatPgVector(this.embeddings.hashEmbed(a.text ?? ''));
        const rows = await tx.$queryRaw<Array<{ title: string; content: string }>>`
          SELECT d.title, c.content FROM public.tenant_document_chunks c JOIN public.tenant_documents d ON d.id = c.document_id
          WHERE c.embedding IS NOT NULL ORDER BY c.embedding <=> ${vector}::vector LIMIT 4`;
        return { data: { passages: rows }, sources: [] };
      }),
    },
  ];

  /** Whether the copy of the ERP's records can answer, and from which day on. A sum over months that are not there yet would look right. */
  private async copyOf(tenantId: string, kinds: string[], from: string | undefined): Promise<{ unavailable: string } | { records_start: string; incomplete?: string }> {
    const { coverage } = await this.money.overview(tenantId);
    if (!coverage.on) return { unavailable: OFF };
    const read = coverage.kinds.filter((k) => kinds.includes(k.kind));
    const hidden = read.find((k) => k.unavailable);
    if (hidden) return { unavailable: hidden.unavailable! };
    if (read.some((k) => !k.readBackTo)) return { unavailable: 'These records are still being read from the ERP.' };
    const start = read.map((k) => k.readBackTo!).toSorted().at(-1)!;
    const isCovered = isDay(from) && from >= start;
    if (isCovered || (read.every((k) => k.isComplete) && !isDay(from))) return { records_start: start };
    const why = read.every((k) => k.isComplete) ? 'The app keeps two years of records.' : 'Older ones are still being read from the ERP.';
    return { records_start: start, incomplete: `These figures hold only what happened since ${start}. ${why} Say so in the answer.` };
  }
}

const OFF = 'The app does not read invoices, bills and orders from the ERP. An admin can turn that on under Exceptions.';
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const str = (d: { toString(): string } | null) => (d === null ? null : d.toString());
const dollars = (d: { toFixed(n: number): string } | null) => (d === null ? null : d.toFixed(2));
const cut = (s: string | null) => (s && s.length > 160 ? `${s.slice(0, 160)}…` : s);
