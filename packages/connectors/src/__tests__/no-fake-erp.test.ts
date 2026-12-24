import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftErpDocument } from '@cd/contracts';
import {
  AcumaticaConnector,
  BcOnlineConnector,
  CsvConnector,
  IntuitConnector,
  NetSuiteConnector,
  OdooConnector,
} from '../index.js';

const ctx = { tenantId: 't1', credentials: { anything: 'x' } };
const doc: DraftErpDocument = {
  docType: 'ESTIMATE',
  reference: 'Q26000001-1',
  erpCustomerId: 'C-1',
  date: '2026-12-16',
  lines: [{ erpItemId: 'ERP-1', qty: '10', uom: 'EA', unitPrice: '1.50', description: 'Bolt, "hex"' }],
  freight: { erpItemId: 'FREIGHT', amount: '12.00' },
};

afterEach(() => vi.unstubAllGlobals());

describe.each([
  ['INTUIT', () => new IntuitConnector()],
  ['NETSUITE', () => new NetSuiteConnector()],
  ['ODOO', () => new OdooConnector()],
  ['ACUMATICA', () => new AcumaticaConnector()],
  ['BC_ONLINE', () => new BcOnlineConnector()],
] as const)('%s has no real client yet', (provider, make) => {
  const drain = async (it: AsyncIterable<unknown>) => {
    for await (const _ of it) void _;
  };

  it('refuses every operation instead of pretending', async () => {
    const conn = make();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['health', () => conn.health(ctx)],
      ['snapshot', () => conn.getLiveSnapshot(ctx, { erpCustomerId: 'C-1', erpItemIds: ['ERP-1'] })],
      ['dryRun', () => conn.dryRun(ctx, doc)],
      ['findByReference', () => conn.findByReference(ctx, 'ESTIMATE', doc.reference)],
      ['write', () => conn.write(ctx, doc, 'k')],
      ['syncCatalog', () => drain(conn.syncCatalog(ctx, null))],
      ['syncCustomers', () => drain(conn.syncCustomers(ctx, null))],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED', errorClass: 'FATAL' });
      await expect(call(), name).rejects.toThrow(provider);
    }
  });
});

describe('CSV mode', () => {
  it('returns an export, not an ERP document', async () => {
    const res = await new CsvConnector().write(ctx, doc, 'k');
    expect(res.mode).toBe('csv_export');
    expect(res.erpExternalId).toBe('');
    expect(res.exportCsv).toContain('"Bolt, ""hex"""');
    expect(res.exportCsv).toContain('12.00');
    expect(res.exportCsv).toContain('Q26000001-1');
  });

  it('neutralises spreadsheet formulas in exported text', async () => {
    const res = await new CsvConnector().write(
      ctx,
      { ...doc, lines: [{ ...doc.lines[0]!, description: '=HYPERLINK("http://x")' }] },
      'k',
    );
    expect(res.exportCsv).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it('is never live and does not invent items it does not know', async () => {
    const snap = await new CsvConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C-1', erpItemIds: ['UNKNOWN'] });
    expect(snap.live).toBe(false);
    expect(snap.items).toEqual({});
  });
});
