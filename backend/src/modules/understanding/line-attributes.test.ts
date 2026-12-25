import { loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { mergeAttributes } from './line-attributes.js';

const pack = loadDefaultPack('fasteners');
const read = (stated: Record<string, unknown>) => mergeAttributes(pack, {}, stated);

describe('attributes the model read are understood however they are written', () => {
  it.each([
    [{ length: '2-1/2 in' }, { length: 2.5 }],
    [{ length: '2-1/2"' }, { length: 2.5 }],
    [{ length: '2.5' }, { length: 2.5 }],
    [{ diameter: '10 mm' }, { diameter: '10 mm' }],
    [{ diameter: 'M10' }, { diameter: '10 mm' }],
    [{ diameter: '1/2' }, { diameter: 0.5 }],
    [{ diameter: '#10' }, { diameter: 0.19 }],
    [{ thread_pitch: '13' }, { thread_pitch: '13 tpi' }],
    [{ thread_pitch: '1/2-13' }, { thread_pitch: '13 tpi' }],
    [{ diameter: '10 mm', thread_pitch: '1.5' }, { diameter: '10 mm', thread_pitch: '1.5 mm' }],
    [{ finish: 'Zinc Plated' }, { finish: 'zinc' }],
  ])('%j', (stated, expected) => {
    expect(read(stated)).toEqual(expected);
  });

  it('marks a value it does not know as open instead of dropping it', () => {
    expect(read({ finish: 'cadmium' })).toEqual({ finish: 'cadmium' });
  });

  it('still drops an attribute nobody defined, and a size that is not one', () => {
    expect(read({ colour: 'red', thread_pitch: 'UNC', length: 'long' })).toEqual({});
  });
});

describe('what the model adds to a line the pack has read in full', () => {
  const merged = (text: string, stated: Record<string, unknown>) => mergeAttributes(pack, pack.extract(text), stated, text);

  it('is no new fact when it only repeats a word of the line', () => {
    expect(merged('M10 x 100 button head socket cap screw A2 stainless', { drive: 'socket' })).not.toHaveProperty('drive');
  });

  it('is left to the comparison of words when the pack does not know the word', () => {
    for (const [text, stated] of [
      ['1/2" union 304 stainless 150#', { product: 'union' }],
      ['1-1/2" x 6" pipe nipple black', { product: 'pipe nipple' }],
      ['3" tee galv malleable 150#, black', { grade: '150#' }],
      ['1/4-20 x 1 pan head machine screw 316 ss quadrex', { drive: 'quadrex' }],
    ] as const) {
      const value = Object.values(stated)[0]!;
      expect(Object.values(merged(text, stated))).not.toContain(value);
      expect(pack.unread(text)).toEqual(expect.arrayContaining(value.replace('#', '').split(' ').filter((w) => w !== 'pipe')));
    }
  });

  it('stays when the line does not have the word', () => {
    expect(merged('1/4-20 x 1 pan head machine screw 316 ss', { drive: 'tri-wing' })).toHaveProperty('drive', 'tri-wing');
  });

  it('is no fact about the item when it is the part number once more', () => {
    const only = (stated: Record<string, unknown>, partNumber: string) => mergeAttributes(pack, {}, stated, partNumber, partNumber);
    expect(only({ product: 'CB-063-250-G5Z', customerPartNumber: 'CB-063-250-G5Z' }, 'cb 063 250 g5z')).toEqual({ customerPartNumber: 'CB-063-250-G5Z' });
    expect(mergeAttributes(pack, {}, { material: '316 stainless' }, 'bolt', '316 stainless')).toHaveProperty('material');
  });

  it('is no fact when a number the pack has read is given a second name', () => {
    expect(merged('5/8 x 1 hex lag screw 304 stainless', { thread_pitch: '1' })).not.toHaveProperty('thread_pitch');
    expect(merged('5/8 x 1 hex lag screw 304 stainless', { thread_pitch: '11' })).toHaveProperty('thread_pitch');
    expect(merged('5/8 x 8 hex bolt grade 8 8 thread', { thread_pitch: '8' })).toHaveProperty('thread_pitch');
  });
});
