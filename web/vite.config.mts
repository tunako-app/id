import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const backend = process.env.ID_BACKEND ?? 'http://localhost:5100';

// `npm run dev:web` serves the SPA on :5173 and sends everything the server answers to the running ID.
export default defineConfig({
  root: here,
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  build: { outDir: resolve(here, 'dist'), emptyOutDir: true },
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      [
        '/api',
        '/config.json',
        '/auth',
        '/token',
        '/jwks',
        '/.well-known',
        '/session',
        '/interaction',
        '/saml',
        '/scim',
      ].map((p) => [p, { target: backend, changeOrigin: false }]),
    ),
  },
});
