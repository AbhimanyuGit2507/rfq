import type { QuoteLine } from '@prisma/client';
import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { sameUnit, unitCode } from '@cd/contracts';
import { dec } from '@cd/pricing';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { LlmService } from '../llm/llm.service.js';
import { ParseVendorReplyOutput } from '../llm/llm.types.js';
import { QuotationsService } from '../quotations/quotations.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';

@Injectable()
export class SourcingService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly llm: LlmService,
    private readonly audit: AuditService,
    private readonly quotations: QuotationsService,
  ) {}

  async createVendorRequests(params: {
    tenantId: string;
    quotationId: string;
    userId: string;
    lineIds: string[];
    vendorIds: string[];
    neededBy?: string | null;
  }) {
    return this.tenancy.withTenant(params.tenantId, async (tx) => {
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
        include: { lines: true },
      });
      if (!v) throw new AppError('NOT_FOUND', 'Version not found', HttpStatus.NOT_FOUND);

      const targetLines = v.lines.filter((l) => params.lineIds.includes(l.id));
      if (targetLines.length === 0) {
        throw new AppError('VALIDATION_FAILED', 'Select at least one quote line', HttpStatus.BAD_REQUEST);
      }
      const vendors = await tx.vendor.findMany({ where: { id: { in: params.vendorIds } } });
      if (vendors.length === 0) {
        throw new AppError('VALIDATION_FAILED', 'Select at least one valid vendor', HttpStatus.BAD_REQUEST);
      }

      const created = [];
      for (const vendor of vendors) {
        const vrId = crypto.randomUUID();
        const shortTag = vrId.slice(0, 6).toUpperCase();
        const reqLinesData = targetLines.map((ql) => ({
          id: crypto.randomUUID(),
          quoteLineId: ql.id,
          lineRef: `VR-${shortTag}-${ql.line_no}`,
          sku: ql.sku_snapshot,
          description: ql.description_snapshot ?? ql.raw_buyer_text ?? 'Item',
          qty: ql.qty.toString(),
          uom: ql.uom,
        }));

        const tableRows = reqLinesData
          .map((rl) => `${rl.lineRef} | ${rl.sku ?? '-'} | ${rl.description} | ${rl.qty} ${rl.uom}`)
          .join('\n');
        const subject = `RFQ ${q.quote_number} - Quote Request [${shortTag}]`;
        const body = `Hello ${vendor.name},\n\nPlease quote price, lead time, and MOQ for the following items${
          params.neededBy ? ` (needed by ${params.neededBy})` : ''
        }:\n\nRef | SKU | Description | Qty\n${tableRows}\n\nPlease keep the VR- references in your reply.\nThank you.`;

        await tx.vendorRequest.create({
          data: {
            id: vrId,
            tenant_id: params.tenantId,
            quotation_id: q.id,
            version_id: v.id,
            vendor_id: vendor.id,
            status: 'drafted',
            needed_by: params.neededBy ? new Date(params.neededBy) : null,
            email_subject: subject,
            email_body: body,
          },
        });

        for (const rl of reqLinesData) {
          await tx.vendorRequestLine.create({
            data: {
              id: rl.id,
              tenant_id: params.tenantId,
              vendor_request_id: vrId,
              quote_line_id: rl.quoteLineId,
              line_ref: rl.lineRef,
              sku: rl.sku,
              description: rl.description,
              qty: rl.qty,
              uom: rl.uom,
            },
          });
        }

        created.push({ id: vrId, vendorId: vendor.id, vendorName: vendor.name, subject, body, lines: reqLinesData });
      }

      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'sourcing.vendor_requests_created',
        entity: 'quotation',
        entityId: q.id,
        after: { count: created.length },
      });
      return { items: created };
    });
  }

  async ingestVendorReply(params: {
    tenantId: string;
    vendorRequestId: string;
    replyText: string;
    freightAmount?: string | null;
  }) {
    const vr = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const found = await tx.vendorRequest.findUnique({
        where: { id: params.vendorRequestId },
        include: { lines: true },
      });
      if (!found) throw new AppError('NOT_FOUND', 'Vendor request not found', HttpStatus.NOT_FOUND);
      return found;
    });

    const { output } = await this.llm.run<ParseVendorReplyOutput>(
      'parse_vendor_reply',
      {
        body: params.replyText,
        requestLines: vr.lines.map((l) => ({
          lineRef: l.line_ref,
          description: l.description,
          qty: l.qty.toString(),
          uom: l.uom,
        })),
      },
      { tenantId: params.tenantId },
    );

    return this.tenancy.withTenant(params.tenantId, async (tx) => {
      const vqId = crypto.randomUUID();
      await tx.vendorQuote.create({
        data: {
          id: vqId,
          tenant_id: params.tenantId,
          vendor_request_id: vr.id,
          vendor_id: vr.vendor_id,
          valid_until: output.validUntil ? new Date(output.validUntil) : null,
          freight_amount: params.freightAmount ?? output.freightAmount ?? null,
          notes: params.replyText.slice(0, 1000),
        },
      });

      const unplaced: string[] = [];
      const unitAssumed: string[] = [];
      for (const parsed of output.lines) {
        const reqLine =
          vr.lines.find((l) => l.line_ref === parsed.lineRef) ?? (vr.lines.length === 1 && output.lines.length === 1 ? vr.lines[0] : undefined);
        // A price that cannot be tied to one of our lines is left for the rep to read in the reply.
        if (!reqLine) {
          unplaced.push(parsed.description ?? parsed.lineRef ?? 'unnamed line');
          continue;
        }

        const uom = parsed.uom?.trim() || null;
        // We asked per unit, so a bare price is taken for that unit, and the rep is told.
        if (!uom) unitAssumed.push(`${reqLine.description}: ${parsed.unitPrice} per ${reqLine.uom}`);
        await tx.vendorQuoteLine.create({
          data: {
            tenant_id: params.tenantId,
            vendor_quote_id: vqId,
            vendor_request_line_id: reqLine.id,
            unit_price: parsed.unitPrice,
            uom: uom ?? reqLine.uom,
            lead_time_days: parsed.leadTimeDays,
            moq: parsed.moq,
          },
        });
      }

      await tx.vendorRequest.update({
        where: { id: vr.id },
        data: { status: 'replied', updated_at: new Date() },
      });

      const saved = await tx.vendorQuote.findUniqueOrThrow({
        where: { id: vqId },
        include: { lines: true },
      });
      return { ...saved, unplacedLines: unplaced, unitAssumed };
    });
  }

  /** Apply vendor quote line to customer quote line with deterministic markup/target margin (§20). */
  async applyVendorQuote(params: {
    tenantId: string;
    vendorQuoteId: string;
    userId: string;
    markupPct?: string;
    targetMarginPct?: string;
  }) {
    return this.tenancy.withTenant(params.tenantId, async (tx) => {
      const vq = await tx.vendorQuote.findUnique({
        where: { id: params.vendorQuoteId },
        include: { lines: { include: { vendor_request_line: true } }, vendor_request: true },
      });
      if (!vq) throw new AppError('NOT_FOUND', 'Vendor quote not found', HttpStatus.NOT_FOUND);

      const quote = await tx.quotation.findUniqueOrThrow({ where: { id: vq.vendor_request.quotation_id } });
      const version = await tx.quoteVersion.findFirst({ where: { quotation_id: quote.id, version: quote.current_version }, include: { lines: true } });
      if (!version || version.frozen_at) {
        throw new AppError('INVALID_TRANSITION', 'This quote is approved, so its prices are final. Create a new version, and use the supplier price in that one.', HttpStatus.CONFLICT);
      }

      const pct = Number(params.targetMarginPct ?? params.markupPct ?? '25');
      if (!Number.isFinite(pct) || pct < 0 || (params.targetMarginPct !== undefined && pct >= 100)) {
        throw new AppError('VALIDATION_FAILED', 'Markup must be 0 or more, and margin must be from 0 to below 100', HttpStatus.BAD_REQUEST);
      }

      const priced: Array<{ vql: (typeof vq.lines)[number]; ql: QuoteLine }> = [];
      for (const vql of vq.lines) {
        const asked = vql.vendor_request_line;
        const then = await tx.quoteLine.findUnique({ where: { id: asked.quote_line_id } });
        // A new version has copies of the lines, under the same numbers.
        const ql = then && version.lines.find((l) => l.id === then.id || l.line_no === then.line_no);
        if (!ql) continue;
        // A number is used again after its line was deleted.
        const isAnother = ql.id !== then.id && ql.raw_buyer_text !== then.raw_buyer_text;
        if (isAnother || (asked.sku ?? null) !== (ql.sku_snapshot ?? null)) {
          throw new AppError(
            'INVALID_TRANSITION',
            `Line ${ql.line_no} is now ${ql.sku_snapshot ?? (isAnother ? `“${ql.description_snapshot}”` : 'without a catalog item')}, and the supplier was asked for ${asked.sku ?? `“${asked.description}”`}. Ask them again.`,
            HttpStatus.CONFLICT,
          );
        }
        priced.push({ vql, ql });
      }

      for (const { vql, ql } of priced) {
        const cost = dec(vql.unit_price.toString()).mul(await this.vendorUnitFactor(tx, ql, vql.uom));
        const sellPrice = params.targetMarginPct
          ? cost.div(dec(1).minus(dec(params.targetMarginPct).div(100)))
          : cost.mul(dec(1).plus(dec(params.markupPct ?? '25').div(100)));

        await tx.quoteLine.update({
          where: { id: ql.id },
          data: {
            unit_cost: cost.toFixed(6),
            cost_source: `vendor_quote:${vq.id}`,
            unit_price: sellPrice.toFixed(6),
            price_source: 'VENDOR_QUOTE',
            price_source_ref: `vendor_quote:${vq.id}`,
            lead_time_days: vql.lead_time_days,
            updated_at: new Date(),
          },
        });
        await tx.vendorQuoteLine.update({ where: { id: vql.id }, data: { selected: true } });
      }

      // Totals, margin floor and every other check run exactly as they do for a rep's own edit.
      await this.quotations.repriceInTx(tx, params.tenantId, version.id);

      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'sourcing.vendor_quote_applied',
        entity: 'vendor_quote',
        entityId: vq.id,
      });

      return { ok: true, quotationId: vq.vendor_request.quotation_id };
    });
  }

  /** How many of the vendor's units make one of the quote line's units, e.g. 0.01 when they price per hundred. */
  private async vendorUnitFactor(
    tx: TenantTx,
    line: { catalog_item_id: string | null; uom: string; line_no: number },
    vendorUom: string,
  ) {
    const want = line.uom.toUpperCase();
    const got = vendorUom.toUpperCase();
    if (sameUnit(got, want)) return dec(1);
    const FIXED: Record<string, string> = { EA: '1', C: '100', M: '1000' };
    const item = line.catalog_item_id ? await tx.catalogItem.findUnique({ where: { id: line.catalog_item_id } }) : null;
    const known: Array<{ uom: string; factor: string }> = item
      ? [{ uom: item.base_uom, factor: '1' }, ...((Array.isArray(item.uom_conversions) ? item.uom_conversions : []) as Array<{ uom: string; factor: string }>)]
      : [];
    const eachBased = !item || sameUnit(item.base_uom, 'EA');
    const size = (u: string) => known.find((k) => sameUnit(k.uom, u))?.factor ?? (eachBased ? FIXED[unitCode(u) ?? u] : undefined);
    const wantSize = size(want);
    const gotSize = size(got);
    if (!wantSize || !gotSize) {
      throw new AppError(
        'VALIDATION_FAILED',
        `Vendor priced line ${line.line_no} per ${got}, but the quote sells it per ${want} and the conversion is not known`,
        HttpStatus.BAD_REQUEST,
      );
    }
    return dec(wantSize).div(dec(gotSize));
  }
}
