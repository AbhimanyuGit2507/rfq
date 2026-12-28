import React from 'react';
import { Logo } from '../components/HexMark';
import { COMPANY } from './company';
import { UpdatesForm } from './UpdatesForm';

const LINKS = [
  ['/#how', 'How it works'],
  ['/#products', 'Products'],
  ['/#erp', 'ERPs'],
  ['/pricing', 'Pricing'],
  ['/security', 'Security'],
] as const;

export function Frame({ children, onBlue = false }: { children: React.ReactNode; onBlue?: boolean }) {
  return (
    <div className="bg-white text-base text-slate-900">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-3 focus:z-20 focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-blue-700">
        Skip to the page
      </a>
      <header className={onBlue ? 'rail bg-blue-900 text-white' : 'border-b border-slate-200'}>
        <div className="site flex flex-wrap items-center gap-x-8 gap-y-1 py-4">
          <a href="/" className="flex items-center gap-2.5 py-1">
            <Logo className="h-8 w-8" reversed={onBlue} />
            <span className="wide text-lg font-semibold">Counterdesk</span>
          </a>
          <nav aria-label="Main" className="order-last -mx-2 flex w-full gap-x-0 min-[420px]:gap-x-2 sm:order-none sm:w-auto sm:flex-1">
            {LINKS.map(([href, label]) => (
              <a key={href} href={href} className={`whitespace-nowrap rounded-lg px-2 py-2 text-[0.8125rem] sm:text-sm font-medium ${onBlue ? 'text-blue-100 hover:text-white' : 'text-slate-700 hover:text-slate-950'} hover:underline`}>
                {label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <a href="/login" className={`rounded-lg px-3 py-2 text-sm font-medium hover:underline ${onBlue ? 'text-white' : 'text-blue-700'}`}>
              Sign in
            </a>
            <a href="/#pilot" className={`site-btn hidden sm:inline-flex ${onBlue ? 'site-btn-white' : 'site-btn-blue'}`}>
              Request a pilot
            </a>
          </div>
        </div>
      </header>
      <main id="main">{children}</main>
      <footer className="rail bg-blue-950 text-blue-100">
        <div className="site flex flex-col gap-8 py-12 sm:flex-row sm:items-start sm:justify-between">
          <div className="max-w-xs">
            <div className="flex items-center gap-2.5 text-white">
              <Logo className="h-7 w-7" reversed />
              <span className="wide font-semibold">Counterdesk</span>
            </div>
            <p className="mt-3 text-sm">Priced quotes from buyers’ emails, for any company that sells from a list of items.</p>
            {COMPANY.name && (
              <address className="mt-4 text-sm not-italic">
                {COMPANY.name}
                {COMPANY.address && <span className="block">{COMPANY.address}</span>}
                {COMPANY.email && (
                  <a href={`mailto:${COMPANY.email}`} className="block py-1 underline hover:text-white">
                    {COMPANY.email}
                  </a>
                )}
              </address>
            )}
          </div>
          <UpdatesForm />
          <nav aria-label="Footer" className="-my-2 grid grid-cols-2 gap-x-12 text-sm">
            {[...LINKS.filter(([href]) => href !== '/#products'), ['/fasteners', 'Fasteners'], ['/pipe-valves-fittings', 'Pipe, valves, fittings'], ['/electrical', 'Electrical supplies'], ['/#questions', 'Questions'], ['/#pilot', 'Request a pilot'], ['/privacy', 'Privacy'], ['/login', 'Sign in']].map(([href, label]) => (
              <a key={href} href={href} className="py-2 hover:text-white hover:underline">
                {label}
              </a>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}

/** A photo in two sizes. The text says what is in it. */
export function Photo({ name, sizes, alt, width, height, widths = [560, 960], className = '' }: { name: string; sizes: string; alt: string; width: number; height: number; widths?: [number, number]; className?: string }) {
  return (
    <img
      src={`/site/${name}-${widths[1]}.webp`}
      srcSet={widths.map((w) => `/site/${name}-${w}.webp ${w}w`).join(', ')}
      sizes={sizes}
      width={width}
      height={height}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={className}
    />
  );
}
