import assert from 'node:assert/strict';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Hocuspocus } from '@hocuspocus/server';
import { WebSocketServer } from 'ws';
import { json, makeStaticHost, origin, sha256 } from '../../src/web/static-host.mjs';
import { browserRss, localUrl, makeBrowser, openEditor, until } from './editor.mjs';

const env = process.env;
assert.equal(env.GITHUB_ACTIONS, 'true', 'Telemetry runs only in Actions');
assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted');
const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list ?? []).map(row => [name, row.address, row.internal]));
assert(interfaces.length && interfaces.every(([name, , internal]) => internal && name === 'lo'), 'An outbound interface exists');
const evidence = env.E2E4_EVIDENCE;
const wasmAsset = env.E2_WASM_ASSET_ROOT + '/kicad_editor.wasm';
const profile = env.E2_PROFILE_DIR;
const fixtureDir = env.E2_TELEMETRY_FIXTURE;
const cases = [
  { type: 'eeschema', file: 'gate-c.kicad_sch', uuid: 'c2222222-2222-4222-8222-222222222222', units: 10000 },
  { type: 'pcbnew', file: 'gate-c.kicad_pcb', uuid: 'c1111111-1111-4111-8111-111111111111', units: 1000000 },
];
const routeBase = '/api/scopes/default/projects/telemetry';
const stamp = '2026-01-01T00:00:00.000Z';
const project = { id: '90d5d070-b493-4fb1-97ae-111e0540a901', scopeId: '37c3f255-ab27-4d01-817e-70b049f9875c', scope: 'default',
  slug: 'telemetry', name: 'Isolated telemetry fixtures', createdAt: stamp, updatedAt: stamp };
const files = await Promise.all((await readdir(fixtureDir)).filter(file => /\.kicad_(sch|pcb|pro)$/.test(file)).sort().map(async (file, i) => {
  const bytes = await readFile(path.join(fixtureDir, file));
  return { bytes, info: { id: '37c3f255-ab27-4d01-817e-70b049f9875' + i, path: file, projectId: project.id,
    size: bytes.length, contentType: 'application/octet-stream', revision: 1, createdAt: stamp, updatedAt: stamp } };
}));
const filesInfo = files.map(row => row.info);
const output = { status: 'FAIL', interfaces, singleBrowser: [], follow: [], outbound: [], candidates: {}, wire: {} };

async function route(req, res, url) {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) return false;
  if (req.method !== 'GET') json(res, 405, { error: 'Telemetry fixtures are read-only' });
  else if (pathname === routeBase) json(res, 200, { project, files: filesInfo, access: 'write' });
  else if (pathname === routeBase + '/files') json(res, 200, filesInfo);
  else if (pathname === '/api/scopes/default/projects') json(res, 200, [project]);
  else if (pathname === '/api/scopes/default/libs' || pathname === routeBase + '/fonts') json(res, 200, []);
  else if (pathname === '/api/me') json(res, 200, { user: { slug: 'ci-fixture', name: 'CI Fixture' } });
  else if (pathname.startsWith(routeBase + '/files/')) {
    const row = files.find(item => item.info.path === decodeURIComponent(pathname.split('/').at(-1)));
    if (!row) json(res, 404, { error: 'Unknown fixture file' });
    else {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': row.bytes.length, 'X-PCBJam-File-Revision': '1' });
      res.end(row.bytes);
    }
  } else json(res, 404, { error: 'Optional fixture route absent' });
  return true;
}

function loopsync(server) {
  const observations = [];
  const ws = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const svc = new Hocuspocus({
    quiet: true,
    async onAwarenessUpdate({ documentName, states }) {
      observations.push({ room: documentName, users: states.map(state => ({ id: state.user?.id, viewport: state.viewport })) });
    },
  });
  const upgrade = (req, socket, head) => {
    const url = new URL(req.url, origin);
    if (url.pathname !== '/e2-telemetry-sync' || req.headers.origin !== origin) {
      socket.destroy();
      return;
    }
    ws.handleUpgrade(req, socket, head, client => {
      const conn = svc.handleConnection(client, new Request(url, { headers: req.headers }));
      client.on('message', (buffer, binary) => {
        if (!binary) client.close(1003);
        else conn.handleMessage(new Uint8Array(buffer));
      });
      client.on('error', () => client.terminate());
      client.on('close', (code, reason) => conn.handleClose({ code, reason: reason.toString() }));
    });
  };
  server.on('upgrade', upgrade);
  return { observations, close() {
    server.off('upgrade', upgrade);
    for (const client of ws.clients) client.terminate();
    return new Promise(resolve => ws.close(resolve));
  } };
}

async function wireRequest(url, encoding, ca) {
  return new Promise((resolve, reject) => {
    const request = https.get(origin + url, { ca, headers: { 'Accept-Encoding': encoding } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.setTimeout(30000, () => request.destroy(new Error('Wire request timeout')));
    request.on('error', reject);
  });
}

async function qualifyWire(host) {
  const ca = await readFile(path.join(env.E2_TLS_DIR, 'cert.pem'));
  await writeFile(path.join(evidence, 'asset-compression-manifest.json'), JSON.stringify(host.inventory, null, 2));
  for (const name of ['kicad_editor.wasm', 'kicad_editor.js', 'wx.js', 'wx-dom.js']) {
    const url = env.E2_WASM_ASSET_ROOT + '/' + name;
    const row = host.inventory[url];
    assert(row?.br && row?.gzip, 'Compression variants absent: ' + url);
    output.wire[url] = {};
    for (const encoding of ['identity', 'br', 'gzip']) {
      const expected = row[encoding === 'identity' ? 'raw' : encoding];
      const result = await wireRequest(url, encoding, ca);
      assert.equal(result.status, 200);
      assert.equal(result.headers['content-encoding'] ?? 'identity', encoding);
      assert.match(result.headers['cache-control'], /max-age=31536000, immutable/);
      assert.equal(result.headers.vary, 'Accept-Encoding');
      assert.equal(result.body.length, expected.bytes);
      assert.equal(Number(result.headers['content-length']), expected.bytes);
      assert.equal(sha256(result.body), expected.sha256);
      const decoded = encoding === 'br' ? brotliDecompressSync(result.body) :
        encoding === 'gzip' ? gunzipSync(result.body) : result.body;
      assert.equal(sha256(decoded), row.raw.sha256);
      output.wire[url][encoding] = { wireBytes: result.body.length, wireSha256: expected.sha256, decodedSha256: row.raw.sha256 };
    }
  }
}

async function sampleSingle(engine, fixture) {
  const row = { engine, tool: fixture.type, file: fixture.file, status: 'FAIL', samples: 0, peakRssKiB: 0 };
  output.singleBrowser.push(row);
  const started = Date.now();
  const other = engine === 'firefox' ? 'chromium' : 'firefox';
  const empty = await browserRss();
  assert.equal(empty.count.chromium + empty.count.firefox, 0, 'Another browser remains in the test process tree');
  let sampleInFlight;
  let sampleError;
  const sample = () => {
    if (sampleInFlight) return;
    sampleInFlight = browserRss().then(sampled => {
      assert.equal(sampled.count[other], 0, 'Another engine contaminated single-browser memory');
      row.peakRssKiB = Math.max(row.peakRssKiB, sampled[engine]);
      row.samples++;
    }).catch(error => { sampleError ??= error; }).finally(() => { sampleInFlight = null; });
  };
  const timer = setInterval(sample, 175);
  let browser;
  try {
    browser = await makeBrowser(engine);
    row.version = browser.browser.version();
    const [wasm, ready] = await Promise.all([
      browser.page.waitForResponse(response => new URL(response.url()).pathname === wasmAsset, { timeout: 90000 }),
      openEditor(browser.page, fixture.file, fixture.uuid, '?collab=0'),
    ]);
    row.ready = ready;
    const headers = await wasm.allHeaders();
    row.browserWire = { encoding: headers['content-encoding'], bytes: Number(headers['content-length']), cache: headers['cache-control'] };
    assert.equal(row.browserWire.encoding, 'br');
    assert.equal(row.browserWire.bytes, output.wire[wasmAsset].br.wireBytes);
    assert.match(row.browserWire.cache, /immutable/);
    const timing = await browser.page.evaluate(() =>
      [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')]
        .map(({ name, transferSize, encodedBodySize, decodedBodySize }) => ({ name, transferSize, encodedBodySize, decodedBodySize })));
    assert(timing.some(entry => entry.name.endsWith('/kicad_editor.wasm') && entry.encodedBodySize === row.browserWire.bytes),
      'Browser Resource Timing did not confirm the encoded WASM body size');
    row.coldTransfer = {
      totalBytes: timing.reduce((sum, item) => sum + item.transferSize, 0),
      encodedBodyBytes: timing.reduce((sum, item) => sum + item.encodedBodySize, 0),
      resources: timing,
    };
    await delay(1700);
    if (sampleError) throw sampleError;
    assert(row.samples >= 6 && row.peakRssKiB > 0);
    assert.deepEqual(browser.external, []);
    row.status = 'PASS';
  } finally {
    clearInterval(timer);
    await sampleInFlight;
    if (browser) {
      row.network = { external: browser.external, localRequests: browser.requests.length };
      output.outbound.push(...browser.external);
      row.console = browser.errors.slice(-18);
      await browser.browser.close();
    }
    if (row.status !== 'PASS' && row.console?.length) console.error('E2_EDITOR ' + JSON.stringify({ engine, tool: fixture.type, console: row.console }));
    row.durationMs = Date.now() - started;
  }
}

async function exerciseCandidates() {
  const audit = JSON.parse(await readFile(path.join(evidence, 'static-external-origins.json'), 'utf8'));
  const all = Object.keys(audit.literals);
  assert.equal(all.length, 20, 'The pinned URL audit count changed');
  const browser = await makeBrowser('chromium');
  try {
    await browser.page.goto('/');
    const badge = browser.page.getByTestId('version-badge');
    await badge.waitFor();
    output.candidates.navigation = [];
    for (const link of await badge.getByRole('link').all()) {
      const href = await link.getAttribute('href');
      assert.equal(new URL(href, origin).origin, origin);
      const [popup] = await Promise.all([browser.page.waitForEvent('popup'), link.click()]);
      await popup.waitForURL(href, { waitUntil: 'domcontentloaded' });
      output.candidates.navigation.push({ href, actualUrl: popup.url() });
      assert.equal(popup.url(), href);
      await popup.close();
    }
    assert.equal(output.candidates.navigation.length, 3);
    const preview = await browser.page.locator('meta[property="og:image"]').getAttribute('content');
    assert.equal(preview, '/favicon.svg');
    assert.equal(new URL(preview, origin).origin, origin);
    output.candidates.preview = preview;
    // The test presents the exact audited literals. Routing is a downstream tripwire.
    const wireTripwire = [];
    await browser.context.route('**/*', route => {
      if (localUrl(route.request().url())) return route.continue();
      wireTripwire.push(route.request().url());
      return route.abort();
    });
    browser.setPhase('intentional-csp-probe');
    output.candidates.probes = [];
    for (const url of all) {
      const result = await browser.page.evaluate(async target => {
        const original = new URL(target);
        return new Promise(resolve => {
          const seen = [];
          const event = event => {
            if (event.effectiveDirective === 'connect-src' && new URL(event.blockedURI).origin === original.origin) {
              seen.push({ blocked: event.blockedURI, directive: event.effectiveDirective, disposition: event.disposition });
            }
          };
          globalThis.addEventListener('securitypolicyviolation', event);
          fetch(target, { mode: 'no-cors', cache: 'no-store' }).then(
            () => setTimeout(() => finish('resolved'), 50),
            () => setTimeout(() => finish('rejected'), 50),
          );
          function finish(fetchStatus) {
            globalThis.removeEventListener('securitypolicyviolation', event);
            resolve({ fetchStatus, seen });
          }
        });
      }, url);
      output.candidates.probes.push({ url, ...result });
      assert.equal(result.fetchStatus, 'rejected', url);
      assert(result.seen.some(event => event.disposition === 'enforce'), 'No enforced CSP event for ' + url);
    }
    assert.deepEqual(wireTripwire, [], 'CSP allowed a candidate to reach network routing');
    output.candidates.wireTripwire = wireTripwire;
    assert.deepEqual(browser.external, []);
    output.candidates.status = 'PASS';
  } finally {
    output.outbound.push(...browser.external);
    output.candidates.console = browser.errors.slice(-10);
    await browser.browser.close();
  }
}

async function proveFollow(sync, fixture) {
  const row = { tool: fixture.type, file: fixture.file, status: 'FAIL', viewportChecks: [] };
  output.follow.push(row);
  const peers = [];
  try {
    for (const [engine, id] of [['chromium', 'ci-alice'], ['firefox', 'ci-bob']]) {
      const peer = await makeBrowser(engine);
      peers.push(peer);
      await peer.context.addInitScript(() => Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined }));
      await openEditor(peer.page, fixture.file, fixture.uuid, '?user=' + id);
    }
    const [leader, follower] = peers;
    const room = await until(() => sync.observations.find(event => event.room.endsWith(':' + fixture.file) &&
      ['ci-alice', 'ci-bob'].every(id => event.users.some(user => user.id === id))), 'Cross-engine awareness identities');
    row.room = room.room;
    const targetUser = follower.page.locator('[data-presence-user="ci-alice"]');
    await follower.page.getByTestId('overlay-menu-fab').click();
    await targetUser.waitFor({ state: 'visible', timeout: 20000 });
    const onTarget = (page, target) => until(() => page.evaluate(async ({ cx, cy, hw }) => {
      const view = JSON.parse(await globalThis.Module.kicadCollabGetViewport());
      return Math.abs(view.cx - cx) < hw * 0.02 && Math.abs(view.cy - cy) < hw * 0.02 ? view : null;
    }, target), 'Viewport center', 25000);
    for (const [i, values] of [[120, 90, 40, 30], [180, 120, 25, 20]].entries()) {
      const [cx, cy, hw, hh] = values.map(value => value * fixture.units);
      const target = { cx, cy, hw, hh };
      await leader.page.evaluate(({ cx, cy, hw, hh }) => globalThis.Module.kicadCollabFitViewport(cx, cy, hw, hh), target);
      await onTarget(leader.page, target);
      if (i === 0) {
        await targetUser.click();
        await follower.page.getByTestId('follow-banner').waitFor({ state: 'visible', timeout: 20000 });
      }
      row.viewportChecks.push({ target, observed: await onTarget(follower.page, target) });
    }
    for (const peer of peers) {
      assert.equal(await peer.page.evaluate(() => typeof BroadcastChannel), 'undefined');
      assert(peer.sockets.some(ws => ws.url.startsWith('wss://127.0.0.1:4173/e2-telemetry-sync') && ws.sent && ws.received));
      assert.deepEqual(peer.external, []);
    }
    await follower.page.screenshot({ path: path.join(evidence, fixture.type + '-follow.png') });
    row.status = 'PASS';
  } finally {
    row.console = peers.flatMap(peer => peer.errors.slice(-12));
    output.outbound.push(...peers.flatMap(peer => peer.external));
    await Promise.allSettled(peers.map(peer => peer.browser.close()));
  }
}

async function trial(label, fn) {
  try {
    await fn();
    console.log('PASS ' + label);
  } catch (error) {
    output.failures ??= [];
    output.failures.push({ label, reason: String(error.stack ?? error) });
    console.error('FAIL ' + label + ': ' + error.message);
  }
}

let host;
let sync;
try {
  host = await makeStaticHost({
    dist: path.join(env.SOURCE_DIR, 'web/standalone/dist'), editorDir: env.E2_CSP_EDITOR_DIR,
    compressedDir: path.join(profile, 'compressed'), tlsDir: env.E2_TLS_DIR, route, wasmRoot: env.E2_WASM_ASSET_ROOT, allowSocket: true,
  });
  output.headers = host.headers;
  sync = loopsync(host.server);
  await host.listen();
  await trial('Negotiated exact signed-cache wire bytes', () => qualifyWire(host));
  for (const engine of ['chromium', 'firefox']) {
    for (const fixture of cases) await trial(engine + ' only, ' + fixture.type, () => sampleSingle(engine, fixture));
  }
  await trial('Actual navigation and CSP boundary across 20 static URL literals', exerciseCandidates);
  for (const fixture of cases) await trial(fixture.type + ' cross-browser viewport follow', () => proveFollow(sync, fixture));
  assert.deepEqual(output.outbound, []);
  if (!output.failures?.length) output.status = 'PASS';
} catch (error) {
  output.failures ??= [];
  output.failures.push({ label: 'telemetry bootstrap', reason: String(error.stack ?? error) });
} finally {
  if (sync) await sync.close();
  if (host) {
    output.serverRequests = host.requests;
    await host.close();
  }
  await writeFile(path.join(evidence, 'telemetry.json'), JSON.stringify(output, null, 2));
  const memory = output.singleBrowser.map(row => '- ' + row.engine + ' ' + row.tool + ': ' + row.peakRssKiB + ' KiB sampled peak RSS (' + row.status + ').');
  const follow = output.follow.map(row => '- ' + row.tool + ' follow: ' + row.status + ' (' + row.viewportChecks.length + ' targets).');
  const wasm = output.wire[wasmAsset] ?? {};
  const transfer = Object.entries(wasm).map(([encoding, value]) => '- WASM ' + encoding + ': ' + value.wireBytes + ' body bytes.');
  await writeFile(path.join(evidence, '01_telemetry_csp.md'), [
    '# Cached-editor telemetry and CSP', '', '**' + output.status + '**', '',
    'Single-browser Linux process-tree RSS sums may count shared pages more than once. Sampling interval was 175 ms.', '',
    ...memory, '', ...transfer, '', ...follow, '',
    'Static URL CSP probes with enforced policy events: ' + (output.candidates.probes?.length ?? 0) + '.',
    'Unexpected external application requests: ' + output.outbound.length + '.', '',
    'The telemetry JSON contains exact headers, wire digests, browser versions, viewport observations and any failed assertions.', '',
  ].join('\n'));
  console.log('E2_TELEMETRY ' + JSON.stringify({
    status: output.status, failures: output.failures, memory: output.singleBrowser.map(({ engine, tool, status, peakRssKiB }) => ({ engine, tool, status, peakRssKiB })),
    wire: output.wire[wasmAsset], follow: output.follow.map(({ tool, status }) => ({ tool, status })), external: output.outbound.length,
  }));
  if (output.status !== 'PASS') process.exitCode = 1;
}
