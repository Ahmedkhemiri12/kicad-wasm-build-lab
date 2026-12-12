import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const project = '/default/projects/gate-a';
const api = '/api/scopes/default/projects/gate-a/files';
const timeout = 180_000;
const files = [
  { tool: 'pcb', label: 'PCB Editor', file: 'gate-a.kicad_pcb',
    uuid: 'a1111111-1111-4111-8111-111111111111', type: 'gr_line' },
  { tool: 'sch', label: 'Schematic Editor', file: 'gate-a.kicad_sch',
    uuid: 'a2222222-2222-4222-8222-222222222223', type: 'symbol' },
];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function parse(text) {
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[()]|[^\s()"]+/g);
  assert(tokens?.length, 'Expected a native KiCad S-expression');
  const stack = [[]];
  for (const token of tokens) {
    if (token === '(') {
      const list = [];
      stack.at(-1).push(list);
      stack.push(list);
    } else if (token === ')') {
      assert(stack.length > 1, 'Unexpected closing parenthesis');
      stack.pop();
    } else {
      stack.at(-1).push(token.startsWith('"') ? token.slice(1, -1) : token);
    }
  }
  assert.equal(stack.length, 1, 'Unclosed parenthesis');
  assert.equal(stack[0].length, 1, 'Expected exactly one top-level expression');
  return stack[0][0];
}

const list = (node, type) => node.filter((child) => Array.isArray(child) && child[0] === type);
function field(node, type) {
  const entries = list(node, type);
  assert.equal(entries.length, 1, 'Expected one ' + type + ' in ' + node[0]);
  return entries[0].slice(1);
}
function property(node, name) {
  const entry = list(node, 'property').find((child) => child[1] === name);
  assert(entry, 'Missing property ' + name);
  return entry[2];
}
function inspectNative(bytes, fixture) {
  const doc = parse(bytes.toString('utf8'));
  assert.equal(doc[0], fixture.tool === 'pcb' ? 'kicad_pcb' : 'kicad_sch');
  const items = list(doc, fixture.type);
  assert.equal(items.length, 1, 'Unexpected fixture object count');
  const item = items[0];
  assert.equal(field(item, 'uuid')[0], fixture.uuid, 'The fixture UUID must survive');
  if (fixture.tool === 'sch') {
    const [x, y, angle] = field(item, 'at').map(Number);
    const library = field(doc, 'lib_symbols');
    assert.equal(library.length, 1, 'The embedded library symbol must survive');
    return {
      x, y, angle,
      libraryItem: field(item, 'lib_id')[0],
      libraryPins: list(library[0], 'symbol').flatMap((unit) =>
        list(unit, 'pin').map((pin) => field(pin, 'number')[0])).sort(),
      reference: property(item, 'Reference'),
      value: property(item, 'Value'),
      pins: list(item, 'pin').map((pin) => [pin[1], field(pin, 'uuid')[0]]).sort(),
    };
  }
  const segments = list(doc, 'segment');
  assert.equal(segments.length, 1, 'The original copper segment must survive');
  const point = (entry, name) => field(entry, name).map(Number);
  const segment = segments[0];
  const strokeWidth = field(item, 'stroke').find((entry) => Array.isArray(entry) && entry[0] === 'width');
  assert(strokeWidth, 'PCB line width must survive');
  return {
    start: point(item, 'start'), end: point(item, 'end'),
    layer: field(item, 'layer')[0], width: Number(strokeWidth[1]),
    copper: {
      uuid: field(segment, 'uuid')[0], start: point(segment, 'start'), end: point(segment, 'end'),
      width: Number(field(segment, 'width')[0]), layer: field(segment, 'layer')[0],
      net: list(segment, 'net')[0]?.[1] || '0',
    },
  };
}

function outbound(origin, url) {
  const parsed = new URL(url);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return false;
  const comparable = parsed.origin.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
  return comparable !== origin;
}

async function currentPosition(page, uuid) {
  return page.evaluate(async (id) => {
    const raw = await window.Module.kicadCollabGetPos(id);
    return raw ? raw.split(',').map(Number) : null;
  }, uuid);
}

async function currentRotation(page, uuid) {
  return page.evaluate(async (id) => {
    const { added } = JSON.parse(await window.Module.kicadCollabSnapshotItems());
    const item = added.find((entry) => entry.id === id || entry.sexpr?.includes(id));
    const at = item?.sexpr.match(/\(lib_id\s+"[^"]+"\)\s*\(at\s+[-\d.]+\s+[-\d.]+\s+([-\d.]+)\)/);
    return at ? Number(at[1]) : null;
  }, uuid);
}

function observe(page, network, phase) {
  page.on('request', (request) => network.push({
    phase, method: request.method(), resourceType: request.resourceType(), url: request.url(),
  }));
  page.on('websocket', (socket) => network.push({ phase, method: 'WS', url: socket.url() }));
  page.on('requestfailed', (request) => network.push({
    phase, method: request.method(), url: request.url(), failure: request.failure()?.errorText,
  }));
}

async function pollEditor(page, evaluate, arg, description, budget = 15_000) {
  // Playwright's browser-side waitForFunction tests the Promise itself for truthiness.
  const deadline = performance.now() + budget;
  do {
    const value = await page.evaluate(evaluate, arg);
    if (value) return value;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(description + ' did not settle on ' + page.url());
}

async function openStandalone(page, baseURL, fixture) {
  await page.goto(new URL(project, baseURL).href, { waitUntil: 'domcontentloaded' });
  const url = new URL(project + '/' + fixture.file, baseURL);
  const link = page.getByRole('link', { name: 'Open in ' + fixture.label, exact: true });
  await link.waitFor({ timeout });
  assert.equal(await link.getAttribute('href'), url.pathname);
  const load = page.waitForResponse((response) =>
    new URL(response.url()).pathname === api + '/' + fixture.file && response.request().method() === 'GET',
  { timeout });
  const [response] = await Promise.all([load, link.click()]);
  assert(response.ok(), 'Standalone document GET returned ' + response.status());
  assert.equal(new URL(page.url()).pathname, url.pathname, 'Unexpected standalone editor path');
  await page.locator('#canvas').waitFor({ state: 'visible', timeout });
  const editor = await pollEditor(page, async (uuid) => {
    const mod = window.Module;
    if (!mod?.kicadOpenFileBusy || !mod.kicadCollabGetPos || document.querySelector('div.inset-0.z-30')) {
      return false;
    }

    const dialogs = window.wxElementRegistry?.findAll({ visible: true }).filter(({ typeName }) =>
      /Dialog/i.test(typeName) && !/Progress|^wxFileDialog$/i.test(typeName))
      .map(({ typeName, label, name }) => ({ typeName, label, name })) ?? [];
    if (dialogs.length) return { title: document.title, dialogs };
    if (await mod.kicadOpenFileBusy()) return false;

    const canvas = [...document.querySelectorAll('[id^="glcanvas-"]')].find((candidate) => {
      const { width, height } = candidate.getBoundingClientRect();
      return width > 0 && height > 0 && getComputedStyle(candidate).display !== 'none';
    });
    const position = canvas && await mod.kicadCollabGetPos(uuid);
    return position ? { title: document.title, dialogs, canvas: canvas.id, position } : false;
  }, fixture.uuid, 'Native fixture open', timeout);
  assert.equal(editor.dialogs.length, 0,
    'Native modal blocked opening the fixture: ' + JSON.stringify(editor));
  return { bytes: await response.body(), revision: await response.headerValue('x-pcbjam-file-revision'), editor };
}

async function canvasPoint(page, world) {
  return page.evaluate(([wx, wy]) => {
    const { cx, cy, scale, w, h } = JSON.parse(window.Module.kicadCollabGetViewport());
    const canvas = [...document.querySelectorAll('[id^="glcanvas-"]')].find((candidate) => {
      const r = candidate.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(candidate).display !== 'none';
    });
    if (!canvas) throw new Error('No visible KiCad GL canvas');
    const r = canvas.getBoundingClientRect();
    const x = r.left + ((wx - cx) * scale + w / 2) * (r.width / w);
    const y = r.top + ((wy - cy) * scale + h / 2) * (r.height / h);
    return { x, y, inside: x > r.left && x < r.right && y > r.top && y < r.bottom };
  }, world);
}

async function waitForSelection(page, uuid) {
  await pollEditor(page, async (id) => JSON.parse(await window.Module.kicadCollabGetSelection()).includes(id),
    uuid, 'Native fixture selection');
}

async function editThroughUi(page, fixture, original) {
  if (fixture.tool === 'sch') {
    assert.equal(await currentRotation(page, fixture.uuid), 0);
    const center = await canvasPoint(page, [original.x * 10_000, original.y * 10_000]);
    assert(center.inside, 'The schematic symbol must be in the viewport');
    await page.mouse.move(center.x, center.y);
    await page.waitForTimeout(350);
    await page.mouse.click(center.x, center.y);
    await page.waitForTimeout(500); // wx canvas focus settles before the native shortcut.
    await page.keyboard.press('Control+a');
    await waitForSelection(page, fixture.uuid);
    await page.keyboard.press('r');
    await pollEditor(page, async (id) => {
      const item = JSON.parse(await window.Module.kicadCollabSnapshotItems()).added
        .find((entry) => entry.id === id || entry.sexpr?.includes(id));
      return Number(item?.sexpr.match(/\(lib_id\s+"[^"]+"\)\s*\(at\s+[-\d.]+\s+[-\d.]+\s+([-\d.]+)\)/)?.[1]) === 90;
    }, fixture.uuid, 'Native schematic rotation');
    return { rotation: await currentRotation(page, fixture.uuid) };
  }

  const before = await currentPosition(page, fixture.uuid);
  const midpoint = original.start.map((value, i) => (value + original.end[i]) * 500_000);
  const point = await canvasPoint(page, midpoint);
  assert(point.inside, 'The PCB line must be in the viewport');
  await page.mouse.move(point.x, point.y);
  // Allow the asyncified wx pointer and keyboard events to settle, as in pcbnew-move.spec.ts.
  await page.waitForTimeout(350);
  await page.mouse.click(point.x, point.y);
  await waitForSelection(page, fixture.uuid);
  await page.keyboard.press('m');
  await page.waitForTimeout(400);
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(150);
  }
  await page.keyboard.press('Enter');
  await pollEditor(page, async ({ uuid, before }) => {
    const [x, y] = (await window.Module.kicadCollabGetPos(uuid)).split(',').map(Number);
    const dx = x - before[0];
    return dx > 0 && Math.abs(y - before[1]) <= dx;
  }, { uuid: fixture.uuid, before }, 'Native PCB move');
  return { before, after: await currentPosition(page, fixture.uuid) };
}

async function saveThroughUi(page, fixture, oldRevision) {
  const put = page.waitForResponse((response) =>
    new URL(response.url()).pathname === api + '/' + fixture.file && response.request().method() === 'PUT',
  { timeout: 30_000 });
  const [response] = await Promise.all([put, page.keyboard.press('Control+s')]);
  const request = response.request();
  assert.equal(await request.headerValue('x-pcbjam-file-source'), 'editor-save');
  assert.equal(await request.headerValue('x-pcbjam-file-revision'), oldRevision, 'Save must use the loaded CAS revision');
  assert(response.ok(), 'Standalone save returned ' + response.status() + ': ' + await response.text());
  const revision = await response.headerValue('x-pcbjam-file-revision');
  assert(/^\d+$/.test(revision ?? '') && Number(revision) > Number(oldRevision), 'Save must advance the revision');
  const bytes = request.postDataBuffer();
  assert(bytes?.length, 'The editor save request must carry native file bytes');
  return { bytes, revision };
}

function verifyEdit(fixture, original, saved, ui) {
  if (fixture.tool === 'sch') {
    assert.equal(ui.rotation, 90);
    assert.deepEqual(saved, { ...original, angle: ui.rotation }, 'Rotating R1 must preserve its position, identity and pins');
    return;
  }
  const delta = ui.after.map((value, i) => (value - ui.before[i]) / 1_000_000);
  assert(delta[0] > 0 && Math.abs(delta[1]) <= delta[0]);
  const translate = (point) => point.map((value, i) => Number((value + delta[i]).toFixed(6)));
  assert.deepEqual(saved, {
    ...original,
    start: translate(original.start), end: translate(original.end),
  }, 'Moving the PCB line must preserve its geometry and the unedited copper segment');
}

export async function gateA(ctx) {
  const evidence = join(ctx.evidence, 'gate-a');
  const nativeEvidence = join(evidence, 'native-roundtrip');
  await mkdir(nativeEvidence, { recursive: true });
  const network = [];
  const report = { status: 'fail', stage: 'native-version', files: [], network };
  const origin = new URL(ctx.baseURL).origin;
  try {
    report.nativeVersion = await ctx.native(['version']);
    assert.equal(report.nativeVersion.stdout.trim(), '10.0.7', 'Exact signed native KiCad CLI version');
    for (const fixture of files) {
      const record = { file: fixture.file };
      report.files.push(record);
      report.stage = 'open standalone fixture ' + fixture.tool;
      const writer = await ctx.newContext('chromium');
      let saved;
      try {
        observe(writer.page, network, report.stage);
        const initial = await openStandalone(writer.page, ctx.baseURL, fixture);
        assert(/^\d+$/.test(initial.revision ?? ''), 'The loaded file must carry a CAS revision');
        record.initial = { revision: initial.revision, sha256: sha256(initial.bytes), editor: initial.editor,
          model: inspectNative(initial.bytes, fixture) };
        await writer.page.screenshot({ path: join(evidence, fixture.tool + '-before.png') });
        report.stage = 'edit standalone fixture ' + fixture.tool;
        record.ui = await editThroughUi(writer.page, fixture, record.initial.model);
        await writer.page.screenshot({ path: join(evidence, fixture.tool + '-edited.png') });
        report.stage = 'save standalone fixture ' + fixture.tool;
        saved = await saveThroughUi(writer.page, fixture, initial.revision);
        record.saved = { revision: saved.revision, sha256: sha256(saved.bytes),
          model: inspectNative(saved.bytes, fixture) };
        assert.notEqual(record.saved.sha256, record.initial.sha256, 'The save must change native file bytes');
        verifyEdit(fixture, record.initial.model, record.saved.model, record.ui);
        await writeFile(join(evidence, fixture.file), saved.bytes);
        await writer.page.screenshot({ path: join(evidence, fixture.tool + '-saved.png') });
      } catch (error) {
        const screenshot = fixture.tool + '-save-failure.png';
        await writer.page.screenshot({ path: join(evidence, screenshot), timeout: 5000 })
          .then(() => { record.failureScreenshot = screenshot; }, () => {});
        throw error;
      } finally {
        await writer.browser.close();
      }

      report.stage = 'verify persistent backend bytes ' + fixture.tool;
      const stored = await ctx.request(api + '/' + fixture.file);
      assert(stored.ok, 'Cannot read saved native file from local backend');
      const storedRevision = stored.headers.get('x-pcbjam-file-revision');
      const storedBytes = Buffer.from(await stored.arrayBuffer());
      record.backend = { revision: storedRevision, sha256: sha256(storedBytes) };
      assert.equal(storedRevision, saved.revision);
      assert.deepEqual(storedBytes, saved.bytes, 'Backend GET must equal the actual save request body');

      report.stage = 'fresh standalone context ' + fixture.tool;
      const reader = await ctx.newContext('chromium');
      try {
        observe(reader.page, network, report.stage);
        const reloaded = await openStandalone(reader.page, ctx.baseURL, fixture);
        assert.equal(reloaded.revision, saved.revision);
        assert.deepEqual(reloaded.bytes, saved.bytes, 'Fresh browser must fetch the saved native file');
        record.freshBrowser = {
          revision: reloaded.revision,
          editor: reloaded.editor,
          sha256: sha256(reloaded.bytes),
          model: fixture.tool === 'sch' ? await currentRotation(reader.page, fixture.uuid)
            : await currentPosition(reader.page, fixture.uuid),
        };
        assert.deepEqual(record.freshBrowser.model, fixture.tool === 'sch' ? record.ui.rotation : record.ui.after,
          'Fresh WASM editor model must reflect the saved edit');
        await reader.page.screenshot({ path: join(evidence, fixture.tool + '-fresh.png') });
      } catch (error) {
        const screenshot = fixture.tool + '-reload-failure.png';
        await reader.page.screenshot({ path: join(evidence, screenshot), timeout: 5000 })
          .then(() => { record.failureScreenshot = screenshot; }, () => {});
        throw error;
      } finally {
        await reader.browser.close();
      }

      report.stage = 'signed native CLI round trip ' + fixture.tool;
      const reserialized = join(nativeEvidence, fixture.file);
      await writeFile(reserialized, saved.bytes);
      const args = [fixture.tool, 'upgrade', '--force', reserialized];
      record.nativeResave = { args, ...await ctx.native(args, { allowFailure: true }) };
      assert.equal(record.nativeResave.code, 0, 'Signed native CLI could not reopen and re-save ' + fixture.file);
      const nativeBytes = await readFile(reserialized);
      record.nativeResave.sha256 = sha256(nativeBytes);
      record.nativeResave.model = inspectNative(nativeBytes, fixture);
      assert.deepEqual(record.nativeResave.model, record.saved.model, 'Native re-save must preserve the fixture objects');
    }
    report.stage = 'external network audit';
    const external = network.filter(({ url }) => outbound(origin, url));
    assert.deepEqual(external, [], 'Standalone sessions attempted external requests');
    report.status = 'pass';
    return report;
  } catch (error) {
    report.error = error.stack ?? String(error);
    throw error;
  } finally {
    report.external = network.filter(({ url }) => outbound(origin, url));
    await writeFile(join(evidence, 'gate-a.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
