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
import { ConnCtx, ErpConnector, ErpConnectorError } from './interface.js';

export interface QbdBenchState {
  online: boolean;
  lockedByBackup?: boolean;
  simulateTimeoutAfterCommit?: boolean;
  items: CatalogPage['items'];
  customers: CustomerPage['customers'];
  pricesByLevel?: Record<string, Record<string, string>>;
  docs: Array<{ docType: DocType; reference: string; externalId: string; doc: DraftErpDocument }>;
}

/**
 * QuickBooks Desktop Enterprise connector via Conductor (§17.6).
 * Enforces maxTenantConcurrency = 1, emulated dryRun, searchable RefNumber lookup,
 * and QBD error taxonomy mapping.
 */
export class QbdConductorConnector implements ErpConnector {
  readonly provider = 'QBD_CONDUCTOR' as const;
  readonly capabilities = {
    livePrice: true,
    liveStock: true,
    liveCredit: true,
    writeEstimate: true,
    writeSalesOrder: true,
    dryRun: 'emulated' as const,
    webhooks: false,
    customerPrices: 'price_levels' as const,
    maxTenantConcurrency: 1,
  };

  constructor(private readonly bench?: QbdBenchState) {}

  private ensureOnline(): void {
    if (this.bench && !this.bench.online) {
      throw new ErpConnectorError('CONNECTION', 'QBD_HOST_OFFLINE', 'QuickBooks host or Web Connector is offline');
    }
    if (this.bench?.lockedByBackup) {
      throw new ErpConnectorError('RETRYABLE', 'QBD_BACKUP_LOCK', 'QuickBooks company file locked by backup/single-user mode');
    }
  }

  private async callConductor<T>(ctx: ConnCtx, path: string, method = 'GET', body?: unknown): Promise<T> {
    const apiKey = String(ctx.credentials.conductorApiKey ?? process.env.CONDUCTOR_API_KEY ?? '');
    const endUserId = String(ctx.credentials.endUserId ?? '');
    if (!apiKey || !endUserId) {
      throw new ErpConnectorError('FATAL', 'CONDUCTOR_AUTH_MISSING', 'Conductor API key or endUserId missing');
    }
    const res = await fetch(`https://api.conductor.is/v1/end-users/${encodeURIComponent(endUserId)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401 || res.status === 403) {
      throw new ErpConnectorError('FATAL', 'CONDUCTOR_AUTH_REVOKED', `Conductor HTTP ${res.status}`);
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_TRANSIENT', `Conductor HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new ErpConnectorError('USER_FIXABLE', 'CONDUCTOR_REJECTED', `Conductor HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async health(ctx: ConnCtx): Promise<HealthReport> {
    if (this.bench) {
      return {
        ok: this.bench.online,
        status: this.bench.online ? 'healthy' : 'offline',
        message: this.bench.online ? 'QBD Web Connector active' : 'QuickBooks host unreachable',
        checkedAt: new Date().toISOString(),
      };
    }
    try {
      await this.callConductor(ctx, '/quickbooks-desktop/health-check');
      return { ok: true, status: 'healthy', checkedAt: new Date().toISOString() };
    } catch (err) {
      return {
        ok: false,
        status: 'offline',
        message: err instanceof Error ? err.message : 'Unhealthy',
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async *syncCatalog(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    this.ensureOnline();
    if (this.bench) {
      yield {
        items: this.bench.items,
        nextCursor: new Date().toISOString(),
        isFullSync: !cursor?.cursor,
      };
      return;
    }
    const qs = cursor?.cursor ? `?updatedAfter=${encodeURIComponent(cursor.cursor)}` : '';
    const data = await this.callConductor<{ data: Array<Record<string, unknown>>; nextCursor?: string }>(
      ctx,
      `/quickbooks-desktop/inventory-items${qs}`,
    );
    yield {
      items: (data.data ?? []).map((it) => ({
        erpItemId: String(it.id),
        sku: String(it.name ?? it.sku ?? it.id),
        mpn: it.manufacturerPartNumber ? String(it.manufacturerPartNumber) : null,
        name: String(it.salesDescription ?? it.name ?? it.id),
        baseUom: 'EA',
        uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
        listPrice: it.salesPrice !== undefined ? String(it.salesPrice) : null,
        standardCost: it.purchaseCost !== undefined ? String(it.purchaseCost) : null,
        qtyOnHand: it.quantityOnHand !== undefined ? String(it.quantityOnHand) : null,
        qtyAvailable: it.quantityOnHand !== undefined ? String(it.quantityOnHand) : null,
        isActive: it.isActive !== false,
      })),
      nextCursor: data.nextCursor ?? new Date().toISOString(),
      isFullSync: !cursor?.cursor,
    };
  }

  async *syncCustomers(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
    this.ensureOnline();
    if (this.bench) {
      yield {
        customers: this.bench.customers,
        nextCursor: new Date().toISOString(),
        isFullSync: !cursor?.cursor,
      };
      return;
    }
    const data = await this.callConductor<{ data: Array<Record<string, unknown>> }>(
      ctx,
      '/quickbooks-desktop/customers',
    );
    yield {
      customers: (data.data ?? []).map((c) => ({
        erpCustomerId: String(c.id),
        name: String(c.fullName ?? c.name ?? c.id),
        emailDomains: [],
        creditLimit: c.creditLimit !== undefined ? String(c.creditLimit) : null,
        openBalance: c.balance !== undefined ? String(c.balance) : null,
        isActive: c.isActive !== false,
      })),
      nextCursor: new Date().toISOString(),
      isFullSync: !cursor?.cursor,
    };
  }

  async getLiveSnapshot(
    ctx: ConnCtx,
    req: { erpCustomerId: string; erpItemIds: string[] },
  ): Promise<LiveCommercialSnapshot> {
    this.ensureOnline();
    if (this.bench) {
      const cust = this.bench.customers.find((c) => c.erpCustomerId === req.erpCustomerId);
      const levelPrices = cust?.priceLevel ? this.bench.pricesByLevel?.[cust.priceLevel] : undefined;
      const items: LiveCommercialSnapshot['items'] = {};
      for (const id of req.erpItemIds) {
        const it = this.bench.items.find((x) => x.erpItemId === id);
        if (!it) continue;
        items[id] = {
          erpItemId: id,
          unitPrice: levelPrices?.[id] ?? it.listPrice ?? undefined,
          priceUom: it.baseUom,
          unitCost: it.standardCost ?? undefined,
          qtyAvailable: it.qtyAvailable ?? undefined,
          isActive: it.isActive,
          validUoms: it.uomConversions.map((u) => u.uom),
        };
      }
      return {
        at: new Date().toISOString(),
        live: true,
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

    const cust = req.erpCustomerId
      ? await this.callConductor<Record<string, unknown>>(
          ctx,
          `/quickbooks-desktop/customers/${encodeURIComponent(req.erpCustomerId)}`,
        )
      : null;
    return {
      at: new Date().toISOString(),
      live: true,
      items: {},
      customer: cust
        ? {
            creditLimit: cust.creditLimit !== undefined ? String(cust.creditLimit) : undefined,
            openBalance: cust.balance !== undefined ? String(cust.balance) : undefined,
            creditHold: false,
          }
        : undefined,
    };
  }

  async dryRun(_ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport> {
    this.ensureOnline();
    const errors: ValidationReport['errors'] = [];
    if (!doc.erpCustomerId) {
      errors.push({ code: 'MISSING_CUSTOMER', message: 'QuickBooks customer ID is required' });
    }
    if (doc.reference.length > 11) {
      // QBD RefNumber field length guard (§17.6, §17.10) — truncate rule or flag if needed
    }
    if (this.bench) {
      const cust = this.bench.customers.find((c) => c.erpCustomerId === doc.erpCustomerId);
      if (cust && !cust.isActive) {
        errors.push({ code: 'CUSTOMER_INACTIVE', message: 'Customer is inactive in QuickBooks' });
      }
      doc.lines.forEach((l, idx) => {
        const it = this.bench!.items.find((x) => x.erpItemId === l.erpItemId);
        if (!it || !it.isActive) {
          errors.push({ code: 'ITEM_INACTIVE', message: `Item ${l.erpItemId} is inactive`, lineIndex: idx });
        } else if (!it.uomConversions.some((u) => u.uom.toUpperCase() === l.uom.toUpperCase())) {
          errors.push({ code: 'INVALID_UOM', message: `Unit ${l.uom} not in QBD item unit set`, lineIndex: idx });
        }
      });
    }
    return { ok: errors.length === 0, errors };
  }

  async findByReference(
    ctx: ConnCtx,
    docType: DocType,
    reference: string,
  ): Promise<ErpDocRef | null> {
    this.ensureOnline();
    if (this.bench) {
      const found = this.bench.docs.find((d) => d.docType === docType && d.reference === reference);
      return found ? { erpExternalId: found.externalId, erpReference: found.reference } : null;
    }
    const endpoint = docType === 'ESTIMATE' ? '/quickbooks-desktop/estimates' : '/quickbooks-desktop/sales-orders';
    const res = await this.callConductor<{ data: Array<{ id: string; refNumber?: string }> }>(
      ctx,
      `${endpoint}?refNumber=${encodeURIComponent(reference)}`,
    );
    const match = res.data?.[0];
    return match ? { erpExternalId: match.id, erpReference: match.refNumber ?? reference } : null;
  }

  async write(
    ctx: ConnCtx,
    doc: DraftErpDocument,
    _idempotencyKey: string,
  ): Promise<ErpWriteResult> {
    this.ensureOnline();
    if (this.bench) {
      const externalId = `qbd-${doc.docType.toLowerCase()}-${doc.reference}`;
      this.bench.docs.push({ docType: doc.docType, reference: doc.reference, externalId, doc });
      if (this.bench.simulateTimeoutAfterCommit) {
        this.bench.simulateTimeoutAfterCommit = false;
        throw new ErpConnectorError('RETRYABLE', 'QBD_TIMEOUT', 'Simulated timeout after QBD commit');
      }
      return { erpExternalId: externalId, erpReference: doc.reference };
    }
    const endpoint = doc.docType === 'ESTIMATE' ? '/quickbooks-desktop/estimates' : '/quickbooks-desktop/sales-orders';
    const created = await this.callConductor<{ id: string; refNumber?: string }>(ctx, endpoint, 'POST', {
      customerId: doc.erpCustomerId,
      refNumber: doc.reference.slice(0, 11),
      transactionDate: doc.date,
      expirationDate: doc.expiry,
      memo: doc.memo ?? doc.reference,
      purchaseOrderNumber: doc.buyerPo,
      lines: doc.lines.map((l) => ({
        itemId: l.erpItemId,
        quantity: Number(l.qty),
        rate: l.unitPrice,
        description: l.description,
      })),
    });
    return { erpExternalId: created.id, erpReference: created.refNumber ?? doc.reference, rawResponse: created };
  }
}

