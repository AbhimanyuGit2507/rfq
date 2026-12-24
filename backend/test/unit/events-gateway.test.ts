import { describe, expect, it, vi } from 'vitest';
import './env.js';
import { EventsGateway } from '../../src/modules/events/events.gateway.js';

const session = { tenantId: 't', userId: 'u', name: 'Dana' };
const connect = async (headers: Record<string, string>) => {
  const client = { handshake: { headers }, data: {}, join: vi.fn(), disconnect: vi.fn() };
  const gateway = new EventsGateway(
    { validateSession: async (t: string) => (t === 'good' ? session : null) } as never,
    { getClient: () => ({}) } as never,
  );
  await gateway.handleConnection(client as never);
  return client;
};

describe('a live connection', () => {
  it('survives a cookie that is not properly encoded', async () => {
    expect((await connect({ cookie: 'a=%' })).disconnect).toHaveBeenCalled();
    expect((await connect({ cookie: 'a=%; cd_session=good' })).disconnect).not.toHaveBeenCalled();
  });

  it('is refused from another website', async () => {
    expect((await connect({ cookie: 'cd_session=good', origin: 'https://elsewhere.test' })).disconnect).toHaveBeenCalled();
  });

  it('is closed, not fatal, when the session cannot be checked', async () => {
    const client = { handshake: { headers: { cookie: 'cd_session=x' } }, data: {}, join: vi.fn(), disconnect: vi.fn() };
    const gateway = new EventsGateway(
      { validateSession: async () => Promise.reject(new Error('database away')) } as never,
      { getClient: () => ({}) } as never,
    );
    await gateway.handleConnection(client as never);
    expect(client.disconnect).toHaveBeenCalled();
  });
});
