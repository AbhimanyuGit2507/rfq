import { expect, it } from 'vitest';
import { senderCheck } from './sender-check.js';

const h = (line: string) => ({ key: line.split(':')[0]!.toLowerCase(), line });

it('reads the verdict of the last mail server', () => {
  expect(senderCheck([h('Authentication-Results: mx.google.com; dkim=pass; spf=pass; dmarc=pass (p=NONE) header.from=a.com')])).toBeNull();
  expect(senderCheck([h('Authentication-Results: mx.google.com; spf=softfail; dmarc=fail (p=NONE) header.from=a.com')])).toBe('fail');
  expect(senderCheck([h('Authentication-Results: spf=fail smtp.mailfrom=a.com; dkim=none; dmarc=none; compauth=fail reason=001')])).toBe('fail');
  expect(senderCheck([h('Subject: dmarc=fail')])).toBeNull();
  expect(senderCheck([])).toBeNull();
});

it('is not talked out of it by a verdict the sender wrote', () => {
  expect(senderCheck([h('Authentication-Results: mx; dmarc=fail'), h('Authentication-Results: mx; dmarc=pass')])).toBe('fail');
});
