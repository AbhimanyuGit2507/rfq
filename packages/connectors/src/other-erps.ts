import {
  CatalogPage,
  ChangeSet,
  CustomerPage,
  DocType,
  DraftErpDocument,
  ErpDocRef,
  ErpProvider,
  ErpWriteResult,
  HealthReport,
  LiveCommercialSnapshot,
  SyncCursor,
  ValidationReport,
} from '@cd/contracts';
import { ConnCtx, ErpConnector, ErpConnectorError, notImplemented } from './interface.js';

export interface GenericErpBench {
  online: boolean;
  simulateTimeoutAfterCommit?: boolean;
  items: CatalogPage['items'];
  customers: CustomerPage['customers'];
  docs: Array<{ docType: DocType; reference: string; externalId: string; doc: DraftErpDocument }>;
}

class BaseSimulatedErpConnector implements ErpConnector {
  constructor(
    readonly provider: ErpProvider,
    readonly capabilities: ErpConnector['capabilities'],
    private readonly testBench?: GenericErpBench,
  ) {}

  /** There is no real client yet: without a test bench every call is refused. */
  private get bench(): GenericErpBench {
    if (!this.testBench) throw notImplemented(this.provider);
    return this.testBench;
  }

  async health(_ctx: ConnCtx): Promise<HealthReport> {
    const ok = this.bench.online;
    return {
      ok,
      status: ok ? 'healthy' : 'offline',
      message: `${this.provider} connector ${ok ? 'healthy' : 'offline'}`,
      checkedAt: new Date().toISOString(),
    };
  }

  async *syncCatalog(_ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    yield {
      items: this.bench.items,
      nextCursor: new Date().toISOString(),
      isFullSync: !cursor?.cursor,
    };
  }

  async *syncCustomers(_ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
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
        errors.push({ code: 'INVALID_UOM', message: `Unit ${l.uom} invalid`, lineIndex: idx });
      }
    });
    return { ok: errors.length === 0, errors };
  }

  async findByReference(_ctx: ConnCtx, docType: DocType, reference: string): Promise<ErpDocRef | null> {
    const found = this.bench.docs.find((d) => d.docType === docType && d.reference === reference);
    return found ? { erpExternalId: found.externalId, erpReference: found.reference } : null;
  }

  async write(_ctx: ConnCtx, doc: DraftErpDocument, _idempotencyKey: string): Promise<ErpWriteResult> {
    const externalId = `${this.provider.toLowerCase()}-${doc.docType.toLowerCase()}-${doc.reference}`;
    this.bench.docs.push({ docType: doc.docType, reference: doc.reference, externalId, doc });
    if (this.bench.simulateTimeoutAfterCommit) {
      this.bench.simulateTimeoutAfterCommit = false;
      throw new ErpConnectorError('RETRYABLE', `${this.provider}_TIMEOUT`, 'Simulated timeout after ERP write');
    }
    return { erpExternalId: externalId, erpReference: doc.reference };
  }

  async handleWebhook(_ctx: ConnCtx, payload: unknown): Promise<ChangeSet> {
    void payload;
    return { entities: [] };
  }
}

export class NetSuiteConnector extends BaseSimulatedErpConnector {
  constructor(bench?: GenericErpBench) {
    super(
      'NETSUITE',
      {
        livePrice: true,
        liveStock: true,
        liveCredit: true,
        writeEstimate: true,
        writeSalesOrder: true,
        dryRun: 'emulated',
        webhooks: false,
        customerPrices: 'per_item',
        maxTenantConcurrency: 2,
      },
      bench,
    );
  }
}

export class OdooConnector extends BaseSimulatedErpConnector {
  constructor(bench?: GenericErpBench) {
    super(
      'ODOO',
      {
        livePrice: true,
        liveStock: true,
        liveCredit: true,
        writeEstimate: true,
        writeSalesOrder: true,
        dryRun: 'native',
        webhooks: false,
        customerPrices: 'price_levels',
        maxTenantConcurrency: 3,
      },
      bench,
    );
  }
}

export class AcumaticaConnector extends BaseSimulatedErpConnector {
  constructor(bench?: GenericErpBench) {
    super(
      'ACUMATICA',
      {
        livePrice: true,
        liveStock: true,
        liveCredit: true,
        writeEstimate: true,
        writeSalesOrder: true,
        dryRun: 'emulated',
        webhooks: false,
        customerPrices: 'per_item',
        maxTenantConcurrency: 2,
      },
      bench,
    );
  }
}

export class BcOnlineConnector extends BaseSimulatedErpConnector {
  constructor(bench?: GenericErpBench) {
    super(
      'BC_ONLINE',
      {
        livePrice: true,
        liveStock: true,
        liveCredit: true,
        writeEstimate: true,
        writeSalesOrder: true,
        dryRun: 'emulated',
        webhooks: true,
        customerPrices: 'per_item',
        maxTenantConcurrency: 5,
      },
      bench,
    );
  }
}

