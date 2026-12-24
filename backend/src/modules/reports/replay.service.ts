import { Injectable } from '@nestjs/common';
import { dec } from '@cd/pricing';
import { MatchingService } from '../matching/matching.service.js';
import { QuotePricingService, type RecomputeLineInput } from '../pricing/quote-pricing.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

export type ReplayResult =
  /** The same item was chosen without help. */
  | 'same'
  /** Another item was chosen: the one kind of answer that could have gone out wrong. */
  | 'different'
  /** Left for the rep, with the item sent among the suggestions. */
  | 'offered'
  /** Left for the rep, without it. */
  | 'blank';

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
  ) {}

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
      return { sent, total, packId: settings?.vertical_pack ?? 'fasteners' };
    });

    const quotes = [];
    for (const quote of sent) {
      const version = quote.versions[0]!;
      const rfq = await this.tenancy.withTenant(tenantId, (tx) =>
        tx.rfq.findUnique({ where: { id: quote.rfq_id! }, include: { lines: { orderBy: { line_no: 'asc' } } } }),
      );
      if (!rfq) continue;
      const matches = new Map(
        (await this.matching.proposeMatches({ tenantId, rfq, packId, useWording: params.useWording })).map((m) => [m.lineNo, m]),
      );
      const pairs = version.lines
        .filter((l) => !l.is_freight && l.catalog_item_id && l.rfq_line_id)
        .sort((a, b) => a.line_no - b.line_no)
        .flatMap((line) => {
          const asked = rfq.lines.find((r) => r.id === line.rfq_line_id);
          return asked ? [{ line, asked, match: matches.get(asked.line_no) }] : [];
        });

      const inputs: RecomputeLineInput[] = pairs.map(({ line, asked, match }) => ({
        lineNo: line.line_no,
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
      }));
      const priced = await this.tenancy.withTenant(tenantId, (tx) =>
        this.pricing.priceAndEvaluate(tx, {
          tenantId,
          customerId: quote.customer_id,
          header: { shipTo: null, requestedDate: null },
          freight: null,
          live: null,
          lines: inputs,
        }),
      );

      quotes.push({
        quotationId: quote.id,
        quoteNumber: quote.quote_number,
        lines: pairs.map(({ line, asked, match }, i) => {
          const chosen = match?.chosen?.catalogItemId ?? null;
          const result: ReplayResult = chosen
            ? chosen === line.catalog_item_id
              ? 'same'
              : 'different'
            : match?.alternatives.some((a) => a.catalogItemId === line.catalog_item_id)
              ? 'offered'
              : 'blank';
          const now = priced.pricedLineDetails[i]!;
          const newPrice = result === 'same' ? now.priced.unitPrice : null;
          return {
            asked: asked.raw_text,
            sentSku: line.sku_snapshot,
            replaySku: now.skuSnapshot,
            result,
            sentPrice: line.unit_price.toString(),
            replayPrice: newPrice,
            // Half a percent covers rounding between pack sizes.
            priceDiffers:
              newPrice !== null &&
              now.priced.uom === line.uom &&
              dec(newPrice).sub(line.unit_price.toString()).abs().gt(dec(line.unit_price.toString()).mul('0.005')),
          };
        }),
      });
    }
    return { total, offset: params.offset, quotes };
  }
}
