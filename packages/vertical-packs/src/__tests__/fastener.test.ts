import { describe, expect, it } from 'vitest';
import { compareAttributes, loadDefaultPack } from '../index.js';

const pack = loadDefaultPack('fasteners');

/** Strings a counter rep actually receives. Every expected value is stated in, or fixed by the standard for, the text. */
const CASES: Array<[string, Record<string, unknown>]> = [
  ['1/2-13 x 1-1/2 hex bolt', { diameter: 0.5, thread_pitch: '13 tpi', length: 1.5, head: 'hex', product: 'bolt' }],
  ['1/2-13 x 1 1/2 SS hex cap screw', { diameter: 0.5, length: 1.5, material: 'stainless', product: 'bolt' }],
  ['1/2"-13 x 1½" hex bolt', { diameter: 0.5, length: 1.5 }],
  ['100 1/2-13 x 2 hex bolts', { diameter: 0.5, thread_pitch: '13 tpi', length: 2 }],
  ['2 1/2-13 x 3 hex bolts', { diameter: 0.5, length: 3 }],
  ['2-1/2-4 x 8 stud', { diameter: 2.5, thread_pitch: '4 tpi', length: 8, product: 'stud' }],
  ['1-8 x 6 B7 stud', { diameter: 1, thread_pitch: '8 tpi', length: 6, grade: 'b7', material: 'steel' }],
  ['1 1/4-7 x 4 gr 8 HHCS', { diameter: 1.25, thread_pitch: '7 tpi', length: 4, grade: 'grade_8', head: 'hex' }],
  ['#10-32 x 3/4 BHCS', { diameter: 0.19, thread_pitch: '32 tpi', length: 0.75, head: 'button' }],
  ['10-24 x 1/2 pan head phillips machine screw', { diameter: 0.19, thread_pitch: '24 tpi', length: 0.5, head: 'pan', drive: 'phillips', product: 'machine_screw' }],
  ['8-32x1 FHSCS', { diameter: 0.164, thread_pitch: '32 tpi', length: 1, head: 'flat' }],
  ['#8 x 1-1/2 wood screw', { diameter: 0.164, length: 1.5, product: 'wood_screw' }],
  ['1/2-13UNC-2A x 3 LG', { diameter: 0.5, thread_pitch: '13 tpi', length: 3 }],
  ['1/2" x 2" hex bolt', { diameter: 0.5, length: 2, thread_pitch: undefined }],
  ['5/8-11 x 3 ft threaded rod', { diameter: 0.625, length: 36, product: 'threaded_rod' }],
  ["3/8-16 x 6' all thread", { diameter: 0.375, length: 72, product: 'threaded_rod' }],
  ['M12x1.75x50 8.8 zinc', { diameter: '12 mm', thread_pitch: '1.75 mm', length: '50 mm', grade: 'class_8_8', finish: 'zinc' }],
  ['M12-1.75x50', { diameter: '12 mm', thread_pitch: '1.75 mm', length: '50 mm' }],
  ['M12 x 50 10.9', { diameter: '12 mm', thread_pitch: '1.75 mm', length: '50 mm', grade: 'class_10_9' }],
  ['M10 x 1.25 hex nut', { diameter: '10 mm', thread_pitch: '1.25 mm', length: undefined, product: 'nut' }],
  ['M8 flat washer A4', { diameter: '8 mm', product: 'flat_washer', material: 'stainless_316', head: undefined }],
  ['1/2 flat washer zp', { diameter: 0.5, product: 'flat_washer', finish: 'zinc', length: undefined, head: undefined }],
  ['3/8 x 1-1/4 fender washer', { diameter: 0.375, product: 'fender_washer', length: undefined }],
  ['1/2-13 nylock nut 18-8', { diameter: 0.5, product: 'lock_nut', material: 'stainless_304' }],
  ['3/4-10 heavy hex nut 2H', { diameter: 0.75, product: 'heavy_hex_nut', grade: 'grade_2h' }],
  ['grade 5 1/4-20 x 1 hex cap screw', { diameter: 0.25, length: 1, grade: 'grade_5', material: 'steel' }],
  ['A325 3/4-10 x 2-1/4 structural bolt HDG', { grade: 'a325', length: 2.25, finish: 'hot_dip_galvanized' }],
  ['NIPPLE 2 X 6 BLK TBE', { diameter: 2, length: 6, finish: 'black' }],
  ['NIPPLE 4 X 2-3/4 GALV TBE', { diameter: 4, length: 2.75 }],
  ['4 X 2-3/4 GASKET', { diameter: undefined }],
  ['HB-050-13-200-304', { diameter: undefined, length: undefined }],
  ['SHCS-M12-175-50-316', { diameter: undefined, length: undefined }],
];

describe('fasteners: what the buyer wrote', () => {
  it.each(CASES)('%s', (text, expected) => {
    const got = pack.extract(text);
    for (const [k, v] of Object.entries(expected)) expect([k, got[k]]).toEqual([k, v]);
  });

  it('keeps two different stated values as ambiguous instead of picking the first', () => {
    const a = pack.extract('1/2-13 x 2 hex bolt 304 or 316');
    expect(a.material).toBeUndefined();
    expect(a._ambiguous).toEqual(['material']);
    expect(pack.extract('1/2-13 x 2 bolt with nylock nut')._ambiguous).toEqual(['product']);
  });

  it('prefers the specific value over the general one', () => {
    expect(pack.extract('SS 316 1/2-13 nut').material).toBe('stainless_316');
  });
});

describe('compareAttributes', () => {
  const cmp = (req: string, item: string) =>
    Object.fromEntries(compareAttributes(pack.spec, pack.extract(req), pack.extract(item)).map((e) => [e.attribute, e.state]));

  it('reports match, conflict and every kind of unknown', () => {
    expect(cmp('1/2-13 x 2 304 hex bolt', '1/2-13 x 2 316 hex bolt').material).toBe('conflict');
    expect(cmp('1/2-13 x 2 SS hex bolt', '1/2-13 x 2 304 hex bolt').material).toBe('buyer_less_specific');
    expect(cmp('1/2-13 x 2 304 hex bolt', '1/2-13 x 2 SS hex bolt').material).toBe('item_less_specific');
    expect(cmp('1/2-13 x 2 304 hex bolt', '1/2-13 x 2 hex bolt').material).toBe('missing_on_item');
    expect(cmp('1/2-13 x 2 hex bolt', '1/2-13 x 2 304 hex bolt').material).toBe('not_stated');
    expect(cmp('1/2-13 x 2 304 hex bolt', '1/2-13 x 2 304 hex cap screw')).toMatchObject({
      diameter: 'match', length: 'match', material: 'match', product: 'match',
    });
  });

  it('never equates metric and inch sizes', () => {
    expect(cmp('M12 x 50 bolt', '1/2-13 x 2 bolt').diameter).toBe('conflict');
  });

  it('honours pack equivalences', () => {
    const pvf = loadDefaultPack('pvf');
    const e = compareAttributes(pvf.spec, { nominal_size: 'dn 15' }, { nominal_size: 'nps 1/2' });
    expect(e[0]!.state).toBe('match');
  });
});

describe('the short words of ERP item lists', () => {
  const pack = loadDefaultPack('fasteners');
  it.each([
    ['BTN HD SOC CAP SCR 1/4-20X1 304 SS', { product: 'bolt', head: 'button' }],
    ['FLAT HD SOC CAP SCR 1/4-20X1 304 SS', { product: 'bolt', head: 'flat' }],
    ['SOC HD CAP SCR 1/4-20X1 304 SS', { product: 'bolt', head: 'socket' }],
    ['CARR BOLT 3/8-16X4 GR5 ZP', { product: 'bolt', head: 'carriage' }],
    ['LAG SCR HEX 1/4 X 2 304 SS', { product: 'lag_screw', head: 'hex' }],
    ['SPLIT LOCK WSHR 1/2 304 SS', { product: 'lock_washer' }],
    ['FLAT WSHR 1/2 304 SS', { product: 'flat_washer' }],
  ])('%s', (name, attrs) => {
    expect(pack.extract(name)).toMatchObject(attrs);
    expect(pack.unread(name)).toEqual([]);
  });

  it('reads the same word however it is shortened, and leaves out what the product always is', () => {
    expect(pack.unread('MALL IRON 90 DEG ELL BLK NPT').sort()).toEqual(pack.unread('90 degree elbow black malleable').sort());
    expect(pack.unread('Pipe Nipple Brass Threaded Both Ends')).toEqual(pack.unread('brass pipe nipple'));
  });

  it('still tells of the same words beside another product', () => {
    expect(pack.unread('stud threaded both ends')).toEqual(['both', 'ends']);
    expect(pack.unread('cast iron pipe')).toContain('iron');
    expect(pack.unread('pipe nipple threaded one end')).toContain('one');
  });
});

describe('words from item lists and counters', () => {
  const pack = loadDefaultPack('fasteners');
  it.each([
    ['SHCS M8-1.25 X 30 CL12.9', { grade: 'class_12_9', head: 'socket' }],
    ['HCS M10-1.5 X 40 CL 10.9 ZP', { grade: 'class_10_9' }],
    ['M8-1.25 x 30 allen bolt 12.9', { product: 'bolt', head: 'socket', grade: 'class_12_9' }],
    ['1/4-20 x 1 button head allen screw', { head: 'button' }],
  ])('reads %s', (text, facts) => {
    expect(pack.extract(text)).toMatchObject(facts);
  });
});
