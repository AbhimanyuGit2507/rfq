/** What each field of an item list is called in the files people bring, the surest names first. */
const NAMES: Array<[field: string, names: RegExp[]]> = [
  ['mpn', [/\bmpn\b/, /\b(mfr|mfg|manufacturers?)\b.*\b(part|item|no|number|sku)\b/]],
  ['upc', [/\b(upc|gtin|ean|barcode|bar code)\b/]],
  [
    'sku',
    [
      /^sku$/,
      /^(item|part|product|stock|material|catalog)( (no|number|code))?$/,
      /^internal ref/,
      /^(?!.*\b(vendor|supplier|customer|mfr|mfg|manufacturers?)\b).*(\bsku\b|\b(part|item|product)\b.*\b(no|number|code)\b)/,
    ],
  ],
  ['erp_item_id', [/^(erp|internal|external|item|list)( item)? id$/]],
  ['uom_2', [/\buom 2\b/, /\bpack.*uom\b/]],
  ['factor_2', [/\bfactor 2\b/, /\bpack.*(qty|quantity|size)\b/, /\b(qty|quantity|units) per (pack|box|case)\b/]],
  ['name', [/^(name|title)$/, /^(item|product|display) (name|title)$/, /^((item|product|sales|short) )?desc(ription)?$/, /^(?!.*\b(purchase|long|vendor)\b).*\b(title|desc(ription)?)\b/]],
  ['description', [/\b(long|extended|full|detailed?)\b.*\bdesc/, /^(sales )?desc(ription)?$/]],
  ['base_uom', [/^((base|sales|selling|stock) )?(uom|u m|um|units?|units? of measure)$/, /\buom\b(?! 2)|\bunits? of meas/]],
  ['standard_cost', [/^((std|standard|unit|average|avg) )?cost$/, /\bcost\b/]],
  ['list_price', [/^(list|sales|selling|sell|unit|base) price$/, /^price$/, /^(?!.*\b(cost|purchase|vendor|last)\b).*\bprice\b/]],
  ['qty_available', [/\bavail/, /\bon hand\b/, /\bfree to use\b/, /^(qoh|qty|quantity|(in )?stock( (qty|quantity))?)$/]],
  ['category', [/\bcategory\b/, /^(cat|(product|item) (group|line|class))$/]],
  ['brand', [/\bbrand\b/, /^(mfr|mfg|manufacturer)( name)?$/]],
];

const plain = (header: string) =>
  header
    .toLowerCase()
    .replace(/#/g, ' no ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** The column to use for each field. A person checks this before anything is imported. */
export function guessColumns(headers: string[]): Record<string, string | null> {
  const left = headers.map((header) => ({ header, text: plain(header) }));
  const out: Record<string, string | null> = {};
  for (const [field, names] of NAMES) {
    const at = names.map((re) => left.findIndex((h) => re.test(h.text))).find((i) => i >= 0);
    out[field] = at === undefined ? null : left.splice(at, 1)[0]!.header;
  }
  // Often one number is both: what the file calls the item, and what the ERP knows it by.
  out.sku ??= out.erp_item_id ?? null;
  out.erp_item_id ??= out.sku;
  return out;
}
