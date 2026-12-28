import {
  CatalogPage,
  CustomerPage,
  DocType,
  DraftErpDocument,
  ErpDocRef,
  ErpDocumentAnswer,
  ErpDocumentQuery,
  ErpWriteResult,
  HealthReport,
  LiveCommercialSnapshot,
  LiveItem,
  PriceRulePage,
  SyncCursor,
  ValidationReport,
} from '@cd/contracts';
import { compareSaved } from './compare-saved.js';
import { ConductorClient, ConductorOptions } from './conductor-client.js';
import { applyPercent, decimalPlaces, multiply, subtract, trimZeros } from './exact-decimal.js';
import { FREE_MAIL } from './free-mail.js';
import { ConnCtx, ErpConnector, ErpConnectorError } from './interface.js';
import { readQbDocuments } from './qbd-documents.js';
import { ERP_REFERENCE_MAX_LENGTH, idempotencyGuid } from './reference.js';
import { ErpUnit, toErpUnits } from './uom.js';

export interface QbdBenchState {
  online: boolean;
  lockedByBackup?: boolean;
  simulateTimeoutAfterCommit?: boolean;
  /** QuickBooks saves the next document and then drops out, so the write cannot be checked. */
  offlineAfterCommit?: boolean;
  items: CatalogPage['items'];
  customers: CustomerPage['customers'];
  chargeItems?: Array<{ erpItemId: string; name: string }>;
  pricesByLevel?: Record<string, Record<string, string>>;
  docs: Array<{ docType: DocType; reference: string; externalId: string; doc: DraftErpDocument }>;
}

interface Ref {
  id: string | null;
  fullName: string | null;
}

/** Fields shared by Conductor's inventory, assembly, non-inventory, service and other-charge items. */
interface QbItem {
  id: string;
  name: string;
  fullName: string;
  sku?: string | null;
  salesDescription?: string | null;
  salesPrice?: string | null;
  purchaseCost?: string | null;
  averageCost?: string | null;
  quantityOnHand?: number | null;
  quantityOnSalesOrder?: number | null;
  unitOfMeasureSet?: Ref | null;
  salesOrPurchaseDetails?: { description: string | null; price: string | null } | null;
  salesAndPurchaseDetails?: {
    salesDescription: string | null;
    salesPrice: string | null;
    purchaseCost: string | null;
  } | null;
  isActive: boolean;
}

interface QbUomSet {
  name: string;
  baseUnit: { name: string; abbreviation: string | null };
  relatedUnits: Array<{ name: string; abbreviation: string | null; conversionRatio: string }>;
}

interface QbCustomer {
  id: string;
  name: string;
  fullName: string;
  email: string | null;
  balance: string | null;
  totalBalance: string | null;
  creditLimit: string | null;
  priceLevel: Ref | null;
  terms: Ref | null;
  isActive: boolean;
}

interface QbPriceLevel {
  name: string;
  priceLevelType: 'fixed_percentage' | 'per_item';
  fixedPercentage: string | null;
  isActive: boolean;
  perItemPriceLevels: Array<{ item: Ref; customPrice: string | null; customPricePercent: string | null }>;
}

interface QbTransaction {
  id: string;
  refNumber: string | null;
  externalId: string | null;
  customer?: { id: string | null } | null;
  currency?: { fullName: string | null } | null;
  exchangeRate?: number | null;
  lines?: Array<{ quantity?: number | null; amount?: string | null }>;
}

type CatalogItem = CatalogPage['items'][number];

/** Catalog item lists. An item's id says nothing about its type, so unknown ids are tried in this order. */
const CATALOG_LISTS = [
  ['inventory-items', 'inventory'],
  ['inventory-assembly-items', 'assembly'],
  ['non-inventory-items', 'non_inventory'],
  ['service-items', 'service'],
] as const;
const ITEM_LISTS: string[] = [...CATALOG_LISTS.map(([path]) => path), 'other-charge-items'];

const IDS_PER_REQUEST = 50;
const PAGE_SIZE = 150;
const CURSOR_OVERLAP_MS = 10 * 60_000;
const ADDRESS_LINE_MAX = 41;
const ADDRESS_LINES = 5;
const RATE_DECIMALS = 5;

/** Which list each item was last found in, so a snapshot does not search every list again. */
const itemTypeCache = new Map<string, string>();
const ITEM_TYPE_CACHE_MAX = 200_000;

function pathFor(docType: DocType): string {
  return docType === 'ESTIMATE' ? 'estimates' : 'sales-orders';
}

function isNotFound(err: unknown): boolean {
  return err instanceof ErpConnectorError && err.errorClass === 'USER_FIXABLE' && err.code === 'QBD_REQUEST_ERROR';
}

function chunks<T>(all: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size));
  return out;
}

function salesPriceOf(it: QbItem): string | null {
  return it.salesPrice ?? it.salesAndPurchaseDetails?.salesPrice ?? it.salesOrPurchaseDetails?.price ?? null;
}

function costOf(it: QbItem): string | null {
  return it.purchaseCost ?? it.salesAndPurchaseDetails?.purchaseCost ?? it.averageCost ?? null;
}

function availableOf(it: QbItem): string | null {
  if (it.quantityOnHand === null || it.quantityOnHand === undefined) return null;
  return subtract(String(it.quantityOnHand), String(it.quantityOnSalesOrder ?? 0));
}

/** Splits an address into QuickBooks lines, or returns null when it does not fit. */
function toAddressLines(raw: string): string[] | null {
  const lines: string[] = [];
  for (const part of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    let line = '';
    for (const word of part.split(/\s+/)) {
      if (word.length > ADDRESS_LINE_MAX) return null;
      const next = line ? `${line} ${word}` : word;
      if (next.length > ADDRESS_LINE_MAX) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
  }
  return lines.length <= ADDRESS_LINES ? lines : null;
}

/**
 * QuickBooks Desktop Enterprise through Conductor (§17.6). One request at a time
 * per company file. Prices, costs and stock are per base unit of the item's unit set.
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

  private readonly client: ConductorClient;
  private uomSets: Map<string, ErpUnit[]> | null = null;
  private readonly loadedItems = new Map<string, QbItem | null>();

  constructor(
    private readonly bench?: QbdBenchState,
    options: ConductorOptions = {},
  ) {
    this.client = new ConductorClient(options);
  }

  static clearItemTypeCache(): void {
    itemTypeCache.clear();
  }

  private ensureOnline(): void {
    if (this.bench && !this.bench.online) {
      throw new ErpConnectorError('CONNECTION', 'QBD_HOST_OFFLINE', 'QuickBooks host or Web Connector is offline');
    }
    if (this.bench?.lockedByBackup) {
      throw new ErpConnectorError('RETRYABLE', 'QBD_BACKUP_LOCK', 'QuickBooks company file locked by backup/single-user mode', {
        maybeCommitted: false,
      });
    }
  }

  /** Reports an unreachable QuickBooks as offline. Throws when the credentials are missing or refused. */
  async health(ctx: ConnCtx): Promise<HealthReport> {
    const checkedAt = new Date().toISOString();
    if (this.bench) {
      return {
        ok: this.bench.online,
        status: this.bench.online ? 'healthy' : 'offline',
        message: this.bench.online ? 'QBD Web Connector active' : 'QuickBooks host unreachable',
        checkedAt,
      };
    }
    try {
      await this.client.get(ctx, 'health-check');
      return { ok: true, status: 'healthy', message: 'QuickBooks Desktop is connected', checkedAt };
    } catch (err) {
      if (err instanceof ErpConnectorError && err.errorClass === 'FATAL') throw err;
      return { ok: false, status: 'offline', message: err instanceof Error ? err.message : 'Unreachable', checkedAt };
    }
  }

  async *syncCatalog(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    this.ensureOnline();
    const isFullSync = !cursor?.cursor;
    const nextCursor = syncStartCursor();
    if (this.bench) {
      yield { items: this.bench.items, nextCursor, isFullSync };
      return;
    }
    // Everything is read before the first page is handed over: a failure part way
    // through must not look like items that were deleted.
    const items: CatalogItem[] = [];
    for (const [path, itemType] of CATALOG_LISTS) {
      const rows = await this.client.listAll<QbItem>(ctx, path, {
        status: 'all',
        updatedAfter: cursor?.cursor ?? undefined,
      });
      for (const it of rows) {
        this.rememberType(ctx, it.id, path);
        items.push(await this.toCatalogItem(ctx, it, itemType));
      }
    }
    const pages = chunks(items, PAGE_SIZE);
    if (pages.length === 0) pages.push([]);
    for (const [i, page] of pages.entries()) {
      yield { items: page, nextCursor: i === pages.length - 1 ? nextCursor : null, isFullSync };
    }
  }

  async *syncCustomers(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
    this.ensureOnline();
    const isFullSync = !cursor?.cursor;
    const nextCursor = syncStartCursor();
    if (this.bench) {
      yield { customers: this.bench.customers, nextCursor, isFullSync };
      return;
    }
    const rows = await this.client.listAll<QbCustomer>(ctx, 'customers', {
      status: 'all',
      updatedAfter: cursor?.cursor ?? undefined,
    });
    const domainOf = (c: QbCustomer) => {
      const domain = c.email?.split('@')[1]?.trim().toLowerCase();
      return domain && !FREE_MAIL.has(domain) ? [domain] : [];
    };
    // A job is listed as a customer of its own, "Acme:Dock 4". A request from that address is one from Acme.
    const topOf = (c: QbCustomer) => (c.fullName ?? c.name).split(':')[0]!;
    const domains = new Map<string, Set<string>>();
    for (const c of rows) for (const d of domainOf(c)) domains.set(topOf(c), (domains.get(topOf(c)) ?? new Set()).add(d));
    const customers = rows.map((c) => {
      const name = c.fullName ?? c.name;
      return {
        erpCustomerId: c.id,
        name,
        emailDomains: name === topOf(c) ? [...(domains.get(name) ?? [])] : [],
        priceLevel: c.priceLevel?.fullName ?? null,
        terms: c.terms?.fullName ?? null,
        creditLimit: c.creditLimit,
        openBalance: c.totalBalance ?? c.balance,
        isActive: c.isActive,
      };
    });
    const pages = chunks(customers, PAGE_SIZE);
    if (pages.length === 0) pages.push([]);
    for (const [i, page] of pages.entries()) {
      yield { customers: page, nextCursor: i === pages.length - 1 ? nextCursor : null, isFullSync };
    }
  }

  /** Every price level, each time: QuickBooks has no way to ask for the changed ones only. */
  async *syncPriceRules(ctx: ConnCtx): AsyncIterable<PriceRulePage> {
    this.ensureOnline();
    const rule = (rulePayload: Record<string, unknown>, erpItemId?: string): PriceRulePage['rules'][number] => ({
      ruleType: 'PRICE_LEVEL',
      rulePayload,
      priority: 100,
      ...(erpItemId ? { erpItemId } : {}),
    });
    if (this.bench) {
      const rules = Object.entries(this.bench.pricesByLevel ?? {}).flatMap(([level, prices]) =>
        Object.entries(prices).map(([id, price]) => rule({ level, unit_price: price }, id)),
      );
      yield { rules, nextCursor: null };
      return;
    }
    const rules: PriceRulePage['rules'] = [];
    for (const l of await this.whole<QbPriceLevel>(ctx, 'price-levels')) {
      if (!l.isActive) continue;
      if (l.priceLevelType === 'fixed_percentage') {
        if (l.fixedPercentage !== null) rules.push(rule({ level: l.name, pct: l.fixedPercentage }));
        continue;
      }
      for (const p of l.perItemPriceLevels) {
        if (!p.item.id) continue;
        if (p.customPrice) rules.push(rule({ level: l.name, unit_price: p.customPrice }, p.item.id));
        else if (p.customPricePercent) rules.push(rule({ level: l.name, pct: p.customPricePercent }, p.item.id));
      }
    }
    yield { rules, nextCursor: null };
  }

  async readDocuments(ctx: ConnCtx, query: ErpDocumentQuery): Promise<ErpDocumentAnswer> {
    this.ensureOnline();
    if (this.bench) return { documents: [], removed: [] };
    return readQbDocuments(this.client, ctx, query);
  }

  async getLiveSnapshot(
    ctx: ConnCtx,
    req: { erpCustomerId: string; erpItemIds: string[] },
  ): Promise<LiveCommercialSnapshot> {
    this.ensureOnline();
    const at = new Date().toISOString();
    if (this.bench) return this.benchSnapshot(this.bench, req, at);

    const cust = req.erpCustomerId
      ? await this.client.get<QbCustomer>(ctx, `customers/${encodeURIComponent(req.erpCustomerId)}`)
      : null;
    const found = await this.loadItems(ctx, req.erpItemIds);
    const level = cust?.priceLevel?.id
      ? await this.client.get<QbPriceLevel>(ctx, `price-levels/${encodeURIComponent(cust.priceLevel.id)}`)
      : null;

    const items: LiveCommercialSnapshot['items'] = {};
    for (const id of new Set(req.erpItemIds)) {
      const it = found.get(id);
      if (!it) {
        items[id] = { erpItemId: id, isActive: false, validUoms: [] };
        continue;
      }
      const units = await this.unitsOf(ctx, it);
      items[id] = {
        erpItemId: id,
        ...priceForLevel(it, level),
        priceUom: units?.[0]?.code ?? 'EA',
        unitCost: costOf(it) ?? undefined,
        qtyAvailable: availableOf(it) ?? undefined,
        isActive: it.isActive,
        validUoms: units?.map((u) => u.code) ?? ['EA'],
      };
    }
    return {
      at,
      live: true,
      items,
      customer: cust
        ? {
            creditLimit: cust.creditLimit ?? undefined,
            openBalance: cust.totalBalance ?? cust.balance ?? undefined,
            // Conductor does not expose a credit hold; the caller adds the one kept in the app.
            creditHold: false,
          }
        : undefined,
    };
  }

  async dryRun(ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport> {
    this.ensureOnline();
    const errors: ValidationReport['errors'] = [];
    if (!doc.erpCustomerId) {
      errors.push({ code: 'MISSING_CUSTOMER', message: 'QuickBooks customer ID is required' });
    }
    if (doc.lines.length === 0) {
      errors.push({ code: 'NO_LINES', message: 'The document has no lines' });
    }
    if (this.bench) {
      this.benchDryRun(this.bench, doc, errors);
      return { ok: errors.length === 0, errors };
    }

    if (doc.reference.length > ERP_REFERENCE_MAX_LENGTH) {
      errors.push({ code: 'REFERENCE_TOO_LONG', message: `Reference ${doc.reference} is longer than ${ERP_REFERENCE_MAX_LENGTH} characters` });
    }
    if ((doc.buyerPo?.length ?? 0) > 25) {
      errors.push({ code: 'PO_NUMBER_TOO_LONG', message: `PO number ${doc.buyerPo} is longer than the 25 characters QuickBooks allows` });
    }
    if (doc.shipToRef && !toAddressLines(doc.shipToRef)) {
      errors.push({ code: 'SHIP_TO_TOO_LONG', message: 'The ship-to address does not fit in 5 lines of 41 characters' });
    }
    if (doc.erpCustomerId) {
      try {
        const cust = await this.client.get<QbCustomer>(ctx, `customers/${encodeURIComponent(doc.erpCustomerId)}`);
        if (!cust.isActive) errors.push({ code: 'CUSTOMER_INACTIVE', message: `${cust.fullName} is inactive in QuickBooks` });
      } catch (err) {
        if (!isNotFound(err)) throw err;
        errors.push({ code: 'CUSTOMER_NOT_FOUND', message: 'The customer does not exist in QuickBooks' });
      }
    }

    const found = await this.loadItems(ctx, itemIdsOf(doc));
    for (const [lineIndex, l] of doc.lines.entries()) {
      const it = found.get(l.erpItemId);
      if (!it) {
        errors.push({ code: 'ITEM_NOT_FOUND', message: `Line ${lineIndex + 1}: item ${l.erpItemId} does not exist in QuickBooks`, lineIndex });
        continue;
      }
      if (!it.isActive) {
        errors.push({ code: 'ITEM_INACTIVE', message: `Line ${lineIndex + 1}: ${it.fullName} is inactive in QuickBooks`, lineIndex });
      }
      const units = await this.unitsOf(ctx, it);
      const valid = units?.map((u) => u.code) ?? ['EA'];
      if (!valid.includes(l.uom.toUpperCase())) {
        errors.push({
          code: 'INVALID_UOM',
          message: `Line ${lineIndex + 1}: ${it.fullName} is not sold by ${l.uom} in QuickBooks (it has ${valid.join(', ')})`,
          lineIndex,
        });
      }
      if ((l.description?.length ?? 0) > 4095) {
        errors.push({ code: 'DESCRIPTION_TOO_LONG', message: `Line ${lineIndex + 1}: description is longer than 4095 characters`, lineIndex });
      }
    }
    if (doc.freight) {
      const it = found.get(doc.freight.erpItemId);
      if (!it?.isActive) {
        errors.push({ code: 'FREIGHT_ITEM_NOT_FOUND', message: 'The item set up for freight is missing or inactive in QuickBooks' });
      }
    }
    return { ok: errors.length === 0, errors };
  }

  async findByReference(
    ctx: ConnCtx,
    docType: DocType,
    reference: string,
    opts: { idempotencyKey?: string } = {},
  ): Promise<ErpDocRef | null> {
    this.ensureOnline();
    if (this.bench) {
      const found = this.bench.docs.find((d) => d.docType === docType && d.reference === reference);
      return found ? { erpExternalId: found.externalId, erpReference: found.reference } : null;
    }
    // `refNumbers` fails when nothing matches; the prefix filter returns an empty list instead.
    const rows = await this.client.listAll<QbTransaction>(ctx, pathFor(docType), { refNumberStartsWith: reference });
    const own = opts.idempotencyKey ? idempotencyGuid(opts.idempotencyKey) : null;
    const match = rows.find((r) => {
      if (r.refNumber !== reference) return false;
      const theirs = r.externalId?.replace(/[{}]/g, '').toLowerCase();
      return !own || !theirs || theirs === own;
    });
    return match ? { erpExternalId: match.id, erpReference: reference } : null;
  }

  async write(ctx: ConnCtx, doc: DraftErpDocument, idempotencyKey: string): Promise<ErpWriteResult> {
    this.ensureOnline();
    if (this.bench) {
      const externalId = `qbd-${doc.docType.toLowerCase()}-${doc.reference}`;
      this.bench.docs.push({ docType: doc.docType, reference: doc.reference, externalId, doc });
      if (this.bench.simulateTimeoutAfterCommit || this.bench.offlineAfterCommit) {
        if (this.bench.offlineAfterCommit) this.bench.online = false;
        this.bench.simulateTimeoutAfterCommit = false;
        this.bench.offlineAfterCommit = false;
        throw new ErpConnectorError('RETRYABLE', 'QBD_TIMEOUT', 'Simulated timeout after QBD commit');
      }
      return { erpExternalId: externalId, erpReference: doc.reference, mode: 'erp' };
    }

    const items = await this.loadItems(ctx, itemIdsOf(doc));
    const lines: Array<Record<string, unknown>> = [];
    for (const l of doc.lines) {
      const it = items.get(l.erpItemId);
      const units = it ? await this.unitsOf(ctx, it) : null;
      const unit = units?.find((u) => u.code === l.uom.toUpperCase());
      if (!it || (units && !unit)) {
        throw new ErpConnectorError('USER_FIXABLE', 'INVALID_LINE', `Item ${l.erpItemId} or its unit ${l.uom} is not in QuickBooks`);
      }
      lines.push({
        itemId: l.erpItemId,
        ...(l.description ? { description: l.description } : {}),
        quantity: Number(l.qty),
        ...(unit ? { unitOfMeasure: unit.erpName } : {}),
        // A rate holds 5 decimals. Beyond that, send the amount so the total stays the quoted one.
        ...(decimalPlaces(l.unitPrice) <= RATE_DECIMALS
          ? { rate: trimZeros(l.unitPrice) }
          : { amount: multiply(l.qty, l.unitPrice, 2) }),
      });
    }
    if (doc.freight) {
      lines.push({ itemId: doc.freight.erpItemId, description: 'Freight', amount: multiply(doc.freight.amount, '1', 2) });
    }

    const address = doc.shipToRef ? toAddressLines(doc.shipToRef) : null;
    const memo = [doc.memo, doc.expiry ? `Valid until ${doc.expiry}` : null].filter(Boolean).join(' | ').slice(0, 4095);
    const created = await this.submit(ctx, doc.docType, {
      customerId: doc.erpCustomerId,
      refNumber: doc.reference,
      // QuickBooks refuses a second transaction with the same externalId, so a repeat cannot duplicate.
      externalId: idempotencyGuid(idempotencyKey),
      transactionDate: doc.date,
      ...(memo ? { memo } : {}),
      ...(doc.buyerPo ? { purchaseOrderNumber: doc.buyerPo } : {}),
      ...(address?.length
        ? { shippingAddress: Object.fromEntries(address.map((line, i) => [`line${i + 1}`, line])) }
        : {}),
      lines,
    });
    // Conductor answers with the transaction as QuickBooks saved it.
    const sent = [
      ...doc.lines.map((l) => ({ qty: l.qty, money: multiply(l.qty, l.unitPrice, 2) })),
      ...(doc.freight ? [{ qty: null, money: multiply(doc.freight.amount, '1', 2) }] : []),
    ];
    const differences = created.lines
      ? compareSaved(
          sent,
          created.lines.map((l) => ({ qty: l.quantity ?? null, money: l.amount ?? null })),
          { sameCustomer: !created.customer?.id || created.customer.id === doc.erpCustomerId, moneyIs: 'comes to', within: 0.005 },
        )
      : ['QuickBooks did not send back the lines, so they could not be compared'];
    if (created.exchangeRate && created.exchangeRate !== 1) {
      differences.push(`It is in ${created.currency?.fullName ?? 'another currency'}, the currency of this customer in QuickBooks. The prices were agreed in your own currency`);
    }
    return { erpExternalId: created.id, erpReference: doc.reference, rawResponse: created, mode: 'erp', differences };
  }

  /** Creates the transaction. Exposed for `write` and its error handling tests. */
  async submit(ctx: ConnCtx, docType: DocType, body: Record<string, unknown>): Promise<QbTransaction> {
    const created = await this.client.post<QbTransaction>(ctx, pathFor(docType), body);
    if (!created.id) {
      throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BAD_RESPONSE', 'QuickBooks did not return a document ID');
    }
    return created;
  }

  async listChargeItems(ctx: ConnCtx): Promise<Array<{ erpItemId: string; name: string }>> {
    this.ensureOnline();
    if (this.bench) return this.bench.chargeItems ?? [];
    const out: Array<{ erpItemId: string; name: string }> = [];
    for (const path of ['other-charge-items', 'service-items']) {
      for (const it of await this.client.listAll<QbItem>(ctx, path, { status: 'active' })) {
        this.rememberType(ctx, it.id, path);
        out.push({ erpItemId: it.id, name: it.fullName });
      }
    }
    return out;
  }

  private rememberType(ctx: ConnCtx, id: string, path: string): void {
    if (itemTypeCache.size >= ITEM_TYPE_CACHE_MAX) itemTypeCache.clear();
    itemTypeCache.set(`${String(ctx.credentials.endUserId)}|${id}`, path);
  }

  /** Items by id, whatever their type. An id that is in no list maps to null. */
  private async loadItems(ctx: ConnCtx, ids: string[]): Promise<Map<string, QbItem | null>> {
    let missing = [...new Set(ids)].filter((id) => id && !this.loadedItems.has(id));
    const byList = new Map<string, string[]>();
    for (const id of missing) {
      const path = itemTypeCache.get(`${String(ctx.credentials.endUserId)}|${id}`);
      if (path) byList.set(path, [...(byList.get(path) ?? []), id]);
    }
    const take = async (path: string, wanted: string[]) => {
      for (const group of chunks(wanted, IDS_PER_REQUEST)) {
        for (const it of await this.findIn(ctx, path, group)) {
          this.loadedItems.set(it.id, it);
          this.rememberType(ctx, it.id, path);
        }
      }
    };
    for (const [path, known] of byList) await take(path, known);
    for (const path of ITEM_LISTS) {
      missing = missing.filter((id) => !this.loadedItems.has(id));
      if (missing.length === 0) break;
      await take(path, missing);
    }
    for (const id of missing) if (!this.loadedItems.has(id)) this.loadedItems.set(id, null);
    return this.loadedItems;
  }

  /** QuickBooks fails a whole id list when one id is unknown, so a failed list is split until the rest is found. */
  private async findIn(ctx: ConnCtx, path: string, ids: string[]): Promise<QbItem[]> {
    try {
      return await this.client.listAll<QbItem>(ctx, path, { ids });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (ids.length === 1) return [];
      const half = Math.ceil(ids.length / 2);
      return [
        ...(await this.findIn(ctx, path, ids.slice(0, half))),
        ...(await this.findIn(ctx, path, ids.slice(half))),
      ];
    }
  }

  /** A list that has no pages. A `limit` would cut it off without saying so, so none is sent. */
  private async whole<T>(ctx: ConnCtx, path: string): Promise<T[]> {
    const res = await this.client.get<{ data?: T[] }>(ctx, path, { status: 'all' });
    if (!Array.isArray(res.data)) throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BAD_RESPONSE', `QuickBooks list ${path} came back without data`);
    return res.data;
  }

  /** The item's units, base unit first, or null when the item has no unit set in QuickBooks. */
  private async unitsOf(ctx: ConnCtx, it: QbItem): Promise<ErpUnit[] | null> {
    const setName = it.unitOfMeasureSet?.fullName;
    if (!setName) return null;
    if (!this.uomSets) {
      const sets = await this.whole<QbUomSet>(ctx, 'unit-of-measure-sets');
      this.uomSets = new Map(sets.map((s) => [s.name.toLowerCase(), toErpUnits(s)]));
    }
    const units = this.uomSets.get(setName.toLowerCase());
    if (!units) {
      throw new ErpConnectorError('USER_FIXABLE', 'UOM_SET_MISSING', `Unit of measure set "${setName}" of ${it.fullName} was not found in QuickBooks`);
    }
    return units;
  }

  private async toCatalogItem(ctx: ConnCtx, it: QbItem, itemType: CatalogItem['itemType']): Promise<CatalogItem> {
    const units = await this.unitsOf(ctx, it);
    const description =
      it.salesDescription ?? it.salesAndPurchaseDetails?.salesDescription ?? it.salesOrPurchaseDetails?.description;
    return {
      erpItemId: it.id,
      sku: it.name,
      fullName: it.fullName,
      mpn: it.sku || null,
      itemType,
      name: description || it.name,
      description: description ?? null,
      baseUom: units?.[0]?.code ?? 'EA',
      uomConversions: units?.map((u) => ({ uom: u.code, factor: u.factor, sellable: true })) ?? [
        { uom: 'EA', factor: '1', sellable: true },
      ],
      listPrice: salesPriceOf(it),
      standardCost: costOf(it),
      qtyOnHand: it.quantityOnHand === null || it.quantityOnHand === undefined ? null : String(it.quantityOnHand),
      qtyAvailable: availableOf(it),
      isActive: it.isActive,
    };
  }

  private benchSnapshot(
    bench: QbdBenchState,
    req: { erpCustomerId: string; erpItemIds: string[] },
    at: string,
  ): LiveCommercialSnapshot {
    const cust = bench.customers.find((c) => c.erpCustomerId === req.erpCustomerId);
    const levelPrices = cust?.priceLevel ? bench.pricesByLevel?.[cust.priceLevel] : undefined;
    const items: LiveCommercialSnapshot['items'] = {};
    for (const id of req.erpItemIds) {
      const it = bench.items.find((x) => x.erpItemId === id);
      items[id] = it
        ? {
            erpItemId: id,
            unitPrice: levelPrices?.[id] ?? it.listPrice ?? undefined,
            priceKind: levelPrices?.[id] ? 'contract' : 'standard',
            priceUom: it.baseUom,
            unitCost: it.standardCost ?? undefined,
            qtyAvailable: it.qtyAvailable ?? undefined,
            isActive: it.isActive,
            validUoms: it.uomConversions.map((u) => u.uom),
          }
        : { erpItemId: id, isActive: false, validUoms: [] };
    }
    return {
      at,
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

  private benchDryRun(bench: QbdBenchState, doc: DraftErpDocument, errors: ValidationReport['errors']): void {
    const cust = bench.customers.find((c) => c.erpCustomerId === doc.erpCustomerId);
    if (cust && !cust.isActive) {
      errors.push({ code: 'CUSTOMER_INACTIVE', message: 'Customer is inactive in QuickBooks' });
    }
    const charges = new Set((bench.chargeItems ?? []).map((c) => c.erpItemId));
    doc.lines.forEach((l, lineIndex) => {
      if (charges.has(l.erpItemId)) return;
      const it = bench.items.find((x) => x.erpItemId === l.erpItemId);
      if (!it?.isActive) {
        errors.push({ code: 'ITEM_INACTIVE', message: `Item ${l.erpItemId} is inactive`, lineIndex });
      } else if (!it.uomConversions.some((u) => u.uom.toUpperCase() === l.uom.toUpperCase())) {
        errors.push({ code: 'INVALID_UOM', message: `Unit ${l.uom} not in QBD item unit set`, lineIndex });
      }
    });
    if (doc.freight && !charges.has(doc.freight.erpItemId)) {
      errors.push({ code: 'FREIGHT_ITEM_NOT_FOUND', message: 'The item set up for freight is missing or inactive in QuickBooks' });
    }
  }
}

/** Taken before the first read and moved back a little, so a change made during a sync is read again next time. */
function syncStartCursor(): string {
  return new Date(Date.now() - CURSOR_OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function itemIdsOf(doc: DraftErpDocument): string[] {
  return [...doc.lines.map((l) => l.erpItemId), ...(doc.freight ? [doc.freight.erpItemId] : [])];
}

/** Base-unit sales price after the customer's price level, and whether that level set it. */
function priceForLevel(it: QbItem, level: QbPriceLevel | null): Pick<LiveItem, 'unitPrice' | 'priceKind'> {
  const standard = salesPriceOf(it);
  const own = level?.isActive ? level.perItemPriceLevels?.find((p) => p.item.id === it.id) : undefined;
  const percent = !level?.isActive ? null : level.priceLevelType === 'fixed_percentage' ? level.fixedPercentage : own?.customPricePercent;
  if (level?.isActive && level.priceLevelType !== 'fixed_percentage' && own?.customPrice) return { unitPrice: own.customPrice, priceKind: 'contract' };
  if (percent && standard !== null) return { unitPrice: applyPercent(standard, percent), priceKind: 'contract' };
  return { unitPrice: standard ?? undefined, priceKind: 'standard' };
}
