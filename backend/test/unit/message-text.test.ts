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
});
