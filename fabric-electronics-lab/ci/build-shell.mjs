import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import path from 'node:path';

const dist = path.resolve(process.env.E4S_SHELL_DIST ?? '.runtime/shell-dist');
await mkdir(dist, { recursive: true });
await build({
  entryPoints: ['src/shell/workspace.tsx'],
  outdir: dist,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['firefox140', 'chrome130'],
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  legalComments: 'eof',
});
await writeFile(path.join(dist, 'index.html'), [
  '<!doctype html>', '<html lang="en"><head><meta charset="UTF-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>Fabric Electronics Lab</title><link rel="stylesheet" href="/shell/workspace.css"></head>',
  '<body><div id="root"></div><script type="module" src="/shell/workspace.js"></script></body></html>', '',
].join('\n'));
