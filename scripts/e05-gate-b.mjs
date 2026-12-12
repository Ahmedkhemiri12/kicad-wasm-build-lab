import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('../fixtures/e05/b/', import.meta.url));
const scope = '/api/scopes/default';
const project = 'gate-b';
const projectSource = scope + '/projects/' + project + '/files/';
const libraries = [
  {
    kind: 'symbol', id: 'Device', part: 'R', file: 'R.kicad_sym',
    sha256: 'db1dd3eb60dbcc9e239d107e2d123ee253aefdd841186076e9df39444d4e11c7',
    extension: 'kicad_sch', native: 'sch', editor: 'Schematic Editor',
    dialog: 'DIALOG_SYMBOL_CHOOSER',
    tool: 'eeschema.InteractiveDrawing.placeSymbol', sibling: 'wire',
    baselineId: 'b2222222-2222-4222-8222-222222222222',
  },
  {
    kind: 'footprint', id: 'Resistor_SMD', part: 'R_0603_1608Metric', file: 'R_0603_1608Metric.kicad_mod',
    sha256: '7190ac4a00125b807e54129ef0d87d87f2a658eeb74d025a7028203419b09f23',
    extension: 'kicad_pcb', native: 'pcb', editor: 'PCB Editor',
    dialog: 'FOOTPRINT_CHOOSER_FRAME',
    tool: 'pcbnew.EditorControl.placeFootprint', sibling: 'segment',
    baselineId: 'b3333333-3333-4333-8333-333333333333',
  },
].map(lib => ({
  ...lib,
  mount: lib.id + ':' + lib.part,
  listRoute: scope + '/libs/' + lib.id + '/items',
  bodyRoute: scope + '/libs/' + lib.id + '/items/' + lib.kind + '/' + lib.part,
  filename: project + '.' + lib.extension,
}));

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function json(res, body) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function libraryRoute(req, res, url) {
  if (req.method === 'POST' && url.pathname === scope + '/project-library') {
    json(res, { lib: null });
    return true;
  }
  if (req.method !== 'GET') return false;
  if (url.pathname === scope + '/libs') {
    const kind = url.searchParams.get('kind');
    json(res, libraries.filter(lib => !kind || lib.kind === kind).map(lib => ({
      id: lib.id, name: lib.id, type: 'origin', itemCount: 1,
    })));
    return true;
  }
  for (const lib of libraries) {
    if (url.pathname === lib.listRoute) {
      json(res, [{ kind: lib.kind, name: lib.part }]);
      return true;
    }
    if (url.pathname === lib.bodyRoute) {
      const bytes = await fs.readFile(path.join(fixture, 'libraries', lib.file));
      assert.equal(sha(bytes), lib.sha256, 'Public library bytes at the pinned release digest');
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-store',
      });
      res.end(bytes);
      return true;
    }
  }
  return false;
}

function readNative(bytes, type) {
  const tokens = bytes.toString('utf8').match(/"(?:[^"\\]|\\[\s\S])*"|[()]|[^\s()"]+/g);
  assert(tokens?.length, 'Native file has S-expression tokens');
  const stack = [];
  let result;
  for (const token of tokens) {
    if (token === '(') {
      const node = [];
      if (stack.length) stack.at(-1).push(node);
      else {
        assert(!result, 'Single native document root');
        result = node;
      }
      stack.push(node);
    } else if (token === ')') {
      assert(stack.pop(), 'Balanced S-expression');
    } else {
      assert(stack.length, 'Native token inside its document root');
      stack.at(-1).push(token.startsWith('"') ? token.slice(1, -1) : token);
    }
  }
  assert.equal(stack.length, 0, 'Native document closed');
  assert.equal(result?.[0], type, 'Native document type');
  return result;
}

const rows = (parent, key) => parent?.filter(item => Array.isArray(item) && item[0] === key) ?? [];
const row = (parent, key) => rows(parent, key)[0];
const value = (parent, key) => row(parent, key)?.[1];
const numbers = (parent, key) => (row(parent, key)?.slice(1) ?? []).map(Number);
const property = (parent, key) => rows(parent, 'property').find(item => item[1] === key)?.[2];

function design(bytes, lib, expectPlacement) {
  const root = readNative(bytes, lib.extension);
  const original = rows(root, lib.sibling).find(item => value(item, 'uuid') === lib.baselineId);
  assert(original, 'Pre-existing project item survives with the same UUID');
  if (lib.kind === 'symbol') {
    const baseline = rows(row(original, 'pts'), 'xy').map(point => point.slice(1).map(Number));
    assert.deepEqual(baseline, [[50.8, 50.8], [101.6, 50.8]]);
    const embedded = rows(row(root, 'lib_symbols'), 'symbol');
    const placements = rows(root, 'symbol');
    assert.equal(embedded.length, Number(expectPlacement), 'Expected only the embedded placed symbol definition');
    assert.equal(placements.length, Number(expectPlacement), 'Expected exactly the committed symbol placement');
    if (!expectPlacement) return { baseline };
    const [instance] = placements;
    assert.equal(value(instance, 'lib_id'), lib.mount);
    assert.equal(embedded[0][1], lib.mount);
    const pins = rows(embedded[0], 'symbol').flatMap(unit => rows(unit, 'pin'))
      .map(pin => ({
        number: value(pin, 'number'), type: pin[1], shape: pin[2], at: numbers(pin, 'at'),
        length: Number(value(pin, 'length')),
      })).sort((a, b) => a.number.localeCompare(b.number));
    assert.deepEqual(pins, [
      { number: '1', type: 'passive', shape: 'line', at: [0, 3.81, 270], length: 1.27 },
      { number: '2', type: 'passive', shape: 'line', at: [0, -3.81, 90], length: 1.27 },
    ], 'Official resistor pin identities and geometry survive');
    const placement = { id: value(instance, 'uuid'), at: numbers(instance, 'at'),
      reference: property(instance, 'Reference'), libId: lib.mount, pins };
    assert(placement.id && /^R(?:\d+|\?)$/.test(placement.reference), 'Resistor instance has native identity');
    assert(placement.at.length >= 2 && placement.at.every(Number.isFinite), 'Resistor has valid native coordinates');
    return { baseline, placement };
  }

  const baseline = {
    start: numbers(original, 'start'), end: numbers(original, 'end'),
    width: Number(value(original, 'width')), layer: value(original, 'layer'),
  };
  assert.deepEqual(baseline, { start: [50.8, 50.8], end: [101.6, 50.8], width: 0.4, layer: 'F.Cu' });
  const placements = rows(root, 'footprint');
  assert.equal(placements.length, Number(expectPlacement), 'Expected exactly the committed footprint placement');
  if (!expectPlacement) return { baseline };
  const [instance] = placements;
  assert([lib.part, lib.mount].includes(instance[1]), 'Native footprint identity matches the served library part');
  const pads = rows(instance, 'pad').map(pad => ({
    number: pad[1], type: pad[2], shape: pad[3], at: numbers(pad, 'at'),
    size: numbers(pad, 'size'), layers: row(pad, 'layers')?.slice(1).sort(),
  })).sort((a, b) => a.number.localeCompare(b.number));
  assert.deepEqual(pads.map(pad => [pad.number, pad.type, pad.shape]),
    [['1', 'smd', 'roundrect'], ['2', 'smd', 'roundrect']], 'Official footprint preserves both pad identities');
  assert.deepEqual(pads.map(pad => [pad.at.slice(0, 2), pad.size, pad.layers]), [
    [[-0.825, 0], [0.8, 0.95], ['F.Cu', 'F.Mask', 'F.Paste']],
    [[0.825, 0], [0.8, 0.95], ['F.Cu', 'F.Mask', 'F.Paste']],
  ], 'Official footprint pad geometry and layers survive');
  const placement = { id: value(instance, 'uuid'), at: numbers(instance, 'at'),
    libId: instance[1], reference: property(instance, 'Reference'), layer: value(instance, 'layer'), pads };
  assert(placement.id && placement.layer === 'F.Cu', 'Footprint has native identity and front layer');
  assert(placement.at.length >= 2 && placement.at.every(Number.isFinite), 'Footprint has valid native coordinates');
  return { baseline, placement };
}

async function until(page, description, probe, timeout = 60_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert(last, description + ' (' + timeout + ' ms)');
}

function observe(page) {
  const traffic = [];
  const libraryBodies = new Map();
  const related = url => url.pathname.startsWith(scope + '/libs') || url.pathname.startsWith(projectSource);
  page.on('request', request => {
    const url = new URL(request.url());
    if (related(url)) traffic.push({ event: 'request', method: request.method(), url: url.href });
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (related(url)) traffic.push({ event: 'failed', method: request.method(),
      url: url.href, error: request.failure()?.errorText });
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (related(url)) traffic.push({ event: 'response', method: response.request().method(),
      url: url.href, status: response.status() });
    if (libraries.some(lib => lib.bodyRoute === url.pathname)) {
      libraryBodies.set(url.pathname, response.body().then(bytes => ({
        status: response.status(), sha256: sha(bytes), bytes: bytes.length,
      }), error => ({ status: response.status(), error: error.message })));
    }
  });
  return { traffic, libraryBodies };
}

const addCenter = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });

async function rect(page, target) {
  return page.evaluate(target => window.__pcbjamOverlay?.resolve(target)?.rect ?? null, target);
}

async function editorItems(page, kind) {
  return page.evaluate(kind => kind === 'symbol'
    ? JSON.parse(window.Module.kicadSheetSymbols())
    : JSON.parse(window.Module.kicadBoardStatus()).footprints, kind);
}

async function open(page, lib) {
  const response = await page.goto('/default/projects/' + project + '/' + lib.filename + '?overlayDemo',
    { waitUntil: 'domcontentloaded', timeout: 120_000 });
  assert(response?.ok(), 'Standalone editor navigation succeeds');
  await page.waitForFunction(({ editor, kind }) => document.title.includes(editor) &&
    typeof window.Module?.[kind === 'symbol' ? 'kicadSheetSymbols' : 'kicadBoardStatus'] === 'function' &&
    !!window.__pcbjamOverlay && !document.querySelector('div.inset-0.z-30'),
  lib, { timeout: 170_000 });
  await page.locator('#canvas').waitFor({ state: 'visible', timeout: 30_000 });
}

async function place(page, lib, evidence, traffic, libraryBodies) {
  const toolbar = addCenter(await until(page, 'Native toolbar resolves ' + lib.tool,
    () => rect(page, 'tool:' + lib.tool)));
  const before = traffic.filter(event =>
    event.event === 'request' && libraries.some(item => new URL(event.url).pathname === item.bodyRoute));
  assert.deepEqual(before, [], 'Cold editor has fetched no library item bodies before opening its chooser');
  const bounds = await page.locator('#canvas').boundingBox();
  assert(bounds, 'Canvas provides physical placement coordinates');
  const point = { x: bounds.x + bounds.width * 0.45, y: bounds.y + bounds.height * 0.53 };
  const start = traffic.length;
  await page.mouse.click(toolbar.x, toolbar.y);
  await page.mouse.click(point.x, point.y);

  let probe = 0;
  const search = await until(page, 'Native chooser search is uncovered after lazy hydration', async () => {
    await page.mouse.move(point.x + (++probe % 5) * 3, point.y + (probe % 3) * 3);
    return page.evaluate(dialog => {
      const info = window.__pcbjamOverlay?.resolve('dialog:' + dialog + '/control:searchctrl')?.rect;
      if (!info) return null;
      const x = info.x + info.width / 2;
      const y = info.y + info.height / 2;
      return document.elementFromPoint(x, y)?.tagName === 'INPUT' ? { x, y } : null;
    }, lib.dialog);
  }, 135_000);
  const request = traffic.slice(start).find(event =>
    event.event === 'request' && event.method === 'GET' && new URL(event.url).pathname === lib.bodyRoute);
  assert(request, 'Opening the native chooser produces a real lazy per-item HTTP GET');
  const served = await libraryBodies.get(lib.bodyRoute);
  assert.equal(served?.status, 200, 'The lazy HTTP item response was successful');
  assert.equal(served.sha256, lib.sha256, 'Chooser received the exact official library bytes');
  assert(served.bytes > 0, 'Chooser received a nonempty native library body');
  await page.mouse.click(search.x, search.y);
  await page.keyboard.type(lib.part, { delay: 50 });
  await until(page, 'Native chooser selected the served library entry ' + lib.part, async () => {
    await page.mouse.move(search.x + (++probe % 5) * 3, search.y + 55);
    return page.evaluate(part => window.wxElementRegistry
      ?.findAllRendered?.({ elementType: 'dataviewitem', subType: 'selected' })
      .some(item => item.label === part), lib.part);
  }, 45_000);
  await page.screenshot({ path: path.join(evidence, lib.kind + '-chooser.png') });

  // Search auto-selects the exact item. A second row click can clear that selection.
  const accept = addCenter(await until(page, 'Native chooser OK button',
    () => rect(page, 'dialog:' + lib.dialog + '/control:button:OK')));
  await page.mouse.click(accept.x, accept.y);
  const drop = { x: point.x, y: point.y + 40 };
  await until(page, 'Native tool resumes after chooser confirmation', async () => {
    await page.mouse.move(drop.x + (++probe % 3) * 2, drop.y);
    return page.evaluate(({ dialog, kind }) =>
      !window.__pcbjamOverlay.openDialog(dialog) && (kind === 'footprint' ||
        !window.wxElementRegistry.findAll({ visible: true }).some(el => el.label === 'No objects selected')), lib);
  });
  await page.mouse.move(drop.x, drop.y);
  await page.mouse.click(drop.x, drop.y);
  await page.keyboard.press('Escape');
  const readPlaced = () => editorItems(page, lib.kind);
  await until(page, 'Native editor reports the placed ' + lib.mount, async () =>
    (await readPlaced()).some(item => lib.kind === 'symbol' ? item.libId === lib.mount
      : [lib.part, lib.mount].includes(item.fpid)));
  await page.screenshot({ path: path.join(evidence, lib.kind + '-placed.png') });
  return { served, request, editorItems: await readPlaced() };
}

async function download(request, filename) {
  const response = await request(projectSource + filename);
  assert.equal(response.status, 200, 'Backend GET acknowledges ' + filename);
  return Buffer.from(await response.arrayBuffer());
}

export async function gateB(ctx) {
  const { evidence, native, newContext, request } = ctx;
  const output = path.join(evidence, 'gate-b');
  await fs.mkdir(output, { recursive: true });
  const receipt = {
    status: 'FAIL',
    scope: 'Cold standalone native chooser hydration from allowlisted loopback HTTP; independent symbol and footprint placement; persisted-file native round-trip.',
    audit: {
      config: 'VITE_LIBS_SOURCE=remote, VITE_DOC_SOURCE=api, VITE_MODELS_SOURCE=off',
      paths: ['web/standalone/src/wasm/boot.ts', 'web/standalone/src/wasm/libs/remote-source.ts',
        'web/pcbjam-shared/src/index.ts', 'web/backend/src/server.ts'],
      protocol: 'Dedicated list route per library and separate raw text body route per item. Native cold chooser hydrates the requested library kind. The two items begin outside the project.',
      optionalModels: 'The stock footprint text names a local KICAD10_3DMODEL_DIR model. Models are disabled in this qualification.',
    },
    cases: [],
  };
  try {
    for (const lib of libraries) {
      const trial = { kind: lib.kind, part: lib.mount, status: 'FAIL', stage: 'baseline', requests: [], reopenRequests: [] };
      receipt.cases.push(trial);
      const initial = await download(request, lib.filename);
      assert(!initial.includes(lib.part === 'R' ? 'Device:R' : lib.part), 'Target is absent from initial project');
      trial.initial = { sha256: sha(initial), design: design(initial, lib, false) };

      trial.stage = 'standalone-chooser';
      const client = await newContext('chromium', { viewport: { width: 1440, height: 900 } });
      try {
        const { page } = client;
        const { traffic, libraryBodies } = observe(page);
        trial.requests = traffic;
        await open(page, lib);
        assert.deepEqual(await editorItems(page, lib.kind), [], 'Native project starts without pre-embedded components');
        trial.placement = await place(page, lib, output, traffic, libraryBodies);
        trial.stage = 'save-editor-put';
        const save = page.waitForResponse(response => {
          const upload = response.request();
          return upload.method() === 'PUT' && new URL(response.url()).pathname === projectSource + lib.filename;
        }, { timeout: 50_000 });
        const [, response] = await Promise.all([page.keyboard.press('Control+s'), save]);
        const upload = response.request();
        assert(response.ok(), 'Editor-originated backend PUT succeeded, HTTP ' + response.status());
        assert.equal(await upload.headerValue('x-pcbjam-file-source'), 'editor-save', 'Actual standalone edit save provenance header');
        const uploaded = upload.postDataBuffer();
        assert(uploaded?.length, 'Save PUT contains nonempty native bytes');
        trial.upload = { url: response.url(), status: response.status(), bytes: uploaded.length,
          sha256: sha(uploaded), revision: await response.headerValue('x-pcbjam-file-revision') };
      } finally {
        await client.browser.close();
      }

      trial.stage = 'backend-integrity';
      const saved = await download(request, lib.filename);
      const after = design(saved, lib, true);
      trial.saved = { sha256: sha(saved), design: after };
      assert.equal(trial.saved.sha256, trial.upload.sha256, 'Backend persisted exactly the bytes from the editor PUT');
      assert.deepEqual(after.baseline, trial.initial.design.baseline, 'Pre-existing native item survives web placement and save');
      await fs.writeFile(path.join(output, lib.filename), saved);

      trial.stage = 'native-cli-round-trip';
      const nativeFolder = path.join(output, 'native-resave');
      await fs.mkdir(nativeFolder, { recursive: true });
      const nativeFile = path.join(nativeFolder, lib.filename);
      await fs.writeFile(path.join(nativeFolder, project + '.kicad_pro'), await download(request, project + '.kicad_pro'));
      await fs.writeFile(nativeFile, saved);
      trial.nativeCommand = [lib.native, 'upgrade', '--force', lib.filename];
      trial.native = await native([lib.native, 'upgrade', '--force', nativeFile]);
      const rewritten = await fs.readFile(nativeFile);
      const nativeDesign = design(rewritten, lib, true);
      trial.nativeOutput = { sha256: sha(rewritten), design: nativeDesign };
      assert.deepEqual(nativeDesign, after, 'Native CLI round-trip preserved placement, pad/pin inventory and baseline geometry');

      trial.stage = 'fresh-context-reload';
      const reopen = await newContext('chromium', { viewport: { width: 1440, height: 900 } });
      try {
        const { page } = reopen;
        trial.reopenRequests = observe(page).traffic;
        await open(page, lib);
        const items = await until(page, 'Fresh standalone context reopens the backend-saved placement', async () => {
          const items = await editorItems(page, lib.kind);
          return items.some(item => lib.kind === 'symbol' ? item.libId === lib.mount
            : [lib.part, lib.mount].includes(item.fpid)) ? items : null;
        });
        trial.reopenedItems = items;
        await page.screenshot({ path: path.join(output, lib.kind + '-reloaded.png') });
      } finally {
        await reopen.browser.close();
      }
      trial.status = 'PASS';
      trial.stage = 'complete';
    }
    receipt.status = 'PASS';
    return receipt;
  } catch (error) {
    receipt.error = error.stack ?? String(error);
    throw error;
  } finally {
    await fs.writeFile(path.join(output, 'gate-b.json'), JSON.stringify(receipt, null, 2) + '\n');
  }
}
