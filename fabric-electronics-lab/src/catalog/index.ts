import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import {
  HttpError, appendAudit, assertInput, bearer, json, readJson, record, requireProject, sendError, withProjectLock,
  type JwtAuthority, type Queryable,
} from '../control/index.js';

const approvalStates = ['approved', 'pending', 'rejected'] as const;

export interface CatalogPart {
  id: string;
  name: string;
  manufacturer: string;
  mpn: string;
  supplier: 'lcsc' | 'digikey';
  supplier_sku: string;
  supplier_url: string;
  symbol_ref: string;
  footprint_ref: string;
  step_model: string;
  model_kind: 'nominal_package' | 'part_specific';
  specs: { value: string; [key: string]: string | number | boolean };
  course_kit_tag: string;
  hand_solderable: boolean;
  approval_status: typeof approvalStates[number];
}

interface StarterKit {
  tag: string;
  name: string;
  kicad_library_version: '10.0.7';
  library_commits: Record<'symbols' | 'footprints' | 'models', string>;
  parts: CatalogPart[];
}

export interface KitPolicy {
  allowed_kit_only: boolean;
  course_kit_tag: string | null;
}

export const starterKit = JSON.parse(await readFile(new URL('./starter-kit.json', import.meta.url), 'utf8')) as StarterKit;
const fabR4Kit = JSON.parse(await readFile(new URL('./fab-r4-kit.json', import.meta.url), 'utf8')) as
  Omit<StarterKit, 'library_commits'> & { shared_part_ids: string[] };

const tagPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
const kitRoute = /^\/api\/v1\/(?:projects|electronics_projects)\/([^/]+)\/kit-policy$/;
const projectKitRoles = ['owner', 'tutor'] as const;

export async function migrateCatalog(pool: Pool): Promise<void> {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(schema);
    for (const kit of [starterKit, fabR4Kit]) {
      await db.query(
        'INSERT INTO course_kits (tag,name,kicad_library_version) VALUES ($1,$2,$3) ON CONFLICT (tag) DO NOTHING',
        [kit.tag, kit.name, kit.kicad_library_version],
      );
      await db.query(
        'INSERT INTO parts_catalog SELECT * FROM jsonb_populate_recordset(NULL::parts_catalog, $1::jsonb) ' +
          'ON CONFLICT(id) DO NOTHING', [JSON.stringify(kit.parts)],
      );
      const members = [...kit.parts.map(part => part.id), ...('shared_part_ids' in kit ? kit.shared_part_ids : [])];
      await db.query(
        'INSERT INTO course_kit_parts (kit_tag,part_id) SELECT $1,id FROM unnest($2::text[]) AS id ON CONFLICT DO NOTHING',
        [kit.tag, members],
      );
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

function pageNumber(params: URLSearchParams, name: string, defaultValue: number, min: number, max: number): number {
  const input = params.get(name);
  if (input === null) return defaultValue;
  assertInput(/^\d{1,5}$/.test(input), 'invalid_pagination');
  const value = Number(input);
  assertInput(value >= min && value <= max, 'invalid_pagination');
  return value;
}

function filterText(params: URLSearchParams, name: string): string | null {
  const value = params.get(name);
  assertInput(value === null || (value.trim().length > 0 && value.length <= 160 && !value.includes('\0')),
    'invalid_catalog_filter');
  return value?.trim() ?? null;
}

async function listParts(pool: Pool, params: URLSearchParams) {
  const filters = ['course_kit_tag', 'hand_solderable', 'approval_status', 'mpn', 'supplier_sku', 'q', 'limit', 'offset'];
  for (const key of params.keys()) assertInput(filters.includes(key) && params.getAll(key).length === 1,
    'invalid_catalog_filter');
  const kit = filterText(params, 'course_kit_tag');
  const mpn = filterText(params, 'mpn');
  const sku = filterText(params, 'supplier_sku');
  const search = filterText(params, 'q');
  const hand = params.get('hand_solderable');
  const approval = params.get('approval_status');
  assertInput(kit === null || tagPattern.test(kit), 'invalid_course_kit_tag');
  assertInput(hand === null || hand === 'true' || hand === 'false', 'invalid_hand_solderable');
  assertInput(approval === null || approvalStates.some(value => value === approval), 'invalid_approval_status');
  const limit = pageNumber(params, 'limit', 50, 1, 200);
  const offset = pageNumber(params, 'offset', 0, 0, 10000);
  const { rows } = await pool.query<CatalogPart>(
    'SELECT p.* FROM parts_catalog p WHERE ($1::text IS NULL OR EXISTS (SELECT 1 FROM course_kit_parts k ' +
      'WHERE k.part_id=p.id AND k.kit_tag=$1)) ' +
      'AND ($2::boolean IS NULL OR hand_solderable=$2) AND ($3::text IS NULL OR approval_status=$3) ' +
      'AND ($4::text IS NULL OR lower(mpn)=lower($4)) AND ($5::text IS NULL OR lower(supplier_sku)=lower($5)) ' +
      'AND ($6::text IS NULL OR strpos(lower(concat_ws(\' \', name, manufacturer, mpn, supplier_sku, symbol_ref, ' +
      'footprint_ref)), lower($6)) > 0) ORDER BY lower(name), id LIMIT $7 OFFSET $8',
    [kit, hand, approval, mpn, sku, search, limit, offset],
  );
  return { parts: rows, limit, offset };
}

async function readKitPolicy(db: Queryable, id: string): Promise<KitPolicy> {
  const { rows } = await db.query<KitPolicy>(
    'SELECT allowed_kit_only, course_kit_tag FROM electronics_projects WHERE id=$1', [id],
  );
  if (!rows[0]) throw new HttpError(404, 'project_not_found');
  return rows[0];
}

export function catalogHandler(pool: Pool, auth: JwtAuthority, onError?: (error: unknown) => void) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname === '/api/v1/parts';
    const match = kitRoute.exec(url.pathname);
    if (!parts && !match) return false;
    try {
      const token = bearer(req);
      const principal = await auth.verify(token);
      if (parts) {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
        json(res, 200, await listParts(pool, url.searchParams));
        return true;
      }
      const projectId = match![1];
      if (req.method === 'GET') {
        await requireProject(pool, principal, projectId);
        json(res, 200, await readKitPolicy(pool, projectId));
        return true;
      }
      if (req.method !== 'PATCH') throw new HttpError(405, 'method_not_allowed');
      await requireProject(pool, principal, projectId, projectKitRoles);
      const { allowed_kit_only, course_kit_tag } = record(await readJson(req, 2048), ['allowed_kit_only', 'course_kit_tag']);
      assertInput(typeof allowed_kit_only === 'boolean', 'invalid_allowed_kit_only');
      assertInput(course_kit_tag === undefined || course_kit_tag === null ||
        (typeof course_kit_tag === 'string' && tagPattern.test(course_kit_tag)), 'invalid_course_kit_tag');
      const policy = await withProjectLock(pool, projectId, async db => {
        const current = await auth.verify(token, db);
        await requireProject(db, current, projectId, projectKitRoles);
        const previous = await readKitPolicy(db, projectId);
        const tag = course_kit_tag === undefined
          ? previous.course_kit_tag ?? (allowed_kit_only ? starterKit.tag : null) : course_kit_tag;
        assertInput(!allowed_kit_only || tag, 'course_kit_required');
        if (tag) {
          const kit = await db.query('SELECT 1 FROM course_kits WHERE tag=$1', [tag]);
          assertInput(kit.rowCount, 'unknown_course_kit');
        }
        const { rows } = await db.query<KitPolicy>(
          'UPDATE electronics_projects SET allowed_kit_only=$2, course_kit_tag=$3 WHERE id=$1 ' +
            'RETURNING allowed_kit_only, course_kit_tag', [projectId, allowed_kit_only, tag],
        );
        await appendAudit(db, { projectId, actorId: current.userId, kind: 'project.kit_policy_updated',
          details: { before: previous, after: rows[0] } });
        return rows[0];
      });
      json(res, 200, policy);
    } catch (error) {
      if (!(error instanceof HttpError)) onError?.(error);
      sendError(res, error);
    }
    return true;
  };
}
