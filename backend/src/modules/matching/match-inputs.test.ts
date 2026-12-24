import { loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { aliasKey, itemAttributes, itemWithSameWording } from './match-inputs.js';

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
});
