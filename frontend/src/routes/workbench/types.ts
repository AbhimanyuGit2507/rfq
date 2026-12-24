import type { Evidence, MatchDecision } from '@cd/contracts';
import type { LineState } from '../../components/HexMark';

export interface Suggestion {
  catalogItemId: string;
  sku?: string;
  name?: string;
  evidence?: Evidence[];
}

export interface QuoteLine {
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
  base_qty: string;
  unit_price: string;
  price_source: string;
  price_explanation: string | null;
  extended_price: string;
  margin: string | null;
  stock_available: string | null;
  match_decision: MatchDecision | null;
  match_reason: string | null;
  match_evidence: Evidence[] | null;
  source_via: string | null;
  alternatives: Suggestion[] | null;
  note: string | null;
}

export interface QuoteIssue {
  id: string;
  line_id: string | null;
  code: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
}

export interface QuoteVersion {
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
  lines: QuoteLine[];
  exceptions: QuoteIssue[];
}

export interface BuyerChange {
  action: 'quantity' | 'remove' | 'add';
  lineNo: number | null;
  item: string;
  from: string | null;
  qty: string | null;
  uom: string | null;
  text: string;
}

export interface RfqDetail {
  customerName: string | null;
  failureReason: string | null;
  /** The earlier quote this email answers. */
  about: { quotationId: string; quoteNumber: string; rfqId: string | null } | null;
  rfq: {
    id: string;
    status: string;
    failure_code: string | null;
    customer_id: string | null;
    header: {
      customerGuess?: { id: string; name: string; reason: string } | null;
      /** What the buyer wants changed on the quote they answered. */
      changes?: BuyerChange[];
      /** Parts of the answer a person has to read. */
      unclear?: string[];
    } | null;
    message: {
      subject: string | null;
      sender_address: string;
      sender_name: string | null;
      body_text: string;
      bodyHtml: string | null;
      attachments: Array<{ id: string; filename: string; mime_type: string; kind: string | null }>;
    };
  };
  quote: {
    quotation: { id: string; quote_number: string; status: string };
    version: QuoteVersion;
  } | null;
}

/** Issues that stop the quote. The server decides this again on submit; here it only orders the page. */
const BLOCKING = new Set([
  'CUSTOMER_UNKNOWN',
  'NO_PRICE',
  'UOM_UNKNOWN',
  'UOM_AMBIGUOUS',
  'ITEM_INACTIVE',
  'UNMATCHED_LINE',
  'MISSING_QTY',
]);

export const isBlocking = (i: QuoteIssue) => i.severity === 'critical' && BLOCKING.has(i.code);

export function lineState(issues: QuoteIssue[]): LineState {
  if (issues.some(isBlocking)) return 'open';
  if (issues.some((i) => i.severity === 'critical')) return 'manager';
  return 'settled';
}

const words = (v: string | null) => (v ?? '').replaceAll('_', ' ');

/** The one thing the rep has to settle, as a question when the suggestions differ in a single way. */
export function openQuestion(line: QuoteLine): { title: string; detail: string | null } {
  if (line.catalog_item_id) return { title: 'Something is missing on this line', detail: null };
  const alts = line.alternatives ?? [];
  if (line.match_decision === 'no_match' || alts.length === 0) {
    return { title: 'Not in the catalog', detail: line.match_reason };
  }
  if (alts.length > 1) {
    const keys = new Set(alts.flatMap((a) => (a.evidence ?? []).map((e) => e.attribute)));
    const differing = [...keys]
      .map((key) => ({
        key,
        values: [...new Set(alts.map((a) => words(a.evidence?.find((e) => e.attribute === key)?.item ?? null)))],
      }))
      .filter((d) => d.values.length > 1);
    const only = differing[0];
    if (differing.length === 1 && only && only.values.length <= 3 && only.values.every(Boolean)) {
      const [last, ...rest] = [...only.values].reverse();
      return { title: `Which ${words(only.key)}: ${rest.reverse().join(', ')} or ${last}?`, detail: null };
    }
    if (differing.length === 0) return { title: `${alts.length} items fit equally well`, detail: null };
  }
  return { title: 'Which item is this?', detail: line.match_reason };
}

/** What sets a suggestion apart from what the buyer wrote. */
export function differences(s: Suggestion): Array<{ text: string; conflict: boolean }> {
  return (s.evidence ?? [])
    .filter((e) => e.state !== 'match' && !(e.state === 'not_stated' && e.reliability === 'low'))
    .map((e) => {
      const name = words(e.attribute);
      switch (e.state) {
        case 'conflict':
          return { conflict: true, text: `${name} ${words(e.item)}, buyer asked for ${words(e.requested)}` };
        case 'missing_on_item':
          return { conflict: false, text: `catalog does not say the ${name}` };
        case 'item_less_specific':
          return { conflict: false, text: `catalog only says ${words(e.item)}` };
        case 'buyer_adds':
          return { conflict: true, text: `does not mention “${e.requested}”` };
        case 'item_adds':
          return { conflict: false, text: `also says “${e.item}”` };
        default:
          // "stainless 304" says what it is. "2" does not, so a size keeps its name.
          return { conflict: false, text: /^[\d.]/.test(e.item ?? '') ? `${name} ${e.item}` : words(e.item) };
      }
    });
}

const PRICE_SOURCE: Record<string, string> = {
  ERP_CONTRACT: 'contract price from the ERP',
  LOCAL_RULE: 'from a price rule',
  CATALOG_TIER: 'quantity break price',
  CATALOG_BASE: 'list price',
  VENDOR_QUOTE: 'from a supplier quote',
  MANUAL: 'typed in',
};
export const priceSource = (code: string) => PRICE_SOURCE[code] ?? code.toLowerCase().replaceAll('_', ' ');

export const EVIDENCE_WORD: Record<Evidence['state'], string> = {
  match: 'Agrees',
  conflict: 'Different',
  missing_on_item: 'Catalog does not say',
  item_less_specific: 'Catalog is less exact',
  buyer_less_specific: 'Buyer was less exact',
  buyer_ambiguous: 'Buyer gave two values',
  not_stated: 'Buyer did not say',
  buyer_adds: 'Not on the item',
  item_adds: 'Only on the item',
};
export { words };
