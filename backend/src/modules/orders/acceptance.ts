import { HttpStatus } from '@nestjs/common';
import type { OrderDiffItem } from '@cd/pricing';
import type { InboundOrder } from '@prisma/client';
import { sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';

/** Marks an order made from a buyer's "Accept" rather than from a purchase order they sent. */
export const ACCEPTANCE = 'buyer_acceptance';

export const isAcceptance = (header: unknown) => (header as { source?: unknown } | null)?.source === ACCEPTANCE;

export const orderWriteKey = (tenantId: string, orderId: string) => sha256Hex(`${tenantId}|order|${orderId}|SALES_ORDER`);

/**
 * Keeps an order, and the quote it answers, to this transaction. The quote comes first, as when a buyer
 * accepts it online: two that take them in different orders would wait for each other.
 */
export async function lockOrder(tx: TenantTx, orderId: string): Promise<void> {
  const order = await tx.inboundOrder.findUnique({ where: { id: orderId }, select: { quote_id: true } });
  if (order?.quote_id) await tx.$queryRaw`SELECT 1 FROM public.quotations WHERE id = ${order.quote_id}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT 1 FROM public.inbound_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
}

const beingWritten = (log: { writing_until: Date | null }) => log.writing_until !== null && log.writing_until > new Date();

/** Refuses a change to an order that is on its way into the ERP or already there: the ERP would keep what it was before. */
export async function assertNotInErp(tx: TenantTx, tenantId: string, orderId: string): Promise<void> {
  const log = await tx.erpWritebackLog.findUnique({
    where: { tenant_id_idempotency_key: { tenant_id: tenantId, idempotency_key: orderWriteKey(tenantId, orderId) } },
  });
  if (!log) return;
  if (beingWritten(log)) {
    throw new AppError('INVALID_TRANSITION', 'This order is being written to your ERP right now. Try again in a few minutes.', HttpStatus.CONFLICT);
  }
  if (log.status === 'SUCCESS') {
    throw new AppError('INVALID_TRANSITION', `This order is already in your ERP${log.erp_reference ? ` as ${log.erp_reference}` : ''}. Change it there.`, HttpStatus.CONFLICT);
  }
}

/** Writes that reached the ERP, may have, or were handed over as a file to import. */
async function reachedErp(tx: TenantTx, keys: string[]): Promise<Set<string>> {
  const logs = await tx.erpWritebackLog.findMany({
    where: { idempotency_key: { in: keys }, status: { in: ['PENDING', 'SUCCESS', 'NEEDS_REVIEW', 'EXPORTED'] } },
  });
  // PENDING with this phase stopped before anything was sent.
  const stopped = (l: (typeof logs)[number]) =>
    l.status === 'PENDING' && !beingWritten(l) && (l.response_payload as { phase?: string } | null)?.phase === 'before_write';
  return new Set(logs.filter((l) => !stopped(l)).map((l) => l.idempotency_key));
}

/** Orders the ERP has, may have, or was given a file of. */
export async function ordersInErp(tx: TenantTx, tenantId: string, orders: InboundOrder[]): Promise<Set<string>> {
  const keys = await reachedErp(tx, orders.map((o) => orderWriteKey(tenantId, o.id)));
  return new Set(orders.filter((o) => o.status === 'written' || keys.has(orderWriteKey(tenantId, o.id))).map((o) => o.id));
}

/** Whether a sales order was made from the quote itself, from any version up to this one. */
export async function quoteWritten(tx: TenantTx, tenantId: string, quotationId: string, version: number): Promise<boolean> {
  const keys = Array.from({ length: version }, (_, i) => sha256Hex(`${tenantId}|${quotationId}|${i + 1}|SALES_ORDER`));
  return (await reachedErp(tx, keys)).size > 0;
}

/**
 * Turns an online acceptance into an order for a person to check and write to the ERP. A purchase
 * order for the quote, or a sales order already written from it, means nothing is made.
 */
export async function createAcceptanceOrder(
  tx: TenantTx,
  tenantId: string,
  quotationId: string,
  version: number,
  buyer: { buyerName: string | null; poNumber: string | null },
): Promise<void> {
  const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
  if (!quote?.rfq_id) return;
  const open = await tx.inboundOrder.findMany({ where: { quote_id: quotationId, status: { not: 'cancelled' } } });
  // A purchase order for this version says the same. One for an older version does not: the buyer has since agreed to other terms.
  if (open.some((o) => o.quote_version === null || o.quote_version >= version)) return;
  if (await quoteWritten(tx, tenantId, quotationId, version)) return;
  const quoted = await tx.quoteVersion.findFirst({
    where: { quotation_id: quotationId, version },
    include: { lines: { orderBy: { line_no: 'asc' } } },
  });
  if (!quoted) return;
  await retireAcceptanceOrders(tx, tenantId, quotationId);
  const header = (quoted.header ?? {}) as Record<string, string | null>;

  const order = await tx.inboundOrder.create({
    data: {
      tenant_id: tenantId,
      rfq_id: quote.rfq_id,
      quote_id: quotationId,
      quote_version: version,
      customer_id: quote.customer_id,
      buyer_po_number: buyer.poNumber,
      header: { source: ACCEPTANCE, acceptedBy: buyer.buyerName, buyerReference: buyer.poNumber, requestReference: header.buyerReference ?? null },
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
        unit_price: l.unit_price,
        catalog_item_id: l.catalog_item_id,
        quote_line_id: l.id,
      })),
  });

  // Older purchase orders wait for a person, who has to know that this one exists.
  for (const older of open.filter((o) => !isAcceptance(o.header) && ['pending_review', 'approved'].includes(o.status))) {
    const doubt = await acceptedSince(tx, older);
    if (!doubt) continue;
    const { kind, severity, message, data } = doubt;
    await tx.orderDifference.create({ data: { tenant_id: tenantId, order_id: older.id, kind, severity, message, data: data as object } });
    await tx.inboundOrder.update({ where: { id: older.id }, data: { status: 'pending_review', updated_at: new Date() } });
  }
}

/** Set when a buyer who sent this purchase order has accepted a newer version online, which is an order of its own. */
export async function acceptedSince(tx: TenantTx, order: InboundOrder): Promise<OrderDiffItem | null> {
  const newer = await tx.inboundOrder.findMany({
    where: { quote_id: order.quote_id, id: { not: order.id }, status: { not: 'cancelled' }, quote_version: { gt: order.quote_version ?? 0 } },
    orderBy: { quote_version: 'desc' },
  });
  const accepted = newer.find((o) => isAcceptance(o.header));
  if (!accepted) return null;
  return {
    kind: 'ACCEPTED_ONLINE',
    severity: 'critical',
    message: `The buyer has accepted version ${accepted.quote_version} online, and that is an order too. Approve this one only if it is a second order`,
    data: { orderId: accepted.id },
  };
}

/**
 * Cancels acceptance orders that have gone stale, leaving any that may already be in the ERP. One that a purchase order
 * replaces remembers which, and an acceptance of a newer version than was ordered from is not replaced by it.
 */
export async function retireAcceptanceOrders(tx: TenantTx, tenantId: string, quotationId: string, by?: Pick<InboundOrder, 'id' | 'quote_version'>): Promise<void> {
  const open = await tx.inboundOrder.findMany({
    where: { quote_id: quotationId, status: { in: ['pending_review', 'approved'] } },
  });
  const others = open.filter((o) => o.id !== by?.id && isAcceptance(o.header) && (o.quote_version ?? 0) <= (by?.quote_version ?? Infinity));
  const written = await ordersInErp(tx, tenantId, others);
  for (const o of others.filter((x) => !written.has(x.id))) {
    await tx.inboundOrder.update({
      where: { id: o.id },
      data: { status: 'cancelled', updated_at: new Date(), ...(by ? { header: { ...(o.header as object), retiredBy: by.id } } : {}) },
    });
  }
}

/** Opens the online acceptance again that this purchase order had replaced, because the order is gone and the sale is not. */
export async function giveBackAcceptance(tx: TenantTx, orderId: string): Promise<void> {
  const retired = await tx.inboundOrder.findMany({ where: { status: 'cancelled', header: { path: ['retiredBy'], equals: orderId } } });
  for (const o of retired) {
    const { retiredBy: _, ...header } = o.header as Record<string, unknown>;
    const stands = await tx.quoteVersion.count({ where: { quotation_id: o.quote_id!, version: o.quote_version!, status: { not: 'superseded' } } });
    const other = await tx.inboundOrder.findFirst({
      where: { quote_id: o.quote_id, id: { notIn: [o.id, orderId] }, status: { not: 'cancelled' }, quote_version: { gte: o.quote_version ?? 0 } },
      select: { id: true },
    });
    await tx.inboundOrder.update({
      where: { id: o.id },
      data: { header: { ...header, ...(stands && other ? { retiredBy: other.id } : {}) } as object, ...(stands && !other ? { status: 'pending_review' } : {}), updated_at: new Date() },
    });
  }
}

/** Stops the same sale reaching the ERP twice: once from "Accept", once from the purchase order. */
export async function assertNotAlreadyWritten(tx: TenantTx, tenantId: string, order: InboundOrder): Promise<void> {
  if (!order.quote_id) return;
  const others = await tx.inboundOrder.findMany({ where: { quote_id: order.quote_id, id: { not: order.id } } });
  const related = isAcceptance(order.header) ? others : others.filter((o) => isAcceptance(o.header));
  const asQuote = await quoteWritten(tx, tenantId, order.quote_id, order.quote_version ?? 1);
  if (!asQuote && (await ordersInErp(tx, tenantId, related)).size === 0) return;
  throw new AppError(
    'INVALID_TRANSITION',
    'A sales order was already written or exported for this quote. Check it in your ERP before entering another.',
    HttpStatus.CONFLICT,
  );
}
