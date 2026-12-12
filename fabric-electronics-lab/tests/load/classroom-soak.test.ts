import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MessageType } from '@hocuspocus/provider';
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from 'lib0/encoding';
import { Pool } from 'pg';
import { writeUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { JwtAuthority, sha256, type ManifestFile, type Snapshot } from '../../src/control/index.js';
import { itemPosition } from '../gateway/browser.js';
import { loadClientCodec, openClient, position, translated, type Actor, type LoadClient, type Viewport } from './clients.js';

const board = 'gate-c.kicad_pcb';
const track = 'c1111111-1111-4111-8111-111111111111';
const offsetPerEdit = 0.0625;
const editsPerDriver = 12;
const handoverCount = 4;
const cadenceMs = 625;
const minimumSoakMs = 60_000;
const awarenessCadenceMs = 500;
const clientCount = 15;
type Point = [number, number];
type Audit = { id: string; actorId: string; kind: string; details: { syncType?: number; path?: string } };
type Drive = { studentId: string; pendingTutorId: string | null; activeTutorId: string | null; epoch: string };
type Metrics = {
  type: 'metrics';
  elapsedMs: number;
  sampleIntervalMs: number;
  samples: number;
  peakCpuPercentOfOneCore: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  peakRssBytes: number;
  peakOpenWebSockets: number;
};
type Edit = { number: number; actor: string; target: Point; ackMs: number; peerDeliveriesMs: Record<string, number>; online: number };

async function until<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, maxMs = 10_000): Promise<T> {
  const end = performance.now() + maxMs;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await pause(15);
  } while (performance.now() < end);
  throw new Error(label);
}

const same = (left: Point | undefined, right: Point) => left?.[0] === right[0] && left?.[1] === right[1];

function latency(values: number[]) {
  assert(values.length > 0);
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    count: values.length,
    medianMs: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
  };
}

test('15 authenticated classroom clients converge after drive transfers and socket loss', { timeout: 240_000 }, async t => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run the classroom load test on GitHub Actions');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a hosted CI runner');
  const source = process.env.SOURCE_DIR;
  const database = process.env.DATABASE_URL;
  const receipts = process.env.E4_SHELL_RECEIPTS_DIR ?? process.env.E4S_RECEIPTS_DIR;
  assert(source && database && receipts, 'Set SOURCE_DIR, DATABASE_URL and E4_SHELL_RECEIPTS_DIR');
  assert.equal(new URL(database).hostname, '127.0.0.1', 'Use the disposable loopback PostgreSQL service');
  await mkdir(receipts, { recursive: true });

  const result = {
    qualification: 'E4_Shell-classroom-load',
    status: 'fail',
    participants: [] as { name: string; role: Actor['role']; authentications?: number; framesReceived?: number;
      awarenessFramesSent?: number; awarenessFramesReceived?: number }[],
    workload: { acknowledgedEdits: 0, lostAcknowledgedEdits: null as number | null,
      unauthorizedWritesAccepted: null as number | null, presenceTicks: 0, presencePublications: 0, cursorDeliveries: 0,
      driveGrants: 0, driveReleases: 0, minimumSoakMs, awarenessCadenceMs, editCadenceMs: cadenceMs,
      awarenessFramesSent: 0, awarenessFramesReceived: 0, awarenessFramesBudget: 0 },
    edits: [] as Edit[],
    negative: [] as { actor: string; phase: string; accepted: boolean; attemptedX: number }[],
    externalRequests: 0,
    broadcastChannelCalls: 0,
    disconnects: [] as { actor: string; offlineWhileEditsAcknowledged: number; restoredX: number }[],
    follows: [] as { leader: string; deliveries: number; rect: Viewport }[],
    timing: null as { peerDeliveryAt15: ReturnType<typeof latency>; persistedAckAt15: ReturnType<typeof latency> } | null,
    server: null as Metrics | null,
    final: null as { snapshotId: string; expectedTrackX: number; actualTrackX: number; manifestSha256: string;
      clientManifestSha256: Record<string, string>; auditEvents: number; deniedWriteAuditEvents: number } | null,
    failure: null as string | null,
  };
  const clients: LoadClient[] = [];
  const scratch = await mkdtemp(join(tmpdir(), 'e4-shell-classroom-'));
  const schema = 'lab_load_' + randomBytes(8).toString('hex');
  const tenantId = randomUUID();
  const signingSecret = randomBytes(32).toString('hex');
  const inspector = new Pool({ connectionString: database, options: '-c search_path=' + schema });
  const auth = new JwtAuthority({ pool: inspector, secret: signingSecret });
  const server = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./measurement-server.ts', import.meta.url))], {
    env: { ...process.env, E4_SHELL_LOAD_SCRATCH: scratch, E4_SHELL_LOAD_SECRET: signingSecret, E4_SHELL_LOAD_SCHEMA: schema },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const serverLog: Buffer[] = [];
  const messages: unknown[] = [];
  let serverError: Error | undefined;
  server.on('message', value => messages.push(value));
  server.on('error', error => { serverError = error; });
  server.stdout?.on('data', (value: Buffer) => serverLog.push(value));
  server.stderr?.on('data', (value: Buffer) => serverLog.push(value));

  const message = <T>(type: string) => until('Missing classroom server IPC response ' + type, () => {
    if (serverError) throw serverError;
    const value = messages.find(value => typeof value === 'object' && value !== null &&
      (value as { type?: string }).type === type);
    if (value) return value as T;
    if (server.exitCode !== null) throw new Error('Classroom process exited with ' + server.exitCode);
    return undefined;
  }, 30_000);
  let awarenessTimer: NodeJS.Timeout | undefined;
  function recordParticipants() {
    result.participants = clients.map(({ actor, authentications, framesReceived, awarenessFramesSent, awarenessFramesReceived }) => ({
      name: actor.name, role: actor.role, authentications, framesReceived, awarenessFramesSent, awarenessFramesReceived,
    }));
    result.workload.awarenessFramesSent = clients.reduce((sum, client) => sum + client.awarenessFramesSent, 0);
    result.workload.awarenessFramesReceived = clients.reduce((sum, client) => sum + client.awarenessFramesReceived, 0);
    // Spare budget covers initial color claims, reconnects, and native
    // awareness heartbeats as well as schedulers combining cursor publishes.
    result.workload.awarenessFramesBudget = result.workload.presencePublications * 2 + clientCount * 24;
  }
  const broadcastChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    value: class {
      constructor() {
        result.broadcastChannelCalls++;
        throw new Error('BroadcastChannel is not allowed in the WebSocket qualification');
      }
    },
  });
  t.after(() => {
    if (broadcastChannel) Object.defineProperty(globalThis, 'BroadcastChannel', broadcastChannel);
    else Reflect.deleteProperty(globalThis, 'BroadcastChannel');
  });

  try {
    const { origin, endpoint } = await message<{ origin: string; endpoint: string }>('ready');
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    assert.equal(endpoint, '/api/v1/classroom/ws');
    const native = await loadClientCodec(source, scratch);
    const actors: Actor[] = await Promise.all([
      { name: 'student-01', role: 'owner' as const },
      ...Array.from({ length: 13 }, (_, index) => ({
        name: 'student-' + String(index + 2).padStart(2, '0'), role: 'viewer' as const,
      })),
      { name: 'tutor', role: 'tutor' as const },
    ].map(async actor => ({ ...actor, token: await auth.issue({ tenantId, userId: actor.name }) })));
    result.participants = actors.map(({ name, role }) => ({ name, role }));

    const api = async <T>(actor: Actor, path: string, body?: unknown, expected = 200): Promise<T> => {
      const url = new URL(path, origin);
      if (url.origin !== origin) {
        result.externalRequests++;
        throw new Error('Classroom API received a non-loopback target');
      }
      const response = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + actor.token,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const value = await response.json();
      assert.equal(response.status, expected, actor.name + ' ' + path + ' returned ' + JSON.stringify(value));
      return value as T;
    };
    const student = actors[0]!;
    const tutor = actors.at(-1)!;
    const prefix = '/api/v1/electronics_projects';
    const { project } = await api<{ project: { id: string } }>(student, prefix,
      { name: 'Synthetic 15-client classroom', visibility: 'classroom' }, 201);
    const projectPath = prefix + '/' + project.id;
    const classroom = projectPath + '/classroom';
    await Promise.all(actors.slice(1).map(actor =>
      api(student, projectPath + '/members', { userId: actor.name, role: actor.role })));
    const files = await Promise.all([board, 'gate-c.kicad_sch', 'gate-c.kicad_pro'].map(async path => {
      const bytes = await readFile(new URL('../../../fixtures/e05/c/' + path, import.meta.url));
      return { path, base64: bytes.toString('base64') };
    }));
    const baseline = (await api<{ snapshot: Snapshot }>(student, projectPath + '/snapshots',
      { parentId: null, files }, 201)).snapshot;
    const initial = itemPosition(native.fileToDoc(Buffer.from(files[0]!.base64, 'base64').toString('utf8')), track);
    let expected: Point = initial;
    const room = [tenantId, project.id, board].join(':');
    clients.push(...actors.map(actor => openClient(actor, room, origin, endpoint, native.editor)));
    const ownerClient = clients[0]!;
    const tutorClient = clients.at(-1)!;
    const online = () => clients.filter(client => client.transport.status === 'connected' && client.provider.isAuthenticated);
    const peerNames = (client: LoadClient) => client.presence.peers().map(peer => peer.user.id).sort();
    const expectedNames = (client: LoadClient) => online().map(peer => peer.actor.name)
      .filter(name => name !== client.actor.name).sort();
    const allObservers = () => online().every(client =>
      JSON.stringify(peerNames(client)) === JSON.stringify(expectedNames(client)));

    const ready = (client: LoadClient, authCount: number, target: Point) =>
      until(client.actor.name + ' did not authenticate and converge to ' + target.join(', '), () => {
        if (client.authFailure) throw new Error(client.actor.name + ' rejected at handshake: ' + client.authFailure);
        return client.authentications === authCount && client.provider.synced && !client.provider.hasUnsyncedChanges &&
          same(position(native.editor, client.doc, track), target) ? true : undefined;
      }, 15_000);
    await Promise.all(clients.map(client => client.connect()));
    await Promise.all(clients.map(client => ready(client, 1, initial)));
    assert.equal(online().length, clientCount);
    assert.equal(new Set(clients.map(client => client.doc.clientID)).size, clientCount);
    assert.equal(new Set(clients.map(client => client.transport.webSocket)).size, clientCount);
    await until('All 15 authenticated actors must appear in all pinned editor rosters', () =>
      allObservers() ? true : undefined);
    for (const client of clients) {
      const self = client.actor.role === 'owner';
      assert.equal(client.provider.authorizedScope, self ? 'read-write' : 'readonly');
    }

    const readDurable = async (): Promise<{ sha256: string; position: Point }> => {
      const query = await inspector.query<{ state: Buffer }>(
        'SELECT state FROM classroom_documents WHERE project_id=$1 AND path=$2', [project.id, board]);
      const row = query.rows[0];
      assert(row && query.rowCount === 1, 'Expected one durable classroom document');
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, row.state);
        const point = position(native.editor, doc, track);
        assert(point);
        return { sha256: sha256(native.codec.nativeFile(board, doc)), position: point };
      } finally {
        doc.destroy();
      }
    };
    const allAt = (target: Point) => assert(online().every(client => same(position(native.editor, client.doc, track), target)),
      'All authenticated peers must hold the expected board geometry');

    const ack = (client: LoadClient, count: number) => until(client.actor.name + ' never received a wire SyncStatus', () =>
      client.acknowledgements[count]);
    type RunningEdit = { x: number; y: number; start: number; sender: LoadClient; deliveries: Map<string, number> };
    let pending: RunningEdit | undefined;
    for (const client of clients) {
      client.doc.on('update', () => {
        const job = pending;
        if (!job || client === job.sender || job.deliveries.has(client.actor.name)) return;
        const observedAt = performance.now();
        const point = position(native.editor, client.doc, track);
        if (same(point, [job.x, job.y])) job.deliveries.set(client.actor.name, observedAt - job.start);
      });
    }

    async function move(driver: LoadClient) {
      const connected = online();
      assert(connected.includes(driver), 'Only a connected drive holder can edit');
      const target: Point = [expected[0] + offsetPerEdit, expected[1]];
      const before = driver.acknowledgements.length;
      const edit: RunningEdit = { x: target[0], y: target[1], start: performance.now(), sender: driver, deliveries: new Map() };
      pending = edit;
      try {
        translated(native.editor, driver.doc, track, offsetPerEdit);
        const receipt = await ack(driver, before);
        assert(receipt.accepted, 'Authorized sequenced native edit refused by the server');
        await until('Authenticated peers did not receive acknowledged native edit ' + (result.edits.length + 1), () =>
          connected.every(peer => peer === driver || edit.deliveries.has(peer.actor.name)) ? true : undefined);
        allAt(target);
        expected = target;
        result.edits.push({ number: result.edits.length + 1, actor: driver.actor.name, target,
          ackMs: receipt.at - edit.start, peerDeliveriesMs: Object.fromEntries(edit.deliveries),
          online: connected.length });
        result.workload.acknowledgedEdits++;
      } finally {
        pending = undefined;
      }
    }

    // Send a normal document update from a denied role, with the authorized client doc left clean.
    async function refused(client: LoadClient, phase: string, offset: number) {
      const scratchDoc = new Y.Doc();
      const before = client.acknowledgements.length;
      const eligible = client.transport.webSocket;
      assert(eligible && eligible.readyState === 1);
      const attempted: Point = [expected[0] + offset, expected[1]];
      try {
        Y.applyUpdate(scratchDoc, Y.encodeStateAsUpdate(client.doc));
        const data = translated(native.editor, scratchDoc, track, offset);
        assert(same(position(native.editor, scratchDoc, track), attempted));
        const packet = createEncoder();
        writeVarString(packet, room);
        writeVarUint(packet, MessageType.Sync);
        writeUpdate(packet, data);
        eligible.send(toUint8Array(packet));
      } finally {
        scratchDoc.destroy();
      }
      const receipt = await ack(client, before);
      result.negative.push({ actor: client.actor.name, phase, accepted: receipt.accepted, attemptedX: attempted[0] });
      assert.equal(receipt.accepted, false, 'A non-driver received an accepted write ACK');
    }

    async function proveFollow(leader: LoadClient, phase: number) {
      const participants = online();
      const followers = participants.filter(peer => peer !== leader);
      const before = new Map(followers.map(peer => [peer.actor.name, peer.fits]));
      for (const peer of followers) {
        const target = peer.presence.peers().find(row => row.user.id === leader.actor.name);
        assert(target, 'Pinned PCBJam roster could not resolve the leader');
        peer.follow.follow({ clientId: target.clientId, userId: target.user.id, name: target.user.name });
      }
      const rect = { cx: 50000000 + phase * 125000, cy: 51000000 + phase * 250000, halfW: 9000000, halfH: 6000000 };
      leader.presence.setViewport(rect);
      await until('Not all pinned PCBJam follow controllers applied the live viewport', () => followers.every(peer =>
        peer.follow.following()?.userId === leader.actor.name && peer.fits > before.get(peer.actor.name)! &&
        peer.fitted?.cx === rect.cx && peer.fitted.cy === rect.cy && peer.fitted.halfW === rect.halfW &&
        peer.fitted.halfH === rect.halfH) ? true : undefined);
      result.follows.push({ leader: leader.actor.name, deliveries: followers.length, rect });
    }

    async function proveCursors(coordinateBase: number) {
      const byActor = new Map(clients.map((client, index) => [
        client.actor.name, { x: coordinateBase + 100000 * index, y: coordinateBase + 120000 * index },
      ]));
      for (const client of clients) client.presence.setCursor(byActor.get(client.actor.name)!);
      await until('Every authenticated peer must receive every other client’s cursor', () => clients.every(client => {
        const peers = client.presence.peers();
        return peers.length === clientCount - 1 && peers.every(({ cursor, user }) => {
          const expected = byActor.get(user.id);
          return expected && cursor?.x === expected.x && cursor.y === expected.y;
        });
      }) ? true : undefined);
      result.workload.cursorDeliveries += clientCount * (clientCount - 1);
    }

    server.send({ action: 'begin' });
    await message('measuring');
    const soakStart = performance.now();
    await proveCursors(10000000);
    awarenessTimer = setInterval(() => {
      result.workload.presenceTicks++;
      for (const [index, client] of online().entries()) {
        client.presence.setCursor({ x: 100000 * index + result.workload.presenceTicks * 250, y: 120000 * index });
        result.workload.presencePublications++;
      }
    }, awarenessCadenceMs);

    const beforeViewerProbes = await readDurable();
    await Promise.all(clients.slice(1, -1).map((client, offset) => refused(client, 'student observer', 10 + offset)));
    assert.deepEqual(await readDurable(), beforeViewerProbes);
    allAt(expected);
    await api(clients[1]!.actor, classroom + '/request', {}, 403);
    await api(clients[1]!.actor, classroom + '/checkpoint', { parentId: baseline.id }, 403);

    let followPhase = 0;
    for (let cycle = 0; cycle < handoverCount; cycle++) {
      await proveFollow(ownerClient, ++followPhase);
      for (let slot = 0; slot < editsPerDriver; slot++) {
        const start = performance.now();
        await move(ownerClient);
        await pause(Math.max(0, cadenceMs - (performance.now() - start)));
      }

      if (cycle === 0 || cycle === 2) {
        const disconnected = cycle === 0 ? clients.slice(2, 4) : clients.slice(8, 10);
        const old = expected;
        for (const client of disconnected) client.drop();
        await until('Injected connections did not fully disappear from rosters', () =>
          online().length === 13 && allObservers() ? true : undefined);
        for (let slot = 0; slot < 3; slot++) await move(ownerClient);
        for (const client of disconnected) {
          assert.equal(client.authentications, 1);
          assert.deepEqual(position(native.editor, client.doc, track), old, 'Disconnected client somehow received edits');
        }
        await Promise.all(disconnected.map(client => client.connect()));
        await Promise.all(disconnected.map(client => ready(client, 2, expected)));
        await until('All 15 rosters must restore after socket reconnects', () =>
          online().length === clientCount && allObservers() ? true : undefined);
        for (const client of disconnected) result.disconnects.push({
          actor: client.actor.name, offlineWhileEditsAcknowledged: 3, restoredX: expected[0],
        });
      }

      const requested = (await api<{ drive: Drive }>(tutor, classroom + '/request', {})).drive;
      assert.equal(requested.pendingTutorId, tutor.name);
      const granted = (await api<{ drive: Drive }>(student, classroom + '/grant', {
        tutorId: tutor.name, epoch: requested.epoch,
      })).drive;
      assert.equal(granted.activeTutorId, tutor.name);
      assert.equal(tutorClient.authentications, 1, 'Tutor must receive drive without replacing the authenticated socket');
      result.workload.driveGrants++;
      const prior = await readDurable();
      await refused(ownerClient, 'owner during tutor grant', 101 + cycle);
      assert.deepEqual(await readDurable(), prior);
      await proveFollow(tutorClient, ++followPhase);

      for (let slot = 0; slot < editsPerDriver; slot++) {
        const start = performance.now();
        await move(tutorClient);
        await pause(Math.max(0, cadenceMs - (performance.now() - start)));
      }
      const released = (await api<{ drive: Drive }>(student, classroom + '/revoke', {
        tutorId: tutor.name, epoch: granted.epoch,
      })).drive;
      assert.equal(released.activeTutorId, null);
      result.workload.driveReleases++;
      const held = await readDurable();
      await refused(tutorClient, 'tutor after release', 201 + cycle);
      assert.equal(tutorClient.authentications, 1, 'Release must deny writes on the existing authenticated socket');
      assert.deepEqual(await readDurable(), held);
      allAt(expected);
    }
    await proveFollow(ownerClient, ++followPhase);
    await pause(Math.max(0, minimumSoakMs - (performance.now() - soakStart)));
    clearInterval(awarenessTimer);
    await proveCursors(20000000);

    const durable = await readDurable();
    assert.equal(result.edits.length, handoverCount * 2 * editsPerDriver + 6);
    const predictedX = initial[0] + result.workload.acknowledgedEdits * offsetPerEdit;
    assert.deepEqual(durable.position, [predictedX, initial[1]]);
    assert.equal(online().length, clientCount);
    allAt([predictedX, initial[1]]);
    assert.equal(result.disconnects.length, 4);
    assert.equal(result.workload.driveGrants, handoverCount);
    assert.equal(result.workload.driveReleases, handoverCount);
    assert(result.workload.presenceTicks >= 100, 'Presence must run through the one-minute soak');
    assert.equal(result.follows.length, 2 * handoverCount + 1);
    assert(result.follows.every(check => check.deliveries === clientCount - 1));
    result.workload.lostAcknowledgedEdits = result.workload.acknowledgedEdits -
      Math.round((durable.position[0] - initial[0]) / offsetPerEdit);
    result.workload.unauthorizedWritesAccepted = result.negative.filter(probe => probe.accepted).length;
    assert.equal(result.workload.lostAcknowledgedEdits, 0);
    assert.equal(result.workload.unauthorizedWritesAccepted, 0);

    const { snapshot } = await api<{ snapshot: Snapshot }>(student, classroom + '/checkpoint',
      { parentId: baseline.id }, 201);
    assert.equal(snapshot.parentId, baseline.id);
    assert.equal(snapshot.generation, baseline.generation + 1);
    assert.equal(sha256(JSON.stringify(snapshot.manifest)), snapshot.manifestSha256);
    assert.equal(snapshot.manifest.find(file => file.path === board)?.sha256, durable.sha256);
    const finalHashes = Object.fromEntries(await Promise.all(clients.map(async client => {
      const exported = await api<{ snapshot: Snapshot; files: (ManifestFile & { base64: string })[] }>(
        client.actor, projectPath + '/export/' + snapshot.id);
      assert.equal(exported.snapshot.id, snapshot.id);
      const manifest = exported.files.map(({ path, base64, sha256: recorded, bytes: size }) => {
        const saved = Buffer.from(base64, 'base64');
        assert.equal(saved.length, size);
        assert.equal(sha256(saved), recorded);
        if (path === board) assert.deepEqual(native.codec.nativeFile(board, client.doc), saved,
          client.actor.name + ' did not independently serialize the checkpointed board');
        else assert.equal(recorded, baseline.manifest.find(file => file.path === path)?.sha256);
        return { path, sha256: sha256(saved), bytes: saved.length };
      });
      assert.deepEqual(manifest, exported.snapshot.manifest, client.actor.name + ' differs from the immutable snapshot');
      const hash = sha256(JSON.stringify(manifest));
      assert.equal(hash, snapshot.manifestSha256);
      return [client.actor.name, hash];
    })));
    const { events } = await api<{ events: Audit[] }>(student, projectPath + '/audit');
    const denied = events.filter(event => event.kind === 'classroom.write_denied' && event.details.syncType === 2);
    assert.equal(denied.length, result.negative.length, 'Every denied Yjs write must have one audit record');
    for (const name of actors.map(actor => actor.name)) {
      assert.equal(denied.filter(event => event.actorId === name && event.details.path === board).length,
        result.negative.filter(probe => probe.actor === name).length);
    }
    const controlled = events.filter(event =>
      ['drive.requested', 'drive.granted', 'drive.revoked'].includes(event.kind)).map(event => event.kind);
    assert.deepEqual(controlled, Array.from({ length: handoverCount }, () =>
      ['drive.requested', 'drive.granted', 'drive.revoked']).flat());
    assert(events.some(event => event.kind === 'classroom.checkpoint'));
    await writeFile(join(receipts, 'classroom-load-audit.json'), JSON.stringify(events, null, 2) + '\n');

    result.final = { snapshotId: snapshot.id, expectedTrackX: predictedX, actualTrackX: durable.position[0],
      manifestSha256: snapshot.manifestSha256, clientManifestSha256: finalHashes,
      auditEvents: events.length, deniedWriteAuditEvents: denied.length };

    server.send({ action: 'finish' });
    result.server = await message<Metrics>('metrics');
    assert.equal(result.server.peakOpenWebSockets, clientCount);
    assert(result.server.peakRssBytes > 0 && result.server.samples > 100 && result.server.peakCpuPercentOfOneCore > 0);
    assert(result.server.elapsedMs >= minimumSoakMs);
    const fullLoad = result.edits.filter(edit => edit.online === clientCount);
    assert.equal(fullLoad.length, handoverCount * 2 * editsPerDriver);
    assert(fullLoad.every(edit => Object.keys(edit.peerDeliveriesMs).length === clientCount - 1));
    result.timing = { peerDeliveryAt15: latency(fullLoad.flatMap(edit => Object.values(edit.peerDeliveriesMs))),
      persistedAckAt15: latency(fullLoad.map(edit => edit.ackMs)) };
    recordParticipants();
    assert(result.participants.every(actor => (actor.framesReceived ?? 0) > editsPerDriver));
    assert(result.workload.awarenessFramesSent <= result.workload.awarenessFramesBudget,
      'Awareness clients emitted excess frames for the published cursor, follow and reconnect workload');
    assert(result.workload.awarenessFramesReceived <= result.workload.awarenessFramesBudget * clientCount,
      'Gateway awareness fanout exceeded the bounded 15-client workload');
    assert.equal(result.externalRequests, 0);
    assert.equal(result.broadcastChannelCalls, 0);
    result.status = 'pass';
  } catch (error) {
    result.failure = error instanceof Error ? error.stack ?? error.message : String(error);
    if (clients.length) recordParticipants();
    throw error;
  } finally {
    clearInterval(awarenessTimer);
    for (const client of clients) client.close();
    if (server.connected) server.send({ action: 'stop' });
    await until('Classroom server did not shut down', () =>
      server.exitCode !== null || server.signalCode !== null ? true : undefined, 6000).catch(() => {
      server.kill('SIGTERM');
    });
    await inspector.end();

    const lines = [
      '# 15-client classroom soak', '', '**' + result.status.toUpperCase() + '**', '',
      'The disposable CI gateway ran in its own Node process with the existing PostgreSQL classroom state and content-addressed snapshots.',
      'One authenticated tutor and 14 authenticated students used separate Yjs providers and real WebSocket connections in one PCB room.',
      'Under the project’s exclusive-drive rule, one student owned the project and the other 13 students observed with viewer permissions.',
      'Presence and follow used the pinned PCBJam controllers. The Node test recorded viewport fits through the controller callback.',
      '',
      '| Measurement | Observed |',
      '| --- | --- |',
      '| Actual sockets at peak | ' + (result.server?.peakOpenWebSockets ?? 'unavailable') + ' |',
      '| Timed workload | ' + ((result.server?.elapsedMs ?? 0) / 1000).toFixed(2) + ' s |',
      '| Server process peak RSS | ' + (result.server ? (result.server.peakRssBytes / 1048576).toFixed(2) + ' MiB' : 'unavailable') + ' |',
      '| Server process sampled peak CPU | ' + (result.server ? result.server.peakCpuPercentOfOneCore.toFixed(2) + '% of one core over ~100 ms' : 'unavailable') + ' |',
      '| Peer sync latency with all 15 active | ' + (result.timing ? result.timing.peerDeliveryAt15.medianMs.toFixed(2) + ' ms median, ' +
        result.timing.peerDeliveryAt15.p95Ms.toFixed(2) + ' ms p95 (' + result.timing.peerDeliveryAt15.count + ' deliveries)' : 'unavailable') + ' |',
      '| Persisted ACK latency with all 15 active | ' + (result.timing ? result.timing.persistedAckAt15.medianMs.toFixed(2) + ' ms median, ' +
        result.timing.persistedAckAt15.p95Ms.toFixed(2) + ' ms p95 (' + result.timing.persistedAckAt15.count + ' edits)' : 'unavailable') + ' |',
      '| Granted and released drive handovers | ' + result.workload.driveGrants + ' grants, ' + result.workload.driveReleases + ' releases |',
      '| Lost acknowledged edits | ' + (result.workload.lostAcknowledgedEdits ?? 'unverified') + ' |',
      '| Unauthorized writes accepted | ' + (result.workload.unauthorizedWritesAccepted ?? 'unverified') + ' of ' + result.negative.length + ' submitted |',
      '| Injected socket outages and successful reconnects | ' + result.disconnects.length + ' |',
      '| Verified peer cursor deliveries | ' + result.workload.cursorDeliveries + ' |',
      '| Awareness frames submitted by clients / received from gateway | ' + result.workload.awarenessFramesSent +
        ' / ' + result.workload.awarenessFramesReceived + ' |',
      '| Follow viewport checks | ' + result.follows.length + ' broadcasts, ' + result.follows.reduce((count, row) => count + row.deliveries, 0) + ' observed fits |',
      '| Exact snapshot manifest SHA-256 across all clients | ' + (result.final?.manifestSha256 ?? 'unverified') + ' |',
      '',
      'The server CPU and RSS figures cover the gateway process. The PostgreSQL service and load generator were separate processes.',
      'Sync latency measures from a native edit on the driver to the corresponding Yjs update on a peer.',
      'Acks and peer deliveries during injected outages were recorded separately from 15-client latency samples.',
      '',
    ];
    if (result.failure) lines.push('The run stopped with the following assertion or runtime error.', '', '```text', result.failure, '```', '');
    await Promise.all([
      writeFile(join(receipts, '04_classroom_load.md'), lines.join('\n')),
      writeFile(join(receipts, 'classroom-load.json'), JSON.stringify(result, null, 2) + '\n'),
      writeFile(join(receipts, 'classroom-load-server.log'), Buffer.concat(serverLog).toString('utf8')
        .replaceAll(signingSecret, '[redacted]')
        .replaceAll(database, '[disposable DB connection]')),
    ]);
    t.diagnostic('CLASSROOM_LOAD_RESULT ' + JSON.stringify({
      status: result.status, workload: result.workload, timing: result.timing, server: result.server,
      finalManifest: result.final?.manifestSha256, failure: result.failure,
    }));
  }
});
