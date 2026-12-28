import { describe, expect, it } from 'vitest';
import { openQuestion } from './open-question';

const wording = (state: string, item: string | null) => ({ attribute: 'wording', state, item });
const line = (...alternatives: Array<ReturnType<typeof wording>[]>) =>
  openQuestion({ match_decision: 'needs_choice', match_reason: 'Buyer wrote “gallon”, the item does not mention it', alternatives: alternatives.map((evidence) => ({ evidence })) });

describe('openQuestion', () => {
  it('says that items fit equally well when nothing tells them apart', () =>
    expect(line([wording('match', 'glass, cleaner')], [wording('match', 'glass, cleaner')]).title).toBe('2 items fit equally well'));
  it('does not say so when one item says more than the other', () =>
    expect(line([wording('buyer_adds', null), wording('item_adds', '32')], [wording('buyer_adds', null), wording('item_adds', 'mop')])).toEqual({
      title: 'Which item is this?',
      detail: 'Buyer wrote “gallon”, the item does not mention it',
    }));
  it('does not say so when none of them has what the buyer wrote', () =>
    expect(line([wording('buyer_adds', null)], [wording('buyer_adds', null)]).title).toBe('Which item is this?'));
  it('does not ask which wording it is', () =>
    expect(line([wording('item_adds', 'large, 100')], [wording('item_adds', 'x-large, 100')]).title).toBe('Which item is this?'));
  it('asks for the one thing in which they differ', () =>
    expect(line([{ attribute: 'finish', state: 'not_stated', item: 'zinc' }], [{ attribute: 'finish', state: 'not_stated', item: 'plain' }]).title).toBe('Which finish: zinc or plain?'));
});
