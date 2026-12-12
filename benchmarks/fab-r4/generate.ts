import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { starterKit, type CatalogPart } from '../../fabric-electronics-lab/src/catalog/index.js';
import { PinnedLibraries } from '../../fabric-electronics-lab/tests/catalog/native-fixture.js';
import { copperLayers, dimensions, holes, placementPlan, sharedParts, sheets, spice,
  type Placement, type SheetName } from './design.js';
import { routeBoard, type PadSite, type Point } from './router.js';
import { createPinnedGitFetcher } from './asset-fallback.js';
import { box, placeFootprints } from './placement.js';
import { positionSilkReferences } from './silk.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The benchmark is generated on GitHub Actions');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a GitHub-hosted runner');
assert(process.argv[2], 'Provide the benchmark output directory');
const out = resolve(process.argv[2]);
await mkdir(join(out, 'models'), { recursive: true });

type Node = string | Node[];
type List = Node[];
interface Kit {
  tag: string;
  parts: (CatalogPart & { key: string })[];
}
interface Asset {
  source: string;
  sha256: string;
  bytes: number;
}
interface BoundPart {
  catalog: CatalogPart | null;
  symbolRef: string;
  symbol: List;
  footprintRef?: string;
  footprint?: List;
}
const version = '10.0.7';
const basenameNative = 'fab-r4';
const benchId = 'fab-r4-ctrl-v1';
const kit = JSON.parse(await readFile(new URL('../../fabric-electronics-lab/src/catalog/fab-r4-kit.json', import.meta.url), 'utf8')) as Kit;
let queuedFetch: Promise<unknown> = Promise.resolve();
let nextRequestAt = 0;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fetchRawPinned: typeof fetch = (resource, options) => {
  const request = queuedFetch.then(async () => {
    for (let attempt = 0; ; attempt++) {
      const remaining = nextRequestAt - Date.now();
      if (remaining > 0) await sleep(remaining);
      nextRequestAt = Date.now() + 230;
      let response: Response;
      try {
        response = await fetch(resource, { ...options, signal: AbortSignal.timeout(35_000) });
      } catch (error) {
        if (attempt === 5) throw error;
        await sleep(Math.min(45_000, 2_500 * 2 ** attempt));
        continue;
      }
      if ((response.status !== 429 && response.status < 500) || attempt === 5) return response;
      await response.body?.cancel();
      const retryAfter = response.headers.get('retry-after');
      const retry = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 :
        retryAfter ? Date.parse(retryAfter) - Date.now() : Number.NaN;
      const backoff = Math.min(60_000, Math.max(6_000, Number.isFinite(retry) ? retry : 5_000 * 2 ** attempt));
      nextRequestAt = Date.now() + backoff;
      console.log('Pinned GitLab source returned HTTP ' + response.status + '; waiting ' + backoff + ' ms before retry');
    }
  });
  queuedFetch = request.catch(() => undefined);
  return request;
};
const libraryFiles: Record<string, Asset> = {};
const byId = new Map(starterKit.parts.map(part => [part.id, part]));
const wantedParts = new Map<string, CatalogPart>([
  ...kit.parts.map(part => [part.key, part] as const),
  ...Object.entries(sharedParts).map(([key, id]) => [key, byId.get(id)!] as const),
]);
const gitCache = process.env.E5_KICAD_GIT_CACHE;
const placementKeys = new Set(placementPlan.map(item => item.part));
const pairOfMechanicalFootprints = ['TestPoint:TestPoint_Pad_D1.5mm', 'MountingHole:MountingHole_3.2mm_M3'] as const;
const selectedParts = [...wantedParts.entries()].filter(([key]) => placementKeys.has(key)).map(([, part]) => part);
const referencePath = (reference: string, directoryExtension: string, fileExtension: string) => {
  const [library, identity] = reference.split(':');
  assert(library && identity, 'Invalid catalog library reference ' + reference);
  return library + directoryExtension + '/' + identity + fileExtension;
};
const fetchPinned = gitCache ? await createPinnedGitFetcher(gitCache, {
  'kicad-symbols': { commit: starterKit.library_commits.symbols, paths: [
    ...selectedParts.filter(part => !part.symbol_ref.startsWith('FabR4_Devices:'))
      .map(part => referencePath(part.symbol_ref, '.kicad_symdir', '.kicad_sym')),
    'power.kicad_symdir/PWR_FLAG.kicad_sym',
    'Connector.kicad_symdir/TestPoint.kicad_sym',
    'Regulator_Linear.kicad_symdir/AP1117-15.kicad_sym',
    'Power_Protection.kicad_symdir/USBLC6-2P6.kicad_sym',
    'Amplifier_Current.kicad_symdir/INA180A1.kicad_sym',
  ] },
  'kicad-footprints': { commit: starterKit.library_commits.footprints,
    paths: [...selectedParts.map(part => part.footprint_ref), ...pairOfMechanicalFootprints]
      .map(ref => referencePath(ref, '.pretty', '.kicad_mod')) },
  'kicad-packages3D': { commit: starterKit.library_commits.models, paths: selectedParts.map(part => part.step_model) },
}) : fetchRawPinned;
const auth = new PinnedLibraries(fetchPinned);
const quote = (item: string) => JSON.stringify(item);
const text = (value: Node | undefined) => {
  assert.equal(typeof value, 'string', 'Expected native CAD scalar');
  const scalar = value as string;
  return scalar.startsWith('"') ? JSON.parse(scalar) as string : scalar;
};
const field = (parent: List, key: string) => fields(parent, key)[0];
const fields = (parent: List, key: string) => parent.filter((child): child is List => Array.isArray(child) && child[0] === key);
const render = (node: Node): string => Array.isArray(node) ? '(' + node.map(render).join(' ') + ')' : node;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const uuid = (id: string) => {
  const d = digest('FAB-R4 v1 ' + id);
  return quote(d.slice(0, 8) + '-' + d.slice(8, 12) + '-4' + d.slice(13, 16) + '-8' + d.slice(17, 20) + '-' + d.slice(20, 32));
};
const round = (value: number) => Number(value.toFixed(5)).toString();
const pinLabels: Record<string, readonly [string, string, string][]> = {
  TPS54360B: [
    ['1', 'BOOT', 'passive'], ['2', 'VIN', 'power_in'], ['3', 'EN', 'input'], ['4', 'RT_CLK', 'passive'],
    ['5', 'FB', 'input'], ['6', 'COMP', 'passive'], ['7', 'GND', 'power_in'], ['8', 'SW', 'output'],
    ['9', 'PowerPAD', 'power_in'],
  ],
  SN74LVC08A: [
    ['1', '1A', 'input'], ['2', '1B', 'input'], ['3', '1Y', 'output'],
    ['4', '2A', 'input'], ['5', '2B', 'input'], ['6', '2Y', 'output'], ['7', 'GND', 'power_in'],
    ['8', '3Y', 'output'], ['9', '3A', 'input'], ['10', '3B', 'input'],
    ['11', '4Y', 'output'], ['12', '4A', 'input'], ['13', '4B', 'input'], ['14', 'VCC', 'power_in'],
  ],
  TC4427A: [
    ['1', 'NC1', 'no_connect'], ['2', 'INA', 'input'], ['3', 'GND', 'power_in'], ['4', 'INB', 'input'],
    ['5', 'OUTB', 'output'], ['6', 'VDD', 'power_in'], ['7', 'OUTA', 'output'], ['8', 'NC2', 'no_connect'],
  ],
};
const font: List = ['effects', ['font', ['size', '1.27', '1.27']]];

function schematicProperty(key: string, value: string, x: number, y: number, hide: boolean): List {
  return ['property', quote(key), quote(value), ['at', round(x), round(y), '0'],
    ...(hide ? [['hide', 'yes']] : []), ['show_name', 'no'], ['do_not_autoplace', 'no'], font];
}

function customSymbol(part: CatalogPart): List {
  const name = part.symbol_ref.split(':')[1];
  const pins = pinLabels[name];
  assert(pins, 'Unknown custom symbol ' + part.symbol_ref);
  const height = Math.ceil(pins.length / 2) * 1.27 + 2.54;
  const left = Math.ceil(pins.length / 2);
  return ['symbol', quote(name), ['pin_names', ['offset', '1.016']],
    ['in_bom', 'yes'], ['on_board', 'yes'],
    schematicProperty('Reference', 'U', 0, height + 2.54, false),
    schematicProperty('Value', name, 0, -height - 2.54, false),
    schematicProperty('Footprint', part.footprint_ref, 0, 0, true),
    schematicProperty('Datasheet', part.supplier_url, 0, 0, true),
    ['symbol', quote(name + '_0_1'),
      ['rectangle', ['start', '-10.16', round(height)], ['end', '10.16', round(-height)], ['stroke', ['width', '0.254'], ['type', 'default']],
        ['fill', ['type', 'background']]]],
    ['symbol', quote(name + '_1_1'), ...pins.map(([number, label, type], index): List => {
      const row = index % left;
      return ['pin', type, 'line', ['at', index < left ? '-12.7' : '12.7', round(height - 2.54 - row * 2.54),
        index < left ? '0' : '180'], ['length', '2.54'], ['name', quote(label), font], ['number', quote(number), font]];
    })]];
}

async function downloadModel(part: CatalogPart) {
  const source = 'https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/' + starterKit.library_commits.models + '/' +
    part.step_model.split('/').map(encodeURIComponent).join('/');
  const path = 'models/' + basename(part.step_model).replace(/[^A-Za-z0-9._-]/g, '_');
  const response = await fetchPinned(source);
  assert(response.ok, 'Pinned STEP source HTTP ' + response.status + ': ' + source);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.length > 10 && bytes.length < 16 * 1024 * 1024 && bytes.toString('utf8', 0, 128).includes('ISO-10303-21;'),
    'Invalid STEP asset from ' + source);
  assert.match(bytes.toString('utf8'), /END-ISO-10303-21;\s*$/);
  await writeFile(join(out, path), bytes);
  libraryFiles[path] = { source, bytes: bytes.length, sha256: digest(bytes) };
  return path;
}

type FootprintVariant = { reason: string; footprint: List };
const footprintVariants = new Map<string, FootprintVariant>();
function variantFor(reference: string, original: List): List {
  if (reference === 'RF_Module:ESP32-S3-WROOM-1') {
    const footprint = structuredClone(original);
    const keepout = fields(footprint, 'zone').find(zone => field(zone, 'keepout'));
    assert(keepout, 'Expected ESP32-S3 vendor antenna keepout');
    const active: Set<string> = new Set(copperLayers.map(copper => copper.name));
    const layers = field(keepout, 'layers');
    assert(layers, 'Expected ESP32-S3 vendor copper-layer mask');
    layers.splice(1, layers.length - 1, ...layers.slice(1).filter(name => active.has(text(name))));
    assert.equal(layers.length, 5);
    footprintVariants.set(reference, { footprint, reason: 'Restrict antenna keepout layer mask to the four physical copper layers' });
    return footprint;
  }
  if (reference === 'Connector_USB:USB_C_Receptacle_GCT_USB4085') {
    const footprint = structuredClone(original);
    // The PCB-edge datum is at y=6.1 mm in the stock footprint. Interior
    // silkscreen ends 0.35 mm short of that datum, including stroke room.
    const limit = 5.75;
    const clipped: List = footprint.filter(node => {
      if (!Array.isArray(node) || node[0] !== 'fp_line' || field(node, 'layer')?.[1] !== quote('F.SilkS')) return true;
      const start = field(node, 'start')!, end = field(node, 'end')!;
      const sy = Number(text(start[2])), ey = Number(text(end[2]));
      if (sy > limit && ey > limit) return false;
      if (sy <= limit && ey <= limit) return true;
      const sx = Number(text(start[1])), ex = Number(text(end[1]));
      const crossing = round(sx + (ex - sx) * (limit - sy) / (ey - sy));
      const outside = sy > limit ? start : end;
      outside.splice(1, 2, crossing, round(limit));
      return true;
    });
    footprintVariants.set(reference, { footprint: clipped, reason: 'Trim silkscreen at the manufacturer PCB-edge datum, leaving pads and body unchanged' });
    return clipped;
  }
  return original;
}

const bindings = new Map<string, BoundPart>();
const modelPaths = new Map<string, Promise<string>>();
const hardware = new Set(placementPlan.map(item => item.part));
for (const key of hardware) {
  if (key === 'flag' || key === 'testpoint') continue;
  const catalog = wantedParts.get(key);
  assert(catalog, 'Missing inventory part ' + key);
  console.log('Acquiring ' + catalog.mpn + ' / ' + catalog.footprint_ref);
  if (!modelPaths.has(catalog.step_model)) modelPaths.set(catalog.step_model, downloadModel(catalog));
  const symbol = catalog.symbol_ref.startsWith('FabR4_Devices:') ? Promise.resolve(customSymbol(catalog)) : auth.symbol(catalog.symbol_ref);
  const [librarySymbol, footprint] = await Promise.all([symbol, auth.footprint(catalog), modelPaths.get(catalog.step_model)]);
  bindings.set(key, { catalog, symbolRef: catalog.symbol_ref, symbol: librarySymbol,
    footprintRef: catalog.footprint_ref, footprint: variantFor(catalog.footprint_ref, footprint) });
}
bindings.set('flag', { catalog: null, symbolRef: 'power:PWR_FLAG', symbol: await auth.symbol('power:PWR_FLAG') });
bindings.set('testpoint', {
  catalog: null, symbolRef: 'Connector:TestPoint', symbol: await auth.symbol('Connector:TestPoint'),
  footprintRef: pairOfMechanicalFootprints[0],
  footprint: await auth.footprintByRef(pairOfMechanicalFootprints[0]),
});
const holeFootprint = await auth.footprintByRef(pairOfMechanicalFootprints[1]);

const rootUuid = uuid('root');
const sheetId = (name: SheetName) => uuid('sheet/' + name);
const sheetPath = (name: SheetName) => quote('/' + JSON.parse(rootUuid) + '/' + JSON.parse(sheetId(name)));
const top = '(kicad_sch (version 20260306) (generator "eeschema") (generator_version "10.0")';
const inheritance = (input: BoundPart): List => ['symbol', quote(input.symbolRef), ...input.symbol.slice(2)];
const edges = (x: number, y: number): List => ['xy', round(x), round(y)];
const anchorFor = (index: number) => [26.67 + (index % 7) * 57.15, 25.4 + Math.floor(index / 7) * 43.18] as const;

function schematicParts(item: Placement, index: number) {
  const part = bindings.get(item.part)!;
  const [x, y] = anchorFor(index);
  const allPins = fields(part.symbol, 'symbol').flatMap(node => fields(node, 'pin'));
  const allPinIds = new Set(allPins.map(pin => text(field(pin, 'number')?.[1])));
  for (const number of Object.keys(item.pins)) assert(allPinIds.has(number),
    'No library pin ' + item.ref + '.' + number + ' for schematic net ' + item.pins[number]);
  const realBOM = part.catalog !== null;
  const value = part.catalog?.specs.value ?? (item.part === 'testpoint' ? 'TestPoint' : 'PWR_FLAG');
  const info: Record<string, string> = {
    Reference: item.ref, Value: value, Footprint: part.footprintRef ?? '', Datasheet: part.catalog?.supplier_url ?? '',
  };
  if (part.catalog) {
    info.MPN = part.catalog.mpn;
    info.Supplier = part.catalog.supplier;
    info['Supplier SKU'] = part.catalog.supplier_sku;
  }
  const sheetPathValue = sheetPath(item.sheet);
  const symbol: List = ['symbol', ['lib_id', quote(part.symbolRef)], ['at', round(x), round(y), '0'],
    ['unit', '1'], ['body_style', '1'], ['exclude_from_sim', 'no'], ['in_bom', realBOM ? 'yes' : 'no'],
    ['on_board', item.part === 'flag' ? 'no' : 'yes'], ['in_pos_files', realBOM ? 'yes' : 'no'], ['dnp', 'no'],
    ['uuid', uuid('symbol/' + item.ref)],
    ...Object.entries(info).map(([k, v], i) => schematicProperty(k, v, x, y - 11.43 + i * 1.27, i > 1 || item.part === 'flag')),
    ...[...allPinIds].map((number): List => ['pin', quote(number), ['uuid', uuid('pin/' + item.ref + '/' + number)]]),
    ['instances', ['project', quote(basenameNative), ['path', sheetPathValue, ['reference', quote(item.ref)], ['unit', '1']]]]];
  const endpointSignals = new Map<string, string | undefined>();
  const wiring: List[] = [];
  for (const pin of allPins) {
    const number = text(field(pin, 'number')?.[1]);
    const [px, py, theta] = field(pin, 'at')!.slice(1).map(a => Number(text(a)));
    const ax = x + px;
    const ay = y - py;
    const signal = item.pins[number];
    const end = round(ax) + '/' + round(ay);
    if (endpointSignals.has(end)) {
      assert(endpointSignals.get(end) === signal, 'Stacked library pin signals differ at ' + item.ref + '.' + number);
      continue;
    }
    endpointSignals.set(end, signal);
    const stamp = item.ref + '/' + number + '/' + end;
    if (!signal) {
      if (pin[1] !== 'no_connect') wiring.push(['no_connect', ['at', round(ax), round(ay)], ['uuid', uuid('nc/' + stamp)]]);
      continue;
    }
    const radians = theta * Math.PI / 180;
    const bx = ax - Math.cos(radians) * 3.81;
    const by = ay + Math.sin(radians) * 3.81;
    wiring.push(
      ['wire', ['pts', edges(ax, ay), edges(bx, by)], ['stroke', ['width', '0'], ['type', 'default']], ['uuid', uuid('wire/' + stamp)]],
      ['global_label', quote(signal), ['shape', 'passive'], ['at', round(bx), round(by), String(theta)],
        ['effects', ['font', ['size', '1', '1']], ['justify', 'left']], ['uuid', uuid('label/' + stamp)]],
    );
  }
  return [...wiring, symbol];
}

const sheetNames = Object.keys(sheets) as SheetName[];
for (const [index, sheet] of sheetNames.entries()) {
  const placements = placementPlan.filter(part => part.sheet === sheet);
  const symbols = new Map(placements.map(part => {
    const binding = bindings.get(part.part)!;
    return [binding.symbolRef, binding] as const;
  }));
  const schematic = [top, '(uuid ' + sheetId(sheet) + ') (paper "A3")',
    '(title_block (title ' + quote(sheets[sheet]) + ') (rev "1") (comment 1 "pending_ee_review"))',
    '(lib_symbols ' + [...symbols.values()].map(inheritance).map(render).join('\n') + ')',
    ...placements.flatMap(schematicParts).map(render),
    '(sheet_instances (path "/" (page "' + (index + 2) + '"))))', '',
  ];
  await writeFile(join(out, sheet + '.kicad_sch'), schematic.join('\n'));
}

const rootChildren = sheetNames.map((name, index) => {
  const x = 33.02 + (index % 2) * 106.68;
  const y = 41.91 + Math.floor(index / 2) * 55.88;
  const layer: List = ['sheet', ['at', round(x), round(y)], ['size', '77.47', '27.94'],
    ['exclude_from_sim', 'no'], ['in_bom', 'yes'], ['on_board', 'yes'], ['dnp', 'no'],
    ['stroke', ['width', '0.1524'], ['type', 'solid']], ['fill', ['color', '0', '0', '0', '0']],
    ['uuid', sheetId(name)], schematicProperty('Sheetname', sheets[name], x, y - 1.27, false),
    schematicProperty('Sheetfile', name + '.kicad_sch', x, y + 29.21, false),
    ['instances', ['project', quote(basenameNative), ['path', quote('/' + JSON.parse(rootUuid)), ['page', quote(String(index + 2))]]]]];
  return render(layer);
});
await writeFile(join(out, basenameNative + '.kicad_sch'), [top, '(uuid ' + rootUuid + ') (paper "A4")',
  '(title_block (title "FAB-R4 24 V Controller") (rev "1") (comment 1 "pending_ee_review"))', '(lib_symbols)',
  ...rootChildren, '(sheet_instances (path "/" (page "1"))))', '',
].join('\n'));

const designNets = [...new Set(placementPlan.flatMap(part => Object.values(part.pins)))].sort();
const netCodes = new Map(designNets.map((name, index) => [name, index + 1]));
const netName = (code: number) => designNets[code - 1];
const layerRecords = [
  [0, 'F.Cu', 'signal'], [4, 'In1.Cu', 'power'], [6, 'In2.Cu', 'power'], [2, 'B.Cu', 'signal'],
  [9, 'F.Adhes', 'user'], [11, 'B.Adhes', 'user'], [13, 'F.Paste', 'user'], [15, 'B.Paste', 'user'],
  [5, 'F.SilkS', 'user'], [7, 'B.SilkS', 'user'], [1, 'F.Mask', 'user'], [3, 'B.Mask', 'user'],
  [17, 'Dwgs.User', 'user'], [19, 'Cmts.User', 'user'], [21, 'Eco1.User', 'user'], [23, 'Eco2.User', 'user'],
  [25, 'Edge.Cuts', 'user'], [27, 'Margin', 'user'], [31, 'F.CrtYd', 'user'], [29, 'B.CrtYd', 'user'],
  [35, 'F.Fab', 'user'], [33, 'B.Fab', 'user'],
].map(([id, name, kind]): List => [String(id), quote(String(name)), String(kind)]);
const stroke: List = ['stroke', ['width', '0.05'], ['type', 'default']];
const viaSize = 0.62;
const viaDrill = 0.30;
const point = (key: string, at: Point): List => [key, round(at[0]), round(at[1])];
const layer = (name: string): List => ['layer', quote(name)];

function maskPolygon() {
  const path = [[0.38, 0.38], [79.62, 0.38], [79.62, 54.62], [0.38, 54.62]] as const;
  return path;
}

function zone(net: string, layerName: string, polygon: readonly Point[], key: string, keepout = false) {
  const restrictions: List[] = keepout ? [['keepout', ['tracks', 'not_allowed'], ['vias', 'not_allowed'],
    ['pads', 'allowed'], ['copperpour', 'not_allowed'], ['footprints', 'allowed']]] : [];
  return ['zone', ['net', quote(net)], layer(layerName), ['uuid', uuid(key)], ['name', quote(key)],
    ['hatch', 'edge', '0.5'], ['connect_pads', ['clearance', '0.18']], ['min_thickness', '0.18'],
    ['filled_areas_thickness', 'no'], ...restrictions,
    ['fill', 'yes', ['thermal_gap', '0.25'], ['thermal_bridge_width', '0.22']],
    ['polygon', ['pts', ...polygon.map(at => point('xy', at))]]] as List;
}

const placementSites: PadSite[] = [];
let hasPadCount = 0;

function boardField(owner: string, key: string, value: string, x = 0, y = 0, visible = false): List {
  return ['property', quote(key), quote(value), ['at', round(x), round(y), '0'], layer(visible ? 'F.SilkS' : 'F.Fab'),
    ...(!visible ? [['hide', 'yes']] : []), ['uuid', uuid(owner + '/property/' + key)],
    ['effects', ['font', ['size', '1.0', '1.0'], ['thickness', '0.15']]]];
}

const footprintItemsWithUuid = new Set(['pad', 'zone', 'fp_line', 'fp_rect', 'fp_circle', 'fp_arc', 'fp_poly',
  'fp_curve', 'fp_text', 'fp_text_box', 'fp_dimension']);
function withUuid(node: List, key: string) {
  const updated = structuredClone(node);
  const tag = field(updated, 'uuid');
  if (tag) tag[1] = uuid(key);
  else if (footprintItemsWithUuid.has(text(updated[0]))) updated.push(['uuid', uuid(key)]);
  for (const [index, child] of updated.entries()) {
    if (Array.isArray(child)) updated[index] = withUuid(child, key + '/' + index);
  }
  return updated;
}

function boardFootprint(item: Placement): List {
  const binding = bindings.get(item.part)!;
  assert(binding.footprint && binding.footprintRef && item.at, 'Missing board footprint ' + item.ref);
  const [x, y, angle = 0] = item.at;
  const rotation = angle * Math.PI / 180;
  const settings = new Set(['version', 'generator', 'generator_version', 'at', 'path', 'uuid', 'property', 'model', 'layer']);
  const children = binding.footprint.slice(2).filter((node): node is List => Array.isArray(node) &&
    !settings.has(text(node[0]))).map((child, index) => withUuid(child, item.ref + '/' + index));
  // KiCad stores an embedded footprint zone in board coordinates. The
  // standalone footprint library retains its original local coordinates.
  for (const embeddedZone of children.filter(child => child[0] === 'zone')) {
    for (const polygon of fields(embeddedZone, 'polygon')) {
      for (const point of fields(field(polygon, 'pts')!, 'xy')) {
        const px = Number(text(point[1])), py = Number(text(point[2]));
        point[1] = round(x + px * Math.cos(rotation) + py * Math.sin(rotation));
        point[2] = round(y - px * Math.sin(rotation) + py * Math.cos(rotation));
      }
    }
  }
  for (const pad of children.filter(child => child[0] === 'pad')) {
    const number = text(pad[1]);
    const glue = item.pins[number];
    const padPosition = field(pad, 'at')!;
    const size = field(pad, 'size')!;
    const [localX, localY, rawAngle = 0] = padPosition.slice(1).map(a => Number(text(a)));
    const worldX = x + localX * Math.cos(rotation) + localY * Math.sin(rotation);
    const worldY = y - localX * Math.sin(rotation) + localY * Math.cos(rotation);
    const halfX = Number(text(size[1])) / 2;
    const halfY = Number(text(size[2])) / 2;
    const padTheta = (rawAngle + angle) * Math.PI / 180;
    if (angle) padPosition[3] = String(rawAngle + angle);
    const halfWidth = Math.abs(Math.cos(padTheta) * halfX) + Math.abs(Math.sin(padTheta) * halfY);
    const halfHeight = Math.abs(Math.sin(padTheta) * halfX) + Math.abs(Math.cos(padTheta) * halfY);
    const through = text(pad[2]) !== 'smd';
    const layers = field(pad, 'layers')?.slice(1).map(text) ?? [];
    const copper = layers.includes('F.Cu') || layers.includes('*.Cu');
    if (glue && (copper || through)) pad.push(['net', quote(glue)]);
    if (!field(pad, 'uuid')) pad.push(['uuid', uuid('pcb-pad/' + item.ref + '/' + hasPadCount)]);
    if (copper || through) placementSites.push({ ref: item.ref, number, x: worldX, y: worldY, halfWidth, halfHeight,
      through, net: glue ? netCodes.get(glue)! : 0 });
    hasPadCount++;
  }
  for (const number of Object.keys(item.pins)) assert(placementSites.some(pad => pad.ref === item.ref && pad.number === number),
    'No matching footprint pad ' + item.ref + '.' + number);
  const propertyRef = fields(binding.footprint, 'property').find(prop => text(prop[1]) === 'Reference');
  const refPos = propertyRef ? field(propertyRef, 'at')!.slice(1, 3).map(a => Number(text(a))) : [0, -2];
  const modelNodes = fields(binding.footprint, 'model');
  const models: List[] = [];
  if (binding.catalog) {
    const model = modelNodes.find(node => text(node[1]).endsWith('/' + binding.catalog!.step_model));
    assert(model, 'Expected model geometry on stock footprint ' + item.ref);
    const path = 'models/' + basename(binding.catalog.step_model).replace(/[^A-Za-z0-9._-]/g, '_');
    assert(libraryFiles[path], 'Missing bundled ' + path);
    models.push(['model', quote('$' + '{KIPRJMOD}/' + path), ...model.slice(2)]);
  }
  return ['footprint', quote(binding.footprintRef), ['layer', quote('F.Cu')],
    ['at', round(x), round(y), String(angle)], ['uuid', uuid('footprint/' + item.ref)],
    ['path', quote(JSON.parse(sheetPath(item.sheet)) + '/' + JSON.parse(uuid('symbol/' + item.ref)))],
    boardField(item.ref, 'Reference', item.ref, refPos[0], refPos[1], true),
    boardField(item.ref, 'Value', binding.catalog?.specs.value ?? 'TestPoint'),
    boardField(item.ref, 'Datasheet', ''), boardField(item.ref, 'Description', ''),
    ...(binding.catalog ? [
      boardField(item.ref, 'MPN', binding.catalog.mpn), boardField(item.ref, 'Supplier', binding.catalog.supplier),
      boardField(item.ref, 'Supplier SKU', binding.catalog.supplier_sku),
    ] : []),
    ...children, ...models];
}

const candidateFootprints = new Map([...bindings].filter(([, binding]) => binding.footprint)
  .map(([key, binding]) => [key, binding.footprint!] as const));
const fixedPlacements = new Set(['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', 'J8', 'J9', 'C1', 'U1', 'U3', 'U5', 'R1', 'R2', 'SW2']);
const physicalPlacement = placeFootprints(placementPlan, candidateFootprints,
  dimensions.width, dimensions.height,
  holes.map(hole => box(hole.x, hole.y, hole.keepout / 2, hole.keepout / 2)), fixedPlacements);
const footprints = placementPlan.filter(item => item.at).map(boardFootprint);
for (const hole of holes) {
  const remove = new Set(['version', 'generator', 'generator_version', 'at', 'path', 'uuid', 'property', 'model', 'layer']);
  const children = holeFootprint.slice(2).filter((node): node is List => Array.isArray(node) &&
    !remove.has(text(node[0]))).map((child, index) => withUuid(child, hole.ref + '/' + index));
  footprints.push(['footprint', quote(pairOfMechanicalFootprints[1]), layer('F.Cu'),
    ['at', round(hole.x), round(hole.y)], ['uuid', uuid('hole/' + hole.ref)],
    boardField(hole.ref, 'Reference', hole.ref, 0, -3.1, true), boardField(hole.ref, 'Value', 'M3 NPTH'),
    boardField(hole.ref, 'Datasheet', ''), boardField(hole.ref, 'Description', ''), ...children]);
}
console.log('Routing ' + placementSites.length + ' pad sites on ' + designNets.length + ' nets');
const route = routeBoard(dimensions.width, dimensions.height, placementSites,
  [...holes.map(hole => ({ ...hole, radius: hole.keepout / 2 + 0.18 })),
    { x: 34, y: 51.375, radius: 0, halfWidth: 24.18, halfHeight: 3.805 }],
  ['USB_D_P', 'USB_D_N', 'VM24', 'BUCK_EN', 'M1_PWM', 'BUCK_SW', 'BUCK_BOOT', 'BUCK_FB', 'V5', 'V3V3'].map(name => netCodes.get(name)!),
  netCodes.get('GND')!, [
    { from: ['R1', '2'], to: ['R2', '1'], corners: [] },
    { from: ['R2', '1'], to: ['U1', '3'], corners: [[58.1975, 27.635]] },
    { from: ['R3', '1'], to: ['U1', '4'], corners: [[57.1875, 28.905]] },
  ], [
    { pin: ['U5', '12'], at: [34.2, 21.24] },
    { pin: ['U3', '20'], at: [34.56, 27] },
    { pin: ['U6', '2'], at: [19.44, 18.36] },
    { pin: ['U5', '3'], at: [31.5, 21.24] },
    { pin: ['U5', '13'], at: [33.48, 20.52], retryOnly: true },
  ], {
    pin: ['U5', '13'], origin: [35.8625, 20.65],
    frontCorners: [[33.71, 20.65]], via: [33.48, 20.88],
    backCorners: [[33.48, 21.06], [33.12, 21.42]],
    join: [33.12, 22.68], target: [[34.56, 22.68], [32.04, 22.68]],
  });
const paths: List[] = [
  ...route.tracks.map((track, i): List => ['segment', point('start', track.a), point('end', track.b), ['width', round(track.width)],
    layer(track.layer), ['net', quote(netName(track.net))], ['uuid', uuid('trace/' + i)]]),
  ...route.vias.map((via, i): List => ['via', point('at', via.at), ['size', round(viaSize)], ['drill', round(viaDrill)],
    ['layers', quote('F.Cu'), quote('B.Cu')], ['net', quote(netName(via.net))], ['uuid', uuid('via/' + i)]]),
];
const zones = [
  zone('GND', 'In1.Cu', maskPolygon(), 'Ground reference plane'),
  zone('VM24', 'In2.Cu', [[0.38, 0.38], [79.62, 0.38], [79.62, 18.5], [0.38, 18.5]], 'Protected motor power'),
  zone('V5', 'In2.Cu', [[57, 19], [79.62, 19], [79.62, 53], [57, 53]], 'Five volt distribution'),
  zone('V3V3', 'In2.Cu', [[15.5, 19], [56.6, 19], [56.6, 52.3], [15.5, 52.3]], 'Three volt distribution'),
];
for (const hole of holes) {
  const polygon: Point[] = Array.from({ length: 32 }, (_, index) => {
    const theta = index * Math.PI / 16;
    return [hole.x + Math.cos(theta) * hole.keepout / 2, hole.y + Math.sin(theta) * hole.keepout / 2];
  });
  for (const copper of copperLayers) zones.push(zone('', copper.name, polygon, hole.ref + ' standoff keepout ' + copper.name, true));
}
const antenna: Point[] = [[10, 47.75], [58, 47.75], [58, 54.8], [10, 54.8]];
for (const copper of copperLayers) zones.push(zone('', copper.name, antenna, 'Antenna copper keepout ' + copper.name, true));

const silk: List[] = [
  ['gr_text', quote('FAB-R4 R1'), ['at', '17', '52.8', '0'], layer('F.SilkS'), ['uuid', uuid('silk/design')],
    ['effects', ['font', ['size', '1.0', '1.0'], ['thickness', '0.15']]]],
  ...[['+24V', 69, 10.1], ['GND', 65, 10.1], ['M1', 12, 1.5], ['M2', 25.2, 1.5], ['M3', 38.4, 1.5], ['M4', 51.6, 1.5],
    ['STOP NC', 44, 26.75], ['I2C', 74.5, 29.3]].map(([label, x, y]): List => [
    'gr_text', quote(String(label)), ['at', String(x), String(y), '0'], layer('F.SilkS'), ['uuid', uuid('silk/' + label)],
    ['effects', ['font', ['size', '1.0', '1.0'], ['thickness', '0.15']]]]),
];
const silkConflicts = positionSilkReferences(footprints, silk, placementSites, dimensions.width, dimensions.height,
  holes.map(hole => box(hole.x, hole.y, hole.drill / 2 + 0.1, hole.drill / 2 + 0.1)), new Map<string, Point>([['R1', [57.6, 22.3]], ['U11', [51.25, 13.75]], ['R44', [58.75, 14.25]], ['STOP NC', [44, 26.75]]]));
const stackup = [
  '(setup (stackup',
  '(layer "F.SilkS" (type "Top Silk Screen")) (layer "F.Paste" (type "Top Solder Paste"))',
  '(layer "F.Mask" (type "Top Solder Mask") (thickness 0.01))',
  '(layer "F.Cu" (type "copper") (thickness 0.035))',
  '(layer "dielectric 1" (type "prepreg") (thickness 0.257) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))',
  '(layer "In1.Cu" (type "copper") (thickness 0.018))',
  '(layer "dielectric 2" (type "core") (thickness 0.960) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))',
  '(layer "In2.Cu" (type "copper") (thickness 0.018))',
  '(layer "dielectric 3" (type "prepreg") (thickness 0.257) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))',
  '(layer "B.Cu" (type "copper") (thickness 0.035))',
  '(layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.01))',
  '(layer "B.Paste" (type "Bottom Solder Paste")) (layer "B.SilkS" (type "Bottom Silk Screen"))',
  '(copper_finish "None") (dielectric_constraints no)) (pad_to_mask_clearance 0))',
].join('\n');
const board = [
  '(kicad_pcb (version 20260206) (generator "pcbnew") (generator_version "10.0")',
  '(general (thickness 1.6) (legacy_teardrops no)) (paper "A4")',
  render(['layers', ...layerRecords]), stackup,
  render(['gr_rect', ['start', '0', '0'], ['end', '80', '55'], stroke, ['fill', 'none'],
    layer('Edge.Cuts'), ['uuid', uuid('outline')]]),
  ...silk.map(render), ...footprints.map(render), ...paths.map(render), ...zones.map(render), ')', '',
];
await writeFile(join(out, basenameNative + '.kicad_pcb'), board.join('\n'));

const projectTemplate = {
  meta: { filename: basenameNative + '.kicad_pro', version: 1 },
  sheets: sheetNames.map(name => [JSON.parse(sheetId(name)), sheets[name]]),
  board: { design_settings: { rules: {
    min_clearance: 0.15, min_track_width: 0.18, min_via_diameter: 0.60, min_through_hole_diameter: 0.20,
    min_annular_width: 0.13, min_copper_edge_clearance: 0.25,
  } } },
};
await writeFile(join(out, basenameNative + '.kicad_pro'), JSON.stringify(projectTemplate, null, 2) + '\n');

const drc = [
  '(version 1)',
  '  (rule "jlcpcb_4layer_v1 copper clearance" (constraint clearance (min 0.15mm)))',
  '  (rule "jlcpcb_4layer_v1 external routing" (constraint track_width (min 0.18mm)))',
  '  (rule "jlcpcb_4layer_v1 via size" (constraint via_diameter (min 0.60mm)))',
  '  (rule "jlcpcb_4layer_v1 mechanical drill" (condition "A.Type == \'Via\'") (constraint hole_size (min 0.30mm)))',
  '  (rule "jlcpcb_4layer_v1 annular ring" (condition "A.Type == \'Via\'") (constraint annular_width (min 0.13mm)))',
  '  (rule "jlcpcb_4layer_v1 copper to routed edge" (constraint edge_clearance (min 0.25mm)))',
  '',
].join('\n');
await writeFile(join(out, 'jlcpcb_4layer_v1.kicad_dru'), drc);
await writeFile(join(out, basenameNative + '.kicad_dru'), drc);

const custom = [...bindings.values()].filter(part => part.symbolRef.startsWith('FabR4_Devices:'));
const customLibrary = '(kicad_symbol_lib (version 20251024) (generator "kicad_symbol_editor") (generator_version "10.0")\n' +
  custom.map(part => render(part.symbol)).join('\n') + ')\n';
const projectLibraryFiles: Record<string, Asset> = {};
async function includeLibraryFile(path: string, bytes: Buffer | string, source: string) {
  const absolute = join(out, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes);
  projectLibraryFiles[path] = { source, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) };
}
const symbolTables = new Map<string, string>([['FabR4_Devices', 'libraries/symbols/FabR4_Devices.kicad_sym']]);
const footprintTables = new Map<string, string>();
await includeLibraryFile('libraries/symbols/FabR4_Devices.kicad_sym', customLibrary, 'FAB-R4 schematic generator');
for (const asset of auth.assets.values()) {
  const url = new URL(asset.url);
  const match = /^\/kicad\/libraries\/(kicad-symbols|kicad-footprints)\/-\/raw\/[a-f0-9]{40}\/(.+)$/.exec(url.pathname);
  assert(match, 'Unexpected authored library source ' + asset.url);
  const sourcePath = match[2].split('/').map(decodeURIComponent).join('/');
  const symbol = match[1] === 'kicad-symbols';
  const directory = sourcePath.split('/')[0];
  const target = 'libraries/' + (symbol ? 'symbols/' : 'footprints/');
  const identity = directory.replace(/\.(?:kicad_symdir|pretty)$/, '');
  (symbol ? symbolTables : footprintTables).set(identity, target + directory);
  const bytes = await auth.assetBytes(asset.url);
  const variant = symbol ? undefined : footprintVariants.get(identity + ':' + basename(sourcePath, '.kicad_mod'));
  if (!variant) {
    await includeLibraryFile(target + sourcePath, bytes, asset.url);
    continue;
  }
  const exactSource = join(out, 'upstream-footprints', sourcePath);
  await mkdir(dirname(exactSource), { recursive: true });
  await writeFile(exactSource, bytes);
  await includeLibraryFile(target + sourcePath, render(variant.footprint) + '\n', asset.url + ' | ' + variant.reason);
}
const writeLibTable = async (type: 'sym' | 'fp', table: ReadonlyMap<string, string>) => {
  const entries = [...table].sort(([a], [b]) => a.localeCompare(b)).map(([name, path]) => render(
    ['lib', ['name', quote(name)], ['type', quote('KiCad')], ['uri', quote('$' + '{KIPRJMOD}/' + path)],
      ['options', quote('')], ['descr', quote('FAB-R4 pinned local copy')]],
  ));
  await includeLibraryFile(type + '-lib-table', '(' + type + '_lib_table (version 7)\n' + entries.join('\n') + '\n)\n',
    'FAB-R4 schematic generator');
};
await writeLibTable('sym', symbolTables);
await writeLibTable('fp', footprintTables);

const review = {
  schema: 'fabric-design-review/v1', design_review_status: 'pending_ee_review',
  project: benchId, revision: 1, status: 'pending_ee_review',
};
await writeFile(join(out, 'design-review.json'), JSON.stringify(review, null, 2) + '\n');
const metadata = {
  project: benchId, revision: 1, toolchain: 'KiCad ' + version,
  sourceTransport: gitCache ? 'pinned-sparse-git' : 'pinned-gitlab-raw',
  design_review_status: 'pending_ee_review', ruleset: 'jlcpcb_4layer_v1',
  rulesetSource: 'https://jlcpcb.com/capabilities/Capabilities?type=1',
  layers: copperLayers, dimensionsMm: dimensions, holes,
  origin: { boardXY: [0, 0], basis: 'upper-left outline corner' },
  connectors: { usb: { reference: 'J1', edge: 'west', alongEdgeMm: 26, footprintOrigin: [6.1, 23.025], angleDegrees: 270 },
    input: { reference: 'J2', edge: 'north' }, outputs: ['J4', 'J5', 'J6', 'J7'], i2c: 'J8', limits: 'J9', stop: 'J10' },
  spice, physicalPlacement, silkConflicts, footprintVariants: [...footprintVariants].map(([reference, item]) => ({ reference, reason: item.reason })),
  modelFiles: libraryFiles, projectLibraryFiles, librarySources: [...auth.assets.values()],
  components: placementPlan.filter(part => bindings.get(part.part)!.catalog).map(part => ({
    ref: part.ref, at: part.at, sheet: part.sheet, ...bindings.get(part.part)!.catalog, pins: part.pins,
  })),
  statistics: {
    electricalPlacements: placementPlan.filter(part => bindings.get(part.part)!.catalog).length,
    sheetCount: 1 + sheetNames.length, boardFootprints: footprints.length, boardPadCount: hasPadCount + holes.length,
    namedNets: designNets.length, routedSegments: route.tracks.length, routeVias: route.vias.length,
    routeLengthMm: Number(route.tracks.reduce((acc, track) => acc + Math.hypot(track.a[0] - track.b[0], track.a[1] - track.b[1]), 0).toFixed(3)),
    generatorUnrouted: route.incomplete.map(item => ({ net: netName(item.net), pin: item.pin })),
    fixedConnections: route.fixedConnections,
    routingCandidates: route.candidates, selectedRoutingCandidate: route.selectedCandidate,
    routeRepair: route.repair,
  },
};
await writeFile(join(out, 'benchmark.json'), JSON.stringify(metadata, null, 2) + '\n');
console.log(JSON.stringify(metadata.statistics));
