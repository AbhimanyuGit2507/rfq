import React from 'react';
import { Logo } from './HexMark';

/** The name on pages outside the app. It leads to the public site, which is not part of this app. */
export function Brand() {
  return (
    <a href="/" className="mb-10 inline-flex items-center gap-2.5 rounded">
      <Logo className="h-9 w-9" />
      <span className="wide text-lg font-semibold">Counterdesk</span>
    </a>
  );
}

/** One message and what to do next, for people who may not know Counterdesk. */
export function PublicNotice({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-white px-6 py-12">
      <div className="w-full max-w-sm">
        <Brand />
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="mt-2 text-slate-600">{text}</p>
        {children}
      </div>
    </main>
  );
}
