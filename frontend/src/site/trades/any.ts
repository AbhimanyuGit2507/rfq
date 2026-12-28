import { compilePack } from '@cd/vertical-packs/rules';
import rules from '@cd/vertical-packs/general/pack.yaml';
import type { Example } from './trade';

const pack = compilePack(rules);

/** Suppliers of goods that no rules were written for. Items and prices are made up. */
const facility: Example = {
  name: 'facility supplies',
  pack,
  pairs: [{ buyer: 'can liners', item: 'Trash Liner' }, { buyer: 'blk', item: 'Black' }, { buyer: 'bath tissue', item: 'Toilet Paper' }],
  shelf: [
    { sku: 'LNR-55-15-BK', name: 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case', price: '38.50' },
    { sku: 'LNR-55-15-CL', name: 'Trash Liner 55 Gallon 1.5 Mil Clear 100/Case', price: '37.90' },
    { sku: 'LNR-33-12-BK', name: 'Trash Liner 33 Gallon 1.2 Mil Black 150/Case', price: '31.20' },
    { sku: 'GLV-NT-5-L', name: 'Nitrile Gloves 5 Mil Powder Free Blue Large 100/Box', price: '11.90' },
    { sku: 'GLV-NT-5-XL', name: 'Nitrile Gloves 5 Mil Powder Free Blue X-Large 100/Box', price: '11.90' },
    { sku: 'TP-2PLY-96', name: 'Toilet Paper 2-Ply 96 Rolls/Case', price: '54.00' },
    { sku: 'TWL-MF-GRN', name: 'Multifold Paper Towel Green 4000/Case', price: '29.75' },
    { sku: 'CLN-GLS-32', name: 'Glass Cleaner 32 oz Spray Bottle', price: '3.85' },
    { sku: 'MOP-24-BL', name: 'Microfiber Mop Pad 24 in Blue', price: '6.40' },
    { sku: 'FLT-2025-8', name: 'Air Filter 20 x 25 x 1 MERV 8 Pleated', price: '4.80' },
  ],
  sample: `Hi, please quote for our building:
20 cases trash liners 55 gal 1.5 mil blk
10 cases can liners 33 gal 1.2 mil black
12 ea air filter 20x25x1 MERV 8 pleated
6 ea glass cleaner 1 gallon`,
};

const food: Example = {
  name: 'food service',
  pack,
  pairs: [{ buyer: 'to-go boxes', item: 'Takeout Container' }, { buyer: 'wht', item: 'White' }, { buyer: 'AP', item: 'All Purpose' }],
  shelf: [
    { sku: 'FLR-AP-50', name: 'Flour All Purpose 50 lb Bag', price: '21.40' },
    { sku: 'FLR-HG-50', name: 'Flour High Gluten 50 lb Bag', price: '24.10' },
    { sku: 'CUP-HOT-12', name: 'Paper Hot Cup 12 oz White 1000/Case', price: '62.00' },
    { sku: 'CUP-HOT-16', name: 'Paper Hot Cup 16 oz White 1000/Case', price: '74.50' },
    { sku: 'LID-HOT-1216', name: 'Hot Cup Lid Fits 12-16 oz Black 1000/Case', price: '38.00' },
    { sku: 'BOX-993', name: 'Takeout Container 9 x 9 x 3 Hinged White 150/Case', price: '33.60' },
    { sku: 'BOX-663', name: 'Takeout Container 6 x 6 x 3 Hinged White 500/Case', price: '58.20' },
    { sku: 'PAN-FULL-4', name: 'Steam Table Pan Full Size 4 in Deep Stainless', price: '19.80' },
    { sku: 'TOM-10-6', name: 'Diced Tomatoes #10 Can 6/Case', price: '41.30' },
    { sku: 'NAP-DIN-2P', name: 'Dinner Napkin 2-Ply White 3000/Case', price: '49.90' },
  ],
  sample: `Morning! For the new location we need
4 bags flour, high gluten, 50 lb
6 cases to-go boxes 9x9x3 hinged white
3 cases paper hot cups 16 oz wht
2 cases paper hot cup 20 oz white`,
};

const medical: Example = {
  name: 'medical supplies',
  pack,
  pairs: [{ buyer: 'sharps bin', item: 'Sharps Container' }, { buyer: 'strl', item: 'Sterile' }, { buyer: 'gauze sponge', item: 'Gauze Pad' }, { buyer: 'BP', item: 'Blood Pressure' }],
  shelf: [
    { sku: 'SYR-3-LL', name: 'Syringe 3 mL Luer Lock Sterile 100/Box', price: '12.60' },
    { sku: 'SYR-10-LL', name: 'Syringe 10 mL Luer Lock Sterile 100/Box', price: '17.90' },
    { sku: 'SYR-10-LS', name: 'Syringe 10 mL Luer Slip Sterile 100/Box', price: '16.80' },
    { sku: 'GZ-44-ST', name: 'Gauze Pad 4 x 4 in 12-Ply Sterile 100/Box', price: '9.40' },
    { sku: 'GZ-44-NS', name: 'Gauze Pad 4 x 4 in 12-Ply Non-Sterile 200/Pack', price: '6.10' },
    { sku: 'SHP-5Q', name: 'Sharps Container 5 Quart Red', price: '6.95' },
    { sku: 'SHP-1G', name: 'Sharps Container 1 Gallon Red', price: '6.20' },
    { sku: 'BPC-ADL', name: 'Blood Pressure Cuff Adult Reusable', price: '23.00' },
    { sku: 'MSK-L3', name: 'Face Mask Level 3 Ear Loop Blue 50/Box', price: '8.75' },
    { sku: 'WIP-ALC', name: 'Alcohol Prep Pad Medium Sterile 200/Box', price: '3.10' },
  ],
  sample: `Hello, clinic restock please:
5 boxes gauze pads 4x4 12 ply strl
10 ea sharps bin 5 qt red
4 boxes syringe 10 ml luer lock sterile
2 boxes syringe 20 ml luer lock sterile`,
};

export const ANY = [facility, food, medical] as const;

/** A buyer's line, the item it means, and the words the AI has to pair. `asks` is what only a person can confirm. */
export const LIKE_THIS = [
  { wrote: 'can liners 55 gal 1.5 mil black', item: 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case', pairs: [{ buyer: 'can liners', item: 'Trash Liner' }], asks: true },
  { wrote: '3 inch yellow caution tape', item: '3 YLLW CAUTION TAPE 1000FT', pairs: [{ buyer: 'yellow', item: 'YLLW' }], asks: false },
  { wrote: '250 mL round FEP bottles with caps', item: 'BOTTLE RND FEP 250ML W/CAP', pairs: [{ buyer: 'round', item: 'RND' }], asks: false },
  { wrote: 'MERV-8 filter 20x25x1', item: '20X25X1 MERV 8 FLTR', pairs: [{ buyer: 'filter', item: 'FLTR' }], asks: false },
] as const;

/** What stops a line, whichever goods they are. */
export const STOPPED = [
  { wrote: 'syringe 10 ml sterile', says: 'Two items fit', why: 'You carry it with a luer lock and with a luer slip, and the buyer did not say.' },
  { wrote: 'red trash liners 55 gal 1.5 mil', says: 'The item does not say “red”', why: 'You have it in black and in clear. The AI may not call black red.' },
  { wrote: 'glass cleaner 1 gallon', says: 'Not in the item list', why: 'The nearest one is a 32 oz bottle.' },
] as const;
