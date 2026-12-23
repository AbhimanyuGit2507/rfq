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
      message: 'No accounting system connected; documents are exported as CSV',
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
      if (!found) continue;
      items[id] = {
        erpItemId: id,
        isActive: found.isActive,
        validUoms: found.uomConversions.map((u) => u.uom),
        qtyAvailable: found.qtyAvailable ?? undefined,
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
    if (!this.store?.writtenDocs.has(idempotencyKey)) {
      this.store?.writtenDocs.set(idempotencyKey, {
        docType: doc.docType,
        reference: doc.reference,
        doc,
        externalId: '',
      });
    }
    return {
      erpExternalId: '',
      erpReference: doc.reference,
      mode: 'csv_export',
      exportCsv: toExportCsv(doc),
    };
  }
}

function csvCell(value: string | undefined): string {
  let v = value ?? '';
  // A leading = + - @ makes a spreadsheet run the cell as a formula
  if (/^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function toExportCsv(doc: DraftErpDocument): string {
  const head = [doc.docType, doc.reference, doc.date, doc.erpCustomerId, doc.buyerPo];
  const rows: Array<Array<string | undefined>> = [
    ['doc_type', 'reference', 'date', 'customer', 'buyer_po', 'item', 'description', 'qty', 'uom', 'unit_price', 'amount'],
    ...doc.lines.map((l) => [...head, l.erpItemId, l.description, l.qty, l.uom, l.unitPrice, undefined]),
  ];
  if (doc.freight) {
    rows.push([...head, doc.freight.erpItemId, 'Freight', undefined, undefined, undefined, doc.freight.amount]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
