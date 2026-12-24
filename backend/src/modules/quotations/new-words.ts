const EARLIER_MAIL = /^(?:On .{5,200} wrote:|-{3,} ?Original Message ?-{3,}|_{10,}|From: .+)$/m;

const unquoted = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n')
    .trim();

/** What someone wrote in answer to an email, cut to a few lines. Most write above the mail they answer, some below it. */
export function newWords(body: string): string {
  const above = unquoted(body.split(EARLIER_MAIL)[0]!);
  // Only where the earlier mail is marked line by line can an answer below it be told from the mail itself.
  const text = above || (/^>/m.test(body) ? unquoted(body.replace(/^On .{5,200} wrote:$/m, '')) : '');
  return text.length > 400 ? `${text.slice(0, 400).trimEnd()}…` : text;
}
