import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { Pool } from 'pg';
import { withProjectLock, sha256, type FileInput, type Project, type Snapshot } from '../../src/control/index.js';
import { trustedProjectLibraryPath } from '../../src/control/archive.js';
import { readCatalogBom } from '../../src/catalog/bom.js';
import { parseSexpr, readGeometry, type SExpression } from '../../src/worker/geometry.js';
import { NativeSandbox, defaultTimeoutMs, makeWorkspace, removeWorkspace, type Workspace } from '../../src/worker/sandbox.js';
import { simulateLinearSpice, type SpiceAnalysis } from '../../src/worker/spice.js';
import type { VerificationWorker } from '../../src/worker/worker.js';

export const boardName = 'fab-r4.kicad_pcb';
export const schematicName = 'fab-r4.kicad_sch';
const primarySheets = ['actuators.kicad_sch', 'mcu.kicad_sch', 'power.kicad_sch', 'sensors_safety.kicad_sch'];
const rules = 'jlcpcb_4layer_v1.kicad_dru';
export const boardReview = 'pending_ee_review' as const;

export interface BenchmarkMetadata {
  spice: {
    debounce: { resistor: string; capacitor: string };
    divider: { high: string; low: string; inputVolts: number };
  };
}
export type NativeJob = Awaited<ReturnType<VerificationWorker['run']>>;
export type ContentStore = { get(sha256: string): Promise<Buffer> };

type Atom = SExpression;
type Tree = Atom[];
export const many = (tree: Tree, key: string) => tree.filter((value): value is Tree =>
  Array.isArray(value) && value[0] === key);
export const one = (tree: Tree, key: string) => many(tree, key)[0] ?? [];
export const atom = (value: Atom | undefined) => typeof value === 'string' ? value : '';
export const field = (tree: Tree, key: string) => atom(one(tree, key)[1]);
export const property = (tree: Tree, key: string) => atom(many(tree, 'property').find(item => item[1] === key)?.[2]);
const referencePattern = /^[A-Z][A-Z0-9]{0,5}[0-9]{1,5}$/;

async function filesIn(root: string, path = root): Promise<FileInput[]> {
  const output: FileInput[] = [];
  for (const entry of (await readdir(path, {withFileTypes: true})).sort((a,b) => a.name.localeCompare(b.name))) {
    const target = join(path, entry.name);
    const name = relative(root, target).split(sep).join('/');
    if (entry.isDirectory()) {
      if (name === 'models' || /^libraries(?:\/(?:symbols(?:\/[\w.-]+\.kicad_symdir)?|footprints(?:\/[\w.-]+\.pretty)?))?$/.test(name))
        output.push(...await filesIn(root, target));
      continue;
    }
    if (!/^(?:[\w.-]+\.kicad_(?:pcb|sch|pro|dru|wks|sym|mod)|models\/[\w.-]+\.step)$/.test(name) &&
      !trustedProjectLibraryPath.test(name)) continue;
    if (!entry.isFile() || (await lstat(target)).size > 8 * 1024 ** 2) throw new Error('Invalid artifact ' + name);
    output.push({ path: name, bytes: await readFile(target) });
  }
  return output;
}

export async function readBenchmark(root: string) {
  const [files, metadata, review] = await Promise.all([
    filesIn(root), readFile(join(root, 'benchmark.json'), 'utf8').then(json => JSON.parse(json) as BenchmarkMetadata),
    readFile(join(root, 'design-review.json'), 'utf8').then(json => JSON.parse(json)),
  ]);
  assert.equal(review.design_review_status, boardReview);
  assert(metadata.spice);
  const names = [boardName, schematicName, ...primarySheets];
  for (const expected of names) assert(files.some(file => file.path === expected), 'Missing benchmark ' + expected);
  const trustedStepModels = new Map(files.filter(file => file.path.startsWith('models/'))
    .map(file => [file.path, sha256(file.bytes)] as const));
  const trustedProjectLibraries = new Map(files.filter(file => trustedProjectLibraryPath.test(file.path))
    .map(file => [file.path, sha256(file.bytes)] as const));
  return { files, metadata, review, trustedStepModels, trustedProjectLibraries };
}

export function inspectBoard(board: Buffer, manifest: string[]) {
  const root = parseSexpr(board.toString('utf8'), 'kicad_pcb');
  const boardNets = new Set<string>();
  const layers = one(root, 'layers').filter(Array.isArray).map(row => atom(row[1])).filter(name => name.endsWith('.Cu'));
  const footprints = [...many(root, 'footprint'), ...many(root, 'module')];
  for (const net of many(root, 'net')) {
    if (net[2]) boardNets.add(atom(net[2]));
    else if (net[1] && net[1] !== '0') boardNets.add(atom(net[1]));
  }
  for (const component of footprints) {
    for (const pad of many(component,'pad')) {
      const net = one(pad, 'net');
      if (net[2]) boardNets.add(atom(net[2]));
      else if (net[1] && !/^\d+$/.test(atom(net[1]))) boardNets.add(atom(net[1]));
    }
  }
  const metrics = {
    physicalComponents: footprints.filter(row => !/^(?:H|MH)\d+$/.test(property(row,'Reference'))).length,
    footprints: footprints.length, boardNets: boardNets.size,
    traces: many(root, 'segment').length + many(root, 'arc').length, vias: many(root, 'via').length,
    sheets: manifest.filter(name => name.endsWith('.kicad_sch')).length, copperLayers: layers,
    pours: many(root, 'zone').filter(zone => !one(zone, 'keepout').length).length,
    filledPours: many(root, 'zone').filter(zone => many(zone, 'filled_polygon').length > 0).length,
    mountingKeepouts: many(root, 'zone').filter(zone => one(zone, 'keepout').length > 0).length,
  };
  return { metrics, geometry: readGeometry(board, boardName, new Set(manifest)) };
}

export function checkConstruction(result: ReturnType<typeof inspectBoard>, rootSheet: Buffer) {
  const {metrics, geometry} = result;
  assert.deepEqual(metrics.copperLayers, ['F.Cu','In1.Cu','In2.Cu','B.Cu']);
  const x = geometry.outlinePolygon.map(point => point[0]);
  const y = geometry.outlinePolygon.map(point => point[1]);
  assert.equal(Math.max(...x) - Math.min(...x), 80);
  assert.equal(Math.max(...y) - Math.min(...y), 55);
  assert.equal(geometry.boardThickness, 1.6);
  assert.equal(geometry.mountingHoles.length, 4);
  assert(geometry.mountingHoles.every(hole => !hole.plated && hole.drillMm.every(size => size >= 3 && size <= 3.4)));
  assert.equal(metrics.sheets, 5);
  const root = parseSexpr(rootSheet.toString('utf8'), 'kicad_sch');
  const childNames = many(root, 'sheet').map(sheet =>
    property(sheet, 'Sheetfile') || property(sheet, 'Sheet file') || property(sheet, 'Sheet File'));
  assert.deepEqual(childNames.sort(), [...primarySheets].sort());
  assert(metrics.traces > 0 && metrics.vias > 0, 'Board must have actual tracks and vias');
  assert(metrics.pours >= 2 && metrics.filledPours >= 2, 'Board must have two filled copper pours');
  assert(metrics.mountingKeepouts >= 4, 'Board must have four mounting keepouts');
}

export async function installBenchmark(pool: Pool, service: {
  assignRole: (...args: Parameters<import('../../src/control/index.js').ProjectService['assignRole']>) => Promise<void>;
  createSnapshot: import('../../src/control/index.js').ProjectService['createSnapshot'];
}, project: Project, student: import('../../src/control/index.js').Principal, tutorId: string,
  benchmark: Awaited<ReturnType<typeof readBenchmark>>) {
  return withProjectLock(pool, project.id, async db => {
    await service.assignRole(db, project, student, tutorId, 'tutor');
    await assert.rejects(() => service.createSnapshot(db, project.id, student.userId, {
      parentId: null, files: benchmark.files,
    }), /disallowed_archive_extension/);
    return service.createSnapshot(db, project.id, student.userId, {
      parentId: null, files: benchmark.files, trustedStepModels: benchmark.trustedStepModels,
      trustedProjectLibraries: benchmark.trustedProjectLibraries,
    });
  });
}

export async function exportJob(job: NativeJob, store: ContentStore, directory: string) {
  await mkdir(directory, {recursive: true});
  const receipt = await store.get(job.receiptSha256);
  assert.equal(sha256(receipt), job.receiptSha256);
  await writeFile(join(directory, 'worker-receipt.json'), receipt);
  const outputs = new Map<string, Buffer>();
  for (const row of job.files) {
    const content = await store.get(row.sha256);
    assert.equal(content.length, row.bytes);
    assert.equal(sha256(content), row.sha256);
    await writeFile(join(directory, row.name), content);
    outputs.set(row.name, content);
  }
  return outputs;
}

export function recheckNative(kind: NativeJob['kind'], outputs: Map<string, Buffer>) {
  const get = (name: string) => {
    const bytes = outputs.get(name);
    assert(bytes && bytes.length > 0, 'Missing native ' + name);
    return bytes;
  };
  if (kind === 'erc' || kind === 'drc') {
    const report = JSON.parse(get(kind + '.json').toString('utf8'));
    assert.equal(report.kicad_version, '10.0.7');
    function findings(item: unknown): number {
      if (Array.isArray(item)) return item.reduce((sum, row) => sum + findings(row), 0);
      if (typeof item !== 'object' || item === null) return 0;
      return Object.entries(item).reduce((sum, [key, value]) => sum +
        (/^(violations|unconnected_items|schematic_parity)$/.test(key) && Array.isArray(value) ? value.length : findings(value)), 0);
    }
    return {findings: findings(report)};
  }
  if (kind === 'mfg_pack') {
    assert(get('mfg_pack.zip').subarray(0, 4).equals(Buffer.from([0x50,0x4b,3,4])));
    const gerbers = [...outputs.keys()].filter(name => name.endsWith('.gbr'));
    for (const name of ['F_Cu','In1_Cu','In2_Cu','B_Cu','Edge_Cuts']) {
      const matching = gerbers.find(file => file.endsWith('-' + name + '.gbr'));
      assert(matching, 'Missing Gerber layer ' + name);
      assert.match(get(matching).toString('utf8'), /D0[13]\*/);
      assert.match(get(matching).toString('utf8'), /M02\*\s*$/);
    }
    const drill = [...outputs.keys()].filter(name => name.endsWith('.drl'));
    assert(drill.some(name => /-NPTH\.drl$/.test(name) && /M48/.test(get(name).toString('utf8'))));
    assert(drill.some(name => /-PTH\.drl$/.test(name) && /M48/.test(get(name).toString('utf8'))));
    const bom = readCatalogBom(get('bom.csv'));
    const issues = JSON.parse(get('catalog-audit.json').toString('utf8')).issues as unknown[];
    assert(bom.length && get('cpl.csv').toString('utf8').trim().split(/\r?\n/).length > 1);
    return {gerbers: gerbers.length, drill: drill.length, bom: bom.length,
      unboundBOMRows: bom.filter(row => !row.MPN || !row.Supplier || !row['Supplier SKU']).length,
      catalogIssues: issues.length};
  }
  if (kind === 'mcad_package') {
    const manifest = JSON.parse(get('fabric-ecad-mcad.json').toString('utf8'));
    const step = get('board.step');
    assert.equal(manifest.schema, 'fabric-ecad-mcad/v1');
    assert.equal(manifest.step.sha256, sha256(step));
    assert.match(step.toString('utf8'), /MANIFOLD_SOLID_BREP\(/);
    assert.match(step.toString('utf8'), /END-ISO-10303-21;\s*$/);
    return {missingModels: manifest.missing3DModels.length, stepBytes: step.length};
  }
  throw new Error('Expected native fabrication qualification job');
}

export const benchmarkRules = (snapshot: Snapshot) => {
  const native = snapshot.manifest.find(file => file.path === rules)?.path;
  return native ?? snapshot.manifest.find(file => file.path === boardName.replace(/pcb$/, 'dru'))?.path;
};

function nativeReceipt(command: ReturnType<NativeSandbox['exec']>) {
  assert(command.status === 0 && !command.error, JSON.stringify(command).slice(0, 3500));
  return command;
}

async function materializeSnapshot(workspace: Workspace, snapshot: Snapshot, store: ContentStore) {
  for (const file of snapshot.manifest) {
    if (!/^[\w.-]+\.kicad_(sch|pro)$/.test(file.path)) continue;
    const content = await store.get(file.sha256);
    assert.equal(sha256(content), file.sha256);
    await mkdir(dirname(join(workspace.input, file.path)), {recursive: true});
    await writeFile(join(workspace.input, file.path), content, {flag: 'wx'});
  }
}

function passiveValue(value: string) {
  const match = /^(\d+(?:\.\d+)?)\s*([pnumkM]?)(?:Ω|ohm|[fF])?$/.exec(value.trim());
  assert(match, 'Expected a positive passive value in the native netlist, found ' + value);
  const scales: Record<string, number> = {'':1,p:1e-12,n:1e-9,u:1e-6,m:1e-3,k:1e3,M:1e6};
  const result = Number(match[1]) * scales[match[2]];
  assert(Number.isFinite(result) && result > 0);
  return result;
}

function readPair(root: Tree, first: string, second: string) {
  assert(referencePattern.test(first) && referencePattern.test(second) && first !== second);
  const components = many(one(root,'components'), 'comp');
  const nativeNets = many(one(root,'nets'), 'net');
  function legs(id: string) {
    const native = components.filter(item => field(item,'ref') === id);
    assert.equal(native.length, 1, 'Expected a unique schematic reference ' + id);
    const nodes = nativeNets.flatMap(net => many(net, 'node').filter(item => field(item,'ref') === id)
      .map(item => ({ net: field(net, 'name'), pin: field(item, 'pin') })));
    assert.equal(nodes.length, 2, 'Expected two connected pins for ' + id);
    assert(nodes.every(node => node.net !== '' && !/^unconnected-/i.test(node.net)));
    assert.notEqual(nodes[0].net, nodes[1].net);
    return { reference: id, value: field(native[0], 'value'), nodes };
  }
  const upper = legs(first);
  const lower = legs(second);
  const common = upper.nodes.filter(a => lower.nodes.some(b => a.net === b.net));
  assert.equal(common.length, 1, 'Passives must share exactly one measured junction');
  const junction = common[0].net;
  const input = upper.nodes.find(node => node.net !== junction)!.net;
  const ground = lower.nodes.find(node => node.net !== junction)!.net;
  assert(/(?:^|\/)(?:GND|0)$/i.test(ground), 'Expected an explicit common return net, found ' + ground);
  assert.notEqual(input, ground);
  return {upper, lower, junction, input, ground};
}

export async function benchmarkSpice(options: { snapshot: Snapshot; store: ContentStore;
  metadata: BenchmarkMetadata; appRun: string; nativeDigest: string; evidence: string }) {
  const {snapshot, store, metadata, appRun, nativeDigest, evidence} = options;
  const sandbox = await NativeSandbox.fromVerifiedAppRun(appRun);
  assert.equal(await sandbox.nativeBinaryHash(), nativeDigest);
  const workspace = await makeWorkspace();
  try {
    await materializeSnapshot(workspace, snapshot, store);
    nativeReceipt(sandbox.exec(workspace, ['version'], defaultTimeoutMs));
    const exported = nativeReceipt(sandbox.exec(workspace, ['sch','export','netlist','--format','kicadsexpr','-o',
      '/output/benchmark.net', '/input/' + schematicName], defaultTimeoutMs));
    const raw = await readFile(join(workspace.output, 'benchmark.net'));
    const root = parseSexpr(raw.toString('utf8').replace(/^\uFEFF/, ''),'export');
    await mkdir(evidence, {recursive:true});
    await writeFile(join(evidence, 'benchmark.net'), raw);
    const specs = [
      {name:'limit-switch-debounce', parts:readPair(root,metadata.spice.debounce.resistor,metadata.spice.debounce.capacitor), ac: true},
      {name:'vin-divider', parts:readPair(root,metadata.spice.divider.high,metadata.spice.divider.low), ac:false},
    ];
    const result = [];
    for (const spec of specs) {
      const {parts} = spec;
      const a = passiveValue(parts.upper.value), b = passiveValue(parts.lower.value);
      const drive = metadata.spice.divider.inputVolts;
      assert.equal(drive, 24);
      const expected = spec.ac ? 1 / (2 * Math.PI * a * b) : drive * b / (a + b);
      const analysis: SpiceAnalysis = spec.ac
        ? {kind:'ac', node:'out', startHz:1, stopHz:1e6, pointsPerDecade:100, targetMagnitude:1 / Math.sqrt(2)}
        : {kind:'op', node:'out'};
      const deck = [
        spec.ac ? 'Vstim in 0 DC 0 AC 1' : 'Vstim in 0 DC ' + drive,
        parts.upper.reference + ' in out ' + a, parts.lower.reference + ' out 0 ' + b, '.end',
      ].join('\n');
      const directory = join(evidence, spec.name);
      await mkdir(directory);
      const commands: unknown[] = [];
      const sim = await makeWorkspace();
      try {
        const products = await simulateLinearSpice(sim, deck, analysis, (stage, args) => {
          commands.push(nativeReceipt(sandbox.execSpice(stage, args, defaultTimeoutMs)));
        }, 'kicadsexpr-subcircuit');
        for (const [name, bytes] of products) await writeFile(join(directory, name), bytes);
        const measurements = JSON.parse(products.get('spice-results.json')!.toString('utf8'));
        const observed = Number(spec.ac ? measurements.fallingCrossingHz : measurements.voltage);
        const relativeError = Math.abs(observed - expected) / expected;
        const proof = {name:spec.name, expected, observed, relativeError, units:spec.ac?'Hz':'V',
          sourceNetlistSha256:sha256(raw), snapshotManifestSha256:snapshot.manifestSha256, parts, commands, exported};
        await writeFile(join(directory,'topology-proof.json'), JSON.stringify(proof,null,2) + '\n');
        assert(relativeError < .01, 'Analytical error exceeds one percent for ' + spec.name);
        result.push(proof);
      } finally {
        await removeWorkspace(sim);
      }
    }
    return result;
  } finally {
    await removeWorkspace(workspace);
  }
}
