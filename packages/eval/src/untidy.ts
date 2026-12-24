import type { Distributor, DistributorItem } from './dummy-distributor.js';

export interface UntidyDistributor extends Distributor {
  /** What was done to each item, and which other number is the same product. */
  mess: Map<string, { kind: Mess; twin?: string }>;
  /** Customers that are in the list twice with the same email address, so that nobody can tell which one wrote. */
  twice: Set<string>;
}

export type Mess = 'replaced' | 'two numbers' | 'cut off' | 'capitals and spaces' | 'spelling' | 'no price' | 'no cost' | 'below zero' | 'padded number';
const KINDS: Mess[] = ['replaced', 'two numbers', 'cut off', 'capitals and spaces', 'spelling', 'no price', 'no cost', 'below zero', 'padded number'];
const RETIRED = [(n: string) => `DO NOT USE - ${n}`, (n: string) => `OBSOLETE ${n}`, (n: string, sku: string) => `${n} (REPLACED BY ${sku})`, (n: string) => `*DISC* ${n}`];

/** Leaves out one letter from the middle of the longest word. */
const misspell = (name: string) => {
  const word = name.split(' ').filter((w) => /^[a-z]+$/i.test(w)).sort((a, b) => b.length - a.length)[0];
  return word && word.length > 5 ? name.replace(word, word.slice(0, 4) + word.slice(5)) : name;
};

/**
 * The same company after years of use by many hands. The items that are asked for each get one kind of mess, and every
 * request keeps its known right answer. A person may be asked more often; a wrong item, price or customer is never right.
 */
export function untidy(d: Distributor): UntidyDistributor {
  const mess: UntidyDistributor['mess'] = new Map();
  const asked = [...new Set(d.requests.flatMap((r) => r.lines.flatMap((l) => (l.sku ? [l.sku] : []))))];
  asked.forEach((sku, i) => mess.set(sku, { kind: KINDS[i % KINDS.length]! }));

  const more: DistributorItem[] = [];
  const items = d.items.map((item, i): DistributorItem => {
    const m = mess.get(item.sku);
    // The others are untidy too, just never in a way that changes what the right answer is.
    switch (m?.kind ?? (i % 7 === 0 ? 'capitals and spaces' : i % 11 === 0 ? 'below zero' : null)) {
      case 'replaced':
        m!.twin = `${item.sku}-OLD`;
        more.push({ ...item, sku: m!.twin, name: RETIRED[more.length % RETIRED.length]!(item.name, item.sku), listPrice: (Number(item.listPrice) * 0.7 + 0.01).toFixed(2), active: true });
        return item;
      case 'two numbers':
        m!.twin = `${item.sku}-2`;
        more.push({ ...item, sku: m!.twin });
        return item;
      case 'cut off':
        return { ...item, name: item.name.slice(0, 30).trim() };
      case 'capitals and spaces':
        return { ...item, name: ` ${i % 2 ? item.name.toUpperCase() : item.name.toLowerCase()} `.replace(' ', '  ').replace(/ (?=x )/i, '  ') };
      case 'spelling':
        return { ...item, name: misspell(item.name) };
      case 'no price':
        return { ...item, listPrice: '0.00' };
      case 'no cost':
        return { ...item, cost: '0.00' };
      case 'below zero':
        return { ...item, stock: -(1 + (i % 40)) };
      case 'padded number':
        return { ...item, sku: item.sku.toLowerCase() };
      default:
        return item;
    }
  });

  const copied = d.customers.filter((c, i) => c.active && i % 10 === 4);
  const customers = [...d.customers, ...copied.map((c) => ({ ...c, number: `${c.number}-B`, name: `${c.name} Inc`, priceList: null }))];
  // Someone reorders by the number on an old box label.
  const requests = d.requests.map((r) => ({
    ...r,
    lines: r.lines.map((l) => {
      const m = l.sku === l.text ? mess.get(l.sku!) : undefined;
      return m?.kind === 'replaced' ? { ...l, text: m.twin!, sku: null } : l;
    }),
  }));
  return { ...d, items: [...items, ...more], customers, requests, mess, twice: new Set(copied.map((c) => c.number)) };
}
