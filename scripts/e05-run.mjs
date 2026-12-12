#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startQualificationServer } from './e05-server.mjs';

const [gate, sourceArg, editorArg, evidenceArg, appRun] = process.argv.slice(2);
assert(['A', 'B', 'C'].includes(gate) && sourceArg && editorArg && evidenceArg && path.isAbsolute(appRun));
assert.equal(process.env.E05_ISOLATED, '1', 'Run only in the CI network namespace');
const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
  (addresses || []).map(address => ({ name, address: address.address, internal: address.internal })));
assert(interfaces.length && interfaces.every(item => item.internal), 'A non-loopback interface is present');
const source = path.resolve(sourceArg);
const evidence = path.resolve(evidenceArg);
const lab = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const requireFromTests = createRequire(path.join(source, 'tests/package.json'));
const playwright = requireFromTests('playwright');
const scopes = [];
const nativeCalls = [];
const nativeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'e05-native-'));
let server;
let memorySample;
const memory = { chromiumPeakKiB: 0, firefoxPeakKiB: 0, combinedPeakKiB: 0, samples: 0 };
const result = { gate, status: 'FAIL', epoch: new Date().toISOString(), interfaces };
await fs.mkdir(evidence, { recursive: true });

async function save(name, value) {
  await fs.writeFile(path.join(evidence, name), JSON.stringify(value, null, 2) + '\n');
}

function native(args, { allowFailure = false } = {}) {
  const cmd = ['kicad-cli', ...args];
  const proc = spawnSync(appRun, cmd, {
    encoding: 'utf8', timeout: 90000, cwd: nativeHome, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, HOME: nativeHome, XDG_CONFIG_HOME: path.join(nativeHome, 'config'),
      XDG_DATA_HOME: path.join(nativeHome, 'data'), XDG_CACHE_HOME: path.join(nativeHome, 'cache'), LC_ALL: 'C.UTF-8' },
  });
  const record = { args, stdout: proc.stdout || '', stderr: proc.stderr || '', code: proc.status, error: proc.error?.message };
  nativeCalls.push(record);
  if (!allowFailure && (record.error || record.code !== 0)) {
    throw new Error('Native command failed: ' + JSON.stringify(record).slice(0, 4000));
  }
  return record;
}

async function sampleBrowserMemory() {
  const ids = (await fs.readdir('/proc')).filter(value => /^[0-9]+$/.test(value));
  const processInfo = new Map((await Promise.all(ids.map(async id => {
    const stat = await fs.readFile('/proc/' + id + '/stat', 'utf8').catch(() => '');
    const parsed = stat.match(/^\d+ \((.*)\) \S+ (\d+) /);
    return parsed ? [Number(id), { name: parsed[1], parent: Number(parsed[2]) }] : null;
  }))).filter(Boolean));
  const groups = await Promise.all([...processInfo].map(async ([id]) => {
    let candidate = id;
    let engine = '';
    for (let hop = 0; hop < 32; hop++) {
      const current = processInfo.get(candidate);
      if (!current) return null;
      if (candidate === process.pid) {
        if (!engine) return null;
        const status = await fs.readFile('/proc/' + id + '/status', 'utf8').catch(() => '');
        return [engine, Number(status.match(/^VmRSS:\s*(\d+)/m)?.[1] || 0)];
      }
      if (/^(chrome|chromium)/i.test(current.name)) engine = 'chromium';
      if (/^firefox/i.test(current.name)) engine = 'firefox';
      candidate = current.parent;
    }
    return null;
  }));
  const counts = { chromium: 0, firefox: 0 };
  for (const entry of groups) if (entry) counts[entry[0]] += entry[1];
  memory.chromiumPeakKiB = Math.max(memory.chromiumPeakKiB, counts.chromium);
  memory.firefoxPeakKiB = Math.max(memory.firefoxPeakKiB, counts.firefox);
  memory.combinedPeakKiB = Math.max(memory.combinedPeakKiB, counts.chromium + counts.firefox);
  memory.samples++;
}

function sameOrigin(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'blob:' || url.protocol === 'data:' || url.protocol === 'about:') return true;
    if (url.protocol === 'ws:') return url.origin.replace('ws:', 'http:') === server.baseURL;
    return url.origin === server.baseURL;
  } catch {
    return false;
  }
}

async function newContext(engine, options = {}) {
  const launch = engine === 'chromium'
    ? { headless: false, args: ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist',
      '--disable-background-networking', '--disable-component-update'] }
    : { headless: false, firefoxUserPrefs: { 'webgl.force-enabled': true,
      'javascript.options.wasm_js_promise_integration': true } };
  const browser = await playwright[engine].launch(launch);
  const scope = { browser, trace: { engine, browserVersion: browser.version(),
    requests: [], webSockets: [], external: [], console: [], pageErrors: [] } };
  scopes.push(scope);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, baseURL: server.baseURL,
    ...options, serviceWorkers: 'block' });
  const { trace } = scope;
  const byRequest = new Map();
  context.on('request', req => {
    const row = { url: req.url(), method: req.method(), type: req.resourceType(), at: Math.round(performance.now()) };
    if (trace.requests.length < 4000) {
      trace.requests.push(row);
      byRequest.set(req, row);
    }
    if (!sameOrigin(row.url)) trace.external.push({ kind: 'HTTP', ...row });
  });
  context.on('response', res => {
    const row = byRequest.get(res.request());
    if (row) row.status = res.status();
  });
  context.on('requestfinished', async req => {
    const row = byRequest.get(req);
    if (!row) return;
    try {
      const sizes = await req.sizes();
      row.responseBodyBytes = sizes.responseBodySize;
      row.responseHeaderBytes = sizes.responseHeadersSize;
    } catch { /* Context teardown may retire its protocol session. */ }
  });
  context.on('requestfailed', req => {
    const row = byRequest.get(req);
    if (row) row.failure = req.failure()?.errorText;
  });
  context.on('page', page => {
    page.on('console', message => {
      if (trace.console.length < 250) trace.console.push({ type: message.type(), text: message.text().slice(0, 1500) });
    });
    page.on('pageerror', error => trace.pageErrors.push(error.message.slice(0, 1500)));
    page.on('websocket', socket => {
      const row = { url: socket.url(), sent: 0, received: 0 };
      trace.webSockets.push(row);
      if (!sameOrigin(row.url)) trace.external.push({ kind: 'WebSocket', url: row.url });
      socket.on('framesent', () => row.sent++);
      socket.on('framereceived', () => row.received++);
      socket.on('socketerror', error => { row.error = String(error); });
      socket.on('close', () => { row.closed = true; });
    });
  });
  const page = await context.newPage();
  return { browser, context, page, trace };
}

try {
  assert.equal(native(['version']).stdout.trim(), '10.0.7', 'Exact signed native KiCad version required');
  const mod = await import('./e05-gate-' + gate.toLowerCase() + '.mjs');
  const attachSync = gate === 'C' ? (await import('./e05-sync-server.mjs')).attachSync : null;
  server = await startQualificationServer({ checkout: source, lab, artifacts: editorArg, directory: evidence,
    gate, libraryRoute: mod.libraryRoute, attachSync });
  memorySample = setInterval(() => { sampleBrowserMemory().catch(() => {}); }, 500);
  const request = (target, options) => {
    const url = new URL(target, server.baseURL);
    if (url.origin !== server.baseURL) throw new Error('Harness HTTP request attempted to leave the loopback origin');
    return fetch(url, { ...options, redirect: 'error' });
  };
  result.detail = await mod['gate' + gate]({ source, lab, baseURL: server.baseURL, playwright, request, evidence,
    newContext, backend: server.backend, sync: server.sync, native }) ?? null;
  result.status = 'PASS';
} catch (error) {
  result.failure = String(error.stack || error);
  process.exitCode = 1;
} finally {
  if (memorySample) clearInterval(memorySample);
  await Promise.all(scopes.map(scope => scope.browser.close().catch(() => {})));
  const external = scopes.flatMap(scope => scope.trace.external);
  if (external.length) {
    result.status = 'FAIL';
    result.networkFailure = 'The standalone app attempted an external HTTP or WebSocket request';
    process.exitCode = 1;
  }
  result.externalAttempts = external;
  result.browserMemory = memory;
  result.browserMemoryMethod = 'Peak sampled sum of browser process RSS from Linux /proc; descendant shared pages may be counted more than once';
  result.finished = new Date().toISOString();
  await save('browser-network-traces.json', scopes.map(scope => scope.trace));
  if (server) {
    await save('backend-requests.json', { requests: server.backend.requests, saves: server.backend.saves });
    try { await server.close(); }
    catch (error) {
      result.status = 'FAIL'; result.cleanupFailure = String(error); process.exitCode = 1;
    }
  }
  await save('native-commands.json', nativeCalls);
  await save('qualification-result.json', result);
  console.log('E05_RESULT ' + JSON.stringify(result));
  if (process.exitCode) {
    const localFailures = scopes.flatMap(scope => scope.trace.requests.filter(row => row.status >= 400 || row.failure)).slice(-30);
    console.error('E05_DIAGNOSTICS ' + JSON.stringify({ localFailures,
      errors: scopes.flatMap(scope => scope.trace.pageErrors).slice(-12),
      console: scopes.flatMap(scope => scope.trace.console).slice(-15) }));
  }
}
