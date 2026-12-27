import { expect, it } from 'vitest';
import { firstName, inMoney, longDate, notSaid } from './buyer-words.js';

it('calls people by their name, and a department by none', () => {
  expect(['Pat Jones', 'Jones, Pat', 'Purchasing Dept', 'pat@buyer.test', '', null].map(firstName)).toEqual(['Pat', 'Pat', null, null, null, null]);
});

it('writes days and amounts the way people do', () => {
  expect(longDate('2027-01-26')).toBe('January 26, 2027');
  expect(longDate('soon')).toBe('soon');
  expect(inMoney('1234.5', 'CAD')).toBe('CA$1,234.50');
  expect(inMoney(null, null)).toBe('$0.00');
});

it('asks a buyer only for what they left open', () => {
  const evidence = [
    { attribute: 'material', state: 'not_stated', reliability: 'high' },
    { attribute: 'finish', state: 'buyer_ambiguous', reliability: 'high' },
    { attribute: 'wording', state: 'not_stated', reliability: 'low' },
    { attribute: 'size', state: 'match', reliability: 'high' },
  ];
  expect(notSaid([{ evidence }])).toBe('the material and finish');
  expect(notSaid([])).toBe('the part number, or a fuller description,');
  expect(notSaid(null)).toBe('the part number, or a fuller description,');
});
