import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  BILLING_UNIT_LINES,
  ExtractedHeader,
  FreightConfig,
  MatchResult,
  QuoteVersionStatus,
} from '@cd/contracts';
import { classifySubmission } from '@cd/pricing';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { ErpService } from '../erp/erp.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { FollowupsService } from '../followups/followups.service.js';
import { LlmService } from '../llm/llm.service.js';
import { DraftClarificationOutput } from '../llm/llm.types.js';
import { MatchingService } from '../matching/matching.service.js';
import { QuotePricingService, RecomputeLineInput } from '../pricing/quote-pricing.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';

const ALLOWED_TRANSITIONS: Record<QuoteVersionStatus, QuoteVersionStatus[]> = {
  draft: ['in_review', 'awaiting_approval', 'approved'],
  in_review: ['awaiting_approval', 'approved'],
  awaiting_approval: ['approved', 'in_review', 'superseded'],
  approved: ['sent', 'superseded'],
  sent: ['superseded'],
  superseded: [],
};

@Injectable()
export class QuotationsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly pricing: QuotePricingService,
    private readonly erp: ErpService,
    private readonly matching: MatchingService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly sidecar: SidecarClient,
    private readonly storage: StorageService,
    private readonly llm: LlmService,
    private readonly followups: FollowupsService,
    @InjectQueue(QUEUES.RULES) private readonly rulesQueue: Queue,
    @InjectQueue(QUEUES.NOTIFY) private readonly notifyQueue: Queue,
  ) {}

  private async nextQuoteNumber(tx: TenantTx, tenantId: string, prefix = 'Q'): Promise<string> {
    const year = new Date().getUTCFullYear();
    await tx.$executeRaw`
      INSERT INTO public.quote_sequences (tenant_id, year, last_value)
      VALUES (${tenantId}::uuid, ${year}, 0)
      ON CONFLICT (tenant_id) DO NOTHING
    `;
    const rows = await tx.$queryRaw<Array<{ year: number; last_value: number }>>`
      SELECT year, last_value FROM public.quote_sequences
      WHERE tenant_id = ${tenantId}::uuid FOR UPDATE
    `;
    const seq = rows[0]!;
    const nextVal = seq.year === year ? seq.last_value + 1 : 1;
    await tx.$executeRaw`
      UPDATE public.quote_sequences
      SET year = ${year}, last_value = ${nextVal}
      WHERE tenant_id = ${tenantId}::uuid
    `;
    return `${prefix}-${year}-${String(nextVal).padStart(6, '0')}`;
  }

  /** Job 7: price.draft (§16.1, §10.1) */
  async runPriceDraft(params: { tenantId: string; rfqId: string; requestId: string }): Promise<string | null> {
    const pre = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!rfq || rfq.stage !== 'match.lines') return null;

      const existingQuote = await tx.quotation.findFirst({ where: { rfq_id: rfq.id } });
      if (existingQuote) return null;

      const matchRun = await tx.stageRun.findFirst({
        where: { rfq_id: rfq.id, stage: 'match.lines', status: 'ok' },
        orderBy: { attempt: 'desc' },
      });
      const matchResults = (matchRun?.output ?? []) as unknown as MatchResult[];
      const customer = rfq.customer_id
        ? await tx.customer.findUnique({ where: { id: rfq.customer_id } })
        : null;
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });

      const matchedIds = matchResults
        .map((m) => m.chosen?.catalogItemId)
        .filter((id): id is string => Boolean(id));
      const matchedItems = matchedIds.length
        ? await tx.catalogItem.findMany({
            where: { id: { in: matchedIds } },
            select: { id: true, erp_item_id: true },
          })
        : [];

      return {
        rfq,
        matchResults,
        customer,
        settings,
        erpItemIds: matchedItems.map((m) => m.erp_item_id),
      };
    });

    if (!pre) return null;

    // External ERP live snapshot OUTSIDE transaction (§8.2)
    const live = await this.erp.fetchLiveSnapshot(
      params.tenantId,
      pre.customer?.erp_customer_id ?? null,
      pre.erpItemIds,
    );

    const matchByLine = new Map(pre.matchResults.map((m) => [m.lineNo, m]));
    const headerJson = (pre.rfq.header ?? {}) as Partial<ExtractedHeader>;
    const validityDays = pre.settings?.quote_validity_days ?? 30;
    const validUntil = new Date(Date.now() + validityDays * 86_400_000).toISOString().slice(0, 10);
    const defaultFreight = (pre.settings?.default_freight ?? null) as FreightConfig | null;

    let quotationId = '';
    let versionId = '';

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const lineInputs: RecomputeLineInput[] = pre.rfq.lines.map((l) => {
        const mr = matchByLine.get(l.line_no);
        const src = (l.source ?? {}) as { via?: 'table' | 'free_text' | 'scan' };
        return {
          lineNo: l.line_no,
          rfqLineId: l.id,
          rawBuyerText: l.raw_text,
          catalogItemId: mr?.chosen?.catalogItemId ?? null,
          requestedQty: l.qty ? l.qty.toString() : null,
          requestedUom: l.uom_raw,
          matchStage: mr?.chosen?.stage ?? null,
          matchConfidence: mr?.confidence ?? 0,
          hasAttributeConflict: Boolean(mr?.chosen?.conflicts && mr.chosen.conflicts.length > 0),
          sourceVia: src.via ?? 'table',
          alternatives: mr?.alternatives ?? [],
        };
      });

      const computed = await this.pricing.priceAndEvaluate(tx, {
        tenantId: params.tenantId,
        customerId: pre.rfq.customer_id,
        header: {
          shipTo: headerJson.shipTo?.raw ?? null,
          requestedDate: headerJson.requestedDate ?? null,
        },
        freight: defaultFreight,
        live,
        lines: lineInputs,
      });

      const quoteNumber = await this.nextQuoteNumber(
        tx,
        params.tenantId,
        pre.settings?.quote_seq_prefix ?? 'Q',
      );
      quotationId = crypto.randomUUID();
      versionId = crypto.randomUUID();

      await tx.quotation.create({
        data: {
          id: quotationId,
          tenant_id: params.tenantId,
          rfq_id: pre.rfq.id,
          quote_number: quoteNumber,
          customer_id: pre.rfq.customer_id,
          owner_user_id: pre.rfq.owner_user_id,
          current_version: 1,
          status: 'draft',
        },
      });

      await tx.quoteVersion.create({
        data: {
          id: versionId,
          tenant_id: params.tenantId,
          quotation_id: quotationId,
          version: 1,
          status: 'draft',
          row_version: 1,
          header: {
            customerName: pre.customer?.name ?? 'Unknown Customer',
            customerErpId: pre.customer?.erp_customer_id ?? null,
            contactName: headerJson.contact?.name ?? null,
            contactEmail: headerJson.contact?.email ?? null,
            shipTo: headerJson.shipTo?.raw ?? null,
            requestedDate: headerJson.requestedDate ?? null,
            buyerReference: headerJson.buyerReference ?? null,
            terms: pre.customer?.terms ?? 'Net 30',
            validUntil,
            currency: pre.settings?.currency ?? 'USD',
            notes: headerJson.notes ?? null,
          },
          freight: defaultFreight as unknown as object,
          subtotal: computed.pricedQuote.subtotal,
          freight_amount: computed.pricedQuote.freightAmount,
          total: computed.pricedQuote.total,
          blended_margin: computed.pricedQuote.blendedMargin,
          prices_live: live.live,
          live_snapshot_at: new Date(live.at),
        },
      });

      for (const det of computed.pricedLineDetails) {
        await tx.quoteLine.create({
          data: {
            tenant_id: params.tenantId,
            version_id: versionId,
            line_no: det.priced.lineNo,
            rfq_line_id: det.input.rfqLineId ?? null,
            raw_buyer_text: det.input.rawBuyerText,
            catalog_item_id: det.priced.catalogItemId,
            sku_snapshot: det.skuSnapshot,
            mpn_snapshot: det.mpnSnapshot,
            description_snapshot: det.descriptionSnapshot,
            requested_qty: det.priced.requestedQty,
            requested_uom: det.priced.requestedUom,
            qty: det.priced.qty,
            uom: det.priced.uom,
            conversion_factor: det.priced.conversionFactor,
            base_qty: det.priced.baseQty,
            unit_price: det.priced.unitPrice,
            price_source: det.priced.priceSource,
            price_source_ref: det.priced.priceSourceRef,
            price_explanation: det.priced.priceExplanation,
            unit_cost: det.priced.unitCost,
            cost_source: det.priced.costSource,
            extended_price: det.priced.extendedPrice,
            margin: det.priced.margin,
            stock_available: det.stockAvailable,
            match_stage: det.input.matchStage,
            match_confidence: det.input.matchConfidence?.toFixed(3) ?? null,
            alternatives: (det.input.alternatives ?? []) as object,
            is_freight: det.priced.isFreight,
            note: det.input.note ?? null,
          },
        });
      }

      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: pre.rfq.id,
          stage: 'price.draft',
          attempt: 1,
          status: 'ok',
          output: { quotationId, versionId, quoteNumber } as object,
          started_at: new Date(),
          finished_at: new Date(),
        },
      });

      await tx.rfq.update({
        where: { id: pre.rfq.id },
        data: { stage: 'price.draft' },
      });
    });

    await this.rulesQueue.add(
      'rules.check',
      { tenantId: params.tenantId, entityId: pre.rfq.id, requestId: params.requestId },
      { ...DEFAULT_JOB_OPTS, jobId: `rules:${params.tenantId}:${pre.rfq.id}` },
    );

    return quotationId;
  }

  /** Job 8: rules.check (§15.6, §23.3 metering) */
  async runRulesCheck(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    let shouldNotify = false;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: params.rfqId } });
      if (!rfq || rfq.stage !== 'price.draft') return;

      const quotation = await tx.quotation.findFirst({ where: { rfq_id: rfq.id } });
      if (!quotation) return;
      const version = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: params.tenantId,
            quotation_id: quotation.id,
            version: quotation.current_version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!version) return;

      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version,
        live: null,
        incrementRowVersion: false,
      });

      const period = new Date().toISOString().slice(0, 7);
      const lineCount = version.lines.filter((l) => !l.is_freight).length;
      const docUnits = Math.max(1, Math.ceil(lineCount / BILLING_UNIT_LINES));

      await tx.$executeRaw`
        INSERT INTO public.usage_meters (tenant_id, period, metric, value)
        VALUES (${params.tenantId}::uuid, ${period}, 'document_units', ${docUnits})
        ON CONFLICT (tenant_id, period, metric)
        DO UPDATE SET value = public.usage_meters.value + EXCLUDED.value, updated_at = now()
      `;
      await tx.$executeRaw`
        INSERT INTO public.usage_meters (tenant_id, period, metric, value)
        VALUES (${params.tenantId}::uuid, ${period}, 'lines', ${lineCount})
        ON CONFLICT (tenant_id, period, metric)
        DO UPDATE SET value = public.usage_meters.value + EXCLUDED.value, updated_at = now()
      `;

      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: rfq.id,
          stage: 'rules.check',
          attempt: 1,
          status: 'ok',
          output: { versionId: version.id, docUnits, lineCount } as object,
          started_at: new Date(),
          finished_at: new Date(),
        },
      });

      await tx.rfq.update({
        where: { id: rfq.id },
        data: { status: 'drafted', stage: 'rules.check', drafted_at: new Date() },
      });
      shouldNotify = true;
    });

    if (shouldNotify) {
      await this.notifyQueue.add(
        'notify.draft',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `notify:${params.tenantId}:${params.rfqId}` },
      );
    }
  }

  /** Job 9: notify.draft */
  async runNotifyDraft(params: { tenantId: string; rfqId: string }): Promise<void> {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: params.rfqId } });
      if (!rfq) return;
      await tx.notification.create({
        data: {
          tenant_id: params.tenantId,
          user_id: rfq.owner_user_id,
          kind: 'rfq.new',
          payload: { rfqId: rfq.id },
        },
      });
      await tx.rfq.update({
        where: { id: rfq.id },
        data: { stage: 'notify.draft' },
      });
    });
    this.events.emitToTenant(params.tenantId, 'rfq.new', { id: params.rfqId });
  }

  private async recomputeVersionInTx(
    tx: TenantTx,
    params: {
      tenantId: string;
      quotation: { id: string; customer_id: string | null };
      version: {
        id: string;
        row_version: number;
        header: unknown;
        freight: unknown;
        lines: Array<{
          id: string;
          line_no: number;
          rfq_line_id: string | null;
          raw_buyer_text: string | null;
          catalog_item_id: string | null;
          requested_qty: unknown;
          requested_uom: string | null;
          unit_price: unknown;
          price_source: string;
          match_stage: string | null;
          match_confidence: unknown;
          alternatives: unknown;
          is_freight: boolean;
          note: string | null;
        }>;
      };
      live: Awaited<ReturnType<ErpService['fetchLiveSnapshot']>> | null;
      incrementRowVersion: boolean;
    },
  ) {
    const hdr = (params.version.header ?? {}) as { shipTo?: string | null; requestedDate?: string | null };
    const freight = (params.version.freight ?? null) as FreightConfig | null;

    const lineInputs: RecomputeLineInput[] = params.version.lines.map((l) => ({
      lineId: l.id,
      lineNo: l.line_no,
      rfqLineId: l.rfq_line_id,
      rawBuyerText: l.raw_buyer_text,
      catalogItemId: l.catalog_item_id,
      requestedQty: l.requested_qty !== null ? String(l.requested_qty) : null,
      requestedUom: l.requested_uom,
      manualUnitPrice: l.price_source === 'MANUAL' ? String(l.unit_price) : null,
      priceSourceOverride: l.price_source === 'MANUAL' ? 'MANUAL' : null,
      matchStage: l.match_stage,
      matchConfidence: l.match_confidence !== null ? Number(l.match_confidence) : null,
      hasAttributeConflict: false,
      sourceVia: null,
      alternatives: l.alternatives,
      isFreight: l.is_freight,
      note: l.note,
    }));

    const computed = await this.pricing.priceAndEvaluate(tx, {
      tenantId: params.tenantId,
      customerId: params.quotation.customer_id,
      header: { shipTo: hdr.shipTo ?? null, requestedDate: hdr.requestedDate ?? null },
      freight,
      live: params.live,
      lines: lineInputs,
    });

    for (const det of computed.pricedLineDetails) {
      if (!det.input.lineId) continue;
      await tx.quoteLine.update({
        where: { id: det.input.lineId },
        data: {
          sku_snapshot: det.skuSnapshot,
          mpn_snapshot: det.mpnSnapshot,
          description_snapshot: det.descriptionSnapshot,
          qty: det.priced.qty,
          uom: det.priced.uom,
          conversion_factor: det.priced.conversionFactor,
          base_qty: det.priced.baseQty,
          unit_price: det.priced.unitPrice,
          price_source: det.priced.priceSource,
          price_source_ref: det.priced.priceSourceRef,
          price_explanation: det.priced.priceExplanation,
          unit_cost: det.priced.unitCost,
          cost_source: det.priced.costSource,
          extended_price: det.priced.extendedPrice,
          margin: det.priced.margin,
          stock_available: det.stockAvailable,
          updated_at: new Date(),
        },
      });
    }

    await tx.quoteException.deleteMany({ where: { version_id: params.version.id } });
    for (const ex of computed.exceptions) {
      await tx.quoteException.create({
        data: {
          tenant_id: params.tenantId,
          version_id: params.version.id,
          line_id: ex.lineId ?? null,
          code: ex.code,
          severity: ex.severity,
          message: ex.message,
          data: (ex.data ?? null) as object,
        },
      });
    }

    await tx.quoteVersion.update({
      where: { id: params.version.id },
      data: {
        subtotal: computed.pricedQuote.subtotal,
        freight_amount: computed.pricedQuote.freightAmount,
        total: computed.pricedQuote.total,
        blended_margin: computed.pricedQuote.blendedMargin,
        ...(params.incrementRowVersion ? { row_version: params.version.row_version + 1 } : {}),
        ...(params.live ? { prices_live: params.live.live, live_snapshot_at: new Date(params.live.at) } : {}),
        updated_at: new Date(),
      },
    });
  }

  async getFullQuote(tenantId: string, quotationId: string, versionNum?: number) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const targetVer = versionNum ?? q.current_version;
      const version = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: tenantId,
            quotation_id: q.id,
            version: targetVer,
          },
        },
        include: {
          lines: { orderBy: { line_no: 'asc' } },
          exceptions: { orderBy: { created_at: 'asc' } },
        },
      });
      if (!version) throw new AppError('NOT_FOUND', 'Quote version not found', HttpStatus.NOT_FOUND);
      return { quotation: q, version };
    });
  }

  private async loadEditableVersion(tx: TenantTx, tenantId: string, quotationId: string, expectedRowVersion: number) {
    const q = await tx.quotation.findUnique({ where: { id: quotationId } });
    if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
    const v = await tx.quoteVersion.findUnique({
      where: {
        tenant_id_quotation_id_version: {
          tenant_id: tenantId,
          quotation_id: q.id,
          version: q.current_version,
        },
      },
      include: { lines: { orderBy: { line_no: 'asc' } }, exceptions: true },
    });
    if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);
    if (v.frozen_at) {
      throw new AppError('INVALID_TRANSITION', 'Quote version is frozen; create a new version to edit', HttpStatus.CONFLICT);
    }
    if (v.row_version !== expectedRowVersion) {
      throw new AppError('VERSION_CONFLICT', 'Quote was modified concurrently', HttpStatus.CONFLICT, {
        currentRowVersion: v.row_version,
        quotation: q,
        version: v,
      });
    }
    return { quotation: q, version: v };
  }

  async openInReview(tenantId: string, quotationId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q || q.status !== 'draft') return null;
      await tx.quotation.update({ where: { id: q.id }, data: { status: 'in_review' } });
      await tx.quoteVersion.updateMany({
        where: { quotation_id: q.id, version: q.current_version, status: 'draft' },
        data: { status: 'in_review' },
      });
      return true;
    });
  }

  async editHeader(params: {
    tenantId: string;
    quotationId: string;
    userId: string;
    rowVersion: number;
    patch: {
      customerId?: string | null;
      shipTo?: string | null;
      requestedDate?: string | null;
      validityDays?: number;
      terms?: string | null;
      notes?: string | null;
      freight?: FreightConfig | null;
    };
  }) {
    const updated = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const nextCustomerId =
        params.patch.customerId !== undefined ? params.patch.customerId : quotation.customer_id;

      if (params.patch.customerId !== undefined) {
        await tx.quotation.update({
          where: { id: quotation.id },
          data: { customer_id: nextCustomerId, status: version.status === 'draft' ? 'in_review' : version.status },
        });
      }

      const hdr = (version.header ?? {}) as Record<string, unknown>;
      if (nextCustomerId && nextCustomerId !== quotation.customer_id) {
        const cust = await tx.customer.findUnique({ where: { id: nextCustomerId } });
        if (cust) {
          hdr.customerName = cust.name;
          hdr.customerErpId = cust.erp_customer_id;
          hdr.terms = cust.terms ?? hdr.terms;
        }
      }
      if (params.patch.shipTo !== undefined) hdr.shipTo = params.patch.shipTo;
      if (params.patch.requestedDate !== undefined) hdr.requestedDate = params.patch.requestedDate;
      if (params.patch.terms !== undefined) hdr.terms = params.patch.terms;
      if (params.patch.notes !== undefined) hdr.notes = params.patch.notes;
      if (params.patch.validityDays !== undefined) {
        hdr.validUntil = new Date(Date.now() + params.patch.validityDays * 86_400_000)
          .toISOString()
          .slice(0, 10);
      }

      const nextFreight = params.patch.freight !== undefined ? params.patch.freight : version.freight;
      await tx.quoteVersion.update({
        where: { id: version.id },
        data: {
          header: hdr as object,
          freight: nextFreight as object,
          status: version.status === 'draft' ? 'in_review' : version.status,
        },
      });

      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });

      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation: { id: quotation.id, customer_id: nextCustomerId },
        version: { ...version, header: hdr, freight: nextFreight, lines: refreshedLines },
        live: null,
        incrementRowVersion: true,
      });

      return true;
    });
    void updated;
    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async editLine(params: {
    tenantId: string;
    quotationId: string;
    lineId: string;
    rowVersion: number;
    patch: {
      qty?: string;
      uom?: string;
      unitPrice?: string;
      manualPriceReason?: string;
      note?: string | null;
    };
  }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const target = version.lines.find((l) => l.id === params.lineId);
      if (!target) throw new AppError('NOT_FOUND', 'Line not found', HttpStatus.NOT_FOUND);

      await tx.quoteLine.update({
        where: { id: target.id },
        data: {
          ...(params.patch.qty !== undefined ? { requested_qty: params.patch.qty } : {}),
          ...(params.patch.uom !== undefined ? { requested_uom: params.patch.uom } : {}),
          ...(params.patch.unitPrice !== undefined
            ? {
                unit_price: params.patch.unitPrice,
                price_source: 'MANUAL',
                price_explanation: params.patch.manualPriceReason ?? 'Manual price override',
              }
            : {}),
          ...(params.patch.note !== undefined ? { note: params.patch.note } : {}),
        },
      });

      if (version.status === 'draft') {
        await tx.quoteVersion.update({ where: { id: version.id }, data: { status: 'in_review' } });
        await tx.quotation.update({ where: { id: quotation.id }, data: { status: 'in_review' } });
      }

      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });
      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version: { ...version, lines: refreshedLines },
        live: null,
        incrementRowVersion: true,
      });
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async swapLineItem(params: {
    tenantId: string;
    quotationId: string;
    lineId: string;
    rowVersion: number;
    catalogItemId: string;
  }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const item = await tx.catalogItem.findUnique({ where: { id: params.catalogItemId } });
      if (!item) throw new AppError('NOT_FOUND', 'Catalog item not found', HttpStatus.NOT_FOUND);

      await tx.quoteLine.update({
        where: { id: params.lineId },
        data: {
          catalog_item_id: item.id,
          match_stage: 'MANUAL',
          match_confidence: '1.000',
          price_source: 'CATALOG_BASE',
        },
      });

      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });
      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version: { ...version, lines: refreshedLines },
        live: null,
        incrementRowVersion: true,
      });
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async addLine(params: {
    tenantId: string;
    quotationId: string;
    rowVersion: number;
    body: { catalogItemId?: string; rawBuyerText?: string; qty: string; uom: string; unitPrice?: string; note?: string };
  }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const maxLineNo = version.lines.reduce((m, l) => Math.max(m, l.line_no), 0);
      await tx.quoteLine.create({
        data: {
          tenant_id: params.tenantId,
          version_id: version.id,
          line_no: maxLineNo + 1,
          raw_buyer_text: params.body.rawBuyerText ?? 'Added line',
          catalog_item_id: params.body.catalogItemId ?? null,
          requested_qty: params.body.qty,
          requested_uom: params.body.uom,
          qty: params.body.qty,
          uom: params.body.uom,
          base_qty: params.body.qty,
          unit_price: params.body.unitPrice ?? '0.000000',
          price_source: params.body.unitPrice ? 'MANUAL' : 'CATALOG_BASE',
          extended_price: '0.00',
          match_stage: params.body.catalogItemId ? 'MANUAL' : null,
          match_confidence: params.body.catalogItemId ? '1.000' : '0.000',
          note: params.body.note ?? null,
        },
      });
      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });
      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version: { ...version, lines: refreshedLines },
        live: null,
        incrementRowVersion: true,
      });
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async deleteLine(params: { tenantId: string; quotationId: string; lineId: string; rowVersion: number }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      await tx.quoteLine.delete({ where: { id: params.lineId } });
      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });
      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version: { ...version, lines: refreshedLines },
        live: null,
        incrementRowVersion: true,
      });
    });
    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async submit(params: { tenantId: string; quotationId: string; userId: string; rowVersion: number }) {
    const res = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const exList = version.exceptions.map((e) => ({
        code: e.code as Parameters<typeof classifySubmission>[0][number]['code'],
        severity: e.severity as 'info' | 'warning' | 'critical',
        message: e.message,
      }));
      const gate = classifySubmission(exList);
      if (!gate.canSubmit) {
        throw new AppError('BLOCKING_EXCEPTIONS', 'Resolve blocking exceptions before submitting', HttpStatus.BAD_REQUEST, {
          blockingCodes: gate.blockingCodes,
        });
      }

      const nextStatus: QuoteVersionStatus = gate.requiresManagerApproval ? 'awaiting_approval' : 'approved';
      const now = new Date();

      await tx.quoteVersion.update({
        where: { id: version.id },
        data: {
          status: nextStatus,
          frozen_at: now,
          submitted_by: params.userId,
          ...(nextStatus === 'approved' ? { approved_by: params.userId, approved_at: now } : {}),
        },
      });
      await tx.quotation.update({
        where: { id: quotation.id },
        data: { status: nextStatus },
      });

      if (nextStatus === 'approved') {
        const draftRun = quotation.rfq_id
          ? await tx.stageRun.findFirst({
              where: { rfq_id: quotation.rfq_id, stage: 'match.lines', status: 'ok' },
            })
          : null;
        const matchList = (draftRun?.output ?? []) as unknown as MatchResult[];
        const rfqLines = quotation.rfq_id
          ? await tx.rfqLine.findMany({ where: { rfq_id: quotation.rfq_id } })
          : [];
        const rfqLineById = new Map(rfqLines.map((rl) => [rl.id, rl]));

        await this.matching.recordApprovalLearning(tx, {
          tenantId: params.tenantId,
          customerId: quotation.customer_id,
          userId: params.userId,
          lines: version.lines.map((ql) => {
            const mr = matchList.find((m) => m.lineNo === ql.line_no);
            const rl = ql.rfq_line_id ? rfqLineById.get(ql.rfq_line_id) : undefined;
            return {
              rawBuyerText: ql.raw_buyer_text,
              finalCatalogItemId: ql.catalog_item_id,
              matchStage: ql.match_stage,
              draftCatalogItemId: mr?.chosen?.catalogItemId ?? null,
              partNumberRaw: rl?.part_number_raw ?? null,
            };
          }),
        });
      }

      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: `quote.${nextStatus}`,
        entity: 'quote_version',
        entityId: version.id,
      });

      return { nextStatus };
    });

    if (res.nextStatus === 'awaiting_approval') {
      this.events.emitToTenant(params.tenantId, 'approval.requested', { id: params.quotationId });
    } else {
      this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    }

    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async managerDecision(params: {
    tenantId: string;
    quotationId: string;
    userId: string;
    decision: 'approve' | 'reject';
    note?: string;
  }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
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
        include: { lines: { orderBy: { line_no: 'asc' } }, exceptions: true },
      });
      if (!v || v.status !== 'awaiting_approval') {
        throw new AppError('INVALID_TRANSITION', 'Version is not awaiting approval', HttpStatus.CONFLICT);
      }

      if (params.decision === 'approve') {
        await tx.quoteVersion.update({
          where: { id: v.id },
          data: {
            status: 'approved',
            approved_by: params.userId,
            approved_at: new Date(),
            approval_note: params.note ?? null,
          },
        });
        await tx.quotation.update({ where: { id: q.id }, data: { status: 'approved' } });
        await this.matching.recordApprovalLearning(tx, {
          tenantId: params.tenantId,
          customerId: q.customer_id,
          userId: params.userId,
          lines: v.lines.map((ql) => ({
            rawBuyerText: ql.raw_buyer_text,
            finalCatalogItemId: ql.catalog_item_id,
            matchStage: ql.match_stage,
            draftCatalogItemId: ql.catalog_item_id,
          })),
        });
        await this.audit.log(tx, {
          tenantId: params.tenantId,
          actorType: 'user',
          actorId: params.userId,
          action: 'quote.approved',
          entity: 'quote_version',
          entityId: v.id,
          after: { note: params.note },
        });
      } else {
        // Reject never unfreezes v_n; creates v_{n+1} in_review (§16.3)
        await tx.quoteVersion.update({
          where: { id: v.id },
          data: { status: 'superseded', approval_note: params.note ?? null },
        });
        const newVerNum = v.version + 1;
        const newVerId = crypto.randomUUID();
        await tx.quoteVersion.create({
          data: {
            id: newVerId,
            tenant_id: params.tenantId,
            quotation_id: q.id,
            version: newVerNum,
            status: 'in_review',
            row_version: 1,
            header: v.header as object,
            freight: v.freight as object,
            subtotal: v.subtotal,
            freight_amount: v.freight_amount,
            total: v.total,
            blended_margin: v.blended_margin,
            prices_live: v.prices_live,
            live_snapshot_at: v.live_snapshot_at,
          },
        });
        for (const line of v.lines) {
          await tx.quoteLine.create({
            data: {
              tenant_id: params.tenantId,
              version_id: newVerId,
              line_no: line.line_no,
              rfq_line_id: line.rfq_line_id,
              raw_buyer_text: line.raw_buyer_text,
              catalog_item_id: line.catalog_item_id,
              sku_snapshot: line.sku_snapshot,
              mpn_snapshot: line.mpn_snapshot,
              description_snapshot: line.description_snapshot,
              requested_qty: line.requested_qty,
              requested_uom: line.requested_uom,
              qty: line.qty,
              uom: line.uom,
              conversion_factor: line.conversion_factor,
              base_qty: line.base_qty,
              unit_price: line.unit_price,
              price_source: line.price_source,
              price_source_ref: line.price_source_ref,
              price_explanation: line.price_explanation,
              unit_cost: line.unit_cost,
              cost_source: line.cost_source,
              extended_price: line.extended_price,
              margin: line.margin,
              lead_time_days: line.lead_time_days,
              stock_available: line.stock_available,
              match_stage: line.match_stage,
              match_confidence: line.match_confidence,
              alternatives: line.alternatives as object,
              is_freight: line.is_freight,
              note: line.note,
            },
          });
        }
        await tx.quotation.update({
          where: { id: q.id },
          data: { current_version: newVerNum, status: 'in_review' },
        });
        await this.audit.log(tx, {
          tenantId: params.tenantId,
          actorType: 'user',
          actorId: params.userId,
          action: 'quote.rejected',
          entity: 'quote_version',
          entityId: v.id,
          after: { newVersion: newVerNum, note: params.note },
        });
      }
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async createNewVersion(tenantId: string, quotationId: string, userId: string) {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: tenantId,
            quotation_id: q.id,
            version: q.current_version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);
      const curStatus = v.status as QuoteVersionStatus;
      if (!ALLOWED_TRANSITIONS[curStatus].includes('superseded')) {
        throw new AppError('INVALID_TRANSITION', `Cannot create new version from status ${curStatus}`, HttpStatus.CONFLICT);
      }

      await tx.quoteVersion.update({ where: { id: v.id }, data: { status: 'superseded' } });
      const nextVer = v.version + 1;
      const newVerId = crypto.randomUUID();
      await tx.quoteVersion.create({
        data: {
          id: newVerId,
          tenant_id: tenantId,
          quotation_id: q.id,
          version: nextVer,
          status: 'draft',
          row_version: 1,
          header: v.header as object,
          freight: v.freight as object,
          subtotal: v.subtotal,
          freight_amount: v.freight_amount,
          total: v.total,
          blended_margin: v.blended_margin,
        },
      });
      for (const line of v.lines) {
        await tx.quoteLine.create({
          data: {
            tenant_id: tenantId,
            version_id: newVerId,
            line_no: line.line_no,
            rfq_line_id: line.rfq_line_id,
            raw_buyer_text: line.raw_buyer_text,
            catalog_item_id: line.catalog_item_id,
            sku_snapshot: line.sku_snapshot,
            mpn_snapshot: line.mpn_snapshot,
            description_snapshot: line.description_snapshot,
            requested_qty: line.requested_qty,
            requested_uom: line.requested_uom,
            qty: line.qty,
            uom: line.uom,
            conversion_factor: line.conversion_factor,
            base_qty: line.base_qty,
            unit_price: line.unit_price,
            price_source: line.price_source,
            price_source_ref: line.price_source_ref,
            price_explanation: line.price_explanation,
            unit_cost: line.unit_cost,
            cost_source: line.cost_source,
            extended_price: line.extended_price,
            margin: line.margin,
            match_stage: line.match_stage,
            match_confidence: line.match_confidence,
            alternatives: line.alternatives as object,
            is_freight: line.is_freight,
            note: line.note,
          },
        });
      }
      await tx.quotation.update({ where: { id: q.id }, data: { current_version: nextVer, status: 'draft' } });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'quote.new_version',
        entity: 'quotation',
        entityId: q.id,
        after: { version: nextVer },
      });
    });
    return this.getFullQuote(tenantId, quotationId);
  }

  async markSent(tenantId: string, quotationId: string, userId: string) {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (q.status !== 'approved') {
        throw new AppError('INVALID_TRANSITION', 'Quote must be approved before marking sent', HttpStatus.CONFLICT);
      }
      const now = new Date();
      await tx.quoteVersion.updateMany({
        where: { quotation_id: q.id, version: q.current_version },
        data: { status: 'sent', sent_at: now, sent_by: userId },
      });
      await tx.quotation.update({ where: { id: q.id }, data: { status: 'sent' } });
      await this.followups.scheduleForSentQuote(tx, tenantId, q.id);
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'quote.sent',
        entity: 'quotation',
        entityId: q.id,
      });
    });
    this.events.emitToTenant(tenantId, 'quote.updated', { id: quotationId });
    return this.getFullQuote(tenantId, quotationId);
  }

  async refreshLive(tenantId: string, quotationId: string) {
    const pre = await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: tenantId,
            quotation_id: q.id,
            version: q.current_version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);
      if (v.frozen_at) throw new AppError('INVALID_TRANSITION', 'Version is frozen', HttpStatus.CONFLICT);
      const cust = q.customer_id ? await tx.customer.findUnique({ where: { id: q.customer_id } }) : null;
      const itemIds = v.lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
      const items = itemIds.length
        ? await tx.catalogItem.findMany({ where: { id: { in: itemIds } }, select: { erp_item_id: true } })
        : [];
      return { q, v, erpCustomerId: cust?.erp_customer_id ?? null, erpItemIds: items.map((i) => i.erp_item_id) };
    });

    const live = await this.erp.fetchLiveSnapshot(tenantId, pre.erpCustomerId, pre.erpItemIds);
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await this.recomputeVersionInTx(tx, {
        tenantId,
        quotation: pre.q,
        version: pre.v,
        live,
        incrementRowVersion: true,
      });
    });
    this.events.emitToTenant(tenantId, 'quote.updated', { id: quotationId });
    return this.getFullQuote(tenantId, quotationId);
  }

  async renderPdf(tenantId: string, quotationId: string) {
    const data = await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: tenantId,
            quotation_id: q.id,
            version: q.current_version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } });
      const tenantRow = await tx.$queryRaw<Array<{ name: string }>>`
        SELECT name FROM platform.tenants WHERE id = ${tenantId}::uuid
      `;
      return { q, v, settings, tenantName: tenantRow[0]?.name ?? 'Distributor' };
    });

    const pdfKey = `quotes/${tenantId}/${data.q.id}/v${data.v.version}.pdf`;
    if (data.v.frozen_at && data.v.pdf_key) {
      const url = await this.storage.getPresignedGetUrl(data.v.pdf_key, 900);
      return { url, pdfKey: data.v.pdf_key, sha256: data.v.pdf_sha256 };
    }

    const hdr = (data.v.header ?? {}) as Record<string, string | null>;
    const branding = (data.settings?.branding ?? {}) as Record<string, string | null>;
    const putUrl = await this.storage.getPresignedPutUrl(pdfKey, 'application/pdf', 600);

    const rendered = await this.sidecar.renderQuotePdf({
      uploadUrl: putUrl,
      model: {
        companyName: branding.companyName ?? data.tenantName,
        companyAddress: branding.address ?? '',
        primaryColor: branding.primaryColor ?? '#0f172a',
        accentColor: branding.accentColor ?? '#2563eb',
        footerNote: branding.footerNote ?? 'Thank you for your business.',
        termsText: branding.termsText ?? '',
        quoteNumber: data.q.quote_number,
        version: data.v.version,
        quoteDate: data.v.created_at.toISOString().slice(0, 10),
        validUntil: hdr.validUntil ?? '',
        buyerReference: hdr.buyerReference ?? '',
        customerName: hdr.customerName ?? 'Customer',
        contactName: hdr.contactName ?? '',
        contactEmail: hdr.contactEmail ?? '',
        terms: hdr.terms ?? '',
        shipTo: hdr.shipTo ?? '',
        requestedDate: hdr.requestedDate ?? '',
        lines: data.v.lines.map((l) => ({
          line_no: l.line_no,
          sku: l.sku_snapshot ?? '-',
          description: l.description_snapshot ?? l.raw_buyer_text ?? '',
          qty: Number(l.qty).toString(),
          uom: l.uom,
          unit_price: Number(l.unit_price).toFixed(2),
          extended_price: Number(l.extended_price).toFixed(2),
          note: l.note,
        })),
        subtotal: Number(data.v.subtotal ?? 0).toFixed(2),
        freightAmount: Number(data.v.freight_amount ?? 0).toFixed(2),
        total: Number(data.v.total ?? 0).toFixed(2),
        currency: String(hdr.currency ?? 'USD'),
        notes: hdr.notes ?? '',
      },
    });

    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.quoteVersion.update({
        where: { id: data.v.id },
        data: {
          pdf_key: pdfKey,
          pdf_sha256: rendered.sha256,
          pdf_template_ver: rendered.templateVersion,
        },
      });
    });

    const url = await this.storage.getPresignedGetUrl(pdfKey, 900);
    return { url, pdfKey, sha256: rendered.sha256, pages: rendered.pages };
  }

  async buildReplyText(tenantId: string, quotationId: string) {
    const { quotation, version } = await this.getFullQuote(tenantId, quotationId);
    const hdr = (version.header ?? {}) as Record<string, string | null>;
    const lineCount = version.lines.filter((l) => !l.is_freight).length;
    const notes = version.exceptions
      .filter((e) => e.code === 'BROKEN_PACK_WARNING' || e.code === 'INSUFFICIENT_STOCK')
      .map((e) => e.message);

    const text = [
      `Hi ${hdr.contactName || 'there'},`,
      '',
      `Please find attached Quote ${quotation.quote_number} (v${version.version}) for ${lineCount} line(s), totaling $${Number(version.total ?? 0).toFixed(2)} (valid until ${hdr.validUntil ?? 'TBD'}).`,
      ...(notes.length > 0 ? ['', 'Please note:', ...notes.map((n) => `- ${n}`)] : []),
      '',
      'Let us know if you have any questions or would like to proceed.',
    ].join('\n');

    const html = `<p>Hi ${hdr.contactName || 'there'},</p><p>Please find attached Quote <strong>${quotation.quote_number}</strong> (v${version.version}) for ${lineCount} line(s), totaling <strong>$${Number(version.total ?? 0).toFixed(2)}</strong> (valid until ${hdr.validUntil ?? 'TBD'}).</p>${
      notes.length > 0 ? `<p>Please note:</p><ul>${notes.map((n) => `<li>${n}</li>`).join('')}</ul>` : ''
    }<p>Let us know if you have any questions or would like to proceed.</p>`;

    return { text, html, subject: `Re: Quote ${quotation.quote_number}` };
  }

  async draftClarification(tenantId: string, rfqId: string, userId: string) {
    const data = await this.tenancy.withTenant(tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId }, include: { lines: true } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);
      const q = await tx.quotation.findFirst({ where: { rfq_id: rfqId } });
      const v = q
        ? await tx.quoteVersion.findUnique({
            where: {
              tenant_id_quotation_id_version: {
                tenant_id: tenantId,
                quotation_id: q.id,
                version: q.current_version,
              },
            },
            include: { exceptions: true },
          })
        : null;
      return { rfq, q, v };
    });

    const missingFields = (data.v?.exceptions ?? [])
      .filter((e) => e.severity === 'critical' || e.code === 'MISSING_REQUIRED_FIELDS')
      .map((e) => e.message);

    const { output } = await this.llm.run<DraftClarificationOutput>(
      'draft_clarification',
      { quoteNumber: data.q?.quote_number ?? data.rfq.id, missingFields },
      { tenantId, rfqId },
    );

    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.rfq.update({ where: { id: rfqId }, data: { status: 'needs_buyer' } });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'rfq.clarify_drafted',
        entity: 'rfq',
        entityId: rfqId,
      });
    });

    return output;
  }
}

