import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { type Stack, startStack } from './harness.js';

/** A supplier with a bit of everything, and no rules for any of it. The model names the item, the code checks its proof. */
const ITEMS = [
  ['LNR-55-A', 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case'],
  ['LNR-55-B', 'Trash Liner 55 Gallon 1.5 Mil Clear 100/Case'],
  ['TPE-YLW', '3 YLLW CAUTION TAPE 1000FT'],
  ['SYR-10', 'Syringe 10 mL Luer Lock Sterile'],
  ['SYR-3', 'Syringe 3 mL Luer Lock Sterile'],
  ['LG-N2', 'Nitrogen 99.999% 300 cu ft Cylinder'],
  ['BASE-1', 'Pedestrian Button Base, Polara Bulldog'],
  ['HCS-38-2', 'Hex Cap Screw 3/8-16 x 2 Grade 8 Zinc'],
];
type Said = { pick: string; proof?: Array<{ buyer: string; item: string }>; ask?: string[]; alsoFits?: string[] };
/** What the model says for a line, by a word in it. Everything else it leaves. */
const SAYS: Array<[RegExp, Said]> = [
  [/liners.*blk/, { pick: 'LNR-55-A', proof: [{ buyer: 'blk', item: 'Black' }] }],
  [/barrel sleeves/, { pick: 'LNR-55-A', proof: [{ buyer: 'barrel sleeves', item: 'Trash Liner' }] }],
  [/can liners/, { pick: 'LNR-55-A' }],
  [/yellow caution/, { pick: 'TPE-YLW', proof: [{ buyer: 'yellow', item: 'YLLW' }] }],
  [/20 ml/, { pick: 'SYR-10', proof: [{ buyer: '20 ml', item: '10 mL' }] }],
  [/bulldog/, { pick: 'BASE-1', ask: ['Base'] }],
  [/red trash/, { pick: 'LNR-55-A', proof: [{ buyer: 'red', item: 'Black' }] }],
];

describe.each(['general', 'fasteners'])('any products, with the rules set to %s', (pack) => {
  let s: Stack;
  let lines: any[];
  beforeAll(async () => {
    s = await startStack();
    await s.api('patch', '/v1/settings', { verticalPack: pack }).expect(200);
    await s.importCatalog(['sku,name,base_uom,list_price', ...ITEMS.map(([sku, name]) => `${sku},"${name}",EA,10`)].join('\n'));
    await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
    const llm = s.get<LlmService>(LlmService);
    const real = llm.run.bind(llm);
    vi.spyOn(llm, 'run').mockImplementation(async (task: any, input: any, opts: any) => {
      if (task !== 'rerank') return real(task, input, opts) as any;
      const results = input.lines.map((l: any) => {
        const said = SAYS.find(([words]) => words.test(l.rawText))?.[1];
        const pick = l.candidates.find((c: any) => c.sku === said?.pick)?.idShort ?? null;
        return { lineNo: l.lineNo, orderedIds: l.candidates.map((c: any) => c.idShort), conflicts: [], pick, proof: said?.proof ?? [], ask: said?.ask ?? [], alsoFits: [] };
      });
      return { output: { results } };
    });
    const { version } = await s.quoteFor({
      from: 'Pat <pat@buyerco.test>',
      subject: 'RFQ',
      body: ['Please quote', '4 ea 55 gal trash liners 1.5 mil blk', '6 ea 3 inch yellow caution tape 1000 ft', '9 ea syringe 20 ml luer lock sterile', '2 ea polara bulldog pedestrian button', '3 ea 55 gallon red trash liner 1.5 mil', '5 ea LG-N2', '7 ea 55 gal barrel sleeves 1.5 mil black', '100 ea hex cap screw 3/8-16 x 2 grade 8 zinc', '8 ea 55 gal can liners 1.5 mil black'].join('\n'),
    });
    lines = version.lines;
  }, 240_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await s?.close();
  });

  it('fills in what the model names and the words prove', () => {
    expect(lines.map((l) => l.sku_snapshot ?? null)).toEqual(['LNR-55-A', 'TPE-YLW', null, null, null, 'LG-N2', null, 'HCS-38-2', 'LNR-55-A']);
    expect(lines[0].match_reason).toBe('Everything the buyer wrote is on this item, with “blk” read as “black”');
    // The shared list knows this one, and the model agrees.
    expect(lines[8].match_reason).toBe('Everything the buyer wrote is on this item, with “can liner” read as “trash liner”');
    expect(lines[0].unit_price).toMatch(/^10/);
  });
  it('asks a person where the proof does not hold, with the pick first', () => {
    expect(lines[2].match_reason).toMatch(/^Probably SYR-10, but the item does not say “20/);
    expect(lines[3]).toMatchObject({ match_reason: 'Probably BASE-1, but the item says “Base”, the buyer did not' });
    expect(lines[3].alternatives[0].sku).toBe('BASE-1');
    expect(lines[4].match_reason).toMatch(/red/);
  });
  it('asks once what only the model believes, and remembers the answer for this customer', async () => {
    expect(lines[6]).toMatchObject({ match_reason: 'Probably LNR-55-A, if “barrel sleeves” means “Trash Liner”' });
    const ask = (body: string) => s.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ 2', body: `Please quote\n${body}` });
    const { quote, version } = await ask('7 ea 55 gal barrel sleeves 1.5 mil black');
    const [open] = version.lines;
    const { body } = await s.api('post', `/v1/quotes/${quote.id}/lines/${open.id}/swap`, { rowVersion: version.row_version, catalogItemId: open.alternatives[0].catalogItemId }).expect(201);
    await s.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: body.version.row_version }).expect(201);
    const again = await ask('9 ea 55 gal barrel sleeves 1.5 mil black');
    expect(again.version.lines[0]).toMatchObject({ sku_snapshot: 'LNR-55-A', match_reason: 'This customer used the same wording before' });
  });
});
