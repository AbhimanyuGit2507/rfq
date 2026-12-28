import { describe, expect, it } from 'vitest';
import { type Learning, standing } from './LearningPage';

const at = (state: Learning['state'], examples = 10) => standing({ state, examples, pausedAt: '2026-12-20T10:00:00Z' } as Learning).title;

describe('where learning stands', () => {
  it('has its own heading for each state, and never says it fills in lines when it does not', () => {
    const titles = (['off', 'learning', 'ready', 'filling', 'paused'] as const).map((s) => at(s));
    expect(new Set(titles).size).toBe(5);
    expect(at('learning', 0)).toBe('Nothing learned yet');
    expect(at('filling')).toMatch(/^Filling in/);
  });
});
