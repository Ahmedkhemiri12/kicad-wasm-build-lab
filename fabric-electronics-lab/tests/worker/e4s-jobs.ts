import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { Pool } from 'pg';
import { FileObjectStore, migrate, ProjectService, withProjectLock } from '../../src/control/index.js';
import type { Principal } from '../../src/control/index.js';
import { hashBytes } from '../../src/worker/formats.js';
import { mcadManifestSchema } from '../../src/worker/geometry-contract.js';
import { snapshotToolchain, VerificationWorker } from '../../src/worker/worker.js';
import type { VerificationInput } from '../../src/worker/worker.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'E4 complete qualification is CI-only');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'linux');
const { DATABASE_URL, NATIVE_KICAD_APP_RUN, NATIVE_KICAD_BIN_SHA256, E4S_EVIDENCE } = process.env;
assert(DATABASE_URL && NATIVE_KICAD_APP_RUN && NATIVE_KICAD_BIN_SHA256 && E4S_EVIDENCE);
const evidence = resolve(E4S_EVIDENCE);
await mkdir(evidence, { recursive: true });

const storeDirectory = await mkdtemp(join(tmpdir(), 'fabric-e4s-worker-'));
const store = new FileObjectStore(storeDirectory);
const schema = 'e4s_worker_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString: DATABASE_URL });
let createdSchema = false;
let pool: Pool | undefined;

const receipt = {
  status: 'FAIL' as 'PASS' | 'FAIL',
  nativeBinarySha256: NATIVE_KICAD_BIN_SHA256,
  visualDiff: {} as unknown,
  spice: {} as unknown,
  mcadSchema: {} as unknown,
  error: '' as string,
};

async function json(name: string, value: unknown) {
  await writeFile(join(evidence, name), JSON.stringify(value, null, 2) + '\n');
}

function schematicFixture(kind: 'rc' | 'divider') {
  // A native schematic, generated with fixed identities and connected
  // labeled pins. The signed KiCad CLI must derive its SPICE deck.
  const key = 'b4939f5d-13c0-4b79-9a7a-';
  let sequence = 0;
  const uuid = () => key + String(++sequence).padStart(12, '0');
  const sheet = uuid();
  const sources = [
    { type: 'V', reference: 'V1', value: '12', parameters: 'dc=12 ac=1', top: 'IN', bottom: '0' },
    { type: 'R', reference: 'R1', value: '1k', parameters: '', top: 'IN', bottom: 'OUT' },
    kind === 'rc'
      ? { type: 'C', reference: 'C1', value: '100n', parameters: '', top: 'OUT', bottom: '0' }
      : { type: 'R', reference: 'R2', value: '2k', parameters: '', top: 'OUT', bottom: '0' },
  ];
  const fx = '(effects (font (size 1.27 1.27)))';
  const definitions = [...new Set(sources.map(source => source.type))].map(type =>
    '(symbol "Lab:' + type + '" (pin_numbers hide) (pin_names (offset 0)) (in_bom yes) (on_board yes)' +
    '(property "Reference" "' + type + '" (at 0 0 0) ' + fx + ')' +
    '(property "Value" "' + type + '" (at 0 0 0) ' + fx + ')' +
    '(symbol "' + type + '_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54)' +
    '(stroke (width 0.254) (type default)) (fill (type none))))' +
    '(symbol "' + type + '_1_1"' +
    '(pin passive line (at 0 3.81 270) (length 1.27) (name "~" ' + fx + ') (number "1" ' + fx + '))' +
    '(pin passive line (at 0 -3.81 90) (length 1.27) (name "~" ' + fx + ') (number "2" ' + fx + '))))',
  );
  const placements = sources.map((source, i) => {
    const x = [50.8, 76.2, 101.6][i], y = 50.8;
    const label = (name: string, at: number, outer: number) =>
      '(wire (pts (xy ' + x + ' ' + at + ') (xy ' + x + ' ' + outer +
      ')) (stroke (width 0) (type default)) (uuid "' + uuid() + '"))' +
      '(label "' + name + '" (at ' + x + ' ' + outer +
      ' 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "' + uuid() + '"))';
    return label(source.top, 46.99, 41.91) + label(source.bottom, 54.61, 59.69) +
      '(symbol (lib_id "Lab:' + source.type + '") (at ' + x + ' ' + y + ' 0) (unit 1)' +
      '(in_bom yes) (on_board yes) (dnp no) (uuid "' + uuid() + '")' +
      '(property "Reference" "' + source.reference + '" (at ' + (x + 2.54) + ' 48.26 0) ' + fx + ')' +
      '(property "Value" "' + source.value + '" (at ' + (x + 2.54) + ' 53.34 0) ' + fx + ')' +
      '(property "Sim.Device" "' + source.type + '" (at ' + x + ' ' + y + ' 0) ' + fx + ')' +
      (source.parameters ? '(property "Sim.Params" "' + source.parameters + '" (at ' + x + ' ' + y + ' 0) ' + fx + ')' : '') +
      '(pin "1" (uuid "' + uuid() + '")) (pin "2" (uuid "' + uuid() + '"))' +
      '(instances (project "' + kind + '" (path "/' + sheet +
      '" (reference "' + source.reference + '") (unit 1)))))';
  });
  return Buffer.from('(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0")' +
    ' (uuid "' + sheet + '") (paper "A4")\n(lib_symbols\n' + definitions.join('\n') + ')\n' +
    placements.join('\n') + '\n(sheet_instances (path "/" (page "1"))))\n');
}

try {
  await admin.query('CREATE SCHEMA ' + schema);
  createdSchema = true;
  pool = new Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema + ',public' });
  await migrate(pool);
  await pool.query(await readFile(new URL('../../src/worker/verification-jobs.sql', import.meta.url), 'utf8'));
  const service = new ProjectService(pool, store, snapshotToolchain);
  const instructor: Principal = {
    userId: 'diff-fixture-tutor', tenantId: 'lab-demo', jti: randomUUID(),
    issuer: 'e4-complete-ci', expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const project = await service.createProject(instructor, 'E4 complete workers', 'private');
  const createSnapshot = (parentId: string | null, files: { path: string; bytes: Buffer }[]) =>
    withProjectLock(pool!, project.id, db => service.createSnapshot(db, project.id, instructor.userId,
      { parentId, files }));

  const originalSchematic = await readFile(new URL('../../fixtures/worker/worker-fixture.kicad_sch', import.meta.url));
  const originalBoard = await readFile(new URL('../../fixtures/worker/worker-fixture.kicad_pcb', import.meta.url));
  const settings = { path: 'worker-fixture.kicad_pro', bytes: Buffer.from('{}\n') };
  const before = await createSnapshot(null, [
    settings, { path: 'worker-fixture.kicad_sch', bytes: originalSchematic },
    { path: 'worker-fixture.kicad_pcb', bytes: originalBoard },
  ]);
  const revisedSchematic = originalSchematic.toString('utf8').replaceAll('"R2"', '"R3"');
  assert.notEqual(revisedSchematic, originalSchematic.toString('utf8'));
  const revisedBoard = originalBoard.toString('utf8')
    .replace('(footprint "E05:Continuity_Test_Pads" (layer "F.Cu") (at 50.8 50.8)', '(footprint "E05:Continuity_Test_Pads" (layer "F.Cu") (at 53.34 50.8)')
    .replace('(segment (start 50.8 50.8) (end 101.6 50.8)', '(segment (start 50.8 50.8) (end 99.06 50.8)')
    .replace(/\)\s*$/, [
      '  (segment (start 99.06 50.8) (end 104.14 50.8) (width 0.4) (layer "F.Cu")',
      '    (net 1) (uuid "1baf8000-1000-4000-8000-000000000001"))',
      '  (via (at 97.79 50.8) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")',
      '    (net 1) (uuid "1baf8000-1000-4000-8000-000000000002"))',
      ')', '',
    ].join('\n'));
  assert(revisedBoard.includes('(at 53.34 50.8)') && revisedBoard.includes('(end 99.06 50.8)'));
  const after = await createSnapshot(before.id, [
    settings, { path: 'worker-fixture.kicad_sch', bytes: Buffer.from(revisedSchematic) },
    { path: 'worker-fixture.kicad_pcb', bytes: Buffer.from(revisedBoard) },
  ]);
  const worker = await VerificationWorker.create({
    db: pool, store, getSnapshot: id => service.getSnapshot(project.id, id),
    appRun: NATIVE_KICAD_APP_RUN, appBinarySha256: NATIVE_KICAD_BIN_SHA256,
  });
  async function collect(input: VerificationInput, label: string, repeat = true) {
    const first = await worker.run(input);
    if (repeat) {
      const second = await worker.run(input);
      assert.equal(first.outputSha256, second.outputSha256, label + ' outputs differ on replay');
      assert.deepEqual(first.files, second.files, label + ' hashes differ on replay');
      assert.notEqual(first.jobId, second.jobId);
      await json(label + '-replay.json', second);
    }
    await json(label + '-worker.json', first);
    const outputs = new Map<string, Buffer>();
    const directory = join(evidence, label);
    await mkdir(directory, { recursive: true });
    for (const artifact of first.files) {
      const bytes = await store.get(artifact.sha256);
      assert.equal(bytes.length, artifact.bytes);
      assert.equal(hashBytes(bytes), artifact.sha256);
      await writeFile(join(directory, artifact.name), bytes);
      outputs.set(artifact.name, bytes);
    }
    return { first, outputs };
  }

  const diff = await collect({
    kind: 'visual_diff', snapshotId: before.id, snapshotBId: after.id, requestedBy: instructor.userId,
  }, 'visual-diff');
  const visual = JSON.parse(diff.outputs.get('visual-diff.json')!.toString('utf8'));
  assert.equal(visual.schema, 'fabric-electronics-visual-diff/v1');
  assert.equal(visual.snapshotA.sha256, before.manifestSha256);
  assert.equal(visual.snapshotB.sha256, after.manifestSha256);
  assert.deepEqual(visual.schematic.components.removed.map((row: { reference: string }) => row.reference), ['R2']);
  assert.deepEqual(visual.schematic.components.added.map((row: { reference: string }) => row.reference), ['R3']);
  assert(visual.schematic.changedNets.modified.some((row: { after: { name: string } }) =>
    row.after.name.endsWith('TEST_SYNC')), 'Did not find native schematic endpoint changes');
  assert.deepEqual(visual.layout.movedFootprints.map((entry: { after: { reference: string; position: number[] } }) =>
    [entry.after.reference, entry.after.position]), [['R1', [53.34, 50.8]]]);
  assert.deepEqual(visual.layout.tracks, { added: 1, removed: 0, modified: 1, before: 1, after: 2 });
  assert.deepEqual(visual.layout.vias, { added: 1, removed: 0, modified: 0, before: 0, after: 1 });
  assert(visual.overlays.pcb.addedPixels > 20 && visual.overlays.pcb.removedPixels > 20);
  assert(visual.overlays.sheets.some((sheet: { addedPixels: number; removedPixels: number }) =>
    sheet.addedPixels > 0 && sheet.removedPixels > 0));
  for (const name of ['pcb-overlay.png', 'schematic-overlay.png']) {
    const decoded = PNG.sync.read(diff.outputs.get(name)!);
    assert.deepEqual([decoded.width, decoded.height], [1280, 900]);
    assert(decoded.data.length > 4_000_000);
  }
  assert.equal(diff.first.commands.filter(command => command.engine === 'kicad-cli' &&
    command.args.includes('svg')).length, 4);
  const compared = await pool.query<{ snapshot_b_id: string }>(
    'SELECT snapshot_b_id FROM verification_jobs WHERE id = $1 AND status = $2', [diff.first.jobId, 'succeeded']);
  assert.equal(compared.rows[0]?.snapshot_b_id, after.id);
  receipt.visualDiff = { ...visual, replaySha256: diff.first.outputSha256 };

  const references = [];
  let parentId = after.id;
  for (const kind of ['rc', 'divider'] as const) {
    const snapshot = await createSnapshot(parentId, [{ path: kind + '.kicad_sch', bytes: schematicFixture(kind) }]);
    parentId = snapshot.id;
    const output = await collect({
      kind: 'spice', snapshotId: snapshot.id, requestedBy: instructor.userId,
      spiceAnalysis: kind === 'rc'
        ? { kind: 'ac', node: 'out', startHz: 10, stopHz: 1e5, pointsPerDecade: 160, targetMagnitude: Math.SQRT1_2 }
        : { kind: 'op', node: 'out' },
    }, 'spice-' + kind);
    const result = JSON.parse(output.outputs.get('spice-results.json')!.toString('utf8'));
    assert.equal(result.schema, 'fabric-electronics-spice/v1');
    assert.equal(result.componentCount, 3);
    const expected = kind === 'rc' ? 1 / (2 * Math.PI * 1000 * 100e-9) : 12 * 2000 / (1000 + 2000);
    const observed = kind === 'rc' ? result.fallingCrossingHz : result.voltage;
    assert.equal(typeof observed, 'number');
    const relativeError = Math.abs(observed - expected) / expected;
    assert(relativeError < 0.01, kind + ' analytical error must be below 1%');
    const realCommands = output.first.commands;
    assert(realCommands.some(command => command.engine === 'kicad-cli' && command.args.includes('netlist')));
    assert(realCommands.some(command => command.engine === 'ngspice' && command.args.includes('-b')));
    references.push({ circuit: kind, units: kind === 'rc' ? 'Hz' : 'V', expected, observed, relativeError,
      deckSha256: result.deckSha256, snapshotSha256: snapshot.manifestSha256, outputSha256: output.first.outputSha256,
      limits: output.first.sandbox });
  }
  receipt.spice = references;

  const model = await collect({ kind: 'mcad_package', snapshotId: before.id, requestedBy: instructor.userId }, 'mcad-validated', false);
  const manifest = mcadManifestSchema.parse(JSON.parse(model.outputs.get('fabric-ecad-mcad.json')!.toString('utf8')));
  const step = model.outputs.get('board.step')!;
  assert.match(step.toString('utf8'), /(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\(/);
  assert.equal(manifest.step.sha256, hashBytes(step));
  assert.equal(manifest.step.bytes, step.length);
  assert.equal(manifest.boardThickness, 1.6);
  assert(manifest.mountingHoles.some(hole => hole.reference === 'H1' && hole.drillMm[0] === 3.2));
  assert(manifest.missing3DModels.some(model => model.reference === 'H1' && model.diagnostic === 'model-root-unavailable'));
  const required = ['units', 'boardThickness', 'outlinePolygon', 'mountingHoles', 'origin', 'missing3DModels'] as const;
  for (const key of required) {
    const { [key]: _, ...missing } = manifest;
    assert(!mcadManifestSchema.safeParse(missing).success, 'MCAD schema accepted missing ' + key);
  }
  assert(!mcadManifestSchema.safeParse({ ...manifest, outlinePolygon: [] }).success);
  const opened = [...manifest.outlinePolygon];
  opened[opened.length - 1] = [opened[0][0] + 1, opened[0][1]];
  assert(!mcadManifestSchema.safeParse({ ...manifest, outlinePolygon: opened }).success);
  receipt.mcadSchema = { required, manifest, stepSha256: hashBytes(step) };
  receipt.status = 'PASS';
} catch (error) {
  receipt.error = error instanceof Error ? error.stack ?? error.message : String(error);
  process.exitCode = 1;
} finally {
  await json('review-spice-qualification.json', receipt);
  const summaries = Array.isArray(receipt.spice)
    ? receipt.spice.map(({ circuit, observed, units, expected, relativeError }) =>
      '- ' + circuit + ' returned ' + observed + ' ' + units + ' against ' + expected + ' ' + units +
      ' analytically. Relative error was ' + (relativeError * 100).toFixed(6) + '%.')
    : [];
  await writeFile(join(evidence, '02_diff_spice.md'), [
    '# Visual revision diff and native SPICE', '', '**' + receipt.status + '**', '',
    ...(receipt.status === 'PASS' ? [
      'Signed KiCad 10.0.7 exported both native schematic and PCB plots. Sandboxed rasterization highlighted revisions in PNGs.',
      'The structured diff verified an added and a removed schematic component, a changed net, a moved PCB footprint, an added track and via, and a modified track.',
      'Both analyses used KiCad netlist extraction and native sandboxed ngspice. The repeated outputs matched exactly.', '', ...summaries, '',
      'The machine-readable ECAD–MCAD manifest and its STEP solid passed strict schema and digest checks. The validator rejected each omitted required geometry field.',
    ] : [receipt.error]), '',
    '[KiCad CLI 10.0](https://docs.kicad.org/10.0/en/cli/cli.html) · [ngspice manual](https://ngspice.sourceforge.io/docs/ngspice-45-manual.pdf)',
    '',
  ].join('\n'));
  console.log('E4S_WORKER ' + JSON.stringify({ status: receipt.status, error: receipt.error,
    spice: receipt.spice, nativeBinarySha256: receipt.nativeBinarySha256 }));
  await pool?.end();
  if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.end();
  await rm(storeDirectory, { recursive: true, force: true });
}
