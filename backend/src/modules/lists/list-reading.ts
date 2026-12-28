import { FREE_MAIL_DOMAINS } from '../customers/free-mail.js';

export const LIST_KINDS = ['customers', 'prices', 'part_numbers', 'past_quotes'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

interface Field {
  key: string;
  label: string;
  /** Names a column can have, most telling first. */
  names: RegExp[];
  needed?: true;
}

const CUSTOMER = [/^cust(omer)?\.? ?(#|no\.?|num(ber)?|id|code|acc(oun)?t.*)$/, /^(account|acct)\.? ?(#|no\.?|num(ber)?|id|code)?$/, /^cust(omer)?$/, /^(erp|bill.?to) ?(id|#|no|number)$/, /^((cust(omer)?|account|acct|company|buyer|(sold|bill|ship).?to)\.?)( ?(customer|account|company))?( ?name)?$/];
const ITEM = [/^(our|erp|internal) ?(item|part|sku|product).*$/, /^(item|sku|product|part|material)( ?(quoted|sent))?\.? ?(#|no\.?|num(ber)?|id|code)?( quoted| sent)?$/, /\bsku\b/];
const THEIRS = [/^(cust(omer)?('?s)?|buyer('?s)?|their) ?(item|part|sku|product|material).*$/, /^(xref|cross ?ref(erence)?|alias).*$/];
const QTY = [/^(qty|quantity)( (ordered|quoted|requested))?$/, /\b(qty|quantity)\b/];
const UNIT = [/^(uom|unit|units|um|u\/m|unit of measure|price (uom|unit)|sell(ing)? (uom|unit))$/, /\buom\b/];
const PRICE = [/^((net|unit|contract|sell(ing)?|special|quoted|sales?|customer|your|our) ?)*price( each)?$/, /^(unit )?(net|rate)$/, /\bprice\b(?! ?(level|list|code|group|class|uom|unit))/];

export const LIST_FIELDS: Record<ListKind, Field[]> = {
  customers: [
    { key: 'number', label: 'Customer number', names: [...CUSTOMER.slice(0, 2), CUSTOMER[3]!, /^(id|number|code)$/], needed: true },
    { key: 'name', label: 'Name', names: [/^(customer|company|account|business|bill.?to) ?name$/, /^(name|company|customer)$/], needed: true },
    { key: 'email', label: 'Email addresses or domains', names: [/e-?mail/, /domain|website/] },
    { key: 'priceLevel', label: 'Price level', names: [/price ?(level|list|code|group|class|tier)/] },
    { key: 'terms', label: 'Terms', names: [/terms/] },
    { key: 'creditLimit', label: 'Credit limit', names: [/credit ?limit/] },
    { key: 'rep', label: 'Sales rep, by name or email', names: [/^((inside |outside )?sales ?(rep(resentative)?|person)|account ?(rep|manager|owner)|rep)( ?(name|email))?$/] },
  ],
  prices: [
    { key: 'customer', label: 'Customer number', names: CUSTOMER },
    { key: 'item', label: 'Item number', names: ITEM, needed: true },
    { key: 'price', label: 'Price', names: PRICE, needed: true },
    { key: 'uom', label: 'Unit', names: UNIT },
    { key: 'min', label: 'From quantity', names: [/^(min|from|break|start)[a-z]* ?(qty|quantity)$/, /^(qty|quantity) ?(break|from|min).*$/, ...QTY] },
    { key: 'from', label: 'First day', names: [/^(start|effective|from|valid from|begin).*(date)?$/] },
    { key: 'to', label: 'Last day', names: [/^(end|expir|through|to|valid (to|until|through)).*$/] },
  ],
  part_numbers: [
    { key: 'customer', label: 'Customer number', names: CUSTOMER, needed: true },
    { key: 'theirs', label: 'The customer’s part number', names: THEIRS, needed: true },
    { key: 'item', label: 'Your item number', names: ITEM, needed: true },
  ],
  past_quotes: [
    { key: 'asked', label: 'What the buyer wrote', names: [/^(buyer|customer|requested|rfq|asked|original).*(desc|text|wording|request|item)/, /^(request|requested|asked|wording|rfq line|buyer wrote)$/, /desc/], needed: true },
    { key: 'item', label: 'Item you quoted', names: ITEM, needed: true },
    { key: 'partNumber', label: 'Part number the buyer gave', names: [...THEIRS, /^(requested|rfq|mfr|mfg|manufacturer).*(part|#|number)/] },
    { key: 'qty', label: 'Quantity', names: QTY },
    { key: 'uom', label: 'Unit', names: UNIT },
    { key: 'price', label: 'Price you quoted', names: PRICE },
    { key: 'customer', label: 'Customer number', names: CUSTOMER },
    { key: 'quote', label: 'Quote number', names: [/^(quote|quotation|order|rfq|estimate)\.? ?(#|no\.?|num(ber)?|id)?$/] },
    { key: 'date', label: 'Date of the quote', names: [/^(quote|quotation|quoted|order|rfq|estimate|sent) ?(date|on)$/, /^date( ?(quoted|sent))?$/, /\bdate\b/] },
  ],
};

/** Which column holds each field, by the names in the first row. A column is used once. */
export function guessColumns(kind: ListKind, headers: readonly string[]): Record<string, number | null> {
  const names = headers.map((h) => h.toLowerCase().replace(/[_\s]+/g, ' ').trim());
  const fields = LIST_FIELDS[kind];
  const found: Record<string, number | null> = Object.fromEntries(fields.map((f) => [f.key, null]));
  const used = new Set<number>();
  // The most telling name of every field first, so that "Customer part number" is not taken for "Customer".
  for (let level = 0; level < Math.max(...fields.map((f) => f.names.length)); level++) {
    for (const f of fields) {
      if (found[f.key] !== null || !f.names[level]) continue;
      const at = names.findIndex((n, i) => !used.has(i) && f.names[level]!.test(n));
      if (at < 0) continue;
      found[f.key] = at;
      used.add(at);
    }
  }
  return found;
}

/** A report often starts with its title and date. The list starts at the row that names the most columns. */
export function fromHeader(kind: ListKind, rows: string[][]): string[][] {
  const named = rows.slice(0, 10).map((r) => Object.values(guessColumns(kind, r)).filter((c) => c !== null).length);
  return rows.slice(Math.max(0, named.indexOf(Math.max(...named))));
}

export interface CustomerRecord { row: number; number: string; name: string; emails: string[]; domains: string[]; priceLevel: string | null; terms: string | null; creditLimit: string | null; rep: string | null }
export interface PriceRecord { row: number; customer: string | null; item: string; uom: string | null; breaks: Array<{ min: string; price: string }>; from: string | null; to: string | null }
export interface PartNumberRecord { row: number; customer: string; theirs: string; item: string }
export interface PastQuoteRecord { row: number; quote: string | null; customer: string | null; asked: string; partNumber: string | null; qty: string | null; uom: string | null; item: string; price: string | null; date: string | null }
interface RecordOf { customers: CustomerRecord; prices: PriceRecord; part_numbers: PartNumberRecord; past_quotes: PastQuoteRecord }

export interface Problem { row: number; message: string }

/** "$1,250.50" is 1250.50. Anything that is not plainly a number is refused, never guessed at. */
export function plainNumber(text: string): string | null {
  const plain = text.replace(/^\$\s*|\s*(usd)?$/gi, '');
  if (!/^(\d+|\d{1,3}(,\d{3})+)?(\.\d+)?$/.test(plain) || !/\d/.test(plain)) return null;
  const digits = plain.replace(/,/g, '').replace(/^\./, '0.');
  return Number(digits) < 1e12 ? digits : null;
}

function day(text: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(text);
  const [y, m, d] = iso ? iso.slice(1) : us ? [us[3]!.length === 2 ? `20${us[3]}` : us[3], us[1], us[2]] : [];
  if (!y) return null;
  const date = `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`;
  const real = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(real.getTime()) && real.toISOString().startsWith(date) ? date : null;
}

class RowError extends Error {}
const refuse = (message: string): never => {
  throw new RowError(message);
};

/** Turns the rows under the first into records, and says for each row left out why. */
export function readList<K extends ListKind>(
  kind: K,
  rows: readonly string[][],
  columns: Record<string, number | null>,
): { records: Array<RecordOf[K]>; problems: Problem[]; missing: string[] } {
  const missing = LIST_FIELDS[kind].filter((f) => f.needed && (columns[f.key] ?? null) === null).map((f) => f.label);
  if (missing.length > 0) return { records: [], problems: [], missing };

  const records: Array<CustomerRecord | PriceRecord | PartNumberRecord | PastQuoteRecord> = [];
  const problems: Problem[] = [];
  const seen = new Map<string, PriceRecord | null>();

  rows.slice(1).forEach((cells, i) => {
    const row = i + 2;
    const get = (key: string): string => {
      const at = columns[key];
      return at === null || at === undefined ? '' : (cells[at] ?? '').replace(/\s+/g, ' ').trim();
    };
    const need = (key: string): string => get(key) || refuse(`${LIST_FIELDS[kind].find((f) => f.key === key)!.label} is empty`);
    const amount = (key: string): string | null => {
      const text = get(key);
      return text === '' ? null : (plainNumber(text) ?? refuse(`“${text}” is not a number`));
    };
    const date = (key: string): string | null => {
      const text = get(key);
      return text === '' ? null : (day(text) ?? refuse(`“${text}” is not a date. Write it as 2026-12-31 or 12/31/2026`));
    };
    const once = (key: string, message: string) => {
      if (seen.has(key)) refuse(message);
      seen.set(key, null);
    };
    if (cells.every((c) => c.trim() === '')) return;

    try {
      if (kind === 'customers') {
        const [customer, name] = [need('number'), need('name')];
        const creditLimit = amount('creditLimit');
        once(customer, `Customer number ${customer} is in the list twice`);
        const mail = get('email').toLowerCase().split(/[\s;,]+/).filter(Boolean);
        const emails = mail.filter((m) => /^[^@]+@[^@]+\.[^@]+$/.test(m));
        const sites = mail.filter((m) => !m.includes('@')).map((m) => m.replace(/^(https?:\/\/)?(www\.)?/, '').replace(/\/.*$/, ''));
        const domains = [...new Set([...emails.map((e) => e.split('@')[1]!), ...sites])].filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) && !FREE_MAIL_DOMAINS.has(d));
        records.push({ row, number: customer, name, emails, domains, priceLevel: get('priceLevel') || null, terms: get('terms') || null, creditLimit, rep: get('rep') || null });
      } else if (kind === 'prices') {
        const item = need('item');
        need('price');
        const price = amount('price')!;
        if (Number(price) <= 0) refuse('The price is zero');
        const min = amount('min') ?? '0';
        const record: PriceRecord = { row, customer: get('customer') || null, item, uom: get('uom').toUpperCase() || null, breaks: [{ min, price }], from: date('from'), to: date('to') };
        const key = JSON.stringify([record.customer, item, record.uom, record.from, record.to]);
        const same = seen.get(key);
        if (!same) {
          seen.set(key, record);
          records.push(record);
        } else if (same.breaks.some((b) => Number(b.min) === Number(min))) {
          refuse(`${item} already has a price from this quantity, on row ${same.row}`);
        } else {
          same.breaks.push({ min, price });
          same.breaks.sort((a, b) => Number(a.min) - Number(b.min));
        }
      } else if (kind === 'part_numbers') {
        const record = { row, customer: need('customer'), theirs: need('theirs'), item: need('item') };
        once(JSON.stringify([record.customer, record.theirs.toUpperCase()]), `${record.theirs} is in the list twice for this customer`);
        records.push(record);
      } else {
        records.push({
          row,
          quote: get('quote') || null,
          customer: get('customer') || null,
          asked: need('asked'),
          partNumber: get('partNumber') || null,
          qty: plainNumber(get('qty')),
          uom: get('uom') || null,
          item: need('item'),
          price: plainNumber(get('price')),
          // Only used to put the lines in order, so one that cannot be read does not cost the line.
          date: day(get('date')),
        });
      }
    } catch (err) {
      if (!(err instanceof RowError)) throw err;
      problems.push({ row, message: err.message });
    }
  });
  return { records: records as Array<RecordOf[K]>, problems, missing };
}
