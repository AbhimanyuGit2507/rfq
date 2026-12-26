/** What Excel saves as "CSV" is UTF-8, the old Windows letters, or UTF-16, depending on the menu entry chosen. */
export function decodeText(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  const text = new TextDecoder('utf-8').decode(data);
  return text.includes('\ufffd') ? new TextDecoder('windows-1252').decode(data) : text;
}

/** The character that stands most often between the first rows' words, a comma where none does. */
function delimiterOf(raw: string): string {
  const start = raw.split(/\r\n|\r|\n/, 10).join('\n').replace(/"[^"\n]*"/g, '');
  const count = (d: string) => start.split(d).length;
  return [',', '\t', ';', '|'].reduce((best, d) => (count(d) > count(best) ? d : best));
}

/** Rows of a CSV file. A quote mark wraps a cell only where it opens and closes one: elsewhere it is an inch. */
export function parseCsvLines(raw: string): string[][] {
  const delimiter = delimiterOf(raw);
  const isEnd = (ch: string | undefined) => ch === undefined || ch === delimiter || ch === '\n' || ch === '\r';
  const closes = (at: number) => {
    let next = at + 1;
    while (raw[next] === ' ') next++;
    return isEnd(raw[next]);
  };
  const closesInItsRow = (at: number) => {
    for (let i = at + 1; i < raw.length && raw[i] !== '\n' && raw[i] !== '\r'; i++) if (raw[i] === '"' && closes(i)) return true;
    return false;
  };
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  /** Where the cell that is open began, to read it again if its quote never closes. From then on a cell has to close in its row. */
  let opened = 0;
  let careful = false;
  const endRow = () => {
    row.push(field.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
    row = [];
    field = '';
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"' && raw[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"' && closes(i)) {
        inQuotes = false;
      } else {
        field += ch;
      }
      if (inQuotes && i >= raw.length - 1) {
        inQuotes = false;
        field = '';
        careful = true;
        i = opened - 1;
      }
    } else if (ch === '"' && field.trim() === '' && (!careful || closesInItsRow(i))) {
      inQuotes = true;
      opened = i;
      field = '';
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && raw[i + 1] === '\n') i++;
      endRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) endRow();
  return rows;
}
