import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import * as Y from 'yjs';
import {
  appendAudit, identity, requireProject, withProjectLock,
  type JwtAuthority, type Queryable, type createControlPlane,
} from '../control/index.js';
import type { ClassroomCodec } from './codec.js';

type Principal = Awaited<ReturnType<JwtAuthority['verify']>>;
type Access = Awaited<ReturnType<typeof requireProject>>;
type Services = Pick<ReturnType<typeof createControlPlane>['service'],
  'getHead' | 'getSnapshot' | 'readSnapshotFile' | 'createSnapshot'>;
type Drive = {
  studentId: string;
  pendingTutorId: string | null;
  activeTutorId: string | null;
  epoch: string;
};
type Room = { tenantId: string; projectId: string; path: string };

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pathPattern = /^(?:[a-zA-Z0-9_. -]+\/)*[a-zA-Z0-9_. -]+\.kicad_(pcb|sch)$/;
const routePattern = /^\/api\/v1\/electronics_projects\/([^/]+)\/classroom(?:\/(request|grant|revoke|checkpoint))?$/;
const maxStateBytes = 16 * 1024 * 1024;
const driveColumns = 'student_id AS "studentId", pending_tutor_id AS "pendingTutorId", ' +
  'active_tutor_id AS "activeTutorId", epoch';

export class ClassroomError extends Error {
  constructor(public readonly status: number, public readonly reason: string) {
    super(reason);
  }
}

export function parseRoom(room: string): Room {
  const parts = room.split(':');
  const path = parts.pop();
  const projectId = parts.pop();
  const tenantId = parts.join(':');
  if (!identity.test(tenantId) || !projectId || !uuidPattern.test(projectId) ||
      !path || path.length > 512 || !pathPattern.test(path) ||
      path.split('/').some(part => part === '.' || part === '..')) {
    throw new ClassroomError(403, 'Invalid classroom room');
  }
  return { tenantId, projectId, path };
}

function canDrive(principal: Principal, access: Access, drive: Drive) {
  if (drive.activeTutorId !== null) {
    return access.role === 'tutor' && drive.activeTutorId === principal.userId;
  }
  return (access.role === 'owner' || access.role === 'editor') && drive.studentId === principal.userId;
}

async function currentDrive(tx: Queryable, projectId: string, createdBy: string): Promise<Drive> {
  const response = await tx.query<Drive>(
    'SELECT ' + driveColumns + ' FROM classroom_drives WHERE project_id = $1', [projectId],
  );
  return response.rows[0] ?? { studentId: createdBy, pendingTutorId: null, activeTutorId: null, epoch: '0' };
}

export async function projectCanDrive(db: Queryable, principal: Principal, access: Access): Promise<boolean> {
  const drive = await currentDrive(db, access.project.id, access.project.createdBy);
  return canDrive(principal, access, drive);
}

async function saveDrive(tx: PoolClient, projectId: string, drive: Drive) {
  const response = await tx.query<Drive>(
    'INSERT INTO classroom_drives (project_id, student_id, pending_tutor_id, active_tutor_id, epoch) ' +
    'VALUES ($1, $2, $3, $4, 1) ON CONFLICT (project_id) DO UPDATE SET ' +
    'pending_tutor_id = EXCLUDED.pending_tutor_id, active_tutor_id = EXCLUDED.active_tutor_id, ' +
    'epoch = classroom_drives.epoch + 1 RETURNING ' + driveColumns,
    [projectId, drive.studentId, drive.pendingTutorId, drive.activeTutorId],
  );
  return response.rows[0]!;
}

type Body = Record<string, unknown>;
async function json(req: IncomingMessage): Promise<Body> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new ClassroomError(415, 'Expected application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 4096) throw new ClassroomError(413, 'Classroom action exceeds its size limit');
    chunks.push(bytes);
  }
  let result: unknown;
  try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ClassroomError(400, 'Invalid JSON'); }
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new ClassroomError(400, 'Expected an object');
  }
  return result as Body;
}

function exactKeys(body: Body, expected: string[]) {
  if (Object.keys(body).length !== expected.length || expected.some(key => !Object.hasOwn(body, key))) {
    throw new ClassroomError(400, 'Invalid classroom action fields');
  }
}

function tokenFromHeader(req: IncomingMessage) {
  const match = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]{1,2048})$/);
  if (!match) throw new ClassroomError(401, 'Bearer token required');
  return match[1]!;
}

function reply(res: ServerResponse, status: number, value: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(value));
}

export function createClassroom({ pool, auth, service, codec }: {
  pool: Pool; auth: JwtAuthority; service: Services; codec: ClassroomCodec;
}) {
  async function accessRoom(token: string, room: Room, db?: PoolClient) {
    const principal = await auth.verify(token, db);
    if (principal.tenantId !== room.tenantId) throw new ClassroomError(403, 'Classroom access denied');
    const access = await requireProject(db ?? pool, principal, room.projectId);
    return { principal, access };
  }

  async function verifyHead(room: Room, db?: PoolClient) {
    const head = await service.getHead(room.projectId, db);
    if (!head || !head.manifest.some(file => file.path === room.path)) {
      throw new ClassroomError(404, 'Classroom document is not in the snapshot');
    }
    return head;
  }

  async function authorize(token: string, room: Room) {
    return withProjectLock(pool, room.projectId, async tx => {
      const session = await accessRoom(token, room, tx);
      await verifyHead(room, tx);
      const drive = await currentDrive(tx, room.projectId, session.access.project.createdBy);
      return { userId: session.principal.userId, readOnly: !canDrive(session.principal, session.access, drive) };
    });
  }

  async function load(token: string, room: Room) {
    return withProjectLock(pool, room.projectId, async tx => {
      await accessRoom(token, room, tx);
      const head = await verifyHead(room, tx);
      const result = await tx.query<{baseId: string; state: Buffer}>(
        'SELECT base_snapshot_id AS "baseId", state FROM classroom_documents WHERE project_id = $1 AND path = $2',
        [room.projectId, room.path],
      );
      const row = result.rows[0];
      if (row && row.baseId === head.id) return row.state;
      const bytes = await service.readSnapshotFile(room.projectId, head.id, room.path, tx);
      const doc = new Y.Doc();
      try {
        codec.seed(room.path, bytes, doc);
        const state = Buffer.from(Y.encodeStateAsUpdate(doc));
        if (state.byteLength > maxStateBytes) throw new ClassroomError(413, 'Classroom document exceeds its size limit');
        await tx.query(
          'INSERT INTO classroom_documents (project_id, path, base_snapshot_id, state) VALUES ($1, $2, $3, $4) ' +
          'ON CONFLICT (project_id, path) DO UPDATE SET base_snapshot_id = EXCLUDED.base_snapshot_id, state = EXCLUDED.state',
          [room.projectId, room.path, head.id, state],
        );
        return state;
      } finally {
        doc.destroy();
      }
    });
  }

  async function sync(token: string, room: Room, type: number, payload: Uint8Array) {
    return withProjectLock(pool, room.projectId, async tx => {
      const { principal, access } = await accessRoom(token, room, tx);
      const head = await verifyHead(room, tx);
      const result = await tx.query<{baseId: string; state: Buffer}>(
        'SELECT base_snapshot_id AS "baseId", state FROM classroom_documents WHERE project_id = $1 AND path = $2',
        [room.projectId, room.path],
      );
      const row = result.rows[0];
      if (!row || row.baseId !== head.id) {
        throw new ClassroomError(409, 'Classroom snapshot changed. Reopen the document.');
      }
      const drive = await currentDrive(tx, room.projectId, access.project.createdBy);
      const authorized = canDrive(principal, access, drive);
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, row.state);
        const hasChanges = !Y.snapshotContainsUpdate(Y.snapshot(doc), payload);
        if (!authorized) {
          if (hasChanges || type === 2) {
            await appendAudit(tx, {
              projectId: room.projectId, actorId: principal.userId, kind: 'classroom.write_denied',
              details: { path: room.path, role: access.role, syncType: type, driveEpoch: drive.epoch },
            });
          }
          return { authorized: false, state: null };
        }
        if (!hasChanges) return { authorized: true, state: row.state };
        Y.applyUpdate(doc, payload);
        if (doc.store.pendingStructs || doc.store.pendingDs) {
          throw new ClassroomError(409, 'Classroom update has unresolved dependencies');
        }
        codec.nativeFile(room.path, doc);
        const state = Buffer.from(Y.encodeStateAsUpdate(doc));
        if (state.byteLength > maxStateBytes) throw new ClassroomError(413, 'Classroom document exceeds its size limit');
        await tx.query('UPDATE classroom_documents SET state = $3 WHERE project_id = $1 AND path = $2',
          [room.projectId, room.path, state]);
        return { authorized: true, state };
      } finally {
        doc.destroy();
      }
    });
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const match = routePattern.exec(path);
    if (!match || !uuidPattern.test(match[1]!)) return false;
    const projectId = match[1]!;
    const action = match[2];
    try {
      if ((!action && req.method !== 'GET') || (action && req.method !== 'POST')) {
        throw new ClassroomError(405, 'Method not allowed');
      }
      const token = tokenFromHeader(req);
      const body = action ? await json(req) : {};
      const response = await withProjectLock(pool, projectId, async tx => {
        const principal = await auth.verify(token, tx);
        const access = await requireProject(tx, principal, projectId);
        const drive = await currentDrive(tx, projectId, access.project.createdBy);
        if (!action) return { drive, canDrive: canDrive(principal, access, drive) };
        if (action === 'request') {
          exactKeys(body, []);
          if (access.role !== 'tutor') throw new ClassroomError(403, 'Only a tutor can request drive');
          if (drive.pendingTutorId || drive.activeTutorId) {
            throw new ClassroomError(409, 'A tutor request or grant is active');
          }
          const next = await saveDrive(tx, projectId, { ...drive, pendingTutorId: principal.userId });
          await appendAudit(tx, { projectId, actorId: principal.userId, kind: 'drive.requested',
            details: { tutorId: principal.userId, driveEpoch: next.epoch } });
          return { drive: next };
        }
        if (action === 'grant' || action === 'revoke') {
          exactKeys(body, ['tutorId', 'epoch']);
          if (drive.studentId !== principal.userId || !['owner', 'editor'].includes(access.role)) {
            throw new ClassroomError(403, 'Only the student can grant or revoke drive');
          }
          const tutor = action === 'grant' ? drive.pendingTutorId : drive.activeTutorId ?? drive.pendingTutorId;
          if (!tutor || body.tutorId !== tutor || body.epoch !== drive.epoch) {
            throw new ClassroomError(409, 'Drive decision is stale or has no matching tutor');
          }
          const next = await saveDrive(tx, projectId, { ...drive, pendingTutorId: null,
            activeTutorId: action === 'grant' ? tutor : null });
          await appendAudit(tx, { projectId, actorId: principal.userId,
            kind: action === 'grant' ? 'drive.granted' : 'drive.revoked',
            details: { tutorId: tutor, driveEpoch: next.epoch } });
          return { drive: next };
        }

        exactKeys(body, ['parentId']);
        if (!canDrive(principal, access, drive)) throw new ClassroomError(403, 'Checkpoint requires current drive');
        const head = await service.getHead(projectId, tx);
        if (!head || body.parentId !== head.id) throw new ClassroomError(409, 'Checkpoint parent is stale');
        const stored = await tx.query<{path: string; baseId: string; state: Buffer}>(
          'SELECT path, base_snapshot_id AS "baseId", state FROM classroom_documents WHERE project_id = $1', [projectId],
        );
        const states = new Map(stored.rows.map(row => [row.path, row]));
        if (states.size === 0 || stored.rows.some(row => row.baseId !== head.id)) {
          throw new ClassroomError(409, 'Open the native documents from the current snapshot before saving');
        }
        const files = await Promise.all(head.manifest.map(async ({path}) => {
          const state = states.get(path);
          if (!state) return { path, bytes: await service.readSnapshotFile(projectId, head.id, path, tx) };
          const doc = new Y.Doc();
          try {
            Y.applyUpdate(doc, state.state);
            return { path, bytes: codec.nativeFile(path, doc) };
          } finally {
            doc.destroy();
          }
        }));
        const snapshot = await service.createSnapshot(tx, projectId, principal.userId, { parentId: head.id, files });
        await tx.query('UPDATE classroom_documents SET base_snapshot_id = $2 WHERE project_id = $1',
          [projectId, snapshot.id]);
        await appendAudit(tx, { projectId, actorId: principal.userId, kind: 'classroom.checkpoint',
          details: { snapshotId: snapshot.id, manifestSha256: snapshot.manifestSha256, driveEpoch: drive.epoch } });
        return { snapshot };
      });
      reply(res, action === 'checkpoint' ? 201 : 200, response);
    } catch (error) {
      const status = (error as {status?: number}).status;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        reply(res, status, {error: error instanceof Error ? error.message : 'Classroom request denied'});
      } else {
        reply(res, 500, {error: 'Classroom request failed'});
      }
    }
    return true;
  }
  return { authorize, accessRoom, load, sync, handler };
}
