#!/usr/bin/env node
// A real-engine harness check, not a standalone-studio or desktop round-trip claim.
// Usage: node scripts/smoke-editor.mjs SOURCE ARTIFACTS EVIDENCE [chromium|firefox]
// Install the exact SOURCE/tests/package-lock.json dependencies and browser first.
// Run inside a loopback-only process network namespace (SMOKE_NETWORK_ISOLATED=1).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const [sourceArg, artifactsArg, evidenceArg, engine = 'chromium'] = process.argv.slice(2);
assert(sourceArg && artifactsArg && evidenceArg, 'SOURCE ARTIFACTS EVIDENCE are required');
assert(['chromium', 'firefox'].includes(engine), 'Browser must be chromium or firefox');
const source = path.resolve(sourceArg);
const artifacts = path.resolve(artifactsArg);
const evidence = path.resolve(evidenceArg);
const buildEvidence = path.resolve(process.env.BUILD_EVIDENCE_DIR || path.join(artifacts, '../../evidence'));
const pin = 'ad61129194b6ab81250d13692797ca4657729373';
const required = ['kicad_editor.js', 'kicad_editor.wasm', 'wx.js', 'wx-dom.js', 'images.tar.gz'];
const stockData = '/workspace/build-wasm/sysroot/share/kicad';
const started = new Date().toISOString();
const receipt = {
  schema_version: 1, started_utc: started, upstream_commit: pin, browser: engine,
  scope: 'cold browser contexts; upstream harness; real engine open, committed move, save and reopen',
  status: 'FAIL', e0_qualified: false, standalone_studio_tested: false,
  native_desktop_tested: false, collaboration_tested: false, numerical_services_tested: false,
  effective_runtime_version: null, scenarios: [], artifacts: [], harnesses: [],
};
await fs.mkdir(evidence, { recursive: true });
let browser;
let server;
const serverRequests = [];
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const hashText = text => createHash('sha256').update(text).digest('hex');
async function writeJSON(name, value) {
  await fs.writeFile(path.join(evidence, name), JSON.stringify(value, null, 2) + '\n');
}
async function bounded(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// Deliberately small, locally authored native-format fixtures. No library fetches.
const pcbId = 'c1111111-1111-4111-8111-111111111111';
const schId = 'c2222222-2222-4222-8222-222222222222';
const cases = [
  {
    name: 'pcb', html: 'pcbnew-collab.html', extension: 'kicad_pcb', id: pcbId,
    save: 'kicadSaveBoard', move: 'kicadCollabTestMoveBoardItem',
    fixture: `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
      (general (thickness 1.6)) (paper "A4")
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (37 "F.SilkS" user) (25 "Edge.Cuts" user))
      (setup) (net 0 "")
      (segment (start 50.8 50.8) (end 101.6 50.8) (width 0.4) (layer "F.Cu")
        (net 0) (uuid "${pcbId}")))\n`,
  },
  {
    name: 'schematic', html: 'eeschema.html', extension: 'kicad_sch', id: schId,
    save: 'kicadSaveSchematic', move: 'kicadCollabTestMoveSchItem',
    fixture: `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0")
      (uuid "c3333333-3333-4333-8333-333333333333") (paper "A4") (lib_symbols)
      (wire (pts (xy 50.8 50.8) (xy 101.6 50.8))
        (stroke (width 0) (type default)) (uuid "${schId}"))
      (sheet_instances (path "/" (page "1"))))\n`,
  },
];

try {
  assert.equal(execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pin);
  const inventory = JSON.parse(await fs.readFile(path.join(buildEvidence, 'editor-artifacts.json'), 'utf8'));
  assert.equal(inventory.inventory_status, 'PASS', 'A successful compiled artifact inventory is required');
  assert.equal(inventory.upstream_commit, pin);
  const byName = new Map(inventory.files.map(file => [file.name, file]));
  for (const name of required) assert(byName.has(name), `Missing compiled artifact record: ${name}`);
  for (const file of inventory.files) {
    assert.equal(path.basename(file.name), file.name, 'Only flat runtime artifact names are accepted');
    const local = path.join(artifacts, file.name);
    assert.equal(await hashFile(local), file.sha256, `Artifact hash mismatch: ${file.name}`);
    assert.equal((await fs.stat(local)).size, file.bytes);
    receipt.artifacts.push(file);
  }
  receipt.build_inventory_sha256 = await hashFile(path.join(buildEvidence, 'editor-artifacts.json'));
  const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses || []).map(address => ({ name, address: address.address, internal: address.internal })));
  assert.equal(process.env.SMOKE_NETWORK_ISOLATED, '1', 'Run inside the dedicated network namespace');
  assert(interfaces.length && interfaces.every(item => item.internal), 'Only loopback interfaces may be active');
  receipt.network = { enclosure: 'process network namespace with loopback only', interfaces };

  const requireFromTests = createRequire(path.join(source, 'tests/package.json'));
  const playwright = requireFromTests('playwright');
  const { PNG } = requireFromTests('pngjs');
  receipt.playwright_version = requireFromTests('playwright/package.json').version;
  const htmlPages = new Map();
  for (const item of cases) {
    const upstreamHTML = await fs.readFile(path.join(source, 'tests/apps/kicad', item.html), 'utf8');
    assert.equal(upstreamHTML.split("fetch('images.tar.gz')").length, 2, 'Expected one icon fetch in pinned harness');
    const originalScript = '<script async src="kicad_editor.js"></script>';
    assert(upstreamHTML.includes(originalScript), 'Expected merged editor script in pinned harness');
    // KICAD_STOCK_DATA_HOME is the engine-supported runtime data override. It
    // preserves the harness MEMFS resource location despite our native build prefix.
    // Await the existing icon fetch before starting WASM, eliminating its documented race.
    const adapted = upstreamHTML
      .replace("fetch('images.tar.gz')", "var imagesReady = fetch('images.tar.gz')")
      .replace(originalScript, `<script>
        Module.ENV = Object.assign({}, Module.ENV || {}, { KICAD_STOCK_DATA_HOME: ${JSON.stringify(stockData)} });
        imagesReady.then(function () {
          if (!resourceData) throw new Error('Icon archive did not load');
          var editorScript = document.createElement('script');
          editorScript.src = 'kicad_editor.js';
          editorScript.onerror = function () { showError('Editor script failed to load'); };
          document.body.appendChild(editorScript);
        }).catch(function (error) { showError(error.message); });
      </script>`);
    htmlPages.set(`/kicad/${item.html}`, adapted);
    await fs.writeFile(path.join(evidence, item.html), adapted);
    receipt.harnesses.push({ path: `tests/apps/kicad/${item.html}`,
      upstream_sha256: hashText(upstreamHTML), adapted_sha256: hashText(adapted),
      changes: ['KICAD_STOCK_DATA_HOME runtime override', 'await local icons before editor load'] });
  }
  server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      serverRequests.push({ at: new Date().toISOString(), method: request.method, path: pathname });
      response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      response.setHeader('Cache-Control', 'no-store');
      if (pathname === '/favicon.ico') { response.writeHead(204); response.end(); return; }
      if (htmlPages.has(pathname)) {
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(htmlPages.get(pathname)); return;
      }
      const name = pathname.startsWith('/kicad/') ? pathname.slice('/kicad/'.length) : '';
      if (!byName.has(name)) { response.writeHead(404); response.end('No such local artifact'); return; }
      const file = path.join(artifacts, name);
      response.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' :
        name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream');
      response.setHeader('Content-Length', (await fs.stat(file)).size);
      const stream = createReadStream(file);
      stream.on('error', () => response.destroy());
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    } catch (error) { response.writeHead(500); response.end(String(error)); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Match the pinned upstream CI: headed under Xvfb with Mesa software GL.
  // Firefox cannot reliably create a WebGL context in headless GPU-less CI.
  assert(process.env.DISPLAY, 'Start this script through xvfb-run inside the network namespace');
  const launch = engine === 'chromium' ? { headless: false, args: ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist'] } :
    { headless: false, firefoxUserPrefs: { 'webgl.force-enabled': true, 'javascript.options.wasm_js_promise_integration': true } };
  browser = await playwright[engine].launch(launch);
  receipt.browser_version = browser.version();
  receipt.launch_options = launch;

  async function session(item, text, expectedPosition, edit) {
    const label = `${item.name}-${edit ? 'edit' : 'reopen'}`;
    const result = { name: label, status: 'FAIL', requests: [], blocked: [], errors: [], console: [] };
    receipt.scenarios.push(result);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block', storageState: { cookies: [], origins: [] } });
    let page;
    try {
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === origin || url.protocol === 'data:' || url.protocol === 'blob:') await route.continue();
        else { result.blocked.push({ kind: 'HTTP', url: url.href }); await route.abort('blockedbyclient'); }
      });
      await context.routeWebSocket('**/*', socket => {
        result.blocked.push({ kind: 'WebSocket', url: socket.url() });
        socket.close({ code: 1008, reason: 'No network service is part of this harness' });
      });
      context.on('request', request => result.requests.push({ method: request.method(), url: request.url() }));
      context.on('requestfailed', request => result.errors.push(`Request failed: ${request.url()} ${request.failure()?.errorText}`));
      context.on('response', response => { if (response.status() >= 400) result.errors.push(`HTTP ${response.status()}: ${response.url()}`); });
      page = await context.newPage();
      page.on('console', message => result.console.push(`${message.type()}: ${message.text()}`));
      page.on('pageerror', error => result.errors.push(`Page error: ${error.message}`));
      await page.goto(`${origin}/kicad/${item.html}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction(({ save, move }) => {
        const module = window.Module;
        return window.crossOriginIsolated && window.FS && window.wxElementRegistry &&
          ['kicadOpenFile', 'kicadOpenFileBusy', 'kicadCollabGetPos', save, move].every(name => typeof module?.[name] === 'function') &&
          window.wxElementRegistry.findAll({ visible: true }).some(entry => /Frame$/.test(entry.typeName) || (entry.name || '').endsWith('Frame'));
      }, { save: item.save, move: item.move }, { timeout: 180000 });
      result.cross_origin_isolated = await page.evaluate(() => crossOriginIsolated);
      result.open_return = await bounded(page.evaluate(async ({ text, extension }) => {
        const file = `/home/kicad/documents/smoke.${extension}`;
        FS.mkdirTree('/home/kicad/documents'); FS.writeFile(file, text);
        return await Module.kicadOpenFile(file);
      }, { text, extension: item.extension }), 90000, `${label} open`);
      await page.waitForFunction(id => !Module.kicadOpenFileBusy() && /^-?\d+,-?\d+$/.test(Module.kicadCollabGetPos(id)), item.id, { timeout: 30000 });
      const before = await page.evaluate(id => Module.kicadCollabGetPos(id), item.id);
      result.position_before = before;
      if (expectedPosition !== undefined) assert.equal(before, expectedPosition, 'Saved item position must survive a fresh context');
      async function save(suffix) {
        return bounded(page.evaluate(async ({ save, extension, suffix }) => {
          const file = `/home/kicad/documents/${suffix}.${extension}`;
          const outcome = await Module[save](file);
          if (outcome === false) throw new Error('Native save binding rejected the operation');
          return FS.readFile(file, { encoding: 'utf8' });
        }, { save: item.save, extension: item.extension, suffix }), 30000, `${label} save`);
      }
      const baseline = await save('baseline');
      assert(baseline.includes(item.id), 'Native writer must preserve the fixture item UUID');
      await fs.writeFile(path.join(evidence, `${label}-baseline.${item.extension}`), baseline);
      if (edit) {
        const [x, y] = before.split(',').map(Number);
        const dx = 100000, dy = 0;
        const accepted = await bounded(page.evaluate(({ move, id, dx, dy }) => Module[move](id, dx, dy),
          { move: item.move, id: item.id, dx, dy }), 30000, `${label} committed move`);
        assert.equal(accepted, true, 'Native edit helper must accept the live UUID');
        const expected = `${x + dx},${y + dy}`;
        await page.waitForFunction(({ id, expected }) => Module.kicadCollabGetPos(id) === expected,
          { id: item.id, expected }, { timeout: 30000 });
        result.position_after = expected;
        result.edit = { binding: item.move, delta_internal_units: [dx, dy], through_native_commit: true };
      } else result.position_after = before;
      const saved = await save('saved');
      assert(saved.includes(item.id) && saved.length > 100, 'Native save must produce a populated document');
      if (edit) assert.notEqual(saved, baseline, 'The edit must change the native saved document');
      result.saved_sha256 = hashText(saved);
      await fs.writeFile(path.join(evidence, `${label}-saved.${item.extension}`), saved);
      const canvases = await page.locator('canvas').evaluateAll(elements => elements.map((element, index) => {
        const box = element.getBoundingClientRect();
        return { index, width: box.width, height: box.height, visible: getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none' };
      }));
      const canvas = canvases.filter(item => item.visible && item.width > 100 && item.height > 100)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0];
      assert(canvas, 'A visible editor canvas must exist');
      const pixels = await page.locator('canvas').nth(canvas.index).screenshot({ timeout: 30000 });
      await fs.writeFile(path.join(evidence, `${label}-canvas.png`), pixels);
      const png = PNG.sync.read(pixels);
      const colors = new Set();
      for (let offset = 0; offset < png.data.length; offset += 4 * 13) {
        if (png.data[offset + 3]) colors.add(png.data.subarray(offset, offset + 4).toString('hex'));
      }
      assert(colors.size > 1, 'Editor canvas must contain rendered pixel variation');
      result.render = { width: png.width, height: png.height, sampled_colors: colors.size };
      await page.screenshot({ path: path.join(evidence, `${label}-page.png`) });
      assert.equal(result.blocked.length, 0, 'No external request may be attempted');
      assert.equal(result.errors.length, 0, 'No page or network errors may occur');
      assert(!result.console.some(line => /Aborted\(|RuntimeError:|WebAssembly\.RuntimeError/.test(line)), 'No WASM abort or runtime trap');
      result.status = 'PASS';
      // Version observation is recorded separately from the required edit/save check.
      // A failure to expose About does not invent a version or erase completed checks.
      if (!edit && item.name === 'pcb') {
        try {
          const accepted = await page.evaluate(() => Module.kicadTestRunAction('common.SuiteControl.about'));
          assert.equal(accepted, true);
          await page.waitForFunction(() => /Version:\s*\S+/.test(document.body.innerText), null, { timeout: 10000 });
          const body = await page.locator('body').innerText();
          receipt.effective_runtime_version = body.match(/Version:\s*([^\n]+)/)?.[1]?.trim() || null;
          receipt.version_observation = { method: 'compiled editor About dialog', text: receipt.effective_runtime_version };
          await page.screenshot({ path: path.join(evidence, 'compiled-version-about.png') });
        } catch (error) { receipt.version_observation = { method: 'compiled editor About dialog', error: String(error) }; }
      }
      return { saved, position: result.position_after };
    } catch (error) {
      result.failure = String(error.stack || error);
      if (page) await page.screenshot({ path: path.join(evidence, `${label}-failure.png`), timeout: 5000 }).catch(() => {});
      throw error;
    } finally {
      await context.close();
      // Include late requests and the optional About dialog in the network gate.
      if (result.status === 'PASS' && (result.blocked.length || result.errors.length)) {
        result.status = 'FAIL';
        result.failure = 'A late page or network error occurred before the context closed';
        throw new Error(result.failure);
      }
    }
  }
  for (const item of cases) {
    await fs.writeFile(path.join(evidence, `${item.name}-input.${item.extension}`), item.fixture);
    const first = await session(item, item.fixture, undefined, true);
    await session(item, first.saved, first.position, false);
  }
  receipt.status = 'PASS';
} catch (error) {
  receipt.failure = String(error.stack || error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  receipt.finished_utc = new Date().toISOString();
  await writeJSON('server-requests.json', serverRequests);
  await writeJSON('smoke-result.json', receipt);
  console.log(JSON.stringify({ status: receipt.status, browser: engine, version: receipt.effective_runtime_version,
    scenarios: receipt.scenarios.map(item => ({ name: item.name, status: item.status })), e0_qualified: false }, null, 2));
}
