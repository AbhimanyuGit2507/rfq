import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ExtractedHeader, MatchResult } from '@cd/contracts';
import { compareOrder } from '@cd/pricing';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { ErpService } from '../erp/erp.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { FollowupsService } from '../followups/followups.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

@Injectable()
export class OrdersService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly erp: ErpService,
    private readonly followups: FollowupsService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
  ) {}

  /** Job: orders.compare (§18) */
  async runCompare(params: { tenantId: string; rfqId: string }): Promise<string | null> {
    const orderId = crypto.randomUUID();
    let created = false;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!rfq) return;

      const existing = await tx.inboundOrder.findFirst({ where: { rfq_id: rfq.id } });
      if (existing) return;

      const matchRun = await tx.stageRun.findFirst({
        where: { rfq_id: rfq.id, stage: 'match.lines', status: 'ok' },
        orderBy: { attempt: 'desc' },
      });
      const matchResults = (matchRun?.output ?? []) as unknown as MatchResult[];
      const matchByLine = new Map(matchResults.map((m) => [m.lineNo, m]));
      const hdr = (rfq.header ?? {}) as Partial<ExtractedHeader>;

      // 1. Link to quote: explicit quoteReference or customer + >= 60% item overlap within 120d
      let linkedQuote = hdr.quoteReference
        ? await tx.quotation.findFirst({ where: { quote_number: hdr.quoteReference } })
        : rfq.related_quote_id
          ? await tx.quotation.findUnique({ where: { id: rfq.related_quote_id } })
          : null;

      const poItemIds = new Set(
        matchResults.map((m) => m.chosen?.catalogItemId).filter((id): id is string => Boolean(id)),
      );

      if (!linkedQuote && rfq.customer_id && poItemIds.size > 0) {
        const since = new Date(Date.now() - 120 * 86_400_000);
        const candidates = await tx.quotation.findMany({
          where: {
            customer_id: rfq.customer_id,
            status: 'sent',
            created_at: { gte: since },
          },
          include: {
            versions: {
              orderBy: { version: 'desc' },
              take: 1,
              include: { lines: true },
            },
          },
        });
        for (const cand of candidates) {
          const v = cand.versions[0];
          if (!v) continue;
          const qItems = v.lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
          if (qItems.length === 0) continue;
          const overlap = qItems.filter((id) => poItemIds.has(id)).length;
          if (overlap / Math.max(poItemIds.size, qItems.length) >= 0.6) {
            linkedQuote = cand;
            break;
          }
        }
      }

      const quoteVersion = linkedQuote
        ? await tx.quoteVersion.findUnique({
            where: {
              tenant_id_quotation_id_version: {
                tenant_id: params.tenantId,
                quotation_id: linkedQuote.id,
                version: linkedQuote.current_version,
              },
            },
            include: { lines: true },
          })
        : null;

      await tx.inboundOrder.create({
        data: {
          id: orderId,
          tenant_id: params.tenantId,
          rfq_id: rfq.id,
          quote_id: linkedQuote?.id ?? null,
          quote_version: quoteVersion?.version ?? null,
          buyer_po_number: hdr.buyerReference ?? null,
          customer_id: rfq.customer_id ?? linkedQuote?.customer_id ?? null,
          header: hdr as object,
          status: 'pending_review',
        },
      });

      const orderLineRecords: Array<{
        orderLineId: string;
        lineNo: number;
        catalogItemId: string | null;
        baseQty: string | null;
        unitPrice: string | null;
        uom: string | null;
      }> = [];

      for (const l of rfq.lines) {
        const mr = matchByLine.get(l.line_no);
        const olId = crypto.randomUUID();
        const catId = mr?.chosen?.catalogItemId ?? null;
        const matchedQl = quoteVersion?.lines.find((ql) => ql.catalog_item_id === catId);

        await tx.inboundOrderLine.create({
          data: {
            id: olId,
            tenant_id: params.tenantId,
            order_id: orderId,
            line_no: l.line_no,
            raw_text: l.raw_text,
            qty: l.qty,
            uom: l.uom_raw,
            catalog_item_id: catId,
            quote_line_id: matchedQl?.id ?? null,
          },
        });

        orderLineRecords.push({
          orderLineId: olId,
          lineNo: l.line_no,
          catalogItemId: catId,
          baseQty: l.qty ? l.qty.toString() : null,
          unitPrice: null,
          uom: l.uom_raw,
        });
      }

      if (quoteVersion) {
        const qHdr = (quoteVersion.header ?? {}) as Record<string, string | null>;
        const diffs = compareOrder({
          quoteValidUntil: qHdr.validUntil ?? null,
          quoteShipTo: qHdr.shipTo ?? null,
          orderDateIso: rfq.received_at.toISOString().slice(0, 10),
          orderShipTo: hdr.shipTo?.raw ?? null,
          quoteLines: quoteVersion.lines
            .filter((ql) => !ql.is_freight && ql.catalog_item_id)
            .map((ql) => ({
              quoteLineId: ql.id,
              catalogItemId: ql.catalog_item_id!,
              sku: ql.sku_snapshot,
              baseQty: ql.base_qty.toString(),
              unitPrice: ql.unit_price.toString(),
              uom: ql.uom,
            })),
          orderLines: orderLineRecords,
        });

        for (const d of diffs) {
          await tx.orderDifference.create({
            data: {
              tenant_id: params.tenantId,
              order_id: orderId,
              order_line_id: d.orderLineId ?? null,
              quote_line_id: d.quoteLineId ?? null,
              kind: d.kind,
              severity: d.severity,
              message: d.message,
              data: (d.data ?? null) as object,
            },
          });
        }
      }

      await tx.rfq.update({
        where: { id: rfq.id },
        data: { status: 'drafted', stage: 'orders.compare', drafted_at: new Date() },
      });
      created = true;
    });

    if (created) {
      this.events.emitToTenant(params.tenantId, 'rfq.updated', { id: params.rfqId });
      return orderId;
    }
    return null;
  }

  async resolveDifference(tenantId: string, orderId: string, diffId: string, resolution: string, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const diff = await tx.orderDifference.findFirst({ where: { id: diffId, order_id: orderId } });
      if (!diff) throw new AppError('NOT_FOUND', 'Order difference not found', HttpStatus.NOT_FOUND);
      return tx.orderDifference.update({
        where: { id: diffId },
        data: { resolution, resolved_at: new Date(), resolved_by: userId },
      });
    });
  }

  async approveOrder(tenantId: string, orderId: string, userId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const ord = await tx.inboundOrder.findUnique({
        where: { id: orderId },
        include: { differences: true },
      });
      if (!ord) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      const unresolvedCrit = ord.differences.filter((d) => d.severity === 'critical' && !d.resolved_at);
      if (unresolvedCrit.length > 0) {
        throw new AppError('BLOCKING_EXCEPTIONS', 'Resolve critical order differences before approval', HttpStatus.BAD_REQUEST);
      }
      const updated = await tx.inboundOrder.update({
        where: { id: orderId },
        data: { status: 'approved', updated_at: new Date() },
      });
      if (ord.quote_id) {
        await tx.quotation.update({ where: { id: ord.quote_id }, data: { outcome: 'won' } });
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

  async writeSalesOrder(tenantId: string, orderId: string, userId: string) {
    const ord = await this.tenancy.withTenant(tenantId, async (tx) => {
      const found = await tx.inboundOrder.findUnique({ where: { id: orderId } });
      if (!found) throw new AppError('NOT_FOUND', 'Order not found', HttpStatus.NOT_FOUND);
      if (found.status !== 'approved') {
        throw new AppError('INVALID_TRANSITION', 'Approve order before ERP write-back', HttpStatus.CONFLICT);
      }
      return found;
    });
    if (!ord.quote_id) {
      throw new AppError('VALIDATION_FAILED', 'Link order to a quotation to write Sales Order', HttpStatus.BAD_REQUEST);
    }
    const log = await this.erp.writeQuoteToErp({
      tenantId,
      quotationId: ord.quote_id,
      userId,
      docType: 'SALES_ORDER',
      buyerPo: ord.buyer_po_number ?? undefined,
    });
    await this.tenancy.withTenant(tenantId, (tx) =>
      tx.inboundOrder.update({ where: { id: orderId }, data: { status: 'written', updated_at: new Date() } }),
    );
    return log;
  }
}

