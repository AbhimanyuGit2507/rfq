import net from 'node:net';
import nodemailer from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { bulkFailure } from './system-mail.service.js';

/** What nodemailer itself reports when a mail server behaves like this. */
async function failureOf(answer: (line: string, sock: net.Socket) => string | null, port?: number) {
  const server = net.createServer((sock) => {
    let inBody = false;
    sock.on('error', () => undefined);
    sock.write('220 test\r\n');
    sock.on('data', (chunk) => {
      const text = chunk.toString();
      if (inBody && !text.includes('\r\n.\r\n')) return;
      for (const line of inBody ? ['BODY'] : text.split('\r\n').filter(Boolean)) {
        const reply = answer(line, sock);
        if (reply === null) return void sock.destroy();
        inBody = /^DATA/.test(line) && reply.startsWith('354');
        sock.write(`${reply}\r\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const mail = nodemailer.createTransport({ host: '127.0.0.1', port: port ?? (server.address() as net.AddressInfo).port, ignoreTLS: true, greetingTimeout: 300, connectionTimeout: 300 });
  try {
    await mail.sendMail({ from: 'a@us.test', to: 'b@them.test', subject: 'x', text: 'y' });
    return { is: 'sent' };
  } catch (err) {
    return bulkFailure(err);
  } finally {
    server.close();
  }
}
const usual = (line: string) => (/^DATA/.test(line) ? '354 go' : '250 ok');
const at = (command: string, reply: string | null) => (line: string) => (line.startsWith(command) ? reply : usual(line));

describe('why one of many mails did not go out', () => {
  it('is a server that cannot be reached: nothing was sent, so everyone waits', async () => {
    expect(await failureOf(usual, 1)).toMatchObject({ is: 'later' });
    expect(bulkFailure(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT', command: 'CONN' }))).toMatchObject({ is: 'later' });
    expect(bulkFailure(Object.assign(new Error('getaddrinfo'), { code: 'EDNS', originalCode: 'ENOTFOUND', command: 'CONN' }))).toMatchObject({ is: 'later' });
  });

  it('is a connection that broke after the text was handed over: it may have arrived', async () => {
    expect(await failureOf(at('BODY', null))).toMatchObject({ is: 'unknown' });
    expect(bulkFailure(Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' }))).toMatchObject({ is: 'unknown' });
  });

  it('is the address, for good or for now', async () => {
    expect(await failureOf(at('RCPT', '550 no such user'))).toMatchObject({ is: 'refused' });
    expect(await failureOf(at('RCPT', '450 mailbox busy'))).toMatchObject({ is: 'postponed' });
  });

  it('is the sender or the account, which would be the same for the next address', async () => {
    expect(await failureOf(at('MAIL', '553 sender not verified'))).toMatchObject({ is: 'stopped' });
    expect(await failureOf(at('DATA', '554 not allowed'))).toMatchObject({ is: 'stopped' });
    expect(await failureOf(at('MAIL', '451 try later'))).toMatchObject({ is: 'later' });
  });
});
