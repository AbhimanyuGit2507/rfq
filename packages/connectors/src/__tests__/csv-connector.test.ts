import { describe, expect, it } from 'vitest';
import { DraftErpDocument } from '@cd/contracts';
import {
  AcumaticaConnector,
  BcOnlineConnector,
  CsvConnector,
  CsvConnectorMemoryStore,
  IntuitBenchState,
  IntuitConnector,
  NetSuiteConnector,
  OdooConnector,
  QbdBenchState,
  QbdConductorConnector,
  runSharedConnectorSuite,
} from '../index.js';

const baseItems = [
  {
    erpItemId: 'ERP-1',
    sku: 'SKU-1',
    name: 'Bolt 1',
    baseUom: 'EA',
    uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
    listPrice: '1.50',
    standardCost: '0.90',
    qtyAvailable: '100',
    isActive: true,
  },
  {
    erpItemId: 'ERP-INACTIVE',
    sku: 'SKU-OLD',
    name: 'Old Bolt',
    baseUom: 'EA',
    uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
    isActive: false,
  },
];

const baseCustomers = [
  { erpCustomerId: 'C-1', name: 'Acme', emailDomains: ['acme.com'], isActive: true },
];

describe('packages/connectors — Shared Connector Suite (§17.10)', () => {
  it('verifies CsvConnector contract', async () => {
    const store: CsvConnectorMemoryStore = {
      catalog: baseItems,
      customers: baseCustomers,
      writtenDocs: new Map(),
    };
    const conn = new CsvConnector(store);
    const ctx = { tenantId: 't1', credentials: {} };

    expect((await conn.health(ctx)).ok).toBe(true);
    const goodDoc: DraftErpDocument = {
      docType: 'ESTIMATE',
      reference: 'Q-2026-000001-v1',
      erpCustomerId: 'C-1',
      date: '2026-12-16',
      lines: [{ erpItemId: 'ERP-1', qty: '10', uom: 'EA', unitPrice: '1.50' }],
    };
    const w1 = await conn.write(ctx, goodDoc, 'idem-key-1');
    const w2 = await conn.write(ctx, goodDoc, 'idem-key-1');
    expect(w1.erpExternalId).toBe(w2.erpExternalId);
    expect(store.writtenDocs.size).toBe(1);
  });

  it('passes shared suite for QbdConductorConnector', async () => {
    const bench: QbdBenchState = {
      online: true,
      items: baseItems,
      customers: baseCustomers,
      docs: [],
    };
    const conn = new QbdConductorConnector(bench);
    await runSharedConnectorSuite({
      connector: conn,
      ctx: { tenantId: 't1', credentials: {} },
      triggerTimeoutAfterCommit: () => {
        bench.simulateTimeoutAfterCommit = true;
      },
      setOffline: (off) => {
        bench.online = !off;
      },
    });
    expect(bench.docs).toHaveLength(1);
  });

  it('passes shared suite for IntuitConnector with read metering', async () => {
    let reads = 0;
    const bench: IntuitBenchState = {
      online: true,
      items: baseItems,
      customers: baseCustomers,
      docs: [],
      onRead: (n) => {
        reads += n;
      },
    };
    const conn = new IntuitConnector(bench);
    await runSharedConnectorSuite({
      connector: conn,
      ctx: { tenantId: 't1', credentials: {} },
      triggerTimeoutAfterCommit: () => {
        bench.simulateTimeoutAfterCommit = true;
      },
      setOffline: (off) => {
        bench.online = !off;
      },
    });
    expect(reads).toBeGreaterThan(0);
  });

  it('passes shared suite for NetSuite, Odoo, Acumatica, and Business Central', async () => {
    for (const MakeConn of [NetSuiteConnector, OdooConnector, AcumaticaConnector, BcOnlineConnector]) {
      const bench = {
        online: true,
        simulateTimeoutAfterCommit: false,
        items: baseItems,
        customers: baseCustomers,
        docs: [],
      };
      const conn = new MakeConn(bench);
      await runSharedConnectorSuite({
        connector: conn,
        ctx: { tenantId: 't1', credentials: {} },
        triggerTimeoutAfterCommit: () => {
          bench.simulateTimeoutAfterCommit = true;
        },
        setOffline: (off) => {
          bench.online = !off;
        },
      });
    }
  });
});
