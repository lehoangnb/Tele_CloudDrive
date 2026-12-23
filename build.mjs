// Bundles the server into one dependency-free file and builds the web client.
import { build as esbuild } from 'esbuild';
import { build as vite } from 'vite';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
await vite({ logLevel: 'warn' });
await esbuild({
  entryPoints: ['server/main.ts'],
  outfile: 'dist/server.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  define: { 'process.env.APP_VERSION': JSON.stringify(version) },
  // Optional native speed-ups of the SSH library, which does without them.
  external: ['*.node', 'cpu-features'],
  logLevel: 'info',
});
