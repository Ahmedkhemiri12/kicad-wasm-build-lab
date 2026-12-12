import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createControlPlane, HttpError, JwtAuthority, requireProject, S3ObjectStore } from '../../src/control/index.ts';
import { makeStaticHost, json, origin, sha256 } from '../../src/web/static-host.mjs';
import { makeBrowser, openEditor } from './editor.mjs';

const env = process.env;
assert.equal(env.GITHUB_ACTIONS, 'true');
assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted');
const proof = { status: 'FAIL', files: [], editors: [], external: [] };
let pool;
let s3;
let host;
let browser;
try {
  const checkpoint = JSON.parse(await readFile(env.E2_BROWSER_CHECKPOINT, 'utf8'));
  assert.equal(checkpoint.databaseSchema, 'e2_qualification');
  assert.equal(checkpoint.objectDriver, 's3');
  assert.equal(checkpoint.bucket, env.E2_S3_BUCKET);
  const database = new URL(env.DATABASE_URL);
  const endpoint = new URL(env.E2_S3_URL);
  assert.equal(database.hostname, '127.0.0.1');
  assert.equal(endpoint.hostname, '127.0.0.1');

  pool = new pg.Pool({ connectionString: env.DATABASE_URL, options: '-c search_path=e2_qualification' });
  s3 = new S3Client({ region: 'us-east-1', endpoint: endpoint.href, forcePathStyle: true,
    credentials: { accessKeyId: env.E2_S3_ACCESS_KEY, secretAccessKey: env.E2_S3_SECRET_KEY }, requestChecksumCalculation: 'WHEN_REQUIRED' });
  const auth = new JwtAuthority({ pool, secret: env.E2_JWT_SECRET });
  const store = new S3ObjectStore(s3, checkpoint.bucket, checkpoint.prefix);
  const { handler, service } = createControlPlane({ pool, auth, store });

  const base = '/api/scopes/default/projects/restored';
  const realApi = '/api/v1/electronics_projects/' + checkpoint.projectId + '/snapshots/' + checkpoint.snapshotId;
  const fileId = file => {
    const d = sha256(checkpoint.projectId + '/' + file);
    return [d.slice(0, 8), d.slice(8, 12), '4' + d.slice(13, 16), '8' + d.slice(17, 20), d.slice(20, 32)].join('-');
  };
  host = await makeStaticHost({ dist: path.join(env.SOURCE_DIR, 'web/standalone/dist'), editorDir: env.E2_CSP_EDITOR_DIR,
    compressedDir: path.join(env.E2_PROFILE_DIR, 'restored-compressed'), tlsDir: env.E2_TLS_DIR, wasmRoot: env.E2_WASM_ASSET_ROOT,
    async route(req, res, url) {
      if (!url.pathname.startsWith('/api/')) return false;
      if (url.pathname.startsWith('/api/v1/')) {
        await handler(req, res);
        return true;
      }
      try {
        const cookie = (req.headers.cookie ?? '').split('; ').find(field => field.startsWith('__Host-e2session='));
        const principal = await auth.verify(cookie?.slice('__Host-e2session='.length) ?? '');
        const { project: persisted, role } = await requireProject(pool, principal, checkpoint.projectId);
        if (req.method !== 'GET') throw new HttpError(405, 'read_only_restore_probe');
        const snap = await service.getSnapshot(persisted.id, checkpoint.snapshotId);
        const createdAt = new Date(persisted.createdAt).toISOString();
        const project = { id: persisted.id, scopeId: fileId('scope'), scope: 'default', slug: 'restored',
          name: persisted.name, createdAt, updatedAt: new Date(snap.createdAt).toISOString() };
        const files = snap.manifest.map(file => ({ id: fileId(file.path), projectId: project.id, path: file.path,
          size: file.bytes, contentType: 'application/octet-stream', revision: snap.generation,
          createdAt, updatedAt: project.updatedAt }));
        if (url.pathname === base) json(res, 200, { project, files, access: role === 'owner' ? 'write' : 'read' });
        else if (url.pathname === base + '/files') json(res, 200, files);
        else if (url.pathname === '/api/scopes/default/projects') json(res, 200, [project]);
        else if (url.pathname === '/api/scopes/default/libs' || url.pathname === base + '/fonts') json(res, 200, []);
        else if (url.pathname === '/api/me') json(res, 200, { user: { slug: principal.userId, name: principal.userId } });
        else if (url.pathname.startsWith(base + '/files/')) {
          const file = decodeURIComponent(url.pathname.slice((base + '/files/').length));
          const bytes = await service.readSnapshotFile(persisted.id, snap.id, file);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
            'X-PCBJam-File-Revision': String(snap.generation), ETag: '"' + sha256(bytes) + '"' });
          res.end(bytes);
        } else json(res, 404, { error: 'Optional fixture route absent' });
      } catch (error) {
        if (error instanceof HttpError) json(res, error.status, { error: error.message });
        else throw error;
      }
      return true;
    },
  });
  await host.listen();
  browser = await makeBrowser('chromium');
  const denied = await browser.context.request.get(origin + base);
  assert.equal(denied.status(), 401, 'Legacy restore bridge requires the signed JWT');
  const nativeSnapshot = await browser.context.request.get(origin + realApi, {
    headers: { Authorization: 'Bearer ' + checkpoint.token },
  });
  assert.equal(nativeSnapshot.status(), 200);
  const { snapshot } = await nativeSnapshot.json();
  assert.equal(snapshot.manifestSha256, checkpoint.manifestSha256);
  assert.deepEqual(snapshot.manifest, checkpoint.manifest);
  const useSession = client => client.context.addCookies([{ name: '__Host-e2session', value: checkpoint.token, url: origin,
    secure: true, httpOnly: true, sameSite: 'Strict' }]);
  await useSession(browser);

  const observed = [];
  for (const file of snapshot.manifest) {
    const restored = await browser.context.request.get(origin + base + '/files/' + encodeURIComponent(file.path));
    assert.equal(restored.status(), 200);
    const bytes = await restored.body();
    observed.push({ path: file.path, sha256: sha256(bytes), bytes: bytes.length });
  }
  assert.deepEqual(observed, checkpoint.manifest);
  assert.equal(createHash('sha256').update(JSON.stringify(observed)).digest('hex'), checkpoint.manifestSha256);
  proof.files = observed;
  proof.manifestSha256 = checkpoint.manifestSha256;
  proof.snapshotId = checkpoint.snapshotId;
  proof.backend = checkpoint.objectDriver;
  assert.deepEqual(browser.external, []);
  await browser.browser.close();
  browser = undefined;

  const cases = [
    { extension: '.kicad_pcb', id: 'a1111111-1111-4111-8111-111111111111', position: '50800000,50800000' },
    { extension: '.kicad_sch', id: 'a2222222-2222-4222-8222-222222222223', position: '1270000,952500' },
  ];
  for (const fixture of cases) {
    const file = observed.find(file => file.path.endsWith(fixture.extension));
    assert(file);
    // A previous editor can prefetch sibling documents in the same context.
    // Use a clean browser context for each editor and check its actual GET body.
    browser = await makeBrowser('chromium');
    await useSession(browser);
    const [download, native] = await Promise.all([
      browser.page.waitForResponse(response => response.request().method() === 'GET' &&
        new URL(response.url()).pathname === base + '/files/' + encodeURIComponent(file.path)),
      openEditor(browser.page, file.path, fixture.id, '?collab=0', 'restored'),
    ]);
    assert.equal(native.position, fixture.position);
    assert.equal(download.status(), 200);
    const served = await download.body();
    assert.equal(served.length, file.bytes);
    assert.equal(sha256(served), file.sha256);
    await browser.page.screenshot({ path: path.join(env.E2E4_EVIDENCE, 'restored-' + file.path + '.png') });
    proof.editors.push({ file: file.path, nativeGetSha256: sha256(served), ...native });
    proof.external.push(...browser.external);
    assert.deepEqual(browser.external, []);
    await browser.browser.close();
    browser = undefined;
  }
  assert.deepEqual(proof.external, []);
  proof.status = 'PASS';
} catch (error) {
  proof.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  if (browser) {
    proof.external.push(...browser.external);
    proof.console = browser.errors.slice(-18);
    await browser.browser.close();
  }
  if (host) await host.close();
  s3?.destroy();
  await pool?.end();
  await writeFile(path.join(env.E2E4_EVIDENCE, 'browser-restore.json'), JSON.stringify(proof, null, 2));
  await appendFile(path.join(env.E2E4_EVIDENCE, '02_backend_security.md'), '\n## Fresh browser restore\n\n**' + proof.status +
    '**. Restored manifest SHA-256 ' + (proof.manifestSha256 ?? 'unavailable') + '. Verified ' + proof.files.length +
    ' files and opened ' + proof.editors.length + ' native editors.\n');
  console.log('E2_BROWSER_RESTORE ' + JSON.stringify({ status: proof.status, manifestSha256: proof.manifestSha256, editors: proof.editors,
    failure: proof.failure }));
}
