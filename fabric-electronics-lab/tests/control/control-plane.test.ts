import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CreateBucketCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { zipSync } from 'fflate';
import { Pool } from 'pg';
import {
  createControlPlane, FileObjectStore, JwtAuthority, limits, migrate, S3ObjectStore, sha256,
  type ManifestFile, type Snapshot,
} from '../../src/control/index.js';

const exec = promisify(execFile);
const schema = 'e2_qualification';
const base = '/api/v1/electronics_projects';
const subject = { tenantId: 'ci-electronics-class', userId: 'ci-electronics-owner' };
const note: { case: string; proof: unknown }[] = [];

function required(key: string) {
  const value = process.env[key];
  assert(value, 'Missing CI environment variable ' + key);
  return value;
}

function localEndpoint(variable: string, expectedProtocol: string): URL {
  const url = new URL(required(variable));
  assert.equal(url.hostname, '127.0.0.1', variable + ' must use loopback');
  assert.equal(url.protocol, expectedProtocol);
  return url;
}

function collect(name: string, details: unknown) {
  note.push({ case: name, proof: details });
  console.log('E2_CHECK ' + JSON.stringify({ case: name, proof: details }));
}

async function start(pool: Pool, store: S3ObjectStore, secret: string) {
  const auth = new JwtAuthority({ pool, secret });
  const control = createControlPlane({
    pool, store, auth,
    onError: error => { console.error('E2 internal failure:', error instanceof Error ? error.message : 'untyped error'); },
  });
  const server = createServer(control.handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { ...control, server, origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
}

async function stop(server: Server | undefined) {
  if (server?.listening) await new Promise<void>((complete, fail) =>
    server.close(error => error ? fail(error) : complete()));
}

type Request = { method?: string; token?: string; body?: unknown; archive?: Uint8Array };

async function request(origin: string, path: string, { method = 'GET', token, body, archive }: Request = {}) {
  const headers = new Headers();
  if (token) headers.set('authorization', 'Bearer ' + token);
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (archive !== undefined) headers.set('content-type', 'application/zip');
  return fetch(origin + path, { method, headers, body: archive ? Buffer.from(archive) : JSON.stringify(body) });
}

async function expectJson(response: Response, expected: number, label: string) {
  const text = await response.text();
  assert.equal(response.status, expected, label + ' response was ' + text.slice(0, 400));
  return JSON.parse(text);
}

async function rejectHttp(origin: string, label: string, path: string, input: Request, status: number, codes: string[]) {
  const body = await expectJson(await request(origin, path, input), status, label);
  assert(codes.includes(body.error), label + ' returned unexpected code ' + body.error);
  collect(label, { expectedStatus: status, observedStatus: status, reason: body.error });
}

async function collectFixture() {
  const root = required('E2_FIXTURE_DIR');
  const files: { path: string; bytes: Buffer }[] = [];
  for (const name of (await readdir(root)).sort()) {
    if (/\.kicad_(pcb|sch|pro)$/i.test(name)) files.push({ path: name, bytes: await readFile(join(root, name)) });
  }
  assert(files.some(file => file.path.endsWith('.kicad_pcb')));
  assert(files.some(file => file.path.endsWith('.kicad_sch')));
  return files;
}

const jsonFiles = (files: { path: string; bytes: Buffer }[]) =>
  files.map(({ path, bytes }) => ({ path, base64: bytes.toString('base64') }));

async function externalDb(command: string, args: string[], database: URL) {
  const env = {
    ...process.env,
    PGHOST: database.hostname, PGPORT: database.port || '5432',
    PGUSER: decodeURIComponent(database.username), PGPASSWORD: decodeURIComponent(database.password),
    PGDATABASE: database.pathname.slice(1),
  };
  return exec(command, args, { env, timeout: 60000, maxBuffer: 1024 * 1024 });
}

function ofProject(origin: string, projectId: string) {
  return origin + base + '/' + projectId;
}

async function assertSnapshotBytes(app: Awaited<ReturnType<typeof start>>, projectId: string, token: string,
  snapshot: Snapshot, fixture: { path: string; bytes: Buffer }[]) {
  const fingerprints: { path: string; sha256: string; bytes: number }[] = [];
  for (const file of fixture) {
    const response = await request(app.origin, base + '/' + projectId + '/snapshots/' + snapshot.id + '/files/' +
      encodeURIComponent(file.path), { token });
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(bytes, file.bytes);
    const digest = sha256(bytes);
    assert(snapshot.manifest.some(entry => entry.path === file.path && entry.sha256 === digest && entry.bytes === bytes.length));
    assert.equal(response.headers.get('etag'), '"' + digest + '"');
    fingerprints.push({ path: file.path, sha256: digest, bytes: bytes.length });
  }
  return fingerprints;
}

test('E2 PostgreSQL and S3 durable backend, strict archive and RBAC, backup and restore', { timeout: 120000 }, async () => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Qualification runs exclusively in GitHub Actions');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Standard hosted runner is required');
  const receiptRoot = resolve(required('E2_RECEIPTS_DIR'));
  const checkpoint = required('E2_BROWSER_CHECKPOINT');
  assert(isAbsolute(checkpoint), 'Browser fixture handoff must be an absolute path');
  const checkpointRelative = relative(receiptRoot, checkpoint);
  assert(checkpointRelative.startsWith('..'), 'Synthetic JWT handoff may not be written to evidence');
  await mkdir(receiptRoot, { recursive: true });
  const fixture = await collectFixture();
  const scratch = resolve(required('E2_OBJECT_DIR'));
  await mkdir(scratch, { recursive: true });
  const backupDirectory = await mkdtemp(join(scratch, 'e2-backup-'));
  const database = localEndpoint('DATABASE_URL', 'postgresql:');
  const s3Url = localEndpoint('E2_S3_URL', 'http:');
  const bucket = required('E2_S3_BUCKET');
  assert(/^e2[-a-z0-9]{2,60}$/.test(bucket), 'Use a bucket dedicated to E2 qualification');
  const secret = required('E2_JWT_SECRET');
  const credentials = { accessKeyId: required('E2_S3_ACCESS_KEY'), secretAccessKey: required('E2_S3_SECRET_KEY') };
  const makeS3 = () => new S3Client({ endpoint: s3Url.href, region: 'us-east-1', credentials,
    forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const s3 = makeS3();
  const prefix = 'sha256/';
  const admin = new Pool({ connectionString: database.href });
  const scopedPool = () => new Pool({ connectionString: database.href, options: '-c search_path=' + schema });
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof start>> | undefined;
  let restoredS3: S3Client | undefined;
  let pass = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    pool = scopedPool();
    await migrate(pool);
    try {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'BucketAlreadyOwnedByYou') throw error;
    }
    const store = new S3ObjectStore(s3, bucket, prefix);
    app = await start(pool, store, secret);
    const owner = await app.auth.issue(subject);
    const signed = {
      viewer: await app.auth.issue({ ...subject, userId: 'ci-electronics-viewer' }),
      commenter: await app.auth.issue({ ...subject, userId: 'ci-electronics-commenter' }),
      editor: await app.auth.issue({ ...subject, userId: 'ci-electronics-editor' }),
      tutor: await app.auth.issue({ ...subject, userId: 'ci-electronics-tutor' }),
      otherTenant: await app.auth.issue({ ...subject, tenantId: 'ci-electronics-outside-tenant' }),
      expired: await app.auth.issue(subject, { expiresAt: Math.floor(Date.now() / 1000) - 60 }),
      temporary: await app.auth.issue(subject),
    };
    const { project } = await expectJson(await request(app.origin, base, {
      method: 'POST', token: owner, body: { name: 'E2 restore fixture', visibility: 'classroom' },
    }), 201, 'project creation');
    assert.equal(project.kicadVersion, '10.0.7');
    assert.equal(project.externalProjectId, null);
    const projectPath = base + '/' + project.id;

    for (const role of ['viewer', 'commenter', 'editor', 'tutor'] as const) {
      await expectJson(await request(app.origin, projectPath + '/members', { method: 'POST', token: owner,
        body: { userId: 'ci-electronics-' + role, role } }), 200, 'role assignment ' + role);
    }
    const zip = zipSync(Object.fromEntries(fixture.map(file => [file.path, file.bytes])));
    const { snapshot: first } = await expectJson(await request(app.origin, projectPath + '/import', {
      method: 'POST', token: owner, archive: zip,
    }), 201, 'archive upload');
    assert.equal(first.generation, 1);
    assert.equal(first.parentId, null);
    assert.equal(first.toolchainId, 'kicad-native-10.0.7');
    assert.equal(first.manifestSha256, sha256(JSON.stringify(first.manifest)));
    const firstProof = await assertSnapshotBytes(app, project.id, owner, first, fixture);
    collect('valid ZIP import and immutable manifest', { projectId: project.id, snapshotId: first.id,
      generation: first.generation, manifestSha256: first.manifestSha256, sourceArchiveSha256: sha256(zip), files: firstProof });

    const viewerRead = await expectJson(await request(app.origin, projectPath + '/snapshots/' + first.id,
      { token: signed.viewer }), 200, 'viewer read');
    assert.equal(viewerRead.snapshot.id, first.id);
    for (const role of ['viewer', 'commenter', 'tutor'] as const) {
      await rejectHttp(app.origin, role + ' direct snapshot write denied', projectPath + '/snapshots',
        { method: 'POST', token: signed[role], body: { parentId: first.id, files: jsonFiles(fixture) } }, 403, ['role_forbidden']);
    }
    await rejectHttp(app.origin, 'editor cannot grant role', projectPath + '/members',
      { method: 'POST', token: signed.editor, body: { userId: 'ci-extra', role: 'owner' } }, 403, ['role_forbidden']);
    await rejectHttp(app.origin, 'cross-tenant project read denied', projectPath, { token: signed.otherTenant }, 404, ['project_not_found']);
    await rejectHttp(app.origin, 'cross-tenant snapshot export denied', projectPath + '/export/' + first.id,
      { token: signed.otherTenant }, 404, ['project_not_found']);
    await rejectHttp(app.origin, 'expired JWT denied', base, { token: signed.expired }, 401, ['unauthorized']);
    await rejectHttp(app.origin, 'unsigned request denied', base, {}, 401, ['unauthorized']);
    const revoked = await expectJson(await request(app.origin, '/api/v1/session/revoke',
      { method: 'POST', token: signed.temporary }), 200, 'revocation request');
    assert.equal(revoked.revoked, true);
    await rejectHttp(app.origin, 'revoked JWT denied', projectPath, { token: signed.temporary }, 401, ['unauthorized']);

    const data = Buffer.from('archive validator test data');
    const invalidArchives: [string, Uint8Array, number, string[]][] = [
      ['ZIP parent traversal upload rejected', zipSync({ '../example.kicad_sch': data }), 400, ['invalid_zip', 'invalid_archive_path']],
      ['ZIP symbolic links rejected', zipSync({ 'example.kicad_sch': [data, { os: 3, attrs: (0o120777 << 16) >>> 0 }] }),
        400, ['invalid_archive_entry_type']],
      ['ZIP disallowed extension rejected', zipSync({ 'example.txt': data }), 400, ['disallowed_archive_extension']],
      ['ZIP ambiguous case duplicate rejected', zipSync({ 'example.kicad_sch': data, 'EXAMPLE.kicad_sch': data }),
        400, ['duplicate_archive_path']],
      ['ZIP file count bound enforced', zipSync(Object.fromEntries(Array.from({ length: limits.files + 1 },
        (_, index) => ['file-' + index + '.kicad_sch', data]))), 413, ['invalid_file_count']],
      ['ZIP decompressed object size bound enforced', zipSync({ 'file.kicad_sch': Buffer.alloc(limits.fileBytes + 1, 1) }),
        413, ['uncompressed_size_limit']],
    ];
    for (const [label, invalid, status, codes] of invalidArchives) {
      await rejectHttp(app.origin, label, projectPath + '/import?parentId=' + first.id,
        { method: 'POST', token: owner, archive: invalid }, status, codes);
    }
    assert.equal((await app.service.getHead(project.id))?.id, first.id, 'Invalid imports changed the snapshot head');

    const changed = fixture.map((file, index) => ({ path: file.path, bytes: index === 0
      ? Buffer.concat([file.bytes, Buffer.from('\n')]) : file.bytes }));
    const concurrentSaves = await Promise.all([0, 1].map(() => request(app!.origin, projectPath + '/snapshots',
      { method: 'POST', token: signed.editor, body: { parentId: first.id, files: jsonFiles(changed) } })));
    assert.deepEqual(concurrentSaves.map(item => item.status).sort(), [201, 409]);
    const second = (await expectJson(concurrentSaves.find(item => item.status === 201)!, 201, 'editor saved snapshot')).snapshot as Snapshot;
    await expectJson(concurrentSaves.find(item => item.status === 409)!, 409, 'concurrent stale save');
    assert.equal(second.generation, 2);
    assert.equal(second.parentId, first.id);
    assert.notEqual(second.manifestSha256, first.manifestSha256);
    collect('same-parent concurrent save and lineage', { observedStatuses: [201, 409], generation: second.generation,
      parentId: second.parentId, snapshotId: second.id });
    await assert.rejects(pool.query('UPDATE project_snapshots SET generation=55 WHERE id=$1', [first.id]), { code: '55000' });
    await assert.rejects(pool.query('DELETE FROM collaboration_audit_log WHERE project_id=$1', [project.id]), { code: '55000' });
    collect('database rejects immutable history mutation', { snapshotUpdate: '55000', auditDelete: '55000' });

    const comparison = await assertSnapshotBytes(app, project.id, owner, second, changed);
    const { events: before } = await expectJson(await request(app.origin, projectPath + '/audit', { token: owner }),
      200, 'pre-backup audit');
    assert.equal(before.filter(({ kind }: { kind: string }) => kind === 'snapshot.created').length, 2);
    const backupObjects = new Map<string, ManifestFile>();
    for (const snap of [first, second]) {
      for (const file of snap.manifest) backupObjects.set(file.sha256, file);
    }
    for (const [digest, file] of backupObjects) {
      const bytes = await app.service.readManifestFile(file);
      assert.equal(sha256(bytes), digest);
      await writeFile(join(backupDirectory, digest), bytes, { mode: 0o600 });
    }
    const secondary = new FileObjectStore(join(scratch, 'filesystem-adapter'));
    const bytes = fixture[0].bytes;
    const digest = await secondary.put(bytes);
    assert.equal(await secondary.put(bytes, digest), digest);
    assert.deepEqual(await secondary.get(digest), bytes);
    await assert.rejects(secondary.put(bytes, '0'.repeat(64)), /Object digest mismatch/);
    collect('filesystem object store adapter verifies content address', { digest, bytes: bytes.length });

    const hostVersion = (await externalDb('pg_dump', ['--version'], database)).stdout.trim();
    const dump = join(backupDirectory, 'database.dump');
    await stop(app.server);
    app = undefined;
    await pool.end();
    pool = undefined;
    await externalDb('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--schema', schema, '--file', dump], database);
    const dumpSha256 = sha256(await readFile(dump));
    // The test owns this literal schema and these synthetic fixture objects only.
    await admin.query('DROP SCHEMA e2_qualification CASCADE');
    for (const key of backupObjects.keys()) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: prefix + key }));
    const absent = await admin.query('SELECT to_regnamespace($1) IS NULL AS missing', [schema]);
    assert.equal(absent.rows[0].missing, true);
    for (const key of backupObjects.keys()) {
      await assert.rejects(store.get(key), { name: 'NoSuchKey' });
    }
    collect('explicit wipe before restore', { lostSchema: absent.rows[0].missing, absentObjects: backupObjects.size,
      dumpSha256, pgDump: hostVersion });

    await externalDb('pg_restore', ['--dbname', decodeURIComponent(database.pathname.slice(1)),
      '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', dump], database);
    restoredS3 = makeS3();
    const restoredStore = new S3ObjectStore(restoredS3, bucket, prefix);
    for (const key of backupObjects.keys()) {
      const serialized = await readFile(join(backupDirectory, key));
      await restoredStore.put(serialized, key);
    }
    pool = scopedPool();
    app = await start(pool, restoredStore, secret);
    const snapshotResult = await expectJson(await request(app.origin, projectPath + '/snapshots/' + second.id,
      { token: owner }), 200, 'restored snapshot route');
    assert.deepEqual(snapshotResult.snapshot, second);
    assert.deepEqual(await assertSnapshotBytes(app, project.id, owner, second, changed), comparison);
    const exported = await expectJson(await request(app.origin, projectPath + '/export/' + second.id, { token: owner }), 200, 'restored export');
    assert.equal(exported.snapshot.manifestSha256, second.manifestSha256);
    assert.deepEqual(exported.files.map(({ path, base64 }: { path: string; base64: string }) => ({ path, base64 })),
      jsonFiles(changed));
    const { events: after } = await expectJson(await request(app.origin, projectPath + '/audit', { token: owner }),
      200, 'restored audit');
    assert.deepEqual(after, before);
    await rejectHttp(app.origin, 'revocation survived backup restore', projectPath, { token: signed.temporary }, 401, ['unauthorized']);
    await assert.rejects(pool.query('DELETE FROM project_snapshots WHERE id=$1', [second.id]), { code: '55000' });
    collect('PostgreSQL and S3 backup restore verified', { projectUrl: ofProject(app.origin, project.id),
      snapshotId: second.id, databaseSchema: schema, provider: 's3-compatible-loopback', files: comparison,
      expectedManifestSha256: second.manifestSha256, observedManifestSha256: snapshotResult.snapshot.manifestSha256,
      restoredEvents: after.length, restoredObjects: backupObjects.size, dumpSha256 });

    await mkdir(dirname(checkpoint), { recursive: true });
    await writeFile(checkpoint, JSON.stringify({
      databaseSchema: schema, objectDriver: 's3', bucket, prefix, projectId: project.id, snapshotId: second.id,
      token: owner, manifestSha256: second.manifestSha256, manifest: second.manifest,
    }) + '\n', { mode: 0o600 });
    pass = true;
  } finally {
    await stop(app?.server);
    await pool?.end();
    await admin.end();
    s3.destroy();
    restoredS3?.destroy();
    const report = { gate: 'E2', status: pass ? 'PASS' : 'FAIL', checks: note,
      browserRestore: 'See the separate browser reopen receipt for the restored project.' };
    await writeFile(join(receiptRoot, '02_backend_security.json'), JSON.stringify(report, null, 2) + '\n');
    const lines = [
      '# Gate E2 durable project backend and RBAC', '',
      '**Backend assertions ' + report.status + '.** The browser reopen receipt covers the restored snapshot separately.', '',
      ...note.map(({ case: label, proof }) => '- ' + label + ' â€” ' + JSON.stringify(proof)), '',
    ];
    await writeFile(join(receiptRoot, '02_backend_security.md'), lines.join('\n'));
  }
});
