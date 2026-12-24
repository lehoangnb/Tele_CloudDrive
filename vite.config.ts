import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Emits /sw.js with the list of files the app needs to start; lazy chunks such as the Office viewers stay online-only. */
function serviceWorker(): Plugin {
  return {
    name: 'service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const needed = new Set<string>();
      const add = (name: string) => {
        const file = bundle[name];
        if (needed.has(name) || file?.type !== 'chunk') return;
        needed.add(name);
        file.imports.forEach(add);
      };
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' ? file.isEntry : /\.(css|woff2)$/.test(file.fileName)) {
          if (file.type === 'chunk') add(file.fileName);
          else needed.add(file.fileName);
        }
      }
      const source = readFileSync('web/sw.js', 'utf8');
      const hash = createHash('sha256').update(source);
      for (const f of ['web/index.html', 'web/public/theme.js', 'web/public/icon.svg']) hash.update(readFileSync(f));
      const files = ['/', '/theme.js', '/icon.svg', ...[...needed].sort().map((f) => `/${f}`)];
      const version = hash.update(files.join()).digest('hex').slice(0, 12);
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: source.replace('__VERSION__', () => version).replace('__FILES__', () => JSON.stringify(files)),
      });
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [react(), serviceWorker()],
  // Lets a worker load each picture decoder only when it is needed.
  worker: { format: 'es' },
  build: { outDir: '../dist/web', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8080' } },
});
