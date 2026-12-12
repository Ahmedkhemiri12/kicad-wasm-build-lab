import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sha256 } from '../../src/control/index.js';
import { starterKit, type CatalogPart } from '../../src/catalog/index.js';

type Node = string | Node[];
type Kind = keyof typeof starterKit.library_commits;
const repos: Record<Kind, string> = { symbols: 'kicad-symbols', footprints: 'kicad-footprints', models: 'kicad-packages3D' };
const quote = (value: string) => JSON.stringify(value);
const decoded = (value: Node | undefined): string => {
  assert.equal(typeof value, 'string', 'Expected KiCad S-expression scalar');
  const scalar = value as string;
  return scalar.startsWith('"') ? JSON.parse(scalar) as string : scalar;
};
const children = (node: Node[], key: string) =>
  node.filter((item): item is Node[] => Array.isArray(item) && item[0] === key);
const field = (node: Node[], key: string) => children(node, key)[0];
const format = (node: Node): string => Array.isArray(node) ? '(' + node.map(format).join(' ') + ')' : node;

function parse(source: string): Node[] {
  const tokens = /\s+|"(?:\\.|[^"\\])*"|[()]|[^\s()"\\]+/gy;
  const stack: Node[][] = [[]];
  for (let offset = 0; offset < source.length;) {
    const found = tokens.exec(source);
    assert(found, 'Invalid KiCad source syntax at ' + offset);
    const token = found[0];
    offset += token.length;
    const current = stack.at(-1)!;
    if (token === '(') {
      const next: Node[] = [];
      current.push(next);
      stack.push(next);
    } else if (token === ')') {
      assert(stack.length > 1, 'Unmatched KiCad source closing delimiter');
      stack.pop();
    } else if (!/^\s+$/.test(token)) current.push(token);
  }
  assert.equal(stack.length, 1, 'Unmatched KiCad source opening delimiter');
  assert.equal(stack[0].length, 1, 'Expected one KiCad source root');
  const node = stack[0][0];
  assert(Array.isArray(node), 'Expected KiCad root list');
  return node;
}

interface NativeAsset {
  url: string;
  sha256: string;
  bytes: number;
}

export class PinnedLibraries {
  readonly assets = new Map<string, NativeAsset>();
  private readonly cache = new Map<string, Promise<string>>();
  private readonly symbols = new Map<string, Promise<Node[]>>();

  constructor(private readonly fetchAsset: typeof fetch = fetch) {}

  private read(kind: Kind, path: string): Promise<string> {
    const url = 'https://gitlab.com/kicad/libraries/' + repos[kind] + '/-/raw/' +
      starterKit.library_commits[kind] + '/' + path.split('/').map(encodeURIComponent).join('/');
    const pending = this.cache.get(url);
    if (pending) return pending;
    const task = this.download(url);
    this.cache.set(url, task);
    return task;
  }

  private async download(url: string) {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchAsset(url, { signal: AbortSignal.timeout(35_000) });
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 750 * (attempt + 1)));
        continue;
      }
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < 2) {
          await response.body?.cancel();
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
          continue;
        }
        throw new Error('Public stock KiCad asset returned HTTP ' + response.status + ' from ' + url);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length > 0 && bytes.length < 16 * 1024 * 1024, 'Invalid KiCad asset size: ' + url);
      this.assets.set(url, { url, sha256: sha256(bytes), bytes: bytes.length });
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
  }

  symbol(reference: string, lineage: readonly string[] = []): Promise<Node[]> {
    assert(!lineage.includes(reference), 'Circular KiCad symbol inheritance: ' + reference);
    const pending = this.symbols.get(reference);
    if (pending) return pending;
    const task = this.resolveSymbol(reference, lineage);
    this.symbols.set(reference, task);
    return task;
  }

  private async resolveSymbol(reference: string, lineage: readonly string[]): Promise<Node[]> {
    const [library, shortName] = reference.split(':');
    assert(library && shortName, 'Invalid symbol reference: ' + reference);
    const root = parse(await this.read('symbols', library + '.kicad_symdir/' + shortName + '.kicad_sym'));
    const symbol = root[0] === 'symbol' ? root : children(root, 'symbol')[0];
    assert(symbol && decoded(symbol[1]) === shortName, 'Pinned symbol does not match ' + reference);
    const extendsField = field(symbol, 'extends');
    if (!extendsField) return symbol;
    const baseName = decoded(extendsField[1]);
    const parentRef = baseName.includes(':') ? baseName : library + ':' + baseName;
    const parent = await this.symbol(parentRef, [...lineage, reference]);
    const parentName = decoded(parent[1]);
    const inherited = parent.slice(2).map(item => {
      if (Array.isArray(item) && item[0] === 'symbol') return ['symbol',
        quote(shortName + decoded(item[1]).slice(parentName.length)), ...item.slice(2)];
      return item;
    });
    const childFields = symbol.slice(2).filter(item => Array.isArray(item) && item[0] !== 'extends') as Node[][];
    const identity = (item: Node) => Array.isArray(item)
      ? item[0] === 'property' || item[0] === 'symbol' ? format(item[0]) + '/' + decoded(item[1]) : format(item[0])
      : format(item);
    const overrides = new Set(childFields.map(identity));
    return ['symbol', symbol[1], ...inherited.filter(item => !overrides.has(identity(item))), ...childFields];
  }

  async assetBytes(url: string): Promise<Buffer> {
    const source = this.cache.get(url);
    const identity = this.assets.get(url);
    assert(source && identity, 'Unknown pinned library asset: ' + url);
    const bytes = Buffer.from(await source);
    assert.equal(sha256(bytes), identity.sha256, 'Pinned library byte copy changed digest');
    return bytes;
  }

  async footprintByRef(reference: string): Promise<Node[]> {
    const [library, shortName] = reference.split(':');
    const root = parse(await this.read('footprints', library + '.pretty/' + shortName + '.kicad_mod'));
    assert(root[0] === 'footprint' && decoded(root[1]) === shortName, 'Pinned footprint identity: ' + reference);
    return root;
  }

  async footprint(part: CatalogPart): Promise<Node[]> {
    const root = await this.footprintByRef(part.footprint_ref);
    const models = children(root, 'model').map(node => decoded(node[1]).split('/').slice(1).join('/'));
    assert(models.includes(part.step_model), part.footprint_ref + ' does not reference ' + part.step_model);
    return root;
  }

  async step(part: CatalogPart): Promise<void> {
    const data = await this.read('models', part.step_model);
    assert.match(data, /^\s*ISO-10303-21;[\s\S]*\bDATA;[\s\S]*END-ISO-10303-21;\s*$/,
      'Stock model is a STEP exchange file: ' + part.step_model);
    assert.match(data, /\b(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|FACETED_BREP|SHELL_BASED_SURFACE_MODEL)\s*\(/,
      'Stock model includes 3D geometry: ' + part.step_model);
  }
}

const rootUuid = '8d000000-0000-4000-8000-000000000001';
const uuid = (index: number) => '8d000000-0000-4000-8000-' + String(index + 2).padStart(12, '0');

interface Placement {
  part: CatalogPart;
  ref: string;
  uuid: string;
  symbol: Node[];
  footprint: Node[];
}

function pinNumbers(symbol: Node[], unit?: number) {
  return [...new Set(children(symbol, 'symbol').flatMap(node => {
    const group = /_(\d+)_(\d+)$/.exec(decoded(node[1]));
    if (unit && group && Number(group[1]) !== 0 && Number(group[1]) !== unit) return [];
    return children(node, 'pin').map(pin => decoded(field(pin, 'number')?.[1]));
  }))].sort();
}

async function placements(libraries: PinnedLibraries): Promise<Placement[]> {
  const prefixByLibrary: Record<string, string> = {
    Switch: 'SW', Connector_Generic: 'J', Connector: 'J', Transistor_BJT: 'Q', Transistor_FET: 'Q',
    Amplifier_Operational: 'U', Regulator_Linear: 'U', MCU_Module: 'A', Diode: 'D',
  };
  const lastRef = new Map<string, number>();
  const places: Placement[] = [];
  for (const [index, part] of starterKit.parts.entries()) {
    const [library, name] = part.symbol_ref.split(':');
    const prefix = library === 'Device' ? (name === 'LED' ? 'D' : name) : prefixByLibrary[library];
    assert(prefix, 'Missing reference designator prefix for ' + part.symbol_ref);
    const count = (lastRef.get(prefix) ?? 0) + 1;
    lastRef.set(prefix, count);
    const [symbol, footprint] = await Promise.all([libraries.symbol(part.symbol_ref), libraries.footprint(part),
      libraries.step(part)]);
    const pins = pinNumbers(symbol);
    const pads = new Set(children(footprint, 'pad').map(pad => decoded(pad[1])).filter(Boolean));
    assert(pins.length > 0 && pads.size > 0, 'Missing stock pin/pad geometry for ' + part.mpn);
    assert.deepEqual(pins.filter(pin => !pads.has(pin)), [], 'Unmapped stock symbol pins for ' + part.mpn);
    places.push({ part, ref: prefix + count, uuid: uuid(index), symbol, footprint });
  }
  return places;
}

function schematic(places: readonly Placement[], substituteFirst: boolean): Buffer {
  const symbols = new Map(places.map(({ part, symbol }) => [part.symbol_ref, symbol]));
  const instances = places.map(({ part, ref, uuid: symbolUuid, symbol }, index) => {
    const x = 25.4 + (index % 6) * 40.64;
    const y = 35.56 + Math.floor(index / 6) * 48.26;
    const fields = {
      Reference: ref, Value: part.specs.value, Footprint: part.footprint_ref,
      Datasheet: part.supplier_url, MPN: substituteFirst && index === 0 ? 'UNAPPROVED-FIXTURE-PART' : part.mpn,
      Supplier: part.supplier, 'Supplier SKU': part.supplier_sku,
    };
    const props = Object.entries(fields).map(([key, value], offset) => '(property ' + quote(key) + ' ' + quote(value) +
      ' (at ' + x + ' ' + (y + offset * 1.27).toFixed(2) + ' 0)' +
      (offset < 2 ? '' : ' (hide yes)') + ' (effects (font (size 1.27 1.27))))');
    const pins = pinNumbers(symbol, 1).map((pin, offset) =>
      '(pin ' + quote(pin) + ' (uuid "' + uuid(1000 + index * 100 + offset) + '"))');
    return [
      '(symbol (lib_id ' + quote(part.symbol_ref) + ') (at ' + x + ' ' + y + ' 0) (unit 1) (body_style 1)',
      ' (exclude_from_sim no) (in_bom yes) (on_board yes) (in_pos_files yes) (dnp no) (uuid "' + symbolUuid + '")',
      ...props, ...pins,
      ' (instances (project "starter-kit" (path "/' + rootUuid + '" (reference "' + ref + '") (unit 1)))))',
    ].join('\n');
  });
  return Buffer.from([
    '(kicad_sch (version 20260306) (generator "eeschema") (generator_version "10.0")',
    '(uuid "' + rootUuid + '") (paper "A4")',
    '(lib_symbols', ...[...symbols].map(([ref, symbol]) => format(['symbol', quote(ref), ...symbol.slice(2)])), ')',
    ...instances, '(sheet_instances (path "/" (page "1"))))', '',
  ].join('\n'));
}

async function board(places: readonly Placement[]) {
  // Retain the proven test board's outline and mounting hole. The placed kit
  // footprints are unconnected placement fixtures with native geometry.
  const source = parse(await readFile(new URL('../../fixtures/worker/worker-fixture.kicad_pcb', import.meta.url), 'utf8'));
  const root = source.filter(node => !Array.isArray(node) || !['footprint', 'segment', 'net'].includes(decoded(node[0]))
    || (node[0] === 'footprint' && children(node, 'property').some(prop => decoded(prop[1]) === 'Reference' && decoded(prop[2]) === 'H1')));
  const nativeLayers = [
    [0, 'F.Cu', 'signal'], [2, 'B.Cu', 'signal'], [9, 'F.Adhes', 'user'], [11, 'B.Adhes', 'user'],
    [13, 'F.Paste', 'user'], [15, 'B.Paste', 'user'], [5, 'F.SilkS', 'user'], [7, 'B.SilkS', 'user'],
    [1, 'F.Mask', 'user'], [3, 'B.Mask', 'user'], [17, 'Dwgs.User', 'user'], [19, 'Cmts.User', 'user'],
    [21, 'Eco1.User', 'user'], [23, 'Eco2.User', 'user'], [25, 'Edge.Cuts', 'user'], [27, 'Margin', 'user'],
    [31, 'F.CrtYd', 'user'], [29, 'B.CrtYd', 'user'], [35, 'F.Fab', 'user'], [33, 'B.Fab', 'user'],
  ] as const;
  const layers = field(root, 'layers')!;
  layers.splice(1, layers.length - 1, ...nativeLayers.map(([id, name, kind]) => [String(id), quote(name), kind]));
  field(root, 'version')![1] = '20260206';
  field(root, 'generator_version')![1] = '"10.0"';
  const outline = field(root, 'gr_rect')!;
  field(outline, 'end')!.splice(1, 2, '205', '195');
  const kitFootprints = places.map(({ part, ref, uuid: partUuid, footprint }, index): Node[] => {
    const x = 45 + (index % 6) * 26;
    const y = 50 + Math.floor(index / 6) * 37;
    const preserved = footprint.slice(2).filter(item => Array.isArray(item) &&
      !['version', 'generator', 'generator_version', 'at', 'path', 'uuid'].includes(decoded(item[0])));
    const uniqueChildren = preserved.map((item, offset) => {
      if (!Array.isArray(item)) return item;
      if (item[0] === 'model' && !decoded(item[1]).endsWith('/' + part.step_model)) return null;
      const copy = structuredClone(item);
      const oldUuid = field(copy, 'uuid');
      if (oldUuid) oldUuid[1] = quote(uuid(100000 + index * 1000 + offset));
      if (copy[0] === 'property' && decoded(copy[1]) === 'Reference') copy[2] = quote(ref);
      if (copy[0] === 'property' && decoded(copy[1]) === 'Value') copy[2] = quote(part.specs.value);
      return copy;
    }).filter((item): item is Node => item !== null);
    return ['footprint', quote(part.footprint_ref), ['at', String(x), String(y)], ['uuid', quote(uuid(100 + index))],
      ['path', quote('/' + rootUuid + '/' + partUuid)], ...uniqueChildren];
  });
  return Buffer.from(format([...root, ...kitFootprints]) + '\n');
}

export async function makeFixture(libraries: PinnedLibraries) {
  const placed = await placements(libraries);
  const design = await board(placed);
  return {
    placed,
    files: { 'starter-kit.kicad_sch': schematic(placed, false), 'starter-kit.kicad_pcb': design },
    nonKitSchematic: schematic(placed, true),
  };
}
