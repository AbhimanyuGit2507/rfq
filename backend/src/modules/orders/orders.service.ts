import { isDeepStrictEqual } from 'node:util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { type ExtractedHeader, type FreightConfig, inCurrency, type ItemPricingData, type MatchResult, sameUnit, type UomConversion } from '@cd/contracts';
import { compareOrder, dec, OrderDiffItem, roundHalfUp } from '@cd/pricing';
import { DEFAULT_PACK, loadDefaultPack } from '@cd/vertical-packs';
import type { InboundOrder, OrderDifference } from '@prisma/client';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { visiblePage } from '../auth/request-visibility.js';
import { firstName } from '../../common/buyer-words.js';
import { buyerOf } from '../customers/buyer-of.js';
import { assertInErp } from '../customers/new-customer.js';
import { askedForQuote, type Sender } from '../customers/quote-sender.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { type BuiltDocument, buildOrderDocument, convertOrderLine } from '../erp/erp-document.js';
import { buildOrderErpReference, DocumentSource, DocumentTarget, ErpService } from '../erp/erp.service.js';
import { normId } from '../catalog/normalise.js';
import { QuotePricingService } from '../pricing/quote-pricing.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { FollowupsService } from '../followups/followups.service.js';
import { lockRfqStage } from '../understanding/rfq-lock.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { documentFromQuote } from '../erp/quote-document.js';
import { acceptedSince, assertNotAlreadyWritten, assertNotInErp, giveBackAcceptance, isAcceptance, lockOrder, ordersInErp, orderWriteKey, retireAcceptanceOrders } from './acceptance.js';

/**
 * How a difference was settled. Other values (such as `waive`) only acknowledge it: the order then
 * takes the PO's quantity at the quoted price.
 */
const ACCEPT_PO = 'accept_po';
const KEEP_QUOTE = 'keep_quote';
const REMOVE_LINE = 'remove_line';
const CHOOSE_ITEM = 'choose_item';

/** For a person to read, so an item the ERP does not have yet is no obstacle. */
const ON_SCREEN: DocumentTarget = { mapping: { freightItemId: 'FREIGHT', miscItemId: 'OTHER' }, needsErpItems: false };

const LINKABLE = ['approved', 'sent'];
/** Versions a buyer may have been given. One that was replaced since still is what they ordered from. */
const WAS_APPROVED = { OR: [{ status: { in: LINKABLE } }, { approved_at: { not: null } }] };

/** The buyer's own price for a line, when extraction found one. */
function readPoPrice(attributes: unknown): { price: string | null; uom: string | null } {
  const a = (attributes ?? {}) as { unitPrice?: unknown; priceUom?: unknown };
  const raw = typeof a.unitPrice === 'number' || typeof a.unitPrice === 'string' ? String(a.unitPrice).trim() : '';
  return {
    price: /^\d+(\.\d+)?$/.test(raw) ? raw : null,
    uom: typeof a.priceUom === 'string' && a.priceUom.trim() ? a.priceUom.trim() : null,
  };
}

/** "PO-4512", "P.O. # 4512" and "4512" are one number. */
const poNumber = (text: string) => normId(text).replace(/^(PURCHASEORDER|PO)?(NUMBER|NO|#)*:?(?=.)/, '');

function needsChoice(diff: { data: unknown }): boolean {
  return Boolean((diff.data as { needsChoice?: boolean } | null)?.needsChoice);
}

function sameDifference(a: OrderDifference, b: OrderDiffItem): boolean {
  return (
    a.kind === b.kind &&
    a.order_line_id === (b.orderLineId ?? null) &&
    a.quote_line_id === (b.quoteLineId ?? null) &&
    a.message === b.message
  );
}

const isUnchanged = (a: OrderDifference, b: OrderDiffItem) =>
  sameDifference(a, b) && a.severity === b.severity && isDeepStrictEqual(a.data ?? {}, JSON.parse(JSON.stringify(b.data ?? {})));

@Injectable()
export class OrdersService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly erp: ErpService,
    private readonly followups: FollowupsService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly pricing: QuotePricingService,
  ) {}

  /** Job: orders.compare (§18) */
  async runCompare(params: { tenantId: string; rfqId: string }): Promise<string | null> {
    const orderId = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await lockRfqStage(tx, params.rfqId);
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { lines: { orderBy: { line_no: 'asc' } }, message: { select: { sender_address: true, channel: true, in_reply_to: true, references_ids: true } } },
      });
      if (!rfq) return null;

      const existing = await tx.inboundOrder.findFirst({ where: { rfq_id: rfq.id } });
      if (existing) return null;

      const matchByLine = await this.matchesOf(tx, rfq.id);
      const hdr = (rfq.header ?? {}) as Partial<ExtractedHeader>;
      const itemIds = [...matchByLine.values()].flatMap((m) => (m.chosen ? [m.chosen.catalogItemId] : []));
      const { quote, named } = await this.findQuote(tx, rfq, hdr, new Set(itemIds));

      const order = await tx.inboundOrder.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: rfq.id,
          quote_id: quote?.id ?? null,
          quote_version: quote ? await this.quotedVersion(tx, quote.id) : null,
          buyer_po_number: hdr.buyerReference ?? null,
          customer_id: rfq.customer_id ?? quote?.customer_id ?? null,
          header: { ...hdr, ...(quote && !named ? { quoteGuessed: true } : {}) } as object,
          status: 'pending_review',
        },
      });

      for (const l of rfq.lines) {
        await tx.inboundOrderLine.create({
          data: {
            tenant_id: params.tenantId,
            order_id: order.id,
            line_no: l.line_no,
            raw_text: l.raw_text,
            qty: l.qty,
            uom: l.uom_raw,
            unit_price: readPoPrice(l.attributes).price,
            catalog_item_id: matchByLine.get(l.line_no)?.chosen?.catalogItemId ?? null,
          },
        });
      }
      // Only when the order says which quote it answers. A likeness of items is not enough to cancel anything.
      if (quote && named) await retireAcceptanceOrders(tx, params.tenantId, quote.id, order);
      await this.refreshDifferences(tx, order);

      await tx.rfq.update({
        where: { id: rfq.id },
        data: { status: 'drafted', stage: 'orders.compare', drafted_at: new Date() },
      });
      return order.id;
    });

    if (orderId) this.events.emitToTenant(params.tenantId, 'rfq.updated', { id: params.rfqId });
    return orderId;
  }

  private async matchesOf(tx: TenantTx, rfqId: string): Promise<Map<number, MatchResult>> {
    const run = await tx.stageRun.findFirst({
      where: { rfq_id: rfqId, stage: 'match.lines', status: 'ok' },
      orderBy: { attempt: 'desc' },
    });
    return new Map(((run?.output ?? []) as unknown as MatchResult[]).map((m) => [m.lineNo, m]));
  }

  /** The quote an order says it answers, whoever sent it. */
  private async namedQuote(tx: TenantTx, number: string | null | undefined, relatedId: string | null) {
    if (number) {
      const named = await tx.quotation.findFirst({ where: { quote_number: number } });
      if (named) return named;
      // The buyer may quote the document number they saw on the QuickBooks estimate
      const log = await tx.erpWritebackLog.findFirst({ where: { erp_reference: number, status: 'SUCCESS' } });
      if (log) return tx.quotation.findUnique({ where: { id: log.quotation_id } });
      return null;
    }
    return relatedId ? tx.quotation.findUnique({ where: { id: relatedId } }) : null;
  }

  /**
   * The quote a PO answers: the one it names, or one to the same customer with at least 60% of the items.
   * Quote numbers can be guessed and carry a customer's prices, so naming one is not enough: it has to be
   * theirs, or a colleague put the order in.
   */
  private async findQuote(
    tx: TenantTx,
    rfq: { customer_id: string | null; related_quote_id: string | null; message: Sender & { channel: string } },
    hdr: Partial<ExtractedHeader>,
    poItemIds: Set<string>,
  ) {
    const named = await this.namedQuote(tx, hdr.quoteReference, rfq.related_quote_id);
    if (named) {
      const theirs =
        rfq.customer_id && named.customer_id
          ? named.customer_id === rfq.customer_id
          : rfq.message.channel === 'UPLOAD' || (await askedForQuote(tx, named, rfq.message));
      return theirs ? { quote: named, named: true } : { quote: null, named: false };
    }
    if (!rfq.customer_id || poItemIds.size === 0) return { quote: null, named: false };

    const candidates = await tx.quotation.findMany({
      where: {
        customer_id: rfq.customer_id,
        // Also one that is being revised: the buyer has the version before.
        OR: [{ status: 'sent' }, { versions: { some: { sent_at: { not: null } } } }],
        created_at: { gte: new Date(Date.now() - 120 * 86_400_000) },
      },
      orderBy: { created_at: 'desc' },
      include: { versions: { orderBy: { version: 'desc' }, take: 1, include: { lines: true } } },
    });
    const alike =
      candidates.find((cand) => {
        const quoted = new Set((cand.versions[0]?.lines ?? []).flatMap((l) => (l.catalog_item_id ? [l.catalog_item_id] : [])));
        const overlap = [...quoted].filter((id) => poItemIds.has(id)).length;
        return quoted.size > 0 && overlap / Math.max(poItemIds.size, quoted.size) >= 0.6;
      }) ?? null;
    return { quote: alike, named: false };
  }

  /** The version the buyer has: the latest one sent to them, or else the latest approved. Never a draft made since. */
  private async quotedVersion(tx: TenantTx, quotationId: string): Promise<number | null> {
    const approved = await tx.quoteVersion.findMany({
      where: { quotation_id: quotationId, ...WAS_APPROVED },
      orderBy: { version: 'desc' },
      select: { version: true, sent_at: true },
    });
    const links = await tx.buyerQuoteLink.findMany({ where: { quotation_id: quotationId }, select: { version: true } });
    const seen = approved.find((v) => v.sent_at || links.some((l) => l.version === v.version)) ?? approved[0];
    if (seen) return seen.version;
    const q = await tx.quotation.findUnique({ where: { id: quotationId }, select: { current_version: true } });
    return q?.current_version ?? null;
  }

  /** Everything the comparison and the sales order both need, read from the stored order. */
  private async loadOrder(tx: TenantTx, order: InboundOrder) {
    const lines = await tx.inboundOrderLine.findMany({ where: { order_id: order.id }, orderBy: { line_no: 'asc' } });
    // An accepted quote's order hangs off the request it was quoted from, whose line numbers and
    // stated prices are not the order's.
    const rfqLines = isAcceptance(order.header)
      ? []
      : await tx.rfqLine.findMany({ where: { rfq_id: order.rfq_id }, select: { line_no: true, attributes: true, description_raw: true } });
    const descriptions = new Map(rfqLines.map((l) => [l.line_no, l.description_raw]));
    const attributes = new Map(rfqLines.map((l) => [l.line_no, l.attributes]));
    const settings = await tx.tenantSettings.findFirst({ select: { vertical_pack: true } });
    const uomSynonyms = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK).spec.uom_synonyms;

    const itemIds = lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
    const rows = await tx.catalogItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, erp_item_id: true, sku: true, name: true, standard_cost: true, base_uom: true, uom_conversions: true, category_code: true, is_active: true },
    });
    const items = new Map(
      rows.map((r) => {
        const pricing: ItemPricingData = {
          catalogItemId: r.id,
          erpItemId: r.erp_item_id,
          sku: r.sku,
          baseUom: r.base_uom,
          conversions: (Array.isArray(r.uom_conversions) ? r.uom_conversions : []) as UomConversion[],
          listPrice: null,
          standardCost: null,
          costUpdatedAt: null,
          categoryCode: r.category_code,
          isActive: r.is_active,
        };
        return [r.id, { ...r, pricing }] as const;
      }),
    );

    const quote =
      order.quote_id && order.quote_version !== null
        ? await tx.quoteVersion.findFirst({
            where: { quotation_id: order.quote_id, version: order.quote_version },
            include: { lines: { orderBy: { line_no: 'asc' } } },
          })
        : null;

    // Quoted lines the catalog has no item for can only be told by their words.
    const unlisted = (quote?.lines ?? []).filter((ql) => !ql.is_freight && !ql.catalog_item_id);
    const textOf = (ql: (typeof unlisted)[number]) => ql.description_snapshot ?? ql.raw_buyer_text ?? `Line ${ql.line_no}`;

    return {
      quote,
      uomSynonyms,
      unlisted: unlisted.map((ql) => ({ quoteLineId: ql.id, text: textOf(ql) })),
      lines: lines.map((l) => {
        const item = l.catalog_item_id ? (items.get(l.catalog_item_id) ?? null) : null;
        const said = normId(descriptions.get(l.line_no) ?? '');
        const same = item ? undefined : unlisted.find((ql) => ql.id === l.quote_line_id) ?? unlisted.find((ql) => said && normId(textOf(ql)) === said);
        const offCatalog = same ? { id: same.id, text: textOf(same), uom: same.uom, unitPrice: same.unit_price.toFixed(), qty: same.qty.toFixed() } : null;
        const qty = l.qty?.toFixed() ?? null;
        const conv = item ? convertOrderLine({ lineNo: l.line_no, qty, uom: l.uom }, item.pricing, uomSynonyms) : null;
        // A price stated for another unit ("per C") is brought to the line's own unit when it can be
        const stated = readPoPrice(attributes.get(l.line_no)).uom;
        const per = item && stated ? convertOrderLine({ lineNo: l.line_no, qty: '1', uom: stated }, item.pricing, uomSynonyms) : conv;
        const poPrice = l.unit_price
          ? conv?.priceFactor && per?.priceFactor
            ? dec(l.unit_price.toFixed()).div(dec(per.priceFactor)).mul(dec(conv.priceFactor)).toDecimalPlaces(6).toFixed()
            : l.unit_price.toFixed()
          : null;
        return {
          row: l,
          item,
          offCatalog,
          qty,
          conv,
          poPrice,
          priceUom: (per?.priceFactor ? conv?.priceUom : per?.priceUom) ?? l.uom,
          priceFactor: per?.priceFactor ? (conv?.priceFactor ?? null) : null,
        };
      }),
    };
  }

  /**
   * Compares the order with its quote again and stores the outcome. A difference a person already
   * settled is kept, unless what they settled has changed.
   */
  private async refreshDifferences(tx: TenantTx, order: InboundOrder): Promise<void> {
    const { quote, lines, unlisted } = await this.loadOrder(tx, order);
    const rfq = await tx.rfq.findUnique({ where: { id: order.rfq_id }, select: { received_at: true, related_quote_id: true } });
    const matches = await this.matchesOf(tx, order.rfq_id);
    const hdr = (order.header ?? {}) as Partial<ExtractedHeader>;
    const quoteHdr = (quote?.header ?? {}) as Record<string, string | null>;
    const quoteLines = (quote?.lines ?? []).filter((l) => !l.is_freight);

    for (const l of lines) {
      const quoteLineId = l.item ? (quoteLines.find((ql) => ql.catalog_item_id === l.item!.id)?.id ?? null) : (l.offCatalog?.id ?? null);
      if (quoteLineId !== l.row.quote_line_id) {
        await tx.inboundOrderLine.update({ where: { id: l.row.id }, data: { quote_line_id: quoteLineId } });
      }
    }

    const currency = quoteHdr.currency ?? (await tx.tenantSettings.findFirst({ select: { currency: true } }))?.currency;
    const all = compareOrder({
      quoteValidUntil: quoteHdr.validUntil ?? null,
      quoteShipTo: quoteHdr.shipTo ?? null,
      orderDateIso: (rfq?.received_at ?? order.created_at).toISOString().slice(0, 10),
      orderShipTo: hdr.shipTo?.raw ?? null,
      quoteLines: quoteLines.map((ql) => ({
        quoteLineId: ql.id,
        catalogItemId: ql.catalog_item_id ?? ql.id,
        sku: ql.sku_snapshot ?? unlisted.find((u) => u.quoteLineId === ql.id)?.text ?? null,
        baseQty: ql.catalog_item_id ? ql.base_qty.toFixed() : ql.qty.toFixed(),
        unitPrice: ql.unit_price.toFixed(),
        uom: ql.uom,
        unitFactor: ql.catalog_item_id ? ql.conversion_factor.toFixed() : null,
      })),
      orderLines: lines.map((l) => {
        const match = matches.get(l.row.line_no);
        if (l.offCatalog) {
          const same = !l.row.uom || sameUnit(l.row.uom, l.offCatalog.uom);
          return { orderLineId: l.row.id, lineNo: l.row.line_no, catalogItemId: l.offCatalog.id, baseQty: same ? l.qty : null, unitPrice: l.poPrice, uom: l.row.uom ?? l.offCatalog.uom };
        }
        return {
          orderLineId: l.row.id,
          lineNo: l.row.line_no,
          catalogItemId: l.item ? l.row.catalog_item_id : null,
          baseQty: l.conv?.baseQty ?? null,
          unitPrice: l.poPrice,
          uom: l.priceUom,
          unitFactor: l.priceFactor,
          matchReason: match?.reason ?? null,
          alternatives: match?.alternatives ?? [],
          quoteLines: unlisted.filter((u) => !lines.some((other) => other.offCatalog?.id === u.quoteLineId)),
        };
      }),
    }).map((d) => ({ ...d, message: inCurrency(d.message, currency) }));
    // Without a quote there is nothing to differ from, but an uncertain item still needs a person
    const wanted = quote ? all : all.filter((d) => d.data?.needsChoice);
    wanted.push(...(await this.quoteDoubts(tx, order, hdr.quoteReference, rfq?.related_quote_id ?? null)));
    const unread = isAcceptance(order.header) ? [] : ((order.header as { fileProblems?: string[] } | null)?.fileProblems ?? []);
    if (unread.length) {
      wanted.push({ kind: 'FILE_NOT_READ', severity: 'critical', message: `Not everything they sent could be read, so items may be missing here. ${unread.join(' ')}` });
    }
    const twice = await this.samePurchaseOrder(tx, order);
    if (twice) {
      wanted.push({
        kind: 'DUPLICATE_PO',
        severity: 'critical',
        message: `Purchase order ${order.buyer_po_number} ${twice.created_at < order.created_at ? 'already' : 'also'} came in on ${twice.created_at.toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' })}. Approve this one only if it is a second order.`,
        data: { orderId: twice.id },
      });
    }

    const stored = await tx.orderDifference.findMany({ where: { order_id: order.id } });
    const settled = stored.filter((d) => d.resolved_at);
    // One that is still true is kept as it is: somebody may have it open.
    const kept = stored.filter((s) => !s.resolved_at && wanted.some((d) => isUnchanged(s, d)));
    // An answer counts only for what it was given to: after another quote or item was chosen, it says nothing.
    const stillTrue = settled.filter((s) => s.resolution === CHOOSE_ITEM || wanted.some((d) => sameDifference(s, d)));
    await tx.orderDifference.deleteMany({ where: { order_id: order.id, id: { notIn: [...kept, ...stillTrue].map((s) => s.id) } } });
    for (const d of wanted) {
      if (settled.some((s) => sameDifference(s, d)) || kept.some((s) => isUnchanged(s, d))) continue;
      await tx.orderDifference.create({
        data: {
          tenant_id: order.tenant_id,
          order_id: order.id,
          order_line_id: d.orderLineId ?? null,
          quote_line_id: d.quoteLineId ?? null,
          kind: d.kind,
          severity: d.severity,
          message: d.message,
          data: (d.data ?? undefined) as object | undefined,
        },
      });
    }
  }

  /** What is uncertain about the quote itself: whose it is, and which version of it was ordered. */
  private async quoteDoubts(tx: TenantTx, order: InboundOrder, number: string | null | undefined, relatedId: string | null): Promise<OrderDiffItem[]> {
    if (isAcceptance(order.header)) return [];
    if (!order.quote_id) {
      const named = await this.namedQuote(tx, number, relatedId);
      if (!named) return [];
      const owner = named.customer_id ? (await tx.customer.findUnique({ where: { id: named.customer_id }, select: { name: true } }))?.name : null;
      return [
        {
          kind: 'QUOTE_NOT_THEIRS',
          severity: 'critical',
          message: `This order names quote ${named.quote_number}, which was made for ${owner ?? 'somebody else'}. ${order.customer_id ? 'It came from another customer' : 'We do not know this sender'}, so its prices are not used`,
          data: { quoteId: named.id },
        },
      ];
    }
    const doubts: OrderDiffItem[] = [];
    const [newest] = await tx.quoteVersion.findMany({
      where: { quotation_id: order.quote_id, version: { gt: order.quote_version ?? 0 } },
      orderBy: { version: 'desc' },
      take: 1,
      select: { version: true, status: true, approved_at: true },
    });
    if (newest) {
      const ready = LINKABLE.includes(newest.status) || newest.approved_at !== null;
      doubts.push({
        kind: 'NEWER_VERSION',
        severity: ready ? 'critical' : 'warning',
        message: ready
          ? `This is checked against version ${order.quote_version} of the quote. There is a version ${newest.version} too. Which one did they order from?`
          : `This is checked against version ${order.quote_version}, which the buyer has. Version ${newest.version} is still being prepared`,
        data: ready ? { version: newest.version, quoteId: order.quote_id } : undefined,
      });
    }
    const accepted = await acceptedSince(tx, order);
    if (accepted) doubts.push(accepted);
    return doubts;
  }

  /** An order from this customer with the same number, however it was typed: an earlier one, or a later one that was approved. */
  private async samePurchaseOrder(tx: TenantTx, order: InboundOrder): Promise<InboundOrder | null> {
    const number = order.buyer_po_number ? poNumber(order.buyer_po_number) : '';
    if (!number || !order.customer_id) return null;
    const others = await tx.inboundOrder.findMany({
      where: {
        customer_id: order.customer_id,
        id: { not: order.id },
        buyer_po_number: { not: null },
        OR: [{ status: { not: 'cancelled' }, created_at: { lt: order.created_at } }, { status: { in: ['approved', 'written'] } }],
      },
      orderBy: { created_at: 'desc' },
      take: 5_000,
    });
    for (const o of others.filter((x) => poNumber(x.buyer_po_number!) === number)) {
      // Whoever approved the later one may have said already that both are meant.
      const asked = await tx.orderDifference.count({ where: { order_id: o.id, kind: 'DUPLICATE_PO', resolved_at: { not: null }, data: { path: ['orderId'], equals: order.id } } });
      if (!asked) return o;
    }
    return null;
  }

  /** The order, if it can still be changed. Changing an approved order means it is approved again. */
  private async editableOrder(tx: TenantTx, orderId: string): Promise<InboundOrder> {
    await lockOrder(tx, orderId);
    const order = await tx.inboundOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
    if (order.status !== 'pending_review' && order.status !== 'approved') {
      throw new AppError('INVALID_TRANSITION', `This order is ${order.status} and can no longer be changed`, HttpStatus.CONFLICT);
    }
    await assertNotInErp(tx, order.tenant_id, order.id);
    if (order.status === 'pending_review') return order;
    await this.wonNoLonger(tx, order);
    // A file that was saved of it does not say any more what was ordered.
    return tx.inboundOrder.update({ where: { id: order.id }, data: { status: 'pending_review', exported_at: null, updated_at: new Date() } });
  }

  /** Approving an order is what made its quote won. Without that, another order or an online acceptance, the quote is open again. */
  private async wonNoLonger(tx: TenantTx, order: InboundOrder): Promise<void> {
    if (!order.quote_id || isAcceptance(order.header)) return;
    const others = await tx.inboundOrder.findMany({ where: { quote_id: order.quote_id, id: { not: order.id } }, select: { status: true, header: true } });
    const still = others.some(
      (o) => ['approved', 'written'].includes(o.status) || (isAcceptance(o.header) && (o.status !== 'cancelled' || (o.header as { retiredBy?: string }).retiredBy === order.id)),
    );
    if (!still) await tx.quotation.updateMany({ where: { id: order.quote_id, outcome: 'won' }, data: { outcome: null, outcome_at: null } });
  }

  async resolveDifference(
    tenantId: string,
    orderId: string,
    input: { diffId: string; resolution: string; catalogItemId?: string; quoteLineId?: string },
    userId: string,
    /** Whether this person may agree to a price under the lowest margin. */
    canApprove: boolean,
  ) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const diff = await tx.orderDifference.findFirst({ where: { id: input.diffId, order_id: orderId } });
      if (!diff) throw new AppError('NOT_FOUND', 'Order difference not found', HttpStatus.NOT_FOUND);
      const order = await this.editableOrder(tx, orderId);
      const invalid = (message: string) => new AppError('VALIDATION_FAILED', message, HttpStatus.BAD_REQUEST);

      const chosenItemId = input.catalogItemId;
      const chosen = chosenItemId ?? input.quoteLineId;
      const resolution = chosen ? CHOOSE_ITEM : input.resolution;
      if (chosen || needsChoice(diff)) {
        if (!diff.order_line_id) throw invalid('This difference is not about one line');
        if (!chosen && resolution !== REMOVE_LINE) {
          throw invalid('Choose the item for this line, or remove the line from the order');
        }
      }
      if (resolution === REMOVE_LINE && diff.kind !== 'NEW_LINE') {
        throw invalid('Only a line that is not on the quote can be removed');
      }
      if (resolution === ACCEPT_PO && diff.kind === 'QTY_CHANGED' && (diff.data as { orderQty?: string | null } | null)?.orderQty === null) {
        throw invalid('Their quantity could not be read. Change the line to what they ordered, or keep the quoted quantity');
      }
      if (resolution === KEEP_QUOTE && diff.kind === 'QTY_CHANGED') {
        const line = await tx.inboundOrderLine.findFirst({ where: { id: diff.order_line_id ?? undefined, order_id: orderId } });
        const same = await tx.inboundOrderLine.count({ where: { order_id: orderId, catalog_item_id: line?.catalog_item_id } });
        if (same > 1) throw invalid('This item is on more than one PO line, so the quoted quantity cannot be used for one of them');
      }

      if (resolution === ACCEPT_PO && !canApprove && (diff.kind === 'PRICE_BELOW_QUOTE' || diff.kind === 'NEW_LINE')) {
        await this.refuseUnderFloor(tx, order, diff.order_line_id);
      }

      const updated = await tx.orderDifference.update({
        where: { id: diff.id },
        data: { resolution, resolved_at: new Date(), resolved_by: userId },
      });
      if (chosenItemId) {
        const item = await tx.catalogItem.findUnique({ where: { id: chosenItemId }, select: { id: true, is_active: true } });
        if (!item?.is_active) throw invalid('That catalog item does not exist or is inactive');
        await tx.inboundOrderLine.update({ where: { id: diff.order_line_id! }, data: { catalog_item_id: item.id } });
        await this.refreshDifferences(tx, order);
      } else if (input.quoteLineId) {
        const { unlisted } = await this.loadOrder(tx, order);
        if (!unlisted.some((u) => u.quoteLineId === input.quoteLineId)) throw invalid('That line is not on the quote, or it has a catalog item');
        await tx.inboundOrderLine.update({ where: { id: diff.order_line_id! }, data: { catalog_item_id: null, quote_line_id: input.quoteLineId } });
        await this.refreshDifferences(tx, order);
      }
      return updated;
    });
  }

  /** The same limit a quote has: a price under the lowest margin takes a manager. */
  private async refuseUnderFloor(tx: TenantTx, order: InboundOrder, orderLineId: string | null): Promise<void> {
    const line = (await this.loadOrder(tx, order)).lines.find((l) => l.row.id === orderLineId);
    if (!line?.item?.standard_cost || !line.poPrice || !line.priceFactor) return;
    const { marginFloor, categoryMarginFloors } = await this.pricing.loadThresholds(tx);
    const floor = categoryMarginFloors[line.item.category_code ?? ''] ?? marginFloor;
    const price = dec(line.poPrice);
    const margin = price.gt(0) ? price.sub(dec(line.item.standard_cost.toFixed()).mul(line.priceFactor)).div(price) : dec(-1);
    if (margin.gte(floor)) return;
    throw new AppError(
      'FORBIDDEN',
      `This price leaves less than your lowest margin of ${dec(floor).mul(100).toFixed(1)}%. Only a manager can accept it.`,
      HttpStatus.FORBIDDEN,
    );
  }

  /** Links an order to the quote it answers and compares the two. */
  async linkQuote(tenantId: string, orderId: string, quotationId: string, userId: string, version?: number) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const order = await this.editableOrder(tx, orderId);
      const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!quote) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (order.customer_id && quote.customer_id && order.customer_id !== quote.customer_id) {
        throw new AppError('VALIDATION_FAILED', 'That quote was made for another customer', HttpStatus.BAD_REQUEST);
      }
      if (version !== undefined && !(await tx.quoteVersion.count({ where: { quotation_id: quote.id, version, ...WAS_APPROVED } }))) {
        throw new AppError('VALIDATION_FAILED', `Version ${version} of this quote was never approved`, HttpStatus.BAD_REQUEST);
      }
      const { quoteGuessed: _, ...header } = (order.header ?? {}) as Record<string, unknown>;
      const linked = await tx.inboundOrder.update({
        where: { id: order.id },
        data: {
          header: header as object,
          quote_id: quote.id,
          quote_version: version ?? (await this.quotedVersion(tx, quote.id)),
          customer_id: order.customer_id ?? quote.customer_id,
          updated_at: new Date(),
        },
      });
      await giveBackAcceptance(tx, linked.id);
      await retireAcceptanceOrders(tx, tenantId, quote.id, linked);
      await this.refreshDifferences(tx, linked);
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'order.linked',
        entity: 'inbound_order',
        entityId: orderId,
        after: { quotationId, version: linked.quote_version },
      });
      return linked;
    });
  }

  /** Puts a line right that was read or matched wrongly. Answers about the line as it stood before no longer count. */
  async changeLine(tenantId: string, orderId: string, lineId: string, change: { qty?: string; uom?: string; catalogItemId?: string }, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const order = await this.editableOrder(tx, orderId);
      const invalid = (message: string) => new AppError('VALIDATION_FAILED', message, HttpStatus.BAD_REQUEST);
      if (isAcceptance(order.header)) throw invalid('The buyer accepted the quote as it stands, so its lines cannot be changed here');
      const line = await tx.inboundOrderLine.findFirst({ where: { id: lineId, order_id: order.id } });
      if (!line) throw new AppError('NOT_FOUND', 'Line not found', HttpStatus.NOT_FOUND);
      if (change.catalogItemId && !(await tx.catalogItem.findUnique({ where: { id: change.catalogItemId }, select: { is_active: true } }))?.is_active) {
        throw invalid('That catalog item does not exist or is inactive');
      }
      await tx.inboundOrderLine.update({
        where: { id: line.id },
        data: {
          ...(change.qty !== undefined ? { qty: change.qty } : {}),
          ...(change.uom !== undefined ? { uom: change.uom } : {}),
          ...(change.catalogItemId ? { catalog_item_id: change.catalogItemId, quote_line_id: null } : {}),
        },
      });
      const read = (await this.loadOrder(tx, order)).lines.find((l) => l.row.id === line.id);
      if ((change.qty !== undefined || change.uom !== undefined) && read?.conv?.problem) throw invalid(read.conv.problem);
      await tx.orderDifference.deleteMany({ where: { order_id: order.id, order_line_id: line.id } });
      await this.refreshDifferences(tx, order);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'order.line_changed', entity: 'inbound_order', entityId: orderId, after: { line: line.line_no, ...change } });
      return { ok: true };
    });
  }

  /** The PO number and the address, when they were read wrongly or not at all. */
  async changeDetails(tenantId: string, orderId: string, change: { buyerPoNumber?: string | null; shipTo?: string | null }, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const order = await this.editableOrder(tx, orderId);
      const accepted = isAcceptance(order.header);
      if (accepted && change.shipTo !== undefined) {
        throw new AppError('VALIDATION_FAILED', 'The buyer accepted the quote as it stands, so its address cannot be changed here', HttpStatus.BAD_REQUEST);
      }
      const changed = await tx.inboundOrder.update({
        where: { id: order.id },
        data: {
          ...(change.buyerPoNumber !== undefined ? { buyer_po_number: change.buyerPoNumber } : {}),
          ...(change.shipTo !== undefined ? { header: { ...(order.header as object), shipTo: { raw: change.shipTo } } } : {}),
          updated_at: new Date(),
        },
      });
      if (!accepted) await this.refreshDifferences(tx, changed);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'order.details_changed', entity: 'inbound_order', entityId: orderId, after: change });
      return { ok: true };
    });
  }

  /** Takes an answer back, so that it can be given again. */
  async reconsider(tenantId: string, orderId: string, diffId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const diff = await tx.orderDifference.findFirst({ where: { id: diffId, order_id: orderId, resolved_at: { not: null } } });
      if (!diff) throw new AppError('NOT_FOUND', 'Order difference not found', HttpStatus.NOT_FOUND);
      if (diff.resolution === CHOOSE_ITEM) throw new AppError('VALIDATION_FAILED', 'Change the item on the line itself', HttpStatus.BAD_REQUEST);
      const order = await this.editableOrder(tx, orderId);
      await tx.orderDifference.update({ where: { id: diff.id }, data: { resolution: null, resolved_at: null, resolved_by: null } });
      if (!isAcceptance(order.header)) await this.refreshDifferences(tx, order);
      return { ok: true };
    });
  }

  /** The order will not be carried out: withdrawn by the buyer, sent twice, or not an order at all. */
  async cancelOrder(tenantId: string, orderId: string, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      await lockOrder(tx, orderId);
      const order = await tx.inboundOrder.findUnique({ where: { id: orderId } });
      if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      if (order.status === 'cancelled') return { ok: true };
      if ((await ordersInErp(tx, tenantId, [order])).size > 0) {
        throw new AppError('INVALID_TRANSITION', 'A sales order for this is in your ERP, or was saved as a file for it. Cancel it there.', HttpStatus.CONFLICT);
      }
      await tx.inboundOrder.update({ where: { id: order.id }, data: { status: 'cancelled', updated_at: new Date() } });
      await giveBackAcceptance(tx, order.id);
      if (order.status === 'approved') await this.wonNoLonger(tx, order);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'order.cancelled', entity: 'inbound_order', entityId: orderId });
      return { ok: true };
    });
  }

  async reopenOrder(tenantId: string, orderId: string, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      await lockOrder(tx, orderId);
      const { count } = await tx.inboundOrder.updateMany({ where: { id: orderId, status: 'cancelled' }, data: { status: 'pending_review', updated_at: new Date() } });
      if (!count) throw new AppError('INVALID_TRANSITION', 'Only a cancelled order can be taken back', HttpStatus.CONFLICT);
      const order = await tx.inboundOrder.findUniqueOrThrow({ where: { id: orderId } });
      if (!isAcceptance(order.header)) {
        if (order.quote_id && !(order.header as { quoteGuessed?: boolean } | null)?.quoteGuessed) await retireAcceptanceOrders(tx, tenantId, order.quote_id, order);
        await this.refreshDifferences(tx, order);
      }
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'order.reopened', entity: 'inbound_order', entityId: orderId });
      return { ok: true };
    });
  }

  async approveOrder(tenantId: string, orderId: string, userId: string) {
    // Compared once more: the quote may have been revised, or accepted online, since the order came in.
    const news = await this.tenancy.withTenant(tenantId, async (tx) => {
      await lockOrder(tx, orderId);
      const order = await tx.inboundOrder.findUnique({ where: { id: orderId } });
      if (order?.status !== 'pending_review' || isAcceptance(order.header)) return 0;
      const unsettled = { where: { order_id: orderId, resolved_at: null }, select: { message: true } };
      const before = new Set((await tx.orderDifference.findMany(unsettled)).map((d) => d.message));
      await this.refreshDifferences(tx, order);
      return (await tx.orderDifference.findMany(unsettled)).filter((d) => !before.has(d.message)).length;
    });
    if (news > 0) {
      throw new AppError('BLOCKING_EXCEPTIONS', 'There is a new difference since you opened this order. Look at it first.', HttpStatus.BAD_REQUEST);
    }
    return this.tenancy.withTenant(tenantId, async (tx) => {
      await lockOrder(tx, orderId);
      const ord = await tx.inboundOrder.findUnique({
        where: { id: orderId },
        include: { differences: true },
      });
      if (!ord) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      if (ord.status !== 'pending_review') {
        throw new AppError('INVALID_TRANSITION', `This order is already ${ord.status}`, HttpStatus.CONFLICT);
      }
      const unresolvedCrit = ord.differences.filter((d) => d.severity === 'critical' && !d.resolved_at);
      if (unresolvedCrit.length > 0) {
        throw new AppError('BLOCKING_EXCEPTIONS', 'Resolve critical order differences before approval', HttpStatus.BAD_REQUEST, {
          differences: unresolvedCrit.map((d) => ({ id: d.id, message: d.message })),
        });
      }
      // What cannot be written now could not be written after approval either.
      const problems = ord.quote_id && ord.customer_id ? (await this.documentOf(tx, ord, ON_SCREEN)).problems : [];
      if (problems.length > 0) {
        throw new AppError('BLOCKING_EXCEPTIONS', `This cannot become a sales order yet. ${problems.map((p) => `${p.message}.`).join(' ')}`, HttpStatus.BAD_REQUEST);
      }
      const updated = await tx.inboundOrder.update({
        where: { id: orderId },
        data: { status: 'approved', updated_at: new Date() },
      });
      if (ord.quote_id) {
        await tx.quotation.update({ where: { id: ord.quote_id }, data: { outcome: 'won', outcome_at: new Date() } });
        await this.followups.cancelAllForQuotation(tx, ord.quote_id, 'po_linked');
      }
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'order.approved',
        entity: 'inbound_order',
        entityId: orderId,
      });
      return updated;
    });
  }

  /** Writes what the buyer ordered. Each purchase order gets one sales order, however often this runs. */
  async writeSalesOrder(tenantId: string, orderId: string, userId: string) {
    const res = await this.erp.writeDocument({
      tenantId,
      userId,
      docType: 'SALES_ORDER',
      build: (tx, target) => this.buildSalesOrder(tx, tenantId, orderId, target),
    });
    // An export is a file for someone to import. That is not the same as being in an ERP.
    await this.tenancy.withTenant(tenantId, async (tx) => {
      if (res.status === 'SUCCESS') await tx.inboundOrder.update({ where: { id: orderId }, data: { status: 'written', updated_at: new Date() } });
      // Not when it was changed since: the file then says something else than the order.
      if (res.status === 'EXPORTED') await tx.inboundOrder.updateMany({ where: { id: orderId, status: 'approved' }, data: { exported_at: new Date(), updated_at: new Date() } });
    });
    return res;
  }

  /** For an order somebody typed into the ERP themselves, so that it does not wait here and is not written twice. */
  async markEntered(tenantId: string, orderId: string, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const { count } = await tx.inboundOrder.updateMany({ where: { id: orderId, status: 'approved' }, data: { status: 'written', updated_at: new Date() } });
      if (count === 0) throw new AppError('INVALID_TRANSITION', 'Only an approved order can be marked as entered', HttpStatus.CONFLICT);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'order.entered_by_hand', entity: 'inbound_order', entityId: orderId });
      return { ok: true };
    });
  }

  /** The order as a person checks it: what was ordered beside what it will cost, before and after approval. */
  async view(tenantId: string, orderId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const order = await tx.inboundOrder.findUnique({ where: { id: orderId }, include: { lines: { orderBy: { line_no: 'asc' } }, differences: true } });
      if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      const linkedQuote = order.quote_id
        ? await tx.quotation.findUnique({ where: { id: order.quote_id }, select: { id: true, quote_number: true, rfq_id: true, status: true } })
        : null;
      const customer = order.customer_id ? await tx.customer.findUnique({ where: { id: order.customer_id }, select: { id: true, name: true } }) : null;
      const rfq = await tx.rfq.findUnique({ where: { id: order.rfq_id }, select: { header: true, message: { select: { channel: true, sender_name: true, sender_address: true, sender_check: true } } } });
      const { quote, lines } = await this.loadOrder(tx, order);
      const built = quote && customer ? await this.documentOf(tx, order, ON_SCREEN) : null;
      const amounts = new Map(
        built?.lineNos.map((no, i) => {
          const l = built.doc.lines[i]!;
          return [no, { price: l.unitPrice, priceQty: l.qty, priceUom: l.uom, amount: roundHalfUp(dec(l.qty).mul(l.unitPrice), 2) }];
        }),
      );
      const written = await tx.erpWritebackLog.findUnique({
        where: { tenant_id_idempotency_key: { tenant_id: tenantId, idempotency_key: orderWriteKey(tenantId, order.id) } },
        select: { status: true, erp_reference: true, response_payload: true },
      });
      const header = (quote?.header ?? {}) as Record<string, string | null>;
      return {
        ...order,
        linkedQuote,
        customer,
        // An accepted quote hangs off the request it was made for, so its sender is the buyer too.
        sender: rfq ? buyerOf(rfq.message, rfq.header) : null,
        /** The order names no quote. This one has the same items. */
        quoteGuessed: (order.header as { quoteGuessed?: boolean } | null)?.quoteGuessed === true,
        /** It was changed after a file of it was saved, and the file may be in the ERP already. */
        fileOutdated: written?.status === 'EXPORTED' && !order.exported_at,
        senderDoubted: rfq?.message.sender_check === 'fail',
        lines: order.lines.map((l) => {
          const read = lines.find((x) => x.row.id === l.id);
          return { ...l, sku: read?.item?.sku ?? null, name: read?.item?.name ?? read?.offCatalog?.text ?? null, ...(amounts.get(l.line_no) ?? { price: null, amount: null }) };
        }),
        freight: built?.doc.freight?.amount ?? null,
        total: built ? [...amounts.values()].reduce((sum, a) => sum.add(a.amount), dec(built.doc.freight?.amount ?? 0)).toFixed(2) : null,
        /** What still keeps lines out of the total. */
        problems: built?.problems.map((p) => p.message) ?? [],
        shipTo: built?.doc.shipToRef ?? null,
        paymentTerms: header.terms ?? null,
        currency: header.currency ?? null,
        erp: written ? { status: written.status, reference: written.erp_reference, differences: (written.response_payload as { differences?: string[] } | null)?.differences ?? [] } : null,
      };
    });
  }

  /** The quotes this order can be tied to: the customer's own when we know who ordered, the newest first. */
  async linkableQuotes(who: Pick<AuthenticatedSession, 'tenantId' | 'userId' | 'role'>, orderId: string) {
    return this.tenancy.withTenant(who.tenantId, async (tx) => {
      const order = await tx.inboundOrder.findUnique({ where: { id: orderId }, select: { customer_id: true } });
      if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      const seen = await visiblePage(tx, who, 'quotation', { limit: 5_000 });
      const quotes = await tx.quotation.findMany({
        where: {
          versions: { some: WAS_APPROVED },
          ...(order.customer_id ? { customer_id: order.customer_id } : {}),
          ...(seen ? { id: { in: seen } } : {}),
        },
        orderBy: { created_at: 'desc' },
        take: 500,
        select: { id: true, quote_number: true, customer_id: true },
      });
      const names = await tx.customer.findMany({ where: { id: { in: quotes.flatMap((q) => q.customer_id ?? []) } }, select: { id: true, name: true } });
      const nameOf = new Map(names.map((c) => [c.id, c.name]));
      return { items: quotes.map((q) => ({ id: q.id, quoteNumber: q.quote_number, customerName: q.customer_id ? (nameOf.get(q.customer_id) ?? null) : null })) };
    });
  }

  /** An email telling the buyer what their order was taken as, from the same lines the sales order gets. */
  async confirmation(tenantId: string, orderId: string): Promise<{ to: string | null; subject: string; body: string }> {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const { doc } = await this.buildSalesOrder(tx, tenantId, orderId, ON_SCREEN, true);
      const order = await tx.inboundOrder.findUniqueOrThrow({ where: { id: orderId } });
      const rfq = await tx.rfq.findUnique({ where: { id: order.rfq_id }, include: { message: true } });
      const items = await tx.catalogItem.findMany({ where: { erp_item_id: { in: doc.lines.map((l) => l.erpItemId) } }, select: { erp_item_id: true, sku: true } });
      const sku = new Map(items.map((i) => [i.erp_item_id, i.sku]));
      const quote = order.quote_id
        ? await tx.quoteVersion.findFirst({ where: { quotation_id: order.quote_id, version: order.quote_version ?? undefined }, select: { header: true } })
        : null;
      const currency =
        (quote?.header as { currency?: string } | undefined)?.currency ?? (await tx.tenantSettings.findFirst({ select: { currency: true } }))?.currency ?? 'USD';
      const money = (v: ReturnType<typeof dec>, places = 2) =>
        v.toNumber().toLocaleString('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: places });
      let total = dec(doc.freight?.amount ?? 0);
      const lines = doc.lines.map((l) => {
        const extended = dec(roundHalfUp(dec(l.qty).mul(l.unitPrice), 2));
        total = total.add(extended);
        return `- ${[`${dec(l.qty).toFixed()} ${l.uom}`, sku.get(l.erpItemId), l.description].filter(Boolean).join('  ')} at ${money(dec(l.unitPrice), 6)}, ${money(extended)}`;
      });
      const buyer = rfq ? buyerOf(rfq.message, rfq.header) : null;
      const name = firstName(buyer?.name);
      const number = order.buyer_po_number;
      return {
        to: buyer?.address ?? null,
        subject: number ? `Your order ${number} is confirmed` : 'Your order is confirmed',
        body: [
          `Hello${name ? ` ${name}` : ''},`,
          '',
          `Thank you for your order${number ? ` ${number}` : ''}. This is what we have:`,
          '',
          ...lines,
          '',
          ...(doc.freight ? [`Freight: ${money(dec(doc.freight.amount))}`] : []),
          `Total before tax: ${money(total)}`,
          ...(doc.shipToRef ? [`Ship to: ${doc.shipToRef}`] : []),
          '',
          'If anything is not right, please reply to this email.',
          '',
        ].join('\n'),
      };
    });
  }

  private async buildSalesOrder(
    tx: TenantTx,
    tenantId: string,
    orderId: string,
    target: DocumentTarget,
    /** To tell the buyer about it, not to write it. */
    toRead = false,
  ): Promise<DocumentSource & { idempotencyKey: string }> {
    if (!toRead) await lockOrder(tx, orderId);
    const order = await tx.inboundOrder.findUnique({ where: { id: orderId }, include: { differences: true } });
    if (!order) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
    if (order.status !== 'approved' && !(toRead && order.status === 'written')) {
      const why = order.status === 'written' ? 'This order is already in the ERP' : 'Approve the order first';
      throw new AppError('INVALID_TRANSITION', why, HttpStatus.CONFLICT);
    }
    const { quote } = await this.loadOrder(tx, order);
    if (!order.quote_id || !quote) {
      const candidates = order.customer_id
        ? await tx.quotation.findMany({
            where: { customer_id: order.customer_id, status: 'sent' },
            orderBy: { created_at: 'desc' },
            take: 10,
            select: { id: true, quote_number: true },
          })
        : [];
      throw new AppError(
        'VALIDATION_FAILED',
        'This purchase order is not linked to a quote, so it has no agreed prices. Link it to the quote it answers, then write it.',
        HttpStatus.BAD_REQUEST,
        { reason: 'ORDER_NOT_LINKED', candidates },
      );
    }
    if (!LINKABLE.includes(quote.status) && quote.status !== 'superseded' && !quote.approved_at) {
      throw new AppError('INVALID_TRANSITION', 'The linked quote was never approved', HttpStatus.CONFLICT);
    }
    if (!toRead) await assertNotAlreadyWritten(tx, tenantId, order);
    const customer = order.customer_id ? await tx.customer.findUnique({ where: { id: order.customer_id } }) : null;
    if (!customer) {
      throw new AppError('VALIDATION_FAILED', 'Customer is required for ERP write-back', HttpStatus.BAD_REQUEST);
    }
    const built = await this.documentOf(tx, order, target);
    return { ...built, quotationId: order.quote_id, version: quote.version, idempotencyKey: orderWriteKey(tenantId, order.id) };
  }

  /** The order as a sales order: its lines at the agreed prices, with what a person decided about each difference. */
  private async documentOf(tx: TenantTx, order: InboundOrder & { differences: OrderDifference[] }, target: DocumentTarget): Promise<BuiltDocument> {
    const { quote, lines, uomSynonyms } = await this.loadOrder(tx, order);
    const customer = order.customer_id ? await tx.customer.findUnique({ where: { id: order.customer_id } }) : null;
    if (!quote || !order.quote_id || !customer) throw new Error('An order without a quote and a customer has no document');
    const quoteNumber = (await tx.quotation.findUnique({ where: { id: order.quote_id }, select: { quote_number: true } }))?.quote_number;
    // An accepted quote is written exactly as the buyer saw it, line by line.
    if (isAcceptance(order.header)) {
      return documentFromQuote(tx, {
        version: quote,
        customer,
        target,
        head: {
          docType: 'SALES_ORDER',
          reference: buildOrderErpReference(order.id),
          memo: ['Accepted online', quoteNumber, (order.header as { requestReference?: string | null }).requestReference].filter(Boolean).join(' | '),
          buyerPo: order.buyer_po_number ?? undefined,
        },
      });
    }

    const settled = (kind: string, lineId: string | null, resolution: string) =>
      order.differences.some(
        (d) => d.resolved_at && d.kind === kind && d.order_line_id === lineId && d.resolution === resolution,
      );
    const hdr = (order.header ?? {}) as Partial<ExtractedHeader>;
    const quoteHdr = (quote.header ?? {}) as Record<string, string | null>;
    const shipTo = settled('SHIP_TO_CHANGED', null, KEEP_QUOTE)
      ? quoteHdr.shipTo
      : (hdr.shipTo?.raw ?? quoteHdr.shipTo);
    const freight = quote.freight as FreightConfig | null;
    if (target.needsErpItems) assertInErp(customer);

    return buildOrderDocument({
      head: {
        docType: 'SALES_ORDER',
        reference: buildOrderErpReference(order.id),
        erpCustomerId: customer.erp_customer_id,
        date: new Date().toISOString().slice(0, 10),
        memo: [
          order.buyer_po_number ? `PO ${order.buyer_po_number}` : null,
          quoteNumber,
        ]
          .filter(Boolean)
          .join(' | '),
        buyerPo: order.buyer_po_number ?? undefined,
        shipTo: shipTo ?? undefined,
      },
      lines: lines.map((l) => ({
        lineNo: l.row.line_no,
        rawText: l.row.raw_text,
        qty: l.qty,
        uom: l.row.uom,
        poPrice: l.priceFactor || l.offCatalog ? l.poPrice : null,
        item: l.item?.pricing ?? null,
        offCatalog: l.offCatalog,
        erpItemId: l.item?.erp_item_id ?? null,
        description: l.item?.name ?? null,
        quoted: quote.lines
          .filter((ql) => !ql.is_freight && ql.catalog_item_id && ql.catalog_item_id === l.row.catalog_item_id)
          .map((ql) => ({
            baseQty: ql.base_qty.toFixed(),
            unitPrice: ql.unit_price.toFixed(),
            unitFactor: ql.conversion_factor.toFixed(),
          })),
        decision: {
          removed: settled('NEW_LINE', l.row.id, REMOVE_LINE),
          usePoPrice: ['PRICE_BELOW_QUOTE', 'PRICE_ABOVE_QUOTE', 'NEW_LINE'].some((k) => settled(k, l.row.id, ACCEPT_PO)),
          useQuotedQty: settled('QTY_CHANGED', l.row.id, KEEP_QUOTE),
        },
      })),
      freight: !freight
        ? null
        : freight.mode === 'pct'
          ? { mode: 'percent', pct: freight.value }
          : { mode: 'flat', amount: quote.freight_amount?.toFixed() ?? freight.value },
      uomSynonyms,
      target: { ...target, currency: quoteHdr.currency ?? undefined },
    });
  }
}
