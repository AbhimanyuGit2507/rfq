import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidecarClient } from '../../src/modules/understanding/sidecar.client.js';

const at = vi.hoisted(() => ({ url: '' }));
vi.mock('../../src/common/config.js', () => ({ getConfig: () => ({ SIDECAR_URL: at.url, INTERNAL_API_KEY: 'k' }) }));

let server: http.Server | undefined;
afterEach(() => void server?.close());

/** A document service that hangs up on the first `dropped` calls. */
async function clientOf(dropped: number, status = 200) {
  let calls = 0;
  server = http.createServer((req, res) => {
    calls++;
    if (calls <= dropped) return void req.socket.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json' }).end('{"sha256":"x","bytes":1,"pages":1,"templateVersion":"v"}');
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  at.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { client: new SidecarClient(), calls: () => calls };
}

describe('the document service', () => {
  it('is asked once more when the connection breaks', async () => {
    const { client, calls } = await clientOf(1);
    expect((await client.renderQuotePdf({ model: {} })).pages).toBe(1);
    expect(calls()).toBe(2);
  });

  it('is not asked again and again when it stays away', async () => {
    const { client, calls } = await clientOf(9);
    await expect(client.renderQuotePdf({ model: {} })).rejects.toThrow();
    expect(calls()).toBe(2);
  });

  it('is not asked again when it answered', async () => {
    const { client, calls } = await clientOf(0, 500);
    await expect(client.renderQuotePdf({ model: {} })).rejects.toThrow('HTTP 500');
    expect(calls()).toBe(1);
  });
});
