import { describe, expect, it } from 'vitest';
import { readAddresses } from './people';

describe('addresses pasted into the invitation box', () => {
  it('come from lines, commas, or an address book, with the name when there is one', () => {
    expect(readAddresses('dana@acme.com\nBob Lee <bob@acme.com>, "Ruiz, Kim" <Kim@acme.com>; sam@acme.com')).toEqual({
      people: [{ email: 'dana@acme.com' }, { email: 'bob@acme.com', name: 'Bob Lee' }, { email: 'kim@acme.com', name: 'Kim Ruiz' }, { email: 'sam@acme.com' }],
      unreadable: [],
    });
  });
  it('count once, and what is no address is pointed out', () => {
    expect(readAddresses('dana@acme.com\nDANA@acme.com\nbob at acme.com')).toEqual({ people: [{ email: 'dana@acme.com' }], unreadable: ['bob at acme.com'] });
  });
  it('can be separated by spaces', () => {
    expect(readAddresses('dana@acme.com bob@acme.com').people).toHaveLength(2);
  });
});
