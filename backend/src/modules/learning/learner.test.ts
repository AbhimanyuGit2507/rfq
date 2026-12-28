import { describe, expect, it } from 'vitest';
import { atLeast, type Example, isSpotCheck, isSure, isTooOftenWrong, Learner, prove } from './learner.js';

let at = 0;
const ex = (text: string, itemId: string, customerId: string | null = 'A', more: Partial<Example> = {}): Example => ({ text, itemId, customerId, at: ++at, quote: `q${at}`, counts: true, ...more });

describe('the learner', () => {
  it('gives the item that was quoted for the same words, and says which line it goes by', async () => {
    const l = await Learner.from([ex('blue gloves large', 'G-L'), ex('blue gloves small', 'G-S'), ex('copy paper letter', 'P')]);
    expect(l.guess('large blue gloves', 'A')).toMatchObject({ itemId: 'G-L', like: 'blue gloves large', repeat: false });
    expect(l.guess('blue gloves large', 'A')).toMatchObject({ itemId: 'G-L', repeat: true });
    expect(l.guess('zinc anode', 'A')).toBeNull();
  });

  it('is never sure of another size, another word, or what one other customer once meant', async () => {
    const l = await Learner.from([ex('hex bolt 1/2-13 x 2 zinc', 'B2'), ex('trash bag 55 gal', 'T', 'A'), ex('shop towel blue', 'W', 'B')]);
    expect(l.guess('hex bolt 1/2-13 x 2 zinc', 'A')!.sureness).toBeGreaterThan(0.9);
    expect(l.guess('hex bolt 1/2-13 x 3 zinc', 'A')!.sureness).toBe(0);
    expect(l.guess('hex bolt 1/2-13 x 2 brass', 'A')!.sureness).toBe(0);
    expect(l.guess('shop towel blue', 'A')!.sureness).toBe(0);
    expect(l.guess('shop towel blue', 'B')!.sureness).toBeGreaterThan(0.9);
    // Two customers who mean the same by it are enough for a third.
    const two = await Learner.from([ex('shop towel blue', 'W', 'B'), ex('shop towel blue', 'W', 'C')]);
    expect(two.guess('shop towel blue', 'A')!.sureness).toBeGreaterThan(0.9);
  });

  it('is unsure where the same words were quoted two ways', async () => {
    const l = await Learner.from([ex('mop head', 'M1', null), ex('mop head', 'M1', null), ex('mop head', 'M2', null), ex('mop head', 'M2', null)]);
    expect(l.guess('mop head', null)!.sureness).toBeCloseTo(0.5);
  });

  it('does not learn from lines it filled in itself', async () => {
    const l = await Learner.from([ex('mop head', 'M1', 'A', { counts: false })]);
    expect(l.guess('mop head', 'A')).toBeNull();
  });

  it('is tested on each line with only what came before it, and not with lines of the same quote', async () => {
    const l = await Learner.from([ex('mop head', 'M1', 'A', { at: 10, quote: 'x' }), ex('mop head', 'M1', 'A', { at: 20, quote: 'y' })]);
    expect(l.guess('mop head', 'A', { at: 10, quote: 'z' })).toBeNull();
    expect(l.guess('mop head', 'A', { at: 15, quote: 'x' })).toBeNull();
    expect(l.guess('mop head', 'A', { at: 15, quote: 'z' })).toMatchObject({ votes: 1 });
  });
});

it('follows a customer who means something else now, however often it was the old item', async () => {
  const l = await Learner.from([...Array.from({ length: 15 }, () => ex('shop towel blue', 'OLD', 'B')), ...Array.from({ length: 15 }, () => ex('shop towel blue', 'NEW', 'A'))]);
  expect(l.guess('shop towel blue', 'A')).toMatchObject({ itemId: 'NEW', own: true });
  const same = await Learner.from([...Array.from({ length: 40 }, () => ex('mop', 'OLD', 'A')), ...Array.from({ length: 20 }, () => ex('mop', 'NEW', 'A'))]);
  expect(same.guess('mop', 'A')).toMatchObject({ itemId: 'NEW', votes: 15 });
});

it('does not take one stranger’s odd wording for everybody’s', async () => {
  const odd = (named: string | null) => ex('the usual blue ones', 'G-L', null, { named });
  expect((await Learner.from([odd('Acme'), odd('Acme')])).guess('the usual blue ones', 'A')!.sureness).toBe(0);
  expect((await Learner.from([odd('Acme'), odd('Zeta')])).guess('the usual blue ones', 'A')!.sureness).toBeGreaterThan(0.9);
  // Where a file has no customers at all, two quotes are needed.
  expect((await Learner.from([odd(null)])).guess('the usual blue ones', 'A')!.sureness).toBe(0);
  expect((await Learner.from([odd(null), odd(null)])).guess('the usual blue ones', 'A')!.sureness).toBeGreaterThan(0.9);
});

describe('the test it has to pass', () => {
  const words = ['bolt', 'glove', 'paper', 'valve', 'towel', 'lamp', 'cable', 'filter', 'hinge', 'brush'];
  const lines = (n: number, itemOf: (i: number) => string) => Array.from({ length: n }, (_, i) => ex(`${words[i % 10]} no ${i % 10}`, itemOf(i)));

  it('is passed with enough lines and no mistakes, and not with few', async () => {
    const many = lines(400, (i) => `I${i % 10}`);
    const learner = await Learner.from(many);
    const proof = await prove(learner, many);
    expect(proof.repeats).toMatchObject({ sure: proof.tested, right: proof.tested });
    expect(isSure(learner.guess('bolt no 0', 'A'), proof)).toBe(true);
    // Nothing is said about wording it has not seen, so there it does not answer alone.
    expect(proof.fresh.threshold).toBeNull();

    const few = lines(100, (i) => `I${i % 10}`);
    expect((await prove(await Learner.from(few), few)).repeats.threshold).toBeNull();
  });

  it('is not passed when one answer in twenty is another item, anywhere', async () => {
    const some = lines(1_000, (i) => (i % 21 === 7 ? `X${i}` : `I${i % 10}`));
    expect((await prove(await Learner.from(some), some)).repeats.threshold).toBeNull();
  });

  it('does not fail once it fills in lines, because of the few that people correct', async () => {
    // Right on 99 of 100. What nobody changed does not teach it, but it is tested on it.
    const some = [...lines(600, (i) => `I${i % 10}`), ...lines(3_000, (i) => (i % 101 === 7 ? 'X' : `I${i % 10}`)).map((e, i) => ({ ...e, counts: i % 11 === 0 || e.itemId === 'X' }))];
    const proof = await prove(await Learner.from(some), some);
    expect(proof.tested).toBe(2_880);
    expect(proof.repeats.threshold).not.toBeNull();
  });

  it('asks for 133 right answers in a row', () => {
    expect(atLeast(133, 133)).toBeGreaterThanOrEqual(0.98);
    expect(atLeast(132, 132)).toBeLessThan(0.98);
    expect(atLeast(0, 0)).toBe(0);
  });
});

it('stops when mistakes become a pattern, not after the first one', () => {
  expect(isTooOftenWrong(0, 1)).toBe(false);
  expect(isTooOftenWrong(8, 10)).toBe(false);
  expect(isTooOftenWrong(7, 10)).toBe(true);
  expect(isTooOftenWrong(197, 200)).toBe(false);
  expect(isTooOftenWrong(190, 200)).toBe(true);
});

it('leaves about one line in ten to a person, always the same ones', () => {
  const n = Array.from({ length: 2_000 }, (_, i) => isSpotCheck('r', i)).filter(Boolean).length;
  expect(n).toBeGreaterThan(140);
  expect(n).toBeLessThan(270);
  expect(isSpotCheck('r', 5)).toBe(isSpotCheck('r', 5));
});
