import { readFile } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { z } from 'zod';
import { migrateCatalog, catalogHandler } from '../catalog/index.ts';
import { catalogBomArguments, auditCatalogBom } from '../catalog/bom.ts';
import { annotationHandler, migrateReviews } from '../reviews/index.ts';
import { createControlPlane, HttpError, JwtAuthority, migrate, readJson, requireProject, sendError } from '../control/index.ts';
import { attachGateway, migrateClassroom } from '../gateway/index.ts';
import { projectCanDrive } from '../gateway/classroom.ts';
import { loadPinnedCodec } from '../gateway/native-codec.ts';
import { VerificationWorker } from '../worker/worker.ts';
import { spiceAnalysisSchema } from '../worker/spice.ts';
import { makeStaticHost, json, origin, sha256 } from '../web/static-host.mjs';

const cookieName = '__Host-electronics-session';
const tokenShape = /^[A-Za-z0-9._-]{1,2048}$/;
const uuid = z.string().uuid();
const jobsPath = /^\/api\/v1\/projects\/([a-f0-9-]+)\/jobs(?:\/([a-f0-9-]+)\/files\/([\w.-]+))?$/;
const revisionsPath = /^\/api\/v1\/projects\/([a-f0-9-]+)\/revisions$/;
const nativePath = /^\/api\/v1\/projects\/([a-f0-9-]+)\/native\/([a-f0-9-]+)$/;
const projectPath = /^\/api\/scopes\/default\/projects(?:\/([a-f0-9-]+)(\/.*)?)?$/;
const submit = z.object({ kind: z.enum(['erc','drc','mfg_pack','mcad_package','visual_diff','spice']),
  snapshot_id: uuid, snapshot_b_id: uuid.optional(), spice_analysis: spiceAnalysisSchema.optional() }).strict();
const fileTypes = new Map([
  ['.png', 'image/png'], ['.json','application/json; charset=utf-8'], ['.csv','text/csv; charset=utf-8'],
  ['.zip','application/zip'], ['.step','application/step'],
]);
const fixedDate = new Date(Date.UTC(2020, 0, 1));
const ext = name => name.slice(name.lastIndexOf('.'));

function cookieToken(header) {
  const values = (header ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(cookieName + '='));
  if (values.length !== 1) return undefined;
  const token = values[0].slice(cookieName.length + 1);
  return tokenShape.test(token) ? token : undefined;
}

function unpack(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, 'invalid_workspace_request');
  return parsed.data;
}

function asset(res, bytes, type, filename) {
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', bytes.length);
  res.setHeader('ETag', '"' + sha256(bytes) + '"');
  if (filename) res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.end(bytes);
}

function countFindings(report) {
  if (Array.isArray(report)) return report.reduce((total, item) => total + countFindings(item), 0);
  if (report === null || typeof report !== 'object') return 0;
  return Object.entries(report).reduce((total, [key, value]) => total +
    (['violations', 'unconnected_items', 'schematic_parity'].includes(key) && Array.isArray(value)
      ? value.length : countFindings(value)), 0);
}

export async function makeShellService({ pool, store, jwtSecret, upstreamDir, scratchDir, appRun, appBinarySha256, staticOptions }) {
  await migrate(pool);
  await migrateClassroom(pool);
  await migrateReviews(pool);
  await migrateCatalog(pool);
  await pool.query(await readFile(new URL('../worker/verification-jobs.sql', import.meta.url), 'utf8'));
  const { codec, fileToDoc } = await loadPinnedCodec(upstreamDir, scratchDir);
  const auth = new JwtAuthority({ pool, secret: jwtSecret });
  const control = createControlPlane({ pool, auth, store });
  const service = control.service;
  const handleReviews = annotationHandler(pool, auth, service, fileToDoc);
  const handleCatalog = catalogHandler(pool, auth);
  const worker = await VerificationWorker.create({
    db: pool, store, getSnapshot: id => service.getSnapshotById(id), appRun, appBinarySha256,
    catalogBom: { arguments: catalogBomArguments, audit: (id, csv) => auditCatalogBom(pool, id, csv) },
  });
  let gateway;
  let verifying = false;

  async function loadJob(projectId, id) {
    const { rows } = await pool.query(
      'SELECT j.id,j.kind,j.status,j.snapshot_id,j.receipt,j.receipt_sha256,j.output_sha256,j.created_at ' +
      'FROM verification_jobs j JOIN project_snapshots s ON s.id=j.snapshot_id ' +
      'WHERE s.project_id=$1 AND j.id=$2', [projectId, id]);
    return rows[0];
  }

  async function fileOf(job, filename) {
    const metadata = job.receipt?.files?.find(file => file.name === filename);
    if (!metadata) throw new HttpError(404, 'verification_file_not_found');
    const bytes = await store.get(metadata.sha256);
    if (bytes.length !== metadata.bytes || sha256(bytes) !== metadata.sha256) throw new Error('Artifact content mismatch');
    return bytes;
  }

  async function route(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    try {
      if (!['GET','HEAD'].includes(req.method) && req.headers.origin !== origin) {
        throw new HttpError(403, 'origin_forbidden');
      }
      if (url.pathname === '/api/v1/shell/session' && req.method === 'POST') {
        const { token } = unpack(z.object({token: z.string().regex(tokenShape)}).strict(), await readJson(req, 4096));
        const active = await auth.verify(token);
        const seconds = Math.max(0, Math.min(3600, active.expiresAt - Math.floor(Date.now() / 1000)));
        res.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds);
        json(res, 200, { userId: active.userId });
        return true;
      }
      const token = cookieToken(req.headers.cookie);
      if (!token) throw new HttpError(401, 'unauthorized');
      const principal = await auth.verify(token);
      req.headers.authorization = 'Bearer ' + token;
      if (url.pathname === '/api/v1/shell/session' && req.method === 'GET') {
        json(res, 200, { userId: principal.userId });
        return true;
      }
      if (url.pathname === '/api/v1/shell/session' && req.method === 'DELETE') {
        await auth.revoke(principal);
        res.setHeader('Set-Cookie', cookieName + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
        json(res, 200, { signedOut: true });
        return true;
      }
      if (await gateway.handler(req, res) || await handleReviews(req, res) || await handleCatalog(req, res)) return true;

      const job = jobsPath.exec(url.pathname);
      if (job) {
        const projectId = unpack(uuid, job[1]);
        const access = await requireProject(pool, principal, projectId);
        if (req.method === 'POST' && !job[2]) {
          if (!['owner','editor','tutor'].includes(access.role)) throw new HttpError(403, 'role_forbidden');
          const input = unpack(submit, await readJson(req, 4096));
          if ((input.kind === 'visual_diff') !== !!input.snapshot_b_id) throw new HttpError(400, 'invalid_diff_pair');
          if (input.kind !== 'spice' && input.spice_analysis) throw new HttpError(400, 'invalid_spice_analysis');
          const snapshot = await service.getSnapshot(projectId, input.snapshot_id);
          if (input.snapshot_b_id) await service.getSnapshot(projectId, input.snapshot_b_id);
          if (verifying) throw new HttpError(409, 'worker_busy');
          verifying = true;
          try {
            const board = snapshot.manifest.find(file => file.path.endsWith('.kicad_pcb'))?.path;
            const schematic = board?.replace(/\.kicad_pcb$/, '.kicad_sch');
            const result = await worker.run({ kind: input.kind, requestedBy: principal.userId,
              snapshotId: input.snapshot_id, snapshotBId: input.snapshot_b_id, spiceAnalysis: input.spice_analysis,
              ...(['erc','spice'].includes(input.kind) && snapshot.manifest.some(file => file.path === schematic)
                ? {schematicPath: schematic} : {}) });
            json(res, 201, { job: result });
          } finally {
            verifying = false;
          }
        } else if (req.method === 'GET' && job[2]) {
          const selected = await loadJob(projectId, unpack(uuid, job[2]));
          if (!selected || selected.status !== 'succeeded') throw new HttpError(404, 'verification_job_not_found');
          const name = job[3];
          if (name === 'mcad-package.zip' && selected.kind === 'mcad_package') {
            const output = {};
            for (const file of ['board.step','fabric-ecad-mcad.json']) output[file] = await fileOf(selected, file);
            asset(res, Buffer.from(zipSync(output, { mtime: fixedDate })), 'application/zip', name);
          } else {
            const bytes = await fileOf(selected, name);
            asset(res, bytes, fileTypes.get(ext(name)) ?? 'application/octet-stream',
              ['.png','.json'].includes(ext(name)) ? undefined : name);
          }
        } else if (req.method === 'GET' && !job[2]) {
          const { rows } = await pool.query(
            'SELECT j.id,j.kind,j.status,j.snapshot_id,j.receipt,j.receipt_sha256,j.output_sha256 FROM verification_jobs j ' +
            'JOIN project_snapshots s ON s.id=j.snapshot_id WHERE s.project_id=$1 ORDER BY j.created_at DESC LIMIT 50', [projectId]);
          const entries = await Promise.all(rows.map(async ({ receipt, ...row }) => {
            const files = receipt?.files ?? [];
            const report = row.status === 'succeeded' && ['erc','drc'].includes(row.kind)
              ? JSON.parse((await fileOf({receipt}, row.kind + '.json')).toString('utf8')) : null;
            const catalog = files.some(file => file.name === 'catalog-audit.json')
              ? JSON.parse((await fileOf({receipt}, 'catalog-audit.json')).toString('utf8')) : null;
            return { ...row, files, findings: report ? countFindings(report) : catalog?.issues.length ?? null };
          }));
          json(res, 200, { jobs: entries });
        } else throw new HttpError(405, 'method_not_allowed');
        return true;
      }

      const revisions = revisionsPath.exec(url.pathname);
      if (revisions && req.method === 'GET') {
        const projectId = unpack(uuid, revisions[1]);
        await requireProject(pool, principal, projectId);
        const { rows } = await pool.query(
          'SELECT id, generation, manifest_sha256 AS "manifestSha256" FROM project_snapshots ' +
          'WHERE project_id=$1 ORDER BY generation DESC LIMIT 100', [projectId]);
        json(res, 200, { snapshots: rows });
        return true;
      }
      const native = nativePath.exec(url.pathname);
      if (native && req.method === 'GET') {
        const projectId = unpack(uuid, native[1]);
        await requireProject(pool, principal, projectId);
        const snapshot = await service.getSnapshot(projectId, unpack(uuid, native[2]));
        const blobs = {};
        for (const file of snapshot.manifest) blobs[file.path] = await service.readManifestFile(file);
        asset(res, Buffer.from(zipSync(blobs, { mtime: fixedDate })), 'application/zip', 'native-revision.zip');
        return true;
      }

      if (url.pathname.startsWith('/api/v1/')) {
        await control.handler(req, res);
        return true;
      }
      if (req.method !== 'GET') throw new HttpError(405, 'use_classroom_checkpoint');
      if (url.pathname === '/api/me') {
        json(res, 200, { user: { slug: principal.userId, name: principal.userId } });
        return true;
      }
      if (url.pathname === '/api/scopes/default/libs') {
        json(res, 200, []);
        return true;
      }
      const legacy = projectPath.exec(url.pathname);
      if (legacy?.[1]) {
        const id = unpack(uuid, legacy[1]);
        const access = await requireProject(pool, principal, id);
        const {project, role} = access;
        const snapshot = await service.getHead(id);
        if (!snapshot) throw new HttpError(404, 'snapshot_not_found');
        const legacyProject = { id, scopeId: project.tenantId, scope: 'default', slug: id, name: project.name,
          createdAt: new Date(project.createdAt).toISOString(), updatedAt: new Date(snapshot.createdAt).toISOString() };
        const files = snapshot.manifest.map(file => {
          const digest = sha256(id + '/' + file.path);
          return { id: digest.slice(0,8) + '-' + digest.slice(8,12) + '-4' + digest.slice(13,16) + '-8' +
            digest.slice(17,20) + '-' + digest.slice(20,32), projectId: id, path: file.path, size: file.bytes,
            revision: snapshot.generation, contentType: 'application/octet-stream',
            createdAt: legacyProject.createdAt, updatedAt: legacyProject.updatedAt };
        });
        if (!legacy[2]) json(res, 200, { project: legacyProject, files,
          access: await projectCanDrive(pool, principal, access) ? 'write' : role === 'viewer' ? 'read' : 'comment' });
        else if (legacy[2] === '/files') json(res, 200, files);
        else if (legacy[2] === '/fonts') json(res, 200, []);
        else if (legacy[2].startsWith('/files/')) {
          const file = decodeURIComponent(legacy[2].slice(7));
          const bytes = await service.readSnapshotFile(id, snapshot.id, file);
          res.setHeader('X-PCBJam-File-Revision', String(snapshot.generation));
          asset(res, bytes, 'application/octet-stream');
        } else throw new HttpError(404, 'optional_editor_route_absent');
        return true;
      }
      throw new HttpError(404, 'workspace_route_not_found');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Electronics lab operation failed:', error instanceof Error ? error.message.slice(0, 900) : 'untyped error');
      sendError(res, error);
    }
    return true;
  }

  const host = await makeStaticHost({ ...staticOptions, route, allowSocket: true });
  gateway = attachGateway(host.server, { origin, pool, auth, service, codec, sessionFromCookie: cookieToken });
  return { host, control, async close() {
    await gateway.close();
    await host.close();
  } };
}
