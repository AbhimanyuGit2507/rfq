import { describe, expect, it } from 'vitest';
import { AtMost } from './turns.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('AtMost', () => {
  it('starts work in the order it came, and the next piece also when one failed', async () => {
    const one = new AtMost(1);
    const seen: string[] = [];
    const work = (name: string, fails = false) => async () => {
      seen.push(`${name} starts`);
      await wait(5);
      seen.push(`${name} ends`);
      if (fails) throw new Error(name);
      return name;
    };
    const all = await Promise.allSettled([one.run(work('a', true)), one.run(work('b')), one.run(work('c'))]);
    expect(all.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(seen).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
  });

  it('has the given number in hand at once and never more', async () => {
    const three = new AtMost(3);
    let [now, most] = [0, 0];
    const work = async () => {
      most = Math.max(most, ++now);
      await wait(2);
      now--;
    };
    await Promise.all(Array.from({ length: 10 }, () => three.run(work)));
    expect(most).toBe(3);
  });
});
