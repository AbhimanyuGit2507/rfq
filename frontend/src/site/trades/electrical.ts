import { compilePack } from '@cd/vertical-packs/rules';
import rules from '@cd/vertical-packs/electrical/pack.yaml';
import type { ShelfItem, Trade } from './trade';

const shelf: ShelfItem[] = [
  { sku: 'THHN-12-STR-BK', name: 'THHN/THWN-2 12 AWG Stranded Copper Black 600V', price: '0.18' },
  { sku: 'THHN-12-STR-WH', name: 'THHN/THWN-2 12 AWG Stranded Copper White 600V', price: '0.18' },
  { sku: 'THHN-12-SOL-BK', name: 'THHN/THWN-2 12 AWG Solid Copper Black 600V', price: '0.16' },
  { sku: 'NMB-12-2-250', name: 'NM-B Cable 12/2 with Ground Copper 250 ft', price: '128.00' },
  { sku: 'NMB-12-2-100', name: 'NM-B Cable 12/2 with Ground Copper 100 ft', price: '62.00' },
  { sku: 'EMT-075', name: '3/4" EMT Conduit 10 ft', price: '8.40' },
  { sku: 'RGD-075', name: '3/4" Rigid Galvanized Steel Conduit 10 ft', price: '24.50' },
  { sku: 'EMT-CP-SS-075', name: '3/4" EMT Set Screw Coupling Steel', price: '0.62' },
  { sku: 'EMT-CP-CP-075', name: '3/4" EMT Compression Coupling Steel', price: '0.94' },
  { sku: 'EMT-CN-CP-075', name: '3/4" EMT Compression Connector Steel', price: '0.98' },
  { sku: 'CB-20-1-P', name: 'Circuit Breaker 20 Amp 1 Pole 120V Plug-In', price: '8.90' },
  { sku: 'CB-20-2-P', name: 'Circuit Breaker 20 Amp 2 Pole 240V Plug-In', price: '17.80' },
  { sku: 'CB-20-2-B', name: 'Circuit Breaker 20 Amp 2 Pole 240V Bolt-On', price: '21.50' },
  { sku: 'DR-20-WH', name: 'Duplex Receptacle 20A 125V 5-20R White', price: '3.10' },
  { sku: 'GF-20-WH', name: 'GFCI Receptacle 20A 125V 5-20R White', price: '17.40' },
  { sku: 'DS-30-3-F1', name: 'Safety Switch 30 Amp 3 Pole 240V Fusible NEMA 1', price: '126.00' },
];

const sample = `Hi, need pricing for the shop fit-out:
500 ft 12 awg thhn stranded black
40 ea 3/4 emt couplings, steel
3 ea 20 amp 2 pole 240v bolt on breaker
25 ea 3/4 emt compression connector die cast`;

export const electrical: Trade = {
  path: '/electrical',
  name: 'electrical supplies',
  title: 'Quote electrical supplies from the buyer’s email',
  lead: 'Counterdesk reads gauge, insulation, trade size, amps, poles and voltage from the buyer’s email, finds the item in your catalog, and asks when two of your items fit.',
  pack: compilePack(rules),
  shelf,
  sample,
  anatomy: [
    { wrote: '3', is: 'quantity' },
    { wrote: '20A', is: '20 amp', facts: { amps: '20 a' } },
    { wrote: '2P', is: '2 pole', facts: { poles: '2 pole' } },
    { wrote: '240V', is: '240 volt', facts: { voltage: '240v' } },
    { wrote: 'bolt-on', is: 'mounting', facts: { mounting: 'bolt_on' } },
    { wrote: 'brkr', is: 'circuit breaker', facts: { product: 'breaker' } },
  ],
  stops: [
    { wrote: '40 ea 3/4 emt couplings, steel', says: 'Which fitting style: set screw or compression?', why: 'Compression couplings can be raintight. Set screw couplings are for dry places.' },
    { wrote: '500 ft #12 thhn black', says: 'Which stranding: stranded or solid?', why: 'Both are on the shelf in the same size and color.' },
    { wrote: '20 amp 2 pole breaker', says: 'Which mounting: plug in or bolt on?', why: 'A bolt-on breaker does not go into a panel made for plug-in ones.' },
  ],
  sameAs: [
    { buyer: '12-2 romex w/ ground 250 ft', list: 'NM-B Cable 12/2 with Ground Copper 250 ft' },
    { buyer: '#12 thhn str black', list: '12 AWG THHN STR CU BLK' },
    { buyer: '3/4 emt comp connector steel', list: '3/4 EMT CONN COMP STL' },
  ],
  test: {
    title: '240 lines, none filled in wrong',
    text: 'We made up an electrical supplier and emailed it 240 lines, with the usual abbreviations of the trade. 144 named exactly one item, and all 144 were filled in right. The other 96 left something out or asked for an item that is not carried, and all of them were left for a person.',
    limits: 'The supplier and the lines were invented. Real shorthand is harder: of 150 lines from public purchase records, kept aside while we improved it, 26 were filled in, none of them wrong by our own check, and 124 were left for a person. In a pilot you see the score on your own old requests first.',
  },
  not: 'It does not lay out panels or check a list against the electrical code, and it does not decide whether one brand of breaker may go in another’s panel. That stays with your people.',
};
