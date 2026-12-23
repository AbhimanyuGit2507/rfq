import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/v1': { target: `http://localhost:${process.env.PORT || 3001}`, changeOrigin: true },
      '/socket.io': { target: `http://localhost:${process.env.PORT || 3001}`, ws: true },
    },
  },
});

