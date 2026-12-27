import type { Customer, QuoteLine, QuoteVersion } from '@prisma/client';
import { assertInErp } from '../customers/new-customer.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';
import { buildQuoteDocument, type DocumentHead, type Target } from './erp-document.js';

/** A quote version's own lines and prices as an ERP document. */
export async function documentFromQuote(
  tx: TenantTx,
  params: {
    version: QuoteVersion & { lines: QuoteLine[] };
    customer: Customer;
    target: Target;
    head: Pick<DocumentHead, 'docType' | 'reference' | 'memo' | 'buyerPo'>;
  },
) {
  const { version, customer, target } = params;
  if (target.needsErpItems) assertInErp(customer);
  const itemIds = version.lines.map((l) => l.catalog_item_id).filter((id): id is string => Boolean(id));
  const items = await tx.catalogItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, erp_item_id: true } });
  const erpIds = new Map(items.map((i) => [i.id, i.erp_item_id]));
  const hdr = (version.header ?? {}) as Record<string, string | null>;

  return buildQuoteDocument({
    head: {
      ...params.head,
      erpCustomerId: customer.erp_customer_id,
      date: new Date().toISOString().slice(0, 10),
      expiry: hdr.validUntil ?? undefined,
      shipTo: hdr.shipTo ?? undefined,
    },
    lines: [...version.lines]
      .sort((a, b) => a.line_no - b.line_no)
      .filter((l) => !l.is_freight)
      .map((l) => ({
        lineNo: l.line_no,
        erpItemId: l.catalog_item_id ? (erpIds.get(l.catalog_item_id) ?? null) : null,
        sku: l.sku_snapshot,
        description: l.description_snapshot ?? l.raw_buyer_text,
        qty: l.qty.toFixed(),
        uom: l.uom,
        unitPrice: l.unit_price.toFixed(),
      })),
    freightAmount: version.freight_amount?.toFixed() ?? '0',
    target: { ...target, currency: hdr.currency ?? undefined },
  });
}
