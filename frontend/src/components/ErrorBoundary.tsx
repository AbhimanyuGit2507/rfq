import React from 'react';
import { apiFetch } from '../api/client';

/** Record ids and link tokens in an address are nobody's business but ours. */
const pageName = () =>
  window.location.pathname
    .split('/')
    .map((part) => (/^[0-9a-f-]{16,}$/i.test(part) || part.length > 30 ? ':id' : part))
    .join('/');

export function reportClientError(err: unknown): void {
  const e = err instanceof Error ? err : new Error('Unknown');
  // The message stays here: it can hold a buyer's words. Only where it broke is sent.
  const stack = (e.stack ?? '').split('\n').filter((l) => /^\s*at /.test(l)).slice(0, 30).join('\n');
  void apiFetch('/v1/client-errors', {
    method: 'POST',
    body: JSON.stringify({ name: e.name.slice(0, 80), page: pageName().slice(0, 200), stack: stack.slice(0, 8_000) }),
  }).catch(() => undefined);
}

/** Says what to do when a page breaks, instead of leaving it white. */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(err: unknown) {
    reportClientError(err);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex min-h-dvh items-center justify-center bg-slate-100 p-6">
        <div role="alert" className="max-w-sm">
          <h1 className="text-xl font-semibold">This page stopped working</h1>
          <p className="mt-2 text-sm text-slate-600">What you saved is safe. Load the page again to go on.</p>
          <button type="button" onClick={() => window.location.reload()} className="btn btn-primary mt-5">
            Load again
          </button>
        </div>
      </div>
    );
  }
}
