import { describe, expect, it } from 'vitest';
import { decodeText, parseCsvLines } from './csv.js';

describe('parseCsvLines', () => {
  it('reads what a spreadsheet writes', () => {
    expect(parseCsvLines('a,b\r\n"1/2"" bolt, zinc","two\nlines"\n\n x , y \n')).toEqual([['a', 'b'], ['1/2" bolt, zinc', 'two\nlines'], ['x', 'y']]);
  });
  it('takes an inch mark for an inch mark', () => {
    expect(parseCsvLines('sku,name,uom\nA,BOLT 1/2" X 2,EA\nB,NUT 1/2",EA\nC,"PIPE 1/2" X 10",FT\nD,ROD,EA')).toEqual([
      ['sku', 'name', 'uom'], ['A', 'BOLT 1/2" X 2', 'EA'], ['B', 'NUT 1/2"', 'EA'], ['C', 'PIPE 1/2" X 10', 'FT'], ['D', 'ROD', 'EA'],
    ]);
  });
  it('does not lose the rest of the file to a quote that is never closed', () => {
    expect(parseCsvLines('sku,name\nA,"ROD\nB,NUT\nC,PIN')).toEqual([['sku', 'name'], ['A', '"ROD'], ['B', 'NUT'], ['C', 'PIN']]);
  });
  it('reads files with tabs, semicolons and bars between the columns', () => {
    for (const d of ['\t', ';', '|']) expect(parseCsvLines(`sku${d}name\nA${d}BOLT, ZINC\nB${d}NUT`)).toEqual([['sku', 'name'], ['A', 'BOLT, ZINC'], ['B', 'NUT']]);
  });
});

describe('decodeText', () => {
  it('reads files saved by Excel in any of its ways', () => {
    expect(decodeText(Buffer.from('\ufeffsku,½ bolt'))).toBe('sku,½ bolt');
    expect(decodeText(Buffer.from('sku,½ bolt', 'latin1'))).toBe('sku,½ bolt');
    expect(decodeText(Buffer.from('\ufeffsku\t½ bolt', 'utf16le'))).toBe('sku\t½ bolt');
  });
});
