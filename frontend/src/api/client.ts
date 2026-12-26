export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

let csrfTokenStore = '';

export function setCsrfToken(token: string): void {
  csrfTokenStore = token;
}

export function getCsrfToken(): string {
  return csrfTokenStore;
}

/** Changes on their way to the server. */
const underWay = new Map<string, Promise<unknown>>();

/** A second click while the first is still being saved gets the answer to the first, and is not saved twice. */
export function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method === 'GET' || init.signal || (init.body && typeof init.body !== 'string')) return request<T>(path, init);
  const key = `${method} ${path} ${init.body ?? ''}`;
  const same = underWay.get(key) as Promise<T> | undefined;
  if (same) return same;
  const sent = request<T>(path, init).finally(() => underWay.delete(key));
  underWay.set(key, sent);
  return sent;
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfTokenStore) {
    headers.set('X-CSRF-Token', csrfTokenStore);
  }

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  if (!res.ok) {
    let body: { error?: { code?: string; message?: string; details?: Record<string, unknown> } } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      body = {};
    }
    throw new ApiError(
      body.error?.code ?? 'INTERNAL',
      body.error?.message ?? 'The server could not do this right now. Try again in a minute.',
      res.status,
      body.error?.details,
    );
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

