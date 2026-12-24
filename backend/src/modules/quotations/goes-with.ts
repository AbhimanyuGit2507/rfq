import type { TenantTx } from '../tenancy/tenancy.service.js';

const LOOK_BACK_DAYS = 365;
/** Together less often than this is chance. */
const MIN_TIMES = 3;
const MIN_SHARE = 0.4;
const MOST_SHOWN = 3;

export interface GoesWith {
  id: string;
  sku: string;
  name: string;
  baseUom: string;
  /** The item on this quote it usually goes with, and on how many of that item's quotes. */
  withSku: string;
  times: number;
  of: number;
}

/** Items missing from this quote that were on most earlier quotes with one of its items. */
export async function goesWith(tx: TenantTx, quotationId: string): Promise<GoesWith[]> {
  return tx.$queryRaw<GoesWith[]>`
    WITH here AS (
      SELECT DISTINCT l.catalog_item_id AS item
      FROM public.quotations q
      JOIN public.quote_versions v ON v.tenant_id = q.tenant_id AND v.quotation_id = q.id AND v.version = q.current_version
      JOIN public.quote_lines l ON l.tenant_id = v.tenant_id AND l.version_id = v.id
      WHERE q.id = ${quotationId}::uuid AND l.catalog_item_id IS NOT NULL AND NOT l.is_freight
    ), past AS (
      SELECT DISTINCT q.id AS quote, l.catalog_item_id AS item
      FROM public.quotations q
      JOIN public.quote_versions v ON v.tenant_id = q.tenant_id AND v.quotation_id = q.id AND v.version = q.current_version
      JOIN public.quote_lines l ON l.tenant_id = v.tenant_id AND l.version_id = v.id
      WHERE v.sent_at > now() - make_interval(days => ${LOOK_BACK_DAYS}::int) AND q.id <> ${quotationId}::uuid
        AND l.catalog_item_id IS NOT NULL AND NOT l.is_freight
    ), sold AS (
      SELECT p.item, count(*) AS quotes FROM past p JOIN here USING (item) GROUP BY p.item
    ), pairs AS (
      SELECT a.item AS on_quote, b.item AS other, count(*) AS times
      FROM past a JOIN here h ON h.item = a.item JOIN past b ON b.quote = a.quote
      WHERE b.item NOT IN (SELECT item FROM here)
      GROUP BY a.item, b.item
    ), best AS (
      SELECT DISTINCT ON (p.other) p.other, p.on_quote, p.times, s.quotes
      FROM pairs p JOIN sold s ON s.item = p.on_quote
      WHERE p.times >= ${MIN_TIMES}::int AND p.times >= s.quotes * ${MIN_SHARE}::float8
      ORDER BY p.other, p.times::float8 / s.quotes DESC, p.times DESC
    )
    SELECT o.id::text AS id, o.sku, o.name, o.base_uom AS "baseUom", w.sku AS "withSku", b.times::int AS times, b.quotes::int AS "of"
    FROM best b
    JOIN public.catalog_items o ON o.id = b.other AND o.is_active
    JOIN public.catalog_items w ON w.id = b.on_quote
    ORDER BY b.times::float8 / b.quotes DESC, b.times DESC, o.sku
    LIMIT ${MOST_SHOWN}::int
  `;
}
