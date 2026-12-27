import type { ErpDocumentQuery } from '@cd/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QbdConductorConnector } from '../index.js';

const ctx = { tenantId: 't1', credentials: { conductorApiKey: 'sk_test', endUserId: 'end_usr_1' } };
let asked: URL[] = [];

function answer(rows: Record<string, any[]>) {
  asked = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    const all = rows[url.pathname.split('/').at(-1)!] ?? [];
    const ids = url.searchParams.getAll('ids');
    // QuickBooks refuses the whole request when one of the ids is not there.
    const missing = ids.some((id) => !all.some((r) => r.id === id));
    const body = missing
      ? { error: { message: 'Object specified in the request cannot be found.', type: 'INTEGRATION_ERROR', code: 'QBD_REQUEST_ERROR' } }
      : { objectType: 'list', data: ids.length ? all.filter((r) => ids.includes(r.id)) : all, nextCursor: null, hasMore: false };
    return new Response(JSON.stringify(body), { status: missing ? 400 : 200, headers: { 'content-type': 'application/json' } });
  });
}
const read = (q: ErpDocumentQuery) => new QbdConductorConnector().readDocuments(ctx, q);
const line = (over: object) => ({ item: { id: 'I1', fullName: 'Bolts:HB' }, description: 'Hex bolt', quantity: 2, unitOfMeasure: 'box', rate: '12.50', amount: '25.00', ...over });

const bill = {
  id: 'B1', vendor: { id: 'V1', fullName: 'Tri-State Supply' }, transactionDate: '2026-11-03', dueDate: '2026-12-03', amountDue: '150.00', refNumber: 'INV-77', isPaid: false, isPending: false, currency: null, exchangeRate: null,
  linkedTransactions: [
    { id: 'P1', transactionType: 'purchase_order', linkType: 'quantity', amount: null },
    { id: 'C9', transactionType: 'vendor_credit', linkType: 'amount', amount: '-30.00' },
  ],
  itemLines: [{ item: { id: 'I1', fullName: 'Bolts:HB' }, description: 'Hex bolt', quantity: 10, unitOfMeasure: null, cost: '10.00', amount: '100.00' }],
  itemGroupLines: [{ itemLines: [{ item: { id: 'I2', fullName: 'Nut' }, description: null, quantity: 4, unitOfMeasure: 'ea', cost: null, amount: '20.00' }] }],
  expenseLines: [{ account: { id: 'A1', fullName: 'Freight in' }, memo: 'Freight', amount: '30.00' }],
};

describe('reading QuickBooks bills, invoices and orders', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for a month with its lines and links, and reads a bill whole', async () => {
    answer({ bills: [bill] });
    const { documents, removed } = await read({ kind: 'BILL', from: '2026-11-01', to: '2026-11-30' });
    expect(Object.fromEntries(asked[0]!.searchParams)).toMatchObject({
      transactionDateFrom: '2026-11-01', transactionDateTo: '2026-11-30', includeLineItems: 'true', includeLinkedTransactions: 'true',
    });
    expect(removed).toEqual([]);
    expect(documents).toEqual([
      {
        kind: 'BILL', erpDocumentId: 'B1', partyId: 'V1', partyName: 'Tri-State Supply', number: 'INV-77', theirNumber: 'INV-77', date: '2026-11-03',
        dueDate: '2026-12-03', expectedDate: null, total: '150', openAmount: '120', isOpen: true, foreignCurrency: null, links: ['PURCHASE_ORDER:P1', 'VENDOR_CREDIT:C9'],
        lines: [
          { erpItemId: 'I1', description: 'Hex bolt', qty: '10', uom: null, unitPrice: '10', amount: '100' },
          { erpItemId: 'I2', description: 'Nut', qty: '4', uom: 'ea', unitPrice: '5', amount: '20' },
          { erpItemId: null, description: 'Freight', qty: null, uom: null, unitPrice: null, amount: '30' },
        ],
      },
    ]);
  });

  it('knows what is still owed on an invoice, and leaves out one that is only pending', async () => {
    const invoice = { id: 'N1', customer: { id: 'C1', fullName: 'Acme' }, transactionDate: '2026-10-01', dueDate: '2026-10-31', refNumber: '1042', purchaseOrderNumber: 'PO-5', subtotal: '25.00', salesTaxTotal: '2.00', balanceRemaining: '7.00', isPaid: false, isPending: false, lines: [line({})], lineGroups: [] };
    answer({ invoices: [invoice, { ...invoice, id: 'N2', isPending: true }] });
    const { documents, removed } = await read({ kind: 'INVOICE', changedSince: '2026-10-01T00:00:00+00:00' });
    expect(asked[0]!.searchParams.get('updatedAfter')).toBe('2026-10-01T00:00:00+00:00');
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ number: '1042', theirNumber: 'PO-5', total: '27', openAmount: '7', isOpen: true, lines: [{ uom: 'box', qty: '2', unitPrice: '12.5' }] });
    expect(removed).toEqual(['N2']);
  });

  it('keeps what an order has received, and calls it open until everything came', async () => {
    const po = { id: 'P1', vendor: { id: 'V1', fullName: 'Tri-State' }, transactionDate: '2026-10-01', expectedDate: '2026-10-20', refNumber: '88', totalAmount: '100.00', isManuallyClosed: false, isFullyReceived: false, linkedTransactions: [], lineGroups: [], lines: [line({ receivedQuantity: 1, unbilledQuantity: 2 })] };
    answer({ 'purchase-orders': [po, { ...po, id: 'P2', isManuallyClosed: true }] });
    const { documents } = await read({ kind: 'PURCHASE_ORDER', from: '2026-10-01', to: '2026-10-31' });
    expect(documents.map((d) => d.isOpen)).toEqual([true, false]);
    expect(documents[0]).toMatchObject({ expectedDate: '2026-10-20', openAmount: null, lines: [{ qtyReceived: '1', qtyBilled: '0' }] });
  });

  it('counts what is sold over the counter as sold', async () => {
    const receipt = { id: 'S1', customer: { id: 'C1', fullName: 'Acme' }, transactionDate: '2026-10-05', dueDate: '2026-10-05', refNumber: '77', subtotal: '25.00', salesTaxTotal: '2.00', totalAmount: '25.00', isPending: false, currency: null, exchangeRate: null, lines: [line({})], lineGroups: [] };
    answer({ invoices: [], 'sales-receipts': [receipt, { ...receipt, id: 'S2', isPending: true }] });
    const { documents, removed } = await read({ kind: 'INVOICE', from: '2026-10-01', to: '2026-10-31' });
    expect(documents).toMatchObject([{ kind: 'INVOICE', erpDocumentId: 'S1', number: '77', total: '27', openAmount: '0', isOpen: false, lines: [{ erpItemId: 'I1', qty: '2' }] }]);
    expect(removed).toEqual(['S2']);
    // Conductor does not take this for sales receipts.
    expect(asked.find((u) => u.pathname.endsWith('sales-receipts'))!.searchParams.has('includeLinkedTransactions')).toBe(false);
    // Only something open is looked up again by its id, and a sales receipt never is.
    answer({ invoices: [{ ...receipt, id: 'N1' }] });
    await read({ kind: 'INVOICE', ids: ['N1'] });
    expect(asked.map((u) => u.pathname.split('/').at(-1))).toEqual(['invoices']);
  });

  it('names the customer a job is for', async () => {
    const invoice = { id: 'N1', customer: { id: 'J1', fullName: 'Acme:Dock 4:Phase 2' }, transactionDate: '2026-10-01', dueDate: null, refNumber: '1', subtotal: '25.00', salesTaxTotal: '0.00', balanceRemaining: '0.00', isPaid: true, isPending: false, lines: [], lineGroups: [] };
    answer({ invoices: [invoice, { ...invoice, id: 'N2', customer: { id: 'C1', fullName: 'Acme' } }], bills: [{ ...bill, vendor: { id: 'V9', fullName: 'Odd: Name' } }] });
    const { documents } = await read({ kind: 'INVOICE', from: '2026-10-01', to: '2026-10-31' });
    expect(documents.map((d) => d.jobOf ?? null)).toEqual(['Acme', null]);
    expect((await read({ kind: 'BILL', from: '2026-10-01', to: '2026-10-31' })).documents[0]!.jobOf).toBeUndefined();
  });

  it('waits for nothing more on an order line someone closed', async () => {
    const po = { id: 'P1', vendor: { id: 'V1', fullName: 'Tri-State' }, transactionDate: '2026-10-01', expectedDate: '2026-10-20', refNumber: '88', totalAmount: '50.00', isManuallyClosed: false, isFullyReceived: false, linkedTransactions: [], lineGroups: [], lines: [
      line({ quantity: 10, receivedQuantity: 4, unbilledQuantity: 6, isManuallyClosed: true }), line({ quantity: 10, receivedQuantity: 4, unbilledQuantity: 6, isManuallyClosed: false }),
    ] };
    answer({ 'purchase-orders': [po] });
    const { documents } = await read({ kind: 'PURCHASE_ORDER', from: '2026-10-01', to: '2026-10-31' });
    expect(documents[0]!.lines).toMatchObject([{ qty: '4', qtyReceived: '4', qtyBilled: '4' }, { qty: '10', qtyReceived: '4', qtyBilled: '4' }]);
  });

  it('says which of the asked records are gone, although QuickBooks refuses the whole list', async () => {
    answer({ bills: [bill, { ...bill, id: 'B2' }, { ...bill, id: 'B3' }] });
    const { documents, removed } = await read({ kind: 'BILL', ids: ['B1', 'GONE', 'B2', 'B3'] });
    expect(documents.map((d) => d.erpDocumentId).sort()).toEqual(['B1', 'B2', 'B3']);
    expect(removed).toEqual(['GONE']);
  });

  it('marks a bill in another currency', async () => {
    answer({ bills: [{ ...bill, currency: { id: 'X', fullName: 'Canadian Dollar' }, exchangeRate: 0.73 }] });
    expect((await read({ kind: 'BILL', ids: ['B1'] })).documents[0]!.foreignCurrency).toBe('Canadian Dollar');
  });
});
