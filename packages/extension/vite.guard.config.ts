import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * page-guard.js is injected with chrome.scripting.executeScript({ files }), which does not accept a module:
 * it must be a single file, without import. Runs after the main build, in the same dist.
 */
export default defineConfig({
  root: __dirname,
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    target: 'es2022',
    lib: {
      entry: path.resolve(__dirname, 'src/page/guard.ts'),
      formats: ['iife'],
      name: 'levitatePageGuard',
      fileName: () => 'page-guard.js',
    },
    // The guard uses only the rules in security.ts; without this the tool schemas would come along.
    rollupOptions: {
      treeshake: { moduleSideEffects: (id) => id.endsWith('/src/page/guard.ts') },
    },
  },
});
