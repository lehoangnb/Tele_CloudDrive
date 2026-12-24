// Bundles the server into one dependency-free file and builds the web client.
import { build as esbuild } from 'esbuild';
import { build as vite } from 'vite';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
await vite({ logLevel: 'warn' });
// The server sends these copies to browsers that take them, which is all of them; Brotli only works over HTTPS.
const assets = 'dist/web/assets';
for (const name of readdirSync(assets).filter((f) => /\.(js|css)$/.test(f))) {
  const data = readFileSync(`${assets}/${name}`);
  if (data.length < 1024) continue;
  writeFileSync(`${assets}/${name}.br`, brotliCompressSync(data));
  writeFileSync(`${assets}/${name}.gz`, gzipSync(data, { level: 9 }));
}
await esbuild({
  entryPoints: ['server/main.ts'],
  outfile: 'dist/server.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  define: {
    'process.env.APP_VERSION': JSON.stringify(version),
    'process.env.MTCUTE_WASM': JSON.stringify(readFileSync('node_modules/@mtcute/wasm/mtcute.wasm', 'base64')),
    'process.env.MTCUTE_WASM_SIMD': JSON.stringify(readFileSync('node_modules/@mtcute/wasm/mtcute-simd.wasm', 'base64')),
  },
  // Optional native speed-ups of the SSH library, which does without them.
  external: ['*.node', 'cpu-features'],
  // Only used when running from source.
  logOverride: { 'empty-import-meta': 'silent' },
  logLevel: 'info',
});
