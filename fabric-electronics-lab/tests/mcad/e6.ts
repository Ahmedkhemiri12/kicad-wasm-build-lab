import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { FileObjectStore, migrate, ProjectService, requireProject, withProjectLock } from '../../src/control/index.js';
import type { FileInput, Principal, Snapshot } from '../../src/control/index.js';
import { enclosureSchema } from '../../src/mcad/clearance.js';
import type { ClearanceReport } from '../../src/mcad/clearance.js';
import { MechanicalReview, migrateMechanicalReview } from '../../src/mcad/review.js';
import { hashBytes } from '../../src/worker/formats.js';
import { snapshotToolchain, VerificationWorker } from '../../src/worker/worker.js';
import { boardName as boardPath, boardReview, readBenchmark } from '../benchmark/native.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'E6 acceptance runs only in GitHub Actions');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'linux');
const {
  DATABASE_URL, E5_BENCHMARK_DIR, E5_E6_EVIDENCE, E6_OCP_VENV, NATIVE_KICAD_APP_RUN, NATIVE_KICAD_BIN_SHA256,
} = process.env;
assert(DATABASE_URL && E5_BENCHMARK_DIR && E5_E6_EVIDENCE && E6_OCP_VENV &&
  NATIVE_KICAD_APP_RUN && NATIVE_KICAD_BIN_SHA256);
const projectName = 'fab-r4-ctrl-v1';
const negativeModel = 'models/e6-unavailable-test-capacitor.step';
const tallModel = 'models/e6-controlled-15mm-capacitor.step';
const tallCapacitor = {
  mpn: 'ELXZ630ELL101MH15D', supplierSku: '565-2030-ND', nominalDiameterMm: 8, nominalBodyHeightMm: 15,
  source: 'https://www.chemi-con.co.jp/en/products/detail-condenser.php?part_number=ELXZ630ELL101MH15D',
};
const shortCapacitor = {
  mpn: 'RPF0609470M063K', seatedMaximumMm: 10,
  source: 'https://www.digikey.com/en/products/detail/kyocera-avx/RPF0609470M063K/20096545',
};
const outcome: { status: string; error?: string; evidence: Record<string, unknown> } = { status: 'FAIL', evidence: {} };
const evidence = resolve(E5_E6_EVIDENCE);
const output = join(evidence, 'ecad-mcad');
await mkdir(output, { recursive: true });

async function json(name: string, value: unknown) {
  await writeFile(join(output, name), JSON.stringify(value, null, 2) + '\n');
}

function editFootprint(source: string, reference: string, update: (part: string) => string) {
  for (const match of source.matchAll(/\(footprint(?=\s)/g)) {
    let depth = 1, quoted = false, escaped = false, end = match.index! + match[0].length;
    for (; end < source.length && depth > 0; end++) {
      const character = source[end];
      if (escaped) { escaped = false; continue; }
      if (quoted && character === '\\') { escaped = true; continue; }
      if (character === '"') quoted = !quoted;
      if (!quoted && character === '(') depth++;
      if (!quoted && character === ')') depth--;
    }
    if (depth !== 0) throw new Error('Unterminated benchmark footprint');
    const part = source.slice(match.index!, end);
    if (part.includes('(property "Reference" "' + reference + '"'))
      return source.slice(0, match.index!) + update(part) + source.slice(end);
  }
  throw new Error('Benchmark footprint does not exist: ' + reference);
}

function adjustY(board: string, reference: string, shift: number) {
  return editFootprint(board, reference, part => {
    const updated = part.replace(/\(at\s+([-\d.]+)\s+([-\d.]+)(?=[\s)])/,
      (_matched, x, y) => '(at ' + x + ' ' + (Number(y) + shift));
    assert.notEqual(updated, part);
    return updated;
  });
}

function replaceModel(board: string, reference: string, path: string) {
  return editFootprint(board, reference, part => {
    const updated = part.replace(/(\(model\s+")[^"]+(")/, (_matched, start, end) => start + '${KIPRJMOD}/' + path + end);
    assert.notEqual(updated, part);
    return updated;
  });
}

function replaceBoard(inputs: readonly FileInput[], source: string): FileInput[] {
  assert(inputs.some(file => file.path === boardPath));
  return inputs.map(file => file.path === boardPath ? { path: boardPath, bytes: Buffer.from(source) } : file);
}

function capacitorEnvelope(clearance: ClearanceReport, lidZMm: number) {
  const part = clearance.kernel.components.find(component => component.reference === 'C1');
  const height = clearance.heights.find(component => component.reference === 'C1');
  assert(part && height, 'The low profile C1 requires an actual signed STEP body');
  assert(height.seatedHeightMm <= shortCapacitor.seatedMaximumMm);
  const worstCaseZMm = Math.max(...part.modelOriginsZMm) + shortCapacitor.seatedMaximumMm;
  assert(worstCaseZMm <= lidZMm, 'The sourced C1 maximum installed height must fit beneath the 12.0 mm lid');
  return { ...shortCapacitor, measuredSeatedHeightMm: height.seatedHeightMm,
    worstCaseZMm, remainingClearanceMm: Number((lidZMm - worstCaseZMm).toFixed(6)) };
}

const scratch = await mkdtemp(join(tmpdir(), 'fabric-e6-qualification-'));
const schema = 'e6_receipt_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString: DATABASE_URL });
let pool: Pool | undefined;
let created = false;
try {
  await admin.query('CREATE SCHEMA ' + schema);
  created = true;
  pool = new Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema + ',public' });
  await migrate(pool);
  await pool.query(await readFile(new URL('../../src/worker/verification-jobs.sql', import.meta.url), 'utf8'));
  await migrateMechanicalReview(pool);
  const store = new FileObjectStore(join(scratch, 'objects'));
  const projects = new ProjectService(pool, store, snapshotToolchain);
  const reviewer: Principal = { userId: 'fab-r4-mechanical-reviewer', tenantId: 'fab-r4-ci', jti: randomUUID(),
    issuer: 'fab-r4-ci', expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const project = await projects.createProject(reviewer, projectName, 'private', boardReview);
  assert.equal(project.design_review_status, boardReview);
  outcome.evidence.project = { id: project.id, name: project.name, design_review_status: project.design_review_status };
  const worker = await VerificationWorker.create({ db: pool, store,
    getSnapshot: id => projects.getSnapshot(project.id, id),
    appRun: NATIVE_KICAD_APP_RUN, appBinarySha256: NATIVE_KICAD_BIN_SHA256 });
  const fixturePath = fileURLToPath(new URL('../../fixtures/mcad/fab-r4-enclosure.json', import.meta.url));
  const fixture = await readFile(fixturePath);
  await copyFile(fixturePath, join(output, 'enclosure-source.json'));
  const parsedFixture = enclosureSchema.parse(JSON.parse(fixture.toString('utf8')));
  const review = new MechanicalReview({ db: pool, store, projects,
    pythonVenv: E6_OCP_VENV, nativeBinarySha256: NATIVE_KICAD_BIN_SHA256, fixture });

  const benchmark = await readBenchmark(E5_BENCHMARK_DIR);
  const original = benchmark.files;
  assert(benchmark.trustedStepModels.size > 0, 'Actual fab-r4 model assets are required');
  const board = original.find(file => file.path === boardPath)!.bytes.toString('utf8');
  const createSnapshot = (parent: Snapshot | null, files: readonly FileInput[], addition?: FileInput) =>
    withProjectLock(pool!, project.id, db => projects.createSnapshot(db, project.id, reviewer.userId, {
      parentId: parent?.id ?? null,
      files,
      trustedStepModels: !parent ? benchmark.trustedStepModels :
        addition ? new Map([[addition.path, hashBytes(addition.bytes)]]) : undefined,
      trustedProjectLibraries: !parent ? benchmark.trustedProjectLibraries : undefined,
    }));

  async function qualify(snapshot: Snapshot, label: string) {
    const receipt = await worker.run({ kind: 'mcad_package', snapshotId: snapshot.id,
      requestedBy: reviewer.userId, boardPath });
    const artifacts = join(output, label);
    await mkdir(artifacts, { recursive: true });
    for (const file of receipt.files) {
      const contents = await store.get(file.sha256);
      assert.equal(hashBytes(contents), file.sha256);
      await writeFile(join(artifacts, file.name), contents);
    }
    await json(label + '-signed-worker.json', receipt);
    await json(label + '-snapshot.json', snapshot);
    const proposed = await review.propose(reviewer, project.id, snapshot.id, receipt.jobId, boardPath);
    await assert.rejects(review.decide(reviewer, project.id, proposed.reviewId, 'accepted', 'Out-of-order decision'),
      /expected state checked/);
    const diff = await review.diff(reviewer, project.id, proposed.reviewId);
    await json(label + '-diff.json', diff);
    const check = await review.check(reviewer, project.id, proposed.reviewId);
    await writeFile(join(artifacts, 'enclosure.step'), check.artifact);
    await writeFile(join(artifacts, 'clearance.json'), await store.get(check.clearanceSha256));
    await json(label + '-check-worker.json', check.worker);
    return { proposed, diff, check };
  }

  const rev1 = await createSnapshot(null, original);
  const first = await qualify(rev1, 'rev1');
  assert.deepEqual(first.check.result.violations, [], 'Actual fab-r4 Rev 1 must qualify against the enclosure');
  assert.equal(first.check.result.standoffs.length, 4);
  assert(first.check.result.standoffs.every(hole => hole.pass && (hole.concentricityMm ?? Infinity) <= 0.01));
  assert.equal(first.check.result.usb.alongEdgeOffsetMm, 0);
  assert(first.check.result.usb.measurements && first.check.result.usb.measurements.gaugeOpeningIntersectionMm3 > 0);
  assert.equal(first.check.result.heightViolations.length, 0);
  assert.deepEqual(first.check.result.diagnostics.missing_3d_models, []);
  const firstEnvelope = capacitorEnvelope(first.check.result, parsedFixture.lidZMm);
  const accepted1 = await review.decide(reviewer, project.id, first.proposed.reviewId, 'accepted', 'Rev 1 verified');
  outcome.evidence.rev1 = { manifestSha256: rev1.manifestSha256, review: accepted1,
    clearance: first.check.result, capacitorEnvelope: firstEnvelope };

  const generated = join(scratch, 'radial-15mm.step');
  const generator = spawnSync(join(E6_OCP_VENV, 'bin', 'python'), ['-I',
    fileURLToPath(new URL('../../src/mcad/brep.py', import.meta.url)), 'test-capacitor', generated, '15'],
  { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C.UTF-8' } });
  if (generator.status !== 0) throw new Error('Generation of the 15 mm intentional solid failed\n' +
    generator.stdout + generator.stderr);
  const intentionalModel = await readFile(generated);
  await writeFile(join(output, 'controlled-15mm-capacitor.step'), intentionalModel);
  outcome.evidence.negativeFixture = { reference: 'C1', type: 'independently authored nominal mechanical body',
    ...tallCapacitor, stepSha256: hashBytes(intentionalModel) };
  const shifted = adjustY(board, parsedFixture.usbCutout.reference, 2);
  const obstruction = { path: tallModel, bytes: intentionalModel };
  const rev2 = await createSnapshot(rev1, [
    ...replaceBoard(original, replaceModel(shifted, 'C1', tallModel)),
    obstruction,
  ], obstruction);
  const second = await qualify(rev2, 'rev2-rejected');
  assert.equal(second.proposed.details.baselineSnapshotSha256, rev1.manifestSha256);
  const moved = second.diff.details.moved as { reference: string; deltaXYMm: number[] }[];
  assert.deepEqual(moved.find(part => part.reference === parsedFixture.usbCutout.reference)?.deltaXYMm, [0, 2]);
  assert.equal(second.check.result.usb.alongEdgeOffsetMm, 2);
  assert.equal(second.check.result.usb.pass, false);
  assert(second.check.result.usb.measurements && second.check.result.usb.measurements.gaugeWallIntersectionMm3 > 0,
    'Shifted connector must cause a real mating clearance clash against the wall');
  const cap = second.check.result.heightViolations.find(part => part.reference === 'C1');
  assert(cap);
  assert(Math.abs(cap.modelHeightMm - 15) <= 0.001);
  assert(Math.abs(cap.seatedHeightMm - 15) <= 0.001);
  assert.equal(parsedFixture.lidZMm, 12);
  assert(cap.topZMm > parsedFixture.lidZMm && second.check.result.lidIntersectionMm3 > 0);
  await assert.rejects(review.decide(reviewer, project.id, second.proposed.reviewId, 'accepted', 'Invalid fixture'),
    /requires a passing result/);
  const rejected = await review.decide(reviewer, project.id, second.proposed.reviewId, 'rejected',
    'USB-C offset and the 15 mm capacitor collide with the enclosure');
  assert.equal((await review.history(reviewer, project.id)).accepted?.eventSha256, accepted1.eventSha256);
  assert.equal((await projects.getSnapshot(project.id, rev1.id)).manifestSha256, rev1.manifestSha256);
  outcome.evidence.rev2 = { manifestSha256: rev2.manifestSha256, review: rejected, clearance: second.check.result };

  // Restore the approved lower part and retain the rejected model bytes as an
  // unreferenced asset so content lineage records a distinct corrected revision.
  const rev3 = await createSnapshot(rev2, [...original, obstruction]);
  assert.notEqual(rev3.manifestSha256, rev1.manifestSha256);
  const third = await qualify(rev3, 'rev3');
  assert.equal(third.proposed.details.parentSnapshotSha256, rev2.manifestSha256);
  assert.equal(third.proposed.details.baselineSnapshotSha256, rev1.manifestSha256);
  const correction = third.diff.details.relativeToParent as {
    snapshotSha256: string;
    moved: { reference: string; deltaXYMm: number[] }[];
    changedModels: { reference: string }[];
  };
  assert.equal(correction.snapshotSha256, rev2.manifestSha256);
  assert.deepEqual(correction.moved.find(part => part.reference === parsedFixture.usbCutout.reference)?.deltaXYMm,
    [0, -2]);
  assert(correction.changedModels.some(part => part.reference === 'C1'));
  assert.deepEqual(third.check.result.violations, []);
  assert.equal(third.check.result.usb.alongEdgeOffsetMm, 0);
  const corrected = capacitorEnvelope(third.check.result, parsedFixture.lidZMm);
  const accepted3 = await review.decide(reviewer, project.id, third.proposed.reviewId, 'accepted', 'USB-C aligned and lower capacitor');
  outcome.evidence.rev3 = { manifestSha256: rev3.manifestSha256, review: accepted3,
    clearance: third.check.result, capacitorEnvelope: corrected };

  const negative = await createSnapshot(rev3, replaceBoard(original, replaceModel(board, 'C1', negativeModel)));
  const missing = await qualify(negative, 'missing-model');
  assert.deepEqual(missing.check.result.diagnostics.missing_3d_models.map(item => item.reference), ['C1']);
  const diagnostic = missing.check.result.diagnostics.missing_3d_models[0];
  assert(diagnostic.models.some(path => path.endsWith(negativeModel)));
  assert(diagnostic.reasons.includes('model-file-missing'));
  assert(diagnostic.reasons.includes('component-absent-from-signed-step'));
  await assert.rejects(review.decide(reviewer, project.id, missing.proposed.reviewId, 'accepted', 'Missing model'),
    /requires a passing result/);
  await review.decide(reviewer, project.id, missing.proposed.reviewId, 'rejected', 'Missing C1 STEP model');
  outcome.evidence.missingModel = diagnostic;

  const history = await review.history(reviewer, project.id);
  const { project: persistedProject } = await requireProject(pool, reviewer, project.id);
  assert.equal(persistedProject.design_review_status, boardReview);
  assert.deepEqual(history.entries.map(event => event.kind),
    ['accepted', 'rejected', 'accepted', 'rejected'].flatMap(decision => ['proposed', 'diffed', 'checked', decision]));
  assert.equal(history.accepted?.eventSha256, accepted3.eventSha256);
  for (const action of ['UPDATE mechanical_review_history SET event_sha256=event_sha256',
    'DELETE FROM mechanical_review_history', 'TRUNCATE mechanical_review_history'])
    await assert.rejects(pool.query(action), { code: '55000' });
  const { rows: audit } = await pool.query(
    "SELECT kind, details FROM collaboration_audit_log WHERE project_id=$1 AND kind LIKE 'mechanical_review_%'",
    [project.id]);
  assert.equal(audit.length, history.entries.length);
  assert.deepEqual(new Set(audit.map(event => event.details.eventSha256)), new Set(history.entries.map(event => event.eventSha256)));
  await json('immutable-history.json', history);
  await json('audit.json', audit);
  outcome.status = 'PASS';
} catch (error) {
  outcome.error = error instanceof Error ? error.stack ?? error.message : String(error);
  process.exitCode = 1;
} finally {
  await json('qualification.json', outcome);
  await writeFile(join(evidence, '02_ecad_mcad_handshake.md'), [
    '# 02 — ECAD–MCAD handshake', '', '**' + outcome.status + '**', '',
    ...(outcome.status === 'PASS' ? [
      'Signed KiCad exported native fab-r4 STEP assemblies and SHA-linked geometry manifests; Open CASCADE checked interference against the isolated enclosure solid.',
      'Rev 1 was accepted. Four M3 standoffs were concentric within 0.01 mm, the west USB-C passed the cutout check, and there were zero height violations and missing models.',
      'Rev 2 shifted J1 +2.0 mm and inserted an independently authored 8 × 15 mm nominal body for the Chemi-Con ELXZ630ELL101MH15D inside a 12.0 mm lid. Both physical clashes were detected and the snapshot was rejected. [Manufacturer dimensions](' + tallCapacitor.source + ')',
      'Rev 3 restored alignment with a capacitor at or below 10.0 mm and was explicitly accepted. Rev 1 and the rejected Rev 2 remained intact with a hash-chained audit.',
      'The accepted revisions verify clearance at the maximum seated height published for C1, alongside the signed STEP fit. [Supplier C1 dimensions](' + shortCapacitor.source + ')',
      'The missing C1 model was rejected with the exact reference and source path in diagnostics.missing_3d_models.',
      'The project recorded pending_ee_review after mechanical acceptance.',
      'The configured clearance gauge measures 8.4 × 2.6 mm and bounds the nominal USB-C mating shell with clearance. [USB-IF plug interface dimensions](https://www.usb.org/sites/default/files/USB%20Type-C%20Spec%20R2.0%20-%20August%202019_0.pdf#page=58)',
    ] : [outcome.error ?? 'Unknown error']), '',
  ].join('\n'));
  console.log('E6_MCAD ' + JSON.stringify({ status: outcome.status, error: outcome.error, evidence: Object.keys(outcome.evidence) }));
  await pool?.end();
  if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.end();
  await rm(scratch, { recursive: true, force: true });
}
