import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
// The favicon is the app's icon from @tunako/ui, copied into public/ before every dev start or build: no hand copy.
const require = createRequire(import.meta.url);
mkdirSync(resolve(here, 'public'), { recursive: true });
copyFileSync(require.resolve('@tunako/ui/marks/id-icon.svg'), resolve(here, 'public/id-icon.svg'));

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
