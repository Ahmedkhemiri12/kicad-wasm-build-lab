import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { deterministicJson, hashBytes } from '../worker/formats.js';
import { mcadManifestSchema } from '../worker/geometry-contract.js';
import { parseSexpr, type SExpression } from '../worker/geometry.js';

type Node = SExpression[];
const many = (tree: Node, name: string) => tree.filter((value): value is Node =>
  Array.isArray(value) && value[0] === name);
const one = (tree: Node, name: string) => many(tree, name)[0] ?? [];
const token = (value: SExpression | undefined) => typeof value === 'string' ? value : '';
const coord = (value: SExpression | undefined) => {
  const raw = token(value);
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed)) throw new Error('Invalid board coordinate');
  return parsed;
};
const millimeters = z.number().finite();
const positive = millimeters.positive();
const nonnegative = millimeters.nonnegative();
const point = z.tuple([millimeters, millimeters]);
const bbox = z.tuple([millimeters, millimeters, millimeters, millimeters, millimeters, millimeters]);
const designator = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,40}$/);
const close = (value: number) => Number(value.toFixed(6));

export const enclosureSchema = z.object({
  schema: z.literal('fabric-lab-enclosure/v1'), units: z.literal('mm'),
  cavityXYMm: z.tuple([millimeters, millimeters, millimeters, millimeters]),
  wallThicknessMm: positive, floorZMm: millimeters.negative(), lidZMm: positive,
  minimumWallClearanceMm: positive, holeToleranceMm: positive,
  standoffOuterDiameterMm: positive, standoffDrillDiameterMm: positive,
  standoffs: z.array(z.object({ reference: designator, stepXYMm: point }).strict()).length(4),
  usbCutout: z.object({ reference: designator, connectorMatingCenterLocalMm: point,
    boardEdgeXMm: millimeters, centerYStepMm: millimeters, widthMm: positive,
    minimumZMm: millimeters, maximumZMm: millimeters, centerToleranceMm: positive,
    matingGaugeWidthMm: positive, matingGaugeHeightMm: positive, matingAxisZMm: millimeters,
    maximumRecessMm: positive }).strict(),
}).strict().superRefine((fixture, context) => {
  const [x1, y1, x2, y2] = fixture.cavityXYMm;
  const usb = fixture.usbCutout;
  if (x1 >= x2 || y1 >= y2 || usb.minimumZMm >= usb.maximumZMm ||
      usb.matingGaugeWidthMm > usb.widthMm || usb.matingAxisZMm - usb.matingGaugeHeightMm / 2 < usb.minimumZMm ||
      usb.matingAxisZMm + usb.matingGaugeHeightMm / 2 > usb.maximumZMm ||
      fixture.standoffDrillDiameterMm >= fixture.standoffOuterDiameterMm ||
      new Set(fixture.standoffs.map(hole => hole.reference)).size !== 4)
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent enclosure dimensions' });
});
export type Enclosure = z.infer<typeof enclosureSchema>;
export type NativeManifest = z.infer<typeof mcadManifestSchema>;
type ManifestEntry = { path: string; sha256: string; bytes: number };
// Keep positional data separate from the signed v1 manifest. It is read directly from the
// snapshot whose digest the manifest binds, and measurements come from the STEP assembly.
export function boardComponents(board: Buffer, boardPath: string, files: readonly ManifestEntry[], fixture: Enclosure) {
  const tree = parseSexpr(board.toString('utf8'), 'kicad_pcb');
  const byPath = new Map(files.map(file => [file.path, file.sha256]));
  const standoffs = new Set(fixture.standoffs.map(hole => hole.reference));
  const entries = many(tree, 'footprint').flatMap(node => {
    const raw = token(many(node, 'property').find(prop => prop[1] === 'Reference')?.[2]) ||
      token(many(node, 'fp_text').find(prop => prop[1] === 'reference')?.[2]);
    const attributes = one(node, 'attr');
    const modelNodes = many(node, 'model');
    const bareTestPad = /^TestPoint:TestPoint_Pad_/.test(token(node[1])) &&
      attributes.includes('exclude_from_bom') && attributes.includes('exclude_from_pos_files');
    if (attributes.includes('dnp') || (!modelNodes.length && (standoffs.has(raw) || bareTestPad))) return [];
    const reference = designator.parse(raw);
    const at = one(node, 'at');
    const models = modelNodes.map(model => {
      const source = token(model[1]);
      const relative = /^\$\{KIPRJMOD\}\/(models\/[A-Za-z0-9][A-Za-z0-9._ -]*\.step)$/i.exec(source)?.[1];
      const sha256 = relative ? byPath.get(posix.join(posix.dirname(boardPath), relative)) ?? null : null;
      return { source, sha256 };
    });
    return [{ reference, boardXYMm: [coord(at[1]), coord(at[2])] as [number, number],
      angleDegrees: at[3] === undefined ? 0 : coord(at[3]), models }];
  });
  if (new Set(entries.map(entry => entry.reference)).size !== entries.length)
    throw new Error('Duplicate populated footprint reference');
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a.reference), Buffer.from(b.reference)));
}

const brepSchema = z.object({
  kernel: z.literal('Open CASCADE 7.9.3'),
  assemblyBoundsMm: bbox, assemblyVolumeMm3: positive,
  measuredReferences: z.array(designator), absentReferences: z.array(designator),
  components: z.array(z.object({ reference: designator, boundsMm: bbox, volumeMm3: positive,
    modelOriginsZMm: z.array(millimeters).min(1) }).strict()),
  enclosureIntersectionsMm3: z.array(nonnegative).length(9),
  lidIntersectionMm3: nonnegative,
  standoffBoreIntersectionsMm3: z.record(designator, nonnegative),
  usb: z.object({ boundsMm: bbox, openingIntersectionMm3: nonnegative,
    wallIntersectionMm3: nonnegative, wallPlaneIntersectionMm3: nonnegative,
    gaugeWallIntersectionMm3: nonnegative, gaugeOpeningIntersectionMm3: nonnegative,
    stepPortCenterYMm: millimeters, recessMm: nonnegative }).strict().nullable(),
  volumeToleranceMm3: z.literal(0.00001),
}).strict();
type KernelOutput = z.infer<typeof brepSchema>;
type Component = ReturnType<typeof boardComponents>[number];

export function checkClearance(manifest: NativeManifest, fixture: Enclosure,
  nativeComponents: readonly Component[], kernel: KernelOutput) {
  const step = ([x, y]: readonly [number, number]) =>
    [close(x - manifest.origin.boardXY[0]), close(manifest.origin.boardXY[1] - y)] as const;
  const [x1, y1, x2, y2] = fixture.cavityXYMm;
  const outlineClearanceMm = close(Math.min(...manifest.outlinePolygon.map(location => {
    const [x, y] = step(location);
    return Math.min(x - x1, x2 - x, y - y1, y2 - y);
  })));
  const standoffs = fixture.standoffs.map(expected => {
    const candidates = manifest.mountingHoles.filter(hole => hole.reference === expected.reference);
    if (candidates.length !== 1) return { reference: expected.reference, pass: false, reason: 'missing-or-duplicate-hole' };
    const actual = candidates[0];
    const [x, y] = step(actual.centerMm);
    const [u, v] = expected.stepXYMm;
    const concentricityMm = close(Math.hypot(x - u, y - v));
    const boreIntersectionMm3 = kernel.standoffBoreIntersectionsMm3[expected.reference];
    return { reference: expected.reference, expectedStepXYMm: expected.stepXYMm, actualStepXYMm: [x, y],
      concentricityMm, drillMm: actual.drillMm, boreIntersectionMm3,
      pass: concentricityMm <= fixture.holeToleranceMm && actual.shape === 'round' &&
        !actual.plated && actual.drillMm.every(diameter =>
          Math.abs(diameter - fixture.standoffDrillDiameterMm) <= fixture.holeToleranceMm) &&
        typeof boreIntersectionMm3 === 'number' && boreIntersectionMm3 <= kernel.volumeToleranceMm3 };
  });
  const connector = nativeComponents.find(entry => entry.reference === fixture.usbCutout.reference);
  const centerInBoard: [number, number] | null = connector ? (() => {
    const [u, v] = fixture.usbCutout.connectorMatingCenterLocalMm;
    const [x, y] = connector.boardXYMm;
    const angle = connector.angleDegrees * Math.PI / 180;
    return [close(x + u * Math.cos(angle) + v * Math.sin(angle)),
      close(y - u * Math.sin(angle) + v * Math.cos(angle))];
  })() : null;
  const usbCenter = centerInBoard ? step(centerInBoard)[1] : null;
  const usbOffset = usbCenter === null ? null : close(fixture.usbCutout.centerYStepMm - usbCenter);
  const usb = { reference: fixture.usbCutout.reference, footprintBoardXYMm: connector?.boardXYMm ?? null,
    mouthDatumBoardXYMm: centerInBoard,
    cutoutCenterYStepMm: fixture.usbCutout.centerYStepMm, actualCenterYStepMm: usbCenter,
    alongEdgeOffsetMm: usbOffset, measurements: kernel.usb,
    pass: usbOffset !== null && Math.abs(usbOffset) <= fixture.usbCutout.centerToleranceMm &&
      centerInBoard !== null && Math.abs(centerInBoard[0] - fixture.usbCutout.boardEdgeXMm) <= fixture.usbCutout.centerToleranceMm &&
      !!kernel.usb && kernel.usb.recessMm <= fixture.usbCutout.maximumRecessMm &&
      kernel.usb.boundsMm[2] <= fixture.usbCutout.matingAxisZMm && kernel.usb.boundsMm[5] >= fixture.usbCutout.matingAxisZMm &&
      kernel.usb.gaugeOpeningIntersectionMm3 > kernel.volumeToleranceMm3 &&
      kernel.usb.gaugeWallIntersectionMm3 <= kernel.volumeToleranceMm3 &&
      kernel.usb.wallIntersectionMm3 <= kernel.volumeToleranceMm3 };

  const heights = kernel.components.map(component => ({
    reference: component.reference,
    modelHeightMm: close(component.boundsMm[5] - component.boundsMm[2]),
    seatedHeightMm: close(Math.max(0, component.boundsMm[5] - Math.min(...component.modelOriginsZMm))),
    aboveNominalBoardMm: close(Math.max(0, component.boundsMm[5] - manifest.boardThickness)),
    topZMm: component.boundsMm[5],
    clearanceMm: close(fixture.lidZMm - component.boundsMm[5]),
  }));
  const heightViolations = heights.filter(component => component.clearanceMm < -0.00001);
  const missing = new Map<string, { reference: string; models: string[]; reasons: string[] }>();
  const addMissing = (reference: string, reason: string, model?: string) => {
    const item = missing.get(reference) ?? { reference, models: [], reasons: [] };
    if (model && !item.models.includes(model)) item.models.push(model);
    if (!item.reasons.includes(reason)) item.reasons.push(reason);
    missing.set(reference, item);
  };
  for (const diagnostic of manifest.missing3DModels)
    addMissing(diagnostic.reference, diagnostic.diagnostic, diagnostic.model);
  for (const component of nativeComponents) {
    if (!component.models.length) addMissing(component.reference, 'no-model-reference');
    for (const model of component.models)
      if (!model.sha256) addMissing(component.reference, 'model-not-verified-in-snapshot', model.source);
  }
  for (const reference of kernel.absentReferences) addMissing(reference, 'component-absent-from-signed-step');
  const diagnostics = { missing_3d_models: [...missing.values()].sort((a, b) =>
    Buffer.compare(Buffer.from(a.reference), Buffer.from(b.reference))) };
  const enclosureClashes = kernel.enclosureIntersectionsMm3.map((volumeMm3, index) => ({
    obstruction: ['west-wall', 'east-wall', 'south-wall', 'north-wall', 'floor',
      ...fixture.standoffs.map(hole => hole.reference)][index],
    volumeMm3,
  })).filter(item => item.volumeMm3 > kernel.volumeToleranceMm3);
  const violations = [
    ...(outlineClearanceMm < fixture.minimumWallClearanceMm ? ['board-wall-clearance'] : []),
    ...(standoffs.some(hole => !hole.pass) ? ['standoff-concentricity-or-bore'] : []),
    ...(!usb.pass ? ['usb-cutout-alignment'] : []),
    ...(heightViolations.length || kernel.lidIntersectionMm3 > kernel.volumeToleranceMm3 ? ['lid-height'] : []),
    ...(enclosureClashes.length ? ['enclosure-solid-interference'] : []),
    ...(diagnostics.missing_3d_models.length ? ['missing-3d-models'] : []),
  ];
  return { schema: 'fabric-electronics-clearance/v1', pass: violations.length === 0,
    outlineClearanceMm, standoffs, usb, heights, heightViolations, enclosureClashes,
    lidIntersectionMm3: kernel.lidIntersectionMm3, diagnostics, violations, kernel };
}
export type ClearanceReport = ReturnType<typeof checkClearance>;

const checkerFile = fileURLToPath(new URL('./brep.py', import.meta.url));
const maxArtifact = 64 * 1024 ** 2;
const memoryLimit = 2 * 1024 ** 3;
export async function inspectStep(venv: string, step: Buffer, manifest: NativeManifest,
  fixture: Enclosure, components: readonly Component[]) {
  if (!isAbsolute(venv) || process.platform !== 'linux' || process.getuid?.() === 0)
    throw new Error('The OCCT checker requires an unprivileged Linux service account and absolute environment path');
  const runtime = await realpath(venv);
  if (!(await stat(join(runtime, 'bin', 'python'))).isFile()) throw new Error('OCCT Python is unavailable');
  const scratch = await mkdtemp(join(tmpdir(), 'fabric-e6-cad-'));
  try {
    const input = join(scratch, 'input'), output = join(scratch, 'output');
    await Promise.all([mkdir(input), mkdir(output)]);
    await Promise.all([
      writeFile(join(input, 'board.step'), step, { flag: 'wx', mode: 0o400 }),
      writeFile(join(input, 'fixture.json'), deterministicJson({ fixture,
        modelReferences: components.map(component => component.reference), boardThicknessMm: manifest.boardThickness }),
      { flag: 'wx', mode: 0o400 }),
    ]);
    const child = spawnSync('/usr/bin/bwrap', [
      '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts',
      '--clearenv', '--die-with-parent', '--new-session',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--symlink', 'usr/bin', '/bin',
      '--ro-bind', runtime, '/ocp', '--ro-bind', checkerFile, '/checker.py',
      '--ro-bind', input, '/input', '--bind', output, '/output', '--chdir', '/input',
      '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LC_ALL', 'C.UTF-8', '--setenv', 'TZ', 'UTC',
      '--setenv', 'HOME', '/tmp', '--setenv', 'PYTHONNOUSERSITE', '1',
      '--', '/usr/bin/prlimit', '--cpu=60:60', '--as=' + memoryLimit + ':' + memoryLimit,
      '--fsize=' + maxArtifact + ':' + maxArtifact, '--core=0:0', '--nofile=64:64',
      '--', '/ocp/bin/python', '-I', '/checker.py', 'inspect', '/input/board.step',
      '/input/fixture.json', '/output/measurements.json', '/output/enclosure.step',
    ], { env: { PATH: '/usr/bin:/bin' }, timeout: 90_000, killSignal: 'SIGKILL',
      encoding: 'utf8', maxBuffer: 1024 * 1024 });
    if (child.status !== 0) throw new Error('OCCT clearance worker failed (' + (child.error ?? child.signal ?? child.status) +
      ')\n' + child.stdout + child.stderr);
    const artifact = await readFile(join(output, 'enclosure.step'));
    if (!/^ISO-10303-21;/.test(artifact.toString('utf8')) ||
        !/MANIFOLD_SOLID_BREP\(/.test(artifact.toString('utf8'))) throw new Error('Invalid enclosure STEP');
    const kernel = brepSchema.parse(JSON.parse(await readFile(join(output, 'measurements.json'), 'utf8')));
    const result = checkClearance(manifest, fixture, components, kernel);
    return { result, artifact, artifactSha256: hashBytes(artifact),
      worker: { stdout: child.stdout, stderr: child.stderr, memoryLimit,
        network: 'new network namespace', cpuSeconds: 60, wallTimeoutMs: 90_000 } };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
