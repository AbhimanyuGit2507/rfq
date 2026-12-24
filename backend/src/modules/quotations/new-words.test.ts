import { expect, it } from 'vitest';
import { newWords } from './new-words.js';

it('shows what was written above the quoted mail', () => {
  expect(newWords('Yes, please ship.\n\nOn Mon, Dec 21, 2026 Sam <sam@acme.test> wrote:\n> Total $42')).toBe('Yes, please ship.');
  expect(newWords('Looks good\n\n-----Original Message-----\nFrom: Sam\nTotal $42')).toBe('Looks good');
});

it('shows an answer written below or between the quoted lines', () => {
  expect(newWords('On Mon, Dec 21, 2026 Sam <sam@acme.test> wrote:\n> Total $42\n\nYes, please ship 500 more.')).toBe('Yes, please ship 500 more.');
  expect(newWords('> Is 5 days fine?\nYes\n> Freight prepaid?\nNo')).toBe('Yes\nNo');
});

it('has nothing to show for a mail that only quotes', () => {
  expect(newWords('On Mon, Dec 21, 2026 Sam wrote:\n> Total $42')).toBe('');
  expect(newWords('-----Original Message-----\nFrom: Sam\nTotal $42')).toBe('');
});
