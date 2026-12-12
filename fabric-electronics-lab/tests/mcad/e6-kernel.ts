import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardComponents, enclosureSchema, inspectStep } from '../../src/mcad/clearance.js';
import { canonicalStep, hashBytes } from '../../src/worker/formats.js';
import { mcadManifestSchema } from '../../src/worker/geometry-contract.js';
import { readGeometry } from '../../src/worker/geometry.js';
import { makeWorkspace, NativeSandbox, removeWorkspace } from '../../src/worker/sandbox.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The native kernel probe runs only on GitHub Actions');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'linux');
const { E5_E6_EVIDENCE, E6_OCP_VENV, NATIVE_KICAD_APP_RUN, NATIVE_KICAD_BIN_SHA256 } = process.env;
assert(E5_E6_EVIDENCE && E6_OCP_VENV && NATIVE_KICAD_APP_RUN && NATIVE_KICAD_BIN_SHA256);
const output = join(E5_E6_EVIDENCE, 'kernel-preflight');
await mkdir(output, { recursive: true });
const workspace = await makeWorkspace();
const receipt: Record<string, unknown> = { status: 'FAIL', scope: 'native kernel preflight only' };
try {
  const native = await NativeSandbox.fromVerifiedAppRun(NATIVE_KICAD_APP_RUN);
  assert.equal(await native.nativeBinaryHash(), NATIVE_KICAD_BIN_SHA256);
  const version = native.exec(workspace, ['version'], 10_000);
  receipt.version = version;
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), '10.0.7');
  const path = 'worker-fixture.kicad_pcb';
  const modelPath = 'models/probe.step';
  await mkdir(join(workspace.input, 'models'));
  const original = await readFile(new URL('../../fixtures/worker/worker-fixture.kicad_pcb', import.meta.url), 'utf8');
  const marker = '(uuid "c1111111-1111-4111-8111-111111111121")';
  const board = Buffer.from(original.replace(marker, marker +
    '\n    (model "${KIPRJMOD}/' + modelPath + '" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))'));
  assert.notEqual(board.toString('utf8'), original);
  await writeFile(join(workspace.input, path), board);
  const generation = spawnSync(join(E6_OCP_VENV, 'bin', 'python'), ['-I',
    fileURLToPath(new URL('../../src/mcad/brep.py', import.meta.url)), 'test-capacitor',
    join(workspace.input, modelPath), '15'],
  { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C.UTF-8' } });
  receipt.generation = { status: generation.status, stdout: generation.stdout, stderr: generation.stderr };
  assert.equal(generation.status, 0);
  const model = await readFile(join(workspace.input, modelPath));
  const command = native.exec(workspace, ['pcb', 'export', 'step', '--user-origin', '0x0mm', '--subst-models',
    '-o', '/output/board.step', '/input/' + path], 60_000);
  receipt.export = command;
  assert.equal(command.status, 0, 'Signed CLI STEP export failed');
  const step = canonicalStep(await readFile(join(workspace.output, 'board.step')));
  const files = [ { path: modelPath, bytes: model.length, sha256: hashBytes(model) },
    { path, bytes: board.length, sha256: hashBytes(board) } ];
  const manifest = mcadManifestSchema.parse({ ...readGeometry(board, path, new Set(files.map(item => item.path))),
    snapshotManifestSha256: hashBytes(Buffer.from(JSON.stringify(files))), toolchain: 'kicad-cli/10.0.7',
    step: { name: 'board.step', bytes: step.length, sha256: hashBytes(step) } });
  const fixture = enclosureSchema.parse(JSON.parse(
    await readFile(new URL('../../fixtures/mcad/fab-r4-enclosure.json', import.meta.url), 'utf8')));
  const result = await inspectStep(E6_OCP_VENV, step, manifest, fixture, boardComponents(board, path, files, fixture));
  receipt.measurements = result.result;
  receipt.worker = result.worker;
  assert(result.result.kernel.measuredReferences.includes('R1'));
  assert.equal(result.result.heights.find(item => item.reference === 'R1')?.seatedHeightMm, 15);
  assert(result.result.lidIntersectionMm3 > 0);
  await writeFile(join(output, 'input.step'), step);
  await writeFile(join(output, 'enclosure.step'), result.artifact);
  await writeFile(join(output, 'nominal-15mm.step'), model);
  receipt.status = 'PASS';
} catch (error) {
  receipt.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, 'native-kernel-preflight.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log('E6_KERNEL ' + JSON.stringify({ status: receipt.status, error: receipt.error, scope: receipt.scope }));
  await removeWorkspace(workspace);
}
