import crypto from 'node:crypto';

/** What Amazon SNS posts to a subscribed address. */
export interface SnsMessage {
  Type: string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
}

const NOTIFICATION = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const;
const SUBSCRIPTION = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'] as const;
const HASHES: Record<string, string> = { '1': 'RSA-SHA1', '2': 'RSA-SHA256' };

/** The certificate and the confirmation link come out of the message, so they may only lead to Amazon. */
export function isAmazonSns(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(u.hostname);
  } catch {
    return false;
  }
}

/** Any answer of Amazon's server could hold a stranger's key, so only the address where they publish their own counts. */
export function isAmazonCertificate(url: string): boolean {
  if (!isAmazonSns(url)) return false;
  const u = new URL(url);
  return /^\/SimpleNotificationService-[0-9a-f]+\.pem$/.test(u.pathname) && !u.search && !u.hash;
}

/** The signature covers these fields in this order, each as its name and its value on lines of their own. */
export function isSignedByAmazon(m: SnsMessage, certificate: string): boolean {
  const hash = HASHES[m.SignatureVersion];
  if (!hash || !m.Signature) return false;
  const fields = m.Type === 'Notification' ? NOTIFICATION : SUBSCRIPTION;
  const signed = fields
    .filter((f) => (m as unknown as Record<string, unknown>)[f] !== undefined)
    .map((f) => `${f}\n${(m as unknown as Record<string, string>)[f]}\n`)
    .join('');
  try {
    return crypto.verify(hash, Buffer.from(signed), crypto.createPublicKey(certificate), Buffer.from(m.Signature, 'base64'));
  } catch {
    return false;
  }
}
