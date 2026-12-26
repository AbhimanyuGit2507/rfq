import {
  CatalogPage,
  ChangeSet,
  CustomerPage,
  DocType,
  DraftErpDocument,
  ErpDocRef,
  ErpDocumentAnswer,
  ErpDocumentQuery,
  ErpProvider,
  ErpWriteResult,
  HealthReport,
  LiveCommercialSnapshot,
  PriceRulePage,
  SyncCursor,
  ValidationReport,
  VendorPage,
} from '@cd/contracts';

export type ErpErrorClass = 'RETRYABLE' | 'USER_FIXABLE' | 'CONNECTION' | 'FATAL';

export class ErpConnectorError extends Error {
  constructor(
    public readonly errorClass: ErpErrorClass,
    public readonly code: string,
    message: string,
    options: { maybeCommitted?: boolean } = {},
  ) {
    super(message);
    this.name = 'ErpConnectorError';
    this.maybeCommitted = options.maybeCommitted ?? errorClass === 'RETRYABLE';
  }

  /** For a write: true when the ERP may have saved the document although the call failed. */
  readonly maybeCommitted: boolean;
}

/** Thrown by connectors that have no real client yet. They work only with an injected test bench. */
export function notImplemented(provider: ErpProvider): ErpConnectorError {
  return new ErpConnectorError('FATAL', 'NOT_IMPLEMENTED', `The ${provider} connection is not available yet`);
}

export interface ConnCtx {
  tenantId: string;
  credentials: Record<string, unknown>;
}

export interface ErpConnector {
  readonly provider: ErpProvider;
  readonly capabilities: {
    livePrice: boolean;
    liveStock: boolean;
    liveCredit: boolean;
    writeEstimate: boolean;
    writeSalesOrder: boolean;
    dryRun: 'native' | 'emulated';
    webhooks: boolean;
    customerPrices: 'per_item' | 'price_levels' | 'none';
    maxTenantConcurrency: number;
  };
  health(ctx: ConnCtx): Promise<HealthReport>;
  syncCatalog(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage>;
  syncCustomers(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage>;
  /** All price rules the ERP holds. They replace the ones read before. */
  syncPriceRules?(ctx: ConnCtx): AsyncIterable<PriceRulePage>;
  syncVendors?(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<VendorPage>;
  getLiveSnapshot(
    ctx: ConnCtx,
    req: { erpCustomerId: string; erpItemIds: string[] },
  ): Promise<LiveCommercialSnapshot>;
  dryRun(ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport>;
  findByReference(
    ctx: ConnCtx,
    docType: DocType,
    reference: string,
    /** Key passed to `write`; lets the connector reject a different document with the same number. */
    opts?: { idempotencyKey?: string },
  ): Promise<ErpDocRef | null>;
  write(
    ctx: ConnCtx,
    doc: DraftErpDocument,
    idempotencyKey: string,
  ): Promise<ErpWriteResult>;
  /** Items that can carry freight or lines that are not in the catalog. */
  listChargeItems?(ctx: ConnCtx): Promise<Array<{ erpItemId: string; name: string }>>;
  /**
   * Invoices, bills and orders (ADR-039). Throws USER_FIXABLE when the ERP does not have this kind or this
   * user may not see it.
   */
  readDocuments?(ctx: ConnCtx, query: ErpDocumentQuery): Promise<ErpDocumentAnswer>;
  handleWebhook?(ctx: ConnCtx, payload: unknown): Promise<ChangeSet>;
}
