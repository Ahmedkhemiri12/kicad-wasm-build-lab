
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { Pool, type QueryResult } from 'pg';
import { FileObjectStore, migrate, ProjectService, withProjectLock } from '../../src/control/index.js';
import type { Principal } from '../../src/control/index.js';
import { hashBytes } from '../../src/worker/formats.js';
import { makeWorkspace, memoryBytes, NativeSandbox, removeWorkspace } from '../../src/worker/sandbox.js';
import { baseKinds, snapshotToolchain, toolchain, VerificationWorker } from '../../src/worker/worker.js';
import type { JobKind } from '../../src/worker/worker.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Gate E4 qualification is CI-only');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'linux');
const databaseUrl = process.env.DATABASE_URL;
const appRun = process.env.NATIVE_KICAD_APP_RUN;
const appBinarySha256 = process.env.NATIVE_KICAD_BIN_SHA256;
assert(databaseUrl && appRun && appBinarySha256 && process.env.E4_EVIDENCE);
const evidence = resolve(process.env.E4_EVIDENCE);
await mkdir(evidence, { recursive: true });

const storeDirectory = await mkdtemp(join(tmpdir(), 'fabric-e4-object-store-'));
const store = new FileObjectStore(storeDirectory);
const schema = 'e4_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString: databaseUrl });
let createdSchema = false;
let pool: Pool | undefined;

async function json(name: string, value: unknown) {
  await writeFile(join(evidence, name), JSON.stringify(value, null, 2) + '\n');
}

async function checkNativeSandbox() {
  const sandbox = await NativeSandbox.fromVerifiedAppRun(appRun!);
  const workspace = await makeWorkspace();
  let accepted = 0;
  const listener = createServer(socket => { accepted++; socket.end(); });
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen({ host: '127.0.0.1', port: 0 }, resolve);
    });
    const address = listener.address();
    assert(address && typeof address !== 'string');
    const netAndResourceProbe = sandbox.verifyIsolation(workspace, address.port);
    const timeoutProbe = sandbox.verifyTimeout(workspace);
    await json('native-sandbox.json', { netAndResourceProbe, timeoutProbe, acceptedHostConnections: accepted });
    assert.equal(netAndResourceProbe.status, 0, netAndResourceProbe.stderr);
    assert.equal(netAndResourceProbe.error, undefined);
    const result = JSON.parse(netAndResourceProbe.stdout);
    assert(Number.isInteger(result.uid) && result.uid > 0);
    assert.deepEqual(result.memory, [memoryBytes, memoryBytes]);
    assert.deepEqual(result.interfaces, ['lo']);
    assert.equal(result.hostListenerAccessible, false);
    assert.equal(result.hostRuntimeSocketsVisible, false);
    assert.equal(result.databaseEnvPresent, false);
    assert.equal(accepted, 0);
    assert.equal(timeoutProbe.signal, 'SIGKILL');
    assert.match(timeoutProbe.error ?? '', /ETIMEDOUT/);
    return result as { uid: number; memory: [number, number]; interfaces: string[] };
  } finally {
    if (listener.listening) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await removeWorkspace(workspace);
  }
}

async function assertJobContents(kind: JobKind, files: Map<string, Buffer>) {
  switch (kind) {
    case 'erc': {
      const report = JSON.parse(files.get('erc.json')!.toString());
      assert.equal(report.kicad_version, '10.0.7');
      assert(report.sheets.some((sheet: { violations?: object[] }) => sheet.violations?.length));
      break;
    }
    case 'drc': {
      const report = JSON.parse(files.get('drc.json')!.toString());
      assert.equal(report.kicad_version, '10.0.7');
      assert(report.violations.some((finding: { description: string }) =>
        /E4 fixture track-width floor/.test(finding.description)), 'Custom DRC rule did not run against the fixture track');
      break;
    }
    case 'mfg_pack': {
      const zip = unzipSync(files.get('mfg_pack.zip')!);
      assert.deepEqual(Object.keys(zip).sort(), [...files.keys()].filter(name => name !== 'mfg_pack.zip').sort());
      for (const [name, output] of Object.entries(zip)) assert.deepEqual(Buffer.from(output), files.get(name));
      const copper = files.get('worker-fixture-F_Cu.gbr')!.toString();
      const outline = files.get('worker-fixture-Edge_Cuts.gbr')!.toString();
      assert.match(copper, /%ADD[^%]+%/);
      assert.match(copper, /^G04 Created by KiCad \([^\r\n]*\) date 2000-01-01 00:00:00\*\r?$/m);
      assert.match(copper, /X-?\d+Y-?\d+D0[13]\*/);
      assert.match(outline, /X-?\d+Y-?\d+D01\*/);
      const drill = [...files.entries()].find(([name]) => name.endsWith('-NPTH.drl'))?.[1];
      assert(drill, 'Fixture mounting holes require a separate native NPTH drill export');
      assert.match(drill.toString(), /^M48[\s\S]*^X[0-9.]+Y-?[0-9.]+[\s\S]*M30\s*$/m);
      for (const reference of ['R1', 'R2']) {
        assert.match(files.get('bom.csv')!.toString(), new RegExp(reference));
        assert.match(files.get('cpl.csv')!.toString(), new RegExp(reference));
      }
      break;
    }
    case 'mcad_package': {
      const step = files.get('board.step')!;
      assert(step.length > 2000, 'Fixture STEP must contain a solid design');
      assert.match(step.toString(), /^ISO-10303-21;[\s\S]*DATA;[\s\S]*(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\([\s\S]*END-ISO-10303-21;\s*$/);
      const manifest = JSON.parse(files.get('fabric-ecad-mcad.json')!.toString());
      assert.equal(manifest.schema, 'fabric-ecad-mcad/v1');
      assert.equal(manifest.units, 'mm');
      assert.equal(manifest.boardThickness, 1.6);
      assert.deepEqual(manifest.outlinePolygon, [[25.4, 25.4], [140, 25.4], [140, 85], [25.4, 85], [25.4, 25.4]]);
      assert.deepEqual(manifest.mountingHoles, [
        { reference: 'H1', centerMm: [37, 37], plated: false, drillMm: [3.2, 3.2], shape: 'round' },
      ]);
      assert.deepEqual(manifest.origin.boardXY, [0, 0]);
      assert.equal(manifest.origin.stepZZero, 'bottom-board-body-face');
      assert.equal(manifest.missing3DModels[0].reference, 'H1');
      assert.equal(manifest.missing3DModels[0].diagnostic, 'model-root-unavailable');
      assert.match(manifest.missing3DModels[0].model, /MountingHole_3\.2mm_M3\.step$/);
      assert.equal(manifest.step.sha256, hashBytes(step));
      break;
    }
  }
}

const qualification: Record<string, unknown> = {
  status: 'FAIL',
  nativeBinarySha256: appBinarySha256,
  toolchain,
};
const resultRows: { kind: string; firstJob: string; secondJob: string; outputSha256: string;
  files: { name: string; bytes: number; sha256: string }[]; sourceTimestampNormalized: boolean }[] = [];
let controls: { uid: number; memory: [number, number]; interfaces: string[] } | undefined;

async function writeMarkdown() {
  const quote = (value: string) => String.fromCharCode(96) + value + String.fromCharCode(96);
  const lines = [
    '# Gate E4 Core — Headless verification worker',
    '',
    '**' + qualification.status + '**',
    '',
    'The worker takes immutable project snapshots from PostgreSQL, verifies each input object against its SHA-256 manifest, and persists hashed job receipts and artifacts. The CI snapshot fixture uses the local content-addressed store adapter.',
    '',
    'Signed native CLI binary SHA-256 ' + quote(appBinarySha256 ?? '') + '. [Signature](native-reference/signature-verification.txt) · [Snapshot](snapshot.json) · [Raw test result](qualification-result.json)',
  ];
  if (controls) {
    lines.push('', 'The sandbox ran with UID ' + controls.uid + ' and interfaces ' + controls.interfaces.join(', ') +
      '. The native process address-space limit was ' + controls.memory[0] + ' bytes. A test connection to the runner listener failed, and the timeout probe was killed. [Sandbox probe](native-sandbox.json)');
  }
  if (resultRows.length) {
    lines.push('', '| Job | Output SHA-256 repeated across two invocations | Artifacts |', '| --- | --- | --- |');
    for (const row of resultRows) {
      lines.push('| ' + row.kind + ' | ' + quote(row.outputSha256) + ' | ' +
        row.files.length + ' files, ' + row.files.reduce((sum, file) => sum + file.bytes, 0) + ' bytes |');
    }
    lines.push('', 'Raw CLI receipts retain execution diagnostics and native file hashes. The output comparison fixes known native creation timestamps and ZIP entry dates. The canonical output retains geometry, design rules, coordinates, and findings.');
  }
  if (qualification.status === 'PASS') {
    lines.push('', 'The fixture exercised a named custom DRC rule, native copper and outline Gerbers, an NPTH drill export, BOM and CPL CSVs in the fabrication ZIP, and a STEP solid model with a ' + quote('fabric-ecad-mcad/v1') +
      ' companion manifest. The manifest captured the fixture dimensions, polygon, H1 mounting hole, coordinate origin, and the unavailable model diagnostic. CI also verified the eight successful job rows and the hashed failure row for a ruleset outside the snapshot.');
  }
  if (typeof qualification.error === 'string') {
    lines.push('', 'The supporting receipt records the first failed assertion.', '', '> ' + qualification.error.split('\n')[0]);
  }
  lines.push('', '[KiCad 10 CLI reference](https://docs.kicad.org/10.0/en/cli/cli.html) · [Ubuntu Bubblewrap reference](https://manpages.ubuntu.com/manpages/jammy/man1/bwrap.1.html)', '');
  await writeFile(join(evidence, '04_headless_worker.md'), lines.join('\n'));
}

try {
  controls = await checkNativeSandbox();
  qualification.sandboxAssertionsPassed = true;
  await admin.query('CREATE SCHEMA ' + schema);
  createdSchema = true;
  pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=' + schema + ',public' });
  await migrate(pool);
  await pool.query(await readFile(new URL('../../src/worker/verification-jobs.sql', import.meta.url), 'utf8'));
  const service = new ProjectService(pool, store, snapshotToolchain);
  const owner: Principal = { tenantId: 'ci-electronics-worker', userId: 'ci-e4-owner',
    jti: randomUUID(), issuer: 'ci-fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const project = await service.createProject(owner, 'Gate E4 fixture', 'private');
  const folder = new URL('../../fixtures/worker/', import.meta.url);
  const inputs = await Promise.all((await readdir(folder)).sort().map(async path => ({
    path, bytes: await readFile(new URL(path, folder)),
  })));
  const snapshot = await withProjectLock(pool, project.id, db => service.createSnapshot(db, project.id,
    owner.userId, { parentId: null, files: inputs }));
  await json('snapshot.json', snapshot);
  assert.equal(snapshot.toolchainId, 'kicad-native-10.0.7');
  qualification.snapshotManifestSha256 = snapshot.manifestSha256;
  qualification.snapshotToolchainId = snapshot.toolchainId;
  const worker = await VerificationWorker.create({
    db: pool, store, getSnapshot: id => service.getSnapshot(project.id, id),
    appRun, appBinarySha256,
  });

  const completed = resultRows;
  for (const kind of baseKinds) {
    const input = { snapshotId: snapshot.id, requestedBy: owner.userId, kind,
      ...(kind === 'drc' ? { rulesPath: 'lab-rules.kicad_dru' } : {}) };
    const first = await worker.run(input);
    await delay(1100);
    const second = await worker.run(input);
    assert.notEqual(first.jobId, second.jobId);
    for (const receipt of [first, second]) {
      const rows: QueryResult<{ status: string; receipt_sha256: string; output_sha256: string }> = await pool.query('SELECT status,receipt_sha256,output_sha256 FROM verification_jobs WHERE id=$1', [receipt.jobId]);
      assert.deepEqual(rows.rows, [{ status: 'succeeded', receipt_sha256: receipt.receiptSha256,
        output_sha256: receipt.outputSha256 }]);
      const rawReceipt = await store.get(receipt.receiptSha256);
      assert.equal(hashBytes(rawReceipt), receipt.receiptSha256);
      await writeFile(join(evidence, kind + '-' + receipt.jobId + '-receipt.json'), rawReceipt);
    }
    if (first.outputSha256 !== second.outputSha256) {
      const differences = [];
      const repeated = new Map(second.files.map(file => [file.name, file]));
      for (const file of first.files) {
        const peer = repeated.get(file.name);
        if (!peer || file.sha256 === peer.sha256 || file.name.endsWith('.zip')) continue;
        const before = (await store.get(file.sha256)).toString('utf8').split('\n');
        const after = (await store.get(peer.sha256)).toString('utf8').split('\n');
        const lines = [];
        for (let index = 0; index < Math.max(before.length, after.length) && lines.length < 8; index++) {
          if (before[index] !== after[index]) {
            lines.push({ line: index + 1, first: before[index]?.slice(0, 500), second: after[index]?.slice(0, 500) });
          }
        }
        differences.push({ name: file.name, lines });
      }
      await json(kind + '-repeat-differences.json', differences);
    }
    assert.deepEqual(first.files, second.files, kind + ' artifact list or hash changed on repeat');
    assert.equal(first.outputSha256, second.outputSha256, kind + ' output digest changed');
    assert.notEqual(first.receiptSha256, second.receiptSha256, kind + ' receipt must identify its actual run');
    const contents = new Map<string, Buffer>();
    const location = join(evidence, kind);
    await mkdir(location);
    for (const file of first.files) {
      const bytes = await store.get(file.sha256);
      assert.equal(file.sha256, hashBytes(bytes));
      assert.equal(file.bytes, bytes.length);
      contents.set(file.name, bytes);
      await writeFile(join(location, file.name), bytes);
    }
    await assertJobContents(kind, contents);
    if (kind === 'drc') {
      assert(first.rulesSha256);
      assert.equal(first.rulesSha256, snapshot.manifest.find(file => file.path === input.rulesPath)?.sha256);
    }
    completed.push({ kind, firstJob: first.jobId, secondJob: second.jobId,
      outputSha256: first.outputSha256, files: first.files, sourceTimestampNormalized: first.rawFiles.some(
        (file, index) => file.sha256 !== second.rawFiles[index]?.sha256,
      ) });
  }

  await assert.rejects(() => worker.run({ snapshotId: snapshot.id, requestedBy: owner.userId,
    kind: 'drc', rulesPath: 'unknown-rules.kicad_dru' }), /absent from immutable snapshot/);
  const failures = await pool.query('SELECT status,receipt_sha256,output_sha256 FROM verification_jobs WHERE status=$1', ['failed']);
  assert.equal(failures.rowCount, 1);
  assert.equal(failures.rows[0].output_sha256, null);
  const failedReceipt = await store.get(failures.rows[0].receipt_sha256);
  assert.equal(hashBytes(failedReceipt), failures.rows[0].receipt_sha256);
  await writeFile(join(evidence, 'missing-rules-receipt.json'), failedReceipt);
  const count = await pool.query('SELECT count(*)::int AS count FROM verification_jobs WHERE status=$1', ['succeeded']);
  assert.equal(count.rows[0].count, 8);
  await assert.rejects(() => pool!.query('UPDATE verification_jobs SET requested_by=$1 WHERE id=$2',
    ['ci-altered', completed[0].firstJob]), /completed verification jobs are immutable/);
  assert.deepEqual(await service.getSnapshot(project.id, snapshot.id), snapshot);
  qualification.status = 'PASS';
  qualification.jobs = completed;
  qualification.verifiedFinishedRows = 8;
  qualification.verifiedFailedRows = 1;
  qualification.sourceSnapshotUnchanged = true;
} catch (error) {
  qualification.error = error instanceof Error ? error.stack : String(error);
  try {
    if (pool) {
      const failed = await pool.query('SELECT receipt FROM verification_jobs WHERE status=$1', ['failed']);
      await json('failed-worker-receipts.json', failed.rows);
    }
  } catch {
    // The test may have failed before the worker migration completed.
  }
  throw error;
} finally {
  await json('qualification-result.json', qualification);
  await writeMarkdown();
  console.log('E4_RESULT ' + JSON.stringify(qualification));
  if (pool) await pool.end();
  if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.end();
  await rm(storeDirectory, { recursive: true, force: true });
}
