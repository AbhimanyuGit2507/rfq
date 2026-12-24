import crypto from 'node:crypto';

export interface Email {
  from?: string;
  to: string;
  subject: string;
  text: string;
  attachment?: { filename: string; contentType: string; content: Buffer };
  /** Marks a downloaded file as a draft the mail program should open for editing. */
  draft?: boolean;
}

/** A header value on one line: anything after a line break would become another header. */
const oneLine = (value: string) => value.replace(/[\r\n\0]+/g, ' ').trim();

const encodedWord = (value: string) => {
  const v = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  // Split by character so no encoded word cuts a letter in half or runs past the line limit.
  const chunks: string[] = [];
  let chunk = '';
  for (const ch of v) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((c) => `=?UTF-8?B?${Buffer.from(c).toString('base64')}?=`).join('\r\n ');
};

const base64Lines = (b: Buffer) => b.toString('base64').replace(/(.{76})/g, '$1\r\n');

export function buildMime(mail: Email): string {
  const boundary = `cd-${crypto.randomBytes(16).toString('hex')}`;
  const filename = mail.attachment ? oneLine(mail.attachment.filename).replace(/["\\]/g, '') : '';
  return [
    ...(mail.from ? [`From: ${oneLine(mail.from)}`] : []),
    `To: ${oneLine(mail.to)}`,
    `Subject: ${encodedWord(mail.subject)}`,
    ...(mail.draft ? ['X-Unsent: 1'] : []),
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(Buffer.from(mail.text.replace(/\r?\n/g, '\r\n'))),
    ...(mail.attachment
      ? [
          `--${boundary}`,
          `Content-Type: ${mail.attachment.contentType}; name="${filename}"`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; filename="${filename}"`,
          '',
          base64Lines(mail.attachment.content),
        ]
      : []),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}
