import React from 'react';
import { Frame } from './Frame';

/** A page of text: one column, headings on the left where there is room. */
export function Document({ title, intro, children }: { title: string; intro: string; children: React.ReactNode }) {
  return (
    <Frame>
      <div className="site py-14 lg:py-20">
        <h1 className="site-h1 max-w-3xl">{title}</h1>
        <p className="mt-5 max-w-prose text-lg leading-relaxed text-slate-700">{intro}</p>
        <div className="mt-12 divide-y divide-slate-200 border-y border-slate-200">{children}</div>
      </div>
    </Frame>
  );
}

export function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-x-16 gap-y-3 py-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <h2 className="text-xl font-semibold text-balance">{title}</h2>
      <div className="max-w-prose space-y-3 leading-relaxed text-slate-700">{children}</div>
    </section>
  );
}
