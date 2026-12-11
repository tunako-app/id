import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not esbuild) so `emitDecoratorMetadata` works: Nest resolves constructor injection from it.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2022',
      },
    }),
  ],
  test: {
    include: ['test/**/*.spec.ts', 'src/**/*.spec.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    // Each file starts its own app on its own database; running them in parallel is fine but the
    // argon2 and RSA work is CPU heavy, so keep it modest.
    maxWorkers: 3,
  },
});
