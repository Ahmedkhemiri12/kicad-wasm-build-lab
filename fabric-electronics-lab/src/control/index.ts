import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import { JwtAuthority, identity, roles, type Principal, type Queryable, type Role } from './auth.js';
import { limits, readArchive, trustedProjectLibraryPath, trustedStepModelPath, validateFiles, validatePath,
  type FileInput } from './archive.js';
import { HttpError, assertInput, bearer, json, readBody, readJson, record, sendError } from './http.js';
import { sha256, type ObjectStore } from './store.js';

export * from './auth.js';
export * from './http.js';
export * from './store.js';
export { limits, validatePath } from './archive.js';
export type { FileInput } from './archive.js';

const projectColumns = 'id, tenant_id AS "tenantId", name, visibility, kicad_version AS "kicadVersion", ' +
  'external_project_id AS "externalProjectId", design_review_status, created_by AS "createdBy", created_at AS "createdAt"';
const snapshotColumns = 'id, project_id AS "projectId", generation, parent_id AS "parentId", ' +
  'toolchain_id AS "toolchainId", manifest, manifest_sha256 AS "manifestSha256", created_by AS "createdBy", created_at AS "createdAt"';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const writeRoles = ['editor', 'owner'] as const;

export interface Project {
  id: string;
  tenantId: string;
  name: string;
  visibility: 'private' | 'classroom';
  kicadVersion: '10.0.7';
  externalProjectId: string | null;
  design_review_status: 'pending_ee_review' | null;
  createdBy: string;
  createdAt: Date;
}

export interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface Snapshot {
  id: string;
  projectId: string;
  parentId: string | null;
  generation: number;
  toolchainId: string;
  manifest: ManifestFile[];
  manifestSha256: string;
  createdBy: string;
  createdAt: Date;
}

interface AuditEvent {
  projectId: string;
  actorId: string;
  kind: string;
  details?: Record<string, unknown>;
}

export async function migrate(pool: Pool): Promise<void> {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await inTransaction(pool, async client => { await client.query(schema); });
}

async function inTransaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function withProjectLock<T>(pool: Pool, projectId: string, action: (client: PoolClient) => Promise<T>) {
  if (!uuidPattern.test(projectId)) throw new HttpError(404, 'project_not_found');
  return inTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [projectId.toLowerCase()]);
    return action(client);
  });
}

export async function appendAudit(db: Queryable, { projectId, actorId, kind, details = {} }: AuditEvent): Promise<void> {
  await db.query(
    'INSERT INTO collaboration_audit_log (project_id, actor_id, kind, details) VALUES ($1,$2,$3,$4)',
    [projectId, actorId, kind, JSON.stringify(details)],
  );
}

export async function requireProject(db: Queryable, principal: Principal, projectId: string, allowed?: readonly Role[])
: Promise<{ project: Project; role: Role }> {
  if (!uuidPattern.test(projectId)) throw new HttpError(404, 'project_not_found');
  const membership = await db.query<Project & { role: Role }>(
    'SELECT ' + projectColumns + ', m.role FROM electronics_projects p JOIN electronics_project_members m ON m.project_id=p.id ' +
    'WHERE p.id=$1 AND p.tenant_id=$2 AND m.user_id=$3',
    [projectId, principal.tenantId, principal.userId],
  );
  if (!membership.rows[0]) throw new HttpError(404, 'project_not_found');
  const { role, ...project } = membership.rows[0];
  if (allowed && !allowed.includes(role)) throw new HttpError(403, 'role_forbidden');
  return { project, role };
}

function manifestOf(files: readonly ManifestFile[]): ManifestFile[] {
  return files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function checkManifest(snapshot: Snapshot): Snapshot {
  const manifest = manifestOf(snapshot.manifest);
  if (snapshot.manifestSha256 !== sha256(JSON.stringify(manifest))) throw new Error('Stored manifest integrity check failed');
  return { ...snapshot, manifest };
}

export class ProjectService {
  constructor(public readonly pool: Pool, public readonly store: ObjectStore, public readonly toolchainId: string) {
    if (!toolchainId || toolchainId.length > 200) throw new Error('Invalid toolchain identity');
  }

  async listProjects(principal: Principal): Promise<Project[]> {
    const { rows } = await this.pool.query<Project>(
      'SELECT ' + projectColumns + ' FROM electronics_projects p JOIN electronics_project_members m ON m.project_id=p.id ' +
      'WHERE p.tenant_id=$1 AND m.user_id=$2 ORDER BY p.created_at,p.id',
      [principal.tenantId, principal.userId],
    );
    return rows;
  }

  createProject(principal: Principal, name: string, visibility: Project['visibility'],
    designReviewStatus: Project['design_review_status'] = null): Promise<Project> {
    return inTransaction(this.pool, async db => {
      const id = randomUUID();
      const { rows } = await db.query<Project>(
        'INSERT INTO electronics_projects (id,tenant_id,name,visibility,created_by,design_review_status)' +
          ' VALUES ($1,$2,$3,$4,$5,$6) RETURNING ' +
          projectColumns, [id, principal.tenantId, name, visibility, principal.userId, designReviewStatus],
      );
      await db.query('INSERT INTO electronics_project_members (project_id,user_id,role) VALUES ($1,$2,$3)',
        [id, principal.userId, 'owner']);
      await appendAudit(db, { projectId: id, actorId: principal.userId, kind: 'project.created' });
      return rows[0];
    });
  }

  async getSnapshot(projectId: string, snapshotId: string, db: Queryable = this.pool): Promise<Snapshot> {
    if (!uuidPattern.test(snapshotId)) throw new HttpError(404, 'snapshot_not_found');
    const { rows } = await db.query<Snapshot>('SELECT ' + snapshotColumns + ' FROM project_snapshots WHERE project_id=$1 AND id=$2',
      [projectId, snapshotId]);
    if (!rows[0]) throw new HttpError(404, 'snapshot_not_found');
    return checkManifest(rows[0]);
  }

  async getSnapshotById(snapshotId: string, db: Queryable = this.pool): Promise<Snapshot> {
    if (!uuidPattern.test(snapshotId)) throw new HttpError(404, 'snapshot_not_found');
    const { rows } = await db.query<Snapshot>('SELECT ' + snapshotColumns + ' FROM project_snapshots WHERE id=$1', [snapshotId]);
    if (!rows[0]) throw new HttpError(404, 'snapshot_not_found');
    return checkManifest(rows[0]);
  }

  async getHead(projectId: string, db: Queryable = this.pool): Promise<Snapshot | null> {
    const { rows } = await db.query<Snapshot>(
      'SELECT ' + snapshotColumns + ' FROM project_snapshots WHERE project_id=$1 ORDER BY generation DESC LIMIT 1', [projectId],
    );
    return rows[0] ? checkManifest(rows[0]) : null;
  }

  async readSnapshotFile(projectId: string, snapshotId: string, path: string, db: Queryable = this.pool): Promise<Buffer> {
    const snapshot = await this.getSnapshot(projectId, snapshotId, db);
    const file = snapshot.manifest.find(item => item.path === path);
    if (!file) throw new HttpError(404, 'file_not_found');
    return this.readManifestFile(file);
  }

  async readManifestFile(file: ManifestFile): Promise<Buffer> {
    const raw = await this.store.get(file.sha256);
    if (raw.length !== file.bytes) throw new Error('Stored object size differs from manifest');
    return raw;
  }

  // Call with the project transaction lock held. Authorization belongs to the
  // request adapter, since the classroom applies drive ownership as well as roles.
  async createSnapshot(db: PoolClient, projectId: string, actorId: string,
    { parentId, files, trustedStepModels, trustedProjectLibraries }: { parentId: string | null; files: readonly FileInput[];
      trustedStepModels?: ReadonlyMap<string, string>; trustedProjectLibraries?: ReadonlyMap<string,string> }): Promise<Snapshot> {
    const head = await this.getHead(projectId, db);
    if ((head?.id ?? null) !== (parentId?.toLowerCase() ?? null)) {
      throw new HttpError(409, 'snapshot_parent_conflict');
    }
    // Internal installation binds exact STEP and portable library bytes.
    // A classroom checkpoint may carry those same inputs from its parent.
    const stored = new Map<string, string>(head?.manifest.filter(file =>
      trustedStepModelPath.test(file.path) || trustedProjectLibraryPath.test(file.path))
      .map(file => [file.path, file.sha256]));
    for (const [path, digest] of trustedStepModels ?? []) {
      if (!trustedStepModelPath.test(path) || !/^[a-f0-9]{64}$/.test(digest))
        throw new HttpError(400, 'invalid_trusted_step_model_binding');
      stored.set(path, digest);
    }
    for (const [path, digest] of trustedProjectLibraries ?? []) {
      if (!trustedProjectLibraryPath.test(path) || !/^[a-f0-9]{64}$/.test(digest))
        throw new HttpError(400, 'invalid_trusted_project_library_binding');
      stored.set(path, digest);
    }
    const approved = new Set<string>();
    for (const file of files) {
      if (!stored.has(file.path)) continue;
      if (file.bytes.length > limits.fileBytes || sha256(file.bytes) !== stored.get(file.path))
        throw new HttpError(400, 'unverified_trusted_project_asset');
      if (trustedStepModelPath.test(file.path) && file.bytes.subarray(0, 13).toString('ascii') !== 'ISO-10303-21;')
        throw new HttpError(400, 'unverified_step_model_bytes');
      approved.add(file.path);
    }
    const validated = validateFiles(files, approved);
    const manifest: ManifestFile[] = [];
    for (const file of validated) {
      manifest.push({ path: file.path, sha256: await this.store.put(file.bytes), bytes: file.bytes.length });
    }
    const sorted = manifestOf(manifest);
    const manifestSha256 = sha256(JSON.stringify(sorted));
    const generation = (head?.generation ?? 0) + 1;
    const id = randomUUID();
    const { rows } = await db.query<Snapshot>(
      'INSERT INTO project_snapshots (id,project_id,generation,parent_id,toolchain_id,manifest,manifest_sha256,created_by) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ' + snapshotColumns,
      [id, projectId, generation, parentId, this.toolchainId, JSON.stringify(sorted), manifestSha256, actorId],
    );
    await appendAudit(db, { projectId, actorId, kind: 'snapshot.created',
      details: { snapshotId: id, generation, parentId, manifestSha256, toolchainId: this.toolchainId } });
    return checkManifest(rows[0]);
  }

  async assignRole(db: PoolClient, project: Project, by: Principal, userId: string, role: Role): Promise<void> {
    if (userId === project.createdBy && role !== 'owner') throw new HttpError(409, 'cannot_demote_project_owner');
    await db.query(
      'INSERT INTO electronics_project_members (project_id,user_id,role) VALUES ($1,$2,$3) ON CONFLICT (project_id,user_id) DO UPDATE SET role=EXCLUDED.role',
      [project.id, userId, role],
    );
    await appendAudit(db, { projectId: project.id, actorId: by.userId, kind: 'project.role_assigned', details: { userId, role } });
  }
}

function parentId(input: unknown): string | null {
  if (input === null) return null;
  assertInput(typeof input === 'string' && uuidPattern.test(input), 'invalid_snapshot_parent');
  return input;
}

function decodeFiles(input: unknown): FileInput[] {
  assertInput(Array.isArray(input) && input.length > 0 && input.length <= limits.files, 'invalid_file_count');
  const files: FileInput[] = [];
  let total = 0;
  for (const raw of input) {
    const { path, base64 } = record(raw, ['path', 'base64']);
    assertInput(typeof base64 === 'string' && base64.length <= Math.ceil(limits.fileBytes / 3) * 4, 'invalid_file_body');
    const bytes = Buffer.from(base64, 'base64');
    assertInput(bytes.length > 0 && bytes.toString('base64') === base64, 'invalid_file_body');
    total += bytes.length;
    if (total > limits.uncompressedBytes) throw new HttpError(413, 'uncompressed_size_limit');
    files.push({ path: validatePath(path), bytes });
  }
  return files;
}

export function createControlPlane(options: {
  pool: Pool;
  store: ObjectStore;
  auth: JwtAuthority;
  toolchainId?: string;
  onError?: (error: unknown) => void;
}) {
  const { pool, store, auth } = options;
  const service = new ProjectService(pool, store, options.toolchainId ?? 'kicad-native-10.0.7');
  const projectBase = '/api/v1/electronics_projects';

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method;
      const token = bearer(req);
      const principal = await auth.verify(token);
      if (url.pathname === '/api/v1/session/revoke' && method === 'POST') {
        await auth.revoke(principal);
        return json(res, 200, { revoked: true });
      }
      if (url.pathname === projectBase) {
        if (method === 'GET') return json(res, 200, { projects: await service.listProjects(principal) });
        if (method === 'POST') {
          const { name, visibility } = record(await readJson(req), ['name', 'visibility']);
          assertInput(typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 120, 'invalid_project_name');
          assertInput(visibility === 'private' || visibility === 'classroom', 'invalid_visibility');
          return json(res, 201, { project: await service.createProject(principal, name.trim(), visibility) });
        }
        throw new HttpError(405, 'method_not_allowed');
      }
      if (!url.pathname.startsWith(projectBase + '/')) throw new HttpError(404, 'route_not_found');
      const [id, action, selected, fourth, ...rest] = url.pathname.slice(projectBase.length + 1).split('/');
      const { project, role } = await requireProject(pool, principal, id);
      if (!action && method === 'GET') return json(res, 200, { project, role, head: await service.getHead(id) });
      if (action === 'members' && selected === undefined && method === 'POST') {
        if (role !== 'owner') throw new HttpError(403, 'role_forbidden');
        const { userId, role: requested } = record(await readJson(req), ['userId', 'role']);
        assertInput(typeof userId === 'string' && identity.test(userId), 'invalid_member');
        assertInput(typeof requested === 'string' && roles.includes(requested as Role), 'invalid_role');
        await withProjectLock(pool, id, async db => {
          const current = await auth.verify(token, db);
          await requireProject(db, current, id, ['owner']);
          await service.assignRole(db, project, current, userId, requested as Role);
        });
        return json(res, 200, { userId, role: requested });
      }
      if (action === 'audit' && selected === undefined && method === 'GET') {
        if (role !== 'owner') throw new HttpError(403, 'role_forbidden');
        const { rows } = await pool.query(
          'SELECT id, actor_id AS "actorId", kind, details, created_at AS "createdAt" FROM collaboration_audit_log ' +
            'WHERE project_id=$1 ORDER BY id', [id],
        );
        return json(res, 200, { events: rows });
      }
      if (['snapshots', 'import'].includes(action) && selected === undefined && method === 'POST') {
        if (!writeRoles.some(item => item === role)) throw new HttpError(403, 'role_forbidden');
        let input: { parentId: string | null; files: FileInput[] };
        let archiveSha256: string | undefined;
        if (action === 'import') {
          const archive = await readBody(req, limits.archiveBytes, 'application/zip');
          input = { parentId: parentId(url.searchParams.get('parentId')), files: await readArchive(archive) };
          archiveSha256 = sha256(archive);
        } else {
          const body = record(await readJson(req, Math.ceil(limits.uncompressedBytes / 3) * 4 + 128 * 1024), ['files', 'parentId']);
          input = { parentId: parentId(body.parentId), files: decodeFiles(body.files) };
        }
        const snapshot = await withProjectLock(pool, id, async db => {
          const current = await auth.verify(token, db);
          await requireProject(db, current, id, writeRoles);
          const created = await service.createSnapshot(db, id, current.userId, input);
          if (archiveSha256) await appendAudit(db, { projectId: id, actorId: current.userId, kind: 'archive.imported',
            details: { archiveSha256, snapshotId: created.id } });
          return created;
        });
        return json(res, 201, { snapshot });
      }
      if (action === 'snapshots' && method === 'GET' && selected && fourth === undefined) {
        const snapshot = selected === 'head' ? await service.getHead(id) : await service.getSnapshot(id, selected);
        if (!snapshot) throw new HttpError(404, 'snapshot_not_found');
        return json(res, 200, { snapshot });
      }
      if (action === 'snapshots' && method === 'GET' && selected && fourth === 'files' && rest.length > 0) {
        let path: string;
        try {
          path = rest.map(decodeURIComponent).join('/');
        } catch {
          throw new HttpError(400, 'invalid_archive_path');
        }
        const raw = await service.readSnapshotFile(id, selected, validatePath(path));
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(raw.byteLength),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'etag': '"' + sha256(raw) + '"',
        }).end(raw);
        return;
      }
      if (action === 'export' && selected && fourth === undefined && method === 'GET') {
        const snapshot = await service.getSnapshot(id, selected);
        const files = [];
        for (const file of snapshot.manifest) {
          files.push({ ...file, base64: (await service.readManifestFile(file)).toString('base64') });
        }
        return json(res, 200, { snapshot, files });
      }
      throw new HttpError(404, 'route_not_found');
    } catch (error) {
      if (!(error instanceof HttpError)) options.onError?.(error);
      sendError(res, error);
    }
  }

  return { handler, service, auth };
}

export type ControlPlane = ReturnType<typeof createControlPlane>;
