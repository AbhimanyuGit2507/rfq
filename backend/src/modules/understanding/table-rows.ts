type Columns = { description: number | null; partNumber: number | null; customerPartNumber: number | null; qty: number | null };

const plain = (row: readonly string[]) => row.map((c) => c.replace(/\s+/g, ' ').trim().toLowerCase());

/** The column headings printed again further down. */
export function sameRow(a: readonly string[], b: readonly string[]): boolean {
  const [x, y] = [plain(a), plain(b)];
  return x.length === y.length && x.some(Boolean) && x.every((c, i) => c === y[i]);
}

const NUMBERING = /^(?:(?:group|section|lot|category|schedule|part)\s+[\w.-]{1,5}\s*[:.)-]*\s*|[A-Z]{1,2}\s*[:.)]\s+)/i;
const CONTINUED = /\s*[([]?\s*(?:cont(?:inue)?['’]?d\.?|continued)\s*[)\]]?\s*$/i;
/** Headings such as "Plumbing supplies" sort the list. They do not describe an item. */
const SORTS_ONLY = /^(?:[\w&,/ -]+\s)?(?:supplies|items|products|materials|miscellaneous|misc\.?|hardware)$/i;

/**
 * The heading a row holds for the items below it, '' for a heading that says nothing about them,
 * or null where the row may be an item. In doubt it is an item: a line too many is seen, a lost one is not.
 */
export function groupHeading(row: readonly string[], cols: Columns): string | null {
  if (cols.qty === null) return null;
  const filled = row.map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const text = filled[0];
  // A merged spreadsheet cell has its text in every column it covers.
  if (!text || filled.some((c) => c !== text) || !/[a-z]{3}/i.test(text)) return null;
  const at = (col: number | null) => col !== null && (row[col] ?? '').trim() !== '';
  const merged = filled.length > 1;
  if (!merged && !NUMBERING.test(text)) {
    if (at(cols.qty)) return null;
    const mayBePartNumber = (at(cols.partNumber) || at(cols.customerPartNumber)) && text.split(' ').length < 3;
    if (mayBePartNumber || (at(cols.description) && /\d/.test(text))) return null;
  }
  const heading = text.replace(CONTINUED, '').replace(NUMBERING, '').trim();
  return SORTS_ONLY.test(heading) ? '' : heading;
}
