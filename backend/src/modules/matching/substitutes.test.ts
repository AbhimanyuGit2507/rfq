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

  it('is refused when only one of the two is a special version', () => {
    const words = (a: string, b: string) => substituteDifferences(pack, pack.extract(a), pack.extract(b), [a, b]);
    expect(words('Hex Nut 1/2-13 304', 'Hex Jam Nut 1/2-13 304')).toBeNull();
    expect(words('Hex Jam Nut 1/2-13 304', 'NUT HEX JAM 1/2-13 316SS')?.join()).toMatch(/316/);
  });

  it('names every other difference', () => {
    expect(diff(original, 'Hex Cap Screw 1/2-13 x 2 316 stainless')?.join()).toMatch(/material .*316.* instead of .*304/);
  });

  it('is refused for pipe fittings of another size, however the size is written', () => {
    const pvf = loadDefaultPack('pvf');
    const valve = (size: string) => pvf.extract(`Ball valve ${size} 316`);
    expect(valve('1-1/2"').nominal_size).toBe('nps 1-1/2');
    expect(valve('1-1/4 in').nominal_size).toBe('nps 1-1/4');
    expect(pvf.extract('10 ea 1 1/2" ball valve').nominal_size).toBe('nps 1-1/2');
    expect(substituteDifferences(pvf, valve('1-1/2"'), valve('1/2"'))).toBeNull();
    expect(substituteDifferences(pvf, valve('1-1/2"'), valve('1-1/2"'))).toEqual([]);
  });

  it('is refused for electrical items whose only common value is the voltage', () => {
    const electrical = loadDefaultPack('electrical');
    const breaker = (amps: string) => electrical.extract(`Breaker ${amps} 120V`);
    expect(substituteDifferences(electrical, breaker('20A'), breaker('15A'))).toBeNull();
  });

  it('is refused when neither size could be read', () => {
    expect(diff('Shop towel red', 'Shop towel blue')).toBeNull();
  });
});
