import {
  CatalogPage,
  CustomerPage,
  DocType,
  DraftErpDocument,
  ErpDocRef,
  ErpDocumentAnswer,
  ErpDocumentQuery,
  ErpWriteResult,
  HealthReport,
  LiveCommercialSnapshot,
  LiveItem,
  SyncCursor,
  ValidationReport,
} from '@cd/contracts';
import { applyPercent, trimZeros } from './exact-decimal.js';
import { FREE_MAIL } from './free-mail.js';
import { ConnCtx, ErpConnector, ErpConnectorError } from './interface.js';
import { compareSaved } from './compare-saved.js';
import { few, OdooClient, OdooDomain, OdooOptions } from './odoo-client.js';
import { readOdooDocuments } from './odoo-documents.js';
import { idempotencyGuid } from './reference.js';
import { codeFor, ErpUnit, toErpUnits } from './uom.js';

const OLDEST_VERSION = 17;
const PAGE_SIZE = 500;
const CURSOR_OVERLAP_MS = 10 * 60_000;
const MOST_PRICE_LISTS_DEEP = 3;
const ALSO_ARCHIVED = { active_test: false };

type Ref = [number, string] | false;

interface Product {
  id: number;
  name: string;
  display_name: string;
  default_code: string | false;
  barcode?: string | false;
  description_sale?: string | false;
  categ_id: Ref;
  type: string;
  is_storable?: boolean;
  lst_price: number;
  standard_price?: number;
  free_qty?: number;
  uom_id: Ref;
  uom_ids?: number[];
  product_tmpl_id: Ref;
  active: boolean;
  sale_ok: boolean;
}

interface Uom {
  id: number;
  name: string;
  factor: number;
  category_id?: Ref;
}

interface Partner {
  id: number;
  name: string;
  email: string | false;
  active: boolean;
  child_ids: number[];
  property_payment_term_id?: Ref;
  property_product_pricelist?: Ref;
  use_partner_credit_limit?: boolean;
  credit_limit?: number;
  credit?: number;
  sale_warn?: string;
}

interface Order {
  id: number;
  name: string;
  state: string;
  order_line: number[];
}

type Unit = ErpUnit & { id: number };

const PRODUCT_FIELDS = [
  'name', 'display_name', 'default_code', 'barcode', 'description_sale', 'categ_id', 'type', 'is_storable', 'lst_price', 'standard_price',
  'free_qty', 'uom_id', 'uom_ids', 'product_tmpl_id', 'active', 'sale_ok',
];
const PARTNER_FIELDS = [
  'name', 'email', 'active', 'child_ids', 'property_payment_term_id', 'property_product_pricelist', 'use_partner_credit_limit',
  'credit_limit', 'credit', 'sale_warn',
];

/** Odoo sends numbers. Six decimals is what the app keeps, and hides what a float adds after them. */
const recordIds = (odoo: OdooClient, erpItemIds: string[]) => [...new Set(erpItemIds.map((id) => odoo.recordId(id)))].filter((id) => id > 0);

const decimal = (n: number): string => trimZeros(n.toFixed(6));
const optional = (n: number | undefined): string | undefined => (n === undefined ? undefined : decimal(n));
/** Odoo's own unit "m" is the metre. Elsewhere in this trade M is a thousand. */
const unitName = (u: Uom) => (u.name.trim() === 'm' ? 'metre' : u.name);
const isStocked = (p: Product) => p.is_storable ?? p.type === 'product';
const isConfirmed = (o: Order) => o.state === 'sale' || o.state === 'done';

/** Odoo wants its times in UTC without saying so. */
const odooTime = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
const syncStart = () => new Date(Date.now() - CURSOR_OVERLAP_MS).toISOString();

/** Odoo 17 to 19, hosted by Odoo or by the distributor. Prices, costs and stock are for the item's own unit. */
export class OdooConnector implements ErpConnector {
  readonly provider = 'ODOO' as const;
  readonly capabilities = {
    livePrice: true,
    liveStock: true,
    liveCredit: true,
    writeEstimate: true,
    writeSalesOrder: true,
    dryRun: 'emulated' as const,
    webhooks: false,
    customerPrices: 'per_item' as const,
    maxTenantConcurrency: 3,
  };

  constructor(private readonly options: OdooOptions = {}) {}

  /** Kept as long as the caller keeps the credentials, so that a long read signs in once. */
  private readonly clients = new WeakMap<object, OdooClient>();

  private client(ctx: ConnCtx): OdooClient {
    let client = this.clients.get(ctx.credentials);
    if (!client) this.clients.set(ctx.credentials, (client = new OdooClient(ctx, this.options)));
    return client;
  }

  /** Reports an unreachable Odoo as offline. Throws when the address or the key is refused. */
  async health(ctx: ConnCtx): Promise<HealthReport> {
    const checkedAt = new Date().toISOString();
    const odoo = this.client(ctx);
    try {
      const { server_version: version, server_version_info: info } = await odoo.version();
      if (Number(info[0]) < OLDEST_VERSION) {
        throw new ErpConnectorError('USER_FIXABLE', 'ODOO_TOO_OLD', `This is Odoo ${version}. Version ${OLDEST_VERSION} or later is needed.`);
      }
      for (const [model, name] of [['sale.order', 'Sales'], ['product.product', 'products'], ['res.partner', 'contacts']] as const) {
        await odoo.call(model, 'search_count', [[]]).catch((err: unknown) => {
          if (!(err instanceof ErpConnectorError) || err.errorClass !== 'USER_FIXABLE') throw err;
          throw new ErpConnectorError('USER_FIXABLE', 'ODOO_NO_ACCESS', `This Odoo user cannot open ${name}. Give them the Sales role.`);
        });
      }
      return { ok: true, status: 'healthy', message: `Odoo ${String(info[0])} is connected`, checkedAt };
    } catch (err) {
      if (err instanceof ErpConnectorError && (err.errorClass === 'FATAL' || err.errorClass === 'USER_FIXABLE')) throw err;
      return { ok: false, status: 'offline', message: err instanceof Error ? err.message : 'Unreachable', checkedAt };
    }
  }

  async *syncCatalog(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage> {
    const odoo = this.client(ctx);
    const nextCursor = syncStart();
    const since = cursor?.cursor ? odooTime(cursor.cursor) : null;
    const isFullSync = !since;
    // A name or price is kept on the template, so a change there does not touch the product itself.
    // Nor does a delivery. An item that moves every hour is read every hour, the rest stays as it is.
    const moved = since ? await this.stockChanged(odoo, since) : [];
    const changed: OdooDomain = since ? ['|', '|', ['write_date', '>=', since], ['product_tmpl_id.write_date', '>=', since], ['id', 'in', moved]] : [];
    const units = await this.units(odoo);
    const pages = this.pages<Product>(odoo, 'product.product', changed, await odoo.known('product.product', PRODUCT_FIELDS));
    for await (const { rows, isLast } of pages) {
      yield { items: rows.map((p) => toCatalogItem(p, units(p), odoo.appId(p.id))), nextCursor: isLast ? nextCursor : null, isFullSync };
    }
  }

  /** Products whose stock or reservations changed. None when the stock app is not installed. */
  private async stockChanged(odoo: OdooClient, since: string): Promise<number[]> {
    if ((await odoo.known('stock.quant', ['write_date'])).length === 0) return [];
    const quants = await odoo.search<{ product_id: Ref }>('stock.quant', [['write_date', '>=', since]], ['product_id']);
    return [...new Set(quants.flatMap((q) => (q.product_id ? [q.product_id[0]] : [])))];
  }

  async *syncCustomers(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage> {
    const odoo = this.client(ctx);
    const nextCursor = syncStart();
    const since = cursor?.cursor ? odooTime(cursor.cursor) : null;
    // People who work at a company are read with it. Someone who only ever sold to us is not a customer.
    // Neither are the distributor's own companies and users, nor the archived stand-ins Odoo keeps for visitors.
    const own = await odoo.search<{ partner_id: Ref }>('res.company', [], ['partner_id']);
    const domain: OdooDomain = [
      ['parent_id', '=', false],
      ['partner_share', '=', true],
      ['id', 'not in', own.flatMap((c) => (c.partner_id ? [c.partner_id[0]] : []))],
      '|', ['active', '=', true], ['user_ids', '=', false],
    ];
    if ((await odoo.known('res.partner', ['customer_rank'])).length > 0) {
      domain.push('|', ['customer_rank', '>', 0], ['supplier_rank', '=', 0]);
    }
    if (since) domain.push('|', ['write_date', '>=', since], ['child_ids.write_date', '>=', since]);
    const fields = await odoo.known('res.partner', PARTNER_FIELDS);
    for await (const { rows, isLast } of this.pages<Partner>(odoo, 'res.partner', domain, fields)) {
      const people = await odoo.search<{ parent_id: Ref; name: string | false; email: string | false; phone: string | false }>(
        'res.partner',
        [['parent_id', 'in', rows.map((r) => r.id)], ['email', '!=', false]],
        ['parent_id', 'name', 'email', 'phone'],
      );
      const customers = rows.map((c) => {
        const contacts = people.filter((p) => p.parent_id && p.parent_id[0] === c.id);
        const domains = [c.email, ...contacts.map((p) => p.email)].flatMap((e) => (e ? (e.split('@')[1]?.trim().toLowerCase() ?? []) : []));
        return {
          erpCustomerId: odoo.appId(c.id),
          name: c.name || `Contact ${c.id}`,
          emailDomains: [...new Set(domains)].filter((d) => d && !FREE_MAIL.has(d)),
          terms: (c.property_payment_term_id || null)?.[1] ?? null,
          creditLimit: c.use_partner_credit_limit ? (optional(c.credit_limit) ?? null) : null,
          openBalance: optional(c.credit) ?? null,
          creditHold: c.sale_warn === 'block',
          isActive: c.active,
          contacts: contacts.map((p) => ({ name: p.name || null, email: p.email || null, phone: p.phone || null })),
        };
      });
      yield { customers, nextCursor: isLast ? nextCursor : null, isFullSync: !since };
    }
  }

  readDocuments(ctx: ConnCtx, query: ErpDocumentQuery): Promise<ErpDocumentAnswer> {
    return readOdooDocuments(this.client(ctx), query, odooTime);
  }

  async getLiveSnapshot(ctx: ConnCtx, req: { erpCustomerId: string; erpItemIds: string[] }): Promise<LiveCommercialSnapshot> {
    const odoo = this.client(ctx);
    const at = new Date().toISOString();
    const [products, partner, units] = await Promise.all([
      this.products(odoo, req.erpItemIds),
      this.partner(odoo, req.erpCustomerId),
      this.units(odoo, req.erpItemIds),
    ]);
    const prices = await this.prices(odoo, products, partner);

    const items: LiveCommercialSnapshot['items'] = {};
    for (const id of new Set(req.erpItemIds)) {
      const p = products.find((x) => x.id === odoo.recordId(id));
      if (!p) {
        items[id] = { erpItemId: id, isActive: false, validUoms: [] };
        continue;
      }
      const codes = units(p).map((u) => u.code);
      items[id] = {
        erpItemId: id,
        ...prices.of.get(p.id),
        priceUom: codes[0] ?? 'EA',
        unitCost: p.standard_price ? decimal(p.standard_price) : undefined,
        qtyAvailable: isStocked(p) ? optional(p.free_qty) : undefined,
        isActive: p.active && p.sale_ok,
        validUoms: codes,
      };
    }
    return {
      at,
      live: true,
      ...(prices.note ? { priceNote: prices.note } : {}),
      items,
      customer: partner
        ? {
            creditLimit: partner.use_partner_credit_limit ? optional(partner.credit_limit) : undefined,
            openBalance: optional(partner.credit),
            creditHold: partner.sale_warn === 'block',
          }
        : undefined,
    };
  }

  /**
   * What Odoo itself would put on an order for this customer, at one piece and from every quantity where one of
   * its price lists changes. Nothing is saved: it is the call Odoo's own order screen makes while someone types.
   */
  private async prices(odoo: OdooClient, products: Product[], partner: Partner | null): Promise<{ of: Map<number, Partial<LiveItem>>; note?: string }> {
    const list = partner?.property_product_pricelist || null;
    const standard = (p: Product) => ({ unitPrice: decimal(p.lst_price), priceKind: 'standard' as const });
    if (!partner || !list) return { of: new Map(products.map((p) => [p.id, standard(p)])) };

    const [[own], companies] = await Promise.all([
      odoo.search<{ currency_id: Ref }>('product.pricelist', [['id', '=', list[0]]], ['currency_id'], { limit: 1 }),
      odoo.search<{ company_id: Ref }>('res.users', [['login', '=', odoo.login]], ['company_id'], { limit: 1 }),
    ]);
    const companyId = (companies[0]?.company_id || null)?.[0];
    const [company] = companyId
      ? await odoo.search<{ currency_id: Ref }>('res.company', [['id', '=', companyId]], ['currency_id'], { limit: 1 })
      : [];
    // The app quotes in one currency. A price in another one is left out, not taken for dollars, and that is said.
    const theirs = (own && company && own.currency_id) || null;
    if (theirs && theirs[0] !== ((company?.currency_id || [0])[0])) {
      return { of: new Map(), note: `This customer’s price list in Odoo, “${list[1]}”, is in ${theirs[1]}. Its prices are not used here, so check every price before you send this.` };
    }

    const breaks = await this.breakQuantities(odoo, list[0], products);
    const asks = products.flatMap((p) => [1, ...(breaks.get(p.id) ?? [])].map((qty) => ({ p, qty })));
    const answers = await few(asks, ({ p, qty }) => this.previewPrice(odoo, partner.id, list[0], p.id, qty));

    const out = new Map<number, Partial<LiveItem>>();
    asks.forEach(({ p, qty }, i) => {
      const unitPrice = answers[i];
      if (unitPrice === null || unitPrice === undefined) return;
      const priceKind = unitPrice === decimal(p.lst_price) ? ('standard' as const) : ('contract' as const);
      const entry = out.get(p.id);
      if (qty === 1) out.set(p.id, { unitPrice, priceKind });
      else if (entry && (entry.priceBreaks?.at(-1)?.unitPrice ?? entry.unitPrice) !== unitPrice) {
        entry.priceBreaks = [...(entry.priceBreaks ?? []), { minQty: decimal(qty), unitPrice, priceKind }];
      }
    });
    return { of: out };
  }

  /** Quantities above one from which a rule on this list, or on a list it is built on, may apply to a product. */
  private async breakQuantities(odoo: OdooClient, listId: number, products: Product[]): Promise<Map<number, number[]>> {
    const templates = products.flatMap((p) => (p.product_tmpl_id ? [p.product_tmpl_id[0]] : []));
    interface Rule {
      min_quantity: number;
      applied_on: string;
      product_id: Ref;
      product_tmpl_id: Ref;
      base: string;
      base_pricelist_id: Ref;
    }
    const rules: Rule[] = [];
    const seen = new Set<number>();
    let lists = [listId];
    for (let depth = 0; lists.length > 0 && depth < MOST_PRICE_LISTS_DEEP; depth++) {
      lists.forEach((l) => seen.add(l));
      const found = await odoo.search<Rule>(
        'product.pricelist.item',
        [
          ['pricelist_id', 'in', lists],
          '|', ['min_quantity', '>', 1], ['base', '=', 'pricelist'],
          '|', ['applied_on', 'in', ['3_global', '2_product_category']],
          '|', ['product_id', 'in', products.map((p) => p.id)], ['product_tmpl_id', 'in', templates],
        ],
        ['min_quantity', 'applied_on', 'product_id', 'product_tmpl_id', 'base', 'base_pricelist_id'],
      );
      rules.push(...found);
      lists = [...new Set(found.flatMap((r) => (r.base === 'pricelist' && r.base_pricelist_id ? [r.base_pricelist_id[0]] : [])))].filter((l) => !seen.has(l));
    }
    const applies = (r: Rule, p: Product) =>
      r.applied_on === '0_product_variant'
        ? r.product_id && r.product_id[0] === p.id
        : r.applied_on === '1_product'
          ? r.product_tmpl_id && p.product_tmpl_id && r.product_tmpl_id[0] === p.product_tmpl_id[0]
          : true;
    return new Map(
      products.map((p) => [
        p.id,
        [...new Set(rules.filter((r) => r.min_quantity > 1 && applies(r, p)).map((r) => r.min_quantity))].sort((a, b) => a - b),
      ]),
    );
  }

  private async previewPrice(odoo: OdooClient, partnerId: number, listId: number, productId: number, qty: number): Promise<string | null> {
    const { value } = await odoo.call<{ value: { price_unit?: number; discount?: number } }>('sale.order.line', 'onchange', [
      [],
      { order_id: { partner_id: partnerId, pricelist_id: listId }, product_id: productId, product_uom_qty: qty },
      ['product_id', 'product_uom_qty'],
      { order_id: { fields: { partner_id: {}, pricelist_id: {} } }, product_id: {}, product_uom_qty: {}, price_unit: {}, discount: {} },
    ]);
    if (value.price_unit === undefined) return null;
    const price = value.price_unit.toFixed(6);
    // With discounts switched on, Odoo keeps the list price on the line and the customer's discount beside it.
    return value.discount ? applyPercent(price, decimal(-value.discount)) : trimZeros(price);
  }

  async dryRun(ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport> {
    const errors: ValidationReport['errors'] = [];
    const odoo = this.client(ctx);
    if (doc.lines.length === 0) errors.push({ code: 'NO_LINES', message: 'The document has no lines' });
    const [partner, products, units] = await Promise.all([
      this.partner(odoo, doc.erpCustomerId),
      this.products(odoo, [...doc.lines.map((l) => l.erpItemId), ...(doc.freight ? [doc.freight.erpItemId] : [])]),
      this.units(odoo, doc.lines.map((l) => l.erpItemId)),
    ]);
    if (!partner) errors.push({ code: 'CUSTOMER_NOT_FOUND', message: 'The customer does not exist in Odoo' });
    else if (!partner.active) errors.push({ code: 'CUSTOMER_INACTIVE', message: `${partner.name} is archived in Odoo` });

    for (const [lineIndex, l] of doc.lines.entries()) {
      const p = products.find((x) => x.id === odoo.recordId(l.erpItemId));
      const at = `Line ${lineIndex + 1}`;
      if (!p) errors.push({ code: 'ITEM_NOT_FOUND', message: `${at}: item ${l.erpItemId} does not exist in Odoo`, lineIndex });
      else if (!p.active || !p.sale_ok) errors.push({ code: 'ITEM_INACTIVE', message: `${at}: ${p.display_name} is not for sale in Odoo`, lineIndex });
      if (p && !units(p).some((u) => u.code === l.uom.toUpperCase())) {
        errors.push({ code: 'INVALID_UOM', message: `${at}: ${p.display_name} is not sold by ${l.uom} in Odoo`, lineIndex });
      }
    }
    if (doc.freight && !products.some((p) => p.id === odoo.recordId(doc.freight!.erpItemId))) {
      errors.push({ code: 'ITEM_NOT_FOUND', message: 'The item chosen for freight does not exist in Odoo' });
    }
    return { ok: errors.length === 0, errors };
  }

  /** A sales order that was saved but not confirmed is reported as unfinished: `write` completes it. */
  async findByReference(
    ctx: ConnCtx,
    docType: DocType,
    reference: string,
    opts: { idempotencyKey?: string } = {},
  ): Promise<ErpDocRef | null> {
    const order = await this.findOrder(this.client(ctx), reference, opts.idempotencyKey);
    if (!order || order.order_line.length === 0) return null;
    const unfinished = docType === 'SALES_ORDER' && !isConfirmed(order) && order.state !== 'cancel';
    return { erpExternalId: String(order.id), erpReference: order.name, ...(unfinished ? { unfinished } : {}) };
  }

  /**
   * Every step can be repeated. The empty order is made under our own key, which Odoo keeps unique, so two attempts
   * at the same time still make one order. Until it is confirmed the lines are set as a whole each time: the document
   * may have been corrected since an attempt that got no further than a draft.
   */
  async write(ctx: ConnCtx, doc: DraftErpDocument, idempotencyKey: string): Promise<ErpWriteResult> {
    const odoo = this.client(ctx);
    const done = async (o: Order): Promise<ErpWriteResult> => ({ erpExternalId: String(o.id), erpReference: o.name, mode: 'erp', differences: await this.differences(odoo, o.id, doc) });
    let draft = await this.findOrder(odoo, doc.reference, idempotencyKey);
    if (draft && (isConfirmed(draft) || (draft.state === 'cancel' && draft.order_line.length > 0))) return await done(draft);
    const id = draft?.id ?? (await this.makeOrder(odoo, doc, idempotencyKey));
    if (draft?.order_line.length === 0) draft = undefined;
    try {
      const own = await this.ownCurrency(odoo, id);
      // The order takes over the customer's price list, and with it another currency. The prices were agreed in ours.
      await odoo.call('sale.order', 'write', [[id], { ...(own.isUsed ? {} : { pricelist_id: false }), ...(await this.orderValues(odoo, doc)) }], {}, true);
    } catch (err) {
      throw draft ? unfinished(err, `An earlier attempt is still in Odoo as draft ${draft.name}. It was not changed`) : err;
    }
    try {
      [draft] = await odoo.search<Order>('sale.order', [['id', '=', id]], ['name', 'state', 'order_line']);
      if (!draft) throw new ErpConnectorError('RETRYABLE', 'ODOO_BAD_REPLY', 'Odoo did not return the saved order');
      if (doc.docType === 'SALES_ORDER') await odoo.call('sale.order', 'action_confirm', [[id]], {}, true);
      return await done(draft);
    } catch (err) {
      throw unfinished(err, `Odoo saved this as draft ${draft?.name ?? ''} but did not confirm it`);
    }
  }

  private async ownCurrency(odoo: OdooClient, orderId: number): Promise<{ isUsed: boolean; order: string; own: string }> {
    const [order] = await odoo.search<{ currency_id: Ref; company_id: Ref }>('sale.order', [['id', '=', orderId]], ['currency_id', 'company_id']);
    const [company] = order?.company_id ? await odoo.search<{ currency_id: Ref }>('res.company', [['id', '=', order.company_id[0]]], ['currency_id'], { limit: 1 }) : [];
    const [used, own] = [order?.currency_id || null, company?.currency_id || null];
    return { isUsed: !used || !own || used[0] === own[0], order: used?.[1] ?? '', own: own?.[1] ?? '' };
  }

  /** Reads the saved order back. The order is there either way, so a failure to read it is said, not thrown. */
  private async differences(odoo: OdooClient, id: number, doc: DraftErpDocument): Promise<string[]> {
    try {
      const [[order], rows, currency] = await Promise.all([
        odoo.search<{ partner_id: [number, string] | false }>('sale.order', [['id', '=', id]], ['partner_id']),
        odoo.search<{ product_uom_qty: number; price_unit: number; display_type: string | false }>(
          'sale.order.line',
          [['order_id', '=', id]],
          ['product_uom_qty', 'price_unit', 'display_type'],
          { order: 'sequence, id' },
        ),
        this.ownCurrency(odoo, id),
      ]);
      const differences = compareSaved(
        [...doc.lines.map((l) => ({ qty: l.qty, money: l.unitPrice })), ...(doc.freight ? [{ qty: '1', money: doc.freight.amount }] : [])],
        rows.filter((r) => !r.display_type).map((r) => ({ qty: r.product_uom_qty, money: r.price_unit })),
        { sameCustomer: Boolean(order?.partner_id) && (order!.partner_id as [number, string])[0] === odoo.recordId(doc.erpCustomerId), moneyIs: 'has a price of', within: 0.0000005 },
      );
      return currency.isUsed ? differences : [...differences, `It is in ${currency.order}, not ${currency.own}`];
    } catch {
      return ['Odoo saved it but could not be asked for it afterwards, so it was not compared'];
    }
  }

  private async makeOrder(odoo: OdooClient, doc: DraftErpDocument, idempotencyKey: string): Promise<number> {
    const made = await odoo.call<{ ids: number[] | false; messages: Array<{ message: string }> }>(
      'sale.order',
      'load',
      [['id', 'partner_id/.id', 'origin'], [[externalId(idempotencyKey), odoo.recordId(doc.erpCustomerId), doc.reference]]],
      {},
      true,
    );
    const id = made.ids ? made.ids[0] : undefined;
    if (!id) {
      throw new ErpConnectorError('USER_FIXABLE', 'ODOO_REFUSED', `Odoo did not accept the order: ${made.messages[0]?.message ?? 'no reason given'}`);
    }
    return id;
  }

  private async orderValues(odoo: OdooClient, doc: DraftErpDocument): Promise<Record<string, unknown>> {
    const [products, units, [uomField]] = await Promise.all([
      this.products(odoo, doc.lines.map((l) => l.erpItemId)),
      this.units(odoo, doc.lines.map((l) => l.erpItemId)),
      odoo.known('sale.order.line', ['product_uom_id', 'product_uom']),
    ]);
    const lines = doc.lines.map((l) => {
      const p = products.find((x) => x.id === odoo.recordId(l.erpItemId));
      const unit = p && units(p).find((u) => u.code === l.uom.toUpperCase());
      if (!unit) throw new ErpConnectorError('USER_FIXABLE', 'INVALID_UOM', `Item ${l.erpItemId} is not sold by ${l.uom} in Odoo`);
      return {
        product_id: odoo.recordId(l.erpItemId),
        product_uom_qty: Number(l.qty),
        [uomField ?? 'product_uom_id']: unit.id,
        price_unit: Number(l.unitPrice),
        // The agreed price is final: without this Odoo takes the customer's discount off once more.
        discount: 0,
        ...(l.description ? { name: l.description } : {}),
      };
    });
    if (doc.freight) {
      lines.push({ product_id: odoo.recordId(doc.freight.erpItemId), product_uom_qty: 1, price_unit: Number(doc.freight.amount), discount: 0 } as (typeof lines)[number]);
    }
    // The ship-to is free text and Odoo wants an address record. As a note among the lines it is saved with them.
    const note = [doc.memo, doc.shipToRef && `Ship to: ${doc.shipToRef}`].filter(Boolean).join('\n');
    return {
      partner_id: odoo.recordId(doc.erpCustomerId),
      order_line: [[5, 0, 0], ...lines.map((l) => [0, 0, l]), ...(note ? [[0, 0, { display_type: 'line_note', name: note }]] : [])],
      ...(doc.buyerPo ? { client_order_ref: doc.buyerPo } : {}),
      ...(doc.expiry ? { validity_date: doc.expiry.slice(0, 10) } : {}),
    };
  }

  private async findOrder(odoo: OdooClient, reference: string, idempotencyKey: string | undefined): Promise<Order | undefined> {
    const found = await odoo.search<Order>('sale.order', [['origin', '=', reference]], ['name', 'state', 'order_line'], { order: 'id' });
    if (found.length === 0 || !idempotencyKey) return found[0];
    // Someone else's order can carry the same words in this field. Ours has our key.
    const keys = await odoo.call<Record<string, string>>('sale.order', 'get_external_id', [found.map((o) => o.id)]);
    return found.find((o) => keys[String(o.id)] === externalId(idempotencyKey));
  }

  async listChargeItems(ctx: ConnCtx): Promise<Array<{ erpItemId: string; name: string }>> {
    const odoo = this.client(ctx);
    const found = await odoo.search<{ id: number; display_name: string }>(
      'product.product',
      [['type', '=', 'service'], ['sale_ok', '=', true]],
      ['display_name'],
      { limit: 500, order: 'id' },
    );
    return found.map((p) => ({ erpItemId: odoo.appId(p.id), name: p.display_name }));
  }

  private async products(odoo: OdooClient, erpItemIds: string[]): Promise<Product[]> {
    const ids = recordIds(odoo, erpItemIds);
    if (ids.length === 0) return [];
    return odoo.call('product.product', 'search_read', [[['id', 'in', ids]]], {
      fields: await odoo.known('product.product', PRODUCT_FIELDS),
      context: ALSO_ARCHIVED,
    });
  }

  private async partner(odoo: OdooClient, erpCustomerId: string): Promise<Partner | null> {
    const id = odoo.recordId(erpCustomerId);
    if (!id) return null;
    const found = await odoo.call<Partner[]>('res.partner', 'search_read', [[['id', '=', id]]], {
      fields: await odoo.known('res.partner', PARTNER_FIELDS),
      context: ALSO_ARCHIVED,
    });
    return found[0] ?? null;
  }

  /** Reads in order of id, so that a record added meanwhile cannot push another one off a page. */
  private async *pages<T extends { id: number }>(
    odoo: OdooClient,
    model: string,
    domain: OdooDomain,
    fields: string[],
  ): AsyncIterable<{ rows: T[]; isLast: boolean }> {
    for (let after = 0; ; ) {
      const rows = await odoo.call<T[]>(model, 'search_read', [[['id', '>', after], ...domain]], {
        fields,
        limit: PAGE_SIZE,
        order: 'id',
        context: { ...ALSO_ARCHIVED, display_default_code: false },
      });
      const isLast = rows.length < PAGE_SIZE;
      yield { rows, isLast };
      if (isLast) return;
      after = rows.at(-1)!.id;
    }
  }

  /** The packs each item comes in, up to version 18. Its units are shared with other items there and do not say. */
  private async packs(odoo: OdooClient, erpItemIds?: string[]): Promise<Map<number, Array<{ code: string; size: number }>>> {
    const packs = new Map<number, Array<{ code: string; size: number }>>();
    if ((await odoo.known('product.product', ['uom_ids'])).length > 0) return packs;
    const which: OdooDomain = erpItemIds ? [['product_id', 'in', recordIds(odoo, erpItemIds)]] : [];
    const found = await odoo.search<{ product_id: Ref; name: string; qty: number }>('product.packaging', which, ['product_id', 'name', 'qty']).catch((err: unknown) => {
      // Not every user may read it.
      if (err instanceof ErpConnectorError && err.errorClass === 'USER_FIXABLE') return [];
      throw err;
    });
    for (const { product_id, name, qty } of found) {
      if (product_id) packs.set(product_id[0], [...(packs.get(product_id[0]) ?? []), { code: codeFor(name), size: qty }]);
    }
    return packs;
  }

  /** The units a product can be sold in, its own first. */
  private async units(odoo: OdooClient, erpItemIds?: string[]): Promise<(p: Product) => Unit[]> {
    const [all, packs] = await Promise.all([
      odoo.known('uom.uom', ['name', 'factor', 'category_id']).then((fields) => odoo.search<Uom>('uom.uom', [], fields)),
      this.packs(odoo, erpItemIds),
    ]);
    return (p) => {
      const base = all.find((u) => p.uom_id && u.id === p.uom_id[0]);
      if (!base) return [];
      // From version 19 a product names its other units, and a factor counts pieces in the unit. Before that every
      // unit of the same category can be used, and a factor counts units in the piece.
      const others = p.uom_ids
        ? all.filter((u) => p.uom_ids!.includes(u.id) && u.id !== base.id).map((u) => ({ u, size: u.factor / base.factor }))
        : all
            .filter((u) => u.id !== base.id && u.category_id && base.category_id && u.category_id[0] === base.category_id[0])
            .map((u) => ({ u, size: base.factor / u.factor }))
            .filter(({ size }) => size > 1 && Math.abs(size - Math.round(size)) < 1e-6)
            .map(({ u, size }) => ({ u, size: Math.round(size) }));
      // A box that does not hold what a box of this item holds is left out, or is not "the" box if no other is.
      const usable = others.filter(({ size }) => size > 0).map((o) => {
        const code = codeFor(unitName(o.u));
        const own = (packs.get(p.id) ?? []).filter((k) => k.code === code).map((k) => k.size);
        const isOwn = own.length === 0 || own.includes(o.size);
        return { ...o, isOwn, isReplaced: !isOwn && others.some((x) => codeFor(unitName(x.u)) === code && own.includes(x.size)) };
      }).filter((o) => !o.isReplaced);
      return toErpUnits({
        baseUnit: { name: unitName(base) },
        relatedUnits: usable.map(({ u, size, isOwn }) => ({ name: unitName(u), conversionRatio: decimal(size), isOther: !isOwn })),
      }).map((unit, i) => ({ ...unit, id: i === 0 ? base.id : usable[i - 1]!.u.id }));
    };
  }
}

/** An error after the order was saved: it is in Odoo, whatever the error says about the step that failed. */
function unfinished(err: unknown, what: string): unknown {
  if (!(err instanceof ErpConnectorError)) return err;
  const message = err.errorClass === 'USER_FIXABLE' ? `${what}: ${err.message}` : err.message;
  return new ErpConnectorError(err.errorClass, err.code, message, { maybeCommitted: true });
}

const externalId = (idempotencyKey: string) => `counterdesk.${idempotencyGuid(idempotencyKey)}`;

function toCatalogItem(p: Product, units: Unit[], erpItemId: string): CatalogPage['items'][number] {
  const stocked = isStocked(p);
  return {
    erpItemId,
    sku: p.default_code || `ODOO-${p.id}`,
    // Odoo allows one reference on several products.
    fullName: p.default_code ? `${p.default_code} (${p.id})` : null,
    upc: p.barcode || null,
    itemType: p.type === 'service' ? 'service' : p.type === 'combo' ? 'group' : stocked ? 'inventory' : 'non_inventory',
    name: p.display_name || p.name,
    description: p.description_sale || null,
    categoryCode: (p.categ_id || null)?.[1] ?? null,
    baseUom: units[0]?.code ?? 'EA',
    uomConversions: units.map((u) => ({ uom: u.code, factor: u.factor, sellable: true })),
    listPrice: p.lst_price > 0 ? decimal(p.lst_price) : null,
    standardCost: p.standard_price ? decimal(p.standard_price) : null,
    qtyAvailable: stocked ? (optional(p.free_qty) ?? null) : null,
    isActive: p.active && p.sale_ok,
  };
}
