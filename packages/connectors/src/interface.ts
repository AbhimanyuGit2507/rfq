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
  ) {
    super(message);
    this.name = 'ErpConnectorError';
  }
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
  syncPriceRules?(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<PriceRulePage>;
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
  ): Promise<ErpDocRef | null>;
  write(
    ctx: ConnCtx,
    doc: DraftErpDocument,
    idempotencyKey: string,
  ): Promise<ErpWriteResult>;
  handleWebhook?(ctx: ConnCtx, payload: unknown): Promise<ChangeSet>;
}
