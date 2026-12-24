import { describe, expect, it } from 'vitest';
import { replyTo } from './mail.service.js';

describe('where a quote goes', () => {
  it.each([
    ['pat@harbor.test', null, false, 'pat@harbor.test'],
    ['pat@harbor.test', 'thief@elsewhere.test', false, 'pat@harbor.test'],
    ['pat@harbor.test', 'purchasing@harbor.test', false, 'purchasing@harbor.test'],
    ['pat@gmail.com', 'other@gmail.com', false, 'pat@gmail.com'],
    ['rep@acme.test', 'pat@harbor.test', true, 'pat@harbor.test'],
    ['rep@acme.test', null, true, ''],
  ])('from %s, writing %s', (sender, written, colleague, to) => {
    expect(replyTo(sender, written, colleague)).toBe(to);
  });
});
