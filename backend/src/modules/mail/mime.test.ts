import { describe, expect, it } from 'vitest';
import { buildMime } from './mime.js';

const headers = (mime: string) => mime.split('\r\n\r\n')[0]!.split('\r\n');

describe('an outgoing email', () => {
  it('cannot be given extra headers through the address or the subject', () => {
    const mime = buildMime({ to: 'a@b.test\r\nBcc: spy@evil.test', subject: 'Hi\nBcc: spy@evil.test', text: 'x' });
    expect(headers(mime).filter((h) => h.startsWith('Bcc:'))).toEqual([]);
  });

  it('keeps accents in the subject and body', () => {
    const mime = buildMime({ to: 'a@b.test', subject: 'Devis pour Zoé', text: 'Voilà\nmerci' });
    const subject = headers(mime).find((h) => h.startsWith('Subject:'))!;
    expect(Buffer.from(subject.match(/\?B\?([^?]+)\?=/)![1]!, 'base64').toString()).toBe('Devis pour Zoé');
    const body = mime.split('Content-Transfer-Encoding: base64\r\n\r\n')[1]!.split('\r\n--')[0]!;
    expect(Buffer.from(body, 'base64').toString()).toBe('Voilà\r\nmerci');
  });

  it('carries the attachment', () => {
    const mime = buildMime({ to: 'a@b.test', subject: 's', text: 't', attachment: { filename: 'Q-1.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') } });
    expect(mime).toContain('filename="Q-1.pdf"');
    expect(mime).toContain(Buffer.from('%PDF').toString('base64'));
  });
});
