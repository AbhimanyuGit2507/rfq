import {
  CatalogPage,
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
import { ConnCtx, ErpConnector } from './interface.js';

export interface CsvConnectorMemoryStore {
  catalog: CatalogPage['items'];
  customers: CustomerPage['customers'];
  writtenDocs: Map<string, { docType: DocType; reference: string; doc: DraftErpDocument; externalId: string }>;
}

export class CsvConnector implements ErpConnector {
  readonly provider = 'CSV' as const;
  readonly capabilities = {
    livePrice: false,
    liveStock: false,
    liveCredit: false,
    writeEstimate: true,
    writeSalesOrder: true,
    dryRun: 'emulated' as const,
    webhooks: false,
    customerPrices: 'none' as const,
    maxTenantConcurrency: 5,
  };

  constructor(private readonly store?: CsvConnectorMemoryStore) {}

  async health(_ctx: ConnCtx): Promise<HealthReport> {
    return {
      ok: true,
      status: 'healthy',
      message: 'CSV standalone connector ready',
      checkedAt: new Date().toISOString(),
    };
  }

  async *syncCatalog(_ctx: ConnCtx, _cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    yield {
      items: this.store?.catalog ?? [],
      nextCursor: null,
      isFullSync: true,
    };
  }

  async *syncCustomers(_ctx: ConnCtx, _cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
    yield {
      customers: this.store?.customers ?? [],
      nextCursor: null,
      isFullSync: true,
    };
  }

  async getLiveSnapshot(
    _ctx: ConnCtx,
    req: { erpCustomerId: string; erpItemIds: string[] },
  ): Promise<LiveCommercialSnapshot> {
    const items: LiveCommercialSnapshot['items'] = {};
    for (const id of req.erpItemIds) {
      const found = this.store?.catalog.find((c) => c.erpItemId === id);
      items[id] = {
        erpItemId: id,
        isActive: found ? found.isActive : true,
        validUoms: found ? found.uomConversions.map((u) => u.uom) : ['EA'],
        qtyAvailable: found?.qtyAvailable ?? undefined,
      };
    }
    return {
      at: new Date().toISOString(),
      live: false,
      items,
    };
  }

  async dryRun(_ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport> {
    const errors: ValidationReport['errors'] = [];
    if (!doc.erpCustomerId) {
      errors.push({ code: 'MISSING_CUSTOMER', message: 'Customer ID is required' });
    }
    doc.lines.forEach((line, idx) => {
      const found = this.store?.catalog.find((c) => c.erpItemId === line.erpItemId);
      if (found && !found.isActive) {
        errors.push({ code: 'ITEM_INACTIVE', message: `Item ${line.erpItemId} is inactive`, lineIndex: idx });
      }
      if (found && found.uomConversions.length > 0 && !found.uomConversions.some((u) => u.uom === line.uom)) {
        errors.push({ code: 'INVALID_UOM', message: `Unit ${line.uom} invalid for ${line.erpItemId}`, lineIndex: idx });
      }
    });
    return { ok: errors.length === 0, errors };
  }

  async findByReference(
    _ctx: ConnCtx,
    docType: DocType,
    reference: string,
  ): Promise<ErpDocRef | null> {
    if (!this.store) return null;
    for (const entry of this.store.writtenDocs.values()) {
      if (entry.docType === docType && entry.reference === reference) {
        return { erpExternalId: entry.externalId, erpReference: entry.reference };
      }
    }
    return null;
  }

  async write(
    _ctx: ConnCtx,
    doc: DraftErpDocument,
    idempotencyKey: string,
  ): Promise<ErpWriteResult> {
    const existing = this.store?.writtenDocs.get(idempotencyKey);
    if (existing) {
      return { erpExternalId: existing.externalId, erpReference: existing.reference };
    }
    const externalId = `csv-${doc.docType.toLowerCase()}-${doc.reference}`;
    this.store?.writtenDocs.set(idempotencyKey, {
      docType: doc.docType,
      reference: doc.reference,
      doc,
      externalId,
    });
    return {
      erpExternalId: externalId,
      erpReference: doc.reference,
      rawResponse: { mode: 'csv_export', lines: doc.lines.length },
    };
  }
}

