/**
 * A made-up industrial distributor to load into a test copy of an ERP: 5,000 items, 200 customers, price lists,
 * stock, and requests whose right answers are known. Nothing in it is from a real company, and the same input
 * always gives the same company. It proves that a connection carries the right items, prices and quantities. It
 * says nothing about how untidy a real company's records are.
 */
export interface DistributorItem {
  sku: string;
  name: string;
  category: string;
  /** Name of the unit it is stocked and priced in, and of a bigger one it is also sold in. */
  unit: 'Each' | 'Foot' | 'Pair';
  pack?: { name: string; holds: number };
  /** Dollars, as a string with as many decimals as are kept. */
  listPrice: string;
  cost: string;
  stock: number;
  active: boolean;
}

export interface PriceRule {
  /** Without either one the rule is for everything. */
  sku?: string;
  category?: string;
  minQty: number;
  /** Percent off the list price, or a fixed price. */
  percentOff?: number;
  fixed?: string;
}

export interface DistributorCustomer {
  number: string;
  name: string;
  priceList: string | null;
  contacts: Array<{ name: string; email: string }>;
  terms: string | null;
  active: boolean;
}

export interface RequestLine {
  text: string;
  qty: number;
  /** The unit the buyer wrote, and how many of the item's own units that is. */
  unit: string;
  holds: number;
  /** The item that was asked for. Null when the line leaves something open or asks for an item that is not carried. */
  sku: string | null;
}

export interface DistributorRequest {
  customer: string;
  from: string;
  lines: RequestLine[];
}

export interface Distributor {
  items: DistributorItem[];
  customers: DistributorCustomer[];
  priceLists: Record<string, PriceRule[]>;
  requests: DistributorRequest[];
}

/** A small generator with a fixed start, so that every run makes the same company. */
export function numbers(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return { upTo, pick: <T>(all: readonly T[]): T => all[upTo(all.length)]! };
}

interface Draft {
  sku: string;
  /** Ways the item list may name it. */
  names: string[];
  /** Ways a buyer may ask for it, each saying everything that sets it apart. */
  asks: string[];
  /** Ways that leave out something its neighbours differ in. */
  open: string[];
  category: string;
  cost: number;
  unit?: DistributorItem['unit'];
  pack?: DistributorItem['pack'];
}

const INCH = [
  ['025', '1/4-20', 0.25], ['031', '5/16-18', 0.31], ['038', '3/8-16', 0.38], ['044', '7/16-14', 0.44], ['050', '1/2-13', 0.5],
  ['063', '5/8-11', 0.63], ['075', '3/4-10', 0.75], ['088', '7/8-9', 0.88], ['100', '1-8', 1],
] as const;
const INCH_FINE = [
  ['025F', '1/4-28', 0.25], ['031F', '5/16-24', 0.31], ['038F', '3/8-24', 0.38], ['044F', '7/16-20', 0.44], ['050F', '1/2-20', 0.5],
  ['063F', '5/8-18', 0.63], ['075F', '3/4-16', 0.75],
] as const;
const INCH_LENGTHS = [
  ['050', '1/2'], ['075', '3/4'], ['100', '1'], ['125', '1-1/4'], ['150', '1-1/2'], ['175', '1-3/4'], ['200', '2'], ['225', '2-1/4'], ['250', '2-1/2'],
  ['275', '2-3/4'], ['300', '3'], ['350', '3-1/2'], ['400', '4'], ['450', '4-1/2'], ['500', '5'], ['600', '6'],
] as const;
const METRIC = [['M5', '0.8', 5], ['M6', '1', 6], ['M8', '1.25', 8], ['M10', '1.5', 10], ['M12', '1.75', 12], ['M16', '2', 16], ['M20', '2.5', 20]] as const;
const METRIC_LENGTHS = [10, 12, 16, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100];
const BOLT_FINISH = [
  ['G5Z', 'Grade 5 Zinc Plated', 'GR5 ZP', 'gr 5 zinc', 1], ['G8Y', 'Grade 8 Yellow Zinc', 'GR8 YZ', 'grade 8 yellow zinc', 1.4],
  ['304', '304 Stainless Steel', '304 SS', '304 stainless', 3.1], ['316', '316 Stainless Steel', '316 SS', '316 ss', 4.6],
  ['HDG', 'Grade 2 Hot Dip Galvanized', 'GR2 HDG', 'grade 2 hot dip galv', 1.2],
] as const;
const METRIC_FINISH = [
  ['88Z', 'Class 8.8 Zinc Plated', '8.8 ZP', 'class 8.8 zinc', 1], ['109', 'Class 10.9 Zinc Plated', '10.9 ZP', 'class 10.9 zinc', 1.3], ['129', 'Class 12.9 Black Oxide', '12.9 BLK OX', '12.9 black oxide', 1.7],
  ['A2', 'A2-70 Stainless Steel', 'A2 SS', 'A2 stainless', 2.8], ['A4', 'A4-80 Stainless Steel', 'A4 SS', 'A4 stainless', 4.2],
] as const;
const PIPE = [['025', '1/4', 0.25], ['038', '3/8', 0.38], ['050', '1/2', 0.5], ['075', '3/4', 0.75], ['100', '1', 1], ['125', '1-1/4', 1.25], ['150', '1-1/2', 1.5], ['200', '2', 2], ['300', '3', 3], ['400', '4', 4]] as const;
const FITTINGS = [
  ['EL90', '90 Degree Elbow', '90 ELL', '90 deg elbow', 1], ['EL45', '45 Degree Elbow', '45 ELL', '45 deg elbow', 1.1], ['TEE', 'Tee', 'TEE', 'tee', 1.5],
  ['CPL', 'Coupling', 'CPLG', 'coupling', 0.8], ['UN', 'Union', 'UNION', 'union', 2.4], ['CAP', 'Cap', 'CAP', 'cap', 0.7], ['PLG', 'Square Head Plug', 'SQ HD PLUG', 'square head plug', 0.6],
] as const;
const PIPE_MATERIAL = [
  ['BLK', 'Black Malleable Iron 150#', 'BLK MI 150#', 'black malleable 150#', 1], ['GAL', 'Galvanized Malleable Iron 150#', 'GALV MI 150#', 'galv malleable 150#', 1.3],
  ['304', '304 Stainless Steel 150#', '304 SS 150#', '304 stainless 150#', 3.8], ['BRS', 'Brass 125#', 'BRASS 125#', 'brass 125#', 3.2],
] as const;
const COLOURS = ['Black', 'Red', 'Blue', 'Green', 'White', 'Yellow'] as const;

const dollars = (n: number, places: number) => Math.max(n, 10 ** -places).toFixed(places);

function drafts(): Draft[] {
  const out: Draft[] = [];
  const box = (holds: number) => ({ name: 'Box', holds });
  const holdsFor = (d: number) => (d <= 0.38 ? 100 : d <= 0.63 ? 50 : 25);

  const bolts = [
    ['HCS', 'Hex Cap Screw', 'HCS', 'hex cap screw', 1], ['SHCS', 'Socket Head Cap Screw', 'SOC HD CAP SCR', 'socket head cap screw', 1.5],
    ['CB', 'Carriage Bolt', 'CARR BOLT', 'carriage bolt', 1.1], ['BHCS', 'Button Head Socket Cap Screw', 'BTN HD SOC CAP SCR', 'button head socket cap screw', 1.6],
    ['FHCS', 'Flat Head Socket Cap Screw', 'FLAT HD SOC CAP SCR', 'flat head socket cap screw', 1.6],
  ] as const;
  for (const [code, full, short, said, k] of bolts) {
    for (const [d, size, dia] of [...INCH, ...INCH_FINE]) {
      if (code === 'CB' && (dia > 0.75 || d.endsWith('F'))) continue;
      for (const [l, len] of INCH_LENGTHS) {
        for (const [f, finish, finishShort, finishSaid, kf] of BOLT_FINISH) {
          if (code.endsWith('HCS') && code !== 'HCS' && f !== '304' && f !== '316') continue;
          const [body] = size.split(/-(?=\d+$)/);
          out.push({
            sku: `${code}-${d}-${l}-${f}`,
            names: [`${full} ${size.replace(`${body}-`, `${body}"-`)} x ${len}" ${finish}`, `${short} ${size}X${len} ${finishShort}`],
            asks: [`${size} x ${len} ${said} ${finishSaid}`, `${said} ${size} x ${len}" ${finishSaid}`],
            open: [`${size} x ${len} ${said}`],
            category: 'Fasteners', cost: (0.03 + dia * dia * (0.25 + inches(len) * 0.12)) * k * kf, pack: box(holdsFor(dia)),
          });
        }
      }
    }
  }
  for (const [d, pitch, dia] of METRIC) {
    for (const len of METRIC_LENGTHS) {
      for (const [f, finish, finishShort, finishSaid, kf] of METRIC_FINISH) {
        for (const [code, full, short, said, k, finishes] of [
          ['MHB', 'Hex Bolt', 'HEX BOLT', 'hex bolt', 1, '88Z 109 A2 A4'], ['MSH', 'Socket Head Cap Screw', 'SHCS', 'socket head cap screw', 1.4, '129 A2 A4'],
          ['MBH', 'Button Head Socket Cap Screw', 'BTN HD SOC CAP SCR', 'button head socket cap screw', 1.5, 'A2 A4'],
        ] as const) {
          if (!finishes.split(' ').includes(f)) continue;
          out.push({
            sku: `${code}-${d}-${len}-${f}`,
            names: [`${full} ${d}-${pitch} x ${len}mm ${finish}`, `${short} ${d}X${pitch}X${len} ${finishShort}`],
            asks: [`${d} x ${len} ${said} ${finishSaid}`, `${said} ${d}-${pitch} x ${len}mm ${finishSaid}`],
            open: [`${said} ${d} x ${len}`],
            category: 'Fasteners', cost: (0.03 + (dia * dia * (6 + len * 0.18)) / 6000) * k * kf, pack: box(dia <= 8 ? 100 : 50),
          });
        }
      }
    }
  }
  for (const [d, size, dia] of INCH.filter((x) => x[2] <= 0.75)) {
    const [body] = size.split(/-(?=\d+$)/);
    for (const [l, len] of INCH_LENGTHS.filter((x) => Number(x[0]) >= 100)) {
      for (const [f, finish, finishShort, finishSaid, kf] of BOLT_FINISH.filter((x) => !x[0].startsWith('G'))) {
        out.push({
          sku: `LAG-${d}-${l}-${f}`, names: [`Hex Lag Screw ${body}" x ${len}" ${finish}`, `LAG SCR HEX ${body} X ${len} ${finishShort}`],
          asks: [`${body} x ${len} hex lag screw ${finishSaid}`], open: [`${body} x ${len} hex lag screw`],
          category: 'Fasteners', cost: (0.04 + dia * dia * (0.25 + inches(len) * 0.13)) * kf, pack: box(holdsFor(dia)),
        });
      }
    }
  }
  for (const [d, size, dia] of [...INCH, ...INCH_FINE]) {
    const [body] = size.split(/-(?=\d+$)/);
    for (const [f, finish, finishShort, finishSaid, kf] of BOLT_FINISH) {
      for (const [code, full, short, said, k] of [['HN', 'Hex Nut', 'HEX NUT', 'hex nut', 1], ['NLN', 'Nylon Insert Lock Nut', 'NYLOCK NUT', 'nylon insert lock nut', 1.8]] as const) {
        out.push({
          sku: `${code}-${d}-${f}`, names: [`${full} ${size} ${finish}`, `${short} ${size} ${finishShort}`],
          asks: [`${size} ${said} ${finishSaid}`], open: [`${size} ${said}`], category: 'Fasteners', cost: (0.015 + dia * dia * 0.2) * k * kf, pack: box(100),
        });
      }
      if (d.endsWith('F')) continue;
      for (const [code, full, short, said, k] of [['FW', 'Flat Washer', 'FLAT WSHR', 'flat washer', 1], ['LW', 'Split Lock Washer', 'SPLIT LOCK WSHR', 'split lock washer', 0.8]] as const) {
        out.push({
          sku: `${code}-${d}-${f}`, names: [`${full} ${body}" ${finish}`, `${short} ${body} ${finishShort}`],
          asks: [`${body}" ${said} ${finishSaid}`], open: [`${body}" ${said}`], category: 'Fasteners', cost: (0.01 + dia * dia * 0.09) * k * kf, pack: box(100),
        });
      }
    }
  }
  for (const [m, material, matShort, matSaid, km] of PIPE_MATERIAL) {
    for (const [d, size, dia] of PIPE) {
      for (const [code, full, short, said, k] of FITTINGS) {
        out.push({
          sku: `${code}-${d}-${m}`, names: [`${size}" ${full} ${material} NPT`, `${size} ${short} ${matShort}`],
          asks: [`${size}" ${said} ${matSaid}`], open: [`${size}" ${said}`], category: 'Pipe fittings', cost: (0.5 + dia * dia * 1.1) * k * km,
        });
      }
      for (const [l, len] of INCH_LENGTHS.filter((x) => Number(x[0]) >= 200)) {
        out.push({
          sku: `NIP-${d}-${l}-${m}`, names: [`Pipe Nipple ${size}" x ${len}" ${material.replace(/ (Malleable Iron )?\d+#/, '')} Threaded Both Ends`, `NIPPLE ${size} X ${len} ${matShort.replace(/( MI)? \d+#/, '')} TBE`],
          asks: [`${size}" x ${len}" pipe nipple ${matSaid.replace(/( malleable)? \d+#/, '')}`], open: [`${size}" x ${len}" pipe nipple`],
          category: 'Pipe fittings', cost: (0.4 + dia * inches(len) * 0.35) * km,
        });
      }
    }
  }
  for (const [awg, k] of [['14', 1], ['12', 1.5], ['10', 2.4], ['8', 4], ['6', 6.2], ['4', 9.5], ['2', 14.8]] as const) {
    for (const colour of COLOURS) {
      out.push({
        sku: `THHN-${awg}-${colour.slice(0, 3).toUpperCase()}`, names: [`THHN Stranded Copper Building Wire ${awg} AWG ${colour} 600V`],
        asks: [`${awg} AWG THHN stranded wire ${colour.toLowerCase()}`], open: [`${awg} AWG THHN stranded wire`],
        category: 'Electrical', cost: 0.09 * k, unit: 'Foot', pack: { name: 'Roll', holds: 500 },
      });
    }
  }
  for (const [size, dia] of [['1/2', 0.5], ['3/4', 0.75], ['1', 1], ['1-1/4', 1.25], ['1-1/2', 1.5], ['2', 2]] as const) {
    for (const [code, full, said, k] of [['EMTC', 'EMT Set Screw Coupling Steel', 'EMT set screw coupling steel', 1], ['EMTK', 'EMT Set Screw Connector Steel', 'EMT set screw connector steel', 1.1], ['EMTX', 'EMT Compression Connector Steel', 'EMT compression connector steel', 1.6]] as const) {
      out.push({ sku: `${code}-${size.replace(/\W/g, '')}`, names: [`${size}" ${full}`], asks: [`${size}" ${said}`], open: [], category: 'Electrical', cost: 0.4 * k * (1 + dia), pack: box(25) });
    }
  }
  for (const [code, full, k] of [['GLN', 'Nitrile Coated Work Gloves', 1], ['GLL', 'Leather Driver Gloves', 4], ['GLC', 'Cut Resistant Gloves ANSI A4', 3]] as const) {
    for (const size of ['Small', 'Medium', 'Large', 'X-Large', '2X-Large']) {
      out.push({
        sku: `${code}-${size.replace(/[a-z-]/g, '')}`, names: [`${full} ${size}`], asks: [`${full.toLowerCase()} ${size.toLowerCase()}`], open: [`${full.toLowerCase()}`],
        category: 'Safety', cost: 1.35 * k, unit: 'Pair', pack: { name: 'Dozen', holds: 12 },
      });
    }
  }
  return out;
}

/** The length in inches of a text like 1-1/2. */
function inches(text: string): number {
  return text.split('-').reduce((sum, part) => {
    const [top, bottom] = part.split('/').map(Number);
    return sum + (bottom ? top! / bottom : top!);
  }, 0);
}

const FIRST = ['Harbor', 'Summit', 'Prairie', 'Granite', 'Lakeside', 'Copper', 'Redwood', 'Ironwood', 'Northgate', 'Bayside', 'Cedar', 'Pinnacle', 'Sterling', 'Meridian', 'Frontier', 'Beacon', 'Quarry', 'Millstone', 'Delta', 'Highland'];
const TRADE = ['Fabrication', 'Mechanical', 'Construction', 'Machine Works', 'Plumbing', 'Electric', 'Millwork', 'Steel Erectors', 'Maintenance', 'Equipment'];
const PEOPLE = ['Pat Ruiz', 'Sam Okafor', 'Lee Novak', 'Chris Dunn', 'Alex Moreau', 'Jordan Pike', 'Robin Shah', 'Casey Lund', 'Terry Voss', 'Morgan Fields'];

export interface DistributorOptions {
  items?: number;
  customers?: number;
  requests?: number;
  /** Decimals a price is kept with. Odoo starts out with two. */
  priceDecimals?: number;
}

export function dummyDistributor(options: DistributorOptions = {}): Distributor {
  const { items: itemCount = 5_000, customers: customerCount = 200, requests: requestCount = 60, priceDecimals = 2 } = options;
  const random = numbers(20_27);

  const all = drafts();
  // When fewer are wanted they are taken evenly, so that every kind of product stays.
  const chosen = all.length <= itemCount ? all : Array.from({ length: itemCount }, (_, i) => all[Math.floor((i * all.length) / itemCount)]!);
  const items = chosen.map((d, i): DistributorItem => ({
    sku: d.sku,
    name: d.names[i % d.names.length]!,
    category: d.category,
    unit: d.unit ?? 'Each',
    ...(d.pack ? { pack: d.pack } : {}),
    listPrice: dollars(d.cost * (1.55 + random.upTo(50) / 100), priceDecimals),
    cost: dollars(d.cost, priceDecimals),
    stock: random.upTo(8) === 0 ? 0 : random.upTo(4_000),
    active: i % 97 !== 96,
  }));

  const sold = items.map((item, i) => ({ item, draft: chosen[i]! })).filter((x) => x.item.active);
  const contract = (off: number): PriceRule[] =>
    Array.from({ length: 80 }, () => random.pick(sold).item)
      .filter((item, i, list) => list.indexOf(item) === i)
      .flatMap((item) => [
        { sku: item.sku, minQty: 1, fixed: dollars(Number(item.listPrice) * (1 - off), priceDecimals) },
        { sku: item.sku, minQty: 250, fixed: dollars(Number(item.listPrice) * (0.95 - off), priceDecimals) },
      ]);
  const priceLists: Distributor['priceLists'] = {
    Trade: [{ minQty: 1, percentOff: 10 }],
    'Contractor by category': [
      { category: 'Fasteners', minQty: 1, percentOff: 15 },
      { category: 'Pipe fittings', minQty: 1, percentOff: 8 },
      { category: 'Pipe fittings', minQty: 25, percentOff: 12 },
    ],
    Volume: [{ minQty: 100, percentOff: 5 }, { minQty: 500, percentOff: 12 }, { minQty: 1_000, percentOff: 18 }],
    'Contract A': contract(0.2),
    'Contract B': contract(0.25),
  };
  const listNames = Object.keys(priceLists);

  const customers = Array.from({ length: customerCount }, (_, i): DistributorCustomer => {
    const name = `${FIRST[i % FIRST.length]} ${TRADE[Math.floor(i / FIRST.length) % TRADE.length]}`;
    const domain = `${name.toLowerCase().replaceAll(' ', '-')}.test`;
    const people = i % 3 === 0 ? 2 : 1;
    return {
      number: `C${10_001 + i}`,
      name,
      priceList: i % 6 === 5 ? null : listNames[i % 6]!,
      contacts: Array.from({ length: people }, (_, k) => {
        const person = PEOPLE[(i + k * 3) % PEOPLE.length]!;
        return { name: person, email: `${person.split(' ')[0]!.toLowerCase()}@${domain}` };
      }),
      terms: i % 4 === 0 ? null : 'Net 30',
      active: i % 50 !== 49,
    };
  });

  const buyers = customers.filter((c) => c.active);
  const onContract = new Map(listNames.map((n) => [n, sold.filter((s) => priceLists[n]!.some((r) => r.sku === s.item.sku))]));
  const carried = new Set(chosen);
  const missing = all.filter((d) => !carried.has(d));
  const requests = Array.from({ length: requestCount }, (_, i): DistributorRequest => {
    const customer = buyers[(i * 7) % buyers.length]!;
    const known = onContract.get(customer.priceList ?? '') ?? [];
    const used = new Set<string>();
    const lines: RequestLine[] = [];
    while (lines.length < 4 + (i % 5)) {
      const { item, draft } = known.length > 0 && lines.length % 2 === 0 ? random.pick(known) : random.pick(sold);
      if (used.has(item.sku)) continue;
      used.add(item.sku);
      const kind = random.upTo(12);
      const qty = random.pick([1, 5, 12, 24, 25, 50, 99, 100, 250, 400, 500, 750, 1_000, 2_500]);
      const own = { Each: 'ea', Foot: 'ft', Pair: 'pr' }[item.unit];
      if (kind === 0 && draft.open.length > 0) lines.push({ text: random.pick(draft.open), qty, unit: own, holds: 1, sku: null });
      else if (kind === 1 && missing.length > 0) lines.push({ text: random.pick(random.pick(missing).asks), qty, unit: 'ea', holds: 1, sku: null });
      else if (kind <= 4 && item.pack) {
        const unit = { Box: 'bx', Roll: 'roll', Dozen: 'dz' }[item.pack.name]!;
        lines.push({ text: random.pick(draft.asks), qty: random.pick([1, 2, 5, 12]), unit, holds: item.pack.holds, sku: item.sku });
      } else if (kind <= 6) lines.push({ text: item.sku, qty, unit: own, holds: 1, sku: item.sku });
      else lines.push({ text: random.pick(draft.asks), qty, unit: own, holds: 1, sku: item.sku });
    }
    return { customer: customer.number, from: random.pick(customer.contacts).email, lines };
  });

  return { items, customers, priceLists, requests };
}

const UNIT_WORDS: Record<string, [one: string, many: string]> = {
  ea: ['pc', 'pcs'], ft: ['foot', 'feet'], pr: ['pair', 'pairs'], bx: ['box', 'boxes'], roll: ['roll', 'rolls'], dz: ['dozen', 'dozen'],
};

/** The same request the way people write one: in sentences, as a numbered list, as a table, or below a forwarded email. */
export function asEmail(r: DistributorRequest, k: number): string {
  const [first] = r.from.split('@');
  const name = first!.charAt(0).toUpperCase() + first!.slice(1);
  const company = r.from.split('@')[1]!.replace('.test', '').split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  const amount = (l: RequestLine) => `${l.qty.toLocaleString('en-US')} ${UNIT_WORDS[l.unit]![l.qty === 1 ? 0 : 1]}`;
  const signed = `\n\nThanks,\n${name}\n${company}\n1200 Industrial Pkwy, Suite 14\nPh 555-0142 ext 12`;
  switch (k % 4) {
    case 0: {
      const [head, ...rest] = r.lines;
      const last = rest.pop();
      const middle = rest.map((l) => ` We also need ${amount(l)} of ${l.text}.`).join('');
      return `Hi,\n\nCan you give me a price on ${amount(head!)} of ${head!.text}?${middle}${last ? ` And ${amount(last)} of ${last.text}, if you have them.` : ''} We need everything by the 15th, job 4471.${signed}`;
    }
    case 1:
      return `Good morning,\n\nPlease quote price and lead time:\n\n${r.lines.map((l, i) => `${i + 1}) ${l.text} - ${amount(l)}`).join('\n')}\n\nPO will follow.${signed}`;
    case 2:
      return `Need pricing on the below.\n\nItem\tDescription\tQty\tUnit\n${r.lines.map((l, i) => `${i + 1}\t${l.text}\t${l.qty}\t${UNIT_WORDS[l.unit]![0]}`).join('\n')}${signed}`;
    default:
      return `See below, can you help us out?${signed}\n\n-----Original Message-----\nFrom: Shop floor\nSent: Monday 7:42 AM\nSubject: stock is low\n\nwe are out of these\n${r.lines.map((l) => `${l.text}  x ${amount(l)}`).join('\n')}\n`;
  }
}

/**
 * What a customer pays for one of the item's own units: the narrowest rule for the item, then the highest quantity
 * that was reached. Worked out here on its own, to hold an ERP's and the app's answers against.
 */
export function expectedPrice(d: Distributor, customer: DistributorCustomer, item: DistributorItem, qty: number): number {
  const list = Number(item.listPrice);
  const width = (r: PriceRule) => (r.sku ? 0 : r.category ? 1 : 2);
  const rule = (customer.priceList ? d.priceLists[customer.priceList]! : [])
    .filter((r) => (!r.sku || r.sku === item.sku) && (!r.category || r.category === item.category) && r.minQty <= qty)
    .sort((a, b) => width(a) - width(b) || b.minQty - a.minQty)[0];
  if (!rule) return list;
  return rule.fixed !== undefined ? Number(rule.fixed) : (list * (100 - rule.percentOff!)) / 100;
}
