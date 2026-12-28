import { Injectable } from '@nestjs/common';
import { dec } from '@cd/pricing';
import { DEFAULT_PACK, loadDefaultPack } from '@cd/vertical-packs';
import { normId } from '../catalog/normalise.js';
import type { PastQuoteRecord } from '../lists/list-reading.js';
import { ListsService } from '../lists/lists.service.js';
import { MatchingService, type RequestToMatch } from '../matching/matching.service.js';
import { QuotePricingService, type RecomputeLineInput } from '../pricing/quote-pricing.service.js';
import { erpName, ErpService } from '../erp/erp.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

export type ReplayResult =
  /** The same item was chosen without help. */
  | 'same'
  /** Another item was chosen: the one kind of answer that could have gone out wrong. */
  | 'different'
  /** Left for the rep, with the item sent among the suggestions. */
  | 'offered'
  /** Left for the rep, without it. */
  | 'blank'
  /** The item sent is not in the catalog now, so there was nothing to find. */
  | 'not_in_catalog';

interface SentLine {
  /** The line of the request that this answered. */
  lineNo: number;
  itemId: string | null;
  sku: string | null;
  price: string | null;
  uom: string | null;
}

export interface ReplayLine {
  asked: string;
  sentSku: string | null;
  replaySku: string | null;
  result: ReplayResult;
  sentPrice: string | null;
  replayPrice: string | null;
  priceDiffers: boolean;
}

/**
 * Quotes past requests again with today's catalog and rules, and compares each line with what was
 * actually sent. Nothing is saved.
 */
@Injectable()
export class ReplayService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly matching: MatchingService,
    private readonly pricing: QuotePricingService,
    private readonly lists: ListsService,
    private readonly erp: ErpService,
  ) {}

  /** Some ERPs give a customer's prices only while a quote is made. Then there is nothing here to compare prices with. */
  async pricesOnlyIn(tenantId: string): Promise<string | null> {
    const conn = await this.erp.getActiveConnection(tenantId);
    return conn && conn.provider !== 'CSV' && !this.erp.canSyncPrices(conn.provider, tenantId) ? erpName(conn.provider) : null;
  }

  async run(tenantId: string, params: { offset: number; limit: number; useWording: boolean }) {
    const { sent, total, packId } = await this.tenancy.withTenant(tenantId, async (tx) => {
      const where = { rfq_id: { not: null }, versions: { some: { sent_at: { not: null } } } };
      const [total, sent, settings] = await Promise.all([
        tx.quotation.count({ where }),
        tx.quotation.findMany({
          where,
          orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
          skip: params.offset,
          take: params.limit,
          include: {
            versions: { where: { sent_at: { not: null } }, orderBy: { version: 'desc' }, take: 1, include: { lines: true } },
          },
        }),
        tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } }),
      ]);
      return { sent, total, packId: settings?.vertical_pack ?? DEFAULT_PACK };
    });

    const pricesOnlyIn = await this.pricesOnlyIn(tenantId);
    const quotes = [];
    for (const quote of sent) {
      const version = quote.versions[0]!;
      const rfq = await this.tenancy.withTenant(tenantId, (tx) =>
        tx.rfq.findUnique({ where: { id: quote.rfq_id! }, include: { lines: { orderBy: { line_no: 'asc' } } } }),
      );
      if (!rfq) continue;
      const sentLines = version.lines
        .filter((l) => !l.is_freight && l.catalog_item_id && l.rfq_line_id)
        .sort((a, b) => a.line_no - b.line_no)
        .flatMap((line): SentLine[] => {
          const asked = rfq.lines.find((r) => r.id === line.rfq_line_id);
          return asked ? [{ lineNo: asked.line_no, itemId: line.catalog_item_id, sku: line.sku_snapshot, price: line.unit_price.toString(), uom: line.uom }] : [];
        });
      quotes.push({
        quotationId: quote.id,
        quoteNumber: quote.quote_number,
        lines: await this.compare(tenantId, { packId, request: { ...rfq, customer_id: quote.customer_id }, sent: sentLines, useWording: params.useWording }),
      });
    }
    return { total, offset: params.offset, quotes, pricesOnlyIn };
  }

  /** The same for quotes from before the platform was used, read from a file. */
  async pastQuotes(tenantId: string, records: Array<Omit<PastQuoteRecord, 'date'>>): Promise<Array<ReplayLine & { quote: string | null }>> {
    const { packId, itemOf, customerOf } = await this.tenancy.withTenant(tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } });
      return {
        packId: settings?.vertical_pack ?? DEFAULT_PACK,
        itemOf: await this.lists.itemsOf(tx, records.map((r) => r.item)),
        customerOf: await this.lists.customersOf(tx, records.map((r) => r.customer)),
      };
    });
    const pack = loadDefaultPack(packId);
    const out = new Map<number, ReplayLine & { quote: string | null }>();
    // One customer at a time, because their own prices and part numbers count.
    const byCustomer = new Map<string | null, Array<Omit<PastQuoteRecord, 'date'> & { i: number }>>();
    records.forEach((r, i) => {
      const id = r.customer ? (customerOf(r.customer) ?? null) : null;
      byCustomer.set(id, [...(byCustomer.get(id) ?? []), { ...r, i }]);
    });
    for (const [customerId, asked] of byCustomer) {
      const lines = await this.compare(tenantId, {
        packId,
        useWording: true,
        // The same file may have been loaded to learn from. Then it would only say what it was told.
        useLearner: false,
        request: {
          customer_id: customerId,
          lines: asked.map((r, k) => ({
            line_no: k + 1,
            raw_text: [r.partNumber, r.asked].filter(Boolean).join(' '),
            description_raw: r.asked,
            part_number_raw: r.partNumber,
            attributes: pack.extract(`${r.partNumber ?? ''} ${r.asked}`) as RequestToMatch['lines'][number]['attributes'],
            uom_raw: r.uom,
            qty: r.qty,
          })),
        },
        sent: asked.map((r, k) => ({ lineNo: k + 1, itemId: itemOf(r.item)?.id ?? null, sku: r.item, price: r.price, uom: r.uom })),
      });
      asked.forEach((r, k) => out.set(r.i, { ...lines[k]!, quote: r.quote }));
    }
    return records.map((_, i) => out.get(i)!);
  }

  private async compare(
    tenantId: string,
    params: { packId: string; request: RequestToMatch; sent: SentLine[]; useWording: boolean; useLearner?: boolean },
  ): Promise<ReplayLine[]> {
    const { request, sent } = params;
    const matches = new Map(
      (await this.matching.proposeMatches({ tenantId, rfq: request, packId: params.packId, useWording: params.useWording, useLearner: params.useLearner })).map((m) => [m.lineNo, m]),
    );
    const askedOf = new Map(request.lines.map((l) => [l.line_no, l]));
    const inputs = sent.map(({ lineNo }, i): RecomputeLineInput => {
      const [asked, match] = [askedOf.get(lineNo)!, matches.get(lineNo)];
      return {
        lineNo: i + 1,
        rawBuyerText: asked.raw_text,
        catalogItemId: match?.chosen?.catalogItemId ?? null,
        requestedQty: asked.qty?.toString() ?? null,
        requestedUom: asked.uom_raw,
        matchStage: match?.chosen?.stage ?? null,
        matchConfidence: match?.confidence ?? 0,
        matchDecision: match?.decision ?? 'no_match',
        matchReason: match?.reason ?? null,
        matchEvidence: match?.chosen?.evidence ?? null,
        sourceVia: 'table',
      };
    });
    const isPriced = (await this.pricesOnlyIn(tenantId)) === null;
    const priced = await this.tenancy.withTenant(tenantId, (tx) =>
      this.pricing.priceAndEvaluate(tx, {
        tenantId,
        customerId: request.customer_id,
        header: { shipTo: null, requestedDate: null },
        freight: null,
        live: null,
        lines: inputs,
      }),
    );

    return sent.map((line, i) => {
      const match = matches.get(line.lineNo);
      const chosen = match?.chosen?.catalogItemId ?? null;
      const result: ReplayResult = !line.itemId
        ? 'not_in_catalog'
        : chosen
          ? chosen === line.itemId
            ? 'same'
            : 'different'
          : match?.alternatives.some((a) => a.catalogItemId === line.itemId)
            ? 'offered'
            : 'blank';
      const now = priced.pricedLineDetails[i]!;
      const newPrice = isPriced && result === 'same' ? now.priced.unitPrice : null;
      return {
        asked: askedOf.get(line.lineNo)!.raw_text,
        sentSku: line.sku,
        replaySku: now.skuSnapshot,
        result,
        sentPrice: line.price,
        replayPrice: newPrice,
        // Half a percent covers rounding between pack sizes.
        priceDiffers:
          newPrice !== null &&
          line.price !== null &&
          normId(now.priced.uom) === normId(line.uom ?? now.priced.uom) &&
          dec(newPrice).sub(line.price).abs().gt(dec(line.price).mul('0.005')),
      };
    });
  }
}
