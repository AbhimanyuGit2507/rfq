import type { TaskName } from './llm.types.js';

/**
 * Strict JSON Schemas sent to the provider. They stay inside the subset every provider accepts:
 * closed objects, every key required, null for "not stated", no numeric or length limits, and
 * key/value lists instead of open maps. Limits and formats are enforced afterwards by TASK_SCHEMAS.
 */
type Schema = Record<string, unknown>;

const str: Schema = { type: 'string' };
const nstr: Schema = { type: ['string', 'null'] };
const int: Schema = { type: 'integer' };
const nint: Schema = { type: ['integer', 'null'] };
const num: Schema = { type: 'number' };
const list = (items: Schema): Schema => ({ type: 'array', items });
const obj = (properties: Record<string, Schema>): Schema => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const pairs = list(obj({ key: str, value: str }));

const lineFields = {
  lineNo: int,
  rawText: str,
  qty: nstr,
  uomRaw: nstr,
  partNumberRaw: nstr,
  descriptionRaw: nstr,
  attributes: pairs,
};

const headerSchema = obj({
  customerHints: obj({ companyName: nstr, accountNumber: nstr }),
  contact: obj({ name: nstr, email: nstr, phone: nstr }),
  shipTo: obj({ raw: nstr }),
  requestedDate: nstr,
  requestedDateRaw: nstr,
  buyerReference: nstr,
  quoteReference: nstr,
  notes: nstr,
});

export const WIRE_SCHEMAS: Record<TaskName, Schema> = {
  classify: obj({
    requests: list(
      obj({
        intent: {
          type: 'string',
          enum: ['NEW_RFQ', 'QUOTE_REVISION', 'PURCHASE_ORDER', 'ORDER_STATUS', 'VENDOR_REPLY', 'NOISE'],
        },
        confidence: num,
        attachmentIds: list(str),
        summary: str,
      }),
    ),
  }),
  map_columns: obj({
    qty: nint,
    uom: nint,
    partNumber: nint,
    description: nint,
    customerPartNumber: nint,
    manufacturer: nint,
    lineNumber: nint,
    notes: nint,
    unitPrice: nint,
    attributes: list(obj({ key: str, column: int })),
    confidence: obj({ qty: num, description: num }),
  }),
  extract_lines: obj({ lines: list(obj(lineFields)) }),
  extract_header: headerSchema,
  read_scan: obj({ lines: list(obj({ ...lineFields, page: int })), header: headerSchema }),
  enrich_item: obj({ items: list(obj({ id: str, specs: pairs })) }),
  rerank: obj({
    results: list(
      obj({
        lineNo: int,
        orderedIds: list(str),
        conflicts: list(obj({ idShort: str, attribute: str, requested: str, item: str })),
      }),
    ),
  }),
  draft_clarification: obj({ subject: str, body: str }),
  draft_followup_opener: obj({ opener: str }),
  read_changes: obj({
    changes: list(
      obj({
        action: { type: 'string', enum: ['quantity', 'remove', 'add'] },
        lineNo: nint,
        qty: nstr,
        uom: nstr,
        text: str,
        partNumber: nstr,
        description: nstr,
      }),
    ),
    separateRequest: { type: 'boolean' },
  }),
  parse_vendor_reply: obj({
    lines: list(
      obj({
        lineRef: nstr,
        description: nstr,
        unitPrice: str,
        uom: str,
        leadTimeDays: nint,
        moq: nstr,
      }),
    ),
    validUntil: nstr,
    freightAmount: nstr,
  }),
  copilot: obj({
    answer: str,
    proposedAction: {
      anyOf: [
        obj({
          type: { type: 'string', enum: ['create_draft_quote', 'add_quote_line', 'schedule_followup'] },
          summary: str,
          params: pairs,
        }),
        { type: 'null' },
      ],
    },
  }),
};

function toRecord(value: unknown, field: 'value' | 'column'): unknown {
  if (!Array.isArray(value)) return value;
  return Object.fromEntries(
    value
      .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null && 'key' in p)
      .map((p) => [String(p.key), p[field]]),
  );
}

function mapList(value: unknown, fn: (row: Record<string, unknown>) => Record<string, unknown>): unknown {
  return Array.isArray(value)
    ? value.map((v) => (typeof v === 'object' && v !== null ? fn(v as Record<string, unknown>) : v))
    : value;
}

/** Converts key/value lists back into the records the rest of the application uses. */
export function fromWire(task: TaskName, raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const o = raw as Record<string, unknown>;
  switch (task) {
    case 'map_columns':
      return { ...o, attributes: toRecord(o.attributes, 'column') };
    case 'extract_lines':
    case 'read_scan':
      return { ...o, lines: mapList(o.lines, (l) => ({ ...l, attributes: toRecord(l.attributes, 'value') })) };
    case 'enrich_item':
      return { ...o, items: mapList(o.items, (i) => ({ ...i, specs: toRecord(i.specs, 'value') })) };
    case 'copilot': {
      const action = o.proposedAction as Record<string, unknown> | null | undefined;
      return action ? { ...o, proposedAction: { ...action, params: toRecord(action.params, 'value') } } : o;
    }
    default:
      return o;
  }
}
