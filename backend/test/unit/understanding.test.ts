import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { mergeAttributes } from '../../src/modules/understanding/line-attributes.js';
import { loadDefaultPack } from '@cd/vertical-packs';
import { splitText } from '../../src/modules/understanding/text-chunks.js';
import { UnderstandingService } from '../../src/modules/understanding/understanding.service.js';
import { testEnv } from './env.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TENANT = '10000000-0000-4000-8000-000000000001';
const RFQ = '20000000-0000-4000-8000-000000000001';
const ATT = '30000000-0000-4000-8000-000000000001';

const HEADER = {
  customerHints: { companyName: null, accountNumber: null },
  contact: { name: null, email: null, phone: null },
  shipTo: { raw: null },
  requestedDate: null,
  requestedDateRaw: null,
  buyerReference: null,
  quoteReference: null,
  notes: null,
};

const line = (o: Row = {}): Row => ({
  lineNo: 1,
  rawText: '24 ea hex bolt',
  qty: '24',
  uomRaw: 'ea',
  partNumberRaw: null,
  descriptionRaw: 'hex bolt',
  attributes: {},
  ...o,
});
const cols = (o: Row): Row => ({
  qty: null,
  uom: null,
  partNumber: null,
  description: null,
  customerPartNumber: null,
  manufacturer: null,
  lineNumber: null,
  notes: null,
  unitPrice: null,
  attributes: {},
  confidence: { qty: 0.9, description: 0.9 },
  ...o,
});
const doc = (o: Row): Row => ({
  attachmentId: ATT,
  kind: 'xlsx',
  tables: [],
  textBlocks: [],
  scanPages: [],
  warnings: [],
  ...o,
});
const table = (headers: string[], rows: string[][]): Row => ({
  ref: { attachmentId: ATT, sheet: 'S1' },
  headerRowIndex: 0,
  headers,
  rows,
  rowRefs: rows.map((_, i) => ({ attachmentId: ATT, sheet: 'S1', row: i + 2 })),
});

/** Runs the extract stage against in-memory stand-ins and returns the lines it stored. */
async function extract(opts: {
  body: string;
  docs?: Row[];
  siblings?: number;
  ocr?: Row[];
  answer: (task: string, input: Row) => Row;
}) {
  const saved: Row[] = [];
  const asked: Array<{ task: string; input: Row; images?: string[] }> = [];
  const jobs: Row[] = [];
  const updates: Row[] = [];
  const rfq = {
    id: RFQ,
    message_id: 'm',
    stage: 'understand.parse',
    message: { body_text: opts.body, subject: 'RFQ', sender_name: 'Sam', sender_address: 'sam@buyer.test' },
  };
  const tx = {
    $queryRaw: async () => [{ older: 0, stage: 'understand.parse' }],
    rfq: {
      findUnique: async () => rfq,
      count: async () => opts.siblings ?? 1,
      update: async ({ data }: Row) => updates.push(data),
    },
    stageRun: {
      findFirst: async ({ where }: Row) =>
        where.stage === 'understand.parse' ? { output: opts.docs ?? [] } : { output: { summary: 'the bolts' } },
      create: async () => undefined,
    },
    tenantSettings: { findUnique: async () => ({ vertical_pack: 'fasteners' }) },
    attachment: { findUnique: async () => ({ storage_key: `att/${TENANT}/x` }) },
    rfqLine: { createMany: async ({ data }: { data: Row['data'][] }) => saved.push(...data) },
  };
  const svc = new UnderstandingService(
    { withTenant: async (_t: string, fn: (t: unknown) => unknown) => fn(tx) } as never,
    {
      getPresignedGetUrl: async () => 'url',
      getObjectBuffer: async (key: string) => Buffer.from(key),
    } as never,
    {
      finished: async () => undefined,
      run: async (task: string, input: Row, o: Row) => {
        asked.push({ task, input, images: o.imagesBase64 });
        return { output: task === 'extract_header' ? { ...HEADER, ...opts.answer(task, input) } : opts.answer(task, input) };
      },
    } as never,
    { ocrLayout: async () => ({ blocks: opts.ocr ?? [] }) } as never,
    { add: async () => undefined } as never,
    { add: async (name: string, data: Row) => jobs.push({ name, data }) } as never,
  );
  await svc.runExtract({ tenantId: TENANT, rfqId: RFQ, requestId: 'r' });
  return { saved, asked, jobs, updates };
}

beforeEach(() => loadConfig(testEnv()));

describe('body text next to an attachment', () => {
  const docs = [doc({ tables: [table(['Qty', 'UOM', 'Description'], [['24', 'EA', 'hex bolt']])] })];
  const answer = (body: Row[]) => (task: string) =>
    task === 'map_columns' ? cols({ qty: 0, uom: 1, description: 2 }) : task === 'extract_lines' ? { lines: body } : {};

  it('keeps items written only in the body, with no trigger phrase needed', async () => {
    const extra = line({ rawText: '50 ea flat washer', qty: '50', descriptionRaw: 'flat washer' });
    const { saved } = await extract({ body: '50 ea flat washer as well', docs, answer: answer([extra]) });
    expect(saved.map((l) => l.raw_text)).toEqual(['24 EA hex bolt', '50 ea flat washer']);
    expect(saved.map((l) => l.line_no)).toEqual([1, 2]);
  });

  it('does not count an item twice when the body repeats the attachment', async () => {
    const { saved } = await extract({ body: '24 ea Hex Bolt', docs, answer: answer([line({ rawText: '24 ea Hex Bolt', descriptionRaw: 'Hex  Bolt' })]) });
    expect(saved).toHaveLength(1);
  });

  it('keeps two body lines that are the same, because the buyer wrote both', async () => {
    const { saved } = await extract({ body: 'x', answer: answer([line(), line({ lineNo: 2 })]) });
    expect(saved).toHaveLength(2);
  });

  it('tells the model which request to read when one email holds several', async () => {
    const { asked } = await extract({ body: 'x', siblings: 2, answer: answer([]) });
    expect(asked.find((a) => a.task === 'extract_lines')!.input.request).toBe('the bolts');
  });
});

describe('long text', () => {
  it('splits on line ends and loses nothing', () => {
    const text = Array.from({ length: 900 }, (_, i) => `${i + 1} ea item number ${i}`).join('\n');
    const chunks = splitText(text, 1000);
    expect(chunks.every((c) => c.length <= 1000)).toBe(true);
    expect(chunks.join('\n')).toBe(text);
  });

  it('splits a single over-long line without dropping characters', () => {
    const text = 'word '.repeat(1000).trim();
    const chunks = splitText(text, 300);
    expect(chunks.every((c) => c.length <= 300)).toBe(true);
    expect(chunks.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
  });

  it('reads a PDF page beyond 12,000 characters and a header after 8,000', async () => {
    const last = 'LAST ITEM 7 ea anchor';
    const long = `${'filler line of text\n'.repeat(1500)}${last}`;
    const { asked, updates } = await extract({
      body: `${'intro\n'.repeat(6000)}PO 4471`,
      docs: [doc({ kind: 'pdf_digital', textBlocks: [{ ref: { attachmentId: ATT, page: 1 }, text: long }] })],
      answer: (task, input) =>
        task === 'extract_header' ? { buyerReference: String(input.body).includes('PO 4471') ? 'PO 4471' : null } : { lines: [] },
    });
    expect(asked.some((a) => a.task === 'extract_lines' && a.input.body.includes(last))).toBe(true);
    expect(updates.at(-1)!.header.buyerReference).toBe('PO 4471');
  });
});

describe('scanned pages', () => {
  const pages = [5, 6, 7].map((page) => ({ page, imageKey: `scans/p${page}` }));

  it('records the page each line was read from, not the first page of the batch', async () => {
    const { saved, asked } = await extract({
      body: '',
      docs: [doc({ kind: 'pdf_scan', scanPages: pages })],
      ocr: [{ page: 6, text: 'hex bolt', bbox: [1, 2, 3, 4] }],
      answer: () => ({ lines: [line({ page: 7 }), line({ lineNo: 2, page: null }), line({ lineNo: 3, page: 99, rawText: 'nut', descriptionRaw: 'nut' })] }),
    });
    expect(asked[0]!.input.pages).toEqual([5, 6, 7]);
    expect(asked[0]!.images).toHaveLength(3);
    expect(saved[0]!.source).toMatchObject({ page: 7, via: 'scan' });
    expect(saved[0]!.source.bbox).toBeUndefined();
    // Not stated, but the text was found on page 6 only.
    expect(saved[1]!.source).toMatchObject({ page: 6, bbox: [1, 2, 3, 4] });
    // A page outside the batch is not trusted, and nothing else says where it is.
    expect(saved[2]!.source.page).toBeUndefined();
  });

  it('uses header details found on the scan when the email has none', async () => {
    const { updates } = await extract({
      body: '',
      docs: [doc({ kind: 'pdf_scan', scanPages: pages.slice(0, 1) })],
      answer: () => ({ lines: [], header: { ...HEADER, buyerReference: 'RFQ-9' } }),
    });
    expect(updates.at(-1)!.header.buyerReference).toBe('RFQ-9');
    expect(updates.at(-1)!.header.contact.email).toBe('sam@buyer.test');
  });
});

describe('table columns', () => {
  it('reads a size, length and grade in columns of their own as one item', async () => {
    const headers = ['Qty', 'Item', 'Size', 'Length', 'Grade'];
    const { saved } = await extract({
      body: '',
      docs: [doc({ tables: [table(headers, [
        ['30', 'Hex cap screw', '1/2-13', '2', '8'],
        ['20', 'Hex cap screw', '1/4-20', '3/4', '316'],
        ['25', 'Socket head cap screw', 'M8', '30', '12.9'],
        ['5', 'Hex cap screw 1/2-13', '', '2', '5'],
      ])] })],
      answer: () => cols({ qty: 0, description: 1, attributes: { diameter: 2, length: 3, grade: 4 } }),
    });
    expect(saved[0]!.attributes).toMatchObject({ diameter: 0.5, length: 2, grade: 'grade_8' });
    expect(saved[1]!.attributes).toMatchObject({ length: 0.75, material: 'stainless_316' });
    expect(saved[1]!.attributes).not.toHaveProperty('grade');
    expect(saved[2]!.attributes).toMatchObject({ diameter: '8 mm', length: '30 mm', grade: 'class_12_9' });
    expect(saved[3]!.attributes).toMatchObject({ length: 2, grade: 'grade_5' });
    // Every word is understood, so nothing is left that would send the line to a person.
    for (const l of saved) expect(loadDefaultPack('fasteners').unread(l.description_raw)).toEqual([]);
  });

  it('uses the buyer part number, unit price and item attribute columns', async () => {
    const { saved } = await extract({
      body: '',
      docs: [doc({ tables: [table(
        ['Qty', 'Your item', 'Description', 'Unit price', 'Material'],
        [['1,000', 'ACME-77', 'hex bolt', '$1,250.50', '316'], ['5', '', 'washer', 'TBD', '']],
      )] })],
      answer: () => cols({ qty: 0, customerPartNumber: 1, description: 2, unitPrice: 3, attributes: { material: 4 } }),
    });
    expect(saved[0]).toMatchObject({ qty: '1000', part_number_raw: 'ACME-77' });
    expect(saved[0]!.attributes).toMatchObject({ customerPartNumber: 'ACME-77', unitPrice: '1250.50' });
    expect(saved[0]!.raw_text).toContain('316');
    expect(saved[1]!.attributes).not.toHaveProperty('unitPrice');
    expect(saved[1]!.part_number_raw).toBeNull();
  });

  it('keeps the seller part number first when both columns are filled', async () => {
    const { saved } = await extract({
      body: '',
      docs: [doc({ tables: [table(['Part', 'Cust PN', 'Qty'], [['HB-1', 'C-9', '2']])] })],
      answer: () => cols({ partNumber: 0, customerPartNumber: 1, qty: 2, confidence: { qty: 0.9, description: 0.1 } }),
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ part_number_raw: 'HB-1', qty: '2' });
    expect(saved[0]!.attributes.customerPartNumber).toBe('C-9');
  });
});

describe('attributes from the model', () => {
  const pack = {
    spec: {
    attributes: [
      { key: 'length', type: 'length', base_unit: 'in', tolerance: '0', reliability: 'high' },
      { key: 'material', type: 'enum', values: ['304', '316'], synonyms: { a4: '316' }, reliability: 'high' },
      { key: 'thread', type: 'text', reliability: 'high' },
    ],
    },
    extract: () => ({}),
    unread: (text: string) => text.split(' '),
  };

  it('never overrides or resolves what the pack read, and passes the pack result through', () => {
    const packed = { length: 2, _ambiguous: ['material'] };
    expect(mergeAttributes(pack as never, packed, { length: '3 in', material: '316', thread: 'UNC' })).toEqual({
      length: 2,
      _ambiguous: ['material'],
      thread: 'unc',
    });
  });

  it('drops keys the pack does not know, keeps a value it cannot place, and keeps a stated price', () => {
    expect(
      mergeAttributes(pack as never, {}, { colour: 'red', material: 'steel', length: 'long', unitPrice: '1.20' }),
    ).toEqual({ material: 'steel', unitPrice: '1.20' });
    expect(mergeAttributes(pack as never, {}, { material: 'A4', length: '2 in', unitPrice: 'call' })).toEqual({
      material: '316',
      length: 2,
    });
  });
});

describe('what a model repeats under the wrong name', () => {
  const fasteners = loadDefaultPack('fasteners');
  const merged = (text: string, stated: Record<string, unknown>) => mergeAttributes(fasteners, fasteners.extract(text), stated);
  const same = (text: string, stated: Record<string, unknown>) => expect(merged(text, stated)).toEqual(fasteners.extract(text));

  it('counts once', () => {
    same('1/2-13 hex nut 316 ss', { grade: '316', head: 'hex' });
    same('5/8-11 x 3 HHCS 18-8 stainless', { grade: '18-8', drive: 'hex' });
    const cell = '3/8"-16 x 3" 316 SS hex cap screw';
    same(cell, { grade: cell, drive: cell, finish: cell });
    same('3/8-16 x 1-1/2 hex cap screw grade 8', { drive: 'cap' });
  });

  it('still counts when it says anything we did not read there', () => {
    expect(merged('3/8-16 x 1 hex cap screw', { grade: '8' })).toMatchObject({ grade: 'grade_8' });
    expect(merged('3/8-16 x 1 hex cap screw', { material: '316' })).toMatchObject({ material: 'stainless_316' });
    expect(merged('1/2-13 hex nut 316 ss', { grade: '304' })).toMatchObject({ grade: '304' });
    expect(merged('1/2-13 hex nut 316 ss', { head: 'castle' })).toMatchObject({ head: 'castle' });
    expect(merged('3/8-16 x 1 socket head cap screw', { finish: 'cadmium' })).toMatchObject({ finish: 'cadmium' });
    // In a sentence "steel" tells nothing apart. As the material asked for it rules out stainless.
    expect(merged('1/2-13 hex cap screw', { material: 'steel' })).toMatchObject({ material: 'steel' });
    // The length is the same number as the diameter, and is still a length.
    expect(merged('1/2-13 hex cap screw', { length: '1/2' })).toMatchObject({ diameter: 0.5, length: 0.5 });
  });
});

describe('resuming after the next job could not be queued', () => {
  function svc(stage: string, added: string[]) {
    const tx = {
      $queryRaw: async () => [{ older: 0, stage: 'understand.parse' }],
      rfq: {
        findUnique: async () => ({ id: RFQ, stage, intent: 'NEW_RFQ', status: 'received', message: { attachments: [] } }),
        findMany: async () => [{ id: RFQ, stage, intent: 'NEW_RFQ', status: 'received' }],
      },
    };
    const queue = { add: async (name: string) => added.push(name) };
    return new UnderstandingService(
      { withTenant: async (_t: string, fn: (t: unknown) => unknown) => fn(tx) } as never,
      {} as never, {} as never, {} as never, queue as never, queue as never,
    );
  }
  const p = { tenantId: TENANT, rfqId: RFQ, messageId: 'm', requestId: 'r' };

  it('queues the next stage again when its own work is already saved', async () => {
    const added: string[] = [];
    await svc('understand.classify', added).runClassify(p);
    await svc('understand.parse', added).runParse(p);
    await svc('understand.extract', added).runExtract(p);
    expect(added).toEqual(['understand.parse', 'understand.extract', 'customers.resolve']);
  });

  it('does nothing once the request has moved further on', async () => {
    const added: string[] = [];
    await svc('price.draft', added).runClassify(p);
    await svc('price.draft', added).runParse(p);
    await svc('price.draft', added).runExtract(p);
    expect(added).toEqual([]);
  });
});
