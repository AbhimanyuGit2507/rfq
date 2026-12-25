import React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import '../index.css';
import { PAGES, type PageName } from './pages';

const root = document.getElementById('root')!;
const Page = PAGES[document.body.dataset.page as PageName];
const page = (
  <React.StrictMode>
    <Page />
  </React.StrictMode>
);
// The build writes each page into its file, so it can be read before this script has loaded.
if (root.firstElementChild) hydrateRoot(root, page);
else createRoot(root).render(page);
