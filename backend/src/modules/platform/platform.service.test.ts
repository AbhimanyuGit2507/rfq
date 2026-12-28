import { afterEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../common/logger.js', () => ({ logJson: log }));
vi.mock('../../common/config.js', () => ({ getConfig: () => ({ DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' }) }));

const { PlatformService } = await import('./platform.service.js');

describe('PlatformService', () => {
  afterEach(() => log.mockClear());

  it('outlives a database that goes away while the last connections are closing', async () => {
    const service = new PlatformService();
    await service.onApplicationShutdown();
    // What pg does when the server drops a connection that nobody is using
    expect(() => service.getPgPool().emit('error', new Error('terminating connection due to administrator command'), {} as never)).not.toThrow();
    expect(log).toHaveBeenCalledWith('warn', 'Database connection lost', { err: 'terminating connection due to administrator command' });
  });
});
