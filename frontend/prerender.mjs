/** Writes the public pages into their files after the build, so search engines and slow phones get text at once. */
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'vite';

const FILES = {
  home: ['index.html', '/'],
  pricing: ['pricing.html', '/pricing'],
  security: ['security.html', '/security'],
  privacy: ['privacy.html', '/privacy'],
  fasteners: ['fasteners.html', '/fasteners'],
  pipe: ['pipe-valves-fittings.html', '/pipe-valves-fittings'],
  electrical: ['electrical.html', '/electrical'],
};
// The public address is only known where it is built for. Without it the pages work, but links to them show no picture.
const given = (process.env.SITE_URL ?? '').replace(/\/$/, '');
const site = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(given) ? given : '';
if (given && !site) console.warn(`SITE_URL is left out of the pages: ${given} does not look like https://www.example.com`);

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const { render } = await vite.ssrLoadModule('/src/site/prerender.tsx');
  for (const [name, [file, path]] of Object.entries(FILES)) {
    const address = site
      ? `<link rel="canonical" href="${site}${path}" />\n    <meta property="og:url" content="${site}${path}" />\n    <meta property="og:image" content="${site}/site/share.png" />\n    <meta name="twitter:card" content="summary_large_image" />`
      : '';
    const html = readFileSync(`dist/${file}`, 'utf8');
    for (const mark of ['<!--page-->', '<!--address-->']) if (!html.includes(mark)) throw new Error(`${file} has no ${mark}`);
    writeFileSync(`dist/${file}`, html.replace('<!--page-->', () => render(name)).replace('<!--address-->', address));
  }
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Object.values(FILES)
    .map(([, path]) => `<url><loc>${site}${path}</loc></url>`)
    .join('')}</urlset>\n`;
  if (site) writeFileSync('dist/sitemap.xml', sitemap);
  // Quotes are not listed here: this file is public, and their pages carry noindex themselves.
  writeFileSync('dist/robots.txt', `User-agent: *\nDisallow: /v1/\n${site ? `Sitemap: ${site}/sitemap.xml\n` : ''}`);
} finally {
  await vite.close();
}
