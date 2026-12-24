import { loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { substituteDifferences } from './substitutes.js';

const pack = loadDefaultPack('fasteners');
const diff = (a: string, b: string) => substituteDifferences(pack, pack.extract(a), pack.extract(b));

describe('a substitute', () => {
  const original = 'Hex Cap Screw 1/2-13 x 2 304 stainless';

  it('is refused when the size, thread, length or kind of item differs', () => {
    expect(diff(original, 'Hex Cap Screw 3/8-16 x 2 304 stainless')).toBeNull();
    expect(diff(original, 'Hex Cap Screw 1/2-20 x 2 304 stainless')).toBeNull();
    expect(diff(original, 'Hex Cap Screw 1/2-13 x 2-1/4 304 stainless')).toBeNull();
    expect(diff(original, 'Hex Nut 1/2-13 304 stainless')).toBeNull();
  });

  it('names every other difference', () => {
    expect(diff(original, 'Hex Cap Screw 1/2-13 x 2 316 stainless')?.join()).toMatch(/material .*316.* instead of .*304/);
  });

  it('is refused when neither size could be read', () => {
    expect(diff('Shop towel red', 'Shop towel blue')).toBeNull();
  });
});
