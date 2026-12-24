import {
  CatalogPage,
  ChangeSet,
  CustomerPage,
  DocType,
  DraftErpDocument,
  ErpDocRef,
  ErpWriteResult,
  HealthReport,
  LiveCommercialSnapshot,
  SyncCursor,
  ValidationReport,
} from '@cd/contracts';
import { ConnCtx, ErpConnector, ErpConnectorError, notImplemented } from './interface.js';

export interface IntuitBenchState {
  online: boolean;
  simulateTimeoutAfterCommit?: boolean;
  items: CatalogPage['items'];
  customers: CustomerPage['customers'];
  docs: Array<{ docType: DocType; reference: string; externalId: string; doc: DraftErpDocument }>;
  onRead?: (count: number) => void;
}

/**
 * Intuit connector for QuickBooks Online & Intuit Enterprise Suite (ADR-018, §17.7).
 * Webhook + CDC sync only (no timed polling); tracks read counts for CorePlus metering.
 */
export class IntuitConnector implements ErpConnector {
  readonly provider = 'INTUIT' as const;
  readonly capabilities = {
    livePrice: true,
    liveStock: true,
    liveCredit: true,
    writeEstimate: true,
    writeSalesOrder: true,
    dryRun: 'emulated' as const,
    webhooks: true,
    customerPrices: 'price_levels' as const,
    maxTenantConcurrency: 3,
  };

  constructor(private readonly testBench?: IntuitBenchState) {}

  /** There is no Intuit API client yet: without a test bench every call is refused. */
  private get bench(): IntuitBenchState {
    if (!this.testBench) throw notImplemented(this.provider);
    return this.testBench;
  }

  private recordRead(n = 1): void {
    this.bench.onRead?.(n);
  }

  async health(_ctx: ConnCtx): Promise<HealthReport> {
    const ok = this.bench.online;
    return {
      ok,
      status: ok ? 'healthy' : 'offline',
      message: ok ? 'Intuit API v3 ready' : 'Intuit connection offline',
      checkedAt: new Date().toISOString(),
    };
  }

  async *syncCatalog(_ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    this.recordRead(1);
    yield {
      items: this.bench.items,
      nextCursor: new Date().toISOString(),
      isFullSync: !cursor?.cursor,
    };
  }

  async *syncCustomers(_ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
    this.recordRead(1);
    yield {
      customers: this.bench.customers,
      nextCursor: new Date().toISOString(),
      isFullSync: !cursor?.cursor,
    };
  }

  async getLiveSnapshot(
    _ctx: ConnCtx,
    req: { erpCustomerId: string; erpItemIds: string[] },
  ): Promise<LiveCommercialSnapshot> {
    this.recordRead(2); // 1 batched item query + 1 customer query (§17.7)
    const cust = this.bench.customers.find((c) => c.erpCustomerId === req.erpCustomerId);
    const items: LiveCommercialSnapshot['items'] = {};
    for (const id of req.erpItemIds) {
      const it = this.bench.items.find((x) => x.erpItemId === id);
      if (!it) continue;
      items[id] = {
        erpItemId: id,
        unitPrice: it.listPrice ?? undefined,
        priceKind: 'standard',
        priceUom: it.baseUom,
        unitCost: it.standardCost ?? undefined,
        qtyAvailable: it.qtyAvailable ?? undefined,
        isActive: it.isActive,
        validUoms: it.uomConversions.map((u) => u.uom),
      };
    }
    return {
      at: new Date().toISOString(),
      live: this.bench.online,
      items,
      customer: cust
        ? {
            creditLimit: cust.creditLimit ?? undefined,
            openBalance: cust.openBalance ?? undefined,
            creditHold: Boolean(cust.creditHold),
          }
        : undefined,
    };
  }

  async dryRun(_ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport> {
    const { items } = this.bench;
    const errors: ValidationReport['errors'] = [];
    doc.lines.forEach((l, idx) => {
      const it = items.find((x) => x.erpItemId === l.erpItemId);
      if (it && !it.isActive) {
        errors.push({ code: 'ITEM_INACTIVE', message: `Item ${l.erpItemId} inactive`, lineIndex: idx });
      }
      if (it && !it.uomConversions.some((u) => u.uom === l.uom)) {
        errors.push({ code: 'INVALID_UOM', message: `Invalid unit ${l.uom}`, lineIndex: idx });
      }
    });
    return { ok: errors.length === 0, errors };
  }

  async findByReference(_ctx: ConnCtx, docType: DocType, reference: string): Promise<ErpDocRef | null> {
    this.recordRead(1);
    const found = this.bench.docs.find((d) => d.docType === docType && d.reference === reference);
    return found ? { erpExternalId: found.externalId, erpReference: found.reference } : null;
  }

  async write(_ctx: ConnCtx, doc: DraftErpDocument, _idempotencyKey: string): Promise<ErpWriteResult> {
    const externalId = `qbo-${doc.docType.toLowerCase()}-${doc.reference}`;
    this.bench.docs.push({ docType: doc.docType, reference: doc.reference, externalId, doc });
    if (this.bench.simulateTimeoutAfterCommit) {
      this.bench.simulateTimeoutAfterCommit = false;
      throw new ErpConnectorError('RETRYABLE', 'INTUIT_TIMEOUT', 'Simulated timeout after Intuit write');
    }
    return { erpExternalId: externalId, erpReference: doc.reference };
  }

  async handleWebhook(_ctx: ConnCtx, payload: unknown): Promise<ChangeSet> {
    const p = payload as { eventNotifications?: Array<{ dataChangeEvent?: { entities?: Array<{ name: string; id: string }> } }> };
    const entities = (p.eventNotifications ?? []).flatMap((n) =>
      (n.dataChangeEvent?.entities ?? []).map((e) => ({ entity: e.name, externalId: e.id })),
    );
    return { entities };
  }
}

