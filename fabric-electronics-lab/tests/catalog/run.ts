import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { Pool } from 'pg';
import {
  createControlPlane, FileObjectStore, JwtAuthority, migrate, sha256, type Snapshot,
} from '../../src/control/index.js';
import { catalogHandler, migrateCatalog, starterKit, type CatalogPart } from '../../src/catalog/index.js';
import { auditCatalogBom, catalogBomArguments, readCatalogBom } from '../../src/catalog/bom.js';
import { VerificationWorker } from '../../src/worker/worker.js';
import { makeFixture, PinnedLibraries } from './native-fixture.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Catalog qualification is CI-only');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a standard GitHub-hosted runner');
const evidence = process.env.E4S_EVIDENCE;
const databaseUrl = process.env.DATABASE_URL;
const appRun = process.env.NATIVE_KICAD_APP_RUN;
const appBinarySha256 = process.env.NATIVE_KICAD_BIN_SHA256;
assert(evidence && databaseUrl && appRun && appBinarySha256, 'Missing CI qualification inputs');
await mkdir(evidence, { recursive: true });

const result: Record<string, unknown> = {
  status: 'FAIL', kit: starterKit.tag, nativeVersion: '10.0.7',
  libraryCommits: starterKit.library_commits, nativeBinarySha256: appBinarySha256,
};
const checks: { name: string; expected: number; observed: number }[] = [];
const libraries = new PinnedLibraries();
const temporary = await mkdtemp(join(tmpdir(), 'fabric-catalog-'));
const schema = 'catalog_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString: databaseUrl });
const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=' + schema + ',public' });
const auth = new JwtAuthority({ pool, secret: randomBytes(64) });
const store = new FileObjectStore(join(temporary, 'objects'));
const control = createControlPlane({ pool, auth, store });
const handleCatalog = catalogHandler(pool, auth, error => { console.error('Catalog server error', error); });
const server = createServer((request, response) => void (async () => {
  if (!await handleCatalog(request, response)) await control.handler(request, response);
})());

async function json(name: string, value: unknown) {
  await writeFile(join(evidence!, name + '.json'), JSON.stringify(value, null, 2) + '\n');
}

async function assertApi<T>(method: 'GET' | 'POST' | 'PATCH', endpoint: string, token: string | null, expected: number,
  payload?: object): Promise<T> {
  const { port } = server.address() as AddressInfo;
  const response = await fetch('http://127.0.0.1:' + port + endpoint, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(payload ? { 'content-type': 'application/json' } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const body: unknown = await response.json();
  checks.push({ name: method + ' ' + endpoint, expected, observed: response.status });
  assert.equal(response.status, expected, method + ' ' + endpoint + ': ' + JSON.stringify(body));
  return body as T;
}

function encoded(files: Record<string, Buffer>) {
  return Object.entries(files).map(([path, bytes]) => ({ path, base64: bytes.toString('base64') }));
}

let schemaCreated = false;
try {
  assert(starterKit.parts.length >= 15 && starterKit.parts.length <= 20, 'Starter kit size');
  assert.equal(new Set(starterKit.parts.map(part => part.id)).size, starterKit.parts.length, 'Unique catalog identities');
  assert.equal(new Set(starterKit.parts.map(part => part.mpn)).size, starterKit.parts.length, 'Unique manufacturer part numbers');
  for (const part of starterKit.parts) {
    const source = new URL(part.supplier_url);
    assert.equal(source.hostname, part.supplier === 'lcsc' ? 'www.lcsc.com' : 'www.digikey.com');
    assert.equal(source.protocol, 'https:');
    assert.equal(part.course_kit_tag, starterKit.tag);
    assert.equal(part.approval_status, 'approved');
    assert(Object.keys(part.specs).length > 1, 'Electrical specs are present for ' + part.mpn);
  }
  await admin.query('CREATE SCHEMA ' + schema);
  schemaCreated = true;
  await migrate(pool);
  await migrateCatalog(pool);
  await migrateCatalog(pool);
  await pool.query(await readFile(new URL('../../src/worker/verification-jobs.sql', import.meta.url), 'utf8'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ownerId = { userId: 'ci-catalog-student', tenantId: 'ci-catalog-course' };
  const [owner, viewer, tutor, outsider] = await Promise.all([
    auth.issue(ownerId), auth.issue({ ...ownerId, userId: 'ci-catalog-viewer' }),
    auth.issue({ ...ownerId, userId: 'ci-catalog-tutor' }),
    auth.issue({ userId: ownerId.userId, tenantId: 'ci-catalog-other-tenant' }),
  ]);
  const partsRoute = '/api/v1/parts';
  await assertApi('GET', partsRoute, null, 401);
  const seeded = await assertApi<{ parts: CatalogPart[] }>('GET',
    partsRoute + '?course_kit_tag=' + starterKit.tag + '&approval_status=approved&hand_solderable=true', viewer, 200);
  assert.deepEqual(seeded.parts.sort((a, b) => a.id.localeCompare(b.id)),
    [...starterKit.parts].sort((a, b) => a.id.localeCompare(b.id)));
  for (const part of starterKit.parts) {
    const mpn = await assertApi<{ parts: CatalogPart[] }>('GET', partsRoute + '?mpn=' + encodeURIComponent(part.mpn), viewer, 200);
    const sku = await assertApi<{ parts: CatalogPart[] }>('GET',
      partsRoute + '?supplier_sku=' + encodeURIComponent(part.supplier_sku), viewer, 200);
    assert.deepEqual(mpn.parts.map(item => item.id), [part.id]);
    assert.deepEqual(sku.parts.map(item => item.id), [part.id]);
  }
  const checkList = async (filters: string, refs: readonly string[]) => {
    const { parts } = await assertApi<{ parts: CatalogPart[] }>('GET', partsRoute + '?' + filters, viewer, 200);
    assert.deepEqual(parts.map(item => item.mpn).sort(), [...refs].sort());
  };
  await checkList('q=Raspberry%20Pi%20Pico', ['SC0917']);
  await checkList('hand_solderable=false', []);
  await checkList('approval_status=rejected', []);
  await checkList('course_kit_tag=unknown-course', []);
  await assertApi('GET', partsRoute + '?hand_solderable=1', viewer, 400);
  await assertApi('GET', partsRoute + '?approval_status=approved&approval_status=rejected', viewer, 400);
  await assertApi('GET', partsRoute + '?limit=1000', viewer, 400);
  await assertApi('POST', partsRoute, owner, 405, {});

  const { project } = await assertApi<{ project: { id: string } }>('POST', '/api/v1/electronics_projects', owner, 201,
    { name: 'University Lab Starter Kit qualification', visibility: 'classroom' });
  const base = '/api/v1/electronics_projects/' + project.id;
  const policyRoute = '/api/v1/projects/' + project.id + '/kit-policy';
  await assertApi('POST', base + '/members', owner, 200, { userId: 'ci-catalog-viewer', role: 'viewer' });
  await assertApi('POST', base + '/members', owner, 200, { userId: 'ci-catalog-tutor', role: 'tutor' });
  assert.deepEqual(await assertApi('GET', policyRoute, viewer, 200), { allowed_kit_only: false, course_kit_tag: null });
  await assertApi('PATCH', policyRoute, viewer, 403, { allowed_kit_only: true });
  await assertApi('GET', policyRoute, outsider, 404);
  await assertApi('PATCH', policyRoute, outsider, 404, { allowed_kit_only: true });
  await assertApi('PATCH', policyRoute, tutor, 400, { allowed_kit_only: true, course_kit_tag: 'unknown-kit' });
  const locked = { allowed_kit_only: true, course_kit_tag: starterKit.tag };
  assert.deepEqual(await assertApi('PATCH', policyRoute, tutor, 200, { allowed_kit_only: true }), locked);
  assert.deepEqual(await assertApi('GET', base + '/kit-policy', owner, 200), locked);
  const { events } = await assertApi<{ events: { kind: string; actorId: string; details: { after: object } }[] }>(
    'GET', base + '/audit', owner, 200);
  const kitEvents = events.filter(event => event.kind === 'project.kit_policy_updated');
  assert.equal(kitEvents.length, 1, 'Denied policy changes did not append an audit event');
  assert.equal(kitEvents[0].actorId, 'ci-catalog-tutor');
  assert.deepEqual(kitEvents[0].details.after, locked);
  result.apiPassed = true;

  const fixture = await makeFixture(libraries);
  for (const [file, bytes] of Object.entries(fixture.files)) await writeFile(join(evidence, file), bytes);
  async function save(files: Record<string, Buffer>, parentId: string | null) {
    const { snapshot } = await assertApi<{ snapshot: Snapshot }>('POST', base + '/snapshots', owner, 201,
      { parentId, files: encoded(files) });
    assert.equal(snapshot.parentId, parentId);
    assert.deepEqual(snapshot.manifest.map(file => file.path).sort(), Object.keys(files).sort());
    for (const file of snapshot.manifest) assert.equal(file.sha256, sha256(files[file.path]));
    return snapshot;
  }
  const positive = await save(fixture.files, null);
  const negative = await save({ ...fixture.files, 'starter-kit.kicad_sch': fixture.nonKitSchematic }, positive.id);
  result.snapshotManifests = [positive.manifestSha256, negative.manifestSha256];

  const worker = await VerificationWorker.create({
    db: pool, store, appRun, appBinarySha256,
    getSnapshot: id => control.service.getSnapshot(project.id, id),
    catalogBom: { arguments: catalogBomArguments, audit: (snapshotId, csv) => auditCatalogBom(pool, snapshotId, csv) },
  });
  async function runRelease(snapshot: Snapshot, caseName: string) {
    const job = await worker.run({ snapshotId: snapshot.id, requestedBy: ownerId.userId, kind: 'mfg_pack' });
    await json('catalog-' + caseName + '-worker', job);
    assert.equal(job.snapshotManifestSha256, snapshot.manifestSha256);
    async function output(name: string) {
      const file = job.files.find(candidate => candidate.name === name);
      assert(file, 'Missing manufacturing output ' + name);
      const content = await store.get(file.sha256);
      assert.equal(content.length, file.bytes);
      assert.equal(sha256(content), file.sha256);
      return content;
    }
    const [archive, csv, audit] = await Promise.all([output('mfg_pack.zip'), output('bom.csv'), output('catalog-audit.json')]);
    await Promise.all([
      writeFile(join(evidence!, 'catalog-' + caseName + '.bom.csv'), csv),
      writeFile(join(evidence!, 'catalog-' + caseName + '.mfg_pack.zip'), archive),
      writeFile(join(evidence!, 'catalog-' + caseName + '-audit.json'), audit),
    ]);
    const entries = unzipSync(archive);
    assert.deepEqual(Buffer.from(entries['bom.csv']), csv, 'Release ZIP contains exact canonical BOM CSV');
    assert.deepEqual(Buffer.from(entries['catalog-audit.json']), audit, 'Release ZIP contains exact catalog verification');
    return { rows: readCatalogBom(csv), audit: JSON.parse(audit.toString('utf8')) as
      Awaited<ReturnType<typeof auditCatalogBom>>, outputSha256: job.outputSha256, receiptSha256: job.receiptSha256 };
  }
  const clean = await runRelease(positive, 'approved');
  assert.equal(clean.rows.length, fixture.placed.length, 'Every placed reference is in the native CSV');
  for (const { part, ref } of fixture.placed) {
    const row = clean.rows.find(row => row.Refs === ref);
    assert(row, 'Native CSV missing ' + ref + ' (' + part.mpn + ')');
    assert.equal(row.MPN, part.mpn);
    assert.equal(row.Supplier, part.supplier);
    assert.equal(row['Supplier SKU'], part.supplier_sku);
    assert.equal(row.Footprint, part.footprint_ref);
    assert.equal(row.Qty, '1');
  }
  assert.deepEqual(clean.audit, { ...locked, clean: true, checkedRows: starterKit.parts.length,
    checkedComponents: starterKit.parts.length, issues: [] });
  const flagged = await runRelease(negative, 'outside-kit');
  const changed = fixture.placed[0];
  assert.deepEqual(flagged.audit, { ...locked, clean: false, checkedRows: starterKit.parts.length,
    checkedComponents: starterKit.parts.length, issues: [{ refs: changed.ref, mpn: 'UNAPPROVED-FIXTURE-PART',
      supplier: changed.part.supplier, supplier_sku: changed.part.supplier_sku, footprint_ref: changed.part.footprint_ref,
      reason: 'unrecognized_purchase_identity' }] });
  result.release = { approved: clean, outsideKit: flagged };
  result.status = 'PASS';
} catch (error) {
  result.error = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  result.apiChecks = checks;
  result.assets = [...libraries.assets.values()].sort((a, b) => a.url.localeCompare(b.url));
  await json('catalog-qualification', result);
  await json('catalog-supplier-citations', starterKit.parts.map(part => ({
    manufacturer: part.manufacturer, mpn: part.mpn, supplier: part.supplier, sku: part.supplier_sku,
    supplier_url: part.supplier_url, specs: part.specs,
  })));
  const md = [
    '# University Lab Starter Kit',
    '',
    '**' + String(result.status) + '**',
    '',
    starterKit.parts.length + ' catalog entries are defined for the ' + starterKit.name + ' (' + starterKit.tag +
      '). Stock symbol, footprint and STEP bytes are acquired on CI from pinned KiCad 10.0.7 library commits.',
    '',
    '| Manufacturer | MPN | Supplier SKU | Symbol | Footprint | STEP mapping |',
    '| --- | --- | --- | --- | --- | --- |',
    ...starterKit.parts.map(part => '| ' + part.manufacturer + ' | ' + part.mpn + ' | [' + part.supplier_sku + '](' +
      part.supplier_url + ') | ' + part.symbol_ref + ' | ' + part.footprint_ref + ' | ' + part.step_model + ' (' +
      (part.model_kind === 'part_specific' ? 'part-specific' : 'nominal package') + ') |'),
    '',
    'The unconnected placement fixture covers symbol and footprint pairing and BOM export. Nominal-package models represent the footprint package geometry. Supplier links identify the listed part and SKU.',
    '',
    '[CI test results and pinned asset hashes](catalog-qualification.json) · [Supplier citations and specifications](catalog-supplier-citations.json)',
    '',
    ...(result.status === 'PASS' ? [
      'The API tests exercised each exact manufacturer part number and SKU filter, and confirmed the viewer and cross-tenant restrictions on Course Kit Lock.',
      '',
      'The signed sandboxed worker exported an approved manufacturing ZIP with exact MPN, supplier SKU and footprint for every placed component. A second immutable snapshot changed one MPN and the locked project reported precisely that reference in its manufacturing audit.',
      '',
      '[Approved native BOM](catalog-approved.bom.csv) · [Approved worker receipt](catalog-approved-worker.json) · [Flagged release audit](catalog-outside-kit-audit.json) · [Flagged worker receipt](catalog-outside-kit-worker.json)',
    ] : [
      'The supporting CI receipt records the failed assertion or setup error.',
    ]),
    '',
    '[KiCad symbol releases](https://gitlab.com/kicad/libraries/kicad-symbols/-/tags) · [KiCad footprint releases](https://gitlab.com/kicad/libraries/kicad-footprints/-/tags) · [KiCad STEP model releases](https://gitlab.com/kicad/libraries/kicad-packages3D/-/tags) · [KiCad library license](https://www.kicad.org/libraries/license/) · [KiCad 10 CLI manual](https://docs.kicad.org/10.0/en/cli/cli.html)',
    '',
  ].join('\n');
  await writeFile(join(evidence, '01_parts_catalog.md'), md);
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
  if (schemaCreated) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.end();
  await rm(temporary, { recursive: true, force: true });
}
