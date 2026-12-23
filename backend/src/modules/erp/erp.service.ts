import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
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
} from '@cd/connectors';
import {
  DocType,
  DraftErpDocument,
  ErpProvider,
  LiveCommercialSnapshot,
} from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { EmbeddingService, formatPgVector } from '../catalog/embedding.service.js';
import { normId } from '../catalog/normalise.js';
import { EventsGateway } from '../events/events.gateway.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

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
        return new OdooConnector(bench);
      case 'ACUMATICA':
        return new AcumaticaConnector(bench);
      case 'BC_ONLINE':
        return new BcOnlineConnector(bench);
      default:
        return new CsvConnector();
    }
  }

  private async withErpLock<T>(tenantId: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const key = `cd:erp:${tenantId}`;
    const token = crypto.randomUUID();
    const client = this.redis.getClient();
    const acquired = await client.set(key, token, 'PX', ttlMs, 'NX');
    if (acquired !== 'OK') {
      throw new AppError('RATE_LIMITED', 'ERP connector busy for this tenant; retry shortly', HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      return await fn();
    } finally {
      const lua = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
      await client.eval(lua, 1, key, token);
    }
  }

  async connectProvider(params: {
    tenantId: string;
    userId: string;
    provider: ErpProvider;
    credentials: Record<string, unknown>;
    externalKey?: string;
    useBench?: boolean;
  }) {
    const cfg = getConfig();
    const enc = encryptAesGcm(JSON.stringify(params.credentials), cfg.TOKEN_ENCRYPTION_KEY);
    const conn = this.getConnector(params.provider, params.tenantId);

    const encBytes = Uint8Array.from(enc);
    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const row = await tx.erpConnection.upsert({
        where: { tenant_id_provider: { tenant_id: params.tenantId, provider: params.provider } },
        create: {
          tenant_id: params.tenantId,
          provider: params.provider,
          status: 'connected',
          external_ids: params.externalKey ? { externalKey: params.externalKey } : {},
          credentials_enc: encBytes,
          capabilities: conn.capabilities as object,
          max_concurrency: conn.capabilities.maxTenantConcurrency,
        },
        update: {
          status: 'connected',
          credentials_enc: encBytes,
          capabilities: conn.capabilities as object,
          max_concurrency: conn.capabilities.maxTenantConcurrency,
          updated_at: new Date(),
        },
      });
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

    return { id: saved.id, provider: saved.provider, status: saved.status, capabilities: saved.capabilities };
  }

  private async getActiveConnection(tenantId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      return tx.erpConnection.findFirst({
        where: { status: { in: ['connected', 'degraded'] } },
        orderBy: { updated_at: 'desc' },
      });
    });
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
      return { ok: true, provider: 'CSV', status: 'healthy', message: 'CSV standalone mode' };
    }
    const connector = this.getConnector(connRow.provider as ErpProvider, tenantId);
    const report = await connector.health({
      tenantId,
      credentials: this.decryptCreds(connRow.credentials_enc),
    });
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.erpConnection.update({
        where: { id: connRow.id },
        data: {
          status: report.ok ? 'connected' : 'offline',
          health: report as unknown as object,
          last_health_at: new Date(),
        },
      });
    });
    return { provider: connRow.provider, ...report };
  }

  async fetchLiveSnapshot(
    tenantId: string,
    erpCustomerId: string | null,
    erpItemIds: string[],
  ): Promise<LiveCommercialSnapshot> {
    const connRow = await this.getActiveConnection(tenantId);
    if (!connRow || connRow.provider === 'CSV') {
      const csvConn = this.getConnector('CSV', tenantId);
      return csvConn.getLiveSnapshot(
        { tenantId, credentials: {} },
        { erpCustomerId: erpCustomerId ?? '', erpItemIds },
      );
    }

    const connector = this.getConnector(connRow.provider as ErpProvider, tenantId);
    try {
      const snap = await this.withErpLock(tenantId, 15_000, () =>
        connector.getLiveSnapshot(
          { tenantId, credentials: this.decryptCreds(connRow.credentials_enc) },
          { erpCustomerId: erpCustomerId ?? '', erpItemIds },
        ),
      );
      if (connRow.provider === 'INTUIT') {
        const period = new Date().toISOString().slice(0, 7);
        await this.tenancy.withTenant(tenantId, async (tx) => {
          await tx.$executeRaw`
            INSERT INTO public.usage_meters (tenant_id, period, metric, value)
            VALUES (${tenantId}::uuid, ${period}, 'erp_reads', 2)
            ON CONFLICT (tenant_id, period, metric)
            DO UPDATE SET value = public.usage_meters.value + 2, updated_at = now()
          `;
        });
      }
      return snap;
    } catch {
      return { at: new Date().toISOString(), live: false, items: {} };
    }
  }

  async syncEntity(params: {
    tenantId: string;
    entity: 'catalog' | 'customers';
    mode?: 'full' | 'delta';
  }) {
    const connRow = await this.getActiveConnection(params.tenantId);
    if (!connRow) {
      throw new AppError('NOT_FOUND', 'No active ERP connection configured', HttpStatus.NOT_FOUND);
    }
    const connector = this.getConnector(connRow.provider as ErpProvider, params.tenantId);
    const creds = this.decryptCreds(connRow.credentials_enc);

    const runId = crypto.randomUUID();
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await tx.syncRun.create({
        data: {
          id: runId,
          tenant_id: params.tenantId,
          connection_id: connRow.id,
          entity: params.entity,
          mode: params.mode ?? 'delta',
          status: 'running',
        },
      });
    });

    let upserted = 0;
    try {
      await this.withErpLock(params.tenantId, 30_000, async () => {
        const cursorRow = await this.tenancy.withTenant(params.tenantId, (tx) =>
          tx.syncCursor.findUnique({
            where: {
              tenant_id_connection_id_entity: {
                tenant_id: params.tenantId,
                connection_id: connRow.id,
                entity: params.entity,
              },
            },
          }),
        );
        const cursor = params.mode === 'full' ? null : cursorRow ? { entity: params.entity, cursor: cursorRow.cursor } : null;

        if (params.entity === 'catalog') {
          const seenIds: string[] = [];
          let isFull = false;
          for await (const page of connector.syncCatalog({ tenantId: params.tenantId, credentials: creds }, cursor)) {
            isFull = page.isFullSync;
            const embeds = await this.embeddings.embedBatch(page.items.map((i) => `${i.sku} | ${i.name}`));
            await this.tenancy.withTenant(params.tenantId, async (tx) => {
              for (let i = 0; i < page.items.length; i++) {
                const it = page.items[i]!;
                seenIds.push(it.erpItemId);
                const saved = await tx.catalogItem.upsert({
                  where: { tenant_id_erp_item_id: { tenant_id: params.tenantId, erp_item_id: it.erpItemId } },
                  create: {
                    tenant_id: params.tenantId,
                    erp_item_id: it.erpItemId,
                    sku: it.sku,
                    sku_norm: normId(it.sku),
                    mpn: it.mpn ?? null,
                    mpn_norm: it.mpn ? normId(it.mpn) : null,
                    upc: it.upc ?? null,
                    name: it.name,
                    description: it.description ?? it.name,
                    category_code: it.categoryCode ?? null,
                    brand: it.brand ?? null,
                    base_uom: it.baseUom,
                    uom_conversions: it.uomConversions as object,
                    list_price: it.listPrice ?? null,
                    standard_cost: it.standardCost ?? null,
                    qty_on_hand_cache: it.qtyOnHand ?? null,
                    qty_available_cache: it.qtyAvailable ?? null,
                    is_active: it.isActive,
                    erp_synced_at: new Date(),
                  },
                  update: {
                    sku: it.sku,
                    sku_norm: normId(it.sku),
                    name: it.name,
                    list_price: it.listPrice ?? null,
                    standard_cost: it.standardCost ?? null,
                    qty_available_cache: it.qtyAvailable ?? null,
                    is_active: it.isActive,
                    erp_synced_at: new Date(),
                  },
                });
                const vec = embeds[i];
                if (vec) {
                  await tx.$executeRaw`UPDATE public.catalog_items SET embedding = ${formatPgVector(vec)}::vector WHERE id = ${saved.id}::uuid`;
                }
                upserted++;
              }
              if (page.nextCursor) {
                await tx.syncCursor.upsert({
                  where: {
                    tenant_id_connection_id_entity: {
                      tenant_id: params.tenantId,
                      connection_id: connRow.id,
                      entity: 'catalog',
                    },
                  },
                  create: {
                    tenant_id: params.tenantId,
                    connection_id: connRow.id,
                    entity: 'catalog',
                    cursor: page.nextCursor,
                    last_success_at: new Date(),
                  },
                  update: { cursor: page.nextCursor, last_success_at: new Date() },
                });
              }
            });
          }

          if (isFull && seenIds.length > 0) {
            await this.tenancy.withTenant(params.tenantId, async (tx) => {
              await tx.catalogItem.updateMany({
                where: { erp_item_id: { notIn: seenIds } },
                data: { is_active: false },
              });
            });
          }
        } else {
          for await (const page of connector.syncCustomers({ tenantId: params.tenantId, credentials: creds }, cursor)) {
            await this.tenancy.withTenant(params.tenantId, async (tx) => {
              for (const c of page.customers) {
                await tx.customer.upsert({
                  where: { tenant_id_erp_customer_id: { tenant_id: params.tenantId, erp_customer_id: c.erpCustomerId } },
                  create: {
                    tenant_id: params.tenantId,
                    erp_customer_id: c.erpCustomerId,
                    name: c.name,
                    email_domains: c.emailDomains,
                    price_level: c.priceLevel ?? null,
                    terms: c.terms ?? null,
                    credit_limit_cache: c.creditLimit ?? null,
                    open_balance_cache: c.openBalance ?? null,
                    credit_hold_cache: Boolean(c.creditHold),
                    is_active: c.isActive,
                  },
                  update: {
                    name: c.name,
                    credit_limit_cache: c.creditLimit ?? null,
                    open_balance_cache: c.openBalance ?? null,
                    credit_hold_cache: Boolean(c.creditHold),
                    is_active: c.isActive,
                  },
                });
                upserted++;
              }
            });
          }
        }
      });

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
        await tx.syncRun.update({
          where: { id: runId },
          data: {
            status: 'failed',
            finished_at: new Date(),
            errors: [{ message: err instanceof Error ? err.message : String(err) }],
          },
        });
      });
      throw err;
    }
  }

  /**
   * Idempotent ERP Write-back Algorithm (ADR-019, §17.4).
   * idempotencyKey -> PENDING log -> ERP lock -> dryRun -> findByReference -> write -> verify on timeout.
   */
  async writeQuoteToErp(params: {
    tenantId: string;
    quotationId: string;
    userId: string;
    docType: DocType;
    buyerPo?: string;
    retryFailed?: boolean;
  }) {
    const connRow = await this.getActiveConnection(params.tenantId);
    const provider = (connRow?.provider ?? 'CSV') as ErpProvider;
    const connector = this.getConnector(provider, params.tenantId);
    const creds = this.decryptCreds(connRow?.credentials_enc ?? null);

    const prep = await this.tenancy.withTenant(params.tenantId, async (tx) => {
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

      const itemIds = v.lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
      const items = itemIds.length
        ? await tx.catalogItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, erp_item_id: true } })
        : [];
      const erpByItemId = new Map(items.map((i) => [i.id, i.erp_item_id]));
      const hdr = (v.header ?? {}) as Record<string, string | null>;

      const doc: DraftErpDocument = {
        docType: params.docType,
        reference: `${q.quote_number}-v${v.version}`,
        erpCustomerId: customer.erp_customer_id,
        shipToRef: hdr.shipTo ?? undefined,
        date: new Date().toISOString().slice(0, 10),
        expiry: hdr.validUntil ?? undefined,
        memo: hdr.notes ?? undefined,
        buyerPo: params.buyerPo ?? hdr.buyerReference ?? undefined,
        lines: v.lines
          .filter((l) => !l.is_freight && l.catalog_item_id)
          .map((l) => ({
            erpItemId: erpByItemId.get(l.catalog_item_id!) ?? l.sku_snapshot ?? '',
            qty: l.qty.toString(),
            uom: l.uom,
            unitPrice: l.unit_price.toString(),
            description: l.description_snapshot ?? undefined,
          })),
      };

      const idemKey = sha256Hex(`${params.tenantId}|${q.id}|${v.version}|${params.docType}`);
      const existing = await tx.erpWritebackLog.findUnique({
        where: { tenant_id_idempotency_key: { tenant_id: params.tenantId, idempotency_key: idemKey } },
      });

      if (existing) {
        if (existing.status === 'SUCCESS') {
          return { alreadyDone: true as const, log: existing, doc, idemKey, version: v.version };
        }
        if (existing.status === 'FAILED' && !params.retryFailed) {
          throw new AppError('ERP_VALIDATION_FAILED', 'Previous write-back failed; pass retryFailed=true after fixing errors', HttpStatus.CONFLICT);
        }
        await tx.erpWritebackLog.update({
          where: { id: existing.id },
          data: { status: 'PENDING', attempts: existing.attempts + 1, updated_at: new Date() },
        });
        return { alreadyDone: false as const, logId: existing.id, doc, idemKey, version: v.version };
      }

      const logId = crypto.randomUUID();
      await tx.erpWritebackLog.create({
        data: {
          id: logId,
          tenant_id: params.tenantId,
          quotation_id: q.id,
          version: v.version,
          idempotency_key: idemKey,
          target_doc_type: params.docType,
          status: 'PENDING',
          request_payload: doc as unknown as object,
          approved_by: params.userId,
        },
      });
      return { alreadyDone: false as const, logId, doc, idemKey, version: v.version };
    });

    if (prep.alreadyDone) return prep.log;

    return this.withErpLock(params.tenantId, 30_000, async () => {
      const ctx = { tenantId: params.tenantId, credentials: creds };
      const dry = await connector.dryRun(ctx, prep.doc);
      if (!dry.ok) {
        const failedLog = await this.tenancy.withTenant(params.tenantId, async (tx) => {
          return tx.erpWritebackLog.update({
            where: { id: prep.logId },
            data: {
              dry_run_passed: false,
              status: 'FAILED',
              response_payload: dry as unknown as object,
              updated_at: new Date(),
            },
          });
        });
        throw new AppError('ERP_VALIDATION_FAILED', 'ERP dry-run validation failed', HttpStatus.BAD_REQUEST, {
          errors: dry.errors,
          log: failedLog,
        });
      }

      // Check existing by reference before first write (ADR-019 step 7)
      const preFound = await connector.findByReference(ctx, prep.doc.docType, prep.doc.reference);
      if (preFound) {
        const okLog = await this.tenancy.withTenant(params.tenantId, async (tx) => {
          const updated = await tx.erpWritebackLog.update({
            where: { id: prep.logId },
            data: {
              dry_run_passed: true,
              status: 'SUCCESS',
              erp_external_id: preFound.erpExternalId,
              erp_reference: preFound.erpReference,
              updated_at: new Date(),
            },
          });
          await this.audit.log(tx, {
            tenantId: params.tenantId,
            actorType: 'user',
            actorId: params.userId,
            action: 'erp.writeback.recovered',
            entity: 'erp_writeback_log',
            entityId: updated.id,
            after: preFound,
          });
          return updated;
        });
        this.events.emitToTenant(params.tenantId, 'erp.writeback', { id: params.quotationId });
        return okLog;
      }

      // Attempt write with timeout-after-commit recovery up to 3 attempts
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await connector.write(ctx, prep.doc, prep.idemKey);
          const okLog = await this.tenancy.withTenant(params.tenantId, async (tx) => {
            const updated = await tx.erpWritebackLog.update({
              where: { id: prep.logId },
              data: {
                dry_run_passed: true,
                status: 'SUCCESS',
                attempts: attempt,
                erp_external_id: res.erpExternalId,
                erp_reference: res.erpReference,
                response_payload: (res.rawResponse ?? res) as object,
                updated_at: new Date(),
              },
            });
            await this.audit.log(tx, {
              tenantId: params.tenantId,
              actorType: 'user',
              actorId: params.userId,
              action: 'erp.writeback.success',
              entity: 'erp_writeback_log',
              entityId: updated.id,
              after: res,
            });
            return updated;
          });
          this.events.emitToTenant(params.tenantId, 'erp.writeback', { id: params.quotationId });
          return okLog;
        } catch (err) {
          lastError = err;
          if (err instanceof ErpConnectorError && err.errorClass === 'USER_FIXABLE') {
            await this.tenancy.withTenant(params.tenantId, (tx) =>
              tx.erpWritebackLog.update({
                where: { id: prep.logId },
                data: { status: 'FAILED', response_payload: { error: err.message } },
              }),
            );
            throw new AppError('ERP_VALIDATION_FAILED', err.message, HttpStatus.BAD_REQUEST);
          }

          // Check findByReference on timeout/retryable error before any retry (§17.4 step 10)
          const recovered = await connector.findByReference(ctx, prep.doc.docType, prep.doc.reference);
          if (recovered) {
            const okLog = await this.tenancy.withTenant(params.tenantId, async (tx) => {
              return tx.erpWritebackLog.update({
                where: { id: prep.logId },
                data: {
                  dry_run_passed: true,
                  status: 'SUCCESS',
                  attempts: attempt,
                  erp_external_id: recovered.erpExternalId,
                  erp_reference: recovered.erpReference,
                  updated_at: new Date(),
                },
              });
            });
            this.events.emitToTenant(params.tenantId, 'erp.writeback', { id: params.quotationId });
            return okLog;
          }
        }
      }

      await this.tenancy.withTenant(params.tenantId, (tx) =>
        tx.erpWritebackLog.update({
          where: { id: prep.logId },
          data: {
            status: 'NEEDS_REVIEW',
            attempts: 3,
            response_payload: { error: lastError instanceof Error ? lastError.message : String(lastError) },
            updated_at: new Date(),
          },
        }),
      );
      throw new AppError('ERP_UNAVAILABLE', 'ERP write-back failed after retries; marked NEEDS_REVIEW', HttpStatus.BAD_GATEWAY);
    });
  }
}
