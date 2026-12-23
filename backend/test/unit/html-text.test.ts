import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import { htmlToText } from '../../src/modules/intake/html-text.js';

describe('text of an HTML email', () => {
  it('keeps the cells of a table apart, also when a cell holds paragraphs', () => {
    const html = `<html><head><style>td{color:red}</style></head><body><p>Hi, please&nbsp;quote:</p>
      <table><tr><th><p>Qty</p></th><th><p>Item</p></th><th>Part</th></tr>
      <tr><td><p>100</p></td><td><p>1/2-13 x 2 hex<br>bolt &amp; nut</p></td><td></td></tr>
      <tr><td>50<td>3/8 washer<td>W-38</table>
      <ul><li>25 nuts</li><li>5 rods</li></ul><div>Thanks</div><div>Dana</div></body></html>`;
    expect(htmlToText(html)).toBe(
      [
        'Hi, please quote:',
        '',
        'Qty | Item | Part',
        '100 | 1/2-13 x 2 hex bolt & nut |',
        '50 | 3/8 washer | W-38',
        '',
        '- 25 nuts',
        '- 5 rods',
        'Thanks',
        'Dana',
      ].join('\n'),
    );
  });

  it('reads a table inside a page layout, and marks quoted text', () => {
    const html = `<table><tr><td><div>Hello</div><table><tr><td>10</td><td>bolts</td></tr><tr><td>20</td><td>nuts</td></tr></table></td></tr></table>
      <blockquote><p>Old text</p><p>More</p></blockquote>`;
    expect(htmlToText(html)).toBe('Hello\n10 | bolts\n20 | nuts\n\n> Old text\n>\n> More');
  });

  it('copes with nesting made to break a parser', () => {
    const started = Date.now();
    for (const tag of ['<div>', '<table><tr><td>', '<blockquote>']) {
      expect(htmlToText(`${tag.repeat(50_000)}100 bolts`)).toContain('100 bolts');
    }
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('is what a mail without a text part gets', async () => {
    const mail = await simpleParser('Content-Type: text/html\r\n\r\n<b>x</b>', { skipHtmlToText: true });
    expect(mail.text || htmlToText(mail.html || '')).toBe('x');
  });
});
