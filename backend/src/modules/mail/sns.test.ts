import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isAmazonCertificate, isAmazonSns, isSignedByAmazon, type SnsMessage } from './sns.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const certificate = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const message = (over: Partial<SnsMessage> = {}): SnsMessage => ({
  Type: 'Notification',
  MessageId: 'm-1',
  TopicArn: 'arn:aws:sns:us-east-1:1:mail',
  Message: '{"a":1}',
  Timestamp: '2026-12-27T10:00:00.000Z',
  SignatureVersion: '2',
  SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem',
  Signature: '',
  ...over,
});
const sign = (text: string, hash = 'sha256') => crypto.sign(hash, Buffer.from(text), privateKey).toString('base64');

describe('a message from Amazon SNS', () => {
  it('is believed when its signature covers the fields Amazon documents', () => {
    const plain = message();
    plain.Signature = sign('Message\n{"a":1}\nMessageId\nm-1\nTimestamp\n2026-12-27T10:00:00.000Z\nTopicArn\narn:aws:sns:us-east-1:1:mail\nType\nNotification\n');
    expect(isSignedByAmazon(plain, certificate)).toBe(true);

    const named = message({ Subject: 'Hello', SignatureVersion: '1' });
    named.Signature = sign('Message\n{"a":1}\nMessageId\nm-1\nSubject\nHello\nTimestamp\n2026-12-27T10:00:00.000Z\nTopicArn\narn:aws:sns:us-east-1:1:mail\nType\nNotification\n', 'sha1');
    expect(isSignedByAmazon(named, certificate)).toBe(true);

    const start = message({ Type: 'SubscriptionConfirmation', Token: 't', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription' });
    start.Signature = sign(
      'Message\n{"a":1}\nMessageId\nm-1\nSubscribeURL\nhttps://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription\nTimestamp\n2026-12-27T10:00:00.000Z\nToken\nt\nTopicArn\narn:aws:sns:us-east-1:1:mail\nType\nSubscriptionConfirmation\n',
    );
    expect(isSignedByAmazon(start, certificate)).toBe(true);
  });

  it('is not believed when anything was changed, or the signature is missing or broken', () => {
    const real = message();
    real.Signature = sign('Message\n{"a":1}\nMessageId\nm-1\nTimestamp\n2026-12-27T10:00:00.000Z\nTopicArn\narn:aws:sns:us-east-1:1:mail\nType\nNotification\n');
    expect(isSignedByAmazon({ ...real, Message: '{"a":2}' }, certificate)).toBe(false);
    expect(isSignedByAmazon({ ...real, Signature: '' }, certificate)).toBe(false);
    expect(isSignedByAmazon({ ...real, SignatureVersion: '3' }, certificate)).toBe(false);
    expect(isSignedByAmazon(real, 'not a certificate')).toBe(false);
  });

  it('may only name addresses of Amazon', () => {
    expect(isAmazonSns('https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem')).toBe(true);
    expect(isAmazonSns('https://sns.cn-north-1.amazonaws.com.cn/x.pem')).toBe(true);
    for (const bad of [
      'http://sns.us-east-1.amazonaws.com/x.pem',
      'https://sns.us-east-1.amazonaws.com.evil.test/x.pem',
      'https://evil.test/sns.us-east-1.amazonaws.com/x.pem',
      'https://bucket.s3.amazonaws.com/x.pem',
      'https://sns.us-east-1.amazonaws.com:8443/x.pem',
      'https://user@sns.us-east-1.amazonaws.com/x.pem',
      'nonsense',
    ])
      expect(isAmazonSns(bad), bad).toBe(false);
  });

  it('is checked only with a certificate that Amazon published, not with anything else their server answers', () => {
    expect(isAmazonCertificate('https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem')).toBe(true);
    expect(isAmazonCertificate('https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-0a1b.pem')).toBe(true);
    for (const bad of [
      'https://sns.us-east-1.amazonaws.com/?Action=GetEndpointAttributes&EndpointArn=x&X-Amz-Signature=y',
      'https://sns.us-east-1.amazonaws.com/?x=/SimpleNotificationService-0a1b.pem',
      'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem?Action=GetEndpointAttributes',
      'https://sns.us-east-1.amazonaws.com/x.pem',
      'https://evil.test/SimpleNotificationService-0a1b.pem',
    ])
      expect(isAmazonCertificate(bad), bad).toBe(false);
  });
});
