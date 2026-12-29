import { Prisma } from '@prisma/client';
import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  AcumaticaConnector,
  BcOnlineConnector,
  CsvConnector,
  ErpConnector,
  ErpConnectorError,
  IntuitBenchState,
  IntuitConnector,
  NetSuiteConnector,
  OdooConnector,
  QbdBenchState,
  QbdConductorConnector,
  buildErpReference,
} from '@cd/connectors';
import {
  CatalogPage,
  CustomerPage,
  DocType,
  ErpDocumentAnswer,
  ErpDocumentQuery,
  ErpProvider,
  LiveCommercialSnapshot,
  PriceRulePage,
  RulePayloadByType,
  type DraftErpDocument,
  type NoticePayload,
} from '@cd/contracts';
import { DEFAULT_PACK, loadDefaultPack } from '@cd/vertical-packs';
import { getConfig } from '../../common/config.js';
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { removeExample } from '../workspace/example.js';
import { quoteWritten } from '../orders/acceptance.js';
import { logJson } from '../../common/logger.js';
import { AuditService } from '../audit/audit.service.js';
import { EmbeddingService, formatPgVector } from '../catalog/embedding.service.js';
import { MeaningService } from '../catalog/meaning.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { mergeSpecs, normId } from '../catalog/normalise.js';
import { EventsGateway } from '../events/events.gateway.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { BuiltDocument, ErpChargeMapping } from './erp-document.js';
import { documentFromQuote } from './quote-document.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { ErpLock, withAnyLock } from './erp-lock.js';

const LOCK_TTL_MS = 60_000;
/** How long an offline ERP is left alone before a quote refresh tries it again. */
const OFFLINE_RETRY_MS = 60_000;
const STORE_AT_ONCE = 500;
const WRITE_ATTEMPTS = 3;
const WRITE_BUDGET_MS = 120_000;

/** What a document builder is told about where the document goes. */
export interface DocumentTarget {
  mapping: ErpChargeMapping;
  needsErpItems: boolean;
}

export interface DocumentSource extends BuiltDocument {
  quotationId: string;
  version: number;
}

export type SyncEntity = 'catalog' | 'customers' | 'price_rules';
interface SyncParams {
  tenantId: string;
  entity: SyncEntity;
  mode?: 'full' | 'delta';
}
const SYNC_WAIT_MS = 20_000;
/** A person is waiting for this one. */
const ERP_WAIT_MS = 5_000;

export const isErpBusy = (err: unknown) => err instanceof AppError && err.code === 'RATE_LIMITED';

export type ActiveConnection = NonNullable<Awaited<ReturnType<ErpService['getActiveConnection']>>>;

/** The API error for a failed connector call. */
function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ErpConnectorError) {
    if (err.code === 'NOT_IMPLEMENTED') {
      return new AppError('VALIDATION_FAILED', err.message, HttpStatus.NOT_IMPLEMENTED, { reason: err.code });
    }
    if (err.errorClass === 'USER_FIXABLE') {
      return new AppError('ERP_VALIDATION_FAILED', err.message, HttpStatus.BAD_REQUEST, { reason: err.code });
    }
    return new AppError('ERP_UNAVAILABLE', err.message, HttpStatus.BAD_GATEWAY, { reason: err.code });
  }
  return new AppError('ERP_UNAVAILABLE', 'The accounting system could not be reached', HttpStatus.BAD_GATEWAY);
}

// Other modules may not import the connectors package, so the reference format is passed on from here.
export { buildOrderErpReference } from '@cd/connectors';

@Injectable()
export class ErpService {
  // Per-tenant simulated bench stores for local dev & CI integration tests
  private readonly benchStores = new Map<string, QbdBenchState & IntuitBenchState>();

  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly embeddings: EmbeddingService,
    private readonly meanings: MeaningService,
    private readonly catalog: CatalogService,
    @InjectQueue(QUEUES.ERP_SYNC) private readonly syncQueue: Queue,
  ) {}

  setBenchState(tenantId: string, bench: QbdBenchState & IntuitBenchState): void {
    this.benchStores.set(tenantId, bench);
  }

  getConnector(provider: ErpProvider, tenantId?: string): ErpConnector {
    const bench = tenantId ? this.benchStores.get(tenantId) : undefined;
    switch (provider) {
      case 'QBD_CONDUCTOR':
        return new QbdConductorConnector(bench);
      case 'INTUIT':
        return new IntuitConnector(bench);
      case 'NETSUITE':
        return new NetSuiteConnector(bench);
      case 'ODOO':
        return new OdooConnector({ allowPrivateHosts: getConfig().ERP_ALLOW_PRIVATE_HOSTS });
      case 'ACUMATICA':
        return new AcumaticaConnector(bench);
      case 'BC_ONLINE':
        return new BcOnlineConnector(bench);
      default:
        return new CsvConnector();
    }
  }

  /** One thing at a time in a distributor's ERP, except price checks: as many of those as the ERP allows. */
  private async withErpLock<T>(
    tenantId: string,
    fn: (lock: ErpLock) => Promise<T>,
    read?: { atOnce: number },
  ): Promise<T> {
    const key = `cd:erp:${tenantId}`;
    // The key that writes and updates need comes last, so price checks leave it free while they can.
    const extra = Array.from({ length: (read?.atOnce ?? 1) - 1 }, (_, i) => `${key}:${i + 2}`);
    const res = await withAnyLock(this.redis.getClient(), [...extra, key], LOCK_TTL_MS, ERP_WAIT_MS, fn);
    if (!res.busy) return res.value;
    throw new AppError('RATE_LIMITED', 'An update from the ERP is running. Try again in a minute.', HttpStatus.TOO_MANY_REQUESTS);
  }

  async connectProvider(params: {
    tenantId: string;
    userId: string;
    provider: ErpProvider;
    credentials: Record<string, unknown>;
    externalKey?: string;
  }) {
    const cfg = getConfig();
    const enc = encryptAesGcm(JSON.stringify(params.credentials), cfg.TOKEN_ENCRYPTION_KEY);
    const conn = this.getConnector(params.provider, params.tenantId);

    // Nothing is saved as connected until the ERP has answered
    const report = await conn
      .health({ tenantId: params.tenantId, credentials: params.credentials })
      .catch((err: unknown) => {
        if (err instanceof ErpConnectorError && /_AUTH_/.test(err.code)) {
          throw new AppError('VALIDATION_FAILED', err.message, HttpStatus.BAD_REQUEST, { reason: err.code });
        }
        throw toAppError(err);
      });
    if (!report.ok) {
      throw new AppError('ERP_UNAVAILABLE', `Not connected: ${report.message ?? 'the ERP did not answer'}`, HttpStatus.BAD_GATEWAY);
    }

    const encBytes = Uint8Array.from(enc);
    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const key = { tenant_id_provider: { tenant_id: params.tenantId, provider: params.provider } };
      const before = await tx.erpConnection.findUnique({ where: key });
      const isSameBooks = before && accountOf(this.decryptCreds(before.credentials_enc)) === accountOf(params.credentials);
      const row = await tx.erpConnection.upsert({
        where: key,
        create: {
          tenant_id: params.tenantId,
          provider: params.provider,
          status: 'connected',
          external_ids: params.externalKey ? { externalKey: params.externalKey } : {},
          credentials_enc: encBytes,
          capabilities: conn.capabilities as object,
          max_concurrency: conn.capabilities.maxTenantConcurrency,
          health: report as unknown as object,
          last_health_at: new Date(),
        },
        update: {
          status: 'connected',
          health: report as unknown as object,
          last_health_at: new Date(),
          credentials_enc: encBytes,
          capabilities: conn.capabilities as object,
          max_concurrency: conn.capabilities.maxTenantConcurrency,
          // The items chosen for freight and other charges are items of the books connected before.
          ...(isSameBooks ? {} : { external_ids: params.externalKey ? { externalKey: params.externalKey } : {}, check_report: Prisma.DbNull }),
          updated_at: new Date(),
        },
      });
      // Reading "what changed since" only works on records that are already here under this ERP's ids.
      await tx.syncCursor.deleteMany({ where: { connection_id: row.id } });
      if (!isSameBooks || before.status === 'disconnected') {
        await tx.customerPriceRule.deleteMany({ where: { source: 'ERP_IMPORT', rule_type: 'PRICE_LEVEL' } });
      }
      if (!isSameBooks) {
        // The invoices and bills of other books, and what was found in them.
        await tx.erpDocument.deleteMany();
        await tx.moneyFinding.deleteMany();
      }
      // A tenant works against one ERP at a time
      await tx.erpConnection.updateMany({ where: { id: { not: row.id } }, data: { status: 'disconnected' } });
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'erp.connect',
        entity: 'erp_connection',
        entityId: row.id,
        after: { provider: params.provider },
      });
      return row;
    });

    if (params.externalKey) {
      await this.platform.registerExternalRoute(params.provider.toLowerCase(), params.externalKey, params.tenantId);
    }

    await this.syncSoon(params.tenantId);
    return { id: saved.id, provider: saved.provider, status: saved.status, capabilities: saved.capabilities };
  }

  /** Asks for a sync of whatever is due. A tenant has at most one waiting or running. */
  async syncSoon(tenantId: string): Promise<void> {
    await this.syncQueue.add(
      'erp.sync.tenant',
      { tenantId },
      { jobId: `erp-sync-${tenantId}`, removeOnComplete: true, removeOnFail: true },
    );
  }

  /** True when prices can be read from this ERP ahead of time. */
  canSyncPrices(provider: string, tenantId: string): boolean {
    return Boolean(this.getConnector(provider as ErpProvider, tenantId).syncPriceRules);
  }

  /** True when this ERP lets the app read invoices, bills and orders. */
  canReadDocuments(provider: string, tenantId: string): boolean {
    return Boolean(this.getConnector(provider as ErpProvider, tenantId).readDocuments);
  }

  /** How many things the ERP answers at once. */
  answersAtOnce(provider: string, tenantId: string): number {
    return this.getConnector(provider as ErpProvider, tenantId).capabilities.maxTenantConcurrency;
  }

  /** Reads invoices, bills or orders, one question at a time, with the ERP to itself only for that long. */
  documentReader(tenantId: string, conn: ActiveConnection): (query: ErpDocumentQuery) => Promise<ErpDocumentAnswer> {
    const connector = this.getConnector(conn.provider as ErpProvider, tenantId);
    const ctx = { tenantId, credentials: this.decryptCreds(conn.credentials_enc) };
    return async (query) => {
      const answer = await this.withErpLock(tenantId, () => this.tracked(tenantId, conn, () => connector.readDocuments!(ctx, query)), {
        atOnce: connector.capabilities.maxTenantConcurrency,
      });
      await this.assertSameBooks(tenantId, conn);
      return answer;
    };
  }

  /** Someone may have connected another database while this one was being read. */
  private async assertSameBooks(tenantId: string, conn: ActiveConnection): Promise<void> {
    const now = await this.getActiveConnection(tenantId);
    const isSame = now?.id === conn.id && Buffer.from(now.credentials_enc ?? []).equals(Buffer.from(conn.credentials_enc ?? []));
    if (!isSame) throw new AppError('INVALID_TRANSITION', 'The ERP connection was changed during this update', HttpStatus.CONFLICT);
  }

  /** The tenant's ERP, also while it is offline. Only a disconnected ERP is not theirs any more. */
  async getActiveConnection(tenantId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      return tx.erpConnection.findFirst({
        where: { status: { not: 'disconnected' } },
        orderBy: { updated_at: 'desc' },
      });
    });
  }

  private async recordHealth(tenantId: string, conn: ActiveConnection, ok: boolean, health: object): Promise<void> {
    await this.tenancy.withTenant(tenantId, (tx) =>
      // Not when it was disconnected, or connected with another key, while the ERP was being asked.
      tx.erpConnection.updateMany({
        where: { id: conn.id, status: { not: 'disconnected' }, credentials_enc: conn.credentials_enc },
        data: { status: ok ? 'connected' : 'offline', health, last_health_at: new Date() },
      }),
    );
  }

  /** Stops using the ERP. Its secret is deleted; which books they were is kept, so that connecting them again goes on where this ends. */
  async disconnect(tenantId: string, userId: string): Promise<void> {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const row = await tx.erpConnection.findFirst({ where: { status: { not: 'disconnected' } }, orderBy: { updated_at: 'desc' } });
      if (!row) throw new AppError('NOT_FOUND', 'No ERP is connected', HttpStatus.NOT_FOUND);
      const { url, database, endUserId } = this.decryptCreds(row.credentials_enc);
      const books = encryptAesGcm(JSON.stringify({ url, database, endUserId }), getConfig().TOKEN_ENCRYPTION_KEY);
      await tx.erpConnection.update({ where: { id: row.id }, data: { status: 'disconnected', credentials_enc: Uint8Array.from(books), health: {}, updated_at: new Date() } });
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'erp.disconnect', entity: 'erp_connection', entityId: row.id, before: { provider: row.provider } });
    });
  }

  /** The ERP turned the key away. That does not mend itself, so the admins hear of it, once a day at most. */
  private async tellRefused(tenantId: string, provider: string, reason: string): Promise<void> {
    await this.tenancy.withTenant(tenantId, (tx) => tellAdmins(tx, tenantId, { kind: 'erp.refused', since: new Date(Date.now() - 24 * 3_600_000), payload: { erp: erpName(provider), reason } }));
  }

  /** Runs a connector call and keeps the connection's status true to what happened. */
  private async tracked<T>(tenantId: string, conn: ActiveConnection, call: () => Promise<T>): Promise<T> {
    try {
      const value = await call();
      if (conn.status !== 'connected') {
        await this.recordHealth(tenantId, conn, true, { ok: true, status: 'healthy', checkedAt: new Date().toISOString() });
        conn.status = 'connected';
      }
      return value;
    } catch (err) {
      if (err instanceof ErpConnectorError && (err.errorClass === 'CONNECTION' || err.errorClass === 'FATAL')) {
        if (err.errorClass === 'FATAL') await this.tellRefused(tenantId, conn.provider, err.message);
        await this.recordHealth(tenantId, conn, false, {
          ok: false,
          status: 'offline',
          message: err.message,
          checkedAt: new Date().toISOString(),
        });
        conn.status = 'offline';
      }
      throw err;
    }
  }

  private decryptCreds(blob: Buffer | Uint8Array | null): Record<string, unknown> {
    if (!blob) return {};
    const cfg = getConfig();
    return JSON.parse(
      decryptAesGcm(blob, cfg.TOKEN_ENCRYPTION_KEY, cfg.TOKEN_ENCRYPTION_KEY_PREVIOUS),
    ) as Record<string, unknown>;
  }

  async checkHealth(tenantId: string) {
    const connRow = await this.getActiveConnection(tenantId);
    if (!connRow) {
      const report = await this.getConnector('CSV').health({ tenantId, credentials: {} });
      return { provider: 'CSV', ...report };
    }
    const report = await this.getConnector(connRow.provider as ErpProvider, tenantId)
      .health({ tenantId, credentials: this.decryptCreds(connRow.credentials_enc) })
      .catch(async (err: unknown) => {
        if (err instanceof ErpConnectorError && err.errorClass === 'FATAL') await this.tellRefused(tenantId, connRow.provider, err.message);
        return {
          ok: false,
          status: 'offline' as const,
          message: err instanceof Error ? err.message : 'The ERP could not be reached',
          checkedAt: new Date().toISOString(),
        };
      });
    await this.recordHealth(tenantId, connRow, report.ok, report);
    return { provider: connRow.provider, ...report };
  }

  /** Live prices, stock and credit. `live: false` with no items when the ERP cannot answer. */
  async fetchLiveSnapshot(
    tenantId: string,
    erpCustomerId: string | null,
    erpItemIds: string[],
    /** Throws when the ERP is busy with something else, for work that can come back later. */
    orBusy = false,
  ): Promise<LiveCommercialSnapshot> {
    const connRow = await this.getActiveConnection(tenantId);
    const unchecked = Boolean(connRow && connRow.provider !== 'CSV');
    const notLive = (): LiveCommercialSnapshot => ({ at: new Date().toISOString(), live: false, ...(unchecked ? { unchecked } : {}), items: {} });
    if (!connRow || connRow.provider === 'CSV') return notLive();
    const lastSeen = connRow.last_health_at?.getTime() ?? 0;
    if (connRow.status === 'offline' && Date.now() - lastSeen < OFFLINE_RETRY_MS) return notLive();

    const connector = this.getConnector(connRow.provider as ErpProvider, tenantId);
    let snap: LiveCommercialSnapshot;
    try {
      snap = await this.withErpLock(tenantId, () =>
        this.tracked(tenantId, connRow, () =>
          connector.getLiveSnapshot(
            { tenantId, credentials: this.decryptCreds(connRow.credentials_enc) },
            { erpCustomerId: erpCustomerId ?? '', erpItemIds },
          ),
        ),
        { atOnce: connector.capabilities.maxTenantConcurrency },
      );
    } catch (err) {
      if (orBusy && isErpBusy(err)) throw err;
      logJson('warn', 'ERP snapshot failed; quoting from the local catalog', {
        tenantId,
        provider: connRow.provider,
        err: err instanceof Error ? err.message : String(err),
      });
      return notLive();
    }
    // An answer without a single requested item is not a live price check
    if (erpItemIds.length > 0 && Object.keys(snap.items).length === 0) return notLive();

    const hold = snap.customer;
    await this.tenancy.withTenant(tenantId, async (tx) => {
      if (hold && erpCustomerId) {
        // Not every ERP reports a credit hold; one recorded here still counts
        const local = await tx.customer.findUnique({
          where: { tenant_id_erp_customer_id: { tenant_id: tenantId, erp_customer_id: erpCustomerId } },
          select: { credit_hold_cache: true },
        });
        hold.creditHold = hold.creditHold || Boolean(local?.credit_hold_cache);
      }
      if (connRow.provider === 'INTUIT') {
        const period = new Date().toISOString().slice(0, 7);
        await tx.$executeRaw`
          INSERT INTO public.usage_meters (tenant_id, period, metric, value)
          VALUES (${tenantId}::uuid, ${period}, 'erp_reads', 2)
          ON CONFLICT (tenant_id, period, metric)
          DO UPDATE SET value = public.usage_meters.value + 2, updated_at = now()
        `;
      }
    });
    return snap;
  }

  /** ERP items an admin can choose for freight and non-catalog lines, and the current choice. */
  async getChargeMapping(tenantId: string) {
    const connRow = await this.requireConnection(tenantId);
    const connector = this.getConnector(connRow.provider as ErpProvider, tenantId);
    const ctx = { tenantId, credentials: this.decryptCreds(connRow.credentials_enc) };
    const candidates = connector.listChargeItems
      ? await this.withErpLock(tenantId, () => this.tracked(tenantId, connRow, () => connector.listChargeItems!(ctx))).catch(
          (err: unknown) => {
            throw toAppError(err);
          },
        )
      : [];
    return { mapping: this.mappingOf(connRow), candidates };
  }

  async setChargeMapping(tenantId: string, userId: string, mapping: ErpChargeMapping) {
    const { candidates } = await this.getChargeMapping(tenantId);
    for (const id of [mapping.freightItemId, mapping.miscItemId]) {
      if (id && !candidates.some((c) => c.erpItemId === id)) {
        throw new AppError('VALIDATION_FAILED', `ERP item ${id} is not a charge or service item`, HttpStatus.BAD_REQUEST);
      }
    }
    const connRow = await this.requireConnection(tenantId);
    const next = { ...(connRow.external_ids as object), ...mapping };
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.erpConnection.update({ where: { id: connRow.id }, data: { external_ids: next } });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'erp.charge_mapping',
        entity: 'erp_connection',
        entityId: connRow.id,
        after: mapping,
      });
    });
    return { mapping: this.mappingOf({ external_ids: next }) };
  }

  private mappingOf(conn: { external_ids: unknown }): ErpChargeMapping {
    const ids = (conn.external_ids ?? {}) as ErpChargeMapping;
    return { freightItemId: ids.freightItemId ?? null, miscItemId: ids.miscItemId ?? null };
  }

  private async requireConnection(tenantId: string): Promise<ActiveConnection> {
    const connRow = await this.getActiveConnection(tenantId);
    if (!connRow) {
      throw new AppError('NOT_FOUND', 'No active ERP connection configured', HttpStatus.NOT_FOUND);
    }
    return connRow;
  }

  /** One sync at a time per tenant, saving included: two at once would each add the same new items. */
  async syncEntity(params: SyncParams) {
    const key = `cd:erp-sync:${params.tenantId}`;
    const res = await withAnyLock(this.redis.getClient(), [key], LOCK_TTL_MS, SYNC_WAIT_MS, () => this.runSync(params));
    if (!res.busy) return res.value;
    throw new AppError('RATE_LIMITED', 'An update from the ERP is already running. Try again in a few minutes.', HttpStatus.TOO_MANY_REQUESTS);
  }

  private async runSync(params: SyncParams) {
    const connRow = await this.requireConnection(params.tenantId);
    const connector = this.getConnector(connRow.provider as ErpProvider, params.tenantId);
    const creds = this.decryptCreds(connRow.credentials_enc);

    if (params.entity === 'price_rules' && !connector.syncPriceRules) {
      throw new AppError('VALIDATION_FAILED', 'Prices cannot be read from this ERP', HttpStatus.NOT_IMPLEMENTED);
    }

    const cursorKey = { tenant_id: params.tenantId, connection_id: connRow.id, entity: params.entity };
    const cursorRow = await this.tenancy.withTenant(params.tenantId, (tx) =>
      tx.syncCursor.findUnique({ where: { tenant_id_connection_id_entity: cursorKey } }),
    );
    const cursor = params.mode === 'full' || !cursorRow?.cursor ? null : { entity: params.entity, cursor: cursorRow.cursor };

    const runId = crypto.randomUUID();
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await tx.syncRun.create({
        data: {
          id: runId,
          tenant_id: params.tenantId,
          connection_id: connRow.id,
          entity: params.entity,
          mode: cursor ? 'delta' : 'full',
          status: 'running',
        },
      });
    });

    let upserted = 0;
    try {
      const ctx = { tenantId: params.tenantId, credentials: creds };

      // Every page is read before anything is stored: a sync that fails half way must not
      // move the cursor or make the unread part look deleted.
      const drain = <P>(pages: AsyncIterable<P>) =>
        this.withErpLock(params.tenantId, () =>
          this.tracked(params.tenantId, connRow, async () => {
            const all: P[] = [];
            for await (const page of pages) all.push(page);
            return all;
          }),
        );
      const drainCurrent = async <P>(pages: AsyncIterable<P>) => {
        const all = await drain(pages);
        await this.assertSameBooks(params.tenantId, connRow);
        return all;
      };
      let last: { nextCursor: string | null; isFullSync: boolean } | undefined;
      if (params.entity === 'catalog') {
        const pages = await drainCurrent(connector.syncCatalog(ctx, cursor));
        last = pages.at(-1);
        upserted = await this.storeCatalog(params.tenantId, pages, Boolean(last?.isFullSync));
      } else if (params.entity === 'price_rules') {
        upserted = await this.storePriceRules(params.tenantId, await drainCurrent(connector.syncPriceRules!(ctx)));
      } else {
        const pages = await drainCurrent(connector.syncCustomers(ctx, cursor));
        last = pages.at(-1);
        upserted = await this.storeCustomers(params.tenantId, pages, Boolean(last?.isFullSync));
      }
      const done = { ...(last?.nextCursor ? { cursor: last.nextCursor } : {}), last_success_at: new Date() };
      await this.tenancy.withTenant(params.tenantId, (tx) =>
        tx.syncCursor.upsert({
          where: { tenant_id_connection_id_entity: cursorKey },
          create: { ...cursorKey, ...done },
          update: done,
        }),
      );

      await this.tenancy.withTenant(params.tenantId, async (tx) => {
        await tx.syncRun.update({
          where: { id: runId },
          data: { status: 'success', finished_at: new Date(), counts: { upserted } },
        });
      });
      this.events.emitToTenant(params.tenantId, 'sync.progress', { id: runId, meta: { entity: params.entity, upserted } });
      return { runId, status: 'success', upserted };
    } catch (err) {
      await this.tenancy.withTenant(params.tenantId, async (tx) => {
        if (err instanceof AppError && err.code === 'RATE_LIMITED') {
          // Another call had the ERP; nothing was tried.
          await tx.syncRun.delete({ where: { id: runId } });
          return;
        }
        await tx.syncRun.update({
          where: { id: runId },
          data: {
            status: 'failed',
            finished_at: new Date(),
            errors: [{ message: err instanceof Error ? err.message : String(err) }],
          },
        });
      });
      throw err instanceof ErpConnectorError ? toAppError(err) : err;
    }
  }

  private async storeCatalog(tenantId: string, pages: CatalogPage[], isFull: boolean): Promise<number> {
    const settings = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.tenantSettings.findUnique({ where: { tenant_id: tenantId }, select: { vertical_pack: true } }),
    );
    const packId = settings?.vertical_pack ?? DEFAULT_PACK;
    const pack = loadDefaultPack(packId);
    const seenIds = pages.flatMap((p) => p.items.map((i) => i.erpItemId));
    const seen = new Set(seenIds);
    // Items that are sold come first, so that an archived one cannot take the number and history of its successor.
    const all = pages.flatMap((p) => p.items).sort((a, b) => Number(b.isActive) - Number(a.isActive));
    const sold = new Set<string>();
    const soldTwice = new Set<string>();
    for (const i of all) if (i.isActive) (sold.has(i.sku) ? soldTwice : sold).add(i.sku);

    if (all.length > 0) await this.tenancy.withTenant(tenantId, (tx) => removeExample(tx));
    for (let from = 0; from < all.length; from += STORE_AT_ONCE) {
      const items = all.slice(from, from + STORE_AT_ONCE);
      const prepared = items.map((it) => {
        const text = it.description && it.description !== it.name ? `${it.name} ${it.description}` : it.name;
        const specs = pack.extract(text);
        const attrs = Object.entries(specs).map(([k, v]) => `${k}=${String(v)}`);
        return { it, specs, embedText: `${it.sku} | ${it.mpn ?? ''} | ${text} | ${attrs.join(' ')}` };
      });
      const embeds = this.embeddings.embedBatch(prepared.map((p) => p.embedText));

      await this.tenancy.withTenant(
        tenantId,
        async (tx) => {
          const known = await tx.catalogItem.findMany({
            where: {
              OR: [
                { erp_item_id: { in: items.map((i) => i.erpItemId) } },
                { sku: { in: items.flatMap((i) => (i.fullName ? [i.sku, i.fullName] : [i.sku])) } },
              ],
            },
            select: { id: true, erp_item_id: true, sku: true, specs: true },
          });
          const byErpId = new Map(known.map((k) => [k.erp_item_id, k]));
          const bySku = new Map(known.map((k) => [k.sku, k]));

          for (const [i, { it, specs, embedText }] of prepared.entries()) {
            const sameSku = bySku.get(it.sku);
            // A file import uses the SKU as the ERP id: the ERP's own record takes that row over,
            // so its history and learned part numbers stay.
            // The same goes for an item of an ERP that was connected before: the full list no longer has its id.
            const isLeftOver = sameSku && !soldTwice.has(it.sku) && (sameSku.erp_item_id === sameSku.sku || (isFull && !seen.has(sameSku.erp_item_id)));
            const row = byErpId.get(it.erpItemId) ?? (isLeftOver ? sameSku : undefined);
            const isFree = (sku: string) => !bySku.has(sku) || bySku.get(sku) === row;
            const sku = [it.sku, it.fullName].find((s): s is string => Boolean(s) && isFree(s!)) ?? `${it.sku} (${it.erpItemId})`;

            const data = {
              erp_item_id: it.erpItemId,
              sku,
              sku_norm: normId(it.sku),
              name: it.name,
              description: it.description ?? it.name,
              ...(it.mpn !== undefined ? { mpn: it.mpn, mpn_norm: it.mpn ? normId(it.mpn) : null } : {}),
              ...(it.upc !== undefined ? { upc: it.upc } : {}),
              ...(it.itemType !== undefined ? { item_type: it.itemType } : {}),
              ...(it.categoryCode !== undefined ? { category_code: it.categoryCode } : {}),
              ...(it.brand !== undefined ? { brand: it.brand } : {}),
              specs: mergeSpecs(row?.specs, specs) as object,
              base_uom: it.baseUom,
              uom_conversions: it.uomConversions as object,
              list_price: it.listPrice ?? null,
              standard_cost: it.standardCost ?? null,
              cost_updated_at: it.standardCost ? new Date() : null,
              qty_on_hand_cache: it.qtyOnHand ?? null,
              qty_available_cache: it.qtyAvailable ?? null,
              stock_cached_at: new Date(),
              is_active: it.isActive,
              text_hash: sha256Hex(embedText),
              erp_synced_at: new Date(),
            };
            const select = { id: true, erp_item_id: true, sku: true, specs: true };
            const saved = row
              ? await tx.catalogItem.update({ where: { id: row.id }, data, select })
              : await tx.catalogItem.create({ data: { tenant_id: tenantId, ...data }, select });
            if (row) bySku.delete(row.sku);
            bySku.set(saved.sku, saved);
            byErpId.set(saved.erp_item_id, saved);

            const vec = embeds[i];
            if (vec) {
              await tx.$executeRaw`UPDATE public.catalog_items SET embedding = ${formatPgVector(vec)}::vector WHERE id = ${saved.id}::uuid`;
            }
          }
        },
        { timeoutMs: 60_000 },
      );
    }

    if (isFull && seenIds.length > 0) {
      await this.tenancy.withTenant(tenantId, (tx) =>
        // One array parameter: a list of ids would pass Postgres' parameter limit on a large catalog
        tx.$executeRaw`
          UPDATE public.catalog_items SET is_active = false, updated_at = now()
          WHERE is_active AND erp_item_id <> ALL(${seenIds}::text[])
        `,
      );
    }
    await this.catalog.readAgainIfChanged(tenantId, packId);
    await this.meanings.readSoon(tenantId);
    return seenIds.length;
  }

  /** Replaces the rules read from the ERP before; rules made in the app are not touched. */
  private async storePriceRules(tenantId: string, pages: PriceRulePage[]): Promise<number> {
    const rules = pages.flatMap((p) => p.rules);
    return this.tenancy.withTenant(
      tenantId,
      async (tx) => {
        const ids = [...new Set(rules.flatMap((r) => (r.erpItemId ? [r.erpItemId] : [])))];
        const items = await tx.$queryRaw<Array<{ id: string; erp_item_id: string }>>`
          SELECT id, erp_item_id FROM public.catalog_items WHERE erp_item_id = ANY(${ids}::text[])
        `;
        const itemId = new Map(items.map((i) => [i.erp_item_id, i.id]));
        // A price for an item that is not in the catalog must not turn into a price for every item.
        const known = rules.filter((r) => !r.erpItemId || itemId.has(r.erpItemId));
        await tx.customerPriceRule.deleteMany({ where: { source: 'ERP_IMPORT', rule_type: 'PRICE_LEVEL' } });
        for (let i = 0; i < known.length; i += 1_000) {
          await tx.customerPriceRule.createMany({
            data: known.slice(i, i + 1_000).map((r) => ({
              tenant_id: tenantId,
              catalog_item_id: r.erpItemId ? itemId.get(r.erpItemId)! : null,
              rule_type: r.ruleType,
              rule_payload: RulePayloadByType[r.ruleType].parse(r.rulePayload) as object,
              priority: r.priority,
              source: 'ERP_IMPORT',
            })),
          });
        }
        return known.length;
      },
      { timeoutMs: 120_000 },
    );
  }

  private async storeCustomers(tenantId: string, pages: CustomerPage[], isFull: boolean): Promise<number> {
    let stored = 0;
    const leftOver = isFull ? await this.customersFromBefore(tenantId, pages) : new Map<string, { id: string; email_domains: string[] }>();
    for (const { customers } of pages) {
      await this.tenancy.withTenant(
        tenantId,
        async (tx) => {
          const known = new Map(
            (await tx.customer.findMany({ where: { erp_customer_id: { in: customers.map((c) => c.erpCustomerId) } }, select: { erp_customer_id: true, email_domains: true, erp_email_domains: true } })).map((c) => [c.erp_customer_id, c]),
          );
          for (const c of customers) {
            // `undefined` leaves a column alone: the ERP did not report it
            const data = {
              name: c.name,
              price_level: c.priceLevel,
              terms: c.terms,
              credit_limit_cache: c.creditLimit ?? null,
              open_balance_cache: c.openBalance ?? null,
              credit_hold_cache: c.creditHold,
              is_active: c.isActive,
            };
            const before = leftOver.get(c.erpCustomerId);
            if (before) {
              const email_domains = [...new Set([...before.email_domains, ...c.emailDomains])];
              await tx.customer.update({ where: { id: before.id }, data: { ...data, erp_customer_id: c.erpCustomerId, email_domains, erp_email_domains: c.emailDomains } });
              stored++;
              continue;
            }
            const here = known.get(c.erpCustomerId);
            // Only the full list has every job of a customer, so nothing is taken away before that.
            const domains = isFull ? c.emailDomains : [...new Set([...(here?.erp_email_domains ?? []), ...c.emailDomains])];
            await tx.customer.upsert({
              where: { tenant_id_erp_customer_id: { tenant_id: tenantId, erp_customer_id: c.erpCustomerId } },
              create: { tenant_id: tenantId, erp_customer_id: c.erpCustomerId, email_domains: domains, erp_email_domains: domains, ...data },
              update: { ...data, erp_email_domains: domains, email_domains: domainsAfter(here, domains) },
            });
            stored++;
          }
        },
        { timeoutMs: 60_000 },
      );
    }
    const seen = pages.flatMap((p) => p.customers.map((c) => c.erpCustomerId));
    if (isFull && seen.length > 0) {
      // Deleted there, or merged into another one. Customers typed in here have no addresses from the ERP.
      await this.tenancy.withTenant(tenantId, (tx) => tx.$executeRaw`
        UPDATE public.customers SET is_active = false, updated_at = now()
        WHERE is_active AND erp_email_domains IS NOT NULL AND erp_customer_id <> ALL(${seen}::text[])`);
    }
    return stored;
  }

  /**
   * Customers added from a file, or by an ERP connected earlier, by the id the ERP now knows them under. Only a
   * name that is there once on both sides counts: two companies of the same name are left as they are.
   */
  private async customersFromBefore(tenantId: string, pages: CustomerPage[]): Promise<Map<string, { id: string; email_domains: string[] }>> {
    const key = (name: string) => name.toLowerCase().replace(/\s+/g, ' ').trim();
    const incoming = pages.flatMap((p) => p.customers);
    const ids = new Set(incoming.map((c) => c.erpCustomerId));
    const here = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.customer.findMany({ select: { id: true, name: true, erp_customer_id: true, email_domains: true } }),
    );
    const known = new Set(here.map((c) => c.erp_customer_id));
    const once = <T>(all: T[], name: (one: T) => string) => {
      const found = new Map<string, T | null>();
      for (const one of all) found.set(key(name(one)), found.has(key(name(one))) ? null : one);
      return found;
    };
    const old = once(here, (c) => c.name);
    const out = new Map<string, { id: string; email_domains: string[] }>();
    for (const [name, c] of once(incoming, (c) => c.name)) {
      const before = old.get(name);
      if (c && before && !known.has(c.erpCustomerId) && !ids.has(before.erp_customer_id)) out.set(c.erpCustomerId, before);
    }
    return out;
  }

  /** Writes the current quote version to the ERP, or exports it when no ERP is connected. */
  async writeQuoteToErp(params: {
    tenantId: string;
    quotationId: string;
    userId: string;
    docType: DocType;
    buyerPo?: string;
    /** Accepted for older clients. A failed write never reached the ERP, so it can always be tried again. */
    retryFailed?: boolean;
  }) {
    return this.writeDocument({
      tenantId: params.tenantId,
      userId: params.userId,
      docType: params.docType,
      build: async (tx, target) => {
        const q = await tx.quotation.findUnique({ where: { id: params.quotationId } });
        if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
        const v = await tx.quoteVersion.findUnique({
          where: {
            tenant_id_quotation_id_version: {
              tenant_id: params.tenantId,
              quotation_id: q.id,
              version: q.current_version,
            },
          },
          include: { lines: { orderBy: { line_no: 'asc' } } },
        });
        if (!v || (v.status !== 'approved' && v.status !== 'sent')) {
          throw new AppError('INVALID_TRANSITION', 'Quote version must be approved or sent before ERP write-back', HttpStatus.CONFLICT);
        }
        const customer = q.customer_id ? await tx.customer.findUnique({ where: { id: q.customer_id } }) : null;
        if (!customer) {
          throw new AppError('VALIDATION_FAILED', 'Customer is required for ERP write-back', HttpStatus.BAD_REQUEST);
        }
        if (params.docType === 'SALES_ORDER') {
          const order = await tx.inboundOrder.findFirst({ where: { quote_id: q.id, status: { not: 'cancelled' } } });
          if (order) {
            throw new AppError(
              'INVALID_TRANSITION',
              'This quote has an order waiting under Orders. Write the sales order from there.',
              HttpStatus.CONFLICT,
              { orderId: order.id },
            );
          }
          if (v.version > 1 && (await quoteWritten(tx, params.tenantId, q.id, v.version - 1))) {
            throw new AppError(
              'INVALID_TRANSITION',
              'A sales order was already written or exported from an earlier version of this quote. Change that one in your ERP.',
              HttpStatus.CONFLICT,
            );
          }
        }

        const hdr = (v.header ?? {}) as Record<string, string | null>;
        const built = await documentFromQuote(tx, {
          version: v,
          customer,
          target,
          head: {
            docType: params.docType,
            reference: buildErpReference(q.quote_number, v.version),
            memo: [`Quote ${q.quote_number} v${v.version}`, hdr.notes].filter(Boolean).join(' | '),
            buyerPo: params.buyerPo ?? hdr.buyerReference ?? undefined,
          },
        });
        return {
          ...built,
          quotationId: q.id,
          version: v.version,
          idempotencyKey: sha256Hex(`${params.tenantId}|${q.id}|${v.version}|${params.docType}`),
        };
      },
    });
  }

  /**
   * Idempotent ERP write-back (ADR-019, §17.4).
   *
   * Under the tenant's ERP lock: log -> look up by reference -> dry run -> write. The lookup always
   * comes first, so whatever state an earlier attempt left behind, a document that already reached
   * the ERP is found instead of written again. If a lookup fails nothing is written.
   */
  async writeDocument(params: {
    tenantId: string;
    userId: string;
    docType: DocType;
    build: (tx: TenantTx, target: DocumentTarget) => Promise<DocumentSource & { idempotencyKey: string }>;
  }) {
    const { tenantId, userId } = params;
    const conn = await this.getActiveConnection(tenantId);
    if (!conn || conn.provider === 'CSV') return this.exportDocument(params);

    const connector = this.getConnector(conn.provider as ErpProvider, tenantId);
    const ctx = { tenantId, credentials: this.decryptCreds(conn.credentials_enc) };
    const target: DocumentTarget = { mapping: this.mappingOf(conn), needsErpItems: true };

    return this.withErpLock(tenantId, async (lock) => {
      const prep = await this.tenancy.withTenant(tenantId, async (tx) => {
        const source = await params.build(tx, target);
        const existing = await tx.erpWritebackLog.findUnique({
          where: { tenant_id_idempotency_key: { tenant_id: tenantId, idempotency_key: source.idempotencyKey } },
        });
        if (existing?.status === 'SUCCESS') return { source, log: existing, unsure: null };
        // What an earlier attempt may have written. Kept until it is known whether it arrived.
        const unsure = existing?.status === 'NEEDS_REVIEW' ? (existing.request_payload as unknown as DraftErpDocument) : null;
        const payload = (unsure ?? source.doc) as unknown as object;
        const log = existing
          ? await tx.erpWritebackLog.update({
              where: { id: existing.id },
              // NEEDS_REVIEW means the document may be in the ERP, EXPORTED that someone has it as a file.
              data: {
                status: existing.status === 'NEEDS_REVIEW' || existing.status === 'EXPORTED' ? existing.status : 'PENDING',
                attempts: existing.attempts + 1,
                request_payload: payload,
                updated_at: new Date(),
              },
            })
          : await tx.erpWritebackLog.create({
              data: {
                tenant_id: tenantId,
                quotation_id: source.quotationId,
                version: source.version,
                idempotency_key: source.idempotencyKey,
                target_doc_type: params.docType,
                status: 'PENDING',
                request_payload: payload,
                approved_by: userId,
              },
            });
        return { source, log, unsure };
      });
      if (prep.log.status === 'SUCCESS') return prep.log;
      const { doc, problems, idempotencyKey, quotationId } = prep.source;

      const save = (data: Record<string, unknown>) =>
        this.tenancy.withTenant(tenantId, (tx) =>
          tx.erpWritebackLog.update({ where: { id: prep.log.id }, data: { ...data, updated_at: new Date() } }),
        );
      const succeed = async (ref: { erpExternalId: string; erpReference: string }, action: string, raw: unknown, differences: string[] = []) => {
        const log = await this.tenancy.withTenant(tenantId, async (tx) => {
          const updated = await tx.erpWritebackLog.update({
            where: { id: prep.log.id },
            data: {
              dry_run_passed: true,
              status: 'SUCCESS',
              erp_external_id: ref.erpExternalId,
              erp_reference: ref.erpReference,
              response_payload: { ...(raw as object), ...(differences.length > 0 ? { differences } : {}) },
              updated_at: new Date(),
            },
          });
          await this.audit.log(tx, {
            tenantId,
            actorType: 'user',
            actorId: userId,
            action,
            entity: 'erp_writeback_log',
            entityId: updated.id,
            after: { erpExternalId: ref.erpExternalId, erpReference: ref.erpReference, ...(differences.length > 0 ? { differences } : {}) },
          });
          return updated;
        });
        this.events.emitToTenant(tenantId, 'erp.writeback', { id: quotationId });
        return { ...log, differences };
      };
      /** The number of a document an earlier attempt left in the ERP without completing it. */
      let draft: string | null = null;
      const reject = async (errors: Array<{ code: string; message: string }>, isSaved = draft !== null) => {
        const log = await save({
          dry_run_passed: false,
          status: isSaved ? 'NEEDS_REVIEW' : 'FAILED',
          response_payload: { ok: false, errors, ...(isSaved ? { phase: 'write' } : {}) },
        });
        const state = draft ? `Draft ${draft} from an earlier attempt is still in the ERP. ` : isSaved ? '' : 'Nothing was written. ';
        return new AppError('ERP_VALIDATION_FAILED', `${state}${errors.map((e) => e.message).join('; ')}`, HttpStatus.BAD_REQUEST, { errors, log });
      };
      const find = () =>
        this.tracked(tenantId, conn, () =>
          connector.findByReference(ctx, doc.docType, doc.reference, { idempotencyKey }),
        );
      /** Nothing can have been written by this attempt; the log keeps its state and can be tried again. */
      const notWritten = async (err: unknown) => {
        const cause = err instanceof Error ? err.message : String(err);
        await save({ response_payload: { phase: 'before_write', error: cause } });
        return toAppError(err);
      };

      let dry;
      try {
        const found = await find();
        if (found && !found.unfinished) {
          const changed = prep.unsure && !sameDocument(prep.unsure, doc) ? ['It was already in the ERP from an earlier attempt, as it was before it was changed here. Correct it in the ERP'] : [];
          return await succeed(found, 'erp.writeback.recovered', { recovered: true, ...found }, changed);
        }
        draft = found?.erpReference ?? null;
        if (problems.length === 0) dry = await this.tracked(tenantId, conn, () => connector.dryRun(ctx, doc));
      } catch (err) {
        throw await notWritten(err);
      }
      if (problems.length > 0) throw await reject(problems);
      if (dry && !dry.ok) throw await reject(dry.errors);

      // The earlier attempt did not arrive, so what is sent from here on is the document as it is now.
      if (prep.unsure) await save({ request_payload: doc as unknown as object });

      const startedAt = Date.now();
      let lastError: unknown = null;
      let mayExist = false;
      for (let attempt = 1; attempt <= WRITE_ATTEMPTS && Date.now() - startedAt < WRITE_BUDGET_MS; attempt++) {
        if (!(await lock.renew())) {
          lastError = new Error('Another ERP operation took over');
          break;
        }
        try {
          const res = await this.tracked(tenantId, conn, () => connector.write(ctx, doc, idempotencyKey));
          return await succeed(res, 'erp.writeback.success', res.rawResponse ?? res, res.differences);
        } catch (err) {
          lastError = err;
          const known = err instanceof ErpConnectorError;
          if (known && err.errorClass === 'USER_FIXABLE') {
            // The connector's own words say what is there now.
            if (err.maybeCommitted) draft = null;
            throw await reject([{ code: err.code, message: err.message }], err.maybeCommitted || mayExist || draft !== null);
          }
          // An error that is not the connector's own (such as saving the result) leaves the outcome open
          if (!known || err.maybeCommitted) mayExist = true;
          if (known && err.errorClass !== 'RETRYABLE') break;
          if (mayExist) {
            // Recorded before the lookup: if this process dies now, the next attempt still knows
            await save({ status: 'NEEDS_REVIEW', response_payload: { phase: 'write', uncertain: true, error: String(err) } });
            const recovered = await find().catch((lookupErr: unknown) => {
              lastError = lookupErr;
              return undefined;
            });
            if (recovered && !recovered.unfinished) return await succeed(recovered, 'erp.writeback.recovered', { recovered: true, ...recovered });
            // The lookup failed too: writing again could duplicate the document
            if (recovered === undefined) break;
          }
        }
      }

      if (!mayExist) throw await notWritten(lastError);
      await save({
        status: 'NEEDS_REVIEW',
        response_payload: {
          phase: 'write',
          uncertain: true,
          error: lastError instanceof Error ? lastError.message : String(lastError),
        },
      });
      throw new AppError(
        'ERP_UNAVAILABLE',
        `The connection failed while writing ${doc.reference}. It may or may not be in the accounting system. Try again: it is looked up first and never written twice.`,
        HttpStatus.BAD_GATEWAY,
        { reference: doc.reference, status: 'NEEDS_REVIEW' },
      );
    });
  }

  /** Without an ERP the document is handed over as a file. Nothing is logged as written. */
  private async exportDocument(params: Parameters<ErpService['writeDocument']>[0]) {
    const { tenantId, userId } = params;
    const connector = this.getConnector('CSV');
    const ctx = { tenantId, credentials: {} };
    const source = await this.tenancy.withTenant(tenantId, (tx) =>
      params.build(tx, { mapping: {}, needsErpItems: false }),
    );
    const dry = await connector.dryRun(ctx, source.doc);
    const errors = [...source.problems, ...dry.errors];
    if (errors.length > 0) {
      throw new AppError('ERP_VALIDATION_FAILED', errors.map((e) => e.message).join('; '), HttpStatus.BAD_REQUEST, { errors });
    }
    const res = await connector.write(ctx, source.doc, source.idempotencyKey);
    await this.tenancy.withTenant(tenantId, async (tx) => {
      // Recorded so that the same sale is not entered a second time from somewhere else.
      const data = { status: 'EXPORTED', erp_reference: res.erpReference, updated_at: new Date() };
      await tx.erpWritebackLog.upsert({
        where: { tenant_id_idempotency_key: { tenant_id: tenantId, idempotency_key: source.idempotencyKey } },
        create: {
          tenant_id: tenantId,
          quotation_id: source.quotationId,
          version: source.version,
          idempotency_key: source.idempotencyKey,
          target_doc_type: params.docType,
          approved_by: userId,
          ...data,
        },
        // A write that reached an ERP stays on record as that.
        update: {},
      });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'erp.export',
        entity: 'quotation',
        entityId: source.quotationId,
        after: { docType: params.docType, reference: res.erpReference },
      });
    });
    return {
      id: null,
      status: 'EXPORTED' as const,
      mode: 'csv_export' as const,
      quotation_id: source.quotationId,
      version: source.version,
      target_doc_type: params.docType,
      erp_external_id: null,
      erp_reference: res.erpReference,
      file_name: `${params.docType.toLowerCase()}-${res.erpReference}.csv`,
      csv: res.exportCsv ?? '',
    };
  }
}

/** The same sale, whatever day it is written on. */
function sameDocument(a: DraftErpDocument, b: DraftErpDocument): boolean {
  const of = (d: DraftErpDocument) =>
    JSON.stringify([
      d.erpCustomerId,
      d.buyerPo ?? null,
      d.shipToRef ?? null,
      d.freight ? [d.freight.erpItemId, Number(d.freight.amount)] : null,
      d.lines.map((l) => [l.erpItemId, Number(l.qty), l.uom, Number(l.unitPrice), l.description ?? null]),
    ]);
  return of(a) === of(b);
}

/** Which books a set of credentials opens. A new key for the same ones is not a new connection. */
const ERP_NAMES: Record<string, string> = { QBD_CONDUCTOR: 'QuickBooks Desktop', ODOO: 'Odoo' };

/** Tells every admin, unless they were told the same since then. */
export async function tellAdmins(tx: TenantTx, tenantId: string, n: { kind: string; since: Date; payload: NoticePayload }): Promise<void> {
  if (await tx.notification.findFirst({ where: { kind: n.kind, created_at: { gt: n.since } }, select: { id: true } })) return;
  const admins = await tx.user.findMany({ where: { role: 'admin', status: 'active' }, select: { id: true } });
  await tx.notification.createMany({ data: admins.map((a) => ({ tenant_id: tenantId, user_id: a.id, kind: n.kind, payload: n.payload as object })) });
}

export const erpName = (provider: string) => ERP_NAMES[provider] ?? provider;

/** What the ERP added is added, and what it dropped goes. Whatever was changed here since stays the way it is. */
function domainsAfter(here: { email_domains: string[]; erp_email_domains: string[] } | undefined, now: string[]): string[] {
  if (!here) return now;
  const before = here.erp_email_domains;
  const kept = here.email_domains.filter((d) => !before.includes(d) || now.includes(d));
  return [...new Set([...kept, ...now.filter((d) => !before.includes(d))])];
}

function accountOf(credentials: Record<string, unknown>): string {
  return JSON.stringify(['url', 'database', 'endUserId'].map((k) => String(credentials[k] ?? '').trim().toLowerCase().replace(/\/+$/, '')));
}
