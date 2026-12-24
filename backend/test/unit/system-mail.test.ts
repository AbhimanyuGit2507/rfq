import { describe, expect, it } from 'vitest';
import { systemMail } from '../../src/modules/mail/system-mail.js';

const invite = systemMail({
  title: 'You can now sign in',
  lines: ['Hello <b>Rae</b>, you now have a sign-in for Bolts & Co on Counterdesk.'],
  button: { label: 'Choose your password', url: 'https://app.test/set-password#abc' },
  after: 'The link works once.',
});

describe('mail from Counterdesk', () => {
  it('says the same in plain text and in the designed version', () => {
    for (const part of [invite.text, invite.html]) {
      expect(part).toContain('https://app.test/set-password#abc');
      expect(part).toContain('The link works once.');
    }
    expect(invite.text).toContain('Bolts & Co');
  });

  it('never lets a name become part of the page', () => {
    expect(invite.html).toContain('Hello &lt;b&gt;Rae&lt;/b&gt;');
    expect(invite.html).toContain('Bolts &amp; Co');
    expect(invite.html).not.toContain('<b>Rae');
  });

  it('loads nothing from elsewhere, so it opens the same with pictures blocked', () => {
    expect(invite.html).not.toMatch(/<img|<link|@import|url\(/);
  });
});
