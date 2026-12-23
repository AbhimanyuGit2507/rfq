import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { dec, roundHalfUp } from '@cd/pricing';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { LlmService } from '../llm/llm.service.js';
import { ParseVendorReplyOutput } from '../llm/llm.types.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

@Injectable()
export class SourcingService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly llm: LlmService,
    private readonly audit: AuditService,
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

      for (const parsed of output.lines) {
        const reqLine =
          vr.lines.find((l) => l.line_ref === parsed.lineRef) ??
          vr.lines.find((l) =>
            parsed.description ? l.description.toLowerCase().includes(parsed.description.toLowerCase().slice(0, 10)) : false,
          ) ??
          vr.lines[0];
        if (!reqLine) continue;

        await tx.vendorQuoteLine.create({
          data: {
            tenant_id: params.tenantId,
            vendor_quote_id: vqId,
            vendor_request_line_id: reqLine.id,
            unit_price: parsed.unitPrice,
            uom: parsed.uom,
            lead_time_days: parsed.leadTimeDays,
            moq: parsed.moq,
          },
        });
      }

      await tx.vendorRequest.update({
        where: { id: vr.id },
        data: { status: 'replied', updated_at: new Date() },
      });

      return tx.vendorQuote.findUnique({
        where: { id: vqId },
        include: { lines: true },
      });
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

      const version = await tx.quoteVersion.findUnique({
        where: { id: vq.vendor_request.version_id },
      });
      if (!version || version.frozen_at) {
        throw new AppError('INVALID_TRANSITION', 'Target quote version is frozen', HttpStatus.CONFLICT);
      }

      for (const vql of vq.lines) {
        const cost = dec(vql.unit_price.toString());
        let sellPrice = cost;
        if (params.targetMarginPct) {
          const marginFrac = dec(params.targetMarginPct).div(100);
          sellPrice = cost.div(dec(1).minus(marginFrac));
        } else {
          const markup = dec(params.markupPct ?? '25').div(100);
          sellPrice = cost.mul(dec(1).plus(markup));
        }
        const sellPriceStr = sellPrice.toFixed(6);
        const ql = await tx.quoteLine.findUnique({ where: { id: vql.vendor_request_line.quote_line_id } });
        if (!ql) continue;

        const qty = dec(ql.qty.toString());
        const extended = roundHalfUp(qty.mul(sellPrice), 2);
        const margin = sellPrice.gt(0) ? roundHalfUp(sellPrice.minus(cost).div(sellPrice), 6) : null;

        await tx.quoteLine.update({
          where: { id: ql.id },
          data: {
            unit_cost: cost.toFixed(6),
            cost_source: `vendor_quote:${vq.id}`,
            unit_price: sellPriceStr,
            price_source: 'VENDOR_QUOTE',
            price_source_ref: `vendor_quote:${vq.id}`,
            price_explanation: `Vendor quote (${params.targetMarginPct ? `${params.targetMarginPct}% margin` : `+${params.markupPct ?? '25'}% markup`})`,
            extended_price: extended,
            margin,
            lead_time_days: vql.lead_time_days,
            updated_at: new Date(),
          },
        });
        await tx.vendorQuoteLine.update({ where: { id: vql.id }, data: { selected: true } });
      }

      // Recompute version totals & blended margin deterministically
      const allLines = await tx.quoteLine.findMany({ where: { version_id: version.id } });
      const commercialLines = allLines.filter((l) => !l.is_freight);
      const subtotalDec = commercialLines.reduce((acc, l) => acc.plus(dec(l.extended_price.toString())), dec(0));
      const totalCostDec = commercialLines.reduce((acc, l) => {
        if (!l.unit_cost) return acc;
        return acc.plus(dec(l.qty.toString()).mul(dec(l.unit_cost.toString())));
      }, dec(0));
      const blendedMargin = subtotalDec.gt(0) ? roundHalfUp(subtotalDec.minus(totalCostDec).div(subtotalDec), 6) : null;
      const freightAmt = dec(version.freight_amount?.toString() ?? '0');

      const appliedLineIds = vq.lines.map((vql) => vql.vendor_request_line.quote_line_id);
      if (appliedLineIds.length > 0) {
        await tx.quoteException.deleteMany({
          where: {
            version_id: version.id,
            line_id: { in: appliedLineIds },
            code: { in: ['COST_MISSING', 'MARGIN_BELOW_FLOOR'] },
          },
        });
      }

      await tx.quoteVersion.update({
        where: { id: version.id },
        data: {
          subtotal: roundHalfUp(subtotalDec, 2),
          total: roundHalfUp(subtotalDec.plus(freightAmt), 2),
          blended_margin: blendedMargin,
          row_version: version.row_version + 1,
          updated_at: new Date(),
        },
      });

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
}

