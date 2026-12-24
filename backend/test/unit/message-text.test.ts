import { describe, expect, it } from 'vitest';
import { newText } from '../../src/modules/understanding/message-text.js';

const OUTLOOK = 'Please quote.\n\n-----Original Message-----\nFrom: Site <site@job.test>\n\n100 ea 1/2-13 hex nut 316';

describe('the part of a message that is new', () => {
  it('leaves out what an answer quotes, and the signature', () => {
    expect(newText('Re: RFQ', 'Need 5 more\n-- \nDana\n555 0100')).toBe('Need 5 more');
    expect(newText('Re: RFQ', 'Need 5 more\nOn Mon, Dana wrote:\n> 100 ea bolts')).toBe('Need 5 more');
    expect(newText('Re: Quote Q-1', 'Thanks, looks good.\n-----Original Message-----\n100 ea nuts')).toBe('Thanks, looks good.');
  });

  it('keeps a forwarded request', () => {
    expect(newText('FW: bolts', OUTLOOK)).toContain('100 ea 1/2-13 hex nut 316');
    expect(newText('Fwd: bolts', 'Dana\n--\nAcme Co\n\nOn Mon, Site wrote:\n> 100 ea bolts')).toContain('100 ea bolts');
  });

  it('keeps what "see below" points at', () => {
    expect(newText('bolts', 'Please quote the items below.\n-----Original Message-----\n100 ea nuts')).toContain('100 ea nuts');
  });

  it('keeps a list written under a line of dashes', () => {
    expect(newText('RFQ', 'Hi, please quote\n--\n100 ea nuts\n50 ea bolts')).toContain('50 ea bolts');
  });

  it.each([
    'Please quote the items below. Thanks, Bob 555-123-4567',
    'Please quote below by 12/5',
    'Can you price this for me?',
    'Can you price this for me?\nBob, 555-123-4567',
    'Please quote',
  ])('keeps the items when the part above only asks: %s', (above) => {
    expect(newText('bolts', `${above}\n\nOn Mon, Dec 1, 2026 at 9:00 AM Site <site@job.test> wrote:\n> 100 ea 3/8-16 hex nut`)).toContain('100 ea 3/8-16 hex nut');
  });

  it('knows the line above a quoted message when the mail program wrapped it', () => {
    const wrapped = 'On Mon, Dec 1, 2026 at 9:00 AM Site Person <site@job.test>\nwrote:\n> 100 ea nuts';
    expect(newText('Re: RFQ', `Need 5 more\n\n${wrapped}`)).toBe('Need 5 more');
    expect(newText('bolts', `Please quote the items below\n\n${wrapped}`)).toContain('100 ea nuts');
  });

  it('keeps an answer written under or between the quoted lines', () => {
    expect(newText('Re: RFQ', 'Hi, see my answers\nOn Mon, Dana wrote:\n> Which length?\n25 ea of the 2 inch\n> Thanks')).toBe(
      'Hi, see my answers\n25 ea of the 2 inch',
    );
  });
});
