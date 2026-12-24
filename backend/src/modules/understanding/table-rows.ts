/** In the documents of a tender, "All pipe shall be shipped with end caps" is a rule about the goods and not an item. */
const REQUIREMENT = /\b(?:shall|must|(?:is|are) (?:to be|required to)|will be (?:required|responsible|rejected)|in accordance with)\b/i;

export function isRequirement(line: { rawText: string; qty: string | null }): boolean {
  return line.qty === null && REQUIREMENT.test(line.rawText);
}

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

const asHeading = (text: string): string => {
  const heading = text.replace(CONTINUED, '').replace(NUMBERING, '').trim();
  return SORTS_ONLY.test(heading) ? '' : heading;
};
const oneLine = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

const GROUP_COLUMN = /^(?:product |item )?(?:group|category|section|family|heading)(?: name| description)?$/i;

/** The heading that stands in a column of its own beside the items. */
export function sideHeading(row: readonly string[], headers: readonly string[], cols: Columns): string {
  const taken = [cols.description, cols.partNumber, cols.customerPartNumber, cols.qty];
  const col = headers.findIndex((h, i) => GROUP_COLUMN.test(oneLine(h)) && !taken.includes(i));
  const text = oneLine(row[col]);
  return /[a-z]{3}/i.test(text) ? asHeading(text) : '';
}

/** "1, Pipe" above "1a, 4 inch pipe": the first row only names the ones below it. */
function numbersTheNext(row: readonly string[], next: readonly string[] | undefined, qty: number): string | null {
  if (!next || oneLine(next[qty]) === '') return null;
  const filled = row.map((c, i) => [i, oneLine(c)] as const).filter(([, c]) => c !== '');
  const number = filled.find(([, c]) => /^\d{1,3}\.?$/.test(c));
  const name = filled.find(([i, c]) => i !== qty && /[a-z]{3}/i.test(c))?.[1];
  if (filled.length !== 2 || !number || number[0] === qty || !name) return null;
  const own = number[1].replace('.', '');
  const below = oneLine(next[number[0]]);
  return below.startsWith(own) && /^(?:[.-]?[a-z]\b|[.-]\d)/i.test(below.slice(own.length)) ? name : null;
}

/**
 * The heading a row holds for the items below it, '' for a heading that says nothing about them,
 * or null where the row may be an item. In doubt it is an item: a line too many is seen, a lost one is not.
 */
export function groupHeading(row: readonly string[], cols: Columns, next?: readonly string[]): string | null {
  if (cols.qty === null) return null;
  const numbered = numbersTheNext(row, next, cols.qty);
  if (numbered !== null) return asHeading(numbered);
  const filled = row.map(oneLine).filter(Boolean);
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
  return asHeading(text);
}
