import { compilePack } from '@cd/vertical-packs/rules';
import rules from '@cd/vertical-packs/fasteners/pack.yaml';
import type { ShelfItem, Trade } from './trade';

const shelf: ShelfItem[] = [
  { sku: 'HCS-38-150-G8', name: 'Hex Cap Screw 3/8-16 x 1-1/2 Grade 8 Zinc', price: '0.41' },
  { sku: 'HCS-38-150-G5', name: 'Hex Cap Screw 3/8-16 x 1-1/2 Grade 5 Zinc', price: '0.24' },
  { sku: 'HCS-38-200-G8', name: 'Hex Cap Screw 3/8-16 x 2 Grade 8 Zinc', price: '0.52' },
  { sku: 'HCS-14-100-304', name: 'Hex Cap Screw 1/4-20 x 1 304 Stainless', price: '0.19' },
  { sku: 'HCS-14-100-316', name: 'Hex Cap Screw 1/4-20 x 1 316 Stainless', price: '0.33' },
  { sku: 'HCS-12-200-304', name: 'Hex Cap Screw 1/2-13 x 2 304 Stainless', price: '0.88' },
  { sku: 'HCS-12-200-316', name: 'Hex Cap Screw 1/2-13 x 2 316 Stainless', price: '1.42' },
  { sku: 'SHCS-M8-30', name: 'Socket Head Cap Screw M8-1.25 x 30 Class 12.9', price: '0.36' },
  { sku: 'SHCS-M8-40', name: 'Socket Head Cap Screw M8-1.25 x 40 Class 12.9', price: '0.43' },
  { sku: 'FW-38-Z', name: 'Flat Washer 3/8 Zinc', price: '0.04' },
  { sku: 'FW-12-Z', name: 'Flat Washer 1/2 Zinc', price: '0.07' },
  { sku: 'LW-38-Z', name: 'Lock Washer 3/8 Zinc', price: '0.05' },
  { sku: 'LN-38-16-NY', name: 'Nylon Insert Lock Nut 3/8-16 Zinc', price: '0.08' },
  { sku: 'HN-38-16-Z', name: 'Hex Nut 3/8-16 Zinc', price: '0.05' },
  { sku: 'HN-12-13-Z', name: 'Hex Nut 1/2-13 Zinc', price: '0.09' },
  { sku: 'LAG-38-300-Z', name: 'Lag Screw 3/8 x 3 Zinc', price: '0.47' },
  { sku: 'TR-12-13-36', name: 'Threaded Rod 1/2-13 x 36 Zinc', price: '4.10' },
];


const sample = `Hi, can you quote these for Friday?
100 ea 3/8-16 x 1-1/2 hex cap screw grade 8
20 ea 1/4-20 x 1 ss hex bolt
100 nylock nuts 3/8-16
50 pcs M8-1.25 x 35 socket head cap screw`;


export const fasteners: Trade = {
  path: '/fasteners',
  name: 'fasteners',
  title: 'Quote fasteners without looking up every bolt',
  lead: 'Counterdesk reads thread, length, grade, material and finish from the buyer’s email, finds the item in your catalog, and asks when two of your items fit.',
  pack: compilePack(rules),
  shelf,
  sample,
  anatomy: [
    { wrote: '500', is: 'quantity' },
    { wrote: '3/8-16', is: 'thread', facts: { diameter: 0.375, thread_pitch: '16 tpi' } },
    { wrote: 'x' },
    { wrote: '1-1/2', is: 'length', facts: { length: 1.5 } },
    { wrote: 'HHCS', is: 'hex cap screw', facts: { product: 'bolt', head: 'hex' } },
    { wrote: 'gr 8', is: 'grade 8', facts: { grade: 'grade_8' } },
    { wrote: 'YZ', is: 'yellow zinc', facts: { finish: 'zinc_yellow' } },
  ],
  stops: [
    { wrote: '3/8-16 x 1-1/2 hex bolts', says: 'Which grade: grade 8 or grade 5?', why: 'Both are on the shelf, and the buyer did not say.' },
    { wrote: '500 3/8 washers', says: 'Which product: flat washer or lock washer?', why: 'The size fits both.' },
    { wrote: '20 ea 1/4-20 x 1 ss hex bolt', says: 'Which material: stainless 304 or stainless 316?', why: '“ss” is either one, and only one of them lasts in salt water.' },
  ],
  sameAs: [
    { buyer: '3/8-16 x 1-1/2 hex bolt gr8 zinc', list: 'HCS 3/8-16X1-1/2 GR 8 ZP' },
    { buyer: '1/2-13 nylock, zinc', list: 'Nylon Insert Lock Nut 1/2-13 Zinc' },
    { buyer: 'M8-1.25 x 30 allen bolt 12.9', list: 'SHCS M8-1.25 X 30 CL12.9' },
  ],
  test: {
    title: '360 lines, none filled in wrong',
    text: 'We made up a fastener company, put its items, customers and prices into Odoo, and sent it 60 requests with 360 lines. 285 were filled in, all of them right. 75 were left for a person: 68 were unclear on purpose, 7 it could have known.',
    limits: 'The company was invented and the requests were plain lists. Real shorthand is harder: of 150 lines from public purchase records, kept aside while we improved it, 54 were filled in, none of them wrong by our own check, and 96 were left for a person. In a pilot you see the score on your own old requests first.',
  },
  not: 'It does not read drawings, and it does not turn one maker’s part number into another’s unless that pairing is in your cross-references.',
  photo: { name: 'bins', width: 960, height: 640, alt: 'Compartments of zinc screws, sorted by type and length' },
};
