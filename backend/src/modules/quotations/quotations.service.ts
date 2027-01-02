import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  BILLING_UNIT_LINES,
  Evidence,
  ExtractedHeader,
  FreightConfig,
  LiveCommercialSnapshot,
  MatchDecision,
  MatchResult,
  QuoteVersionStatus,
} from '@cd/contracts';
import { classifySubmission } from '@cd/pricing';
import { Prisma, QuoteLine, Rfq } from '@prisma/client';
import { DEFAULT_PACK, evidenceFor, loadDefaultPack, withoutQuantity } from '@cd/vertical-packs';
import { Decimal } from 'decimal.js';
import { rememberSentQuote } from '../pricing/price-memory.js';
import { chunks } from '../../common/chunks.js';
import { firstName, inMoney, longDate, notSaid } from '../../common/buyer-words.js';
import { AppError } from '../../common/errors.js';
import { erpNumberOf } from '../customers/new-customer.js';
import { AuditService } from '../audit/audit.service.js';
import { ErpService } from '../erp/erp.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { FollowupsService, QUOTE_REVISED } from '../followups/followups.service.js';
import { retireAcceptanceOrders } from '../orders/acceptance.js';
import { LlmService } from '../llm/llm.service.js';
import { DraftClarificationOutput } from '../llm/llm.types.js';
import { approvalSettled, tellApprovers, tellSubmitter } from '../notifications/approval-notices.js';
import { MatchingService } from '../matching/matching.service.js';
import { QuotePricingService, RecomputeLineInput } from '../pricing/quote-pricing.service.js';
import { StorageService } from '../storage/storage.service.js';
import { assertCustomer } from '../tenancy/belongs.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { inTurn } from '../understanding/turns.js';
import { askedItem, type BuyerChange } from '../understanding/buyer-changes.js';
import { differsFromRequest } from './line-words.js';
import { lockRfqStage } from '../understanding/rfq-lock.js';
import { SidecarClient } from '../understanding/sidecar.client.js';

const ALLOWED_TRANSITIONS: Record<QuoteVersionStatus, QuoteVersionStatus[]> = {
  draft: ['in_review', 'awaiting_approval', 'approved'],
  in_review: ['awaiting_approval', 'approved'],
  awaiting_approval: ['approved', 'in_review', 'superseded'],
  approved: ['sent', 'superseded'],
  sent: ['superseded'],
  superseded: [],
};

/** Changes to one quote happen one after the other, so none is checked against figures another is replacing. */
async function lockQuotation(tx: TenantTx, quotationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM public.quotations WHERE id = ${quotationId}::uuid FOR UPDATE`;
}

/** A price a person or a vendor set stays put when the quote is repriced; catalog and ERP prices follow their source. */
function fixedPriceOf(l: {
  price_source: string;
  price_source_ref: string | null;
  unit_price: unknown;
  unit_cost: unknown;
  cost_source: string | null;
}): RecomputeLineInput['fixedPrice'] {
  if (l.price_source === 'MANUAL' && Number(l.unit_price) > 0) return { source: 'MANUAL', unitPrice: String(l.unit_price) };
  if (l.price_source === 'VENDOR_QUOTE') {
    return {
      source: 'VENDOR_QUOTE',
      unitPrice: String(l.unit_price),
      unitCost: l.unit_cost === null ? null : String(l.unit_cost),
      costSource: l.cost_source,
      ref: l.price_source_ref,
    };
  }
  return null;
}

/** The changes waiting on an answer to a quote. */
function changesToApply(rfq: Rfq | null): { quotationId: string; changes: BuyerChange[] } {
  const changes = (rfq?.header as { changes?: BuyerChange[] } | undefined)?.changes ?? [];
  if (!rfq) throw new AppError('NOT_FOUND', 'Request not found', HttpStatus.NOT_FOUND);
  if (rfq.status !== 'needs_attention' || !rfq.related_quote_id || changes.length === 0) {
    throw new AppError('INVALID_TRANSITION', 'There are no changes waiting on this email', HttpStatus.CONFLICT);
  }
  return { quotationId: rfq.related_quote_id, changes };
}

/** A quote can change after the buyer answered it. Then their "line 2" may be another item by now. */
function assertStillThere(changes: readonly BuyerChange[], lines: readonly QuoteLine[]) {
  const at = (c: BuyerChange) => {
    const line = lines.find((l) => l.line_no === c.lineNo && (l.description_snapshot ?? l.raw_buyer_text ?? '') === c.item);
    if (line) return line;
    throw new AppError('INVALID_TRANSITION', `Line ${c.lineNo} of the quote is not what the buyer answered to any more. Open the quote and make the changes there.`, HttpStatus.CONFLICT);
  };
  for (const c of changes) if (c.action !== 'add') at(c);
  return at;
}

/** What a customer pays by when nothing else is agreed. */
const USUAL_TERMS = 'Net 30';

const isoDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

/** The header with a date the buyer can still answer by: the one it has, or a full period from today. */
async function withOpenDate(tx: TenantTx, header: Prisma.JsonValue, renew: 'when passed' | 'always'): Promise<Record<string, unknown>> {
  const hdr = { ...((header ?? {}) as Record<string, unknown>) };
  const settings = await tx.tenantSettings.findFirst({ select: { quote_validity_days: true } });
  const full = isoDay(settings?.quote_validity_days ?? 30);
  const has = typeof hdr.validUntil === 'string' ? hdr.validUntil : '';
  if (has < isoDay() || (renew === 'always' && has < full)) hdr.validUntil = full;
  return hdr;
}

/** A line carried into a new version, with everything it was matched and priced on. */
function copyLine(line: QuoteLine, versionId: string): Prisma.QuoteLineCreateManyInput {
  const { id: _id, created_at: _created, updated_at: _updated, ...rest } = line;
  return {
    ...rest,
    version_id: versionId,
    alternatives: (line.alternatives ?? undefined) as Prisma.InputJsonValue | undefined,
    match_evidence: (line.match_evidence ?? undefined) as Prisma.InputJsonValue | undefined,
  };
}

/** Fastener prices go below a cent, so a unit price is printed in full: 0.0375, but 1.50. */
export function printUnitPrice(value: { toString(): string } | string): string {
  const [whole, frac = ''] = new Decimal(value.toString()).toFixed(6).split('.');
  return `${whole}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
}

const escapeHtml = (v: unknown) =>
  String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** How long the ERP's prices and stock are taken for what it would say now. */
const LIVE_FOR_MS = 24 * 3_600_000;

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
  async runPriceDraft(params: { tenantId: string; rfqId: string; requestId: string; orBusy?: boolean }): Promise<string | null> {
    const pre = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      // Saved on an earlier try that failed before the next job was queued.
      if (rfq?.stage === 'price.draft') return 'saved' as const;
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

    const checkRules = async () =>
      this.rulesQueue.add(
        'rules.check',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        await inTurn(this.tenancy, params.tenantId, `rules:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
      );
    if (pre === 'saved') await checkRules();
    if (!pre || pre === 'saved') return null;

    // External ERP live snapshot OUTSIDE transaction (§8.2)
    const live = await this.erp.fetchLiveSnapshot(
      params.tenantId,
      erpNumberOf(pre.customer),
      pre.erpItemIds,
      params.orBusy,
    );

    const matchByLine = new Map(pre.matchResults.map((m) => [m.lineNo, m]));
    const headerJson = (pre.rfq.header ?? {}) as Partial<ExtractedHeader> & { fileProblems?: string[]; requirements?: string[] };
    const validityDays = pre.settings?.quote_validity_days ?? 30;
    const validUntil = isoDay(validityDays);
    const defaultFreight = (pre.settings?.default_freight ?? null) as FreightConfig | null;

    let quotationId = '';
    let versionId = '';

    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if ((await lockRfqStage(tx, params.rfqId)) !== 'match.lines') return false;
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
          matchDecision: mr?.decision ?? (mr?.chosen ? 'matched' : 'no_match'),
          matchReason: mr?.reason ?? null,
          matchEvidence: mr?.chosen?.evidence ?? null,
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
          fileProblems: headerJson.fileProblems,
          requirements: headerJson.requirements,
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
            customerErpId: erpNumberOf(pre.customer),
            contactName: headerJson.contact?.name ?? null,
            contactEmail: headerJson.contact?.email ?? null,
            shipTo: headerJson.shipTo?.raw ?? null,
            requestedDate: headerJson.requestedDate ?? null,
            buyerReference: headerJson.buyerReference ?? null,
            terms: pre.customer?.terms ?? USUAL_TERMS,
            validUntil,
            currency: pre.settings?.currency ?? 'USD',
            notes: headerJson.notes ?? null,
            ...(headerJson.fileProblems ? { fileProblems: headerJson.fileProblems } : {}),
            ...(headerJson.requirements ? { requirements: headerJson.requirements } : {}),
          },
          freight: defaultFreight as unknown as object,
          subtotal: computed.pricedQuote.subtotal,
          freight_amount: computed.pricedQuote.freightAmount,
          total: computed.pricedQuote.total,
          blended_margin: computed.pricedQuote.blendedMargin,
          prices_live: live.live,
          live_snapshot_at: new Date(live.at),
          live_snapshot: live as object,
        },
      });

      for (const some of chunks(computed.pricedLineDetails)) {
        await tx.quoteLine.createMany({
          data: some.map((det) => ({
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
            match_decision: det.input.matchDecision,
            match_reason: det.input.matchReason,
            match_evidence: (det.input.matchEvidence ?? undefined) as object | undefined,
            source_via: det.input.sourceVia,
            is_freight: det.priced.isFreight,
            note: det.input.note ?? null,
          })),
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
      return true;
    });
    if (!saved) return this.runPriceDraft(params);

    await checkRules();
    return quotationId;
  }

  /** Job 8: rules.check (§15.6, §23.3 metering) */
  /** A request read again counts only for what it holds beyond the first time. */
  private async countOnce(tx: TenantTx, rfq: { id: string; tenant_id: string; counted_units: number }, units: number, lines: number): Promise<void> {
    if (units <= rfq.counted_units) return;
    const period = new Date().toISOString().slice(0, 7);
    const add = (metric: string, value: number) => tx.$executeRaw`
      INSERT INTO public.usage_meters (tenant_id, period, metric, value)
      VALUES (${rfq.tenant_id}::uuid, ${period}, ${metric}, ${value})
      ON CONFLICT (tenant_id, period, metric)
      DO UPDATE SET value = public.usage_meters.value + EXCLUDED.value, updated_at = now()
    `;
    await add('document_units', units - rfq.counted_units);
    if (rfq.counted_units === 0) await add('lines', lines);
    await tx.rfq.update({ where: { id: rfq.id }, data: { counted_units: units } });
  }

  async runRulesCheck(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    let shouldNotify = false;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await lockRfqStage(tx, params.rfqId);
      const rfq = await tx.rfq.findUnique({ where: { id: params.rfqId } });
      if (rfq?.stage === 'rules.check') shouldNotify = true;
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
        incrementRowVersion: false,
      });

      const lineCount = version.lines.filter((l) => !l.is_freight).length;
      const docUnits = Math.max(1, Math.ceil(lineCount / BILLING_UNIT_LINES));
      await this.countOnce(tx, rfq, docUnits, lineCount);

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
      if ((await lockRfqStage(tx, params.rfqId)) === 'notify.draft') return;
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

  /** Reprice and re-check an open version after something outside this service changed its lines. */
  async repriceInTx(tx: TenantTx, tenantId: string, versionId: string): Promise<void> {
    const version = await tx.quoteVersion.findUniqueOrThrow({
      where: { id: versionId },
      include: { lines: { orderBy: { line_no: 'asc' } } },
    });
    const quotation = await tx.quotation.findUniqueOrThrow({ where: { id: version.quotation_id } });
    await this.recomputeVersionInTx(tx, { tenantId, quotation, version, incrementRowVersion: true });
  }

  /** Prices a stored version again and runs the rules on it. */
  private async recheckInTx(tx: TenantTx, tenantId: string, versionId: string): Promise<void> {
    const version = await tx.quoteVersion.findUniqueOrThrow({ where: { id: versionId }, include: { lines: { orderBy: { line_no: 'asc' } } } });
    const quotation = await tx.quotation.findUniqueOrThrow({ where: { id: version.quotation_id } });
    await this.recomputeVersionInTx(tx, { tenantId, quotation, version, incrementRowVersion: false });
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
        live_snapshot: unknown;
        lines: Array<{
          id: string;
          line_no: number;
          rfq_line_id: string | null;
          raw_buyer_text: string | null;
          description_snapshot: string | null;
          catalog_item_id: string | null;
          requested_qty: unknown;
          requested_uom: string | null;
          uom: string;
          unit_price: unknown;
          price_source: string;
          price_source_ref: string | null;
          unit_cost: unknown;
          cost_source: string | null;
          match_decision: string | null;
          match_reason: string | null;
          match_evidence: unknown;
          source_via: string | null;
          match_stage: string | null;
          match_confidence: unknown;
          alternatives: unknown;
          is_freight: boolean;
          note: string | null;
        }>;
      };
      /** Fresh ERP prices. When absent, the ones the version was last priced with are used again. */
      live?: LiveCommercialSnapshot;
      incrementRowVersion: boolean;
    },
  ) {
    const hdr = (params.version.header ?? {}) as { shipTo?: string | null; requestedDate?: string | null; fileProblems?: string[]; requirements?: string[] };
    const freight = (params.version.freight ?? null) as FreightConfig | null;
    const live = params.live ?? (params.version.live_snapshot as LiveCommercialSnapshot | null);

    const lineInputs: RecomputeLineInput[] = params.version.lines.map((l) => ({
      lineId: l.id,
      lineNo: l.line_no,
      rfqLineId: l.rfq_line_id,
      rawBuyerText: l.raw_buyer_text,
      description: l.catalog_item_id ? null : l.description_snapshot,
      catalogItemId: l.catalog_item_id,
      requestedQty: l.requested_qty !== null ? String(l.requested_qty) : null,
      requestedUom: l.requested_uom,
      fixedPrice: fixedPriceOf(l),
      fixedPriceUom: l.uom,
      matchStage: l.match_stage,
      matchConfidence: l.match_confidence !== null ? Number(l.match_confidence) : null,
      matchDecision: l.match_decision as MatchDecision | null,
      matchReason: l.match_reason,
      matchEvidence: l.match_evidence as Evidence[] | null,
      sourceVia: l.source_via as RecomputeLineInput['sourceVia'],
      alternatives: l.alternatives,
      isFreight: l.is_freight,
      note: l.note,
    }));

    const computed = await this.pricing.priceAndEvaluate(tx, {
      tenantId: params.tenantId,
      customerId: params.quotation.customer_id,
      header: { shipTo: hdr.shipTo ?? null, requestedDate: hdr.requestedDate ?? null, fileProblems: hdr.fileProblems, requirements: hdr.requirements },
      freight,
      live,
      lines: lineInputs,
    });

    // All lines in one statement: one at a time, a list of a thousand lines makes every edit wait.
    const priced = computed.pricedLineDetails.flatMap((det) =>
      det.input.lineId
        ? [{
            id: det.input.lineId,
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
          }]
        : [],
    );
    for (const some of chunks(priced)) {
      await tx.$executeRaw`
        UPDATE public.quote_lines l SET
          sku_snapshot = r.sku_snapshot, mpn_snapshot = r.mpn_snapshot, description_snapshot = r.description_snapshot,
          qty = r.qty, uom = r.uom, conversion_factor = r.conversion_factor, base_qty = r.base_qty,
          unit_price = r.unit_price, price_source = r.price_source, price_source_ref = r.price_source_ref,
          price_explanation = r.price_explanation, unit_cost = r.unit_cost, cost_source = r.cost_source,
          extended_price = r.extended_price, margin = r.margin, stock_available = r.stock_available, updated_at = now()
        FROM jsonb_to_recordset(${JSON.stringify(some)}::jsonb) AS r(
          id uuid, sku_snapshot text, mpn_snapshot text, description_snapshot text, qty numeric, uom text,
          conversion_factor numeric, base_qty numeric, unit_price numeric, price_source text, price_source_ref text,
          price_explanation text, unit_cost numeric, cost_source text, extended_price numeric, margin numeric, stock_available numeric)
        WHERE l.tenant_id = ${params.tenantId}::uuid AND l.version_id = ${params.version.id}::uuid AND l.id = r.id
      `;
    }

    await tx.quoteException.deleteMany({ where: { version_id: params.version.id } });
    for (const some of chunks(computed.exceptions)) {
      await tx.quoteException.createMany({
        data: some.map((ex) => ({
          tenant_id: params.tenantId,
          version_id: params.version.id,
          line_id: ex.lineId ?? null,
          code: ex.code,
          severity: ex.severity,
          message: ex.message,
          data: (ex.data ?? undefined) as object | undefined,
        })),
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
        prices_live: computed.allPricesLive,
        ...(params.live
          ? { live_snapshot: params.live as object, live_snapshot_at: new Date(params.live.at) }
          : {}),
        // A rendered PDF shows the numbers from before this change.
        pdf_key: null,
        pdf_sha256: null,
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
      const lines = version.lines.map((l) => ({ ...l, differs: differsFromRequest(l) }));
      return { quotation: q, version: { ...version, lines } };
    });
  }

  private async loadEditableVersion(tx: TenantTx, tenantId: string, quotationId: string, expectedRowVersion?: number) {
    await lockQuotation(tx, quotationId);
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
    if (expectedRowVersion !== undefined && v.row_version !== expectedRowVersion) {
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
      await lockQuotation(tx, quotationId);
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
      validUntil?: string;
      terms?: string | null;
      notes?: string | null;
      freight?: FreightConfig | null;
      filesChecked?: boolean;
    };
  }) {
    const live =
      params.patch.customerId !== undefined
        ? await this.livePrices(params.tenantId, params.quotationId, { customerId: params.patch.customerId })
        : undefined;
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const nextCustomerId =
        params.patch.customerId !== undefined ? params.patch.customerId : quotation.customer_id;

      if (params.patch.customerId !== undefined) {
        await assertCustomer(tx, nextCustomerId);
        await tx.quotation.update({
          where: { id: quotation.id },
          data: { customer_id: nextCustomerId, status: version.status === 'draft' ? 'in_review' : version.status },
        });
        // The request and the lists go by its own customer.
        if (quotation.rfq_id) await tx.rfq.updateMany({ where: { id: quotation.rfq_id }, data: { customer_id: nextCustomerId } });
      }

      const hdr = (version.header ?? {}) as Record<string, unknown>;
      if (nextCustomerId && nextCustomerId !== quotation.customer_id) {
        const cust = await tx.customer.findUnique({ where: { id: nextCustomerId } });
        if (cust) {
          hdr.customerName = cust.name;
          hdr.customerErpId = cust.erp_customer_id;
          // The terms of the customer before are not theirs.
          hdr.terms = cust.terms ?? USUAL_TERMS;
        }
      }
      if (!nextCustomerId && quotation.customer_id) Object.assign(hdr, { customerName: 'Unknown Customer', customerErpId: null, terms: USUAL_TERMS });
      if (params.patch.shipTo !== undefined) hdr.shipTo = params.patch.shipTo;
      if (params.patch.requestedDate !== undefined) hdr.requestedDate = params.patch.requestedDate;
      if (params.patch.terms !== undefined) hdr.terms = params.patch.terms;
      if (params.patch.notes !== undefined) hdr.notes = params.patch.notes;
      if (params.patch.validityDays !== undefined) {
        hdr.validUntil = isoDay(params.patch.validityDays);
      }
      if (params.patch.validUntil !== undefined) hdr.validUntil = params.patch.validUntil;
      if (params.patch.filesChecked && hdr.fileProblems) {
        await this.audit.log(tx, {
          tenantId: params.tenantId,
          actorType: 'user',
          actorId: params.userId,
          action: 'quote.files_checked',
          entity: 'quotation',
          entityId: quotation.id,
          after: { fileProblems: hdr.fileProblems },
        });
        delete hdr.fileProblems;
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
        live,
        incrementRowVersion: true,
      });

    });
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
      unitPrice?: string | null;
      manualPriceReason?: string;
      note?: string | null;
      leadTimeDays?: number | null;
      description?: string;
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
      if (params.patch.description !== undefined && target.catalog_item_id) {
        throw new AppError('VALIDATION_FAILED', 'The name of an item is changed under Items. Add a note to the line instead.', HttpStatus.BAD_REQUEST);
      }

      await tx.quoteLine.update({
        where: { id: target.id },
        data: {
          ...(params.patch.description !== undefined ? { description_snapshot: params.patch.description } : {}),
          ...(params.patch.qty !== undefined ? { requested_qty: params.patch.qty } : {}),
          ...(params.patch.uom !== undefined ? { requested_uom: params.patch.uom } : {}),
          ...(params.patch.unitPrice === null ? { price_source: 'CATALOG_BASE' } : {}),
          ...(typeof params.patch.unitPrice === 'string'
            ? {
                unit_price: params.patch.unitPrice,
                // Typed together with a unit, the price is for that unit.
                ...(params.patch.uom !== undefined ? { uom: params.patch.uom } : {}),
                price_source: 'MANUAL',
                price_explanation: params.patch.manualPriceReason ?? 'Manual price override',
              }
            : {}),
          ...(params.patch.note !== undefined ? { note: params.patch.note } : {}),
          ...(params.patch.leadTimeDays !== undefined ? { lead_time_days: params.patch.leadTimeDays } : {}),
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
        incrementRowVersion: true,
      });
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  /**
   * ERP prices for the current version, fetched outside any transaction (§8.2).
   * `addItemIds` tops up the stored prices; a different customer replaces them, since prices are per customer.
   */
  private async livePrices(
    tenantId: string,
    quotationId: string,
    change: { addItemIds?: string[]; customerId?: string | null },
  ): Promise<LiveCommercialSnapshot | undefined> {
    const pre = await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: { tenant_id: tenantId, quotation_id: q.id, version: q.current_version },
        },
        include: { lines: { select: { catalog_item_id: true } } },
      });
      const newCustomer = change.customerId !== undefined && change.customerId !== q.customer_id;
      const customerId = newCustomer ? change.customerId : q.customer_id;
      const customer = customerId ? await tx.customer.findUnique({ where: { id: customerId } }) : null;
      const wanted = newCustomer ? (v?.lines ?? []).map((l) => l.catalog_item_id) : (change.addItemIds ?? []);
      const items = await tx.catalogItem.findMany({
        where: { id: { in: wanted.filter((id): id is string => Boolean(id)) } },
        select: { erp_item_id: true },
      });
      return {
        newCustomer,
        stored: (v?.live_snapshot ?? null) as LiveCommercialSnapshot | null,
        erpCustomerId: erpNumberOf(customer),
        erpItemIds: items.map((i) => i.erp_item_id),
      };
    });
    const known = pre.newCustomer ? {} : (pre.stored?.items ?? {});
    const missing = pre.erpItemIds.filter((id) => !known[id]);
    if (!pre.newCustomer && missing.length === 0) return undefined;

    const fresh = await this.erp.fetchLiveSnapshot(tenantId, pre.erpCustomerId, missing);
    if (pre.newCustomer) return fresh;
    if (!fresh.live) return undefined;
    return { ...fresh, items: { ...known, ...fresh.items }, customer: fresh.customer ?? pre.stored?.customer };
  }

  async swapLineItem(params: {
    tenantId: string;
    quotationId: string;
    lineId: string;
    rowVersion: number;
    catalogItemId: string;
    substitute?: boolean;
  }) {
    const live = await this.livePrices(params.tenantId, params.quotationId, { addItemIds: [params.catalogItemId] });
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const item = await tx.catalogItem.findUnique({ where: { id: params.catalogItemId } });
      if (!item) throw new AppError('NOT_FOUND', 'Catalog item not found', HttpStatus.NOT_FOUND);

      const target = version.lines.find((l) => l.id === params.lineId);
      if (!target) throw new AppError('NOT_FOUND', 'Line not found', HttpStatus.NOT_FOUND);
      const asked = target.rfq_line_id
        ? await tx.rfqLine.findUnique({ where: { id: target.rfq_line_id } })
        : null;
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);
      const evidence = evidenceFor((asked?.attributes ?? {}) as Record<string, unknown>, item, pack);

      await tx.quoteLine.update({
        where: { id: target.id },
        data: {
          catalog_item_id: item.id,
          match_stage: params.substitute ? 'SUBSTITUTE' : 'MANUAL',
          match_confidence: '1.000',
          match_decision: 'matched',
          match_reason: params.substitute ? 'Substitute chosen by a rep' : 'Chosen by a rep',
          match_evidence: evidence as object,
          price_source: 'CATALOG_BASE',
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
        live,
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
    const live = params.body.catalogItemId
      ? await this.livePrices(params.tenantId, params.quotationId, { addItemIds: [params.body.catalogItemId] })
      : undefined;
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
          match_decision: params.body.catalogItemId ? 'matched' : 'no_match',
          match_reason: params.body.catalogItemId ? 'Added by a rep' : null,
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
        live,
        incrementRowVersion: true,
      });
    });

    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  /**
   * Puts the changes a buyer asked for into the quote they answered, all of them or none. A quote that
   * was approved or sent keeps its figures: the changes go into a new version for the rep to check.
   */
  async applyBuyerChanges(tenantId: string, rfqId: string, userId: string) {
    const load = (tx: TenantTx) => tx.rfq.findUnique({ where: { id: rfqId } });
    const { quotationId, frozen, customerId, packId, adds } = await this.tenancy.withTenant(tenantId, async (tx) => {
      const { quotationId, changes } = changesToApply(await load(tx));
      const q = await tx.quotation.findUniqueOrThrow({ where: { id: quotationId } });
      const v = await tx.quoteVersion.findFirstOrThrow({ where: { quotation_id: q.id, version: q.current_version }, include: { lines: true } });
      assertStillThere(changes, v.lines);
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } });
      return {
        quotationId,
        frozen: v.frozen_at !== null,
        customerId: q.customer_id,
        packId: settings?.vertical_pack ?? DEFAULT_PACK,
        adds: changes.filter((c) => c.action === 'add'),
      };
    });

    const pack = loadDefaultPack(packId);
    const matches = await this.matching.proposeMatches({
      tenantId,
      packId,
      useWording: true,
      // These lines belong to no line of a request, so what a person changes on them would never be counted.
      useLearner: false,
      rfq: {
        customer_id: customerId,
        lines: adds.map((c, i) => ({
          line_no: i + 1,
          raw_text: askedItem(c.text),
          description_raw: c.item,
          part_number_raw: c.partNumber ?? null,
          attributes: pack.extract(withoutQuantity({ raw_text: askedItem(c.text), qty: c.qty, uom_raw: c.uom }, pack)) as Prisma.JsonObject,
          uom_raw: c.uom,
          qty: c.qty,
        })),
      },
    });
    const found = matches.map((m) => m.chosen?.catalogItemId).filter((id): id is string => Boolean(id));
    const live = found.length > 0 ? await this.livePrices(tenantId, quotationId, { addItemIds: found }) : undefined;

    if (frozen) await this.createNewVersion(tenantId, quotationId, userId);
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(tx, tenantId, quotationId);
      if (quotation.customer_id !== customerId) {
        throw new AppError('VERSION_CONFLICT', 'The customer on this quote was just changed. Apply the changes again.', HttpStatus.CONFLICT);
      }
      // Read again under the lock, so pressing the button twice applies them once.
      const { changes } = changesToApply(await load(tx));
      const at = assertStillThere(changes, version.lines);
      for (const c of changes) {
        if (c.action === 'remove') await tx.quoteLine.delete({ where: { id: at(c).id } });
        if (c.action === 'quantity') {
          await tx.quoteLine.update({ where: { id: at(c).id }, data: { requested_qty: c.qty, ...(c.uom ? { requested_uom: c.uom } : {}) } });
        }
      }
      const last = version.lines.reduce((m, l) => Math.max(m, l.line_no), 0);
      for (const [i, c] of adds.entries()) {
        const m = matches.find((r) => r.lineNo === i + 1);
        await tx.quoteLine.create({
          data: {
            tenant_id: tenantId,
            version_id: version.id,
            line_no: last + 1 + i,
            raw_buyer_text: c.text,
            catalog_item_id: m?.chosen?.catalogItemId ?? null,
            requested_qty: c.qty,
            requested_uom: c.uom,
            qty: c.qty ?? '0',
            uom: c.uom ?? 'EA',
            base_qty: c.qty ?? '0',
            unit_price: '0.000000',
            price_source: 'CATALOG_BASE',
            extended_price: '0.00',
            match_stage: m?.chosen?.stage ?? null,
            match_confidence: (m?.confidence ?? 0).toFixed(3),
            match_decision: m?.decision ?? 'no_match',
            match_reason: m?.reason ?? null,
            match_evidence: (m?.chosen?.evidence ?? undefined) as object | undefined,
            alternatives: (m?.alternatives ?? []) as object,
            source_via: 'free_text',
          },
        });
      }
      await tx.quoteVersion.update({ where: { id: version.id }, data: { status: 'in_review' } });
      await tx.quotation.update({ where: { id: quotation.id }, data: { status: 'in_review' } });
      await this.recomputeVersionInTx(tx, {
        tenantId,
        quotation,
        version: { ...version, lines: await tx.quoteLine.findMany({ where: { version_id: version.id }, orderBy: { line_no: 'asc' } }) },
        live,
        incrementRowVersion: true,
      });
      await tx.rfq.update({ where: { id: rfqId }, data: { status: 'closed' } });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'quote.buyer_changes',
        entity: 'quotation',
        entityId: quotationId,
        after: { rfqId, version: version.version, changes: changes as unknown as object },
      });
    });
    this.events.emitToTenant(tenantId, 'quote.updated', { id: quotationId });
    return this.getFullQuote(tenantId, quotationId);
  }

  async deleteLine(params: { tenantId: string; quotationId: string; lineId: string; rowVersion: number }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      const removed = await tx.quoteLine.deleteMany({ where: { id: params.lineId, version_id: version.id } });
      if (removed.count === 0) throw new AppError('NOT_FOUND', 'Line not found', HttpStatus.NOT_FOUND);
      const refreshedLines = await tx.quoteLine.findMany({
        where: { version_id: version.id },
        orderBy: { line_no: 'asc' },
      });
      await this.recomputeVersionInTx(tx, {
        tenantId: params.tenantId,
        quotation,
        version: { ...version, lines: refreshedLines },
        incrementRowVersion: true,
      });
    });
    this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
    return this.getFullQuote(params.tenantId, params.quotationId);
  }

  async submit(params: { tenantId: string; quotationId: string; userId: string; rowVersion: number }) {
    // Prices the ERP gave days ago may not be its prices any more. When it does not answer, the date stays on the screen.
    const asked = await this.pricesAsked(params.tenantId, params.quotationId);
    const isOld = asked.v.prices_live && Date.now() - (asked.v.live_snapshot_at?.getTime() ?? 0) > LIVE_FOR_MS;
    const fresh = isOld ? await this.erp.fetchLiveSnapshot(params.tenantId, asked.erpCustomerId, asked.erpItemIds) : undefined;
    const live = fresh?.live ? fresh : undefined;

    const res = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const { quotation, version } = await this.loadEditableVersion(
        tx,
        params.tenantId,
        params.quotationId,
        params.rowVersion,
      );
      if (!version.lines.some((l) => !l.is_freight)) {
        throw new AppError('VALIDATION_FAILED', 'There is nothing on this quote yet. Add a line first.', HttpStatus.BAD_REQUEST);
      }
      // Checked again here: a price rule, a cost or a credit hold may have changed since the last edit.
      await this.recomputeVersionInTx(tx, { tenantId: params.tenantId, quotation, version, live, incrementRowVersion: true });
      const checked = await tx.quoteVersion.findUniqueOrThrow({ where: { id: version.id }, include: { exceptions: true } });
      if (String(checked.total) !== String(version.total)) return { nextStatus: null, from: version.total, to: checked.total };
      const exList = checked.exceptions.map((e) => ({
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

      // A quote drafted weeks ago must not go out with a date that has passed.
      const header = await withOpenDate(tx, version.header, 'when passed');
      const nextStatus: QuoteVersionStatus = gate.requiresManagerApproval ? 'awaiting_approval' : 'approved';
      const now = new Date();

      await tx.quoteVersion.update({
        where: { id: version.id },
        data: {
          status: nextStatus,
          header: header as object,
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
        await this.matching.recordApprovalLearning(tx, {
          tenantId: params.tenantId,
          customerId: quotation.customer_id,
          userId: params.userId,
          rfqId: quotation.rfq_id,
          lines: version.lines,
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

      if (nextStatus === 'awaiting_approval') {
        await tellApprovers(tx, { tenantId: params.tenantId, quotation, byUserId: params.userId });
      }

      return { nextStatus };
    });

    if (!res.nextStatus) {
      this.events.emitToTenant(params.tenantId, 'quote.updated', { id: params.quotationId });
      const money = (v: unknown) => Number(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw new AppError(
        'INVALID_TRANSITION',
        `Prices have changed since you opened this quote: the total was ${money(res.from)} and is now ${money(res.to)}. Check it, then submit again.`,
        HttpStatus.CONFLICT,
      );
    }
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
    /** What the manager had on screen. */
    version: number;
    rowVersion: number;
    decision: 'approve' | 'reject';
    note?: string;
  }) {
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await lockQuotation(tx, params.quotationId);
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
      if (v.version !== params.version || v.row_version !== params.rowVersion) {
        throw new AppError('VERSION_CONFLICT', 'This quote has changed since you opened it. Look at it again, then decide.', HttpStatus.CONFLICT);
      }

      await approvalSettled(tx, q.id);
      await tellSubmitter(tx, {
        tenantId: params.tenantId,
        quotation: q,
        submitterId: v.submitted_by,
        byUserId: params.userId,
        kind: params.decision === 'approve' ? 'quote.approved' : 'quote.sent_back',
        note: params.note ?? null,
      });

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
          rfqId: q.rfq_id,
          lines: v.lines,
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
            header: (await withOpenDate(tx, v.header, 'when passed')) as object,
            freight: v.freight as object,
            subtotal: v.subtotal,
            freight_amount: v.freight_amount,
            total: v.total,
            blended_margin: v.blended_margin,
            prices_live: v.prices_live,
            live_snapshot_at: v.live_snapshot_at,
            live_snapshot: (v.live_snapshot ?? undefined) as object | undefined,
          },
        });
        for (const some of chunks(v.lines)) await tx.quoteLine.createMany({ data: some.map((line) => copyLine(line, newVerId)) });
        await this.recheckInTx(tx, params.tenantId, newVerId);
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
      await lockQuotation(tx, quotationId);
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
      await approvalSettled(tx, quotationId);
      // Drafted follow-ups and an unwritten online acceptance belong to the figures being replaced.
      await this.followups.cancelAllForQuotation(tx, q.id, QUOTE_REVISED);
      await retireAcceptanceOrders(tx, tenantId, q.id);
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
          header: (await withOpenDate(tx, v.header, 'always')) as object,
          freight: v.freight as object,
          subtotal: v.subtotal,
          freight_amount: v.freight_amount,
          total: v.total,
          blended_margin: v.blended_margin,
          prices_live: v.prices_live,
          live_snapshot_at: v.live_snapshot_at,
          live_snapshot: (v.live_snapshot ?? undefined) as object | undefined,
        },
      });
      for (const some of chunks(v.lines)) await tx.quoteLine.createMany({ data: some.map((line) => copyLine(line, newVerId)) });
      await this.recheckInTx(tx, tenantId, newVerId);
      await tx.quotation.update({
        where: { id: q.id },
        // A lost quote that is quoted anew is open again. A won one stays won while the order is changed.
        data: { current_version: nextVer, status: 'draft', ...(q.outcome === 'lost' ? { outcome: null, outcome_reason: null } : {}) },
      });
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
      await lockQuotation(tx, quotationId);
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (q.status !== 'approved') {
        throw new AppError('INVALID_TRANSITION', 'Quote must be approved before marking sent', HttpStatus.CONFLICT);
      }
      await this.sentInTx(tx, tenantId, q, userId);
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

  /** The quote is with the buyer. `userId` is null when their answer is what shows it. */
  async sentInTx(tx: TenantTx, tenantId: string, q: { id: string; current_version: number }, userId: string | null): Promise<void> {
    await tx.quoteVersion.updateMany({
      where: { quotation_id: q.id, version: q.current_version },
      data: { status: 'sent', sent_at: new Date(), sent_by: userId },
    });
    await tx.quotation.update({ where: { id: q.id }, data: { status: 'sent' } });
    await rememberSentQuote(tx, tenantId, q.id, q.current_version);
  }

  /** The version being worked on, and what to ask the ERP for it. */
  private async pricesAsked(tenantId: string, quotationId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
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
      const cust = q.customer_id ? await tx.customer.findUnique({ where: { id: q.customer_id } }) : null;
      const itemIds = v.lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
      const items = itemIds.length
        ? await tx.catalogItem.findMany({ where: { id: { in: itemIds } }, select: { erp_item_id: true } })
        : [];
      return { q, v, erpCustomerId: erpNumberOf(cust), erpItemIds: items.map((i) => i.erp_item_id) };
    });
  }

  async refreshLive(tenantId: string, quotationId: string) {
    const pre = await this.pricesAsked(tenantId, quotationId);
    if (pre.v.frozen_at) throw new AppError('INVALID_TRANSITION', 'Version is frozen', HttpStatus.CONFLICT);
    const live = await this.erp.fetchLiveSnapshot(tenantId, pre.erpCustomerId, pre.erpItemIds);
    if (live.unchecked) {
      throw new AppError('ERP_UNAVAILABLE', 'The ERP gave no prices for this quote. It keeps the ones it had.', HttpStatus.BAD_GATEWAY);
    }
    await this.tenancy.withTenant(tenantId, async (tx) => {
      // The ERP took a moment to answer. Someone may have changed the quote meanwhile.
      const now = await this.loadEditableVersion(tx, tenantId, quotationId);
      // These are the prices of the customer before. Those of the new one were read when they were chosen.
      if (now.quotation.customer_id !== pre.q.customer_id) return;
      await this.recomputeVersionInTx(tx, { tenantId, ...now, live, incrementRowVersion: true });
    });
    this.events.emitToTenant(tenantId, 'quote.updated', { id: quotationId });
    return this.getFullQuote(tenantId, quotationId);
  }

  async renderPdf(tenantId: string, quotationId: string, wanted?: number) {
    const data = await this.tenancy.withTenant(tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: tenantId,
            quotation_id: q.id,
            version: wanted ?? q.current_version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } });
      const tenantRow = await tx.$queryRaw<Array<{ name: string }>>`
        SELECT name FROM platform.tenants WHERE id = ${tenantId}::uuid
      `;
      const rep = q.owner_user_id ? await tx.user.findUnique({ where: { id: q.owner_user_id }, select: { name: true } }) : null;
      return { q, v, settings, preparedBy: rep?.name ?? '', tenantName: tenantRow[0]?.name ?? 'Distributor' };
    });

    // Only an approved quote has a final PDF. Anything earlier is a marked draft that is never reused.
    const isFinal = Boolean(data.v.approved_at);
    const pdfKey = `quotes/${tenantId}/${data.q.id}/v${data.v.version}${isFinal ? '' : '-draft'}.pdf`;
    if (isFinal && data.v.pdf_key) {
      const url = await this.storage.getPresignedGetUrl(data.v.pdf_key, 900);
      return { url, pdfKey: data.v.pdf_key, sha256: data.v.pdf_sha256 };
    }

    const hdr = (data.v.header ?? {}) as Record<string, string | null>;
    const branding = (data.settings?.branding ?? {}) as Record<string, string | null>;
    const putUrl = await this.storage.getPresignedPutUrl(pdfKey, 'application/pdf', 600);

    const rendered = await this.sidecar.renderQuotePdf({
      uploadUrl: putUrl,
      model: {
        companyName: branding.companyName || data.tenantName,
        companyAddress: branding.address ?? '',
        logoUrl: branding.logoDataUrl ?? '',
        companyPhone: branding.phone ?? '',
        companyEmail: branding.email ?? '',
        preparedBy: data.preparedBy,
        primaryColor: branding.primaryColor ?? '#161f57',
        accentColor: branding.accentColor ?? '#2d3fb0',
        footerNote: branding.footerNote ?? 'Thank you for your business.',
        termsText: branding.termsText ?? '',
        draft: !isFinal,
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
          // Something that is not in the catalog has its description for a name.
          sku: l.sku_snapshot ?? l.description_snapshot ?? l.raw_buyer_text ?? '',
          description: l.sku_snapshot ? (l.description_snapshot ?? l.raw_buyer_text ?? '') : '',
          qty: Number(l.qty).toString(),
          uom: l.uom,
          unit_price: printUnitPrice(l.unit_price),
          extended_price: Number(l.extended_price).toFixed(2),
          note: [differsFromRequest(l), l.note, l.lead_time_days ? `Ships in about ${l.lead_time_days === 1 ? '1 day' : `${l.lead_time_days} days`}` : null]
            .filter((part): part is string => Boolean(part))
            .map((part) => part.replace(/\.$/, ''))
            .join('. ') || null,
        })),
        subtotal: Number(data.v.subtotal ?? 0).toFixed(2),
        freightAmount: Number(data.v.freight_amount ?? 0).toFixed(2),
        total: Number(data.v.total ?? 0).toFixed(2),
        currency: String(hdr.currency ?? 'USD'),
        notes: hdr.notes ?? '',
      },
    });

    if (isFinal) {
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
    }

    const url = await this.storage.getPresignedGetUrl(pdfKey, 900);
    return { url, pdfKey, sha256: rendered.sha256, pages: rendered.pages };
  }

  async buildReplyText(tenantId: string, quotationId: string) {
    const { quotation, version } = await this.getFullQuote(tenantId, quotationId);
    const hdr = (version.header ?? {}) as Record<string, string | null>;
    const total = inMoney(version.total, hdr.currency);
    const count = version.lines.filter((l) => !l.is_freight).length;
    const notes = version.exceptions
      .filter((e) => e.code === 'BROKEN_PACK_WARNING' || e.code === 'INSUFFICIENT_STOCK')
      .map((e) => e.message);
    const name = firstName(hdr.contactName);
    const revised = version.version > 1 ? ` It replaces the one we sent before.` : '';

    const text = [
      name ? `Hi ${name},` : 'Hello,',
      '',
      `Thank you for your request. Our quote ${quotation.quote_number} is attached: ${count === 1 ? '1 item' : `${count} items`}, ${total} in total.${revised}`,
      ...(hdr.validUntil ? [`The prices are good until ${longDate(hdr.validUntil)}.`] : []),
      ...(notes.length > 0 ? ['', 'Please note:', ...notes.map((n) => `- ${n}`)] : []),
      '',
      'If you would like to order, or if you have any questions, please reply to this email.',
    ].join('\n');

    const html = text
      .split('\n\n')
      .map((part) => `<p>${escapeHtml(part).replaceAll('\n', '<br>')}</p>`)
      .join('');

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
            include: { exceptions: true, lines: { select: { id: true, raw_buyer_text: true, alternatives: true } } },
          })
        : null;
      return { rfq, q, v };
    });

    // The buyer reads this. Only what they can answer goes in, never why we stopped (margin, credit, stock).
    const written = (lineId: string | null) => data.v?.lines.find((l) => l.id === lineId)?.raw_buyer_text ?? 'one of the items';
    // What they did say is not asked again.
    const leftOpen = (lineId: string | null) => notSaid(data.v?.lines.find((l) => l.id === lineId)?.alternatives);
    const missingFields = (data.v?.exceptions ?? []).flatMap((e) => {
      if (e.code === 'MISSING_REQUIRED_FIELDS') return (e.data as { missing?: string[] } | null)?.missing ?? [];
      if (e.code === 'MISSING_QTY') return [`the quantity of: ${written(e.line_id)}`];
      if (e.code === 'UNMATCHED_LINE') return [`${leftOpen(e.line_id)} of: ${written(e.line_id)}`];
      return [];
    });
    if (missingFields.length === 0) {
      throw new AppError('VALIDATION_FAILED', 'There is nothing on this quote that the buyer needs to answer', HttpStatus.BAD_REQUEST);
    }

    const { output } = await this.llm.run<DraftClarificationOutput>(
      'draft_clarification',
      { quoteNumber: data.q?.quote_number ?? data.rfq.id, missingFields },
      { tenantId, rfqId },
    );

    await this.tenancy.withTenant(tenantId, (tx) =>
      this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'rfq.clarify_drafted', entity: 'rfq', entityId: rfqId }),
    );

    return output;
  }

  /** The question has left. Until then the request stays on the rep's list. */
  async clarificationSent(tenantId: string, rfqId: string, userId: string) {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const { count } = await tx.rfq.updateMany({ where: { id: rfqId }, data: { status: 'needs_buyer' } });
      if (count === 0) throw new AppError('NOT_FOUND', 'Request not found', HttpStatus.NOT_FOUND);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'rfq.clarify_sent', entity: 'rfq', entityId: rfqId });
    });
    this.events.emitToTenant(tenantId, 'rfq.updated', { id: rfqId });
    return { ok: true };
  }
}

