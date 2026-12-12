import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { Pool } from 'pg';
import { chromium, firefox, type Browser, type BrowserContext, type Frame, type Locator, type Page } from 'playwright';
import { FileObjectStore, sha256, withProjectLock, type Snapshot } from '../../src/control/index.js';
import { loadPinnedCodec } from '../../src/gateway/native-codec.js';
// @ts-expect-error The same-origin server is a JavaScript module.
import { makeShellService } from '../../src/shell/server.mjs';
import { deterministicJson } from '../../src/worker/formats.js';
import { mcadManifestSchema } from '../../src/worker/geometry-contract.js';
import { endpointSlots } from '../gateway/browser.js';

const origin = 'https://127.0.0.1:4173';
const socketUrl = 'wss://127.0.0.1:4173/api/v1/classroom/ws';
const projectName = 'CI classroom revision fixture';
const footprint = 'c1111111-1111-4111-8111-111111111121';
const comment = 'Keep the connector clearance visible in the reviewed revision.';
const reply = 'Reviewed against the current board.';
const samples = {
  Schematic: { filename: 'worker-fixture.kicad_sch', uuid: 'c2222222-2222-4222-8222-222222222222', units: 10_000 },
  PCB: { filename: 'worker-fixture.kicad_pcb', uuid: 'c1111111-1111-4111-8111-111111111111', units: 1_000_000 },
} as const;
type Tool = keyof typeof samples;
type Pair = [number, number];
type JobFile = { name: string; sha256: string; bytes: number };
type Job = { jobId: string; kind: string; status: string; snapshotId: string; snapshotManifestSha256: string;
  toolchain: string; nativeBinarySha256: string; files: JobFile[]; receiptSha256: string; outputSha256: string;
  sandbox: { network: string } };
type ElectronWindow = Window & { Module?: {
  kicadOpenFileBusy?(): boolean;
  kicadPluginEditVersion?(): number;
  kicadPluginEditItems(edit: string): string;
  kicadPluginEditStatus(operation: number): string;
  kicadCollabGetPos(id: string): string;
  kicadCollabFitViewport(cx: number, cy: number, hw: number, hh: number): void;
  kicadCollabGetViewport(): string;
} };
type Wire = { incoming: number; outgoing: number; rooms: string[]; errors: string[]; closed: number };
type Client = {
  name: string; context: BrowserContext; page: Page; engine: string; version: string;
  sockets: Wire[]; requestFailures: { url: string; failure: string }[]; pageErrors: string[];
  responseCodes: { path: string; status: number }[];
  console: { type: string; message: string }[];
};

function assertHeaders(headers: Record<string, string>) {
  assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(headers['cross-origin-embedder-policy'], 'require-corp');
  assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  const csp = headers['content-security-policy'] ?? '';
  assert.match(csp, /(?:^|; )default-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )connect-src 'self' wss:\/\/127\.0\.0\.1:4173(?:;|$)/);
  assert.match(csp, /(?:^|; )frame-ancestors 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )script-src-attr 'none'(?:;|$)/);
  const script = csp.split(';').map(rule => rule.trim()).find(rule => rule.startsWith('script-src '));
  assert(script);
  assert.doesNotMatch(script, /'unsafe-inline'|'unsafe-eval'/);
  assert.doesNotMatch(csp, /https?:\/\/[^; ]+/);
  return csp;
}

function argumentsFor(tool: Tool, target: Pair) {
  const { uuid, units } = samples[tool];
  const [x, y] = target;
  const start = (x / units).toFixed(6);
  const baseline = (y / units).toFixed(6);
  const end = (x / units + 50.8).toFixed(6);
  const sexpr = tool === 'PCB'
    ? '(segment (start ' + start + ' ' + baseline + ') (end ' + end + ' ' + baseline +
      ') (width 0.4) (layer "F.Cu") (net "/TEST_SYNC") (uuid "' + uuid + '"))'
    : '(wire (pts (xy ' + start + ' ' + baseline + ') (xy ' + end + ' ' + baseline +
      ')) (stroke (width 0) (type default)) (uuid "' + uuid + '"))';
  return { label: 'Classroom native ' + tool + ' move', upsert: [{ sexpr }], remove: [] };
}

async function frameFor(client: Client, tool: Tool) {
  const iframe = client.page.locator('iframe[title="' + tool + ' native editor"]');
  await iframe.waitFor({ state: 'visible', timeout: 120_000 });
  const frame = await (await iframe.elementHandle())?.contentFrame();
  assert(frame, client.name + ' has no same-origin native iframe');
  await frame.waitForURL(url => url.origin === origin && url.pathname.endsWith('/' + samples[tool].filename));
  await frame.waitForFunction(uuid => {
    const m = (window as ElectronWindow).Module;
    return Boolean(m?.kicadPluginEditVersion?.() === 1 && !m.kicadOpenFileBusy?.() &&
      /^-?\d+,-?\d+$/.test(m.kicadCollabGetPos(uuid)));
  }, samples[tool].uuid, { timeout: 150_000 });
  await frame.locator('#canvas').waitFor({ state: 'visible', timeout: 30_000 });
  assert(await frame.evaluate(() => window.crossOriginIsolated && window.isSecureContext),
    client.name + ' native frame is not cross-origin isolated');
  return frame;
}

async function at(frame: Frame, tool: Tool, point: Pair) {
  await frame.waitForFunction(({ uuid, position }) =>
    (window as ElectronWindow).Module?.kicadCollabGetPos(uuid) === position,
  { uuid: samples[tool].uuid, position: point.join(',') }, { timeout: 30_000 });
}

async function nativeMove(from: Frame, to: Frame, tool: Tool, target: Pair) {
  const start = performance.now();
  const queued = await from.evaluate(edit => JSON.parse((window as ElectronWindow).Module!.kicadPluginEditItems(
    JSON.stringify(edit))) as { ok: boolean; operation: number }, argumentsFor(tool, target));
  assert(queued.ok && Number.isSafeInteger(queued.operation) && queued.operation > 0,
    'Native module refused edit ' + JSON.stringify(queued));
  const finished = await from.waitForFunction(operation => {
    const result = JSON.parse((window as ElectronWindow).Module!.kicadPluginEditStatus(operation));
    return result.status === 'queued' ? null : result;
  }, queued.operation, { timeout: 30_000 });
  const commit = await finished.jsonValue() as { status: string; changed: string[]; added: string[]; removed: string[] };
  assert.equal(commit.status, 'applied', JSON.stringify(commit));
  assert.deepEqual(commit.changed, [samples[tool].uuid]);
  assert.deepEqual(commit.added, []);
  assert.deepEqual(commit.removed, []);
  await Promise.all([at(from, tool, target), at(to, tool, target)]);
  return { tool, target, commit, deliveredMs: performance.now() - start };
}

function matchingResponse(page: Page, method: string, pathname: string, timeout = 30_000) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === pathname && response.request().method() === method;
  }, { timeout });
}

async function action<T>(page: Page, control: Locator, pathname: string, status = 200, method = 'POST', timeout = 30_000) {
  const [response] = await Promise.all([matchingResponse(page, method, pathname, timeout), control.click()]);
  assert.equal(response.status(), status, pathname + ' returned ' + await response.text());
  return await response.json() as T;
}

async function importBrowser(browser: Browser, engine: string, name: string,
  denied: { owner: string; kind: string; url: string }[], csp: { owner: string; directive: string; blocked: string }[]): Promise<Client> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', acceptDownloads: true,
    viewport: { width: 1440, height: 980 } });
  const report = (kind: string, url: string) => denied.push({ owner: name, kind, url });
  await context.exposeBinding('__e4sBlocked', (_from, kind: string, url: string) => { report(kind, url); });
  await context.exposeBinding('__e4sCsp', (_from, directive: string, blocked: string) => {
    csp.push({ owner: name, directive, blocked });
  });
  await context.addInitScript(expectedWss => {
    const reporter = globalThis as typeof globalThis & {
      __e4sBlocked(kind: string, url: string): Promise<void>;
      __e4sCsp(directive: string, blocked: string): Promise<void>;
    };
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: false, value: class { constructor(channel: string) {
        void reporter.__e4sBlocked('BroadcastChannel', channel);
        throw new Error('BroadcastChannel disabled in classroom qualification');
      } },
    });
    const Socket = globalThis.WebSocket;
    globalThis.WebSocket = class extends Socket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const destination = new URL(url, location.href);
        if (destination.href !== expectedWss) {
          void reporter.__e4sBlocked('WebSocket', destination.href);
          throw new Error('Socket destination refused by local-only test');
        }
        super(url, protocols);
      }
    };
    window.addEventListener('securitypolicyviolation', event => {
      void reporter.__e4sCsp(event.effectiveDirective, event.blockedURI);
    });
  }, socketUrl);
  await context.route('**/*', async route => {
    const destination = new URL(route.request().url());
    if (destination.origin === origin) return route.continue();
    report('HTTP', destination.href);
    await route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', route => {
    if (route.url() === socketUrl) { route.connectToServer(); return; }
    report('WebSocket route', route.url());
    route.close();
  });
  const page = await context.newPage();
  const client: Client = { name, context, page, engine, version: browser.version(), sockets: [], requestFailures: [],
    pageErrors: [], responseCodes: [], console: [] };
  page.on('pageerror', error => client.pageErrors.push(error.message.slice(0, 1000)));
  page.on('console', message => {
    if (client.console.length >= 100 || !['warning', 'error'].includes(message.type())) return;
    client.console.push({ type: message.type(), message: message.text().slice(0, 1000) });
  });
  page.on('requestfailed', request => client.requestFailures.push({ url: request.url(), failure: request.failure()?.errorText ?? '' }));
  page.on('response', response => {
    client.responseCodes.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  page.on('websocket', ws => {
    if (ws.url() !== socketUrl) { report('WebSocket event', ws.url()); return; }
    const wire: Wire = { incoming: 0, outgoing: 0, rooms: [], errors: [], closed: 0 };
    client.sockets.push(wire);
    ws.on('framereceived', ({ payload }) => {
      wire.incoming++;
      if (typeof payload === 'string' || payload.length <= 1) return;
      try {
        const decoder = createDecoder(payload);
        const name = readVarString(decoder);
        readVarUint(decoder);
        if (/\.kicad_(pcb|sch)$/.test(name) && !wire.rooms.includes(name)) wire.rooms.push(name);
      } catch {
        wire.errors.push('Unable to decode a binary classroom frame address');
      }
    });
    ws.on('framesent', () => wire.outgoing++);
    ws.on('socketerror', error => wire.errors.push(error));
    ws.on('close', () => wire.closed++);
  });
  return client;
}

async function login(client: Client, id: string, token: string, evidence: string) {
  const response = await client.page.goto(origin + '/workspace?project=' + id);
  assert.equal(response?.status(), 200);
  const policy = assertHeaders(await response!.allHeaders());
  assert(await client.page.evaluate(() => window.crossOriginIsolated && window.isSecureContext));
  await client.page.getByLabel('Classroom access token').fill(token);
  const request = matchingResponse(client.page, 'POST', '/api/v1/shell/session');
  await client.page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const authenticated = await request;
  assert.equal(authenticated.status(), 200);
  assert.deepEqual(await authenticated.json(), { userId: client.name });
  const session = (await client.context.cookies()).find(cookie => cookie.name === '__Host-electronics-session');
  assert(session?.httpOnly && session.secure && session.sameSite === 'Strict' && session.path === '/');
  assert.equal(await client.page.evaluate(() => document.cookie.includes('__Host-electronics-session')), false);
  await client.page.getByText(projectName, { exact: true }).waitFor();
  await writeFile(join(evidence, 'shell-' + client.name.toLowerCase() + '-headers.json'),
    JSON.stringify({ csp: policy, coop: 'same-origin', coep: 'require-corp', corp: 'same-origin',
      cookie: { hostOnly: session.name.startsWith('__Host-'), httpOnly: session.httpOnly,
        secure: session.secure, sameSite: session.sameSite } }, null, 2) + '\n');
}

async function checkedDownload(page: Page, link: Locator, evidence: string, name: string, expected?: JobFile) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), link.click()]);
  assert.equal(new URL(download.url()).origin, origin);
  assert.equal(await download.failure(), null);
  const path = join(evidence, name);
  await download.saveAs(path);
  const bytes = await readFile(path);
  assert(bytes.length > 0);
  if (expected) {
    assert.equal(bytes.length, expected.bytes);
    assert.equal(sha256(bytes), expected.sha256);
  }
  return bytes;
}

test('shell authenticates a cross-browser classroom, saves revisions, and qualifies native exports', { timeout: 650_000 }, async () => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run shell qualification in GitHub Actions');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  const { SOURCE_DIR: source, E2_CSP_EDITOR_DIR: editorDir, E2_WASM_ASSET_ROOT: wasmRoot, E2_TLS_DIR: tlsDir,
    E4S_SHELL_DIST: shellDist, E4S_EVIDENCE: evidence, DATABASE_URL: database,
    NATIVE_KICAD_APP_RUN: appRun, NATIVE_KICAD_BIN_SHA256: nativeBinarySha256 } = process.env;
  assert(source && editorDir && wasmRoot && tlsDir && shellDist && evidence && database && appRun && nativeBinarySha256,
    'The shell profile requires its pinned frontend, local HTTPS fixture, disposable PostgreSQL and verified signed KiCad');
  assert.equal(new URL(database).hostname, '127.0.0.1');
  await mkdir(evidence, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'e4-shell-e2e-'));
  const schema = 'lab_shell_' + randomBytes(8).toString('hex');
  const jwtSecret = randomBytes(48).toString('hex');
  const tenantId = randomUUID();
  const pool = new Pool({ connectionString: database, options: '-c search_path=' + schema });
  const store = new FileObjectStore(join(scratch, 'objects'));
  const browsers: Browser[] = [];
  const clients: Client[] = [];
  let lab: Awaited<ReturnType<typeof makeShellService>> | undefined;
  let projectId: string | undefined;
  const result = {
    status: 'fail', failure: null as string | null, network: { denied: [] as {owner: string; kind: string; url: string}[],
      violations: [] as {owner: string; directive: string; blocked: string}[] },
    snapshots: [] as Snapshot[], edits: [] as ({ author: string; observer: string } & Awaited<ReturnType<typeof nativeMove>>)[],
    verifiedArtifacts: {} as Record<string, { bytes: number; sha256: string }>, jobs: [] as Job[],
    browsers: [] as Omit<Client, 'context' | 'page'>[], audit: [] as unknown[], annotation: null as unknown,
    follow: null as unknown, failedWorkers: [] as unknown[],
  };
  try {
    await pool.query('CREATE SCHEMA ' + schema);
    const editor = await loadPinnedCodec(source, join(scratch, 'test-codec'));
    lab = await makeShellService({ pool, store, jwtSecret, upstreamDir: source, scratchDir: join(scratch, 'server-codec'),
      appRun, appBinarySha256: nativeBinarySha256, staticOptions: { dist: resolve(source, 'web/standalone/dist'),
        editorDir, wasmRoot, tlsDir, shellDist, compressedDir: join(scratch, 'http-compressed') } });
    assertHeaders(Object.fromEntries(Object.entries(lab.host.headers as Record<string, string>)
      .map(([name, value]) => [name.toLowerCase(), value])));
    await lab.host.listen();
    const control = lab.control;
    const identities = await Promise.all(['Student', 'Tutor'].map(async name => {
      const token: string = await control.auth.issue({ tenantId, userId: name });
      return { name, token, principal: await control.auth.verify(token) };
    }));
    const [student, tutor] = identities as [typeof identities[number], typeof identities[number]];
    const project = await control.service.createProject(student.principal, projectName, 'classroom');
    projectId = project.id;
    const baseline = await withProjectLock(pool, project.id, async db => {
      await control.service.assignRole(db, project, student.principal, tutor.name, 'tutor');
      const files = await Promise.all([samples.Schematic.filename, samples.PCB.filename, 'worker-fixture.kicad_pro']
        .map(async path => ({ path, bytes: await readFile(new URL('../../fixtures/worker/' + path, import.meta.url)) })));
      return await control.service.createSnapshot(db, project.id, student.name, { parentId: null, files }) as Snapshot;
    });
    result.snapshots.push(baseline);
    const base = '/api/v1/electronics_projects/' + project.id;
    const projectApi = '/api/v1/projects/' + project.id;
    const classroom = base + '/classroom';
    const jobsApi = projectApi + '/jobs';
    const annotationApi = projectApi + '/annotations';
    const launch = async (engine: typeof chromium | typeof firefox, name: string, token: string) => {
      const browser = await engine.launch({ headless: false, env: { ...process.env, LIBGL_ALWAYS_SOFTWARE: '1' },
        ...(engine === chromium ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } :
          { firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.disabled': false } }) });
      browsers.push(browser);
      const client = await importBrowser(browser, engine.name(), name, result.network.denied, result.network.violations);
      clients.push(client);
      await login(client, project.id, token, evidence);
      return client;
    };
    const [a, b] = await Promise.all([launch(chromium, student.name, student.token), launch(firefox, tutor.name, tutor.token)]);
    const button = (client: Client, name: string) => client.page.getByRole('button', { name, exact: true });
    for (const section of ['Schematic', 'PCB', 'BOM & Parts', 'Revisions & Diff', 'Verify & Export']) {
      await button(a, section).waitFor();
    }
    await a.page.getByRole('button', { name: 'Collapse review drawer' }).click();
    await a.page.getByRole('complementary', { name: 'Review and exports' }).waitFor({ state: 'hidden' });
    await button(a, 'Review').click();
    await a.page.getByRole('complementary', { name: 'Review and exports' }).waitFor();
    const avatars = (client: Client, name: string) => client.page.locator('[aria-label="Live collaborators"] [title="' + name + '"]');
    const expectDrive = async (client: Client, enabled: boolean) => {
      await client.page.waitForFunction(expected => {
        const box = document.querySelector('iframe');
        const save = Array.from(document.querySelectorAll('button')).find(node => node.textContent?.trim() === 'Save Revision');
        return !!box && !!save && box.inert === !expected && save.disabled === !expected;
      }, enabled);
    };
    const open = async (tool: Tool) => {
      await Promise.all([button(a, tool).click(), button(b, tool).click()]);
      const frames = await Promise.all([frameFor(a, tool), frameFor(b, tool)]);
      await Promise.all([avatars(a, 'Tutor').waitFor(), avatars(b, 'Student').waitFor()]);
      return frames;
    };
    await Promise.all([expectDrive(a, true), expectDrive(b, false)]);
    let [schA, schB] = await open('Schematic');
    const s1: Pair = [520_700, 508_000], s2: Pair = [533_400, 508_000];
    const p1: Pair = [51_800_000, 50_800_000], p2: Pair = [52_550_000, 50_800_000];
    result.edits.push({ author: a.name, observer: b.name, ...await nativeMove(schA, schB, 'Schematic', s1) });
    let [pcbA, pcbB] = await open('PCB');
    result.edits.push({ author: a.name, observer: b.name, ...await nativeMove(pcbA, pcbB, 'PCB', p1) });

    await button(a, 'Present').click();
    assert.equal(await button(a, 'Presenting').getAttribute('aria-pressed'), 'true');
    await button(b, 'Follow').click();
    assert.equal(await button(b, 'Stop following').getAttribute('aria-pressed'), 'true');
    const viewport = { cx: 114_000_000, cy: 68_000_000, hw: 25_000_000, hh: 20_000_000 };
    await pcbA.evaluate(({ cx, cy, hw, hh }) =>
      (window as ElectronWindow).Module!.kicadCollabFitViewport(cx, cy, hw, hh), viewport);
    const followed = await pcbB.waitForFunction(({ cx, cy, hw }) => {
      const actual = JSON.parse((window as ElectronWindow).Module!.kicadCollabGetViewport());
      return Math.abs(actual.cx - cx) < hw * 0.02 && Math.abs(actual.cy - cy) < hw * 0.02 ? actual : null;
    }, viewport, { timeout: 30_000 });
    result.follow = { leader: a.name, follower: b.name, target: viewport, actual: await followed.jsonValue() };
    await Promise.all([button(b, 'Stop following').click(), button(a, 'Presenting').click()]);

    async function verifySnapshot(row: Snapshot, previous: Snapshot, sch: Pair, pcb: Pair) {
      assert.equal(row.parentId, previous.id);
      assert.equal(row.generation, previous.generation + 1);
      assert.notEqual(row.manifestSha256, previous.manifestSha256);
      assert.equal(sha256(JSON.stringify(row.manifest)), row.manifestSha256);
      for (const [tool, expected] of [['Schematic', sch], ['PCB', pcb]] as const) {
        const { filename, uuid, units } = samples[tool];
        const bytes = await control.service.readSnapshotFile(project.id, row.id, filename) as Buffer;
        const metadata = row.manifest.find(file => file.path === filename);
        assert(metadata && metadata.sha256 === sha256(bytes) && metadata.bytes === bytes.length);
        const endpoints = endpointSlots(editor.fileToDoc(bytes.toString('utf8')), uuid);
        const read = endpoints.map(endpoint => endpoint.v.map(slot => 'atom' in slot ? Math.round(Number(slot.atom) * units) : NaN));
        assert.deepEqual(read, [expected, [expected[0] + Math.round(50.8 * units), expected[1]]]);
      }
      result.snapshots.push(row);
    }
    const { snapshot: rev1 } = await action<{ snapshot: Snapshot }>(a.page, button(a, 'Save Revision'), classroom + '/checkpoint', 201);
    await verifySnapshot(rev1, baseline, s1, p1);
    await a.page.getByText('Revision 1 saved', { exact: true }).waitFor();
    await b.page.getByText(/^Revision 1 ·/).waitFor();
    await b.page.getByLabel('Anchor type').selectOption('component_uuid');
    await b.page.getByLabel('Anchor reference').fill(footprint);
    await b.page.getByLabel('Comment', { exact: true }).fill(comment);
    type Review = { id: string; snapshot_id: string; target_kind: string; target_ref: string;
      created_by: string; status: string; parent_id?: string; body: string };
    const { annotation } = await action<{ annotation: Review }>(b.page, button(b, 'Pin comment'), annotationApi, 201);
    assert.deepEqual([annotation.snapshot_id, annotation.target_kind, annotation.target_ref, annotation.created_by, annotation.status],
      [rev1.id, 'component_uuid', footprint, b.name, 'open']);
    await a.page.getByLabel('Filter review annotations').fill('other-component');
    await a.page.getByText('No annotations match this view.').waitFor();
    await a.page.getByLabel('Filter review annotations').fill(footprint);
    await a.page.getByText(comment, { exact: true }).waitFor();
    await button(a, 'Reply').click();
    await a.page.getByLabel('Comment', { exact: true }).fill(reply);
    const replied = await action<{ annotation: Review }>(a.page, button(a, 'Post reply'), annotationApi, 201);
    assert.equal(replied.annotation.parent_id, annotation.id);
    assert.equal(replied.annotation.snapshot_id, rev1.id);
    await b.page.getByText(reply, { exact: true }).waitFor();
    result.annotation = { pin: annotation, reply: replied.annotation };
    await b.page.screenshot({ path: join(evidence, 'shell-pinned-review.png') });

    await action(b.page, button(b, 'Request Drive'), classroom + '/request');
    await action(a.page, button(a, 'Grant Drive'), classroom + '/grant');
    await Promise.all([expectDrive(a, false), expectDrive(b, true)]);
    [pcbA, pcbB] = await open('PCB');
    await Promise.all([at(pcbA, 'PCB', p1), at(pcbB, 'PCB', p1)]);
    result.edits.push({ author: b.name, observer: a.name, ...await nativeMove(pcbB, pcbA, 'PCB', p2) });
    [schA, schB] = await open('Schematic');
    await Promise.all([at(schA, 'Schematic', s1), at(schB, 'Schematic', s1)]);
    result.edits.push({ author: b.name, observer: a.name, ...await nativeMove(schB, schA, 'Schematic', s2) });
    await action(a.page, button(a, 'Release Drive'), classroom + '/revoke');
    await Promise.all([expectDrive(a, true), expectDrive(b, false)]);
    [schA, schB] = await open('Schematic');
    await Promise.all([at(schA, 'Schematic', s2), at(schB, 'Schematic', s2)]);
    const { snapshot: rev2 } = await action<{ snapshot: Snapshot }>(a.page, button(a, 'Save Revision'), classroom + '/checkpoint', 201);
    await verifySnapshot(rev2, rev1, s2, p2);
    await a.page.getByText('Revision 2 saved', { exact: true }).waitFor();
    await b.page.getByText(/^Revision 2 ·/).waitFor();
    await b.page.getByText(comment, { exact: true }).waitFor();
    await b.page.getByText(new RegExp('Revision 1 · component uuid · ' + footprint)).waitFor();

    const verifyJob = async (label: string, kind: string, snapshot: Snapshot) => {
      const { job } = await action<{ job: Job }>(a.page, button(a, label), jobsApi, 201, 'POST', 150_000);
      assert.equal(job.kind, kind);
      assert.equal(job.status, 'succeeded');
      assert.equal(job.snapshotId, snapshot.id);
      assert.equal(job.snapshotManifestSha256, snapshot.manifestSha256);
      assert.equal(job.toolchain, 'kicad-cli/10.0.7');
      assert.equal(job.nativeBinarySha256, nativeBinarySha256);
      assert.equal(job.sandbox.network, 'new network namespace');
      const receipt = await store.get(job.receiptSha256);
      assert.equal(sha256(receipt), job.receiptSha256);
      await writeFile(join(evidence, 'shell-' + kind + '-worker-receipt.json'), receipt);
      assert(job.files.length > 0);
      assert.equal(sha256(deterministicJson(job.files)), job.outputSha256);
      for (const file of job.files) {
        const payload = await store.get(file.sha256);
        assert.equal(payload.length, file.bytes);
        assert.equal(sha256(payload), file.sha256);
      }
      result.jobs.push(job);
      return job;
    };
    const jobFile = (job: Job, name: string) => {
      const file = job.files.find(row => row.name === name);
      assert(file, job.kind + ' did not produce ' + name);
      return file;
    };
    const download = async (link: Locator, name: string, expected?: JobFile) => {
      const bytes = await checkedDownload(a.page, link, evidence, name, expected);
      result.verifiedArtifacts[name] = { bytes: bytes.length, sha256: sha256(bytes) };
      return bytes;
    };
    await button(a, 'Revisions & Diff').click();
    await a.page.getByLabel('From', { exact: true }).selectOption({ label: 'Revision 1' });
    await a.page.getByLabel('To', { exact: true }).selectOption({ label: 'Revision 2' });
    const diff = await verifyJob('Compare revisions', 'visual_diff', rev1);
    const visibleOverlay = async (tool: 'pcb' | 'schematic') => {
      const image = a.page.getByRole('img', { name: tool + ' highlighted revision overlay', exact: true });
      await image.waitFor();
      await a.page.waitForFunction(alt => {
        const element = Array.from(document.images).find(item => item.alt === alt);
        return Boolean(element?.complete && element.naturalWidth > 0 && element.naturalHeight > 0);
      }, tool + ' highlighted revision overlay');
      const link = await image.getAttribute('src');
      assert(link?.startsWith(jobsApi + '/' + diff.jobId + '/files/'));
      const response = await a.context.request.get(origin + link);
      assert.equal(response.status(), 200);
      const bytes = await response.body();
      assert.equal(sha256(bytes), jobFile(diff, tool + '-overlay.png').sha256);
      await writeFile(join(evidence, 'shell-' + tool + '-diff.png'), bytes);
    };
    await visibleOverlay('pcb');
    await button(a, 'Schematic overlay').click();
    await visibleOverlay('schematic');
    const delta = JSON.parse((await download(a.page.getByRole('link', { name: 'Electrical delta' }),
      'shell-visual-diff.json', jobFile(diff, 'visual-diff.json'))).toString('utf8'));
    assert.equal(delta.schema, 'fabric-electronics-visual-diff/v1');
    assert.deepEqual(delta.snapshotA, { id: rev1.id, sha256: rev1.manifestSha256 });
    assert.deepEqual(delta.snapshotB, { id: rev2.id, sha256: rev2.manifestSha256 });
    assert.equal(delta.layout.tracks.modified, 1);
    assert.deepEqual(delta.schematic.changedNets, { added: [], modified: [], removed: [] });
    await a.page.screenshot({ path: join(evidence, 'shell-revision-diff.png') });

    await button(a, 'Verify & Export').click();
    for (const [name, kind] of [['Run ERC', 'erc'], ['Run DRC', 'drc']] as const) {
      const job = await verifyJob(name, kind, rev2);
      const card = a.page.locator('article').filter({ has: a.page.getByRole('heading', { name, exact: true }) });
      const bytes = await download(card.getByRole('link', { name: 'Download JSON' }), 'shell-' + kind + '.json', jobFile(job, kind + '.json'));
      assert.equal(JSON.parse(bytes.toString('utf8')).kicad_version, '10.0.7');
    }
    const mfg = await verifyJob('Build manufacturing ZIP', 'mfg_pack', rev2);
    const mfgFiles = unzipSync(await download(a.page.getByRole('link', { name: 'Release-to-Manufacturing ZIP' }),
      'shell-manufacturing.zip', jobFile(mfg, 'mfg_pack.zip')));
    assert.deepEqual(Object.keys(mfgFiles).sort(), mfg.files.filter(file => file.name !== 'mfg_pack.zip').map(file => file.name).sort());
    for (const [name, bytes] of Object.entries(mfgFiles)) assert.equal(sha256(bytes), jobFile(mfg, name).sha256);
    assert(Object.keys(mfgFiles).some(name => name.endsWith('-NPTH.drl')));
    assert(Object.keys(mfgFiles).some(name => name.endsWith('-F_Cu.gbr')));
    assert.match(Buffer.from(mfgFiles['bom.csv']!).toString(), /R1/);
    const mcad = await verifyJob('Build MCAD package', 'mcad_package', rev2);
    const mcadFiles = unzipSync(await download(a.page.getByRole('link', { name: 'ECAD–MCAD package' }), 'shell-mcad.zip'));
    assert.deepEqual(Object.keys(mcadFiles).sort(), ['board.step', 'fabric-ecad-mcad.json']);
    for (const [name, bytes] of Object.entries(mcadFiles)) assert.equal(sha256(bytes), jobFile(mcad, name).sha256);
    const manifest = mcadManifestSchema.parse(JSON.parse(Buffer.from(mcadFiles['fabric-ecad-mcad.json']!).toString('utf8')));
    assert.equal(manifest.step.sha256, sha256(mcadFiles['board.step']!));
    assert.equal(manifest.snapshotManifestSha256, rev2.manifestSha256);
    assert.match(Buffer.from(mcadFiles['board.step']!).toString(), /(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\(/);
    const nativeFiles = unzipSync(await download(a.page.getByRole('link', { name: 'Native KiCad archive' }), 'shell-native-revision.zip'));
    assert.deepEqual(Object.keys(nativeFiles).sort(), rev2.manifest.map(file => file.path).sort());
    for (const file of rev2.manifest) assert.equal(sha256(nativeFiles[file.path]!), file.sha256);
    const latest = a.page.getByRole('complementary', { name: 'Review and exports' })
      .locator('section').filter({ has: a.page.getByRole('heading', { name: 'Latest checks' }) });
    await latest.getByText('ERC', { exact: true }).waitFor();
    await latest.getByText('DRC', { exact: true }).waitFor();
    await latest.getByText('DFM', { exact: true }).waitFor();
    assert.equal(await latest.getByText('Pending', { exact: true }).count(), 0);
    await a.page.screenshot({ path: join(evidence, 'shell-verified-exports.png') });

    const { rows } = await pool.query<{ actor: string; kind: string; details: { snapshotId?: string } }>(
      'SELECT actor_id AS actor, kind, details FROM collaboration_audit_log WHERE project_id=$1 ORDER BY id', [project.id]);
    result.audit = rows;
    assert.deepEqual(rows.filter(row => row.kind.startsWith('drive.')).map(row => [row.actor, row.kind]), [
      [b.name, 'drive.requested'], [a.name, 'drive.granted'], [a.name, 'drive.revoked'],
    ]);
    assert.deepEqual(rows.filter(row => row.kind === 'classroom.checkpoint').map(row => row.details.snapshotId), [rev1.id, rev2.id]);
    assert(rows.some(row => row.actor === b.name && row.kind === 'annotation.created' && row.details.snapshotId === rev1.id));
    assert(rows.some(row => row.actor === a.name && row.kind === 'annotation.replied' && row.details.snapshotId === rev1.id));
    for (const client of clients) {
      for (const tool of Object.values(samples)) {
        const room = [tenantId, project.id, tool.filename].join(':');
        assert(client.sockets.some(wire => wire.rooms.includes(room) && wire.incoming > 1 && wire.outgoing > 1 && !wire.errors.length),
          client.name + ' has no measured Hocuspocus socket traffic for ' + tool.filename);
      }
      assert.deepEqual(client.pageErrors, [], client.name + ' emitted an uncaught page exception');
      assert(client.responseCodes.some(row => row.path === wasmRoot + '/kicad_editor.wasm' && row.status === 200));
    }
    assert.deepEqual(result.network.denied, [], 'Browser initiated an external or BroadcastChannel request');
    assert.deepEqual(result.network.violations, [], 'Browser hit a CSP violation');
    result.status = 'pass';
  } catch (error) {
    result.failure = error instanceof Error ? error.stack ?? error.message : String(error);
    if (projectId) {
      const failures = await pool.query(
        'SELECT j.kind,j.receipt_sha256,j.receipt FROM verification_jobs j JOIN project_snapshots s ON s.id=j.snapshot_id ' +
        "WHERE s.project_id=$1 AND j.status='failed' ORDER BY j.created_at", [projectId]).catch(() => undefined);
      result.failedWorkers = failures?.rows ?? [];
    }
    throw error;
  } finally {
    result.browsers = clients.map(({ context: _context, page: _page, ...browserReceipt }) => browserReceipt);
    for (const browser of browsers) await browser.close().catch(() => undefined);
    if (lab) await lab.close().catch(() => undefined);
    await pool.end();
    await writeFile(join(evidence, 'shell-workspace.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(join(evidence, '03_shell_ui.md'), [
      '# Authenticated shell, review, and native exports', '', '**' + result.status.toUpperCase() + '**', '',
      'The test used headed Chromium and Firefox with separate authenticated contexts and a loopback HTTPS and Hocuspocus gateway.',
      'Native editor commits were checked by UUID in both browser engines. Revision hashes and exported files were recomputed from their stored bytes.', '',
      ...result.snapshots.map(snapshot => '- Generation ' + snapshot.generation + ' manifest SHA-256 `' + snapshot.manifestSha256 + '`'),
      ...result.jobs.map(job => '- ' + job.kind + ' worker receipt SHA-256 `' + job.receiptSha256 + '`'),
      '- Blocked external or BroadcastChannel requests observed in the contexts ' + result.network.denied.length,
      '- CSP violations observed in the contexts ' + result.network.violations.length,
      ...(result.failure ? ['', 'The run stopped at the following error.', '', '```text', result.failure, '```'] : []), '',
    ].join('\n'));
  }
});
