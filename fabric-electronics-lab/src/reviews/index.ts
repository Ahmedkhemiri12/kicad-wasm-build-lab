import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import { z } from 'zod';
import { appendAudit, bearer, HttpError, json, readJson, requireProject, sendError, withProjectLock,
  type JwtAuthority, type ProjectService } from '../control/index.js';
import type { NativeDocument } from '../gateway/codec.js';

const route = /^\/api\/v1\/projects\/([a-f0-9-]+)\/annotations(?:\/([a-f0-9-]+))?$/;
const uuid = z.string().uuid();
const targetKind = z.enum(['schematic_sheet', 'pcb_layer', 'component_uuid', 'net_name']);
const status = z.enum(['open', 'resolved']);
const message = z.string().trim().min(1).max(4000);
const anchor = z.object({
  snapshot_id: uuid,
  target_kind: targetKind,
  target_ref: z.string().trim().min(1).max(512),
  x: z.number().finite().min(-10000000).max(10000000).optional(),
  y: z.number().finite().min(-10000000).max(10000000).optional(),
  body: message,
}).strict().refine(value => (value.x === undefined) === (value.y === undefined));
const reply = z.object({ parent_id: uuid, body: message }).strict();
const filter = z.object({ snapshot_id: uuid.optional(), target_kind: targetKind.optional(),
  target_ref: z.string().trim().min(1).max(512).optional(), status: status.optional() }).strict();
const update = z.object({ status }).strict();
const columns = 'id,project_id,snapshot_id,parent_id,target_kind,target_ref,x,y,body,status,created_by,created_at,resolved_by,resolved_at';
type Anchor = z.infer<typeof anchor>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'invalid_review_input');
  return result.data;
}

export async function migrateReviews(pool: Pool): Promise<void> {
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

export function annotationHandler(pool: Pool, auth: JwtAuthority, service: ProjectService, decodeNative: (text: string) => NativeDocument) {
  async function checkAnchor(projectId: string, value: Anchor) {
    const snapshot = await service.getSnapshot(projectId, value.snapshot_id);
    const documents = snapshot.manifest.filter(file => file.path.endsWith('.kicad_pcb') || file.path.endsWith('.kicad_sch'));
    if (value.target_kind === 'schematic_sheet') {
      if (documents.some(file => file.path.endsWith('.kicad_sch') && file.path === value.target_ref)) return;
    } else {
      if (value.target_kind === 'component_uuid') parse(uuid, value.target_ref);
      const escaped = JSON.stringify(value.target_ref);
      for (const file of documents) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await service.readManifestFile(file));
        if (value.target_kind === 'component_uuid') {
          const type = decodeNative(text).items[value.target_ref.toLowerCase()]?.type;
          if (type === 'symbol' || type === 'footprint' || type === 'module') return;
        }
        if (value.target_kind === 'pcb_layer' && file.path.endsWith('.kicad_pcb') &&
            text.split(/\r?\n/).some(line => line.includes(escaped) &&
              (/\(\s*\d+\s+/.test(line) || line.includes('(layer ')))) return;
        if (value.target_kind === 'net_name' && [escaped, JSON.stringify(value.target_ref.replace(/^\//, ''))].some(name =>
          text.includes('(net ' + name) || text.includes('(label ' + name) ||
          text.includes('(global_label ' + name) ||
          text.split(/\r?\n/).some(line => /\(net \d+ /.test(line) && line.includes(name)))) return;
      }
    }
    throw new HttpError(422, 'review_anchor_not_found_in_snapshot');
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = route.exec(url.pathname);
    if (!path) return false;
    try {
      const projectId = parse(uuid, path[1]);
      const annotationId = path[2] ? parse(uuid, path[2]) : null;
      const token = bearer(req);
      const principal = await auth.verify(token);
      const access = await requireProject(pool, principal, projectId);
      if (req.method === 'GET' && !annotationId) {
        const query = parse(filter, Object.fromEntries(url.searchParams));
        const result = await pool.query('SELECT ' + columns + ' FROM review_annotations WHERE project_id=$1' +
          ' AND ($2::uuid IS NULL OR snapshot_id=$2) AND ($3::text IS NULL OR target_kind=$3)' +
          ' AND ($4::text IS NULL OR target_ref=$4) AND ($5::text IS NULL OR status=$5)' +
          ' ORDER BY created_at,id LIMIT 200',
        [projectId, query.snapshot_id ?? null, query.target_kind ?? null, query.target_ref ?? null, query.status ?? null]);
        json(res, 200, { annotations: result.rows });
        return true;
      }
      if (access.role === 'viewer') throw new HttpError(403, 'role_forbidden');
      if (req.method === 'POST' && !annotationId) {
        const raw = await readJson(req, 16 * 1024);
        const isReply = typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'parent_id');
        const values = isReply ? parse(reply, raw) : parse(anchor, raw);
        if ('snapshot_id' in values) await checkAnchor(projectId, values);
        const result = await withProjectLock(pool, projectId, async tx => {
          const maker = await auth.verify(token, tx);
          await requireProject(tx, maker, projectId, ['owner', 'editor', 'tutor', 'commenter']);
          const annotation = 'parent_id' in values ? (await tx.query(
            'SELECT ' + columns + ' FROM review_annotations WHERE project_id=$1 AND id=$2 AND parent_id IS NULL',
            [projectId, values.parent_id])).rows[0] : values;
          if (!annotation) throw new HttpError(404, 'annotation_not_found');
          if (annotation.status === 'resolved') throw new HttpError(409, 'annotation_thread_resolved');
          const id = randomUUID();
          const parentId = 'parent_id' in values ? values.parent_id : null;
          const { rows } = await tx.query(
            'INSERT INTO review_annotations(id,project_id,snapshot_id,parent_id,target_kind,target_ref,x,y,body,created_by)' +
            ' VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ' + columns,
            [id, projectId, annotation.snapshot_id, parentId, annotation.target_kind, annotation.target_ref,
             annotation.x ?? null, annotation.y ?? null, values.body, maker.userId]);
          await appendAudit(tx, { projectId, actorId: maker.userId,
            kind: parentId ? 'annotation.replied' : 'annotation.created',
            details: { id, parentId, snapshotId: annotation.snapshot_id, targetKind: annotation.target_kind } });
          return rows[0];
        });
        json(res, 201, { annotation: result });
        return true;
      }
      if (req.method === 'PATCH' && annotationId) {
        const values = parse(update, await readJson(req, 512));
        const result = await withProjectLock(pool, projectId, async tx => {
          const maker = await auth.verify(token, tx);
          const actor = await requireProject(tx, maker, projectId, ['owner', 'editor', 'tutor', 'commenter']);
          const prev = (await tx.query(
            'SELECT ' + columns + ' FROM review_annotations WHERE project_id=$1 AND id=$2 AND parent_id IS NULL',
            [projectId, annotationId])).rows[0];
          if (!prev) throw new HttpError(404, 'annotation_not_found');
          if (actor.role === 'commenter' && prev.created_by !== maker.userId) throw new HttpError(403, 'role_forbidden');
          if (prev.status === values.status) return prev;
          const { rows } = await tx.query('UPDATE review_annotations SET status=$3,' +
            " resolved_at=CASE WHEN $3='resolved' THEN clock_timestamp() ELSE NULL END," +
            " resolved_by=CASE WHEN $3='resolved' THEN $4 ELSE NULL END WHERE project_id=$1 AND id=$2 RETURNING " + columns,
            [projectId, annotationId, values.status, maker.userId]);
          await appendAudit(tx, { projectId, actorId: maker.userId,
            kind: values.status === 'resolved' ? 'annotation.resolved' : 'annotation.reopened',
            details: { id: annotationId, snapshotId: prev.snapshot_id } });
          return rows[0];
        });
        json(res, 200, { annotation: result });
        return true;
      }
      throw new HttpError(405, 'method_not_allowed');
    } catch (error) {
      sendError(res, error);
    }
    return true;
  };
}
