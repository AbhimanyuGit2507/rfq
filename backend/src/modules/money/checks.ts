import type { MoneyColumn, MoneyKind, MoneyLimits, MoneyProof } from '@cd/contracts';
import type { TenantTx } from '../tenancy/tenancy.service.js';

export interface Found {
  /** Names the thing itself, so that the same mistake is recognised next time. */
  fingerprint: string;
  amount: string;
  /** Day of the latest record it rests on. */
  happenedOn: string;
  proof: MoneyProof;
}

type Check = (tx: TenantTx, today: string, limits: MoneyLimits) => Promise<Found[]>;
interface Row {
  fingerprint: string;
  amount: string;
  happened_on: string;
  rows: MoneyProof['rows'];
}

const col = (name: string, as: MoneyColumn['as'] = 'text'): MoneyColumn => ({ name, as });
const nr = (number: string | null) => (number ? ` ${number}` : ' without a number');
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function found<R extends Row>(rows: R[], columns: MoneyColumn[], say: (r: R) => { title: string; detail: string }): Found[] {
  return rows.map((r) => ({ fingerprint: r.fingerprint, amount: r.amount, happenedOn: r.happened_on, proof: { ...say(r), columns, rows: r.rows } }));
}

/**
 * Each check is one question to the copy of the ERP's records. Quantities and prices are compared per base unit of the
 * item, so a box and its pieces are the same thing; a line whose unit is not known is left out, and so is everything in
 * another currency. Where a rule cannot tell a mistake from normal business, it stays quiet.
 */
export const CHECKS: Record<MoneyKind, Check> = {
  async BILL_OVER_PRICE(tx, _today, { amount }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; number: string | null; orders: string; credit: number | null }>>`
      WITH agreed AS (
        SELECT b.id AS bill_id, l.erp_item_id, max(l.unit_price / l.unit_size) AS price, min(p.number) AS order_number
        FROM public.erp_documents b
        CROSS JOIN LATERAL unnest(b.links) k
        JOIN public.erp_documents p ON p.kind = 'PURCHASE_ORDER' AND 'PURCHASE_ORDER:' || p.erp_document_id = k AND p.foreign_currency IS NULL
        JOIN public.erp_document_lines l ON l.document_id = p.id
        WHERE b.kind = 'BILL' AND b.foreign_currency IS NULL AND l.erp_item_id IS NOT NULL AND l.unit_price > 0
        GROUP BY 1, 2
        -- An order line in an unknown unit may be the one that was billed.
        HAVING bool_and(l.unit_size IS NOT NULL)
      ), over_price AS (
        SELECT b.*, l.line_no, coalesce(c.sku, l.description) AS item, a.order_number, l.qty * l.unit_size AS qty, a.price AS agreed, l.unit_price / l.unit_size AS billed,
               (l.unit_price / l.unit_size - a.price) * l.qty * l.unit_size AS over
        FROM agreed a
        JOIN public.erp_documents b ON b.id = a.bill_id
        JOIN public.erp_document_lines l ON l.document_id = b.id AND l.erp_item_id = a.erp_item_id
        LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
        WHERE l.unit_price > 0 AND l.qty > 0
      ), bills AS (
        SELECT erp_document_id, party_id, sum(over) AS over, max(doc_date) AS doc_date, max(party_name) AS party, max(number) AS number, string_agg(DISTINCT order_number, ', ') AS orders,
               jsonb_agg(jsonb_build_array(item, qty, agreed::numeric(18,4), billed::numeric(18,4), over::numeric(18,2)) ORDER BY over DESC) AS rows
        FROM over_price WHERE over >= 1 AND (billed >= agreed * 1.01 OR over >= 25)
        GROUP BY erp_document_id, party_id
      ), credited AS (
        -- What the supplier gave back: credits that name the bill, or one over just this amount that names none.
        SELECT b.erp_document_id, sum(c.total) AS credit
        FROM bills b JOIN public.erp_documents c ON c.kind = 'VENDOR_CREDIT' AND c.foreign_currency IS NULL
          AND ('BILL:' || b.erp_document_id = ANY(c.links) OR (c.links = '{}' AND c.party_id = b.party_id AND c.doc_date >= b.doc_date AND abs(c.total - b.over) <= 0.01))
        GROUP BY 1
      )
      SELECT b.erp_document_id AS fingerprint, (b.over - coalesce(c.credit, 0))::numeric(18,2)::text AS amount, b.doc_date::text AS happened_on, b.party, b.number, b.orders, b.rows,
             c.credit::float8 AS credit
      FROM bills b LEFT JOIN credited c USING (erp_document_id)
      WHERE b.over - coalesce(c.credit, 0) >= greatest(${amount}::numeric, 0.01)`;
    return found(rows, [col('Item'), col('Quantity', 'number'), col('PO price', 'price'), col('Billed price', 'price'), col('Difference', 'money')], (r) => ({
      title: `${r.party}, bill${nr(r.number)}`,
      detail: `${plural(r.rows.length, 'item')} billed above purchase order ${r.orders ?? 'without a number'}.${r.credit ? ` $${price(r.credit)} has been credited.` : ''}`,
    }));
  },

  async BILL_OVER_QTY(tx, today, { amount }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; number: string | null; not_here: boolean }>>`
      WITH bills AS (
        SELECT b.id, b.erp_document_id, b.doc_date, k AS order_key, count(*) OVER (PARTITION BY b.id) AS orders
        FROM public.erp_documents b CROSS JOIN LATERAL unnest(b.links) k
        WHERE b.kind = 'BILL' AND b.foreign_currency IS NULL AND k LIKE 'PURCHASE_ORDER:%'
      ), billed AS (
        SELECT x.order_key, l.erp_item_id, sum(l.qty * l.unit_size) AS qty, sum(l.amount) / nullif(sum(l.qty * l.unit_size), 0) AS price, max(x.doc_date) AS last_bill
        FROM bills x JOIN public.erp_document_lines l ON l.document_id = x.id
        WHERE l.erp_item_id IS NOT NULL
        GROUP BY 1, 2
        -- A bill for several orders does not say which line belongs to which.
        HAVING bool_and(l.unit_size IS NOT NULL AND x.orders = 1)
      ), credited AS (
        SELECT x.order_key, l.erp_item_id, sum(l.qty * l.unit_size) AS qty
        FROM public.erp_documents c CROSS JOIN LATERAL unnest(c.links) k
        JOIN bills x ON 'BILL:' || x.erp_document_id = k
        JOIN public.erp_document_lines l ON l.document_id = c.id
        WHERE c.kind = 'VENDOR_CREDIT' GROUP BY 1, 2
      ), ordered AS (
        SELECT p.erp_document_id, p.party_name, p.number, l.erp_item_id, max(coalesce(c.sku, l.description)) AS item, sum(l.qty * l.unit_size) AS qty,
               CASE WHEN bool_and(l.qty_received IS NOT NULL) THEN sum(l.qty_received * l.unit_size) END AS received
        FROM public.erp_documents p JOIN public.erp_document_lines l ON l.document_id = p.id LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
        WHERE p.kind = 'PURCHASE_ORDER' AND l.erp_item_id IS NOT NULL
        GROUP BY 1, 2, 3, 4 HAVING bool_and(l.unit_size IS NOT NULL)
      ), compared AS (
        SELECT o.*, b.last_bill, b.price, b.qty - coalesce(c.qty, 0) AS billed,
               -- A bill often comes before the goods, so what is missing counts only two weeks later. Goods that came beyond the order were wanted.
               CASE WHEN o.received IS NOT NULL AND b.last_bill < ${today}::date - 14 THEN o.received ELSE greatest(o.qty, coalesce(o.received, 0)) END AS due_for
        FROM ordered o
        JOIN billed b ON b.order_key = 'PURCHASE_ORDER:' || o.erp_document_id AND b.erp_item_id = o.erp_item_id
        LEFT JOIN credited c ON c.order_key = b.order_key AND c.erp_item_id = b.erp_item_id
      )
      SELECT erp_document_id AS fingerprint, sum((billed - due_for) * price)::numeric(18,2)::text AS amount, max(last_bill)::text AS happened_on, max(party_name) AS party, max(number) AS number,
             bool_or(billed <= qty) AS not_here,
             jsonb_agg(jsonb_build_array(item, qty, received, billed, ((billed - due_for) * price)::numeric(18,2)) ORDER BY (billed - due_for) * price DESC) AS rows
      FROM compared WHERE billed > due_for * 1.01 AND (billed - due_for) * price >= 1
      GROUP BY erp_document_id HAVING sum((billed - due_for) * price) >= ${amount}::numeric`;
    return found(rows, [col('Item'), col('Ordered', 'number'), col('Received', 'number'), col('Billed', 'number'), col('Difference', 'money')], (r) => ({
      title: `${r.party}, purchase order${nr(r.number)}`,
      detail: r.not_here ? 'Billed at least two weeks ago and not fully received.' : 'Billed quantity is above the ordered quantity.',
    }));
  },

  async BILL_TWICE(tx, _today, { amount }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; number: string | null; both_paid: boolean }>>`
      WITH bills AS (
        SELECT *, ltrim(regexp_replace(upper(their_number), '[^A-Z0-9]', '', 'g'), '0') AS plain, ltrim(regexp_replace(their_number, '[^0-9]', '', 'g'), '0') AS digits,
               regexp_replace(upper(their_number), '[^A-Z]', '', 'g') AS letters
        FROM public.erp_documents WHERE kind = 'BILL' AND total > 0 AND foreign_currency IS NULL AND party_id IS NOT NULL
      )
      SELECT DISTINCT ON (b.id) b.erp_document_id AS fingerprint, b.total::numeric(18,2)::text AS amount, b.doc_date::text AS happened_on, b.party_name AS party, b.their_number AS number,
             NOT a.is_open AND NOT b.is_open AS both_paid,
             jsonb_build_array(
               jsonb_build_array(a.their_number, a.doc_date, a.total, CASE WHEN a.is_open THEN 'Open' ELSE 'Paid' END),
               jsonb_build_array(b.their_number, b.doc_date, b.total, CASE WHEN b.is_open THEN 'Open' ELSE 'Paid' END)) AS rows
      FROM bills b
      JOIN bills a ON a.party_id = b.party_id AND a.total = b.total AND (a.doc_date, a.id) < (b.doc_date, b.id) AND b.doc_date - a.doc_date <= 365
        -- "Jan 2026" and "Feb 2026" are two bills, "RENT" is one every month, and some print the account number on all of them.
        AND ((a.digits <> '' AND a.plain = b.plain AND NOT EXISTS (
            SELECT 1 FROM bills c WHERE c.party_id = b.party_id AND c.plain = b.plain HAVING count(DISTINCT c.doc_date) >= 3 AND max(c.doc_date) - min(c.doc_date) > 45))
          OR (length(a.digits) >= 3 AND a.digits = b.digits AND a.letters <> b.letters AND '' IN (a.letters, b.letters))
          OR (a.doc_date = b.doc_date AND a.plain = b.plain)
          OR (a.doc_date = b.doc_date AND (coalesce(a.plain, '') = '' OR coalesce(b.plain, '') = '')))
      WHERE b.total >= ${amount}::numeric AND NOT EXISTS (
        SELECT 1 FROM public.erp_documents c WHERE c.kind = 'VENDOR_CREDIT' AND c.party_id = b.party_id AND c.total = b.total AND c.doc_date >= b.doc_date)
      ORDER BY b.id, a.doc_date`;
    return found(rows, [col('Number'), col('Date', 'day'), col('Amount', 'money'), col('Status')], (r) => ({
      title: `${r.party}, bill${nr(r.number)}`,
      detail: r.both_paid ? 'Both are paid.' : 'At least one is still unpaid.',
    }));
  },

  async DELIVERED_NOT_BILLED(tx, today, { amount, value: days }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; number: string | null }>>`
      SELECT d.erp_document_id AS fingerprint, sum((l.qty_delivered - l.qty_billed) * l.unit_price)::numeric(18,2)::text AS amount, d.doc_date::text AS happened_on,
             d.party_name AS party, d.number,
             jsonb_agg(jsonb_build_array(coalesce(c.sku, l.description), l.qty_delivered, l.qty_billed, l.unit_price, ((l.qty_delivered - l.qty_billed) * l.unit_price)::numeric(18,2)) ORDER BY l.line_no) AS rows
      FROM public.erp_documents d
      JOIN public.erp_document_lines l ON l.document_id = d.id
      LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
      WHERE d.kind = 'SALES_ORDER' AND d.foreign_currency IS NULL AND d.doc_date < ${today}::date - ${days}::int AND l.qty_delivered > l.qty_billed AND l.unit_price > 0
      GROUP BY d.id HAVING sum((l.qty_delivered - l.qty_billed) * l.unit_price) >= greatest(${amount}::numeric, 0.01)`;
    return found(rows, [col('Item'), col('Shipped', 'number'), col('Invoiced', 'number'), col('Price', 'price'), col('Not invoiced', 'money')], (r) => ({
      title: `${r.party}, sales order${nr(r.number)}`,
      detail: `Ordered on ${day(r.happened_on)}.`,
    }));
  },

  async SOLD_BELOW_COST(tx, today, { amount, value: days }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; item: string }>>`
      WITH sold AS (
        SELECT d.party_id, d.party_name, d.number, d.doc_date, l.erp_item_id, coalesce(c.sku, l.description) AS item, l.qty * l.unit_size AS qty, l.unit_price / l.unit_size AS price,
               coalesce(paid.price, c.standard_cost) AS cost
        FROM public.erp_documents d
        JOIN public.erp_document_lines l ON l.document_id = d.id
        JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
        LEFT JOIN LATERAL (
          SELECT bl.unit_price / bl.unit_size AS price
          FROM public.erp_document_lines bl JOIN public.erp_documents b ON b.id = bl.document_id
          WHERE bl.erp_item_id = l.erp_item_id AND b.kind = 'BILL' AND b.foreign_currency IS NULL AND b.doc_date <= d.doc_date AND bl.unit_price > 0 AND bl.unit_size IS NOT NULL
          ORDER BY b.doc_date DESC, b.id LIMIT 1
        ) paid ON true
        WHERE d.kind = 'INVOICE' AND d.foreign_currency IS NULL AND d.doc_date >= ${today}::date - ${days}::int
          -- Something given away on purpose has no price at all.
          AND l.unit_price > 0 AND l.qty > 0 AND l.unit_size IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.erp_documents m JOIN public.erp_document_lines ml ON ml.document_id = m.id
            WHERE m.kind = 'CREDIT_MEMO' AND m.party_id = d.party_id AND ml.erp_item_id = l.erp_item_id AND m.doc_date >= d.doc_date
              AND (ml.unit_size IS NULL OR ml.qty * ml.unit_size >= l.qty * l.unit_size))
      )
      SELECT party_id || '/' || erp_item_id AS fingerprint, sum((cost - price) * qty)::numeric(18,2)::text AS amount, max(doc_date)::text AS happened_on,
             max(party_name) AS party, max(item) AS item,
             jsonb_agg(jsonb_build_array(number, doc_date, qty, price::numeric(18,4), cost::numeric(18,4), ((cost - price) * qty)::numeric(18,2)) ORDER BY doc_date DESC) AS rows
      FROM sold WHERE price < cost * 0.995 AND party_id IS NOT NULL
      GROUP BY party_id, erp_item_id HAVING sum((cost - price) * qty) >= greatest(${amount}::numeric, 0.01)`;
    return found(rows, [col('Invoice'), col('Date', 'day'), col('Quantity', 'number'), col('Unit price', 'price'), col('Unit cost', 'price'), col('Below cost', 'money')], (r) => ({
      title: `${r.item} to ${r.party}`,
      detail: `${plural(r.rows.length, 'invoice')} below the last purchase cost.`,
    }));
  },

  async COST_UP(tx, today, { amount, value: percent }) {
    const times = 1 + percent! / 100;
    const rows = await tx.$queryRaw<Array<Row & { item: string; old_cost: number; new_cost: number }>>`
      WITH bought AS (
        SELECT l.erp_item_id, b.doc_date, max(l.unit_price / l.unit_size) AS price
        FROM public.erp_documents b JOIN public.erp_document_lines l ON l.document_id = b.id
        WHERE b.kind = 'BILL' AND b.foreign_currency IS NULL AND l.erp_item_id IS NOT NULL AND l.unit_price > 0 AND l.qty > 0 AND l.unit_size IS NOT NULL
        GROUP BY 1, 2
      ), steps AS (
        -- Against the highest price of the year before, so that two suppliers taking turns are not an increase.
        SELECT *, max(price) OVER (PARTITION BY erp_item_id ORDER BY doc_date RANGE BETWEEN interval '365 days' PRECEDING AND interval '1 day' PRECEDING) AS before,
               first_value(price) OVER (PARTITION BY erp_item_id ORDER BY doc_date DESC) AS now,
               lead(doc_date) OVER (PARTITION BY erp_item_id ORDER BY doc_date) AS until
        FROM bought
      ), rises AS (
        SELECT DISTINCT ON (erp_item_id) erp_item_id, doc_date AS since, before, now
        FROM steps WHERE price >= before * ${times}::numeric AND now >= before * ${times}::numeric AND doc_date >= ${today}::date - 180
        ORDER BY erp_item_id, doc_date
      ), sales AS (
        SELECT r.erp_item_id, d.party_id, d.party_name, d.doc_date, d.doc_date >= r.since AS is_after, l.qty * l.unit_size AS qty, l.unit_price / l.unit_size AS price,
               -- Against what the item cost on the day of the sale.
               greatest(s.price - r.before, 0) * l.qty * l.unit_size AS less,
               row_number() OVER (PARTITION BY r.erp_item_id, d.party_id, d.doc_date >= r.since ORDER BY d.doc_date DESC, d.id) AS n
        FROM rises r
        JOIN public.erp_document_lines l ON l.erp_item_id = r.erp_item_id
        JOIN public.erp_documents d ON d.id = l.document_id AND d.kind = 'INVOICE' AND d.foreign_currency IS NULL AND d.doc_date >= r.since - 365
        LEFT JOIN steps s ON s.erp_item_id = r.erp_item_id AND d.doc_date >= s.doc_date AND (s.until IS NULL OR d.doc_date < s.until)
        WHERE l.unit_price > 0 AND l.qty > 0 AND l.unit_size IS NOT NULL AND d.party_id IS NOT NULL
      ), customers AS (
        SELECT erp_item_id, party_id, max(party_name) AS party, max(price) FILTER (WHERE NOT is_after AND n = 1) AS was, max(price) FILTER (WHERE is_after AND n = 1) AS is_now,
               sum(qty) FILTER (WHERE is_after) AS qty, sum(less) FILTER (WHERE is_after) AS less, max(doc_date) AS last_sale
        FROM sales GROUP BY 1, 2
      )
      SELECT r.erp_item_id || '/' || r.since AS fingerprint, sum(c.less)::numeric(18,2)::text AS amount, max(c.last_sale)::text AS happened_on,
             max(i.sku) AS item, r.before::float8 AS old_cost, r.now::float8 AS new_cost,
             jsonb_agg(jsonb_build_array(c.party, c.is_now::numeric(18,4), c.qty, c.less::numeric(18,2)) ORDER BY c.less DESC) AS rows
      FROM rises r JOIN customers c USING (erp_item_id) JOIN public.catalog_items i USING (erp_item_id)
      WHERE c.is_now <= c.was * 1.005
      GROUP BY r.erp_item_id, r.since, r.before, r.now HAVING sum(c.less) >= greatest(${amount}::numeric, 0.01)`;
    return found(rows, [col('Customer'), col('Current price', 'price'), col('Quantity since', 'number'), col('Lower margin', 'money')], (r) => ({
      title: r.item,
      detail: `Unit cost rose from $${price(r.old_cost)} to $${price(r.new_cost)}, up ${((r.new_cost / r.old_cost - 1) * 100).toFixed(1)}%.`,
    }));
  },

  async OVERDUE(tx, today, { amount, value: days }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; n: number; oldest: string; credit: string | null }>>`
      SELECT d.party_id || '/' || (array_agg(d.erp_document_id ORDER BY d.due_date, d.id))[1] AS fingerprint, sum(d.open_amount)::numeric(18,2)::text AS amount, max(d.due_date)::text AS happened_on,
             max(d.party_name) AS party, count(*)::int AS n, min(d.due_date)::text AS oldest,
             (SELECT sum(c.open_amount)::numeric(18,2)::text FROM public.erp_documents c WHERE c.kind = 'CREDIT_MEMO' AND c.party_id = d.party_id AND c.is_open) AS credit,
             jsonb_agg(jsonb_build_array(d.number, d.doc_date, d.due_date, ${today}::date - d.due_date, d.open_amount) ORDER BY d.due_date) AS rows
      FROM public.erp_documents d
      WHERE d.kind = 'INVOICE' AND d.is_open AND d.open_amount > 0 AND d.due_date < ${today}::date - ${days}::int AND d.foreign_currency IS NULL AND d.party_id IS NOT NULL
      GROUP BY d.party_id HAVING sum(d.open_amount) >= ${amount}::numeric`;
    return found(rows, [col('Invoice'), col('Date', 'day'), col('Due', 'day'), col('Days past due', 'number'), col('Open balance', 'money')], (r) => ({
      title: r.party,
      detail: `${plural(r.n, 'invoice')}, the oldest due on ${day(r.oldest)}.${Number(r.credit ?? 0) > 0 ? ` Unapplied credits: $${Number(r.credit).toFixed(2)}.` : ''}`,
    }));
  },

  async CUSTOMER_QUIET(tx, today, { amount, value: days }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; usual: number; away: number }>>`
      WITH days AS (
        SELECT party_id, max(party_name) AS party_name, doc_date, sum(total) AS total, doc_date - lag(doc_date) OVER (PARTITION BY party_id ORDER BY doc_date) AS gap
        FROM public.erp_documents WHERE kind = 'INVOICE' AND total > 0 AND foreign_currency IS NULL AND party_id IS NOT NULL GROUP BY party_id, doc_date
      ), habits AS (
        SELECT party_id, max(party_name) AS party, count(*) AS n, max(doc_date) AS last_day, max(gap) AS longest, percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS usual
        FROM days GROUP BY party_id
      )
      SELECT h.party_id || '/' || h.last_day AS fingerprint, h.last_day::text AS happened_on, h.party, h.usual::float8 AS usual, ${today}::date - h.last_day AS away,
             (SELECT sum(total) FROM days d WHERE d.party_id = h.party_id AND d.doc_date > h.last_day - 365)::numeric(18,2)::text AS amount,
             (SELECT jsonb_agg(jsonb_build_array(x.doc_date, x.total) ORDER BY x.doc_date DESC) FROM (SELECT * FROM days d WHERE d.party_id = h.party_id ORDER BY d.doc_date DESC LIMIT 6) x) AS rows
      FROM habits h
      -- Someone away for more than a year is not news.
      WHERE h.n >= 5 AND h.last_day >= ${today}::date - 365 AND ${today}::date - h.last_day > greatest(h.usual * 2.5, ${days}::int, h.longest)
        AND (SELECT sum(total) FROM days d WHERE d.party_id = h.party_id AND d.doc_date > h.last_day - 365) >= ${amount}::numeric
        AND NOT EXISTS (SELECT 1 FROM public.customers c WHERE c.erp_customer_id = h.party_id AND NOT c.is_active)`;
    return found(rows, [col('Order date', 'day'), col('Amount', 'money')], (r) => ({
      title: r.party,
      detail: `Usually ordered every ${plural(Math.round(r.usual), 'day')}. Last order ${r.away} days ago.`,
    }));
  },

  async LATE_ORDER(tx, today, { amount, value: days }) {
    const rows = await tx.$queryRaw<Array<Row & { party: string; number: string | null; late: number }>>`
      SELECT d.erp_document_id AS fingerprint, sum((l.qty - l.qty_received) * l.unit_price)::numeric(18,2)::text AS amount, d.expected_date::text AS happened_on,
             d.party_name AS party, d.number, ${today}::date - d.expected_date AS late,
             jsonb_agg(jsonb_build_array(coalesce(c.sku, l.description), l.qty, l.qty_received, ((l.qty - l.qty_received) * l.unit_price)::numeric(18,2)) ORDER BY l.line_no) AS rows
      FROM public.erp_documents d
      JOIN public.erp_document_lines l ON l.document_id = d.id
      LEFT JOIN public.catalog_items c ON c.erp_item_id = l.erp_item_id
      WHERE d.kind = 'PURCHASE_ORDER' AND d.is_open AND d.foreign_currency IS NULL AND d.expected_date < ${today}::date - ${days}::int AND l.qty > l.qty_received AND l.unit_price > 0
      GROUP BY d.id HAVING sum((l.qty - l.qty_received) * l.unit_price) >= greatest(${amount}::numeric, 0.01)`;
    return found(rows, [col('Item'), col('Ordered', 'number'), col('Received', 'number'), col('Open amount', 'money')], (r) => ({
      title: `${r.party}, purchase order${nr(r.number)}`,
      detail: `Expected on ${day(r.happened_on)}, ${plural(r.late, 'day')} ago.`,
    }));
  },

  async DEAD_STOCK(tx, today, { amount, value: months }) {
    const days = Math.round((months! * 365) / 12);
    const rows = await tx.$queryRaw<Array<Row & { item: string; name: string; qty: number; cost: number; last_sale: string | null; knew: boolean | null }>>`
      WITH traded AS (
        SELECT l.erp_item_id, max(d.doc_date) FILTER (WHERE d.kind = 'INVOICE') AS sold, max(d.doc_date) FILTER (WHERE d.kind = 'BILL') AS bought
        FROM public.erp_document_lines l JOIN public.erp_documents d ON d.id = l.document_id
        WHERE l.erp_item_id IS NOT NULL AND d.kind IN ('INVOICE', 'BILL') GROUP BY 1
      ), dead AS (
        -- What is promised to an order is not lying around.
        SELECT i.erp_item_id, i.sku, i.name, i.category_code, i.qty_available_cache AS qty, i.standard_cost AS cost, t.sold, t.bought
        FROM public.catalog_items i LEFT JOIN traded t USING (erp_item_id)
        WHERE i.is_active AND i.item_type IN ('inventory', 'assembly') AND i.qty_available_cache > 0
          AND i.qty_available_cache * i.standard_cost >= greatest(${amount}::numeric, 0.01)
          AND (t.sold IS NULL OR t.sold < ${today}::date - ${days}::int) AND (t.bought IS NULL OR t.bought < ${today}::date - 90)
      ), earlier AS (
        SELECT l.erp_item_id, d.party_id, max(d.party_name) AS party, sum(l.amount) AS bought, max(d.doc_date) AS last_day
        FROM dead x JOIN public.erp_document_lines l USING (erp_item_id) JOIN public.erp_documents d ON d.id = l.document_id AND d.kind = 'INVOICE' GROUP BY 1, 2
      ), kindred AS (
        SELECT i.category_code, d.party_id, max(d.party_name) AS party, sum(l.amount) AS bought, max(d.doc_date) AS last_day,
               row_number() OVER (PARTITION BY i.category_code ORDER BY sum(l.amount) DESC) AS n
        FROM public.erp_document_lines l JOIN public.erp_documents d ON d.id = l.document_id AND d.kind = 'INVOICE' AND d.doc_date >= ${today}::date - 365
        JOIN public.catalog_items i USING (erp_item_id) WHERE i.category_code IS NOT NULL GROUP BY 1, 2
      )
      SELECT x.erp_item_id || '/' || coalesce(x.sold::text, 'never') AS fingerprint, (x.qty * x.cost)::numeric(18,2)::text AS amount, coalesce(x.sold, x.bought, ${today}::date - 365)::text AS happened_on,
             x.sku AS item, x.name, x.qty::float8 AS qty, x.cost::float8 AS cost, x.sold::text AS last_sale, e.rows IS NOT NULL AS knew,
             coalesce(e.rows, k.rows, '[]'::jsonb) AS rows
      FROM dead x
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_array(y.party, y.last_day, y.bought::numeric(18,2)) ORDER BY y.bought DESC) AS rows
                         FROM (SELECT * FROM earlier e WHERE e.erp_item_id = x.erp_item_id ORDER BY bought DESC LIMIT 3) y) e ON true
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_array(y.party, y.last_day, y.bought::numeric(18,2)) ORDER BY y.bought DESC) AS rows
                         FROM kindred y WHERE y.category_code = x.category_code AND y.n <= 3) k ON true`;
    return found(rows, [col('Potential buyer'), col('Last order', 'day'), col('Amount', 'money')], (r) => ({
      title: `${r.item}, ${r.name}`,
      detail: `${r.qty.toLocaleString('en-US')} on hand at $${price(r.cost)}. ${r.last_sale ? `Last sold on ${day(r.last_sale)}.` : 'No sales in the two years on record.'} ${
        r.rows.length === 0 ? '' : r.knew ? 'Previous buyers are listed.' : 'Top buyers of similar items are listed.'}`.trim(),
    }));
  },
};

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const price = (n: number) => (Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? n.toFixed(2) : n.toFixed(4));
