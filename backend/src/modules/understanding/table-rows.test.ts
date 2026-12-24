import { describe, expect, it } from 'vitest';
import { groupHeading, isOutside, isRequirement, numberOf, repeatsHeadings, sameRow, sideHeading } from './table-rows.js';

const cols = { description: 1, partNumber: 0, customerPartNumber: null, qty: 2 };

describe('groupHeading', () => {
  it.each([
    [['GROUP 3: REDUCING TEES', '', ''], 'REDUCING TEES'],
    [["B: Grade 8 Cap Screws, SAE, Plated (cont'd)", '', ''], 'Grade 8 Cap Screws, SAE, Plated'],
    [['', 'Anchoring tees', ''], 'Anchoring tees'],
    // A merged heading in a spreadsheet has its text in every cell
    [['Copper elbows', 'Copper elbows', 'Copper elbows'], 'Copper elbows'],
  ])('reads %j as a heading', (row, heading) => {
    expect(groupHeading(row, cols)).toBe(heading);
  });

  it.each([
    [['HB-100', 'Hex bolt', '10']],
    [['HB-100', '', '']], // a part number and nothing else is an item
    [['', '3/8 flat washer zinc', '']], // may be an item without a quantity
    [['', '', '10']],
    [['', '', '']],
  ])('leaves %j as an item or nothing', (row) => {
    expect(groupHeading(row, cols)).toBeNull();
  });

  it('gives no heading where the table has no quantity column to tell by', () => {
    expect(groupHeading(['', 'Hex bolt', ''], { ...cols, qty: null })).toBeNull();
  });

  it('drops words that name no product', () => {
    expect(groupHeading(['', 'Plumbing supplies', ''], cols)).toBe('');
  });
});

it('sees column headings printed again', () => {
  expect(sameRow(['Item ', 'QTY'], ['item', 'Qty'])).toBe(true);
  expect(sameRow(['Item', 'Qty'], ['Bolt', '4'])).toBe(false);
});

it('sees the second line of a heading that is two lines high', () => {
  const headers = ['Item', 'Name', 'Estimated\nQuantity', 'Unit', 'Unit price in figures', ''];
  const map = { ...cols, description: 1, partNumber: null, qty: 2 };
  expect(repeatsHeadings(['Item', 'Name', 'Estimated Quantity', 'Unit', 'Year 1', 'Year 2'], headers, map)).toBe(true);
  expect(repeatsHeadings(['', '', '', '', 'Year 1', 'Year 2'], headers, map)).toBe(false);
  // One word in common is not enough: this line asks for an item called "Name".
  expect(repeatsHeadings(['4', 'Name', '12', 'each', '', ''], headers, map)).toBe(false);
  expect(repeatsHeadings(['', '', ''], ['', '', ''], { ...map, description: 0 })).toBe(false);
});

describe('numbered headings', () => {
  const list = { ...cols, description: 1, partNumber: null };
  it.each([
    [['1', 'Ductile Iron Pipe', ''], ['1a', '4" Ductile Iron Pipe', '100']],
    [['2.', 'Brass Fittings', ''], ['2.1', '1" elbow', '4']],
    [['3', 'Restraints', ''], ['3-b', '4" MJ', '4']],
  ])('%j is a heading above %j', (row, next) => {
    expect(groupHeading(row, list, next)).toBe(row[1]);
  });
  it.each([
    [['1', 'Pipe wrench', ''], ['2', 'Hammer', '4']], // an item whose quantity was left out
    [['1', 'Pipe wrench', '3'], ['1a', 'Hammer', '4']],
    [['1', 'Pipe wrench', ''], ['11', 'Hammer', '4']],
    [['1', 'Pipe wrench', ''], undefined],
  ])('%j above %j may be an item', (row, next) => {
    expect(groupHeading(row, list, next)).toBeNull();
  });
});

describe('where a numbered heading ends', () => {
  const under = numberOf(['4', 'Flexible connectors', ''], ['4a', '4" connector', '2'], 2);
  it.each([
    [['4b', '6" connector', '2'], false],
    [['', '8" connector', '2'], false],
    [['5', 'Detection tape', '5000'], true],
    [['4', 'Marker post', '5'], true],
    [['41', 'Marker post', '5'], true],
  ])('%j is outside: %s', (row, outside) => {
    expect(isOutside(row, under)).toBe(outside);
  });
  it('never ends a heading without a number that way', () => {
    expect(isOutside(['5', 'Detection tape', '5000'], numberOf(['', 'Tees', ''], ['1', '4"', '2'], 2))).toBe(false);
  });
});

describe('sideHeading', () => {
  const headers = ['GROUP', 'Code', 'Description', 'Qty'];
  const map = { ...cols, description: 2, partNumber: 1, qty: 3 };
  it('reads the heading that stands beside the items', () => {
    expect(sideHeading(['GROUP 1\nTEES, WITH GLANDS', '3096-001', '6" x 4" MJ', '5'], headers, map)).toBe('TEES, WITH GLANDS');
  });
  it('leaves out one that names no product, a bare number and a column that has another meaning', () => {
    expect(sideHeading(['Plumbing supplies', '', '6" x 4"', '5'], headers, map)).toBe('');
    expect(sideHeading(['3', '', '6" x 4"', '5'], headers, map)).toBe('');
    expect(sideHeading(['TEES', '', '', '5'], headers, { ...map, description: 0 })).toBe('');
    expect(sideHeading(['Ship to yard', '', '6" x 4"', '5'], ['Remarks', 'Code', 'Description', 'Qty'], map)).toBe('');
  });
});

describe('isRequirement', () => {
  const line = (rawText: string, qty: string | null = null) => ({ rawText, qty });
  it('knows a rule about the goods from a request for them', () => {
    expect(isRequirement(line('All polyethylene pipe shall be shipped with end caps installed'))).toBe(true);
    expect(isRequirement(line('2" IPS The electrofusion coupling shall be Ridge P/N 128028'))).toBe(true);
    expect(isRequirement(line('Bolts must conform to ASTM A325'))).toBe(true);
    expect(isRequirement(line('2" brass ball valve'))).toBe(false);
    expect(isRequirement(line('20 valves, body shall be brass', '20'))).toBe(false);
  });
});
