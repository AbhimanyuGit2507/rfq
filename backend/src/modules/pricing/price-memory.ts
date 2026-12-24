import { dec } from '@cd/pricing';
import type { TenantTx } from '../tenancy/tenancy.service.js';

/** How far back other customers' prices are still a fair comparison. */
const PEER_DAYS = 180;
/** Fewer customers than this is an anecdote, not a going rate. */
const MIN_PEERS = 3;
/** A price this close to the going rate is not worth mentioning. */
const WORTH_SAYING = 0.97;

export interface PastPrice {
  catalogItemId: string;
  customerId: string | null;
  /** Price for one base unit, so different pack sizes compare. */
  perBase: string;
  sentAt: Date;
  quoteNumber: string;
  outcome: string | null;
}

export interface Memory {
  last: { perBase: string; sentAt: Date; quoteNumber: string; won: boolean } | null;
  peers: { perBase: string; customers: number } | null;
}

/** What this customer was last quoted, and the middle price of what other customers were last quoted. */
export function remember(past: PastPrice[], itemId: string, customerId: string | null, now = new Date()): Memory {
  const rows = past.filter((p) => p.catalogItemId === itemId).sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
  const own = customerId ? rows.find((r) => r.customerId === customerId) : undefined;
  const since = now.getTime() - PEER_DAYS * 86_400_000;
  const latestByCustomer = new Map<string, PastPrice>();
  for (const r of rows) {
    // A quote the buyer turned down says nothing about what the item sells for.
    if (!r.customerId || r.customerId === customerId || r.outcome === 'lost' || r.sentAt.getTime() < since) continue;
    if (!latestByCustomer.has(r.customerId)) latestByCustomer.set(r.customerId, r);
  }
  const prices = [...latestByCustomer.values()].map((r) => dec(r.perBase)).sort((a, b) => a.comparedTo(b));
  const mid = prices.length >> 1;
  return {
    last: own ? { perBase: own.perBase, sentAt: own.sentAt, quoteNumber: own.quoteNumber, won: own.outcome === 'won' } : null,
    peers:
      prices.length >= MIN_PEERS
        ? {
            perBase: (prices.length % 2 ? prices[mid]! : prices[mid - 1]!.add(prices[mid]!).div(2)).toDecimalPlaces(6).toFixed(),
            customers: prices.length,
          }
        : null,
  };
}

/** What was paid is company knowledge; `quoteNumbers` is off for someone who may not open others' quotes. */
export async function priceMemory(tx: TenantTx, quotationId: string, opts: { quoteNumbers: boolean }) {
  const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
  if (!quote) return null;
  const version = await tx.quoteVersion.findFirst({
    where: { quotation_id: quotationId, version: quote.current_version },
    include: { lines: true },
  });
  const lines = (version?.lines ?? []).filter((l) => l.catalog_item_id && !l.is_freight && Number(l.qty) > 0);
  if (!lines.length) return { lines: [] };
  const itemIds = [...new Set(lines.map((l) => l.catalog_item_id!))];
  const past = await tx.$queryRaw<PastPrice[]>`
    SELECT l.catalog_item_id::text AS "catalogItemId", q.customer_id::text AS "customerId",
           round(l.extended_price / l.base_qty, 6)::text AS "perBase", v.sent_at AS "sentAt",
           q.quote_number AS "quoteNumber", q.outcome
    FROM public.quote_lines l
    JOIN public.quote_versions v ON v.tenant_id = l.tenant_id AND v.id = l.version_id
    JOIN public.quotations q ON q.tenant_id = v.tenant_id AND q.id = v.quotation_id
    WHERE l.catalog_item_id = ANY(${itemIds}::uuid[]) AND q.id <> ${quotationId}::uuid
      AND v.sent_at IS NOT NULL AND NOT l.is_freight AND l.base_qty > 0 AND l.extended_price > 0
    ORDER BY v.sent_at DESC
    LIMIT 4000
  `;

  return {
    lines: lines.map((l) => {
      const memory = remember(past, l.catalog_item_id!, quote.customer_id);
      // Said in the unit this line is priced in.
      const perUnit = (perBase: string) => dec(perBase).mul(l.base_qty.toString()).div(l.qty.toString()).toDecimalPlaces(4).toFixed();
      const current = dec(l.unit_price.toString());
      const going = memory.peers ? dec(perUnit(memory.peers.perBase)) : null;
      return {
        lineId: l.id,
        uom: l.uom,
        last: memory.last
          ? { unitPrice: perUnit(memory.last.perBase), sentAt: memory.last.sentAt, quoteNumber: opts.quoteNumbers ? memory.last.quoteNumber : null, won: memory.last.won }
          : null,
        peers: memory.peers ? { unitPrice: going!.toFixed(), customers: memory.peers.customers } : null,
        suggest: going && current.lt(going.mul(WORTH_SAYING)) ? going.toFixed() : null,
      };
    }),
  };
}

/** Keeps the customer's usual items up to date as quotes go out. Quantities and prices are per base unit. */
export async function rememberSentQuote(tx: TenantTx, tenantId: string, quotationId: string, version: number): Promise<void> {
  const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
  if (!quote?.customer_id) return;
  // A revision of a quote already counted replaces its figures without counting it again.
  const revised = (await tx.quoteVersion.count({ where: { quotation_id: quotationId, sent_at: { not: null }, version: { lt: version } } })) > 0;
  const sent = await tx.quoteVersion.findFirst({ where: { quotation_id: quotationId, version }, include: { lines: true } });
  const byItem = new Map<string, { qty: ReturnType<typeof dec>; amount: ReturnType<typeof dec> }>();
  for (const l of sent?.lines ?? []) {
    if (!l.catalog_item_id || l.is_freight || Number(l.base_qty) <= 0) continue;
    const at = byItem.get(l.catalog_item_id) ?? { qty: dec('0'), amount: dec('0') };
    byItem.set(l.catalog_item_id, { qty: at.qty.add(l.base_qty.toString()), amount: at.amount.add(l.extended_price.toString()) });
  }
  const today = new Date();
  for (const [itemId, { qty, amount }] of byItem) {
    const key = { tenant_id: tenantId, customer_id: quote.customer_id, catalog_item_id: itemId };
    const before = await tx.customerItemHistory.findUnique({ where: { tenant_id_customer_id_catalog_item_id: key } });
    const count = (before?.order_count ?? 0) + (revised && before ? 0 : 1);
    const average =
      before && !revised
        ? dec(before.avg_qty.toString()).mul(before.order_count).add(qty).div(count)
        : before
          ? dec(before.avg_qty.toString())
          : qty;
    const data = {
      avg_qty: average.toDecimalPlaces(4).toFixed(),
      last_qty: qty.toFixed(),
      last_price: amount.div(qty).toDecimalPlaces(6).toFixed(),
      last_date: today,
      order_count: count,
      updated_at: today,
    };
    await tx.customerItemHistory.upsert({
      where: { tenant_id_customer_id_catalog_item_id: key },
      create: { ...key, ...data },
      update: data,
    });
  }
}
