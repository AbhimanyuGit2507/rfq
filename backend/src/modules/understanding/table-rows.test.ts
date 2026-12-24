import { describe, expect, it } from 'vitest';
import { groupHeading, sameRow } from './table-rows.js';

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
