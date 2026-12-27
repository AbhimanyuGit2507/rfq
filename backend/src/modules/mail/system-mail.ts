const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface SystemMail {
  title: string;
  lines: string[];
  button?: { label: string; url: string };
  after?: string;
  /** Only for mail that people signed up for: who sends it, why they get it and how to stop it. */
  footer?: { lines: string[]; leave: { label: string; url: string } };
}

/**
 * One message, in plain text and designed. The design is tables and inline styles because Outlook reads
 * little else, and it loads nothing, so it looks the same where pictures are blocked.
 */
export function systemMail({ title, lines, button, after, footer }: SystemMail): { text: string; html: string } {
  const paragraph = (s: string, colour: string) => `<p style="margin:0 0 16px;color:${colour};font-size:16px;line-height:24px">${escape(s)}</p>`;
  const small = (html: string) => `<p style="margin:0 0 8px;color:#59617a;font-size:13px;line-height:20px">${html}</p>`;
  const url = button ? escape(button.url) : '';
  const text = [
    ...lines,
    ...(button ? [`${button.label}:\n${button.url}`] : []),
    ...(after ? [after] : []),
    ...(footer ? [...footer.lines, `${footer.leave.label}: ${footer.leave.url}`] : []),
  ];
  return {
    text: `${text.join('\n\n')}\n`,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title></head>
<body style="margin:0;background:#eceef4;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eceef4"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:9px">
<tr><td style="background:#161f57;border-radius:9px 9px 0 0;padding:18px 32px;color:#ffffff;font-size:18px;font-weight:bold">Counterdesk</td></tr>
<tr><td style="padding:32px">
<h1 style="margin:0 0 16px;color:#151a29;font-size:24px;line-height:30px">${escape(title)}</h1>
${lines.map((l) => paragraph(l, '#151a29')).join('\n')}
${button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr><td style="background:#2d3fb0;border-radius:6px"><a href="${url}" style="display:inline-block;padding:12px 24px;color:#ffffff;font-size:16px;font-weight:bold;text-decoration:none">${escape(button.label)}</a></td></tr></table>` : ''}
${after ? paragraph(after, '#59617a') : ''}
${button ? `<p style="margin:0;color:#59617a;font-size:13px;line-height:20px;word-break:break-all">If the button does not work, open ${url}</p>` : ''}
</td></tr></table>
${footer ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px"><tr><td style="padding:20px 32px">${footer.lines.map((l) => small(escape(l))).join('')}${small(`<a href="${escape(footer.leave.url)}" style="color:#2d3fb0">${escape(footer.leave.label)}</a>`)}</td></tr></table>` : ''}
</td></tr></table>
</body></html>`,
  };
}
