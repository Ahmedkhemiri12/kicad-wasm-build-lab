import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createBrotliCompress, createGzip } from 'node:zlib';

export const origin = 'https://127.0.0.1:4173';
const socketOrigin = 'wss://127.0.0.1:4173';
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json'], ['.wasm', 'application/wasm'], ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'], ['.ico', 'image/x-icon'], ['.webp', 'image/webp'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.webmanifest', 'application/manifest+json'],
]);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function securityHeaders(html, allowSocket, allowSameOriginFrame) {
  const scriptHashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs]) => !/\bsrc\s*=/.test(attrs))
    .map(([, , code]) => "'sha256-" + createHash('sha256').update(code.replace(/\r\n?/g, '\n')).digest('base64') + "'");
  const connect = allowSocket ? "connect-src 'self' " + socketOrigin : "connect-src 'self'";
  return {
    'Content-Security-Policy': [
      "default-src 'self'", connect,
      ["script-src 'self' 'wasm-unsafe-eval'", ...scriptHashes].join(' '),
      "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:", "font-src 'self' data:",
      "worker-src 'self' blob:",
      allowSameOriginFrame ? "frame-src 'self'" : "frame-src 'none'",
      allowSameOriginFrame ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
      "object-src 'none'", "form-action 'self'", "base-uri 'none'",
    ].join('; '),
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { file, bytes: (await stat(file)).size, sha256: hash.digest('hex') };
}

async function indexAssets(dir, prefix, output, assets) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    const url = prefix + '/' + entry.name;
    if (entry.isDirectory()) {
      await indexAssets(file, url, output, assets);
    } else if (entry.isFile()) {
      const row = { raw: await digest(file) };
      if (/\.(?:m?js|wasm|css)$/.test(file) && (url.startsWith('/wasm/') || url.startsWith('/assets/'))) {
        for (const [encoding, create] of [
          ['br', () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })],
          ['gzip', () => createGzip({ level: 9 })],
        ]) {
          const compressed = path.join(output, sha256(url) + '.' + encoding);
          await pipeline(createReadStream(file), create(), createWriteStream(compressed, { flags: 'wx' }));
          row[encoding] = await digest(compressed);
        }
      }
      assets.set(url, row);
    }
  }
}

function preferredEncoding(header, row) {
  if (!row.br) return 'raw';
  const hints = new Map();
  for (const entry of (header || '').toLowerCase().split(',')) {
    const [encoding, parameter] = entry.trim().split(';');
    if (!encoding) continue;
    const value = Number(parameter?.match(/^\s*q=([0-9.]+)\s*$/)?.[1] ?? (parameter ? 0 : 1));
    hints.set(encoding, Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0);
  }
  const br = hints.get('br') ?? hints.get('*') ?? 0;
  const gzip = hints.get('gzip') ?? hints.get('*') ?? 0;
  const raw = hints.get('identity') ?? (hints.get('*') === 0 ? 0 : 1);
  if (br > 0 && br >= gzip && br >= raw) return 'br';
  if (gzip > 0 && gzip >= raw) return 'gzip';
  return raw > 0 ? 'raw' : null;
}

export function json(res, code, body) {
  const encoded = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': encoded.length });
  res.end(encoded);
}

export async function makeStaticHost({ dist, editorDir, compressedDir, tlsDir, route, wasmRoot, allowSocket = false, shellDist }) {
  if (!/^\/wasm\/[a-f0-9]{64}$/.test(wasmRoot)) throw new Error('Expected content-addressed WASM bundle path');
  const assets = new Map();
  await mkdir(compressedDir, { recursive: false });
  await indexAssets(dist, '', compressedDir, assets);
  await indexAssets(editorDir, wasmRoot, compressedDir, assets);
  if (shellDist) await indexAssets(shellDist, '/shell', compressedDir, assets);
  const html = await readFile(assets.get('/index.html').raw.file, 'utf8');
  const headers = securityHeaders(html, allowSocket, !!shellDist);
  const requests = [];
  const server = https.createServer({
    cert: await readFile(path.join(tlsDir, 'cert.pem')),
    key: await readFile(path.join(tlsDir, 'key.pem')),
  }, async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (url.origin !== origin || req.headers.host !== new URL(origin).host) return json(res, 421, { error: 'Unexpected host' });
      const pathname = url.pathname;
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.setHeader('Cache-Control', 'no-store');
      const observed = { method: req.method, pathname };
      requests.push(observed);
      res.on('finish', () => {
        observed.status = res.statusCode;
        observed.encoding = res.getHeader('Content-Encoding') ?? 'identity';
        observed.contentLength = Number(res.getHeader('Content-Length') ?? 0);
      });
      if (route && await route(req, res, url)) return;
      if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, { error: 'Expected GET or HEAD' });
      if (pathname.startsWith('/help/')) {
        const body = pathname.startsWith('/help/source')
          ? 'Corresponding source: PCBJam ad61129194b6ab81250d13692797ca4657729373. Qualification receipts include the source diff and cache binding.'
          : 'Fabric Electronics laboratory. Editor diagnostics and documentation are served locally.';
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      const appRoute = pathname === '/' || /^\/default\/projects\/[^/]+(?:\/[^/]+\.kicad_(pcb|sch))?$/.test(pathname);
      const shellPage = shellDist && pathname === '/workspace' ? assets.get('/shell/index.html') : null;
      const row = shellPage ?? assets.get(pathname) ?? (appRoute ? assets.get('/index.html') : null);
      if (!row) return json(res, 404, { error: 'Local path not found' });
      const selected = preferredEncoding(req.headers['accept-encoding'], row);
      if (!selected) return json(res, 406, { error: 'No accepted encoding' });
      const representation = row[selected];
      res.setHeader('Content-Type', MIME.get(path.extname(row.raw.file)) ?? 'application/octet-stream');
      res.setHeader('Content-Length', representation.bytes);
      if (pathname.startsWith('/wasm/') || pathname.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      if (row.br) res.setHeader('Vary', 'Accept-Encoding');
      if (selected !== 'raw') res.setHeader('Content-Encoding', selected);
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(representation.file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else json(res, 500, { error: 'Local server error' });
    }
  });
  const inventory = Object.fromEntries([...assets]
    .filter(([, row]) => row.br)
    .map(([url, row]) => [url, Object.fromEntries(Object.entries(row)
      .map(([encoding, { bytes, sha256: hash }]) => [encoding, { bytes, sha256: hash }]))]));
  return {
    server, headers, inventory, requests,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(4173, '127.0.0.1', resolve);
    }),
    close: () => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
