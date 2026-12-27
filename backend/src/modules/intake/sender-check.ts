/**
 * 'fail' when the mail server that took the email in found that it is not from the address it names (DMARC, or
 * Microsoft's own verdict). The header nearest the top was added last, by a server on our side of the internet.
 * A pass is not reported: a sender can write one into an email, and then it would be believed.
 */
export function senderCheck(headers: ReadonlyArray<{ key: string; line: string }>): 'fail' | null {
  const verdicts = headers.filter((h) => h.key === 'authentication-results' && /\b(?:dmarc|compauth)\s*=/i.test(h.line));
  return verdicts[0] && /\b(?:dmarc|compauth)\s*=\s*fail\b/i.test(verdicts[0].line) ? 'fail' : null;
}
