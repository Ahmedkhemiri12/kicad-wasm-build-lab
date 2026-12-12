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
import { execFileSync, spawnSync } from 'node:child_process';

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
const nativeAppRun = process.env.NATIVE_KICAD_APP_RUN;
const nativeRoundtrip = nativeAppRun ? { status: 'NOT_RUN', fixtures: [] } : null;
const started = new Date().toISOString();
const receipt = {
  schema_version: 1, started_utc: started, upstream_commit: pin, browser: engine,
  scope: 'cold browser contexts; upstream harness; real engine open, committed move, save and reopen',
  status: 'FAIL', e0_qualified: false, standalone_studio_tested: false,
  native_desktop_tested: false, collaboration_tested: false, numerical_services_tested: false,
  effective_runtime_version: null, scenarios: [], artifacts: [], harnesses: [],
};
if (nativeRoundtrip) receipt.native_cli_roundtrip = nativeRoundtrip;
await fs.mkdir(evidence, { recursive: true });
let browser;
let server;
let nativeWorkspace;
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

function nativeCommand(args) {
  const command = [nativeAppRun, 'kicad-cli', ...args];
  const result = spawnSync(command[0], command.slice(1), {
    cwd: nativeWorkspace, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, LC_ALL: 'C.UTF-8',
      XDG_CONFIG_HOME: path.join(nativeWorkspace, 'config'),
      XDG_CACHE_HOME: path.join(nativeWorkspace, 'cache'),
      XDG_DATA_HOME: path.join(nativeWorkspace, 'data') },
  });
  return { argv: command, exit_code: result.status, signal: result.signal,
    stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
}

// Deliberately small, locally authored native-format fixtures. No library fetches.
const pcbId = 'c1111111-1111-4111-8111-111111111111';
const schId = 'c2222222-2222-4222-8222-222222222222';
const cases = [
  {
    name: 'pcb', html: 'pcbnew-collab.html', extension: 'kicad_pcb', id: pcbId, nativeKind: 'pcb',
    save: 'kicadSaveBoard', move: 'kicadCollabTestMoveBoardItem',
    fixture: `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
      (general (thickness 1.6)) (paper "A4")
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (37 "F.SilkS" user) (25 "Edge.Cuts" user))
      (setup) (net 0 "")
      (segment (start 50.8 50.8) (end 101.6 50.8) (width 0.4) (layer "F.Cu")
        (net 0) (uuid "${pcbId}")))\n`,
  },
  {
    name: 'schematic', html: 'eeschema.html', extension: 'kicad_sch', id: schId, nativeKind: 'sch',
    save: 'kicadSaveSchematic', move: 'kicadCollabTestMoveSchItem',
    fixture: `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0")
      (uuid "c3333333-3333-4333-8333-333333333333") (paper "A4") (lib_symbols)
      (wire (pts (xy 50.8 50.8) (xy 101.6 50.8))
        (stroke (width 0) (type default)) (uuid "${schId}"))
      (sheet_instances (path "/" (page "1"))))\n`,
  },
];

// Additional pinned source fixtures run only in the manual native CLI check.
const nativeSourceCases = [
  {
    ...cases[1], name: 'copied-symbol', id: 'bbbbbbbb-2222-2222-2222-222222222222',
    sourcePaths: ['tests/kicad/fixtures-integrity/copied-symbol.kicad_sch'],
    initialPosition: '1270000,952500', moveDx: 10000,
    savedFeatures: [['embedded resistor definition', /\(symbol\s+"ecc83-pp:R"/]],
  },
  {
    ...cases[0], name: 'custom-padstack', id: '3a4eafab-d139-4800-b69e-143e1ef40b0a',
    sourcePaths: ['tests/fixtures/padstacks/padstacks_complex.kicad_pcb',
      'tests/fixtures/padstacks/padstacks_complex.kicad_pro'],
    initialPosition: '141960600,108369100',
    savedFeatures: [['embedded custom pad UUID', /\(uuid\s+"?05e66fff-73b7-4418-9e88-371b772d1746"?\s*\)/]],
  },
  {
    ...cases[1], name: 'hierarchy', id: 'a0000000-0000-4000-8000-0000000000a1',
    sourcePaths: ['tests/fixtures/demo/hier/hier.kicad_sch', 'tests/fixtures/demo/hier/power.kicad_sch',
      'tests/fixtures/demo/hier/io.kicad_sch', 'tests/fixtures/demo/hier/io_sub.kicad_sch'],
    initialPosition: '508000,508000', moveDx: 10000,
    savedFeatures: [
      ['Power sheet reference', /\(property\s+"Sheetfile"\s+"power\.kicad_sch"/i],
      ['IO sheet reference', /\(property\s+"Sheetfile"\s+"io\.kicad_sch"/i],
    ],
  },
];

async function loadSourceCase(item) {
  const files = await Promise.all(item.sourcePaths.map(async relativePath => {
    const bytes = await fs.readFile(path.join(source, relativePath));
    const text = bytes.toString('utf8');
    assert(Buffer.from(text, 'utf8').equals(bytes), `Fixture must be UTF-8: ${relativePath}`);
    return { name: path.basename(relativePath), text, path: relativePath,
      bytes: bytes.length, sha256: hashText(bytes) };
  }));
  const [main, ...siblings] = files;
  return { ...item, fixture: main.text, fileName: main.name, siblings,
    sources: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })) };
}

function verifySavedFeatures(item, text) {
  return (item.savedFeatures || []).map(([name, pattern]) => {
    assert(pattern.test(text), `${item.name}: ${name} is missing from the saved file`);
    return name;
  });
}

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

  const activeCases = nativeRoundtrip ? cases.concat(await Promise.all(nativeSourceCases.map(loadSourceCase))) : cases;
  if (nativeRoundtrip) {
    nativeRoundtrip.sources = activeCases.map(item => ({ name: item.name,
      files: item.sources || [{ inline_fixture: true, bytes: Buffer.byteLength(item.fixture), sha256: hashText(item.fixture) }] }));
  }
  const requireFromTests = createRequire(path.join(source, 'tests/package.json'));
  const playwright = requireFromTests('playwright');
  const { PNG } = requireFromTests('pngjs');
  receipt.playwright_version = requireFromTests('playwright/package.json').version;
  const htmlPages = new Map();
  for (const item of activeCases) {
    if (htmlPages.has(`/kicad/${item.html}`)) continue;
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

  async function session(item, text, expectedPosition, edit, phase = edit ? 'edit' : 'reopen') {
    const label = `${item.name}-${phase}`;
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
      result.open_return = await bounded(page.evaluate(async ({ text, name, siblings }) => {
        const directory = '/home/kicad/documents';
        FS.mkdirTree(directory);
        for (const sibling of siblings) FS.writeFile(`${directory}/${sibling.name}`, sibling.text);
        const file = `${directory}/${name}`;
        FS.writeFile(file, text);
        return await Module.kicadOpenFile(file);
      }, { text, name: item.fileName || `smoke.${item.extension}`, siblings: item.siblings || [] }), 90000, `${label} open`);
      await page.waitForFunction(id => !Module.kicadOpenFileBusy() && /^-?\d+,-?\d+$/.test(Module.kicadCollabGetPos(id)), item.id, { timeout: 30000 });
      const before = await page.evaluate(id => Module.kicadCollabGetPos(id), item.id);
      result.position_before = before;
      if (edit && item.initialPosition) assert.equal(before, item.initialPosition, 'Fixture must open at its pinned item position');
      if (expectedPosition !== undefined) assert.equal(before, expectedPosition, 'Saved item position must survive a fresh context');
      async function save(suffix) {
        return bounded(page.evaluate(async ({ save, name, replaceInput }) => {
          const file = `/home/kicad/documents/${name}`;
          // Keep the project basename and sibling paths. Remove the loaded in-memory
          // file first so a silent writer failure cannot read back the prior bytes.
          if (replaceInput && FS.analyzePath(file).exists) FS.unlink(file);
          const outcome = await Module[save](file);
          if (outcome === false) throw new Error('Native save binding rejected the operation');
          return FS.readFile(file, { encoding: 'utf8' });
        }, { save: item.save, name: item.fileName || `${suffix}.${item.extension}`,
          replaceInput: Boolean(item.fileName) }), 30000, `${label} save`);
      }
      const baseline = await save('baseline');
      assert(baseline.includes(item.id), 'Native writer must preserve the fixture item UUID');
      await fs.writeFile(path.join(evidence, `${label}-baseline.${item.extension}`), baseline);
      if (edit) {
        const [x, y] = before.split(',').map(Number);
        const dx = item.moveDx ?? 100000, dy = 0;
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
      if (item.savedFeatures) result.preserved_features = verifySavedFeatures(item, saved);
      if (edit) assert.notEqual(saved, baseline, 'The edit must change the native saved document');
      result.saved_sha256 = hashText(saved);
      const savedPath = path.join(evidence, `${label}-saved.${item.extension}`);
      await fs.writeFile(savedPath, saved);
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
      if (phase === 'reopen' && item.name === 'pcb') {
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
      return { saved, savedPath, savedSha256: result.saved_sha256, position: result.position_after };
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
  const nativeInputs = [];
  for (const item of activeCases) {
    try {
      await fs.writeFile(path.join(evidence, `${item.name}-input.${item.extension}`), item.fixture);
      const first = await session(item, item.fixture, undefined, true);
      await session(item, first.saved, first.position, false);
      if (nativeRoundtrip) nativeInputs.push({ item, first });
    } catch (error) {
      if (!nativeRoundtrip) throw error;
      nativeInputs.push({ item, browser_failure: String(error.stack || error) });
    }
  }
  if (nativeRoundtrip) {
    nativeRoundtrip.status = 'FAIL';
    assert(path.isAbsolute(nativeAppRun) && path.basename(nativeAppRun) === 'AppRun',
      'Provide the absolute AppRun from the verified native reference');
    nativeWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'kicad-native-roundtrip-'));
    for (const directory of ['config', 'cache', 'data']) await fs.mkdir(path.join(nativeWorkspace, directory));
    nativeRoundtrip.version_command = nativeCommand(['version']);
    assert.equal(nativeRoundtrip.version_command.exit_code, 0, 'Native KiCad version command failed');
    nativeRoundtrip.reference_version = nativeRoundtrip.version_command.stdout.trim();
    assert.equal(nativeRoundtrip.reference_version, '10.0.7', 'Exact native KiCad version required');

    for (const { item, first, browser_failure } of nativeInputs) {
      const caseDirectory = path.join(nativeWorkspace, item.name);
      const nativeFile = path.join(caseDirectory, item.fileName || `${item.name}.${item.extension}`);
      const outputName = `${item.name}-native-resaved.${item.extension}`;
      const check = { name: item.name, status: 'FAIL', uuid: item.id };
      nativeRoundtrip.fixtures.push(check);
      if (browser_failure) {
        check.browser_failure = browser_failure;
        continue;
      }
      try {
        check.expected_position = first.position;
        check.input_file = path.basename(first.savedPath);
        check.output_file = outputName;
        await fs.mkdir(caseDirectory);
        for (const sibling of item.siblings || []) {
          const destination = path.join(caseDirectory, sibling.name);
          await fs.writeFile(destination, sibling.text);
          assert.equal(await hashFile(destination), sibling.sha256, 'Native companion file must match the pinned fixture');
        }
        await fs.copyFile(first.savedPath, nativeFile);
        check.input_sha256 = await hashFile(nativeFile);
        assert.equal(check.input_sha256, first.savedSha256, 'Native CLI input must match the browser save');
        check.resave_command = nativeCommand([item.nativeKind, 'upgrade', '--force', nativeFile]);
        assert.equal(check.resave_command.exit_code, 0, `${item.name} native KiCad re-save failed`);
        const nativeBytes = await fs.readFile(nativeFile);
        check.output_sha256 = hashText(nativeBytes);
        await fs.writeFile(path.join(evidence, outputName), nativeBytes);
        const nativeText = nativeBytes.toString('utf8');
        assert(Buffer.from(nativeText, 'utf8').equals(nativeBytes), 'Native KiCad output must be UTF-8');
        if (item.savedFeatures) check.preserved_features = verifySavedFeatures(item, nativeText);
        check.browser_scenario = `${item.name}-native-reopen`;
        const reopened = await session(item, nativeText, first.position, false, 'native-reopen');
        check.reopened_position = reopened.position;
        check.status = 'PASS';
      } catch (error) {
        check.failure = String(error.stack || error);
      }
    }
    assert(nativeRoundtrip.fixtures.every(check => check.status === 'PASS'), 'Native CLI round-trip failed');
    nativeRoundtrip.status = 'PASS';
  }
  receipt.status = 'PASS';
} catch (error) {
  receipt.failure = String(error.stack || error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (nativeWorkspace) {
    await fs.rm(nativeWorkspace, { recursive: true, force: true }).catch(error => {
      nativeRoundtrip.cleanup_error = String(error);
    });
  }
  receipt.finished_utc = new Date().toISOString();
  await writeJSON('server-requests.json', serverRequests);
  await writeJSON('smoke-result.json', receipt);
  const summary = { status: receipt.status, browser: engine, version: receipt.effective_runtime_version,
    scenarios: receipt.scenarios.map(item => ({ name: item.name, status: item.status })), e0_qualified: false };
  if (nativeRoundtrip) {
    summary.native_cli_roundtrip = {
      status: nativeRoundtrip.status, reference_version: nativeRoundtrip.reference_version,
      fixtures: nativeRoundtrip.fixtures.map(fixture => ({ name: fixture.name, status: fixture.status,
        position: fixture.reopened_position, input_sha256: fixture.input_sha256, output_sha256: fixture.output_sha256,
        failure: fixture.failure || fixture.browser_failure || fixture.resave_command?.error,
        native_stderr: fixture.resave_command?.exit_code === 0 ? undefined : fixture.resave_command?.stderr?.slice(-1500) })),
    };
  }
  if (receipt.status !== 'PASS') {
    console.error(JSON.stringify({ failure: receipt.failure,
      scenarios: receipt.scenarios.filter(result => result.status !== 'PASS').map(result => ({
        name: result.name, failure: result.failure,
        errors: result.errors.slice(-8), blocked: result.blocked.slice(-8),
        console: result.console.slice(-12).map(line => line.slice(0, 400)),
      })),
    }, null, 2));
  }
  console.log(JSON.stringify(summary, null, 2));
}
