import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';

/** Marks an order made from a buyer's "Accept" rather than from a purchase order they sent. */
export const ACCEPTANCE = 'buyer_acceptance';

export const isAcceptance = (header: unknown) => (header as { source?: unknown } | null)?.source === ACCEPTANCE;

/**
 * Turns an online acceptance into an order for a person to check and write to the ERP.
 * Nothing is made if this quote already has an order.
 */
export async function createAcceptanceOrder(
  tx: TenantTx,
  tenantId: string,
  quotationId: string,
  version: number,
  buyerName: string | null,
): Promise<void> {
  const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
  if (!quote?.rfq_id) return;
  if (await tx.inboundOrder.findFirst({ where: { quote_id: quotationId, status: { not: 'cancelled' } } })) return;
  const quoted = await tx.quoteVersion.findFirst({
    where: { quotation_id: quotationId, version },
    include: { lines: { orderBy: { line_no: 'asc' } } },
  });
  if (!quoted) return;
  const header = (quoted.header ?? {}) as Record<string, string | null>;

  const order = await tx.inboundOrder.create({
    data: {
      tenant_id: tenantId,
      rfq_id: quote.rfq_id,
      quote_id: quotationId,
      quote_version: version,
      customer_id: quote.customer_id,
      header: { source: ACCEPTANCE, acceptedBy: buyerName, buyerReference: header.buyerReference ?? null },
      status: 'pending_review',
    },
  });
  await tx.inboundOrderLine.createMany({
    data: quoted.lines
      .filter((l) => !l.is_freight)
      .map((l) => ({
        tenant_id: tenantId,
        order_id: order.id,
        line_no: l.line_no,
        raw_text: l.description_snapshot ?? l.raw_buyer_text ?? l.sku_snapshot ?? '',
        qty: l.qty,
        uom: l.uom,
        // Left empty so the agreed quoted price is what gets written.
        unit_price: null,
        catalog_item_id: l.catalog_item_id,
        quote_line_id: l.id,
      })),
  });
}

/** A purchase order for the same quote replaces an acceptance that has not been written yet. */
export async function retireAcceptanceOrders(tx: TenantTx, quotationId: string, keepOrderId: string): Promise<void> {
  const others = await tx.inboundOrder.findMany({
    where: { quote_id: quotationId, id: { not: keepOrderId }, status: { in: ['pending_review', 'approved'] } },
  });
  const ids = others.filter((o) => isAcceptance(o.header)).map((o) => o.id);
  if (ids.length) await tx.inboundOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'cancelled', updated_at: new Date() } });
}

/** Stops the same sale reaching the ERP twice: once from "Accept", once from the purchase order. */
export async function assertNotAlreadyWritten(tx: TenantTx, quotationId: string, orderId: string): Promise<void> {
  const written = await tx.inboundOrder.findMany({ where: { quote_id: quotationId, id: { not: orderId }, status: 'written' } });
  if (written.some((o) => isAcceptance(o.header))) {
    throw new AppError(
      'INVALID_TRANSITION',
      'A sales order was already written when the buyer accepted this quote online. Check it in your ERP before entering another.',
      HttpStatus.CONFLICT,
    );
  }
}
