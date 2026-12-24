import http from 'node:http';
import net from 'node:net';
import type { Distributor, DistributorCustomer, DistributorItem } from '@cd/eval';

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

  /** Up to version 18, items share their units, and their packaging says which box is theirs. */
  private async packaging(items: DistributorItem[]): Promise<void> {
    const idOf = new Map((await this.read('product.product', [['default_code', '!=', false]], ['default_code'])).map((p) => [p.default_code, p.id]));
    await this.createAll('product.packaging', items.flatMap((i) => (i.pack ? [{ name: i.pack.name, qty: i.pack.holds, product_id: idOf.get(i.sku) }] : [])));
  }

  /** The units the items are kept in, and one for every size of pack. */
  private async units(items: DistributorItem[]): Promise<Map<string, number>> {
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
