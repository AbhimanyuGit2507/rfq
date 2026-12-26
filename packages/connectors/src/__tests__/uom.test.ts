import { describe, expect, it } from 'vitest';
import { toErpUnits, unitSize } from '../uom.js';

const codes = (...names: string[]) => names.map((name) => toErpUnits({ baseUnit: { name } })[0]!.code);

it('knows a unit by its plural, with a point, and by the name Odoo gives it', () => {
  expect(codes('Pairs', 'Rolls', 'Cases', 'Bags', 'Cartons', 'Packs', 'ft.', 'gal (US)', 'Gallons')).toEqual(['PR', 'RL', 'CS', 'BG', 'CT', 'PK', 'FT', 'GAL', 'GAL']);
});

it('does not take one unit for another because of an s', () => {
  expect(codes('cs', 'ms', 'Glass', 'Meters')).toEqual(['CS', 'MS', 'GLASS', 'METER']);
});

const unitsOf = (...related: Array<[string, string]>) =>
  toErpUnits({ baseUnit: { name: 'Units' }, relatedUnits: related.map(([name, conversionRatio]) => ({ name, conversionRatio })) }).map((u) => [u.code, u.factor]);

it('knows the only box there is, also by a name with its size', () => {
  expect(unitsOf(['Box of 100', '100'], ['Pack of 6', '6'])).toEqual([['EA', '1'], ['BX', '100'], ['PK', '6']]);
});

it('takes none of several boxes for "the" box', () => {
  expect(unitsOf(['Box', '25'], ['Box', '50'], ['Case', '500'])).toEqual([['EA', '1'], ['BOX OF 25', '25'], ['BOX OF 50', '50'], ['CS', '500']]);
  expect(unitsOf(['Box of 25', '25'], ['Box', '50'])).toEqual([['EA', '1'], ['BOX OF 25', '25'], ['BOX OF 50', '50']]);
});

describe('the size of a unit on a document', () => {
  const units = [{ uom: 'EA', factor: '1' }, { uom: 'BOX', factor: '100' }, { uom: 'CASE OF 1000', factor: '1000' }, { uom: 'CARTON OF 12', factor: '12' }, { uom: 'CARTON OF 24', factor: '24' }];
  it('finds it by the name the ERP uses, and gives up when two could be meant', () => {
    expect(unitSize(units, null)).toBe('1');
    expect(unitSize(units, 'each')).toBe('1');
    expect(unitSize(units, 'Box')).toBe('100');
    expect(unitSize(units, 'case')).toBe('1000');
    expect(unitSize(units, 'Carton')).toBeNull();
    expect(unitSize(units, 'drum')).toBeNull();
  });
});
