/** A made-up supplier's shelf for the line checker on the home page. Names are written the way ERP item lists write them. */
export interface ShelfItem {
  sku: string;
  name: string;
  /** Dollars each. Made up. */
  price: string;
}

export const SHELF: ShelfItem[] = [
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

/** What the email holds until the visitor changes it. */
export const SAMPLE = `Hi, can you quote these for Friday?
100 ea 3/8-16 x 1-1/2 hex cap screw grade 8
20 ea 1/4-20 x 1 ss hex bolt
100 nylock nuts 3/8-16
50 pcs M8-1.25 x 35 socket head cap screw`;
