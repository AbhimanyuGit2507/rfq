import { type Distributor, type DistributorItem, numbers } from './dummy-distributor.js';

/**
 * Two years of buying and selling for a made-up distributor, with mistakes planted in it whose places are known.
 * Beside each kind of mistake stand cases that look like one and are none. It measures what the checks find, miss
 * and get wrong. It says nothing about how often a real company makes these mistakes.
 */
export type TradeKind = 'INVOICE' | 'CREDIT_MEMO' | 'BILL' | 'VENDOR_CREDIT' | 'PURCHASE_ORDER' | 'SALES_ORDER';

export interface TradeLine {
  sku: string;
  qty: number;
  /** The quantity and the price are for the item's bigger unit, such as a box. */
  inPacks: boolean;
  price: number;
  amount: number;
  received?: number;
  billed?: number;
  delivered?: number;
}

export interface TradeDocument {
  kind: TradeKind;
  id: string;
  /** Number of the customer or supplier. */
  party: string;
  number: string;
  theirNumber: string | null;
  date: string;
  due: string | null;
  expected: string | null;
  lines: TradeLine[];
  paid: boolean;
  closed: boolean;
  /** Ids of the documents it belongs to. */
  links: string[];
}

export interface Planted {
  /** The kind of finding that should come out of it. */
  kind:
    | 'BILL_OVER_PRICE' | 'BILL_OVER_QTY' | 'BILL_TWICE' | 'SOLD_BELOW_COST' | 'COST_UP' | 'DELIVERED_NOT_BILLED'
    | 'OVERDUE' | 'CUSTOMER_QUIET' | 'DEAD_STOCK' | 'LATE_ORDER';
  /** A document id, a customer number or an item number, whichever the finding is about. */
  about: string;
  /** Dollars, where there is one right answer. */
  amount?: number;
}

export interface TradingHistory {
  today: string;
  vendors: Array<{ number: string; name: string }>;
  documents: TradeDocument[];
  planted: Planted[];
  /** Cases that look like a mistake, by what a finding about them would name. */
  lookalikes: Array<{ about: string; why: string }>;
}

const VENDOR_NAMES = [
  'Tri-State Fastener Supply', 'Lakeshore Industrial Metals', 'Pioneer Pipe and Valve', 'Midland Electric Wholesale',
  'Harbor Safety Products', 'Summit Abrasives', 'Cedar Valley Tool', 'Keystone Fluid Power',
];
const DAY = 86_400_000;
const cents = (n: number) => Math.round(n * 100 + 1e-7) / 100;
export const dayBefore = (today: string, days: number) => new Date(Date.parse(today) - days * DAY).toISOString().slice(0, 10);

export function tradingHistory(d: Distributor, options: { today: string; days?: number; everyDays?: number }): TradingHistory {
  const { today, days = 700, everyDays = 7 } = options;
  const random = numbers(19_84);
  const ago = (n: number) => dayBefore(today, n);
  const documents: TradeDocument[] = [];
  const planted: Planted[] = [];
  const lookalikes: TradingHistory['lookalikes'] = [];
  let next = 10_000;

  const active = d.items.filter((i) => i.active);
  const vendors = VENDOR_NAMES.map((name, i) => ({ number: `V${101 + i}`, name }));
  const categories = [...new Set(d.items.map((i) => i.category))];
  const vendorOf = (i: DistributorItem) => vendors[categories.indexOf(i.category) % vendors.length]!.number;

  // Items and customers with a part to play are kept out of the ordinary traffic, so that every finding has one cause.
  const dear = active.filter((i) => Number(i.cost) >= 2 && Number(i.listPrice) >= Number(i.cost) * 1.5);
  const cast = dear.filter((_, k) => k % 2 === 0);
  const castOf = new Set(cast.map((i) => i.sku));
  const take = (n: number) => {
    if (cast.length < n) throw new Error('The distributor has too few items for a trading history');
    return cast.splice(0, n);
  };
  const ordinary = active.filter((i) => !castOf.has(i.sku));
  const buyers = d.customers.filter((c) => c.active);
  const extras = buyers.slice(-14);
  const regulars = buyers.slice(0, -14);
  const extra = () => extras.shift()!.number;

  const add = (doc: Partial<TradeDocument> & Pick<TradeDocument, 'kind' | 'party' | 'date' | 'lines'>): TradeDocument => {
    const number = String(next++);
    const made: TradeDocument = {
      id: `${doc.kind}-${number}`, number, theirNumber: null, due: null, expected: null, paid: false, closed: false, links: [], ...doc,
      lines: doc.lines.map((l) => ({ ...l, amount: cents(l.qty * l.price) })),
    };
    documents.push(made);
    return made;
  };
  const line = (sku: string, qty: number, price: number, more: Partial<TradeLine> = {}): TradeLine => ({ sku, qty, price, inPacks: false, amount: 0, ...more });
  const due = (date: string) => new Date(Date.parse(date) + 30 * DAY).toISOString().slice(0, 10);
  const sell = (party: string, date: string, lines: TradeLine[], paid = due(date) < today) => add({ kind: 'INVOICE', party, date, due: due(date), lines, paid });
  const bill = (party: string, date: string, lines: TradeLine[], links: string[] = [], theirNumber = `INV-${random.upTo(900_000) + 100_000}`) =>
    add({ kind: 'BILL', party, date, due: due(date), theirNumber, lines, links, paid: due(date) < today });
  /** An order that came whole, and its bill for just that. */
  const buy = (party: string, at: number, lines: TradeLine[]) => {
    const order = add({ kind: 'PURCHASE_ORDER', party, date: ago(at), expected: ago(at - 10), lines: lines.map((l) => ({ ...l, received: l.qty, billed: l.qty })), closed: true });
    return { order, bill: bill(party, ago(at - 8), lines, [order.id]) };
  };
  /** Two regular customers buy it all along, so that it is neither dead nor cheap by accident. */
  const keepSelling = (i: DistributorItem, price: number, from: number, to = 5) => {
    for (let at = from; at >= to; at -= 30) sell(regulars[random.upTo(regulars.length)]!.number, ago(at), [line(i.sku, 2 + random.upTo(20), price)]);
  };
  const cost = (i: DistributorItem) => Number(i.cost);
  const fair = (i: DistributorItem) => cents(Math.max(Number(i.listPrice) * 0.9, cost(i) * 1.3));

  // Ordinary traffic: each customer buys its own few dozen items at its own fixed prices, at its own pace.
  for (const c of regulars) {
    const own = Array.from({ length: 24 }, () => random.pick(ordinary));
    const share = 0.82 + random.upTo(18) / 100;
    const pace = everyDays + random.upTo(35);
    for (let at = days - random.upTo(30); at > 0; at -= Math.max(1, Math.round(pace * (0.7 + random.upTo(60) / 100)))) {
      const lines = Array.from({ length: 1 + random.upTo(5) }, () => random.pick(own)).filter((i, k, all) => all.indexOf(i) === k);
      sell(c.number, ago(at), lines.map((i) => {
        const packs = Boolean(i.pack) && random.upTo(3) === 0;
        const price = Math.max(cents(Number(i.listPrice) * share), cost(i) + 0.01);
        return packs ? line(i.sku, 1 + random.upTo(6), cents(price * i.pack!.holds), { inPacks: true }) : line(i.sku, random.pick([1, 5, 10, 25, 50, 100]), price);
      }));
    }
  }
  for (const v of vendors) {
    const own = ordinary.filter((i) => vendorOf(i) === v.number);
    if (own.length === 0) continue;
    for (let at = days - random.upTo(20); at > 12; at -= 12 + random.upTo(15)) {
      const lines = Array.from({ length: 3 + random.upTo(8) }, () => random.pick(own)).filter((i, k, all) => all.indexOf(i) === k);
      buy(v.number, at, lines.map((i) => (i.pack && random.upTo(2) === 0 ? line(i.sku, 5 + random.upTo(20), cents(cost(i) * i.pack.holds), { inPacks: true }) : line(i.sku, 100 + random.upTo(400), cost(i)))));
    }
  }

  // 1. The supplier's bill asks more than the order says.
  for (const [k, i] of take(6).entries()) {
    const price = cost(i);
    const asked = cents(price * (1.08 + k * 0.03));
    const order = add({ kind: 'PURCHASE_ORDER', party: vendorOf(i), date: ago(60 + k * 20), expected: ago(50 + k * 20), closed: true, lines: [line(i.sku, 100, price, { received: 100, billed: 100 })] });
    const b = bill(vendorOf(i), ago(52 + k * 20), [line(i.sku, 100, asked)], [order.id]);
    keepSelling(i, cents(price * 1.6), 40);
    planted.push({ kind: 'BILL_OVER_PRICE', about: b.id, amount: cents(100 * asked - 100 * price) });
  }
  const boxed = active.find((i) => i.pack && !castOf.has(i.sku) && cost(i) >= 0.5)!;
  {
    // Ordered by the box and billed by the piece, at the same price. Then a bill that asks less than the order.
    const boxes = add({ kind: 'PURCHASE_ORDER', party: vendorOf(boxed), date: ago(70), expected: ago(60), closed: true, lines: [line(boxed.sku, 4, cents(cost(boxed) * boxed.pack!.holds), { inPacks: true, received: 4, billed: 4 })] });
    lookalikes.push({ about: bill(vendorOf(boxed), ago(61), [line(boxed.sku, 4 * boxed.pack!.holds, cost(boxed))], [boxes.id]).id, why: 'ordered by the box, billed by the piece' });
    const [i] = take(1);
    const order = add({ kind: 'PURCHASE_ORDER', party: vendorOf(i!), date: ago(80), expected: ago(70), closed: true, lines: [line(i!.sku, 50, cents(cost(i!) * 1.1), { received: 50, billed: 50 })] });
    lookalikes.push({ about: bill(vendorOf(i!), ago(71), [line(i!.sku, 50, cost(i!))], [order.id]).id, why: 'billed for less than the order' });
    keepSelling(i!, fair(i!), 60);
  }

  // 2. The supplier bills more than was ordered.
  for (const [k, i] of take(4).entries()) {
    const over = 10 + k * 5;
    const order = add({ kind: 'PURCHASE_ORDER', party: vendorOf(i), date: ago(50 + k * 15), expected: ago(40 + k * 15), closed: true, lines: [line(i.sku, 100, cost(i), { received: 100, billed: 100 + over })] });
    bill(vendorOf(i), ago(42 + k * 15), [line(i.sku, 100 + over, cost(i))], [order.id]);
    keepSelling(i, fair(i), 40);
    planted.push({ kind: 'BILL_OVER_QTY', about: order.id, amount: cents(over * cost(i)) });
  }
  {
    // One order that comes and is billed in two parts.
    const [i] = take(1);
    const order = add({ kind: 'PURCHASE_ORDER', party: vendorOf(i!), date: ago(65), expected: ago(50), closed: true, lines: [line(i!.sku, 100, cost(i!), { received: 100, billed: 100 })] });
    for (const at of [55, 48]) bill(vendorOf(i!), ago(at), [line(i!.sku, 50, cost(i!))], [order.id]);
    keepSelling(i!, fair(i!), 40);
    lookalikes.push({ about: order.id, why: 'billed in two parts' });
  }

  // 3. The same bill entered twice, once typed a little differently.
  for (const [k, i] of take(5).entries()) {
    const at = 45 + k * 25;
    const lines = [line(i.sku, 40, cost(i))];
    const { bill: first } = buy(vendorOf(i), at + 8, lines);
    first.theirNumber = `INV-${7_000 + k}`;
    const again = bill(vendorOf(i), ago(at - 6), lines, [], [`INV-${7_000 + k}`, `inv ${7_000 + k}`, `${7_000 + k}`, `INV${7_000 + k}`, `INV-0${7_000 + k}`][k]);
    keepSelling(i, fair(i), 40);
    if (k < 4) planted.push({ kind: 'BILL_TWICE', about: again.id, amount: cents(40 * cost(i)) });
    else {
      add({ kind: 'VENDOR_CREDIT', party: vendorOf(i), date: ago(at - 12), theirNumber: 'CM-88', lines });
      lookalikes.push({ about: again.id, why: 'entered twice, and credited since' });
    }
  }
  {
    // The same order every month is no mistake.
    const [i] = take(1);
    for (let k = 0; k < 6; k++) {
      const { bill: b } = buy(vendorOf(i!), 40 + k * 30, [line(i!.sku, 20, cost(i!))]);
      b.theirNumber = `INV-${8_100 + k}`;
      lookalikes.push({ about: b.id, why: 'a standing order' });
    }
    keepSelling(i!, fair(i!), 200);
  }

  // 4. Sold for less than it cost.
  for (const [k, i] of take(8).entries()) {
    buy(vendorOf(i), 120, [line(i.sku, 200, cost(i))]);
    keepSelling(i, fair(i), 300, 95);
    const price = cents(cost(i) * (0.95 - k * 0.03));
    const customer = regulars[k]!.number;
    sell(customer, ago(20 + k * 5), [line(i.sku, 30, price)]);
    planted.push({ kind: 'SOLD_BELOW_COST', about: `${customer}/${i.sku}`, amount: cents(30 * cost(i) - 30 * price) });
  }
  {
    const [credited, rose] = take(2) as [DistributorItem, DistributorItem];
    buy(vendorOf(credited), 120, [line(credited.sku, 200, cost(credited))]);
    keepSelling(credited, fair(credited), 300, 40);
    const wrong = line(credited.sku, 30, cents(cost(credited) * 0.5));
    const mistake = sell(regulars[9]!.number, ago(30), [wrong], true);
    add({ kind: 'CREDIT_MEMO', party: regulars[9]!.number, date: ago(28), lines: [wrong], paid: true, links: [mistake.id] });
    lookalikes.push({ about: `${regulars[9]!.number}/${credited.sku}`, why: 'taken back with a credit memo' });
    // Its cost doubled after the last sale. That sale was a good one.
    buy(vendorOf(rose), 200, [line(rose.sku, 200, cost(rose))]);
    keepSelling(rose, fair(rose), 400, 60);
    buy(vendorOf(rose), 40, [line(rose.sku, 100, cents(cost(rose) * 2))]);
    lookalikes.push({ about: `*/${rose.sku}`, why: 'sold before its cost went up' });
  }

  // 5. The cost went up and the price did not.
  for (const [k, i] of take(6).entries()) {
    buy(vendorOf(i), 300, [line(i.sku, 200, cost(i))]);
    const higher = cents(cost(i) * 1.12);
    buy(vendorOf(i), 108, [line(i.sku, 200, higher)]);
    const price = cents(cost(i) * 1.6);
    const customer = regulars[10 + k]!.number;
    for (const at of [250, 210, 170, 130]) sell(customer, ago(at), [line(i.sku, 20, price)]);
    const after = k === 5 ? cents(price * 1.12) : price;
    for (const at of [80, 50, 20]) sell(customer, ago(at), [line(i.sku, 20, after)]);
    if (k < 5) planted.push({ kind: 'COST_UP', about: i.sku, amount: cents(60 * (higher - cost(i))) });
    else lookalikes.push({ about: i.sku, why: 'the price went up with the cost' });
  }

  // 6. Delivered and never put on an invoice.
  for (const [k, i] of take(4).entries()) {
    const delivered = 10 + k;
    const billed = k < 3 ? 0 : delivered;
    const order = add({ kind: 'SALES_ORDER', party: regulars[16 + k]!.number, date: ago(30 + k * 9), lines: [line(i.sku, delivered, fair(i), { delivered, billed })], closed: billed === delivered });
    keepSelling(i, fair(i), 60);
    if (k < 3) planted.push({ kind: 'DELIVERED_NOT_BILLED', about: order.id, amount: cents(delivered * fair(i)) });
    else lookalikes.push({ about: order.id, why: 'delivered and invoiced' });
  }

  // 7. Not paid when it was due.
  for (let k = 0; k < 5; k++) {
    const i = ordinary[k * 11]!;
    const customer = extra();
    const late = Array.from({ length: 1 + (k % 2) }, (_, n) => sell(customer, ago(50 + k * 15 + n * 5), [line(i.sku, 100, fair(i))], false));
    planted.push({ kind: 'OVERDUE', about: customer, amount: cents(late.reduce((sum, l) => sum + l.lines.reduce((s, x) => s + cents(x.qty * x.price), 0), 0)) });
  }
  {
    const customer = extra();
    sell(customer, ago(12), [line(ordinary[3]!.sku, 10, fair(ordinary[3]!))], false);
    lookalikes.push({ about: customer, why: 'not due yet' });
  }

  // 8. Bought all the time and stopped.
  for (let k = 0; k < 4; k++) {
    const customer = extra();
    const every = 14 + k * 4;
    const last = 90 + k * 20;
    for (let n = 0; n < 9; n++) sell(customer, ago(last + n * every), [line(ordinary[20 + k]!.sku, 40, fair(ordinary[20 + k]!))]);
    planted.push({ kind: 'CUSTOMER_QUIET', about: customer });
  }
  {
    const seasonal = extra();
    for (const at of [110, 125, 140, 155, 300, 470, 485, 500]) sell(seasonal, ago(at), [line(ordinary[30]!.sku, 40, fair(ordinary[30]!))]);
    lookalikes.push({ about: seasonal, why: 'was away as long before' });
    const twice = extra();
    for (const at of [200, 215]) sell(twice, ago(at), [line(ordinary[31]!.sku, 40, fair(ordinary[31]!))]);
    lookalikes.push({ about: twice, why: 'never was a regular' });
  }

  // 10. Ordered and not here.
  for (const [k, i] of take(6).entries()) {
    const received = k === 1 ? 40 : k === 4 ? 100 : 0;
    const order = add({ kind: 'PURCHASE_ORDER', party: vendorOf(i), date: ago(45 + k), expected: ago(25 + k), closed: k >= 4, lines: [line(i.sku, 100, cost(i), { received, billed: 0 })] });
    keepSelling(i, fair(i), 60);
    if (k < 4) planted.push({ kind: 'LATE_ORDER', about: order.id, amount: cents((100 - received) * cost(i)) });
    else lookalikes.push({ about: order.id, why: received ? 'came whole' : 'closed by hand' });
  }

  // 9. On the shelf and not sold for a year. Whatever the traffic above left untouched counts.
  const lastSold = new Map<string, string>();
  const lastBought = new Map<string, string>();
  for (const doc of documents) {
    const last = doc.kind === 'INVOICE' ? lastSold : doc.kind === 'BILL' ? lastBought : null;
    for (const l of last ? doc.lines : []) if ((last!.get(l.sku) ?? '') < doc.date) last!.set(l.sku, doc.date);
  }
  for (const i of active) {
    if (i.category === 'Electrical' || i.stock <= 0) continue;
    if ((lastSold.get(i.sku) ?? '') >= ago(365) || (lastBought.get(i.sku) ?? '') >= ago(90)) continue;
    const worth = cents(i.stock * cost(i));
    if (worth >= 100) planted.push({ kind: 'DEAD_STOCK', about: i.sku, amount: worth });
  }
  documents.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return { today, vendors, documents, planted, lookalikes };
}
