import net from 'node:net';

export interface FakeSmtp {
  port: number;
  mails: string[];
  /** Waits for the next message to an address and takes it out. */
  mailTo(address: string): Promise<string>;
  close(): void;
}

/** Just enough of a mail server to receive a message. */
export async function fakeSmtp(): Promise<FakeSmtp> {
  const mails: string[] = [];
  const server = net.createServer((sock) => {
    let data = '';
    let inBody = false;
    sock.write('220 test\r\n');
    sock.on('data', (chunk) => {
      data += chunk.toString();
      if (inBody) {
        if (!data.includes('\r\n.\r\n')) return;
        mails.push(data.replace(/=\r\n/g, '').replace(/=3D/g, '='));
        inBody = false;
        data = '';
        return void sock.write('250 ok\r\n');
      }
      for (const line of data.split('\r\n').slice(0, -1)) {
        if (/^DATA/i.test(line)) {
          inBody = true;
          sock.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
      data = '';
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    mails,
    async mailTo(address) {
      for (let i = 0; i < 50; i++) {
        const found = mails.findIndex((m) => m.includes(`\nTo: ${address}`));
        if (found >= 0) return mails.splice(found, 1)[0]!;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`No mail to ${address}`);
    },
    close: () => void server.close(),
  };
}
