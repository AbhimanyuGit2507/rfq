import { Injectable } from '@nestjs/common';
import { type ConnectionCheck, type ConnectionCheckRow, ERP_DOCUMENT_WORDS } from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { csvCell } from '../admin/exports.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { type Coverage, ErpDocumentsService } from './erp-documents.service.js';
import { ErpService, isErpBusy } from './erp.service.js';

/** Slower than this, somebody pricing a quote notices the wait. */
const SLOW_MS = 5_000;
/** Below this share a gap is normal. Above it, something may be read wrong or was never filled in. */
const MANY = 0.1;
const MONTHS = 13;

const n = (x: number) => x.toLocaleString('en-US');
const seconds = (ms: number) => {
  const s = (ms / 1000).toFixed(1);
  return `${s} ${s === '1.0' ? 'second' : 'seconds'}`;
};

/**
 * Says what arrived from the ERP, for the first hour with a real company file. It reads only, and holds counts and
 * monthly totals: no names and no single prices, so that it can be passed to whoever helps with the set-up.
 */
@Injectable()
export class ErpCheckService {
  constructor(
    private readonly erp: ErpService,
    private readonly documents: ErpDocumentsService,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
  ) {}

  async last(tenantId: string): Promise<ConnectionCheck | null> {
    const conn = await this.erp.getActiveConnection(tenantId);
    return (conn?.check_report ?? null) as ConnectionCheck | null;
  }

  async run(who: AuthenticatedSession): Promise<ConnectionCheck> {
    const { tenantId } = who;
    const conn = await this.erp.getActiveConnection(tenantId);
    if (!conn || conn.provider === 'CSV') throw new AppError('NOT_FOUND', 'Connect your ERP first', 404);
    const started = Date.now();
    const health = await this.erp.checkHealth(tenantId);
    const took = Date.now() - started;
    const coverage = await this.documents.coverage(tenantId);
    const [connection, stored] = [
      health.ok
        ? [
            { area: 'Connection', name: 'Answers', value: seconds(took), state: took > SLOW_MS ? 'look' : 'ok', hint: took > SLOW_MS ? 'Slow. People will wait for live prices while they quote.' : '' } as const,
            await this.livePrice(tenantId),
          ]
        : [{ area: 'Connection', name: 'Answers', value: 'No', state: 'stop', hint: health.message ?? 'The ERP could not be reached' } as const],
      await this.tenancy.withTenant(tenantId, async (tx) => ({ rows: await this.stored(tx, conn, coverage), months: await monthsOf(tx) })),
    ];
    const report: ConnectionCheck = { provider: conn.provider, checkedAt: new Date().toISOString(), rows: [...connection, ...stored.rows], months: stored.months };
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.erpConnection.update({ where: { id: conn.id }, data: { check_report: report as object } });
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: who.userId, action: 'erp.checked', entity: 'erp_connection', entityId: conn.id, after: { toLookAt: report.rows.filter((r) => r.state !== 'ok').length } });
    });
    return report;
  }

  async csv(tenantId: string): Promise<string> {
    const report = await this.last(tenantId);
    if (!report) throw new AppError('NOT_FOUND', 'The connection has not been checked yet', 404);
    const RESULTS = { ok: 'OK', look: 'Look at this', stop: 'Fix this first' };
    const rows = [
      ...report.rows.map((r) => [r.area, r.name, r.value, RESULTS[r.state], r.hint]),
      ...report.months.flatMap((m) => [
        ['Monthly totals', `Invoices in ${m.month}`, m.invoices.total, '', `${m.invoices.count} invoices`],
        ['Monthly totals', `Supplier bills in ${m.month}`, m.bills.total, '', `${m.bills.count} bills`],
      ]),
    ];
    return [['Area', 'What', 'Value', 'Result', 'Note'], ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  }

  /** One item for one customer, asked for as a quote would. */
  private async livePrice(tenantId: string): Promise<ConnectionCheckRow> {
    const row = { area: 'Connection', name: 'Live price and stock' };
    const [item, customer] = await this.tenancy.withTenant(tenantId, async (tx) => [
      await tx.catalogItem.findFirst({ where: { is_active: true, list_price: { gt: 0 } }, orderBy: { sku: 'asc' }, select: { erp_item_id: true } }),
      await tx.customer.findFirst({ where: { is_active: true }, orderBy: { name: 'asc' }, select: { erp_customer_id: true } }),
    ]);
    if (!item) return { ...row, value: 'Not tried', state: 'look', hint: 'No item with a price has been read yet.' };
    const started = Date.now();
    try {
      const snap = await this.erp.fetchLiveSnapshot(tenantId, customer?.erp_customer_id ?? null, [item.erp_item_id], true);
      const took = Date.now() - started;
      if (!snap.live) return { ...row, value: 'No answer', state: 'stop', hint: 'Quotes would use the prices from the last update. Reconnect, then check again.' };
      return { ...row, value: seconds(took), state: took > SLOW_MS ? 'look' : 'ok', hint: took > SLOW_MS ? 'Slow. People will wait for live prices while they quote.' : '' };
    } catch (err) {
      if (!isErpBusy(err)) throw err;
      return { ...row, value: 'Not tried', state: 'look', hint: 'The ERP was busy with another request, such as reading records. Check again in a few minutes.' };
    }
  }

  private async stored(tx: TenantTx, conn: { provider: string; external_ids: unknown }, coverage: Coverage): Promise<ConnectionCheckRow[]> {
    const [items] = await tx.$queryRaw<[{ total: number; no_mpn: number; no_price: number; no_cost: number }]>`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE coalesce(mpn, '') = '')::int AS no_mpn,
             count(*) FILTER (WHERE coalesce(list_price, 0) = 0)::int AS no_price,
             count(*) FILTER (WHERE coalesce(standard_cost, 0) = 0)::int AS no_cost
      FROM public.catalog_items WHERE is_active`;
    const [customers] = await tx.$queryRaw<[{ total: number; no_domain: number }]>`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE cardinality(email_domains) = 0)::int AS no_domain FROM public.customers WHERE is_active`;
    const total = (area: string, count: number, of: string): ConnectionCheckRow => ({
      area, name: 'Read', value: n(count), state: count === 0 ? 'stop' : 'ok', hint: count === 0 ? `No ${of} arrived. Press “Update now” and look at the error.` : `Compare with the number of active ${of} in your ERP.`,
    });
    const gap = (area: string, name: string, count: number, all: number, hint: string): ConnectionCheckRow => {
      const isMany = count > all * MANY;
      return { area, name, value: `${n(count)} of ${n(all)}`, state: isMany ? 'look' : 'ok', hint: isMany ? hint : '' };
    };
    const ids = (conn.external_ids ?? {}) as { freightItemId?: string | null; miscItemId?: string | null };
    const chosen = (name: string, id: string | null | undefined, hint: string): ConnectionCheckRow => ({
      area: 'Quotes and orders', name, value: id ? 'Chosen' : 'Not chosen', state: id ? 'ok' : 'look', hint: id ? '' : hint,
    });

    // Odoo works a customer's price out itself, so there are no levels to read.
    const levels: ConnectionCheckRow[] = conn.provider === 'ODOO' ? [] : [
      { area: 'Items', name: 'Prices from price levels', value: n(await tx.customerPriceRule.count({ where: { source: 'ERP_IMPORT' } })), state: 'ok', hint: 'Compare with the price levels in your ERP. None is fine if you do not use them.' },
    ];

    const rows: ConnectionCheckRow[] = [
      total('Items', items.total, 'items'),
      ...(items.total > 0
        ? [
            gap('Items', 'Without a manufacturer part number', items.no_mpn, items.total, 'Requests that name only that number are matched by description.'),
            gap('Items', 'Without a price', items.no_price, items.total, 'Lines with these items wait for a price from the rep.'),
            gap('Items', 'Without a cost', items.no_cost, items.total, 'Margins and sales below cost cannot be checked for these.'),
          ]
        : []),
      ...levels,
      total('Customers', customers.total, 'customers'),
      ...(customers.total > 0
        ? [gap('Customers', 'Without a company email address', customers.no_domain, customers.total, 'Requests from these are not matched to the customer by their address. The rep chooses once.')]
        : []),
      chosen('Item for freight', ids.freightItemId, 'Quotes with freight cannot be written to the ERP until you choose one below.'),
      chosen('Item for lines that are not in the catalog', ids.miscItemId, 'Quotes with such lines cannot be written to the ERP until you choose one below.'),
    ];
    if (!coverage.provider) return rows;
    if (!coverage.on) {
      return [...rows, { area: 'Records', name: 'Invoices, bills and orders', value: 'Not read', state: 'look', hint: 'Turn on exception reports to read them. Monthly totals to compare appear here afterwards.' }];
    }
    for (const k of coverage.kinds) {
      rows.push({
        area: 'Records', name: ERP_DOCUMENT_WORDS[k.kind], value: n(k.count), state: k.unavailable || !k.isComplete ? 'look' : 'ok',
        hint: k.unavailable ?? (k.isComplete ? '' : k.readBackTo ? `Still reading. Read back to ${k.readBackTo}.` : 'Not read yet.'),
      });
    }
    const [lines] = await tx.$queryRaw<[{ all: number; no_unit: number; foreign: number }]>`
      SELECT count(*)::int AS "all", count(*) FILTER (WHERE l.erp_item_id IS NOT NULL AND l.uom IS NOT NULL AND l.unit_size IS NULL)::int AS no_unit,
             count(DISTINCT d.id) FILTER (WHERE d.foreign_currency IS NOT NULL)::int AS foreign
      FROM public.erp_document_lines l JOIN public.erp_documents d ON d.id = l.document_id`;
    if (lines.no_unit > 0) rows.push({ area: 'Records', name: 'Lines with a unit we do not know', value: `${n(lines.no_unit)} of ${n(lines.all)}`, state: 'look', hint: 'Price and quantity reports leave these lines out.' });
    if (lines.foreign > 0) rows.push({ area: 'Records', name: 'In another currency', value: n(lines.foreign), state: 'look', hint: 'Reports and the monthly totals leave these out.' });
    return rows;
  }
}

/** This month so far and the twelve before it, newest first. */
async function monthsOf(tx: TenantTx): Promise<ConnectionCheck['months']> {
  const rows = await tx.$queryRaw<Array<{ month: string; invoices: number; invoiced: string; bills: number; billed: string }>>`
    SELECT to_char(m, 'YYYY-MM') AS month,
           count(d.id) FILTER (WHERE d.kind = 'INVOICE')::int AS invoices, coalesce(sum(d.total) FILTER (WHERE d.kind = 'INVOICE'), 0)::numeric(18, 2)::text AS invoiced,
           count(d.id) FILTER (WHERE d.kind = 'BILL')::int AS bills, coalesce(sum(d.total) FILTER (WHERE d.kind = 'BILL'), 0)::numeric(18, 2)::text AS billed
    FROM generate_series(date_trunc('month', now()) - make_interval(months => ${MONTHS - 1}), date_trunc('month', now()), '1 month') m
    LEFT JOIN public.erp_documents d ON d.doc_date >= m::date AND d.doc_date < (m + interval '1 month')::date AND d.kind IN ('INVOICE', 'BILL') AND d.foreign_currency IS NULL
    GROUP BY m ORDER BY m DESC`;
  if (rows.every((r) => r.invoices + r.bills === 0)) return [];
  return rows.map((r) => ({ month: r.month, invoices: { count: r.invoices, total: r.invoiced }, bills: { count: r.bills, total: r.billed } }));
}
