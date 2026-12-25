import { STOPS } from './HomePage';
import { describe, expect, it } from 'vitest';
import { SAMPLE } from './catalog';
import { readEmail } from './reader';

const one = (text: string) => readEmail(text)[0]!;

describe('the line checker on the home page', () => {
  it('fills in a line that names one item, with its quantity', () => {
    expect(one('100 ea 3/8-16 x 1-1/2 hex cap screw grade 8')).toMatchObject({ qty: 100, answer: { state: 'settled', item: { sku: 'HCS-38-150-G8' } } });
    expect(one('100 nylock nuts 3/8-16')).toMatchObject({ qty: 100, answer: { state: 'settled', item: { sku: 'LN-38-16-NY' } } });
  });

  it('asks which when the buyer left something out', () => {
    const { answer } = one('20 ea 1/4-20 x 1 ss hex bolt');
    expect(answer).toMatchObject({ state: 'open', choices: [{ sku: 'HCS-14-100-304' }, { sku: 'HCS-14-100-316' }] });
    expect(answer.state === 'open' && answer.title).toMatch(/304.*316/);
  });

  it('says so when nothing on the shelf fits, and never fills in the nearest', () => {
    const { answer } = one('50 pcs M8-1.25 x 35 socket head cap screw');
    expect(answer).toMatchObject({ state: 'open', title: 'Not in the catalog' });
  });

  it('does not take a size for a quantity', () => {
    expect(one('3/8-16 x 1-1/2 hex cap screw grade 8').qty).toBeNull();
    expect(one('1/2-13 hex nut').qty).toBeNull();
    expect(one('1 1/2-6 hex nut').qty).toBeNull();
    expect(one('1,000 3/8 flat washers')).toMatchObject({ qty: 1000, answer: { state: 'settled', item: { sku: 'FW-38-Z' } } });
  });

  it('finds a quantity written after the item', () => {
    expect(one('lag bolts 3/8 x 3, 40 pcs')).toMatchObject({ qty: 40, answer: { state: 'settled', item: { sku: 'LAG-38-300-Z' } } });
  });

  it('does not fill in a line with a word it cannot read', () => {
    expect(one('100 ea 3/8-16 x 1-1/2 hex cap screw grade 8 left hand').answer.state).toBe('open');
  });

  it('leaves greetings alone, and reads the sample with both kinds of answer', () => {
    expect(readEmail(SAMPLE).map((l) => l.answer.state)).toEqual(['words', 'settled', 'open', 'settled', 'open']);
    expect(one('').answer.state).toBe('words');
    expect(one('Thanks, Dana').answer.state).toBe('words');
  });
});

it('says on the home page what the rules say', () => {
  for (const stop of STOPS) {
    const [line] = readEmail(stop.wrote);
    expect(line?.answer.state).toBe('open');
    expect(line?.answer).toMatchObject({ title: stop.says });
  }
});
