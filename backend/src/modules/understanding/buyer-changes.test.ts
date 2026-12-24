import { describe, expect, it } from 'vitest';
import { askedItem, checkChanges } from './buyer-changes.js';

const LINES = [
  { lineNo: 1, qty: '200', uom: 'EA', item: '1/2-13 x 2 hex bolt' },
  { lineNo: 2, qty: '50', uom: 'BX', item: '3/8 flat washer' },
];
const change = (c: object) => ({ action: 'quantity' as const, lineNo: 1, qty: null, uom: null, text: 'x', partNumber: null, description: null, ...c });
const check = (body: string, ...changes: object[]) => checkChanges(changes.map(change), LINES, body);

describe('askedItem', () => {
  it.each([
    ['Please also add 500 ea 1/2-13 hex nut 316 SS.', '500 ea 1/2-13 hex nut 316 SS.'],
    ['and could you add 75 lock nuts, metric', '75 lock nuts, metric'],
    ['We also need lock nuts, 75 pcs', 'lock nuts, 75 pcs'],
    ['Additional lock nuts', 'Additional lock nuts'],
    ['LN38Z', 'LN38Z'],
  ])('%s', (text, item) => expect(askedItem(text)).toBe(item));
});

describe('checkChanges', () => {
  it('keeps a quantity the buyer wrote, with what it was', () => {
    expect(check('Can you do 1,300 instead of 200?', { qty: '1300', text: '1,300 instead of 200' }).changes).toEqual([
      { action: 'quantity', lineNo: 1, item: '1/2-13 x 2 hex bolt', from: '200 EA', qty: '1300', uom: null, text: '1,300 instead of 200' },
    ]);
  });
  it.each([
    ['a number the buyer did not write', 'Please double the bolts', { qty: '400' }],
    ['part of another number', 'Need them by 13001', { qty: '300' }],
    ['no number', 'A few more bolts please', { qty: null }],
    ['a line the quote does not have', 'Make it 300', { lineNo: 7, qty: '300' }],
    ['no line', 'Make it 300', { lineNo: null, qty: '300' }],
    ['nothing at all', 'Make it 0', { qty: '0' }],
  ])('leaves it to the rep when there is %s', (_, body, c) => {
    expect(check(body, { ...c, text: body })).toEqual({ changes: [], unclear: [body] });
  });
  it('leaves two different quantities for one line to the rep', () => {
    expect(check('300 or 500', { qty: '300', text: 'a' }, { qty: '500', text: 'b' })).toEqual({ changes: [], unclear: ['a', 'b'] });
  });
  it('drops a quantity that is on the quote already', () => {
    expect(check('200 is right', { qty: '200' })).toEqual({ changes: [], unclear: [] });
  });
  it('takes a new unit for the same number', () => {
    expect(check('200 boxes', { qty: '200', uom: 'boxes' }).changes).toMatchObject([{ qty: '200', uom: 'boxes' }]);
  });
  it('keeps items to leave out and to add', () => {
    const { changes } = check('Drop the washers and add 75 lock nuts', { action: 'remove', lineNo: 2, text: 'Drop the washers' }, { action: 'add', lineNo: null, qty: '75', description: 'lock nuts', text: '75 lock nuts' });
    expect(changes).toEqual([
      { action: 'remove', lineNo: 2, item: '3/8 flat washer', from: '50 BX', qty: null, uom: null, text: 'Drop the washers' },
      { action: 'add', lineNo: null, item: 'lock nuts', from: null, qty: '75', uom: null, text: '75 lock nuts', partNumber: null },
    ]);
  });
  it('adds an item without a quantity the buyer did not write', () => {
    expect(check('Also some lock nuts', { action: 'add', lineNo: null, qty: '100', description: 'lock nuts' }).changes).toMatchObject([{ qty: null }]);
  });
});
