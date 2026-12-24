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
