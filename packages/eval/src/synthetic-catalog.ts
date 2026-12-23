/**
 * A made-up fastener catalog: the same few products in every nearby size, grade and material, named
 * the uneven way ERP item lists are. Nearly every item has neighbours one attribute away, which is
 * where matching goes wrong. It is not customer data and says nothing about a real catalog's mix.
 */
const INCH = [
  ['025', '1/4-20'],
  ['031', '5/16-18'],
  ['038', '3/8-16'],
  ['050', '1/2-13'],
  ['063', '5/8-11'],
] as const;
const INCH_LENGTHS = [
  ['075', '3/4'],
  ['100', '1'],
  ['150', '1-1/2'],
  ['200', '2'],
  ['250', '2-1/2'],
  ['300', '3'],
] as const;
const FINISHES = [
  ['G5Z', ['Grade 5 Zinc Plated', 'GR5 ZP', 'GR 5 ZINC']],
  ['G8Y', ['Grade 8 Yellow Zinc', 'GR8 YZ', 'GR 8 YELLOW ZINC']],
  ['304', ['304 Stainless Steel', '304 SS', '18-8 SS']],
  ['316', ['316 Stainless Steel', '316 SS', '316SS']],
] as const;
const METRIC = [
  ['M6', '1'],
  ['M8', '1.25'],
  ['M10', '1.5'],
  ['M12', '1.75'],
] as const;
const METRIC_LENGTHS = ['16', '20', '30', '40', '50'];
const METRIC_FINISHES = [
  ['129', ['Class 12.9 Black Oxide', '12.9 BLK OX', 'CL 12.9 BLACK OXIDE']],
  ['A2', ['A2-70 Stainless', '304 SS', 'A2 SS']],
  ['A4', ['A4-80 Stainless', '316 SS', 'A4 SS']],
] as const;

export function syntheticCatalogCsv(): string {
  const rows: string[] = ['sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost'];
  let n = 0;
  const add = (sku: string, names: string[]) => {
    const name = names[n % names.length]!;
    const cost = (0.05 + (n % 37) * 0.03).toFixed(4);
    const list = (Number(cost) * 1.8).toFixed(4);
    rows.push([sku, `MF${10000 + n}`, `"${name.replaceAll('"', '""')}"`, 'fasteners', 'EA', 'BX', '50', list, cost].join(','));
    n++;
  };
  for (const [dCode, size] of INCH) {
    for (const [fCode, words] of FINISHES) {
      for (const [lCode, len] of INCH_LENGTHS) {
        add(`HCS-${dCode}-${lCode}-${fCode}`, [
          `Hex Cap Screw ${size.replace('-', '"-')} x ${len}" ${words[0]}`,
          `HCS ${size}X${len} ${words[1]}`,
          `BOLT HEX ${size} X ${len} ${words[2]}`,
        ]);
      }
      add(`HN-${dCode}-${fCode}`, [`Hex Nut ${size} ${words[0]}`, `NUT HEX ${size} ${words[1]}`]);
      add(`FW-${dCode}-${fCode}`, [`Flat Washer ${size.split('-')[0]}" ${words[0]}`, `WASHER FLAT ${size.split('-')[0]} ${words[2]}`]);
    }
  }
  for (const [d, pitch] of METRIC) {
    for (const [fCode, words] of METRIC_FINISHES) {
      for (const len of METRIC_LENGTHS) {
        add(`SHCS-${d}-${len}-${fCode}`, [
          `Socket Head Cap Screw ${d}x${pitch}x${len} ${words[0]}`,
          `SHCS ${d}-${pitch} X ${len}MM ${words[1]}`,
          `SCREW SOC HD CAP ${d} X ${len} ${words[2]}`,
        ]);
      }
    }
  }
  // The same bolt from two makers, and an item whose name leaves out its grade.
  add('HCS-050-200-G5Z-DOM', ['Hex Cap Screw 1/2"-13 x 2" Grade 5 Zinc Plated Domestic']);
  add('HCS-075-300', ['Hex Cap Screw 3/4"-10 x 3"']);
  return rows.join('\n');
}
