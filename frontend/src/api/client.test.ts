import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from './client';

afterEach(() => vi.unstubAllGlobals());

function server() {
  const answers: Array<(status: number, body: unknown) => void> = [];
  const fetch = vi.fn(
    () => new Promise((resolve) => answers.push((status, body) => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })))),
  );
  vi.stubGlobal('fetch', fetch);
  return { fetch, answers };
}

describe('a double click', () => {
  it('saves once, and both clicks get the same answer', async () => {
    const { fetch, answers } = server();
    const first = apiFetch('/v1/quotes/1/buyer-link', { method: 'POST' });
    const second = apiFetch('/v1/quotes/1/buyer-link', { method: 'POST' });
    expect(fetch).toHaveBeenCalledTimes(1);
    answers[0]!(201, { token: 'a' });
    expect(await Promise.all([first, second])).toEqual([{ token: 'a' }, { token: 'a' }]);
  });

  it('does not hold back the same change made again later, also after a failure', async () => {
    const { fetch, answers } = server();
    const first = apiFetch('/v1/x', { method: 'POST' });
    answers[0]!(500, {});
    await expect(first).rejects.toThrow();
    const again = apiFetch('/v1/x', { method: 'POST' });
    answers[1]!(201, { ok: true });
    expect(await again).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('leaves different changes and plain reads alone', () => {
    const { fetch } = server();
    void apiFetch('/v1/x', { method: 'POST', body: '1' });
    void apiFetch('/v1/x', { method: 'POST', body: '2' });
    void apiFetch('/v1/x', { method: 'DELETE' });
    void apiFetch('/v1/x');
    void apiFetch('/v1/x');
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
