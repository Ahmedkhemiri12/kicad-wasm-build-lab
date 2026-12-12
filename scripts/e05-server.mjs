// Disposable loopback fixture server for CI only. No account or production storage.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const MAX_FILE = 8 * 1024 * 1024;
const REVISION = 'x-pcbjam-file-revision';
const SAVE_SOURCE = 'x-pcbjam-file-source';
const CREATED = '2026-01-01T00:00:00.000Z';
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json'], ['.wasm', 'application/wasm'], ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'], ['.ico', 'image/x-icon'], ['.webp', 'image/webp'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.webmanifest', 'application/manifest+json'],
]);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function fixtureId(name) {
  const d = sha256(name);
  return [d.slice(0, 8), d.slice(8, 12), '4' + d.slice(13, 16),
    '8' + d.slice(17, 20), d.slice(20, 32)].join('-');
}

function body(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBytes(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FILE) throw Object.assign(new Error('Fixture body exceeds the qualification limit'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function staticFile(res, method, root, filename, immutable = false) {
  const absolute = path.resolve(root, '.' + filename);
  if (!absolute.startsWith(root + path.sep)) return false;
  const stat = await fs.stat(absolute).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!stat?.isFile()) return false;
  res.setHeader('Content-Type', MIME.get(path.extname(absolute)) || 'application/octet-stream');
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', immutable ? 'public, max-age=3600' : 'no-cache');
  // KiCad gunzips images.tar.gz itself. Serve the original bytes with no Content-Encoding.
  if (method === 'HEAD') res.end();
  else {
    const stream = createReadStream(absolute);
    stream.on('error', error => res.destroy(error));
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
  return true;
}

export async function startQualificationServer({ checkout, lab, artifacts, directory, gate, libraryRoute, attachSync }) {
  const dist = path.resolve(checkout, 'web/standalone/dist');
  artifacts = path.resolve(artifacts);
  const slug = 'gate-' + gate.toLowerCase();
  const project = {
    id: fixtureId(slug), scopeId: fixtureId('default'), scope: 'default', slug, name: 'Qualification ' + gate,
    createdAt: CREATED, updatedAt: CREATED,
  };
  const root = path.join(directory, 'project-state');
  const original = path.join(lab, 'fixtures/e05', gate.toLowerCase(), ...(gate === 'B' ? ['project'] : []));
  const files = new Map();
  const contents = new Map();
  const saves = [];
  const requests = [];
  const queues = new Map();
  await fs.mkdir(root, { recursive: true });

  async function seed(from, prefix = '') {
    for (const entry of (await fs.readdir(from, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) {
        await fs.mkdir(path.join(root, rel));
        await seed(path.join(from, entry.name), rel + '/');
      } else {
        if (!entry.isFile() || !/^[a-zA-Z0-9._/-]+$/.test(rel)) throw new Error('Unsupported qualification fixture path: ' + rel);
        const bytes = await fs.readFile(path.join(from, entry.name));
        if (bytes.length > MAX_FILE) throw new Error('Oversized qualification fixture: ' + rel);
        const digest = sha256(bytes);
        await fs.writeFile(path.join(root, rel), bytes);
        contents.set(rel, bytes);
        files.set(rel, { id: fixtureId(slug + '/' + rel), projectId: project.id, path: rel,
          size: bytes.length, contentType: 'application/octet-stream', revision: 1,
          createdAt: CREATED, updatedAt: CREATED, sha256: digest, initialSha256: digest });
      }
    }
  }
  await seed(original);
  if (![...files.keys()].some(name => name.endsWith('.kicad_pcb')) ||
      ![...files.keys()].some(name => name.endsWith('.kicad_sch'))) throw new Error('Gate fixture needs a PCB and schematic');

  const backend = {
    slug, root, requests, saves,
    file(pathname) { return files.get(pathname); },
  };
  const projectRoute = '/api/scopes/default/projects/' + slug;

  async function serve(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1:4173');
    const pathname = decodeURIComponent(url.pathname);
    if (requests.length < 4000) {
      const entry = { method: req.method, path: url.pathname + url.search, monotonicMs: Math.round(performance.now()) };
      requests.push(entry);
      res.on('finish', () => { entry.status = res.statusCode; });
    }
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');

    if (pathname === '/__qualification/state' && req.method === 'GET') {
      return body(res, 200, { slug, files: [...files.values()], saves, requests });
    }
    if (pathname === '/api/me' && req.method === 'GET') {
      const identity = typeof req.headers['x-pcbjam-user'] === 'string' &&
        /^ci-[a-z]+$/.test(req.headers['x-pcbjam-user']) ? req.headers['x-pcbjam-user'] : 'ci-runner';
      return body(res, 200, { user: { slug: identity, name: identity } });
    }
    if (pathname === '/api/scopes/default/projects' && req.method === 'GET') return body(res, 200, [project]);
    if (pathname === projectRoute && req.method === 'GET') {
      return body(res, 200, { project, files: [...files.values()], access: 'write' });
    }
    if (pathname === projectRoute + '/files' && req.method === 'GET') return body(res, 200, [...files.values()]);
    if (pathname.startsWith(projectRoute + '/files/')) {
      const name = pathname.slice((projectRoute + '/files/').length);
      const file = files.get(name);
      if (!file) return body(res, 404, { error: 'Unknown fixture file' });
      if (req.method === 'GET') {
        if (req.headers['x-pcbjam-ydoc-preload'] === '1') { res.writeHead(204); return res.end(); }
        const bytes = contents.get(name);
        res.writeHead(200, { [REVISION]: String(file.revision), 'Content-Type': file.contentType });
        return res.end(bytes);
      }
      if (req.method === 'PUT') {
        if (!/^[0-9]+$/.test(req.headers[REVISION] || '')) return body(res, 428, { error: 'A file base revision is required' });
        if (req.headers['content-type']?.split(';')[0] !== 'application/octet-stream') return body(res, 415, { error: 'Expected raw editor bytes' });
        const bytes = await readBytes(req);
        if (!bytes.length) return body(res, 400, { error: 'Cannot replace a fixture file with no bytes' });
        const expected = Number(req.headers[REVISION]);
        const publish = (queues.get(name) || Promise.resolve()).catch(() => undefined).then(async () => {
          if (file.revision !== expected) {
            res.setHeader(REVISION, String(file.revision));
            saves.push({ path: name, source: req.headers[SAVE_SOURCE] ?? null, expected, revision: file.revision, status: 409 });
            return body(res, 409, { current: file });
          }
          const dest = path.join(root, name);
          await fs.writeFile(dest + '.e05-tmp', bytes);
          await fs.rename(dest + '.e05-tmp', dest);
          contents.set(name, bytes);
          file.revision++;
          file.size = bytes.length;
          file.sha256 = sha256(bytes);
          file.updatedAt = new Date(Date.parse(CREATED) + file.revision * 1000).toISOString();
          saves.push({ path: name, source: req.headers[SAVE_SOURCE] ?? null, expected, revision: file.revision,
            status: 200, sha256: file.sha256, bytes: file.size });
          res.setHeader(REVISION, String(file.revision));
          body(res, 200, file);
        });
        queues.set(name, publish);
        try { return await publish; }
        finally { if (queues.get(name) === publish) queues.delete(name); }
      }
      return body(res, 405, { error: 'Unsupported fixture file method' });
    }
    if (libraryRoute && await libraryRoute(req, res, url)) return;
    if (pathname === '/api/scopes/default/libs' && req.method === 'GET') return body(res, 200, []);
    if (pathname === '/api/scopes/default/project-library' && req.method === 'POST') return body(res, 200, { lib: null });
    if (pathname === projectRoute + '/fonts' && req.method === 'GET') return body(res, 200, []);
    if (pathname.startsWith('/api/')) return body(res, 404, { error: 'Endpoint outside the qualification fixture API' });
    if (!['GET', 'HEAD'].includes(req.method)) return body(res, 405, { error: 'Expected GET or HEAD' });
    if (pathname.startsWith('/wasm/')) {
      const leaf = pathname.slice('/wasm'.length);
      if (await staticFile(res, req.method, artifacts, leaf, true)) return;
      return body(res, 404, { error: 'Artifact absent from exact editor result' });
    }
    if (await staticFile(res, req.method, dist, pathname === '/' ? '/index.html' : pathname, pathname.startsWith('/assets/'))) return;
    const appRoute = !path.posix.extname(pathname) || /^\/default\/projects\/[^/]+\/[^/]+\.kicad_(pcb|sch)$/.test(pathname);
    if (appRoute && await staticFile(res, req.method, dist, '/index.html')) return;
    body(res, 404, { error: 'No local asset' });
  }

  const server = http.createServer((req, res) => {
    serve(req, res).catch(error => {
      if (res.headersSent) { res.destroy(error); return; }
      body(res, error.status || 500, { error: String(error.message || error) });
    });
  });
  const sync = attachSync ? await attachSync(server, { gate, backend }) : null;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(4173, '127.0.0.1', resolve);
  });
  return {
    backend, sync, baseURL: 'http://127.0.0.1:4173',
    async close() {
      if (sync) await sync.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
