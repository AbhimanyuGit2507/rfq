import http from 'node:http';
import net from 'node:net';
import type { Distributor, DistributorCustomer, DistributorItem, TradeDocument, TradingHistory } from '@cd/eval';

/** A test copy of Odoo, spoken to directly and not through the app, so that its records can be held against the app's. */
export class OdooServer {
  readonly url: URL;
  readonly database: string;
  private uid = 0;

  /** For example http://127.0.0.1:18069/dummy, with the user admin and the password admin. */
  constructor(address: string) {
    this.url = new URL(address);
    this.database = this.url.pathname.slice(1);
  }

  private async rpc(service: string, method: string, args: unknown[]): Promise<any> {
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args } });
    const res = await fetch(new URL('/jsonrpc', this.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const json = (await res.json()) as { result?: unknown; error?: { data?: { message?: string } } };
    if (json.error) throw new Error(`${args[3]}.${args[4]}: ${json.error.data?.message ?? 'refused'}`);
    return json.result;
  }

  async call(model: string, method: string, args: unknown[], kwargs: object = {}): Promise<any> {
    this.uid ||= await this.rpc('common', 'authenticate', [this.database, 'admin', 'admin', {}]);
    return this.rpc('object', 'execute_kw', [this.database, this.uid, 'admin', model, method, args, kwargs]);
  }

  read(model: string, domain: unknown[], fields: string[]): Promise<any[]> {
    return this.call(model, 'search_read', [domain], { fields, order: 'id', context: { active_test: false } });
  }

  private async has(model: string, field: string): Promise<boolean> {
    return field in (await this.call(model, 'fields_get', [[field]]));
  }

  private async createAll(model: string, rows: object[], at = 500): Promise<number[]> {
    const ids: number[] = [];
    for (let i = 0; i < rows.length; i += at) ids.push(...(await this.call(model, 'create', [rows.slice(i, i + at)])));
    return ids;
  }

  /** Fills an empty database that has the apps sale_management and stock. */
  async load(d: Distributor, options: { priceDecimals: number; user: { login: string; key: string } }): Promise<void> {
    const settings = await this.call('res.config.settings', 'create', [{ group_product_pricelist: true, group_uom: true }]);
    await this.call('res.config.settings', 'execute', [[settings]]);
    const precision = await this.call('decimal.precision', 'search', [[['name', '=', 'Product Price']]]);
    await this.call('decimal.precision', 'write', [precision, { digits: options.priceDecimals }]);
    const groups = await Promise.all(
      [['base', 'group_user'], ['sales_team', 'group_sale_salesman_all_leads']].map(
        async ([module, name]) => (await this.read('ir.model.data', [['module', '=', module], ['name', '=', name]], ['res_id']))[0].res_id,
      ),
    );
    const groupField = (await this.has('res.users', 'group_ids')) ? 'group_ids' : 'groups_id';
    await this.call('res.users', 'create', [{ name: 'Counterdesk', login: options.user.login, password: options.user.key, [groupField]: [[6, 0, groups]] }]);

    const unit = await this.units(d.items);
    const categories = [...new Set(d.items.map((i) => i.category))];
    const categoryIds = await this.createAll('product.category', categories.map((name) => ({ name })));
    const categoryId = new Map(categories.map((name, i) => [name, categoryIds[i]!]));
    const newUnits = await this.has('product.product', 'uom_ids');
    const items = await this.createAll('product.product', d.items.map((i) => ({
      name: i.name, default_code: i.sku, categ_id: categoryId.get(i.category), list_price: Number(i.listPrice), standard_price: Number(i.cost), is_storable: true,
      uom_id: unit.get(i.unit), ...(newUnits ? { uom_ids: [[6, 0, i.pack ? [unit.get(`${i.pack.name} of ${i.pack.holds} ${i.unit}`)] : []]] } : { uom_po_id: unit.get(i.unit) }),
    })));
    const itemId = new Map(d.items.map((i, k) => [i.sku, items[k]!]));

    if (!newUnits) await this.packaging(d.items);
    const [place] = await this.call('stock.location', 'search', [[['usage', '=', 'internal']]], { limit: 1 });
    const stocked = d.items.filter((i) => i.stock > 0);
    for (let k = 0; k < stocked.length; k += 500) {
      const quants = await this.call(
        'stock.quant', 'create',
        [stocked.slice(k, k + 500).map((i) => ({ product_id: itemId.get(i.sku), location_id: place, inventory_quantity: i.stock }))],
        { context: { inventory_mode: true } },
      );
      // Odoo carries this out and then fails to put its empty answer into words.
      await this.call('stock.quant', 'action_apply_inventory', [quants]).catch(() => undefined);
    }
    const counted = await this.call('stock.quant', 'search_count', [[['location_id', '=', place], ['quantity', '>', 0]]]);
    if (counted !== stocked.length) throw new Error(`Odoo has stock of ${counted} items, not ${stocked.length}`);
    await this.call('product.product', 'write', [d.items.filter((i) => !i.active).map((i) => itemId.get(i.sku)), { active: false }]);

    const names = Object.keys(d.priceLists);
    const lists = await this.createAll('product.pricelist', names.map((name) => ({
      name,
      item_ids: d.priceLists[name]!.map((r) => [0, 0, {
        min_quantity: r.minQty,
        ...(r.sku ? { applied_on: '0_product_variant', product_id: itemId.get(r.sku) } : r.category ? { applied_on: '2_product_category', categ_id: categoryId.get(r.category) } : { applied_on: '3_global' }),
        ...(r.fixed === undefined ? { compute_price: 'percentage', percent_price: r.percentOff } : { compute_price: 'fixed', fixed_price: Number(r.fixed) }),
      }]),
    })));
    const listId = new Map(names.map((name, i) => [name, lists[i]!]));

    const net30 = (await this.read('account.payment.term', [['name', '=', '30 Days']], ['name']))[0]?.id;
    const customers = await this.createAll('res.partner', d.customers.map((c) => ({
      name: c.name, ref: c.number, is_company: true, property_payment_term_id: c.terms ? net30 : false,
      child_ids: c.contacts.map((p) => [0, 0, p]),
    })));
    // A price list is a property of the customer and is not taken over when the customer is made.
    for (const name of names) {
      await this.call('res.partner', 'write', [d.customers.flatMap((c, i) => (c.priceList === name ? [customers[i]] : [])), { property_product_pricelist: listId.get(name) }]);
    }
    await this.call('res.partner', 'write', [d.customers.flatMap((c, i) => (c.active ? [] : [customers[i]])), { active: false }]);
    await this.createAll('product.product', [{ name: 'Freight', type: 'service', list_price: 0 }, { name: 'Special order item', type: 'service', list_price: 0 }]);
  }

  /**
   * Enters two years of buying and selling the way people do: orders are confirmed, goods are booked in and out,
   * bills and invoices are posted and paid. Gives back which record each document became.
   */
  async trade(d: Distributor, h: TradingHistory, login: string): Promise<Map<string, number>> {
    const made = new Map<string, number>();
    const line = (await this.has('purchase.order.line', 'product_uom_id')) ? 'product_uom_id' : 'product_uom';
    const saleUnit = (await this.has('sale.order.line', 'product_uom_id')) ? 'product_uom_id' : 'product_uom';
    const groups = await Promise.all([['purchase', 'group_purchase_user'], ['account', 'group_account_invoice']].map(
      async ([module, name]) => (await this.read('ir.model.data', [['module', '=', module], ['name', '=', name]], ['res_id']))[0].res_id,
    ));
    const user = await this.call('res.users', 'search', [[['login', '=', login]]]);
    await this.call('res.users', 'write', [user, { [(await this.has('res.users', 'group_ids')) ? 'group_ids' : 'groups_id']: groups.map((g) => [4, g]) }]);

    const vendors = await this.createAll('res.partner', h.vendors.map((v) => ({ name: v.name, ref: v.number, is_company: true, supplier_rank: 1 })));
    const partner = new Map([
      ...(await this.read('res.partner', [['ref', '!=', false]], ['ref'])).map((p) => [p.ref, p.id] as const),
      ...h.vendors.map((v, i) => [v.number, vendors[i]!] as const),
    ]);
    const products = new Map((await this.read('product.product', [['default_code', '!=', false]], ['default_code', 'uom_id'])).map((p) => [p.default_code, p]));
    const units = await this.units(d.items, true);
    const item = new Map(d.items.map((i) => [i.sku, i]));
    const unitOf = (l: TradeDocument['lines'][number]) => {
      const i = item.get(l.sku)!;
      return units.get(l.inPacks ? `${i.pack!.name} of ${i.pack!.holds} ${i.unit}` : i.unit);
    };
    const pick = async (model: 'purchase.order' | 'sale.order', id: number, done: Map<number, number>) => {
      const [order] = await this.read(model, [['id', '=', id]], ['picking_ids']);
      if (!order.picking_ids.length || [...done.values()].every((q) => q === 0)) return;
      const moves = await this.read('stock.move', [['picking_id', 'in', order.picking_ids]], ['product_id']);
      for (const m of moves) await this.call('stock.move', 'write', [[m.id], { quantity: done.get(m.product_id[0]) ?? 0, picked: true }]);
      await this.call('stock.picking', 'button_validate', [order.picking_ids], { context: { skip_backorder: true, skip_sms: true, picking_ids_not_to_backorder: [] } });
    };

    const of = (kind: TradeDocument['kind']) => h.documents.filter((x) => x.kind === kind);
    const orderLines = new Map<string, number>();
    await inLanes(of('PURCHASE_ORDER'), async (o) => {
      const id = await this.call('purchase.order', 'create', [{
        partner_id: partner.get(o.party), date_order: `${o.date} 12:00:00`,
        order_line: o.lines.map((l) => [0, 0, { product_id: products.get(l.sku).id, product_qty: l.qty, [line]: unitOf(l), price_unit: l.price, date_planned: `${o.expected} 12:00:00` }]),
      }]);
      made.set(o.id, id);
      await this.call('purchase.order', 'button_confirm', [[id]]);
      await this.call('purchase.order', 'write', [[id], { date_order: `${o.date} 12:00:00` }]);
      const factor = (l: TradeDocument['lines'][number]) => (l.inPacks ? item.get(l.sku)!.pack!.holds : 1);
      await pick('purchase.order', id, new Map(o.lines.map((l) => [products.get(l.sku).id, (l.received ?? 0) * factor(l)])));
      if (o.closed && o.lines.some((l) => (l.received ?? 0) < l.qty)) {
        // Closed by hand: what did not come is taken off the order.
        for (const l of await this.read('purchase.order.line', [['order_id', '=', id]], ['qty_received'])) await this.call('purchase.order.line', 'write', [[l.id], { product_qty: l.qty_received }]);
      }
      for (const l of await this.read('purchase.order.line', [['order_id', '=', id]], ['product_id'])) orderLines.set(`${o.id}/${l.product_id[0]}`, l.id);
    });
    for (const o of of('SALES_ORDER')) {
      const id = await this.call('sale.order', 'create', [{
        partner_id: partner.get(o.party),
        order_line: o.lines.map((l) => [0, 0, { product_id: products.get(l.sku).id, product_uom_qty: l.qty, [saleUnit]: unitOf(l), price_unit: l.price }]),
      }]);
      made.set(o.id, id);
      await this.call('sale.order', 'action_confirm', [[id]]);
      await this.call('sale.order', 'write', [[id], { date_order: `${o.date} 12:00:00` }]);
      await pick('sale.order', id, new Map(o.lines.map((l) => [products.get(l.sku).id, l.delivered ?? 0])));
      if (o.lines.some((l) => l.billed)) {
        const lines = await this.read('sale.order.line', [['order_id', '=', id]], ['product_id']);
        const invoice = await this.call('account.move', 'create', [{
          move_type: 'out_invoice', partner_id: partner.get(o.party), invoice_date: o.date,
          invoice_line_ids: o.lines.map((l) => [0, 0, { product_id: products.get(l.sku).id, quantity: l.billed, price_unit: l.price, tax_ids: [[6, 0, []]], sale_line_ids: [[6, 0, [lines.find((x) => x.product_id[0] === products.get(l.sku).id).id]]] }]),
        }]);
        await this.call('account.move', 'action_post', [[invoice]]);
        await this.pay([invoice]);
      }
    }
    const types = { INVOICE: 'out_invoice', BILL: 'in_invoice', CREDIT_MEMO: 'out_refund', VENDOR_CREDIT: 'in_refund' } as const;
    for (const kind of ['INVOICE', 'BILL', 'CREDIT_MEMO', 'VENDOR_CREDIT'] as const) {
      const all = of(kind);
      const ids = await this.createAll('account.move', all.map((x) => ({
        move_type: types[kind], partner_id: partner.get(x.party), invoice_date: x.date, date: x.date, invoice_date_due: x.due ?? x.date, invoice_payment_term_id: false, ref: x.theirNumber ?? false,
        ...(kind === 'CREDIT_MEMO' && x.links[0] ? { reversed_entry_id: made.get(x.links[0]) } : {}),
        invoice_line_ids: x.lines.map((l) => [0, 0, {
          product_id: products.get(l.sku).id, quantity: l.qty, product_uom_id: unitOf(l), price_unit: l.price, tax_ids: [[6, 0, []]],
          ...(kind === 'BILL' && x.links[0] ? { purchase_line_id: orderLines.get(`${x.links[0]}/${products.get(l.sku).id}`) } : {}),
        }]),
      })), 100);
      all.forEach((x, i) => made.set(x.id, ids[i]!));
      for (let i = 0; i < ids.length; i += 100) await this.call('account.move', 'action_post', [ids.slice(i, i + 100)]).catch(noAnswer);
      const paid = all.filter((x) => x.paid && kind !== 'CREDIT_MEMO').map((x) => made.get(x.id)!);
      for (let i = 0; i < paid.length; i += 100) await this.pay(paid.slice(i, i + 100));
    }
    // The orders moved some goods. A stock count at the end makes the shelves what the distributor says they are.
    await this.count(d);
    return made;
  }

  private async pay(moves: number[]): Promise<void> {
    const context = { active_model: 'account.move', active_ids: moves };
    const wizard = await this.call('account.payment.register', 'create', [{ group_payment: false }], { context });
    await this.call('account.payment.register', 'action_create_payments', [[wizard]], { context }).catch(noAnswer);
  }

  async count(d: Distributor): Promise<void> {
    const [place] = await this.call('stock.location', 'search', [[['usage', '=', 'internal']]], { limit: 1 });
    const stock = new Map(d.items.map((i) => [i.sku, i.stock]));
    const context = { inventory_mode: true, active_test: false };
    const items = new Map((await this.call('product.product', 'search_read', [[['default_code', '!=', false]]], { fields: ['default_code'], context })).map((p: any) => [p.id, p.default_code]));
    const quants = await this.call('stock.quant', 'search_read', [[['location_id', '=', place]]], { fields: ['product_id', 'quantity'], context });
    const off = quants.filter((q: any) => stock.has(items.get(q.product_id[0]) as string) && q.quantity !== stock.get(items.get(q.product_id[0]) as string));
    await inLanes(off, (q: any) => this.call('stock.quant', 'write', [[q.id], { inventory_quantity: stock.get(items.get(q.product_id[0]) as string) }], { context }));
    if (off.length > 0) await this.call('stock.quant', 'action_apply_inventory', [off.map((q: any) => q.id)]).catch(noAnswer);
  }

  /** Up to version 18, items share their units, and their packaging says which box is theirs. */
  private async packaging(items: DistributorItem[]): Promise<void> {
    const idOf = new Map((await this.read('product.product', [['default_code', '!=', false]], ['default_code'])).map((p) => [p.default_code, p.id]));
    await this.createAll('product.packaging', items.flatMap((i) => (i.pack ? [{ name: i.pack.name, qty: i.pack.holds, product_id: idOf.get(i.sku) }] : [])));
  }

  /** The units the items are kept in, and one for every size of pack. */
  private async units(items: DistributorItem[], exist = false): Promise<Map<string, number>> {
    if (exist) return this.unitsThere(items);
    const [each] = await this.call('uom.uom', 'search', [[['name', '=', 'Units']]]);
    const relative = await this.has('uom.uom', 'relative_factor');
    const known = new Map<string, number>([['Each', each]]);
    const category = async (id: number) => (await this.read('uom.uom', [['id', '=', id]], ['category_id']))[0].category_id[0];
    for (const [name, spelled] of [['Foot', 'ft'], ['Pair', 'Pairs']] as const) {
      if (!items.some((i) => i.unit === name)) continue;
      const own = relative
        ? { name: spelled, relative_factor: 1 }
        : { name: spelled, category_id: await this.call('uom.category', 'create', [{ name }]), uom_type: 'reference' };
      known.set(name, await this.call('uom.uom', 'create', [own]));
    }
    for (const i of items) {
      const key = i.pack && `${i.pack.name} of ${i.pack.holds} ${i.unit}`;
      if (!key || known.has(key)) continue;
      const base = known.get(i.unit)!;
      known.set(key, await this.call('uom.uom', 'create', [
        relative
          ? { name: i.pack!.name, relative_factor: i.pack!.holds, relative_uom_id: base }
          : { name: i.pack!.name, category_id: await category(base), uom_type: 'bigger', ratio: i.pack!.holds },
      ]));
    }
    return known;
  }

  /** The same units in a database that was filled before. */
  private async unitsThere(items: DistributorItem[]): Promise<Map<string, number>> {
    const old = await this.has('uom.uom', 'category_id');
    const all = await this.read('uom.uom', [], old ? ['name', 'factor', 'category_id'] : ['name', 'factor', 'relative_uom_id']);
    const byName = (name: string) => all.filter((u) => u.name === name).at(-1);
    const own = new Map<string, any>([['Each', byName('Units')], ['Foot', all.filter((u) => u.name === 'ft').at(-1)], ['Pair', byName('Pairs')]]);
    const known = new Map<string, number>([...own].flatMap(([k, u]) => (u ? [[k, u.id] as const] : [])));
    for (const i of items) {
      if (!i.pack) continue;
      const base = own.get(i.unit);
      const found = all.find((u) => u.name === i.pack!.name && (old
        ? u.category_id[0] === base.category_id[0] && Math.abs(base.factor / u.factor - i.pack!.holds) < 1e-6
        : u.relative_uom_id && u.relative_uom_id[0] === base.id && Math.abs(u.factor / base.factor - i.pack!.holds) < 1e-6));
      known.set(`${i.pack.name} of ${i.pack.holds} ${i.unit}`, found.id);
    }
    return known;
  }

  /** What Odoo itself charges when one of its own users enters this order and sets no price. */
  async ownPrice(customer: DistributorCustomer, lines: Array<{ sku: string; qty: number }>): Promise<Array<{ price: number; subtotal: number }>> {
    const [partner] = await this.read('res.partner', [['ref', '=', customer.number]], ['id']);
    const items = await this.read('product.product', [['default_code', 'in', lines.map((l) => l.sku)]], ['default_code']);
    const idOf = new Map(items.map((i) => [i.default_code, i.id]));
    const order = await this.call('sale.order', 'create', [
      { partner_id: partner.id, origin: 'own price', order_line: lines.map((l) => [0, 0, { product_id: idOf.get(l.sku), product_uom_qty: l.qty }]) },
    ]);
    const made = await this.read('sale.order.line', [['order_id', '=', order]], ['price_unit', 'discount', 'price_subtotal']);
    await this.call('sale.order', 'unlink', [[order]]);
    return made.map((l) => ({ price: l.price_unit * (1 - l.discount / 100), subtotal: l.price_subtotal }));
  }
}

/** Odoo has carried something out and has nothing to say about it, which its interface cannot put into words. */
const noAnswer = (err: Error) => {
  if (!/cannot marshal None/.test(err.message)) throw err;
};

/** A few at a time: every step of an order is a request of its own. */
async function inLanes<T>(all: T[], work: (one: T) => Promise<void>, lanes = 4): Promise<void> {
  const waiting = [...all];
  await Promise.all(Array.from({ length: lanes }, async () => {
    for (let one = waiting.shift(); one; one = waiting.shift()) await work(one);
  }));
}

/** Stands between the app and Odoo, to take the connection away at a chosen moment. */
export async function breakableLine(to: URL) {
  const line = {
    /** Nothing gets through. */
    down: false,
    /** Odoo carries out the next call of this method, and the answer is lost. */
    loseAnswerTo: null as string | null,
    url: '',
    close: () => new Promise((done) => server.close(done)),
  };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => parts.push(d));
    req.on('end', () => {
      if (line.down) return req.socket.destroy();
      const body = Buffer.concat(parts);
      const onward = http.request(new URL(req.url!, to), { method: req.method, headers: { ...req.headers, host: to.host } }, (reply) => {
        const back: Buffer[] = [];
        reply.on('data', (d: Buffer) => back.push(d));
        reply.on('end', () => {
          if (line.loseAnswerTo && body.includes(`"${line.loseAnswerTo}"`)) {
            line.loseAnswerTo = null;
            return req.socket.destroy();
          }
          res.writeHead(reply.statusCode ?? 500, { 'content-type': 'application/json' }).end(Buffer.concat(back));
        });
      });
      onward.on('error', () => req.socket.destroy());
      onward.end(body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  line.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return line;
}
