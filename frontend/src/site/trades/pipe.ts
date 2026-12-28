import { compilePack } from '@cd/vertical-packs/rules';
import rules from '@cd/vertical-packs/pvf/pack.yaml';
import type { ShelfItem, Trade } from './trade';

const shelf: ShelfItem[] = [
  { sku: 'MI-EL90-075-G', name: '3/4" 90 Degree Elbow Galvanized Malleable Iron Class 150', price: '1.72' },
  { sku: 'MI-EL90-075-B', name: '3/4" 90 Degree Elbow Black Malleable Iron Class 150', price: '1.32' },
  { sku: 'MI-EL90-100-B', name: '1" 90 Degree Elbow Black Malleable Iron Class 150', price: '2.10' },
  { sku: 'MI-TEE-100-B', name: '1" Tee Black Malleable Iron Class 150', price: '2.85' },
  { sku: 'NIP-100-4-B', name: '1" x 4" Black Steel Nipple', price: '2.40' },
  { sku: 'P-200-40-W', name: '2" Carbon Steel Pipe Sch 40 A53 ERW Beveled 21 ft', price: '132.00' },
  { sku: 'P-200-80-S', name: '2" Carbon Steel Pipe Sch 80 A106 Seamless Beveled 21 ft', price: '214.00' },
  { sku: 'P-200-40-PVC', name: '2" PVC Pipe Sch 40 Plain End 20 ft', price: '31.00' },
  { sku: 'F-WN-300-150', name: '3" Weld Neck Flange Class 150 Raised Face A105 Carbon Steel', price: '44.00' },
  { sku: 'F-SO-300-150', name: '3" Slip On Flange Class 150 Raised Face A105 Carbon Steel', price: '36.00' },
  { sku: 'F-SO-300-300', name: '3" Slip On Flange Class 300 Raised Face A105 Carbon Steel', price: '58.00' },
  { sku: 'V-GT-300-150', name: '3" Gate Valve OS&Y Class 150 Flanged Carbon Steel', price: '540.00' },
  { sku: 'V-BL-100-T', name: '1" Ball Valve Brass Full Port 600 WOG Threaded', price: '14.50' },
  { sku: 'V-BL-100-S', name: '1" Ball Valve Brass Full Port 600 WOG Solder', price: '15.20' },
  { sku: 'CU-EL90-075', name: '3/4" Copper 90 Degree Elbow Solder', price: '1.95' },
  { sku: 'CU-L-075', name: '3/4" Copper Tube Type L Hard 20 ft', price: '56.00' },
];

const sample = `Hi, please quote for the boiler room:
12 ea 3/4 in galv malleable 90 ell 150#
6 ea 1" brass ball valve full port
4 ea 3" 150# RF slip on flange a105
5 ea 3" 150# RTJ weld neck flange`;

export const pipe: Trade = {
  path: '/pipe-valves-fittings',
  name: 'pipe, valves and fittings',
  title: 'Quote pipe, valves and fittings from the buyer’s email',
  lead: 'Counterdesk reads size, schedule, class, material and ends the way your counter does, finds the item in your catalog, and asks when the buyer left one of them out.',
  pack: compilePack(rules),
  shelf,
  sample,
  anatomy: [
    { wrote: '4', is: 'quantity' },
    { wrote: '3"', is: 'size', facts: { nominal_size: 'nps 3' } },
    { wrote: '150#', is: 'class 150', facts: { pressure_class: 'class 150' } },
    { wrote: 'RF', is: 'raised face', facts: { face: 'raised_face' } },
    { wrote: 'SO flg', is: 'slip on flange', facts: { product: 'flange', flange_type: 'slip_on' } },
    { wrote: 'A105', is: 'carbon steel', facts: { spec: 'a105', material: 'carbon_steel' } },
  ],
  stops: [
    { wrote: '6 ea 1" brass ball valve full port', says: 'Which ends: threaded or solder?', why: 'Both are on the shelf, and only one of them fits the pipe that is there.' },
    { wrote: '5 ea 3" slip on flange RF a105', says: 'Which pressure class: class 150 or class 300?', why: 'The bolt circles differ, so the wrong class will not bolt up.' },
    { wrote: '8 ea 3/4 malleable 90 ell 150#', says: 'Which finish: galvanized or black?', why: 'Black is usual for gas, galvanized for water.' },
  ],
  sameAs: [
    { buyer: '3/4 in galv malleable 90 ell 150#', list: 'ELL 90 3/4 IN GALV MI 150#' },
    { buyer: '2" pipe sch40 a53 smls beveled 21 ft', list: 'PIPE CS 2 IN SCH 40 A53 SMLS BE 21 FT' },
    { buyer: '3/4 copper 90 sweat', list: '3/4" Copper 90 Degree Elbow Solder' },
  ],
  test: {
    title: '240 lines, none filled in wrong',
    text: 'We made up a pipe supplier and emailed it 240 lines, with the usual abbreviations of the trade. 144 named exactly one item, and all 144 were filled in right. The other 96 left something out or asked for an item that is not carried, and all of them were left for a person.',
    limits: 'The supplier and the lines were invented. Real shorthand is harder: of 150 lines from public purchase records, kept aside while we improved it, 30 were filled in, none of them wrong by our own check, and 120 were left for a person. In a pilot you see the score on your own old requests first.',
  },
  not: 'It does not take off quantities from piping drawings, and it does not judge whether a valve suits the service. It reads the list the buyer sends.',
  photo: { name: 'shelves', width: 880, height: 1099, widths: [560, 880], alt: 'Shelves of galvanized pipe fittings in a parts room' },
};
