import { describe, expect, it } from 'vitest';
import { orderedQuantity, readQuantity, sureQuantity } from './quantity.js';

describe('readQuantity', () => {
  it('reads a cell as a person means it', () => {
    expect(readQuantity('24')).toEqual({ qty: '24', unit: null });
    expect(readQuantity('1,200')).toEqual({ qty: '1200', unit: null });
    expect(readQuantity('1,234,567.5')).toEqual({ qty: '1234567.5', unit: null });
    expect(readQuantity('24ea')).toEqual({ qty: '24', unit: 'ea' });
    expect(readQuantity('24 ea.')).toEqual({ qty: '24', unit: 'ea' });
    expect(readQuantity('2.5 ft')).toEqual({ qty: '2.5', unit: 'ft' });
  });
  it('leaves what can be read in two ways to a person', () => {
    // 12.5 where a comma marks the decimals, and never 1250.
    for (const cell of ['12,50', '12,5 ea', '1,20,000', '1.200.000', '100-200', 'TBD', '', '99999999999']) expect(readQuantity(cell).qty).toBeNull();
  });
});

describe('sureQuantity', () => {
  it('keeps a quantity that stands in the line, or was written in words', () => {
    expect(sureQuantity('1200', '1,200 ea hex bolt')).toBe('1200');
    expect(sureQuantity('2.5', '2.5 ft rod')).toBe('2.5');
    expect(sureQuantity('5', '5 ea bolt 2.5 long')).toBe('5');
    expect(sureQuantity('200', 'two hundred hex bolts')).toBe('200');
    expect(sureQuantity('10000', '10k washers')).toBe('10000');
    expect(sureQuantity('6', '1/2 dozen nuts')).toBe('6');
  });
  it('does not take a piece of a longer number, or one no order has', () => {
    expect(sureQuantity('5', '2.5 ea hex bolt')).toBeNull();
    expect(sureQuantity('200', '1.200.000 ea hex bolt')).toBeNull();
    expect(sureQuantity('200', '1,200 ea hex bolt')).toBeNull();
    expect(sureQuantity('1', '0.00001 ea hex bolt')).toBeNull();
    expect(sureQuantity('99999999999999999999', '99999999999999999999 ea hex bolt')).toBeNull();
    expect(sureQuantity(null, 'hex bolt')).toBeNull();
  });
});

describe('orderedQuantity', () => {
  it('reads thousands written with a k', () => {
    expect(orderedQuantity('10k', '')).toEqual({ qty: '10000', unit: null });
    expect(orderedQuantity('2.5K', 'EA')).toEqual({ qty: '2500', unit: 'EA' });
    expect(orderedQuantity('10k ea', '')).toEqual({ qty: '10000', unit: 'ea' });
  });

  it('takes the unit from its own column, or from the cell', () => {
    expect(orderedQuantity('24', 'EA')).toEqual({ qty: '24', unit: 'EA' });
    expect(orderedQuantity('24ea', '')).toEqual({ qty: '24', unit: 'ea' });
    expect(orderedQuantity('24 pcs', 'Each')).toEqual({ qty: '24', unit: 'Each' });
    expect(orderedQuantity('5M', '')).toEqual({ qty: '5', unit: 'M' });
    expect(orderedQuantity('5M', 'M')).toEqual({ qty: '5', unit: 'M' });
  });

  it('leaves the quantity to a person when the cell and the column name different units', () => {
    expect(orderedQuantity('5M', 'EA')).toEqual({ qty: null, unit: 'EA' });
    expect(orderedQuantity('2C', 'pcs')).toEqual({ qty: null, unit: 'pcs' });
    expect(orderedQuantity('3 bx', 'EA')).toEqual({ qty: null, unit: 'EA' });
    expect(orderedQuantity('10k', 'M')).toEqual({ qty: null, unit: 'M' });
  });
});
