import { itemAttributes, loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { aliasKey, isOfAnother, isShortNumber, itemWithSameWording, typedNumbers } from './match-inputs.js';

const pack = loadDefaultPack('fasteners');

describe('aliasKey', () => {
  it('is the same whatever the quantity or unit', () => {
    const a = aliasKey({ raw_text: '24 ea 1/2-13 hex nut', qty: '24' }, pack);
    expect(a).toBe('1/2-13 hex nut');
    expect(aliasKey({ raw_text: '1,000 1/2-13 hex nut', qty: '1000.0000' }, pack)).toBe(a);
    expect(aliasKey({ raw_text: '24 BX 1/2-13 hex nut', description_raw: '1/2-13 hex nut', qty: '24' }, pack)).toBe(a);
  });
  it('keeps a leading number that is not the quantity', () => {
    expect(aliasKey({ raw_text: '316 hex nut', qty: '50' }, pack)).toBe('316 hex nut');
  });
  it('keeps a word that is not a unit', () => {
    expect(aliasKey({ raw_text: '12 hex nuts', qty: '12' }, pack)).toBe('hex nuts');
  });
});

describe('itemAttributes', () => {
  it('replaces attributes an older parser stored, keeps ones set by hand', () => {
    const attrs = itemAttributes(
      { name: 'Hex Bolt 1/2-13 x 1-1/2', specs: { length: 1, material: 'brass', _src: { length: 'regex', material: 'manual' } }, specs_overrides: { finish: 'zinc' } },
      pack,
    );
    expect(attrs).toMatchObject({ length: 1.5, material: 'brass', finish: 'zinc' });
  });
});

describe('itemWithSameWording', () => {
  const items = ['Tees 12" x 8" MJ', 'Tees 12" x 12" MJ', 'Tees 8" x 8" MJ', 'Tees 8" x 8" MJ, rotating'].map((name) => ({ id: name, name }));
  const find = (text: string) => itemWithSameWording({ raw_text: text }, items);

  it('finds the one item called exactly that', () => {
    expect(find('TEES  12" x 12" MJ')).toBe(items[1]!.id);
    expect(find('Tees 12" x 8" MJ')).toBe(items[0]!.id);
  });

  it('finds none where another item is that and more, or there is nothing to go by', () => {
    expect(find('Tees 8" x 8" MJ')).toBeNull();
    expect(find('Tees 12"')).toBeNull();
    expect(find('Tees 12" x 10" MJ')).toBeNull();
    expect(itemWithSameWording({ raw_text: items[0]!.name }, [items[0]!, { ...items[0]!, id: 'twin' }])).toBeNull();
  });

  it('reads the same word written another way', () => {
    const one = (name: string, asked: string) => itemWithSameWording({ raw_text: asked }, [{ id: 'x', name }, { id: 'y', name: 'Something else 4 in' }]);
    expect(one('ROD SEWER NO.100D FLAT STL 3/4 X 1/8 IN 100 FT', 'Rod sewer # 100D flat stl 3/4" x 1/8 inch 100 feet')).toBe('x');
    expect(one('SCREWDRIVER SET PHILLIPS AND SLOTTED, 8 PC.', 'SCREWDRIVER SET PHILLIPS AND SLOTTED 8 PC')).toBe('x');
    expect(one('BARRIER TAPE 3 INCH X 1000 FT. 2 MIL', 'BARRIER TAPE 3 IN X1000 FT 2 MIL')).toBe('x');
    expect(one('CHISEL COLD 1/2IN X 12 IN', 'CHISEL COLD 1/2 IN X 12IN')).toBe('x');
    expect(one('CHISEL COLD 1/2 IN X 12 IN', 'CHISEL COLD 1/2 IN X 12 FT')).toBeNull();
    expect(one('BUSHING BRASS 1 X 3/4 IN', 'BUSHING BRASS 3/4 X 1 IN')).toBeNull();
    expect(one('BUSHING BRASS 1 1/2 IN', 'BUSHING BRASS 1/2 IN')).toBeNull();
    expect(one('TUBE STEEL 1.5 IN', 'TUBE STEEL 15 IN')).toBeNull();
  });

  it('needs no number where the item has none either', () => {
    const hats = [{ id: 'full', name: 'HAT SAFETY FULL BRIM' }, { id: 'cap', name: 'HAT SAFETY CAP STYLE' }];
    expect(itemWithSameWording({ raw_text: 'Hat safety full brim' }, hats)).toBe('full');
    expect(itemWithSameWording({ raw_text: 'Hat safety' }, hats)).toBeNull();
    expect(itemWithSameWording({ raw_text: 'Hex cap screw' }, [{ id: 'x', name: 'HEX CAP SCREW', description: '3/8-16 x 1 grade 5' }])).toBeNull();
    expect(itemWithSameWording({ raw_text: 'Hex cap screw' }, [{ id: 'x', name: 'Hex cap screw', specs: { nominal_size: '3/8', _src: {} } }])).toBeNull();
  });
});

describe('typedNumbers', () => {
  const read = (raw_text: string, qty: string | null = null) => typedNumbers({ raw_text, qty }, pack);

  it('finds what can be a part number in a line of text', () => {
    expect(read('250 ea CB-063-250-G5Z', '250')).toEqual(['CB-063-250-G5Z']);
    expect(read('please quote HCS-050-200-G5Z, 40 pcs', '40')).toContain('HCS-050-200-G5Z');
    expect(read('12 pcs (6205ZZ) bearing', '12')).toContain('6205ZZ');
    expect(read('20 ea HCS 050 200', '20')).toContain('HCS 050 200');
    expect(read('20 ea 058601', '20')).toEqual(['058601']);
  });

  it('does not take the number of something else that the item goes with', () => {
    for (const phrase of ['compatible with', 'replaces', 'replacement for', 'fits', 'for use with', 'equivalent to']) {
      const line = `2 ea AF-WF387 water filter ${phrase} GE MWF, EFF-6013A`;
      expect(read(line, '2')).toContain('AF-WF387');
      expect(read(line, '2')).not.toContain('EFF-6013A');
      expect(isOfAnother('EFF-6013A', line)).toBe(true);
      expect(isOfAnother('AF-WF387', line)).toBe(false);
    }
    expect(isOfAnother('EFF-6013A', 'EFF-6013A compatible with EFF-6013A')).toBe(false);
    expect(isOfAnother('EFF-6013A', '2 ea water filter')).toBe(false);
  });

  it('takes a short one only in the form of a number, to be compared letter by letter', () => {
    expect(read('4 ea LG-N2 cylinder', '4')).toContain('LG-N2');
    expect(isShortNumber('LG-N2')).toBe(true);
    for (const size of ['M8', '5-40', 'T-8', 'R-32', 'NC-A', '4X4']) expect(isShortNumber(size)).toBe(false);
  });

  it('does not take a size, a grade, a quantity or a loose number for one', () => {
    for (const text of ['100 M12x50 hex bolt 8.8', '100 3/8-16x1-1/2 hhcs 304ss', '100 1/2-13 nut A325', '100 bolts for job 445512']) {
      const [, ...words] = read(text, '100');
      expect(words).toEqual([]);
    }
  });
});
