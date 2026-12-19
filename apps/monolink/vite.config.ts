import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, normalizePath } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));

const repo = resolve(root, '../..');

export default defineConfig({
  root,
  base: './',
  plugins: [react(), {
    name: 'monolink-separate-from-daw',
    generateBundle(_options, bundle) {
      const sourcePrefix = normalizePath(resolve(repo, 'src')) + '/';
      for (const entry of Object.values(bundle)) {
        if (entry.type !== 'chunk') continue;
        for (const id of Object.keys(entry.modules)) {
          if (!id.startsWith(sourcePrefix)) continue;
          const module = id.slice(sourcePrefix.length);
          if (/^(?:App\.tsx|main\.tsx|store\/|engine\/(?!lanCompanionLink\.ts$))/.test(module)) {
            this.error(`MonoLink must not bundle MONOLITH DAW module ${module}`);
          }
        }
      }
    },
  }],
  build: { outDir: resolve(root, 'dist'), emptyOutDir: true },
  server: { fs: { allow: [repo] } },
});
