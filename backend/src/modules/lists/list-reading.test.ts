import { describe, expect, it } from 'vitest';
import { fromHeader, guessColumns, readList } from './list-reading.js';

const read = (kind: Parameters<typeof readList>[0], rows: string[][]) => readList(kind, rows, guessColumns(kind, rows[0]!));

describe('a customer list', () => {
  it('finds the columns an ERP export has, and keeps numbers and domains tidy', () => {
    const r = read('customers', [
      ['Cust #', 'Customer Name', 'E-mail', 'Price Level', 'Terms', 'Credit Limit', 'Sales Rep'],
      ['C-1', 'Acme Supply', 'Buyer@Acme.test; ap@acme.test', 'Contractor', 'Net 30', '$5,000.00', 'Dana Ruiz'],
      ['C-2', 'Home Shop', 'shop@gmail.com', '', '', ''],
      ['', 'No number', '', '', '', ''],
      ['C-1', 'Acme again', '', '', '', ''],
      ['C-3', 'Bad limit', '', '', '', 'lots'],
    ]);
    expect(r.records).toEqual([
      { row: 2, number: 'C-1', name: 'Acme Supply', emails: ['buyer@acme.test', 'ap@acme.test'], domains: ['acme.test'], priceLevel: 'Contractor', terms: 'Net 30', creditLimit: '5000.00', rep: 'Dana Ruiz' },
      // An address at a free mail service says who one person is, not who works at the company.
      { row: 3, number: 'C-2', name: 'Home Shop', emails: ['shop@gmail.com'], domains: [], priceLevel: null, terms: null, creditLimit: null, rep: null },
    ]);
    expect(r.problems.map((p) => p.row)).toEqual([4, 5, 6]);
    expect(r.problems[2]!.message).toContain('lots');
  });

  it('says which column it could not find', () => {
    const r = read('customers', [['Name'], ['Acme']]);
    expect(r).toMatchObject({ records: [], missing: ['Customer number'] });
  });
});

describe('a price list', () => {
  it('joins the rows of one item into quantity breaks', () => {
    const r = read('prices', [
      ['Customer No', 'Item Number', 'Min Qty', 'Price', 'UOM', 'Start Date', 'Expiration Date'],
      ['C-1', 'HB-1', '1', '1.50', 'ea', '1/5/2026', '2026-12-31'],
      ['C-1', 'HB-1', '100', '1.20', 'EA', '1/5/2026', '2026-12-31'],
      ['', 'HB-2', '', '$2.00', 'C', '', ''],
      ['C-1', 'HB-3', '', '0', '', '', ''],
      ['C-1', 'HB-4', '10', '2', 'EA', '', ''],
      ['C-1', 'HB-4', '10', '3', 'EA', '', ''],
      ['C-1', 'HB-5', '', '2', '', '13/40/2026', ''],
    ]);
    expect(r.records).toEqual([
      { row: 2, customer: 'C-1', item: 'HB-1', uom: 'EA', breaks: [{ min: '1', price: '1.50' }, { min: '100', price: '1.20' }], from: '2026-01-05', to: '2026-12-31' },
      { row: 4, customer: null, item: 'HB-2', uom: 'C', breaks: [{ min: '0', price: '2.00' }], from: null, to: null },
      { row: 6, customer: 'C-1', item: 'HB-4', uom: 'EA', breaks: [{ min: '10', price: '2' }], from: null, to: null },
    ]);
    expect(r.problems.map((p) => p.row)).toEqual([5, 7, 8]);
  });
});

it('reads a list of the customers’ own part numbers', () => {
  const r = read('part_numbers', [
    ['Customer', 'Customer Part Number', 'Our Item'],
    ['C-1', 'ACM-77', 'HB-1'],
    ['C-1', 'ACM-77', 'HB-2'],
  ]);
  expect(r.records).toEqual([{ row: 2, customer: 'C-1', theirs: 'ACM-77', item: 'HB-1' }]);
  expect(r.problems).toHaveLength(1);
});

it('reads quotes sent in the past', () => {
  const r = read('past_quotes', [
    ['Quote #', 'Customer ID', 'Customer Description', 'Qty', 'Unit', 'Item Quoted', 'Unit Price', 'Quote Date'],
    ['Q-9', 'C-1', '1/2-13 x 2 hex bolt 304', '1,000', 'ea', 'HB-1', '1.10', '3/14/2026'],
    ['Q-9', 'C-1', '', '5', 'ea', 'HB-1', '1.10', ''],
    ['Q-9', 'C-1', 'washer', 'some', 'ea', 'W-1', '', 'last week'],
  ]);
  expect(r.records).toEqual([
    { row: 2, quote: 'Q-9', customer: 'C-1', asked: '1/2-13 x 2 hex bolt 304', partNumber: null, qty: '1000', uom: 'ea', item: 'HB-1', price: '1.10', date: '2026-03-14' },
    { row: 4, quote: 'Q-9', customer: 'C-1', asked: 'washer', partNumber: null, qty: null, uom: 'ea', item: 'W-1', price: null, date: null },
  ]);
  expect(r.problems.map((p) => p.row)).toEqual([3]);
});

it('starts at the row with the column names, under a title', () => {
  expect(fromHeader('customers', [['Customer list', ''], ['Printed 1/2/2026', ''], ['Cust No', 'Name'], ['C-1', 'Acme']])[0]).toEqual(['Cust No', 'Name']);
  expect(fromHeader('customers', [['a', 'b'], ['C-1', 'Acme']])).toHaveLength(2);
});
