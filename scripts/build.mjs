import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const media = path.join(root, 'media');

await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(path.join(dist, 'data'), { recursive: true });
await fs.mkdir(media, { recursive: true });

const commonNode = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: false,
  logLevel: 'info',
};

await build({
  ...commonNode,
  entryPoints: [path.join(root, 'src/extension.ts')],
  outfile: path.join(dist, 'extension.js'),
  external: ['vscode'],
});

await build({
  ...commonNode,
  entryPoints: [path.join(root, 'src/server.ts')],
  outfile: path.join(dist, 'server.js'),
});

await build({
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  entryPoints: [path.join(root, 'src/webview/webview.ts')],
  outfile: path.join(media, 'webview.js'),
});

await fs.copyFile(path.join(root, 'data/words.json'), path.join(dist, 'data/words.json'));
await fs.copyFile(path.join(root, 'src/webview/webview.css'), path.join(media, 'webview.css'));

const extensionSize = (await fs.stat(path.join(dist, 'extension.js'))).size;
const serverSize = (await fs.stat(path.join(dist, 'server.js'))).size;
const webviewSize = (await fs.stat(path.join(media, 'webview.js'))).size;
console.log(`build ok: extension.js=${(extensionSize / 1024).toFixed(1)}KiB server.js=${(serverSize / 1024).toFixed(1)}KiB webview.js=${(webviewSize / 1024).toFixed(1)}KiB`);
