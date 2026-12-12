import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const A = 'ci-alice';
const B = 'ci-bob';
const netName = '/TEST_SYNC';
const netTerminals = ['R1:1', 'R2:1'];
const fixtureCases = [
  { kind: 'pcb', file: 'gate-c.kicad_pcb', id: 'c1111111-1111-4111-8111-111111111111',
    start: '50800000,50800000', unitsPerMM: 1000000, steps: [1000000, 750000] },
  { kind: 'sch', file: 'gate-c.kicad_sch', id: 'c2222222-2222-4222-8222-222222222222',
    start: '508000,508000', unitsPerMM: 10000, steps: [12700, 12700] },
];

const apiPath = (file) => `/api/scopes/default/projects/gate-c/files/${file}`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function waitFor(message, condition, timeout = 30000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await condition();
    if (result) return result;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function identity(client, id) {
  await client.context.addInitScript(({ id }) => {
    const Socket = globalThis.WebSocket;
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: undefined, configurable: false, writable: false,
    });
    globalThis.WebSocket = class extends Socket {
      constructor(url, protocols) {
        const endpoint = new URL(url, location.href);
        if (endpoint.host === location.host && endpoint.pathname === '/e05-sync') {
          endpoint.searchParams.set('e05_client', id);
        }
        super(endpoint.href, protocols);
      }
    };
  }, { id });
  client.id = id;
  return client;
}

function fileURL(ctx, file, client, collab = true) {
  const url = new URL(`/default/projects/gate-c/${file}`, ctx.baseURL);
  url.searchParams.set('user', client);
  if (!collab) url.searchParams.set('collab', '0');
  return url.href;
}

const position = (page, id) => page.evaluate((uuid) => globalThis.Module.kicadCollabGetPos(uuid), id);

async function ready(page, testCase) {
  await page.locator('#canvas').waitFor({ state: 'visible', timeout: 120000 });
  await page.waitForFunction((id) => {
    const m = globalThis.Module;
    return typeof m?.kicadCollabGetPos === 'function' &&
      !m.kicadOpenFileBusy?.() && m.kicadPluginEditVersion?.() === 1 &&
      /^-?\d+,-?\d+$/.test(m.kicadCollabGetPos(id));
  }, testCase.id, { timeout: 120000 });
}

async function load(ctx, client, testCase, { reload = false, collab = true } = {}) {
  const requests = [];
  const sizes = (request) => requests.push(request.sizes().then((size) => ({
    url: request.url(), status: size.responseBodySize >= 0 ? 'finished' : 'unavailable', ...size,
  })).catch((error) => ({ url: request.url(), error: error.message })));
  client.page.on('requestfinished', sizes);
  const start = performance.now();
  try {
    const nav = await (reload ? client.page.reload({ timeout: 120000 }) :
      client.page.goto(fileURL(ctx, testCase.file, client.id, collab), { timeout: 120000 }));
    assert(nav?.ok(), `Standalone navigation returned HTTP ${nav?.status()}`);
    await ready(client.page, testCase);
    const readyMs = performance.now() - start;
    const resources = await client.page.evaluate(() => performance.getEntriesByType('resource').map((entry) => ({
      url: entry.name, transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize,
    })));
    return { readyMs, resources, resourceTransferBytes: resources.reduce((sum, item) => sum + item.transferSize, 0),
      requests: await Promise.all(requests) };
  } finally {
    client.page.off('requestfinished', sizes);
  }
}

async function snapshotProcesses() {
  const processes = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const tree = (await Promise.all(processes.map(async (pid) => {
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const ppid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);
      const rssKiB = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
      const command = status.match(/^Name:\s+(\S+)/m)?.[1];
      return { pid: Number(pid), ppid, rssKiB, command };
    } catch (error) {
      if (['EACCES', 'ENOENT', 'ESRCH'].includes(error.code)) return null;
      throw error;
    }
  }))).filter(Boolean);
  const byId = new Map(tree.map((entry) => [entry.pid, entry]));
  const mine = tree.filter((entry) => {
    for (let ancestor = entry; ancestor; ancestor = byId.get(ancestor.ppid)) {
      if (ancestor.ppid === process.pid) return true;
      if (ancestor.pid <= 1 || ancestor.ppid === ancestor.pid) break;
    }
    return false;
  });
  const totals = { chromium: 0, firefox: 0 };
  for (const entry of mine) {
    for (let ancestor = entry; ancestor && ancestor.pid !== process.pid; ancestor = byId.get(ancestor.ppid)) {
      const browser = /^(chrome|chromium)/i.test(ancestor.command) ? 'chromium' :
        /^firefox/i.test(ancestor.command) ? 'firefox' : null;
      if (!browser) continue;
      totals[browser] += entry.rssKiB;
      break;
    }
  }
  return totals;
}

async function openRoster(page) {
  const panel = page.getByTestId('overlay-menu-panel');
  if (!(await panel.isVisible())) await page.getByTestId('overlay-menu-fab').click({ timeout: 30000 });
  await panel.waitFor({ state: 'visible', timeout: 30000 });
}

function eventsFor(ctx, testCase, kind) {
  return ctx.sync.events().filter((event) => event.kind === kind &&
    event.room?.includes(`:${testCase.file}`));
}

async function presenceAndFollow(ctx, testCase, clients, result) {
  const [a, b] = clients;
  const room = await waitFor('Two distinct users never appeared in the same Hocuspocus awareness room', () =>
    eventsFor(ctx, testCase, 'awareness').find((event) => clients.every(({ id }) =>
      event.peers.some((peer) => peer.id === id))));
  result.presence = { room: room.room, users: room.peers.map((peer) => peer.id) };
  for (const [sender, receiver] of [[a, b], [b, a]]) {
    await openRoster(receiver.page);
    await receiver.page.locator(`[data-presence-user="${sender.id}"]`).waitFor({ state: 'visible', timeout: 30000 });
    await receiver.page.getByTestId('overlay-menu-fab').click();
  }

  await b.page.evaluate(() => {
    const m = globalThis.Module;
    globalThis.e05RenderedCursors = [];
    for (const [name, field] of [['kicadCollabSetRemote', 'peers'], ['kicadCollabSetRemoteCursors', 'cursors']]) {
      if (typeof m[name] !== 'function') continue;
      const original = m[name];
      m[name] = function (json) {
        const result = original.call(this, json);
        globalThis.e05RenderedCursors.push(...JSON.parse(json)[field].filter((peer) => peer.cursor));
        return result;
      };
    }
  });
  const drawArea = a.page.locator('canvas[id^="glcanvas-"]:visible').first();
  await drawArea.waitFor({ state: 'visible', timeout: 30000 });
  const box = await drawArea.boundingBox();
  assert(box && box.width && box.height, 'Native drawing canvas has no cursor target');
  const beforeMovement = eventsFor(ctx, testCase, 'awareness').length;
  await a.page.mouse.move(box.x + box.width * 0.41, box.y + box.height * 0.46, { steps: 4 });
  await a.page.mouse.move(box.x + box.width * 0.53, box.y + box.height * 0.57, { steps: 6 });
  const cursor = await waitFor('Hocuspocus did not receive a live native cursor from Chromium', () =>
    eventsFor(ctx, testCase, 'awareness').slice(beforeMovement).flatMap((event) => event.peers)
      .find((peer) => peer.id === A && Number.isFinite(peer.cursor?.x) && Number.isFinite(peer.cursor?.y)));
  const rendered = await b.page.waitForFunction(({ id }) => globalThis.e05RenderedCursors?.find((peer) =>
    (peer.id === id || peer.id.startsWith(`${id}#`)) && Number.isFinite(peer.cursor?.x) && Number.isFinite(peer.cursor?.y)) ?? null,
  { id: A }, { timeout: 30000 });
  result.cursor = { server: cursor, firefoxRenderer: await rendered.jsonValue() };

  await openRoster(b.page);
  const fit = (page, target) => page.evaluate(({ cx, cy, hw, hh }) =>
    globalThis.Module.kicadCollabFitViewport(cx, cy, hw, hh), target);
  const onTarget = (page, target) => page.waitForFunction(({ cx, cy, hw }) => {
    const actual = JSON.parse(globalThis.Module.kicadCollabGetViewport());
    return Math.abs(actual.cx - cx) <= hw * 0.02 && Math.abs(actual.cy - cy) <= hw * 0.02 && actual;
  }, target, { timeout: 90000 });
  const targets = [{ cx: 120e6, cy: 90e6, hw: 40e6, hh: 30e6 }, { cx: 180e6, cy: 120e6, hw: 25e6, hh: 20e6 }];
  const follow = [];
  for (const [index, target] of targets.entries()) {
    await fit(a.page, target);
    await onTarget(a.page, target);
    if (index === 0) {
      await b.page.locator(`[data-presence-user="${A}"]`).click({ timeout: 30000 });
      await b.page.getByTestId('follow-banner').waitFor({ state: 'visible', timeout: 30000 });
    }
    follow.push({ target, firefox: await (await onTarget(b.page, target)).jsonValue() });
  }
  result.follow = follow;
  await b.page.screenshot({ path: join(ctx.evidence, 'gate-c-firefox-follow.png') });
}

function newPosition(origin, [dx, dy]) {
  const [x, y] = origin.split(',').map(Number);
  return `${x + dx},${y + dy}`;
}

function translatedItem(testCase, target) {
  const precision = Math.log10(testCase.unitsPerMM);
  const [startX, startY] = target.split(',').map((value) => Number(value) / testCase.unitsPerMM);
  const x = startX.toFixed(precision);
  const y = startY.toFixed(precision);
  const end = (startX + 50.8).toFixed(precision);
  if (testCase.kind === 'pcb') {
    return `(segment (start ${x} ${y}) (end ${end} ${y}) (width 0.4) (layer "F.Cu")
      (net "${netName}") (uuid "${testCase.id}"))`;
  }
  return `(wire (pts (xy ${x} ${y}) (xy ${end} ${y})) (stroke (width 0) (type default))
    (uuid "${testCase.id}"))`;
}

async function localMove(client, testCase, target) {
  const edit = { label: 'Gate C translation', upsert: [{ sexpr: translatedItem(testCase, target) }], remove: [] };
  const queued = await client.page.evaluate((edit) => JSON.parse(globalThis.Module.kicadPluginEditItems(JSON.stringify(edit))), edit);
  assert(queued.ok && Number.isSafeInteger(queued.operation) && queued.operation > 0,
    `${client.id} rejected UUID-specific native edit: ${JSON.stringify(queued)}`);
  const settled = await client.page.waitForFunction((id) => {
    const result = JSON.parse(globalThis.Module.kicadPluginEditStatus(id));
    return result.status === 'queued' ? null : result;
  }, queued.operation, { timeout: 30000 });
  const nativeCommit = await settled.jsonValue();
  assert.equal(nativeCommit.status, 'applied', `${client.id} native edit did not commit: ${JSON.stringify(nativeCommit)}`);
  assert.deepEqual(nativeCommit.changed, [testCase.id], 'Native commit changed an unexpected item');
  assert.deepEqual(nativeCommit.added, [], 'Native commit added an item during translation');
  assert.deepEqual(nativeCommit.removed, [], 'Native commit removed an item during translation');
  await waitFor(`${client.id} native editor did not reflect the committed position ${target}`, async () =>
    await position(client.page, testCase.id) === target);
  return nativeCommit;
}

// Read both public Yjs item-body encodings emitted by the pinned shared codec.
function children(node, key) {
  if (Array.isArray(node)) return node.filter((slot) => slot.k === key).map((slot) => slot.v);
  if (!node) return [];
  return (node['#attr_order'] ?? []).filter((entry) => entry.startsWith(`${key}#`) && Object.hasOwn(node, entry))
    .map((entry) => node[entry]);
}

function serverPosition(testCase, event) {
  const item = event.items[testCase.id];
  if (!item) return null;
  const [tuple] = testCase.kind === 'pcb' ? children(item.body, 'start') :
    children(children(item.body, 'pts')[0], 'xy');
  if (!Array.isArray(tuple) || tuple.length !== 2 || !tuple.every(({ atom }) => Number.isFinite(Number(atom)))) return null;
  return tuple.map(({ atom }) => Math.round(Number(atom) * testCase.unitsPerMM)).join(',');
}

async function editAndReconnect(ctx, testCase, [a, b], result) {
  let expected = testCase.start;
  const updates = result.updates = [];
  for (const [index, sender] of [a, b, a, b, a, b].entries()) {
    const receiver = sender === a ? b : a;
    const changeOffset = eventsFor(ctx, testCase, 'change').length;
    const start = performance.now();
    expected = newPosition(expected, testCase.steps);
    const nativeCommit = await localMove(sender, testCase, expected);
    const change = await waitFor(`${sender.id} edit ${index + 1} was never received by the actual sync server`, () =>
      eventsFor(ctx, testCase, 'change').slice(changeOffset).find((event) => event.client === sender.id &&
        serverPosition(testCase, event) === expected));
    await waitFor(`${receiver.id} never observed ${sender.id} edit ${index + 1} at ${expected}`, async () =>
      await position(receiver.page, testCase.id) === expected);
    updates.push({ sender: sender.id, receiver: receiver.id, expected,
      confirmed: await position(receiver.page, testCase.id), observedMs: performance.now() - start, nativeCommit, change });
  }
  const before = expected;
  const clientIds = ctx.sync.clients().filter((connection) => connection.client === B).map(({ id }) => id);
  assert(clientIds.length, 'Firefox has no live WebSocket to drop');
  ctx.sync.blockClient(B);
  try {
    await waitFor('Firefox WebSocket still active while blocked', () => !ctx.sync.clients().some(({ client }) => client === B));
    const changeOffset = eventsFor(ctx, testCase, 'change').length;
    expected = newPosition(expected, testCase.steps);
    const nativeCommit = await localMove(a, testCase, expected);
    const change = await waitFor('Chromium edit during Firefox outage did not reach the server', () =>
      eventsFor(ctx, testCase, 'change').slice(changeOffset).find((event) => event.client === A &&
        serverPosition(testCase, event) === expected));
    assert.equal(await position(b.page, testCase.id), before, 'Disconnected Firefox changed before WebSocket resumed');
    result.outage = { previousFirefoxConnections: clientIds, firefoxWhileBlocked: before, target: expected, nativeCommit, change };
  } finally {
    ctx.sync.unblockClient(B);
  }
  const reconnected = await waitFor('Firefox never reopened a fresh WebSocket', () =>
    ctx.sync.clients().find(({ id, client }) => client === B && !clientIds.includes(id)), 60000);
  await waitFor(`Firefox did not converge after reconnect to ${expected}`, async () =>
    await position(b.page, testCase.id) === expected, 60000);
  assert.equal(await position(a.page, testCase.id), expected, 'Chromium lost an acknowledged edit after Firefox reconnect');
  result.outage.reconnected = reconnected;
  result.outage.converged = { chromium: expected, firefox: await position(b.page, testCase.id) };
  return expected;
}

async function readFileFromApp(ctx, file) {
  const response = await ctx.request(apiPath(file));
  assert(response.ok, `GET ${file} returned ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function saveFromApp(ctx, testCase, client, result, baseline) {
  const page = client.page;
  const qualificationURL = new URL(apiPath(testCase.file), ctx.baseURL);
  const canvas = await page.locator('#canvas').boundingBox();
  assert(canvas, 'Native canvas is unavailable for the Save accelerator');
  await page.mouse.click(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === qualificationURL.pathname, { timeout: 45000 }),
    page.keyboard.press('Control+s'),
  ]);
  const headers = await response.request().allHeaders();
  result.save = { status: response.status(), source: headers['x-pcbjam-file-source'], revision: headers['x-pcbjam-file-revision'] };
  assert.equal(result.save.source, 'editor-save', 'Save request must originate in the editor save path');
  assert(result.save.revision, 'Save request did not carry its backend file revision');
  assert(response.ok(), `Standalone Save returned ${response.status()} for ${testCase.file}`);
  const bytes = await readFileFromApp(ctx, testCase.file);
  result.save.sha256 = sha256(bytes);
  assert.notEqual(result.save.sha256, sha256(baseline), 'Standalone Save left the native backend bytes unchanged');
  return bytes;
}

function violationTypes(report) {
  const groups = [...(report.sheets ?? [report]),
    ...['unconnected_items', 'schematic_parity'].map((key) => ({ violations: report[key] ?? [] }))];
  return groups.flatMap(({ violations }) => (violations ?? []).map(({ type, severity }) => `${severity}:${type}`)).sort();
}

function schematicConnectivity(text) {
  const section = text.match(/<nets\b[^>]*>([\s\S]*?)<\/nets>/)?.[1];
  assert(section, 'Signed native schematic export omitted the nonempty nets section');
  const nets = [...section.matchAll(/<net\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/net>/g)]
    .map(([, name, body]) => [name, [...body.matchAll(/<node\b[^>]*\bref="([^"]+)"[^>]*\bpin="([^"]+)"/g)]
      .map(([, reference, pin]) => `${reference}:${pin}`).sort()])
    .sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(nets.find(([name]) => name === netName)?.[1], netTerminals,
    'Signed native schematic netlist did not contain both connected test terminals');
  return nets;
}

function boardConnectivity(text) {
  const records = text.split(/\r?\n/).filter((line) => /^(?:027|307|317|327|367)/.test(line)).sort();
  const terminals = records.filter((row) => row.slice(3, 17).trim() === netName)
    .map((row) => `${row.slice(20, 26).trim()}:${row.slice(27, 31).trim()}`).sort();
  assert.deepEqual(terminals, netTerminals, 'Signed native board export did not contain both connected test pads');
  return records;
}

async function nativeChecks(ctx, testCase, baseline, saved, result, dir) {
  const mode = testCase.kind === 'sch' ? 'erc' : 'drc';
  const nativeResults = result.native = {};
  const outputs = {};
  const run = async (label, argv) => {
    const native = await ctx.native(argv, { allowFailure: true });
    nativeResults[label] = { argv, ...native };
    assert.equal(native.code, 0, `Signed native KiCad ${label} failed for ${testCase.file}: ${native.stderr}`);
  };
  for (const [name, bytes] of [['baseline', baseline], ['saved', saved], ['native-resaved', saved]]) {
    const caseDir = join(dir, name);
    await mkdir(caseDir, { recursive: true });
    const path = join(caseDir, testCase.file);
    const rulesJSON = join(dir, `${testCase.kind}-${name}-${mode}.json`);
    const netlist = join(dir, `${testCase.kind}-${name}.${testCase.kind === 'sch' ? 'xml' : 'd356'}`);
    await writeFile(path, bytes);
    if (name === 'native-resaved') {
      await run('native-reopen-and-save', [testCase.kind, 'upgrade', '--force', path]);
      nativeResults.nativeResavedSha256 = sha256(await readFile(path));
    }
    await run(`${name}-${mode}`, [testCase.kind, mode, '--format', 'json', '-o', rulesJSON, path]);
    await run(`${name}-netlist`, testCase.kind === 'sch' ? ['sch', 'export', 'netlist', '--format', 'kicadxml', '-o', netlist, path] :
      ['pcb', 'export', 'ipcd356', '-o', netlist, path]);
    const nativeText = await readFile(netlist, 'utf8');
    outputs[name] = { violations: violationTypes(JSON.parse(await readFile(rulesJSON, 'utf8'))),
      connectivity: testCase.kind === 'sch' ? schematicConnectivity(nativeText) : boardConnectivity(nativeText) };
  }
  nativeResults.nativeReports = outputs;
  for (const name of ['saved', 'native-resaved']) {
    assert.deepEqual(outputs[name].violations, outputs.baseline.violations,
      `${testCase.file} changed the signed native ${mode.toUpperCase()} violation inventory after ${name}`);
    assert.deepEqual(outputs[name].connectivity, outputs.baseline.connectivity,
      `${testCase.file} changed signed native exported connectivity after ${name}`);
  }
}

const percentile = (values, rate) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * rate) - 1];

async function assertNoSyncBroadcast(client, result = []) {
  const broadcastChannelType = await client.page.evaluate(() => typeof globalThis.BroadcastChannel);
  result.push({ client: client.id, broadcastChannelType });
  assert.equal(broadcastChannelType, 'undefined', 'BroadcastChannel must stay disabled');
}

export async function gateC(ctx) {
  const dir = join(ctx.evidence, 'gate-c-native');
  const result = { status: 'failed', documents: [], metrics: {
    memorySampleMs: 200, rssPeakKiB: { chromium: 0, firefox: 0, combined: 0 },
    method: 'Linux process-tree RSS sums include any shared pages in each process; cold transfer uses browser resource timings through native readiness; remote latency includes Playwright observation.',
  } };
  const clients = [];
  let sampler;
  let sampleInFlight;
  try {
    await mkdir(dir, { recursive: true });
    const sample = () => {
      if (sampleInFlight) return;
      sampleInFlight = snapshotProcesses().then((rss) => {
        const peak = result.metrics.rssPeakKiB;
        peak.chromium = Math.max(peak.chromium, rss.chromium);
        peak.firefox = Math.max(peak.firefox, rss.firefox);
        peak.combined = Math.max(peak.combined, rss.chromium + rss.firefox);
      }).catch((error) => { result.metrics.memoryError = error.message; }).finally(() => { sampleInFlight = null; });
    };
    sampler = setInterval(sample, result.metrics.memorySampleMs);
    const a = await identity(await ctx.newContext('chromium'), A);
    clients.push(a);
    const b = await identity(await ctx.newContext('firefox'), B);
    clients.push(b);
    for (const testCase of fixtureCases) {
      const receipt = { file: testCase.file };
      result.documents.push(receipt);
      const baseline = await readFileFromApp(ctx, testCase.file);
      receipt.baselineSha256 = sha256(baseline);
      receipt.load = { chromium: await load(ctx, a, testCase), firefox: await load(ctx, b, testCase) };
      assert.equal(await position(a.page, testCase.id), testCase.start);
      assert.equal(await position(b.page, testCase.id), testCase.start);
      await waitFor('Both user identities must share the native document room before editing', () =>
        eventsFor(ctx, testCase, 'awareness').some(({ peers }) =>
          [A, B].every((id) => peers.some((peer) => peer.id === id))));
      if (testCase.kind === 'pcb') await presenceAndFollow(ctx, testCase, [a, b], receipt);
      const expected = await editAndReconnect(ctx, testCase, [a, b], receipt);
      const saved = await saveFromApp(ctx, testCase, a, receipt, baseline);
      receipt.broadcastChannels = [];
      for (const client of [a, b]) await assertNoSyncBroadcast(client, receipt.broadcastChannels);
      const fresh = await identity(await ctx.newContext('chromium'), A);
      try {
        receipt.restReopen = await load(ctx, fresh, testCase, { collab: false });
        assert.equal(await position(fresh.page, testCase.id), expected,
          'Fresh standalone session did not restore the converged item from backend native bytes');
        receipt.reopenedPosition = expected;
        receipt.warmReload = await load(ctx, fresh, testCase, { collab: false, reload: true });
        assert.equal(await position(fresh.page, testCase.id), expected);
        await fresh.page.screenshot({ path: join(ctx.evidence, `gate-c-${testCase.kind}-rest-reloaded.png`) });
      } finally {
        await fresh.browser.close();
      }
      await nativeChecks(ctx, testCase, baseline, saved, receipt, dir);
    }
    const values = result.documents.flatMap(({ updates }) => updates.map(({ observedMs }) => observedMs));
    const sorted = values.slice().sort((a, b) => a - b);
    result.metrics.remoteEditLatencyMs = { count: values.length,
      median: (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.ceil((values.length - 1) / 2)]) / 2,
      p95: percentile(values, 0.95) };
    assert(result.metrics.rssPeakKiB.chromium > 0 && result.metrics.rssPeakKiB.firefox > 0,
      `Could not measure both browser process trees: ${result.metrics.memoryError ?? 'no positive samples'}`);
    assert(result.documents[0].load.chromium.resourceTransferBytes > 0 && result.documents[0].load.firefox.resourceTransferBytes > 0,
      'Cold native boot transfer sizes could not be measured in both browsers');
    result.status = 'passed';
    return result;
  } catch (error) {
    result.error = { message: error.message, stack: error.stack };
    throw error;
  } finally {
    clearInterval(sampler);
    await sampleInFlight;
    await Promise.allSettled(clients.map(async (client) => {
      if (result.status !== 'passed') {
        await client.page.screenshot({ path: join(ctx.evidence, `gate-c-${client.id}-failure.png`), timeout: 5000 }).catch(() => {});
      }
      await client.browser.close();
    }));
    await writeFile(join(ctx.evidence, 'gate-c-results.json'), JSON.stringify(result, null, 2));
    await writeFile(join(ctx.evidence, 'gate-c-websocket.json'), JSON.stringify(ctx.sync.events(), null, 2));
  }
}
