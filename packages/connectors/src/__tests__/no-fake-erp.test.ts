import { describe, expect, it } from 'vitest';
import { DraftErpDocument } from '@cd/contracts';
import { CsvConnector } from '../index.js';

const ctx = { tenantId: 't1', credentials: { anything: 'x' } };
const doc: DraftErpDocument = {
  docType: 'ESTIMATE',
  reference: 'Q26000001-1',
  erpCustomerId: 'C-1',
  date: '2026-12-16',
  lines: [{ erpItemId: 'ERP-1', qty: '10', uom: 'EA', unitPrice: '1.50', description: 'Bolt, "hex"' }],
  freight: { erpItemId: 'FREIGHT', amount: '12.00' },
};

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
