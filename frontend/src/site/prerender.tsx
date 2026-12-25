import React from 'react';
import { renderToString } from 'react-dom/server';
import { PAGES, type PageName } from './pages';

export function render(name: PageName): string {
  const Page = PAGES[name];
  return renderToString(
    <React.StrictMode>
      <Page />
    </React.StrictMode>,
  );
}
