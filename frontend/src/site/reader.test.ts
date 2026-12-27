import { describe, expect, it } from 'vitest';
import { evidenceFor, unreadWords } from '@cd/vertical-packs/rules';
import { readEmail } from './reader';
import { fasteners, pipe, TRADES } from './trades';

const one = (text: string) => readEmail(text, fasteners)[0]!;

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
    expect(readEmail(fasteners.sample, fasteners).map((l) => l.answer.state)).toEqual(['words', 'settled', 'open', 'settled', 'open']);
    expect(one('').answer.state).toBe('words');
    expect(one('Thanks, Dana').answer.state).toBe('words');
  });
});

describe.each(TRADES)('what the page for $name says', (trade) => {
  it('says what the rules say about lines that stay open', () => {
    for (const stop of trade.stops) expect(readEmail(stop.wrote, trade)[0]!.answer).toMatchObject({ state: 'open', title: stop.says });
  });

  it('takes the line apart the way the rules do', () => {
    const line = trade.anatomy.map((p) => p.wrote).join(' ');
    const facts = Object.assign({}, ...trade.anatomy.map((p) => p.facts ?? {}));
    expect(trade.pack.extract(line)).toMatchObject(facts);
    expect(unreadWords({ raw_text: line, qty: trade.anatomy[0]!.wrote }, trade.pack)).toEqual([]);
  });

  it('pairs only wording that the rules find equal in everything', () => {
    for (const { buyer, list } of trade.sameAs) {
      const states = evidenceFor(trade.pack.extract(buyer), { name: list }, trade.pack, unreadWords({ raw_text: buyer }, trade.pack)).map((e) => e.state);
      expect([buyer, ...new Set(states)]).toEqual([buyer, 'match']);
    }
  });

  it('starts with an email that shows a filled line, an open one and one that is not carried', () => {
    const answers = readEmail(trade.sample, trade).map((l) => l.answer);
    expect(answers[0]!.state).toBe('words');
    expect(answers.filter((a) => a.state === 'settled')).toHaveLength(2);
    expect(answers.flatMap((a) => (a.state === 'open' ? a.title : [])).sort()).toEqual([expect.stringMatching(/^Not in/), expect.stringMatching(/^Which .* or /)]);
  });
});

it('names the nearest item of the same kind when one is not carried', () => {
  const { answer } = readEmail('5 ea 3" 300# weld neck flange RF a105', pipe)[0]!;
  expect(answer).toMatchObject({ state: 'open', title: 'Not in the catalog' });
});
