
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Pool } from 'pg';
import { canonicalFabricationFile, canonicalNativeReport, canonicalStep, deterministicJson, deterministicZip, hashBytes } from './formats.js';
import { fabricationLayers, readGeometry } from './geometry.js';
import { mcadManifestSchema } from './geometry-contract.js';
import { makeVisualDiff } from './design-review.js';
import { defaultTimeoutMs, makeWorkspace, maxOutputBytes, memoryBytes, NativeSandbox, removeWorkspace } from './sandbox.js';
import type { CommandReceipt, Workspace } from './sandbox.js';
import { makeSpiceAnalysis, parseSpiceAnalysis, type SpiceAnalysis } from './spice.js';
import { trustedProjectLibraryPath } from '../control/archive.js';

export const toolchain = 'kicad-cli/10.0.7';
export const snapshotToolchain = 'kicad-native-10.0.7';
export const baseKinds = ['erc', 'drc', 'mfg_pack', 'mcad_package'] as const;
export const kinds = [...baseKinds, 'visual_diff', 'spice'] as const;
export type JobKind = typeof kinds[number];

type InputFile = { path: string; sha256: string; bytes: number };
type Snapshot = { id: string; projectId: string; toolchainId: string; manifestSha256: string; manifest: InputFile[] };
type ObjectStore = { get(sha256: string): Promise<Buffer>; put(bytes: Buffer, sha256?: string): Promise<string> };
export type VerificationInput = {
  snapshotId: string; snapshotBId?: string; requestedBy: string; kind: JobKind;
  boardPath?: string; schematicPath?: string; rulesPath?: string;
  boardPathB?: string; schematicPathB?: string; spiceAnalysis?: SpiceAnalysis;
};
type RunnerOptions = { db: Pool; store: ObjectStore; getSnapshot(id: string): Promise<Snapshot | null | undefined>;
  appRun: string; appBinarySha256: string;
  catalogBom?: {
    arguments: readonly string[];
    audit(snapshotId: string, csv: Buffer): Promise<Parameters<typeof deterministicJson>[0]>;
  };
};
type Artifact = { name: string; bytes: number; sha256: string };
const hashPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxInputBytes = 64 * 1024 ** 2;
const maxInputFiles = 256;
const maxOutputFiles = 128;

function safePath(value: string) {
  if (typeof value === 'string' && value.length <= 200 && trustedProjectLibraryPath.test(value)) return value;
  if (typeof value !== 'string' || value.length > 240 ||
    !value.split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,127}$/.test(part) &&
    !part.endsWith('.') && !part.endsWith(' '))) {
    throw new Error('Rejected unsafe snapshot path');
  }
  return value;
}

function outputPath(name: string) {
  if (safePath(name).includes('/')) throw new Error('Verification output must be a flat set of files');
  return name;
}

function chooseFile(manifest: InputFile[], extension: string, requested?: string, preferred?: string) {
  const paths = manifest.map(file => file.path).filter(path => path.endsWith(extension));
  if (requested !== undefined) {
    if (!paths.includes(safePath(requested))) throw new Error('File is absent from immutable snapshot: ' + requested);
    return requested;
  }
  if (preferred && paths.includes(preferred)) return preferred;
  if (paths.length !== 1) throw new Error('Specify one top-level design file for ' + extension);
  return paths[0];
}

function validateInputs(input: VerificationInput) {
  if (!kinds.includes(input.kind) || !uuidPattern.test(input.snapshotId)
    || !/^[a-zA-Z0-9_.@:-]{1,128}$/.test(input.requestedBy)) {
    throw new Error('Invalid verification job identity');
  }
  if (input.rulesPath !== undefined && input.kind !== 'drc')
    throw new Error('A custom ruleset is only applicable to drc jobs');
  if (input.kind === 'visual_diff' && (!input.snapshotBId || !uuidPattern.test(input.snapshotBId)))
    throw new Error('Visual diff requires a second immutable snapshot');
  if (input.kind !== 'visual_diff' &&
      [input.snapshotBId, input.boardPathB, input.schematicPathB].some(value => value !== undefined))
    throw new Error('A second snapshot is only applicable to visual diff jobs');
  if (input.spiceAnalysis !== undefined && input.kind !== 'spice')
    throw new Error('A SPICE analysis is only applicable to spice jobs');
}

async function materialize(snapshot: Snapshot, store: ObjectStore, workspace: Workspace) {
  if (!hashPattern.test(snapshot.manifestSha256)
      || snapshot.manifest.length < 1 || snapshot.manifest.length > maxInputFiles) {
    throw new Error('Invalid immutable snapshot manifest');
  }
  const names = new Set<string>();
  let total = 0;
  for (const file of snapshot.manifest) {
    safePath(file.path);
    if (!hashPattern.test(file.sha256)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > maxInputBytes
      || names.has(file.path.toLowerCase())) {
      throw new Error('Invalid immutable snapshot file descriptor');
    }
    names.add(file.path.toLowerCase());
    total += file.bytes;
    if (total > maxInputBytes) throw new Error('Snapshot exceeds native worker input limit');
    const bytes = await store.get(file.sha256);
    if (bytes.length !== file.bytes || hashBytes(bytes) !== file.sha256)
      throw new Error('Object bytes differ from immutable snapshot manifest');
    const target = join(workspace.input, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx', mode: 0o400 });
  }
}

async function rawOutput(workspace: Workspace, name: string) {
  const source = join(workspace.output, outputPath(name));
  const metadata = await lstat(source);
  if (!metadata.isFile() || metadata.size < 1 || metadata.size > maxOutputBytes || metadata.nlink !== 1)
    throw new Error('Invalid native output: ' + name);
  return readFile(source);
}

const relativeInput = (name: string) => '/input/' + name;
const relativeOutput = (name: string) => '/output/' + name;

function assertFabrication(files: ReadonlyMap<string, Buffer>) {
  const entries = [...files.entries()];
  const gerbers = entries.filter(([name]) => name.endsWith('.gbr'));
  const drill = entries.filter(([name]) => name.endsWith('.drl'));
  if (!gerbers.some(([name, bytes]) => name.includes('-F_Cu.') && /D0[13]\*/.test(bytes.toString('utf8')))
      || !gerbers.some(([name, bytes]) => name.includes('-Edge_Cuts.') && /D01\*/.test(bytes.toString('utf8')))
      || gerbers.some(([, bytes]) => !/M02\*\s*$/.test(bytes.toString('utf8')))) {
    throw new Error('Gerber output lacks valid copper or outline plot records');
  }
  if (!drill.some(([, bytes]) => /^M48\b[\s\S]*^X[+-]?[0-9.]+Y[+-]?[0-9.]+[\s\S]*M30\s*$/m.test(bytes.toString('utf8')))) {
    throw new Error('Excellon drill output lacks a valid drilling coordinate');
  }
  for (const name of ['bom.csv', 'cpl.csv']) {
    const bytes = files.get(name);
    if (!bytes || bytes.toString('utf8').trim().split(/\r?\n/).length < 2)
      throw new Error('Missing component records in native ' + name);
  }
}

export class VerificationWorker {
  private constructor(private readonly options: RunnerOptions, private readonly sandbox: NativeSandbox) {}

  static async create(options: RunnerOptions) {
    if (!hashPattern.test(options.appBinarySha256)) throw new Error('Verified KiCad CLI binary digest is required');
    const sandbox = await NativeSandbox.fromVerifiedAppRun(options.appRun);
    if (await sandbox.nativeBinaryHash() !== options.appBinarySha256) {
      throw new Error('Extracted KiCad CLI bytes differ from the signature-verified distribution');
    }
    return new VerificationWorker(options, sandbox);
  }

  async run(input: VerificationInput) {
    validateInputs(input);
    const snapshot = await this.options.getSnapshot(input.snapshotId);
    if (!snapshot || snapshot.id !== input.snapshotId)
      throw new Error('Expected the immutable requested snapshot');
    if (![snapshotToolchain, toolchain].includes(snapshot.toolchainId))
      throw new Error('This worker requires a KiCad 10.0.7 snapshot');
    let comparison: Snapshot | undefined;
    if (input.snapshotBId) {
      const second = await this.options.getSnapshot(input.snapshotBId);
      if (!second || second.id !== input.snapshotBId || second.projectId !== snapshot.projectId ||
          ![snapshotToolchain, toolchain].includes(second.toolchainId))
        throw new Error('Expected the immutable requested KiCad 10.0.7 comparison snapshot');
      comparison = second;
    }
    const spice = input.kind === 'spice' ? parseSpiceAnalysis(input.spiceAnalysis) : undefined;

    const workspace = await makeWorkspace();
    let workspaceB: Workspace | undefined;
    const id = randomUUID();
    const commands: (CommandReceipt & { engine: 'kicad-cli' | 'ngspice' | 'rsvg-convert' })[] = [];
    const originals: Artifact[] = [];
    const results = new Map<string, Buffer>();
    let rulesSha256: string | null = null;
    let inserted = false;
    const store = this.options.store;
    const db = this.options.db;

    try {
      await db.query(
        'INSERT INTO verification_jobs (id,snapshot_id,snapshot_b_id,kind,requested_by) VALUES ($1,$2,$3,$4,$5)',
        [id, input.snapshotId, comparison?.id ?? null, input.kind, input.requestedBy],
      );
      inserted = true;
      await materialize(snapshot, store, workspace);
      const deadline = performance.now() + defaultTimeoutMs;
      const runIn = (working: Workspace, args: string[], engine: 'kicad-cli' | 'ngspice' | 'rsvg-convert') => {
        const remaining = deadline - performance.now();
        const receipt = engine === 'ngspice' ? this.sandbox.execSpice(working, args, remaining)
          : engine === 'rsvg-convert' ? this.sandbox.execRaster(working, args, remaining)
            : this.sandbox.exec(working, args, remaining);
        commands.push({ engine, ...receipt });
        if (receipt.status !== 0 || receipt.error) {
          throw new Error(engine + ' sandboxed command failed: ' + JSON.stringify(receipt).slice(0, 4000));
        }
        return receipt;
      };
      const run = (args: string[]) => runIn(workspace, args, 'kicad-cli');
      if (run(['version']).stdout.trim() !== '10.0.7') throw new Error('Unexpected signed KiCad CLI version');
      const readRaw = async (name: string) => {
        const raw = await rawOutput(workspace, name);
        originals.push({ name, bytes: raw.length, sha256: hashBytes(raw) });
        return raw;
      };

      let board: string | undefined, schematic: string | undefined;
      if (input.kind !== 'erc' && input.kind !== 'spice') board = chooseFile(snapshot.manifest, '.kicad_pcb', input.boardPath);
      if (input.kind === 'erc' || input.kind === 'mfg_pack' || input.kind === 'visual_diff' || input.kind === 'spice') {
        schematic = chooseFile(snapshot.manifest, '.kicad_sch', input.schematicPath, board?.replace(/\.kicad_pcb$/, '.kicad_sch'));
      }

      switch (input.kind) {
        case 'erc':
        case 'drc': {
          const erc = input.kind === 'erc';
          const source = (erc ? schematic : board)!;
          if (!erc) {
            const pairedRules = source.replace(/\.kicad_pcb$/, '.kicad_dru');
            const selected = input.rulesPath === undefined
              ? pairedRules
              : chooseFile(snapshot.manifest, '.kicad_dru', input.rulesPath);
            const file = snapshot.manifest.find(entry => entry.path === selected);
            if (file) {
              rulesSha256 = file.sha256;
              if (selected !== pairedRules) {
                const paired = join(workspace.input, pairedRules);
                await unlink(paired).catch((error: NodeJS.ErrnoException) => {
                  if (error.code !== 'ENOENT') throw error;
                });
                await writeFile(paired, await store.get(file.sha256), {
                  flag: 'wx', mode: 0o400,
                });
              }
            }
          }
          const name = input.kind + '.json';
          run([erc ? 'sch' : 'pcb', input.kind, '--format', 'json', '--units', 'mm',
            '-o', relativeOutput(name), relativeInput(source)]);
          results.set(name, canonicalNativeReport(await readRaw(name), input.kind));
          break;
        }
        case 'mfg_pack': {
          const layers = fabricationLayers(await readFile(join(workspace.input, board!)));
          run(['pcb', 'export', 'gerbers', '--no-protel-ext', '--layers', layers.join(','),
            '-o', '/output/', relativeInput(board!)]);
          run(['pcb', 'export', 'drill', '--format', 'excellon', '--drill-origin', 'absolute',
            '--excellon-units', 'mm', '--excellon-separate-th', '-o', '/output/', relativeInput(board!)]);
          run(['sch', 'export', 'bom', ...(this.options.catalogBom?.arguments ?? []),
            '-o', relativeOutput('bom.csv'), relativeInput(schematic!)]);
          run(['pcb', 'export', 'pos', '--format', 'csv', '--units', 'mm',
            '--side', 'both', '-o', relativeOutput('cpl.csv'), relativeInput(board!)]);
          const files = await readdir(workspace.output);
          if (files.length > maxOutputFiles) throw new Error('Too many KiCad fabrication outputs');
          let rawTotal = 0;
          for (const name of files.sort()) {
            const raw = await readRaw(name);
            rawTotal += raw.length;
            if (rawTotal > maxOutputBytes) throw new Error('Total fabrication output exceeds job limit');
            results.set(name, canonicalFabricationFile(name, raw));
          }
          assertFabrication(results);
          if (this.options.catalogBom) {
            const catalog = await this.options.catalogBom.audit(snapshot.id, results.get('bom.csv')!);
            results.set('catalog-audit.json', deterministicJson(catalog));
          }
          results.set('mfg_pack.zip', deterministicZip(results));
          break;
        }
        case 'mcad_package': {
          const geometry = readGeometry(await readFile(join(workspace.input, board!)), board!,
            new Set(snapshot.manifest.map(file => file.path)));
          const name = 'board.step';
          run(['pcb', 'export', 'step', '--user-origin', '0x0mm', '--subst-models',
            '-o', relativeOutput(name), relativeInput(board!)]);
          const step = canonicalStep(await readRaw(name));
          results.set(name, step);
          const manifest = mcadManifestSchema.parse({ ...geometry, snapshotManifestSha256: snapshot.manifestSha256,
            toolchain, step: { name, bytes: step.length, sha256: hashBytes(step) } });
          results.set('fabric-ecad-mcad.json', deterministicJson(manifest));
          break;
        }
        case 'visual_diff': {
          workspaceB = await makeWorkspace();
          await materialize(comparison!, store, workspaceB);
          const boardB = chooseFile(comparison!.manifest, '.kicad_pcb', input.boardPathB, board);
          const schematicB = chooseFile(comparison!.manifest, '.kicad_sch', input.schematicPathB,
            boardB.replace(/\.kicad_pcb$/, '.kicad_sch'));
          const review = await makeVisualDiff(
            { workspace, snapshotId: snapshot.id, manifestSha256: snapshot.manifestSha256, board: board!, schematic: schematic! },
            { workspace: workspaceB, snapshotId: comparison!.id, manifestSha256: comparison!.manifestSha256,
              board: boardB, schematic: schematicB },
            (working, args) => runIn(working, args, 'kicad-cli'),
            (working, args) => runIn(working, args, 'rsvg-convert'),
          );
          for (const [name, bytes] of review) results.set(name, bytes);
          break;
        }
        case 'spice': {
          const analysis = await makeSpiceAnalysis(workspace, schematic!, spice!,
            (working, args) => runIn(working, args, 'kicad-cli'),
            (working, args) => runIn(working, args, 'ngspice'),
          );
          for (const [name, bytes] of analysis) results.set(name, bytes);
          break;
        }
      }

      const files: Artifact[] = [];
      for (const [name, bytes] of [...results.entries()].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
        const sha256 = hashBytes(bytes);
        if (await store.put(bytes, sha256) !== sha256) throw new Error('Worker output storage digest differs');
        files.push({ name, bytes: bytes.length, sha256 });
      }
      const outputSha256 = hashBytes(deterministicJson(files));
      const receipt = { jobId: id, snapshotId: snapshot.id, kind: input.kind, status: 'succeeded',
        ...(comparison ? { snapshotBId: comparison.id, snapshotBManifestSha256: comparison.manifestSha256 } : {}),
        snapshotManifestSha256: snapshot.manifestSha256, rulesSha256, toolchain,
        nativeBinarySha256: this.options.appBinarySha256, outputSha256, files, rawFiles: originals, commands,
        sandbox: { memoryBytes, defaultTimeoutMs, maxOutputBytes, network: 'new network namespace',
          ...(input.kind === 'spice' ? { simulatorCpuSeconds: 30, simulatorTimeoutMs: 30_000 } : {}) },
        normalization: ['canonical JSON key and rule-finding order', 'fixed native export timestamps', 'sorted ZIP entries and fixed entry dates'] };
      const receiptBytes = deterministicJson(receipt);
      const receiptSha256 = hashBytes(receiptBytes);
      if (await store.put(receiptBytes, receiptSha256) !== receiptSha256) throw new Error('Worker receipt storage digest differs');
      const completion = await db.query(
        'UPDATE verification_jobs SET status=$2, receipt_sha256=$3, output_sha256=$4, receipt=$5, finished_at=clock_timestamp() WHERE id=$1 AND status=$6',
        [id, 'succeeded', receiptSha256, outputSha256, receiptBytes.toString('utf8'), 'running'],
      );
      if (completion.rowCount !== 1) throw new Error('Verification completion record missing');
      return { ...receipt, receiptSha256 };
    } catch (error) {
      if (inserted) {
        const failure = { jobId: id, snapshotId: snapshot.id, kind: input.kind, status: 'failed',
          ...(comparison ? { snapshotBId: comparison.id, snapshotBManifestSha256: comparison.manifestSha256 } : {}),
          snapshotManifestSha256: snapshot.manifestSha256, rulesSha256, toolchain,
          nativeBinarySha256: this.options.appBinarySha256, rawFiles: originals, commands, error: String(error) };
        const bytes = deterministicJson(failure);
        const digest = hashBytes(bytes);
        try {
          if (await store.put(bytes, digest) !== digest) throw new Error('Worker failure receipt storage digest differs');
          await db.query(
            'UPDATE verification_jobs SET status=$2, receipt_sha256=$3, receipt=$4, finished_at=clock_timestamp() WHERE id=$1 AND status=$5',
            [id, 'failed', digest, bytes.toString('utf8'), 'running'],
          );
        } catch (recordError) {
          throw new AggregateError([error, recordError], 'Verification and failure-receipt persistence failed');
        }
      }
      throw error;
    } finally {
      await Promise.all([removeWorkspace(workspace), ...(workspaceB ? [removeWorkspace(workspaceB)] : [])]);
    }
  }
}
