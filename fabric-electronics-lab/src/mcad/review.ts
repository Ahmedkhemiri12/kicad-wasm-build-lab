import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { appendAudit, requireProject, withProjectLock } from '../control/index.js';
import type { ObjectStore, Principal, ProjectService, Queryable } from '../control/index.js';
import { deterministicJson, hashBytes } from '../worker/formats.js';
import { mcadManifestSchema } from '../worker/geometry-contract.js';
import { boardComponents, enclosureSchema, inspectStep } from './clearance.js';

type Kind = 'proposed' | 'diffed' | 'checked' | 'accepted' | 'rejected';
type Body = {
  projectId: string; reviewId: string; snapshotId: string; snapshotSha256: string;
  position: number; priorEventSha256: string | null; actorId: string; kind: Kind;
  details: Record<string, unknown>;
};
type Event = Body & { eventSha256: string };
type Options = { db: Pool; store: ObjectStore; projects: ProjectService; pythonVenv: string;
  nativeBinarySha256: string; fixture: Buffer };
type Artifact = { name: string; bytes: number; sha256: string };
type VerificationReceipt = { snapshotId: string; snapshotManifestSha256: string; toolchain: string;
  nativeBinarySha256: string; files: Artifact[]; outputSha256: string; kind: string; status: string;
  commands: { engine: string; args: string[]; status: number | null }[] };
const editing = ['editor', 'tutor', 'owner'] as const;
const deciding = ['tutor', 'owner'] as const;
const canonical = (value: unknown) => deterministicJson(JSON.parse(JSON.stringify(value)));
const digest = /^[0-9a-f]{64}$/;
const reverseFind = <T>(values: readonly T[], predicate: (row: T) => boolean) => [...values].reverse().find(predicate);
type ReviewDesign = {
  manifest: ReturnType<typeof mcadManifestSchema.parse>;
  components: ReturnType<typeof boardComponents>;
};

function designDelta(before: ReviewDesign | null, incoming: ReviewDesign) {
  return {
    outlineChanged: before ? hashBytes(canonical(before.manifest.outlinePolygon)) !==
      hashBytes(canonical(incoming.manifest.outlinePolygon)) : null,
    moved: incoming.components.flatMap(component => {
      const previous = before?.components.find(row => row.reference === component.reference);
      if (!previous || previous.boardXYMm.every((value, i) => value === component.boardXYMm[i]) &&
          previous.angleDegrees === component.angleDegrees) return [];
      return [{ reference: component.reference, from: previous.boardXYMm, to: component.boardXYMm,
        deltaXYMm: component.boardXYMm.map((value, i) => Number((value - previous.boardXYMm[i]).toFixed(6))),
        initialAngleDegrees: previous.angleDegrees, finalAngleDegrees: component.angleDegrees }];
    }),
    changedModels: incoming.components.flatMap(component => {
      const previous = before?.components.find(row => row.reference === component.reference);
      if (!previous || hashBytes(canonical(previous.models)) === hashBytes(canonical(component.models))) return [];
      return [{ reference: component.reference, before: previous.models, after: component.models }];
    }),
    addedReferences: before ? incoming.components.filter(component =>
      !before.components.some(item => item.reference === component.reference)).map(item => item.reference) : [],
    removedReferences: before ? before.components.filter(component =>
      !incoming.components.some(item => item.reference === component.reference)).map(item => item.reference) : [],
  };
}

export async function migrateMechanicalReview(db: Pool) {
  await db.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

async function ledger(db: Queryable, projectId: string) {
  const { rows } = await db.query<Event>(
    'SELECT project_id AS "projectId", review_id AS "reviewId", snapshot_id AS "snapshotId", ' +
    'snapshot_sha256 AS "snapshotSha256", position, prior_event_sha256 AS "priorEventSha256", ' +
    'actor_id AS "actorId", kind, details, event_sha256 AS "eventSha256" ' +
    'FROM mechanical_review_history WHERE project_id=$1 ORDER BY position', [projectId]);
  rows.forEach(({ eventSha256, ...event }, index) => {
    if (event.position !== index + 1 || event.priorEventSha256 !== (rows[index - 1]?.eventSha256 ?? null) ||
        hashBytes(canonical(event)) !== eventSha256) throw new Error('Mechanical review event hash chain mismatch');
  });
  return rows;
}

function current(rows: readonly Event[], reviewId: string, expected: Kind) {
  const review = rows.filter(row => row.reviewId === reviewId);
  if (review[0]?.kind !== 'proposed' || review.at(-1)?.kind !== expected)
    throw new Error('Mechanical review expected state ' + expected);
  return { proposal: review[0], latest: review.at(-1)! };
}
const accepted = (rows: readonly Event[]) => reverseFind(rows, event => event.kind === 'accepted');

async function append(db: Queryable, rows: readonly Event[], input: Omit<Body, 'position' | 'priorEventSha256'>) {
  const body: Body = { ...input, position: rows.length + 1, priorEventSha256: rows.at(-1)?.eventSha256 ?? null };
  const eventSha256 = hashBytes(canonical(body));
  await db.query(
    'INSERT INTO mechanical_review_history(project_id,position,review_id,snapshot_id,snapshot_sha256,kind,' +
    'actor_id,prior_event_sha256,event_sha256,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [body.projectId, body.position, body.reviewId, body.snapshotId, body.snapshotSha256, body.kind, body.actorId,
      body.priorEventSha256, eventSha256, canonical(body.details).toString('utf8')]);
  await appendAudit(db, { projectId: body.projectId, actorId: body.actorId, kind: 'mechanical_review_' + body.kind,
    details: { reviewId: body.reviewId, eventSha256, snapshotId: body.snapshotId, snapshotSha256: body.snapshotSha256 } });
  return { ...body, eventSha256 };
}

export class MechanicalReview {
  private readonly fixture;
  private readonly fixtureSha256;
  constructor(private readonly options: Options) {
    this.fixture = enclosureSchema.parse(JSON.parse(options.fixture.toString('utf8')));
    this.fixtureSha256 = hashBytes(options.fixture);
    if (!digest.test(options.nativeBinarySha256)) throw new Error('A signed native tool digest is required');
  }

  private async getBytes(file: Artifact) {
    if (!digest.test(file.sha256)) throw new Error('Invalid artifact SHA-256');
    const bytes = await this.options.store.get(file.sha256);
    if (bytes.length !== file.bytes || hashBytes(bytes) !== file.sha256) throw new Error('Artifact SHA-256 differs');
    return bytes;
  }

  private async input(projectId: string, snapshotId: string, jobId: string, boardPath: string, db = this.options.db as Queryable) {
    const snapshot = await this.options.projects.getSnapshot(projectId, snapshotId, db);
    if (snapshot.id !== snapshotId) throw new Error('Snapshot identity mismatch');
    const boardFile = snapshot.manifest.find(file => file.path === boardPath && file.path.endsWith('.kicad_pcb'));
    if (!boardFile) throw new Error('Explicit board path is absent from snapshot');
    const board = await this.getBytes({ name: boardPath, bytes: boardFile.bytes, sha256: boardFile.sha256 });
    const { rows: [job] } = await db.query<{ receipt: VerificationReceipt; receipt_sha256: string }>(
      'SELECT receipt, receipt_sha256 FROM verification_jobs WHERE id=$1 AND snapshot_id=$2 ' +
      "AND kind='mcad_package' AND status='succeeded'", [jobId, snapshot.id]);
    if (!job || hashBytes(canonical(job.receipt)) !== job.receipt_sha256 ||
        job.receipt.snapshotId !== snapshot.id || job.receipt.snapshotManifestSha256 !== snapshot.manifestSha256 ||
        job.receipt.nativeBinarySha256 !== this.options.nativeBinarySha256 || job.receipt.toolchain !== 'kicad-cli/10.0.7' ||
        hashBytes(canonical(job.receipt.files)) !== job.receipt.outputSha256 || job.receipt.status !== 'succeeded' ||
        job.receipt.kind !== 'mcad_package' ||
        !job.receipt.commands.some(command => command.engine === 'kicad-cli' && command.status === 0 &&
          command.args.slice(0, 4).join(' ') === 'kicad-cli pcb export step' && command.args.at(-1) === '/input/' + boardPath))
      throw new Error('Invalid signed native mechanical export receipt');
    const manifestFile = job.receipt.files.find(file => file.name === 'fabric-ecad-mcad.json');
    const stepFile = job.receipt.files.find(file => file.name === 'board.step');
    if (!manifestFile || !stepFile) throw new Error('Missing matching mechanical artifacts');
    const manifest = mcadManifestSchema.parse(JSON.parse((await this.getBytes(manifestFile)).toString('utf8')));
    if (manifest.snapshotManifestSha256 !== snapshot.manifestSha256 ||
        manifest.step.sha256 !== stepFile.sha256 || manifest.step.bytes !== stepFile.bytes)
      throw new Error('Signed manifest and STEP are not bound to the immutable snapshot');
    return { snapshot, manifest, jobId, boardPath, manifestSha256: manifestFile.sha256,
      step: await this.getBytes(stepFile), stepSha256: stepFile.sha256,
      receiptSha256: job.receipt_sha256,
      components: boardComponents(board, boardPath, snapshot.manifest, this.fixture) };
  }

  private async boundInput(event: Event, db?: Queryable) {
    const input = await this.input(event.projectId, event.snapshotId, String(event.details.jobId), String(event.details.boardPath), db);
    if (event.details.fixtureSha256 !== this.fixtureSha256 || event.snapshotSha256 !== input.snapshot.manifestSha256 ||
        event.details.stepSha256 !== input.stepSha256 || event.details.mcadManifestSha256 !== input.manifestSha256 ||
        event.details.workerReceiptSha256 !== input.receiptSha256)
      throw new Error('Mechanical review input changed after proposal');
    return input;
  }

  async history(actor: Principal, projectId: string) {
    await requireProject(this.options.db, actor, projectId);
    const entries = await ledger(this.options.db, projectId);
    return { entries, accepted: accepted(entries) ?? null };
  }

  async propose(actor: Principal, projectId: string, snapshotId: string, jobId: string, boardPath: string) {
    await requireProject(this.options.db, actor, projectId, editing);
    const input = await this.input(projectId, snapshotId, jobId, boardPath);
    return withProjectLock(this.options.db, projectId, async db => {
      await requireProject(db, actor, projectId, editing);
      const rows = await ledger(db, projectId);
      if (rows.some(row => row.snapshotId === snapshotId && row.kind === 'proposed'))
        throw new Error('Snapshot already proposed for mechanical review');
      const baseline = accepted(rows);
      const parent = input.snapshot.parentId ? await this.options.projects.getSnapshot(projectId, input.snapshot.parentId, db) : null;
      if (baseline) {
        let ancestor = parent;
        while (ancestor && ancestor.id !== baseline.snapshotId)
          ancestor = ancestor.parentId ? await this.options.projects.getSnapshot(projectId, ancestor.parentId, db) : null;
        if (!ancestor || ancestor.manifestSha256 !== baseline.snapshotSha256)
          throw new Error('Proposed snapshot does not descend from the current accepted revision');
      }
      return append(db, rows, { kind: 'proposed', projectId, reviewId: randomUUID(), snapshotId,
        snapshotSha256: input.snapshot.manifestSha256, actorId: actor.userId,
        details: { jobId, boardPath, generation: input.snapshot.generation, parentSnapshotId: parent?.id ?? null,
          parentSnapshotSha256: parent?.manifestSha256 ?? null, baselineReviewId: baseline?.reviewId ?? null,
          baselineSnapshotId: baseline?.snapshotId ?? null, baselineSnapshotSha256: baseline?.snapshotSha256 ?? null,
          fixtureSha256: this.fixtureSha256, mcadManifestSha256: input.manifestSha256,
          stepSha256: input.stepSha256, workerReceiptSha256: input.receiptSha256 } });
    });
  }

  async diff(actor: Principal, projectId: string, reviewId: string) {
    return withProjectLock(this.options.db, projectId, async db => {
      await requireProject(db, actor, projectId, editing);
      const rows = await ledger(db, projectId);
      const { proposal } = current(rows, reviewId, 'proposed');
      const incoming = await this.boundInput(proposal, db);
      const baseline = rows.find(row => row.kind === 'proposed' && row.reviewId === proposal.details.baselineReviewId);
      const before = baseline ? await this.boundInput(baseline, db) : null;
      const parent = rows.find(row => row.kind === 'proposed' && row.snapshotId === proposal.details.parentSnapshotId);
      const previous = parent && parent.snapshotId !== before?.snapshot.id ? await this.boundInput(parent, db) : before;
      const details = {
        baselineSnapshotSha256: baseline?.snapshotSha256 ?? null,
        ...designDelta(before, incoming),
        relativeToParent: previous && parent ?
          { snapshotSha256: parent.snapshotSha256, ...designDelta(previous, incoming) } : null,
      };
      return append(db, rows, { kind: 'diffed', projectId, reviewId, snapshotId: proposal.snapshotId,
        snapshotSha256: proposal.snapshotSha256, actorId: actor.userId, details });
    });
  }

  async check(actor: Principal, projectId: string, reviewId: string) {
    await requireProject(this.options.db, actor, projectId, editing);
    const initial = await ledger(this.options.db, projectId);
    const { proposal } = current(initial, reviewId, 'diffed');
    const input = await this.boundInput(proposal);
    const inspection = await inspectStep(this.options.pythonVenv, input.step, input.manifest, this.fixture, input.components);
    if (await this.options.store.put(inspection.artifact, inspection.artifactSha256) !== inspection.artifactSha256)
      throw new Error('Mechanical reference STEP digest differs');
    const clearance = canonical(inspection.result);
    const clearanceSha256 = hashBytes(clearance);
    if (await this.options.store.put(clearance, clearanceSha256) !== clearanceSha256)
      throw new Error('Mechanical clearance receipt digest differs');
    return withProjectLock(this.options.db, projectId, async db => {
      await requireProject(db, actor, projectId, editing);
      const rows = await ledger(db, projectId);
      current(rows, reviewId, 'diffed');
      const event = await append(db, rows, { kind: 'checked', projectId, reviewId, snapshotId: proposal.snapshotId,
        snapshotSha256: proposal.snapshotSha256, actorId: actor.userId,
        details: { pass: inspection.result.pass, clearanceSha256,
          enclosureStepSha256: inspection.artifactSha256, fixtureSha256: this.fixtureSha256,
          inputStepSha256: input.stepSha256, diagnostics: inspection.result.diagnostics,
          violations: inspection.result.violations } });
      return { event, ...inspection, clearanceSha256 };
    });
  }

  async decide(actor: Principal, projectId: string, reviewId: string, decision: 'accepted' | 'rejected', reason: string) {
    if (!['accepted', 'rejected'].includes(decision) || !reason.trim() || reason.length > 500)
      throw new Error('A bounded mechanical review decision reason is required');
    return withProjectLock(this.options.db, projectId, async db => {
      await requireProject(db, actor, projectId, deciding);
      const rows = await ledger(db, projectId);
      const { proposal, latest } = current(rows, reviewId, 'checked');
      const previous = accepted(rows);
      if (decision === 'accepted' && (latest.details.pass !== true ||
          proposal.details.baselineSnapshotSha256 !== (previous?.snapshotSha256 ?? null) ||
          proposal.details.baselineSnapshotId !== (previous?.snapshotId ?? null))) {
        throw new Error('Mechanical acceptance requires a passing result and a current accepted baseline');
      }
      const receipt = await this.options.store.get(String(latest.details.clearanceSha256));
      if (hashBytes(receipt) !== latest.details.clearanceSha256) throw new Error('Clearance receipt SHA-256 differs');
      return append(db, rows, { kind: decision, projectId, reviewId, snapshotId: proposal.snapshotId,
        snapshotSha256: proposal.snapshotSha256, actorId: actor.userId,
        details: { reason, clearanceSha256: latest.details.clearanceSha256, inputStepSha256: latest.details.inputStepSha256,
          enclosureStepSha256: latest.details.enclosureStepSha256, proposalEventSha256: proposal.eventSha256,
          priorAcceptedSnapshotSha256: previous?.snapshotSha256 ?? null } });
    });
  }
}
