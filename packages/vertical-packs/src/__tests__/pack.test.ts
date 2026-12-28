import { describe, expect, it } from 'vitest';
import { compareAttributes, getRegionPack, loadDefaultPack } from '../index.js';

describe('packages/vertical-packs — fasteners', () => {
  it('loads fasteners pack and extracts inch/metric threads and enums without equating metric/imperial', () => {
    const pack = loadDefaultPack('fasteners');
    expect(pack.spec.id).toBe('fasteners');

    const inchAttrs = pack.extract('24 ea 1/2"-13 x 2" 304 SS hex bolt');
    expect(inchAttrs.diameter).toBe(0.5);
    expect(inchAttrs.thread_pitch).toBe('13 tpi');
    expect(inchAttrs.length).toBe(2);
    expect(inchAttrs.material).toBe('stainless_304');
    expect(inchAttrs.head).toBe('hex');

    const metricAttrs = pack.extract('M12x1.75x50 316 galv shcs');
    expect(metricAttrs.diameter).toBe('12 mm');
    expect(metricAttrs.thread_pitch).toBe('1.75 mm');
    expect(metricAttrs.length).toBe('50 mm');
    expect(metricAttrs.material).toBe('stainless_316');
    expect(metricAttrs.finish).toBe('hot_dip_galvanized');
    expect(metricAttrs.head).toBe('socket');

    expect(pack.cleanQueryText('Please need asap 20 hx ss bolts')).toBe('20 hex stainless bolts');
  });

  it('loads pvf and electrical packs plus US/CA/UK region packs', () => {
    const pvf = loadDefaultPack('pvf');
    expect(pvf.spec.id).toBe('pvf');
    expect(pvf.spec.equivalences).toContainEqual(['DN 15', 'NPS 1/2']);
    const dnAttrs = pvf.extract('DN 15 316 s40 ball valve');
    expect(dnAttrs.nominal_size).toBe('dn 15');
    expect(dnAttrs.material).toBe('stainless_316');
    expect(dnAttrs.schedule).toBe('sch40');

    const npsAttrs = pvf.extract('1/2" 304 80 bv');
    expect(npsAttrs.nominal_size).toBe('nps 1/2');
    expect(npsAttrs.material).toBe('stainless_304');
    // A bare 80 could as well be a length or a count, so nobody is told that it is a schedule.
    expect(npsAttrs.schedule).toBeUndefined();
    expect(pvf.unread('1/2" 304 80 bv')).toEqual(['80']);

    const elec = loadDefaultPack('electrical');
    expect(elec.spec.id).toBe('electrical');
    const elecAttrs = elec.extract('12 AWG 480V thhn/thwn 3r');
    expect(elecAttrs.gauge).toBe('12 awg');
    expect(elecAttrs.voltage).toBe('480v');
    expect(elecAttrs.insulation).toBe('thhn');
    expect(elecAttrs.nema_rating).toBe('nema_3r');

    expect(getRegionPack(undefined).id).toBe('us');
    expect(getRegionPack('ca')).toMatchObject({ id: 'ca', currency: 'CAD', metricFirst: true });
    expect(getRegionPack('uk')).toMatchObject({ id: 'uk', currency: 'GBP', dateFormat: 'DD/MM/YYYY' });
  });
});


describe('polite words', () => {
  it.each(['fasteners', 'pvf', 'electrical'])('are not questions about the item in %s', (id) => {
    expect(loadDefaultPack(id).unread('please quote for our plant, thanks')).toEqual(['plant']);
  });
});

describe('pipe sizes', () => {
  const pvf = loadDefaultPack('pvf');
  const size = (t: string) => pvf.extract(t).nominal_size;
  it('reads every size of a fitting, however the units are written', () => {
    for (const t of ['TEE PVC SEWER 8 X 6 IN', 'Tee PVC sewer 8" x 6"', 'tee pvc 8 in. x 6 inch', 'tee pvc 8"x6"']) expect(size(t)).toBe('nps 8 x 6');
    expect(size('TEE BRASS 2 X 2 X 1-1/2 IN')).toBe('nps 2 x 2 x 1-1/2');
    expect(size('Bushing brass 1 1/2 x 3/4 in')).toBe('nps 1-1/2 x 3/4');
    expect(size('PIPE PVC 4 IN X 20 FT')).toBe('nps 4');
    expect(size('gate valve 2"')).toBe('nps 2');
  });
  it('tells a tee from one with another run, and asks when a size is left out', () => {
    const state = (a: string, b: string) => compareAttributes(pvf.spec, pvf.extract(a), pvf.extract(b)).find((e) => e.attribute === 'nominal_size')?.state;
    expect(state('tee 6 x 6 in', 'TEE 8 X 6 IN')).toBe('conflict');
    expect(state('tee 8 x 6 in', 'TEE 8 X 6 IN')).toBe('match');
    expect(state('tee 8 in', 'TEE 8 X 6 IN')).toBe('buyer_less_specific');
    expect(state('tee 8 x 6 in', 'TEE 8 IN')).toBe('item_less_specific');
    expect(state('tee 6 in', 'TEE 8 X 6 IN')).toBe('conflict');
  });
});

