import { VerticalPackSchema } from '@cd/vertical-packs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import yaml from 'yaml';

/** Rule packs are checked while building, so the browser gets plain data and needs no parser. */
const rulePacks: Plugin = {
  name: 'rule-packs',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('.yaml')) return null;
    return { code: `export default ${JSON.stringify(VerticalPackSchema.parse(yaml.parse(code)))}`, map: null };
  },
};

/** The same addresses as in infra/Caddyfile: a page of the public site, or else the app. */
const addresses: Plugin = {
  name: 'addresses',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (/^\/(pricing|security|privacy|fasteners|pipe-valves-fittings|electrical)$/.test(path)) req.url = `${path}.html`;
      else if (path !== '/' && !/\.|^\/(@|v1|socket\.io|src|node_modules)/.test(path)) req.url = '/app.html';
      next();
    });
  },
};

export default defineConfig({
  plugins: [rulePacks, addresses, react(), tailwindcss()],
  build: {
    rollupOptions: { input: ['index.html', 'pricing.html', 'security.html', 'privacy.html', 'fasteners.html', 'pipe-valves-fittings.html', 'electrical.html', 'app.html'] },
  },
  server: {
    port: 5173,
    proxy: {
      '/v1': { target: `http://localhost:${process.env.PORT || 3001}`, changeOrigin: true },
      '/socket.io': { target: `http://localhost:${process.env.PORT || 3001}`, ws: true },
    },
  },
});
