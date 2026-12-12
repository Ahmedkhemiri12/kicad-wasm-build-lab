import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { Pool } from 'pg';
import { chromium, firefox, type Page } from 'playwright';
import * as Y from 'yjs';
import { createControlPlane, FileObjectStore, JwtAuthority, migrate, sha256, type Snapshot } from '../../src/control/index.js';
import { attachGateway, migrateClassroom } from '../../src/gateway/index.js';
import { itemPosition } from './browser.js';
import { makeFixtureCodec } from './pinned-codec.js';

const board = 'gate-c.kicad_pcb';
const schematic = 'gate-c.kicad_sch';
const fixtures = [
  { path: board, id: 'c1111111-1111-4111-8111-111111111111' },
  { path: schematic, id: 'c2222222-2222-4222-8222-222222222222' },
];
type Audit = { id: string; actorId: string; kind: string; details: { syncType?: number; path?: string } };
type Drive = { studentId: string; pendingTutorId: string | null; activeTutorId: string | null; epoch: string };

async function until<T>(message: string, callback: () => Promise<T | undefined>): Promise<T> {
  const limit = Date.now() + 15_000;
  do {
    const result = await callback();
    if (result !== undefined) return result;
    await pause(100);
  } while (Date.now() < limit);
  throw new Error(message);
}

test('signed classroom sessions, persisted native Yjs and exclusive drive', { timeout: 180_000 }, async t => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run the classroom qualification on GitHub Actions');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a hosted CI runner');
  const source = process.env.SOURCE_DIR;
  const database = process.env.DATABASE_URL;
  const receipts = process.env.E3_RECEIPTS_DIR;
  assert(source && database && receipts);
  await mkdir(receipts, { recursive: true });

  const pool = new Pool({ connectionString: database });
  const result = {
    status: 'fail',
    externalAttempts: [] as string[],
    websocket: [] as {actor: string; engine: string; address: string; sent: number; received: number}[],
    sessions: [] as {actor: string; path: string; scope: string | undefined}[],
    authorization: [] as {check: string; status: number | string; evidence?: unknown}[],
    operations: [] as {actor: string; path: string; state: [number, number]}[],
    verification: { audit: [] as Audit[], checkpoint: null as Snapshot | null, manifest: [] as unknown[] },
    browserVersions: {} as Record<string, string>,
    failure: null as string | null,
  };
  t.after(async () => {
    const report = [
      '# Gate E3 classroom gateway',
      '',
      '**' + result.status.toUpperCase() + '**',
      '',
      'Browser builds observed in CI — ' + JSON.stringify(result.browserVersions),
      '',
      '| Authorization or persistence check | Observed result |',
      '| --- | --- |',
      ...result.authorization.map(row => '| ' + row.check + ' | ' + row.status + ' |'),
      '',
      'The probe exercises the native KiCad file mapping from the pinned public codec.',
      'WebSocket frames observed during the probe — ' + result.websocket.length + ' connections.',
      '',
      'Authorized native edits observed by peers and PostgreSQL',
      '',
      ...result.operations.map(row => '- ' + row.actor + ' in ' + row.path + ' reached ' + row.state.join(', ') + ' mm.'),
      '',
      'Immutable audit records read from the owner-only API — ' + result.verification.audit.length,
      '',
      'External requests observed — ' + result.externalAttempts.length,
      '',
      'Full evidence is in e3-classroom.json. Native checkpoint bytes, when produced, are in e3-native-checkpoint/.',
      '',
    ];
    if (result.verification.checkpoint) {
      const checkpoint = result.verification.checkpoint;
      report.push('Snapshot ' + checkpoint.id + ' advanced to generation ' + checkpoint.generation + '.',
        'The file manifest SHA-256 is ' + checkpoint.manifestSha256 + '.', '');
    }
    if (result.failure) report.push('The qualification stopped with this assertion or runtime error.', '', '```text', result.failure, '```', '');
    await Promise.all([
      writeFile(resolve(receipts, 'e3-classroom.json'), JSON.stringify(result, null, 2) + '\n'),
      writeFile(resolve(receipts, '03_collab_tutor.md'), report.join('\n')),
    ]);
  });
  t.after(() => pool.end());
  try {
    await migrate(pool);
    await migrateClassroom(pool);
    const scratch = await mkdtemp(resolve(process.cwd(), '.e3-ci-'));
    const { codec, fileToDoc, yToDoc, browserJs } = await makeFixtureCodec(source, scratch);
    const store = new FileObjectStore(resolve(scratch, 'objects'));
    const auth = new JwtAuthority({ pool, secret: randomBytes(32) });
    const control = createControlPlane({ pool, store, auth, onError(error) { t.diagnostic(String(error)); } });

    let gateway: ReturnType<typeof attachGateway>;
    let origin: string;
    const server = createServer(async (req, res) => {
      try {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' " +
          origin.replace('http:', 'ws:') + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
        if (req.url === '/') {
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end('<!doctype html><meta charset="utf-8"><title>Classroom Gate E3</title><script type="module" src="/client.js"></script>');
        } else if (req.url === '/client.js') {
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.end(browserJs);
        } else if (req.url === '/favicon.ico') {
          res.writeHead(204).end();
        } else if (!(await gateway.handler(req, res))) {
          await control.handler(req, res);
        }
      } catch (error) {
        t.diagnostic('Unexpected classroom fixture request error: ' + String(error));
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    origin = 'http://127.0.0.1:' + address.port;
    gateway = attachGateway(server, { origin, pool, auth, service: control.service, codec });
    t.after(async () => {
      await gateway.close();
      server.closeAllConnections();
      await new Promise<void>((complete, fail) => server.close(error => error ? fail(error) : complete()));
    });

    const tenantId = randomUUID();
    const actors = { student: 'student', viewer: 'viewer', tutor: 'tutor', other: 'other-tenant' } as const;
    const tokens = {
      student: await auth.issue({ tenantId, userId: actors.student }),
      viewer: await auth.issue({ tenantId, userId: actors.viewer }),
      tutor: await auth.issue({ tenantId, userId: actors.tutor }),
      other: await auth.issue({ tenantId: randomUUID(), userId: actors.other }),
    };
    type Actor = keyof typeof actors;
    const prefix = '/api/v1/electronics_projects';
    const api = async (label: Actor, path: string, body?: unknown, expected = 200) => {
      const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + tokens[label], ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
      });
      const value = await response.json();
      assert.equal(response.status, expected, label + ' ' + path + ' returned ' + JSON.stringify(value));
      return value;
    };
    const { project } = await api('student', prefix, { name: 'E3 synthetic student project', visibility: 'classroom' }, 201);
    const projectPath = prefix + '/' + project.id;
    const classroom = projectPath + '/classroom';
    await api('student', projectPath + '/members', { userId: actors.viewer, role: 'viewer' });
    await api('student', projectPath + '/members', { userId: actors.tutor, role: 'tutor' });
    const files = await Promise.all([...fixtures.map(file => file.path), 'gate-c.kicad_pro'].map(async path => {
      const bytes = await readFile(new URL('../../../fixtures/e05/c/' + path, import.meta.url));
      return { path, base64: bytes.toString('base64') };
    }));
    const baseline = (await api('student', projectPath + '/snapshots', { parentId: null, files }, 201)).snapshot as Snapshot;
    const driveDefault = await api('student', classroom);
    assert.equal(driveDefault.drive.studentId, actors.student);
    assert.equal(driveDefault.canDrive, true);
    assert.equal((await api('tutor', classroom)).canDrive, false);

    const chrome = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-component-update'] });
    t.after(() => chrome.close());
    const ff = await firefox.launch({ headless: true });
    t.after(() => ff.close());
    result.browserVersions = { chromium: chrome.version(), firefox: ff.version() };
    const expectedSocket = origin.replace('http:', 'ws:') + gateway.endpoint;
    const watch = async (actor: Actor, engine: string) => {
      const context = await (engine === 'firefox' ? ff : chrome).newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        result.externalAttempts.push(route.request().url());
        return route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      page.on('websocket', ws => {
        if (ws.url() !== expectedSocket) result.externalAttempts.push(ws.url());
        const row = { actor, engine, address: ws.url(), sent: 0, received: 0 };
        result.websocket.push(row);
        ws.on('framesent', () => row.sent++);
        ws.on('framereceived', () => row.received++);
      });
      assert.equal((await page.goto(origin))?.status(), 200);
      await page.waitForFunction(() => !!window.e3Gate);
      return page;
    };
    const student = await watch('student', 'chromium');
    const tutor = await watch('tutor', 'firefox');
    const viewer = await watch('viewer', 'chromium');
    const roomName = (path: string) => [tenantId, project.id, path].join(':');
    const wsOpen = (page: Page, actor: Actor, room: string) =>
      page.evaluate(input => window.e3Gate.open(input), { room, url: expectedSocket, token: tokens[actor] });
    const actorsByPage = { student, tutor, viewer };
    const snapshotPoint = (path: string, id: string) => {
      const raw = files.find(file => file.path === path)!;
      return itemPosition(fileToDoc(Buffer.from(raw.base64, 'base64').toString('utf8')), id);
    };
    const frame = (page: Page, path: string, id: string) =>
      page.evaluate(({ room, id }) => window.e3Gate.position(room, id), {room: roomName(path), id});
    const status = (page: Page, path: string) =>
      page.evaluate(room => window.e3Gate.status(room), roomName(path));
    const buildMove = (page: Page, path: string, id: string, dx: number) =>
      page.evaluate(({ room, id, dx }) => window.e3Gate.move(room, id, dx), {room: roomName(path), id, dx});
    const docs = async (path: string, id: string): Promise<[number, number]> => {
      const row = await pool.query<{state: Buffer}>(
        'SELECT state FROM classroom_documents WHERE project_id = $1 AND path = $2', [project.id, path],
      );
      assert.equal(row.rowCount, 1, 'Expected one durable Y.Doc');
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, row.rows[0]!.state);
        return itemPosition(yToDoc(doc), id);
      } finally {
        doc.destroy();
      }
    };
    const audit = async () => (await api('student', projectPath + '/audit')).events as Audit[];

    const outsider = await watch('other', 'firefox');
    const rejectedRoom = roomName(board);
    await wsOpen(outsider, 'other', rejectedRoom);
    const handshakeDenied = await until('Cross-tenant WebSocket handshake never reported denial', async () => {
      const info = await status(outsider, board);
      return info.authDenied ? info : undefined;
    });
    assert.equal(handshakeDenied.authentications, 0);
    result.authorization.push({check: 'cross-tenant signed WebSocket rejected', status: handshakeDenied.authDenied!});
    await outsider.close();
    for (const { path, id } of fixtures) {
      for (const [label, page] of Object.entries(actorsByPage) as Array<['student' | 'tutor' | 'viewer', Page]>) {
        await wsOpen(page, label, roomName(path));
        const ready = await until(label + ' failed opening ' + path, async () => {
          const info = await status(page, path);
          if (info.authDenied) throw new Error('Unexpected auth refusal for ' + label + ' in ' + path);
          return info.synced && await frame(page, path, id) ? info : undefined;
        });
        assert.equal(ready.authentications, 1);
        assert.deepEqual(await frame(page, path, id), snapshotPoint(path, id));
        result.sessions.push({actor: label, path, scope: ready.authorizedScope});
      }
    }

    async function peerPosition(path: string, id: string, expected: [number, number], browsers: Page[]) {
      try {
        for (const page of browsers) {
          await until('Native edit failed to converge in ' + path, async () => {
            const actual = await frame(page, path, id);
            return actual && actual[0] === expected[0] && actual[1] === expected[1] ? actual : undefined;
          });
        }
        assert.deepEqual(await docs(path, id), expected, 'PostgreSQL Y.Doc differs from peers');
      } catch (error) {
        const observed = await Promise.all(browsers.map(async page => ({
          state: await frame(page, path, id), status: await status(page, path),
        })));
        throw new Error('Convergence failed in ' + path + ' with ' + JSON.stringify({
          expected, observed, durableState: await docs(path, id),
        }), { cause: error });
      }
    }

    const expected = new Map<string, [number, number]>();
    for (const { path, id } of fixtures) {
      const next = await buildMove(student, path, id, 1);
      await peerPosition(path, id, next, [student, tutor, viewer]);
      expected.set(path, next);
      result.operations.push({ actor: 'student', path, state: next });
    }
    const beforeViewer = expected.get(board)!;
    const boardId = fixtures[0]!.id;
    const rejectedViewer = await buildMove(viewer, board, boardId, 17);
    assert.notDeepEqual(rejectedViewer, beforeViewer, 'Test must submit a genuine client edit');
    const viewerDenied = await until('Viewer write denial missing from immutable audit', async () =>
      (await audit()).find(event => event.kind === 'classroom.write_denied' && event.actorId === actors.viewer &&
        event.details.path === board && event.details.syncType === 2));
    await peerPosition(board, boardId, beforeViewer, [student, tutor]);
    result.authorization.push({ check: 'viewer update denied with peer and durable state unchanged', status: 'denied', evidence: viewerDenied });

    await api('viewer', classroom + '/request', {}, 403);
    result.authorization.push({check: 'viewer drive request rejected', status: 403});
    const requested = (await api('tutor', classroom + '/request', {})).drive as Drive;
    assert.equal(requested.pendingTutorId, actors.tutor);
    await api('tutor', classroom + '/grant', { tutorId: actors.tutor, epoch: requested.epoch }, 403);
    result.authorization.push({check: 'tutor self-grant rejected', status: 403});
    const grant = (await api('student', classroom + '/grant', { tutorId: actors.tutor, epoch: requested.epoch })).drive as Drive;
    assert.equal(grant.activeTutorId, actors.tutor);
    assert.equal((await api('student', classroom)).canDrive, false);
    assert.equal((await api('tutor', classroom)).canDrive, true);

    for (const { path, id } of fixtures) {
      const next = await buildMove(tutor, path, id, 2);
      await peerPosition(path, id, next, path === board ? [student, tutor] : [student, tutor, viewer]);
      assert.equal((await status(tutor, path)).authentications, 1, 'Grant must take effect on the existing authenticated socket');
      expected.set(path, next);
      result.operations.push({ actor: 'tutor', path, state: next });
    }

    const revoked = (await api('student', classroom + '/revoke', { tutorId: actors.tutor, epoch: grant.epoch })).drive as Drive;
    assert.equal(revoked.activeTutorId, null);
    assert.equal((await api('student', classroom)).canDrive, true);
    assert.equal((await api('tutor', classroom)).canDrive, false);
    const schematicId = fixtures[1]!.id;
    const tutorRejected = await buildMove(tutor, schematic, schematicId, 29);
    assert.notDeepEqual(tutorRejected, expected.get(schematic));
    const tutorDenied = await until('Revoked tutor update refusal missing from immutable audit', async () =>
      (await audit()).find(event => event.kind === 'classroom.write_denied' && event.actorId === actors.tutor &&
        event.details.path === schematic && event.details.syncType === 2));
    assert.equal((await status(tutor, schematic)).authentications, 1, 'Revocation must take effect on the existing authenticated socket');
    await peerPosition(schematic, schematicId, expected.get(schematic)!, [student, viewer]);
    result.authorization.push({ check: 'revoked tutor update denied without reconnect', status: 'denied', evidence: tutorDenied });

    await tutor.evaluate(room => window.e3Gate.syncAgain(room), roomName(schematic));
    const syncDenied = await until('Revoked tutor SyncStep2 denial missing from immutable audit', async () =>
      (await audit()).find(event => event.kind === 'classroom.write_denied' && event.actorId === actors.tutor &&
        event.details.path === schematic && event.details.syncType === 1));
    await peerPosition(schematic, schematicId, expected.get(schematic)!, [student, viewer]);
    result.authorization.push({ check: 'revoked tutor state-vector response denied', status: 'denied', evidence: syncDenied });
    await api('tutor', classroom + '/checkpoint', { parentId: baseline.id }, 403);
    result.authorization.push({check: 'revoked tutor checkpoint rejected', status: 403});

    // Competing saves with the same parent get one generation even when WebSocket
    // state from both files is checkpointed together.
    const save = () => fetch(origin + classroom + '/checkpoint', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.student },
      body: JSON.stringify({ parentId: baseline.id }), redirect: 'error',
    });
    const saves = await Promise.all([save(), save()]);
    assert.deepEqual(saves.map(response => response.status).sort(), [201, 409]);
    result.authorization.push({check: 'competing cross-file checkpoints with the same parent', status: '201 accepted, 409 stale parent'});
    const accepted = saves.find(response => response.status === 201)!;
    const { snapshot } = await accepted.json() as {snapshot: Snapshot};
    assert.equal(snapshot.parentId, baseline.id);
    assert.equal(snapshot.generation, baseline.generation + 1);
    assert.equal(sha256(JSON.stringify(snapshot.manifest)), snapshot.manifestSha256);
    assert.equal((await api('viewer', projectPath)).head.id, snapshot.id);
    result.verification.checkpoint = snapshot;
    const snapshotFiles = resolve(receipts, 'e3-native-checkpoint');
    await mkdir(snapshotFiles, { recursive: true });
    for (const file of snapshot.manifest) {
      const response = await fetch(origin + projectPath + '/snapshots/' + snapshot.id + '/files/' + encodeURIComponent(file.path), {
        headers: { authorization: 'Bearer ' + tokens.viewer }, redirect: 'error',
      });
      assert.equal(response.status, 200);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.byteLength, file.bytes);
      assert.equal(sha256(bytes), file.sha256);
      const fixture = fixtures.find(candidate => candidate.path === file.path);
      if (fixture) {
        const observed = itemPosition(fileToDoc(bytes.toString('utf8')), fixture.id);
        assert.deepEqual(observed, expected.get(file.path));
        result.verification.manifest.push({...file, nativePosition: observed});
      } else {
        const original = baseline.manifest.find(row => row.path === file.path)!;
        assert.equal(file.sha256, original.sha256);
        result.verification.manifest.push(file);
      }
      await writeFile(resolve(snapshotFiles, file.path), bytes);
    }
    const events = await audit();
    const required = ['drive.requested', 'drive.granted', 'drive.revoked', 'classroom.checkpoint'];
    assert.deepEqual(events.filter(event => required.includes(event.kind)).map(event => event.kind), required);
    assert.equal(events.filter(event => event.kind === 'snapshot.created').length, 2);
    result.verification.audit = events;
    assert.deepEqual(result.externalAttempts, []);
    assert(result.websocket.some(row => row.engine === 'firefox' && row.sent > 3 && row.received > 3));
    assert(result.websocket.some(row => row.engine === 'chromium' && row.sent > 3 && row.received > 3));
    result.status = 'pass';
    t.diagnostic('E3_RESULT ' + JSON.stringify({
      status: result.status, browsers: result.browserVersions, sessions: result.sessions,
      authorization: result.authorization, operations: result.operations,
      checkpoint: snapshot, externalAttempts: result.externalAttempts,
    }));
  } catch (error) {
    result.failure = error instanceof Error ? error.stack ?? error.message : String(error);
    t.diagnostic('E3_RESULT ' + JSON.stringify(result));
    throw error;
  }
});
