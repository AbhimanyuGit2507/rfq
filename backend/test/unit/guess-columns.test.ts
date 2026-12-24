import { describe, expect, it } from 'vitest';
import { guessColumns } from '../../src/modules/catalog/guess-columns.js';

const found = (headers: string[]) => Object.fromEntries(Object.entries(guessColumns(headers)).filter(([, v]) => v !== null));

describe('guessing which column of an item list is which', () => {
  it('knows the item list QuickBooks Desktop exports', () => {
    const headers = ['Active Status', 'Type', 'Item', 'Description', 'Sales Tax Code', 'Account', 'COGS Account', 'Asset Account', 'Accumulated Depreciation',
      'Purchase Description', 'Quantity On Hand', 'U/M', 'U/M Set', 'Cost', 'Preferred Vendor', 'Tax Agency', 'Price', 'Reorder Pt (Min)', 'MPN'];
    expect(found(headers)).toEqual({
      sku: 'Item', erp_item_id: 'Item', name: 'Description', mpn: 'MPN', base_uom: 'U/M', standard_cost: 'Cost', list_price: 'Price', qty_available: 'Quantity On Hand',
    });
  });

  it('knows the names other systems use', () => {
    expect(found(['Internal Reference', 'Name', 'Barcode', 'Sales Price', 'Cost', 'Free To Use Quantity', 'Unit of Measure', 'Product Category'])).toMatchObject({
      sku: 'Internal Reference', name: 'Name', upc: 'Barcode', list_price: 'Sales Price', standard_cost: 'Cost', base_uom: 'Unit of Measure', category: 'Product Category',
    });
    expect(found(['Item No', 'Unit Price', 'Desc', 'Unit'])).toEqual({ sku: 'Item No', erp_item_id: 'Item No', list_price: 'Unit Price', name: 'Desc', base_uom: 'Unit' });
    expect(found(['Item ID', 'Item Name', 'Long Description', 'Pack UOM', 'Pack Qty'])).toEqual({
      sku: 'Item ID', erp_item_id: 'Item ID', name: 'Item Name', description: 'Long Description', uom_2: 'Pack UOM', factor_2: 'Pack Qty',
    });
  });

  it('does not take the maker’s or a supplier’s part number for our own', () => {
    expect(found(['Mfr Part No', 'Vendor Item Number', 'Part #', 'Manufacturer'])).toEqual({ sku: 'Part #', erp_item_id: 'Part #', mpn: 'Mfr Part No', brand: 'Manufacturer' });
    expect(guessColumns(['Vendor Part No', 'Title']).sku).toBeNull();
  });

  it('does not see a category in “Location” or a selling price in “Cost Price”', () => {
    expect(found(['SKU', 'Location', 'Cost Price', 'Last Purchase Price'])).toEqual({ sku: 'SKU', erp_item_id: 'SKU', standard_cost: 'Cost Price' });
  });

  it('uses a column once', () => {
    const taken = Object.entries(guessColumns(['sku', 'description', 'price', 'uom'])).filter(([k, v]) => v && k !== 'erp_item_id').map(([, v]) => v);
    expect(new Set(taken).size).toBe(taken.length);
  });
});
