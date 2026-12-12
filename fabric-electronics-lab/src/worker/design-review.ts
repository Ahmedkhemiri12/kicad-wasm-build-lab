import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PNG } from 'pngjs';
import { deterministicJson, hashBytes } from './formats.js';
import { fabricationLayers, parseSexpr, type SExpression } from './geometry.js';
import type { Workspace } from './sandbox.js';

type Node = SExpression[];
type Stage = {
  workspace: Workspace;
  snapshotId: string;
  manifestSha256: string;
  board: string;
  schematic: string;
};
type NativeCommand = (workspace: Workspace, args: string[]) => unknown;
const many = (tree: Node, name: string) => tree.filter((value): value is Node =>
  Array.isArray(value) && value[0] === name);
const one = (tree: Node, name: string) => many(tree, name)[0] ?? [];
const string = (value: SExpression | undefined) => typeof value === 'string' ? value : '';
const field = (tree: Node, name: string) => string(one(tree, name)[1]);

function coordinate(value: SExpression | undefined) {
  const text = string(value);
  const number = Number(text);
  if (!text || !Number.isFinite(number) || Math.abs(number) > 100_000)
    throw new Error('Invalid KiCad design coordinate');
  return number;
}

function xy(tree: Node, name: string) {
  const field = one(tree, name);
  return [coordinate(field[1]), coordinate(field[2])];
}
const plotWidth = 1280, plotHeight = 900;
type Raster = Pick<PNG, 'width' | 'height' | 'data'>;

async function boundedRead(file: string, maximum = 8 * 1024 * 1024): Promise<Buffer> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size < 1 || metadata.size > maximum)
    throw new Error('Invalid KiCad review artifact size or type');
  return readFile(file);
}

function keyBy<T>(rows: readonly T[], key: (value: T) => string) {
  const entries = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    if (!id || entries.has(id)) throw new Error('Missing or repeated identifier in KiCad design');
    entries.set(id, row);
  }
  return entries;
}

function designNetlist(raw: Buffer) {
  const root = parseSexpr(raw.toString('utf8').replace(/^\uFEFF/, ''), 'export');
  const components = many(one(root, 'components'), 'comp').map(row => ({
    reference: field(row, 'ref'),
    value: field(row, 'value'),
    footprint: field(row, 'footprint'),
    library: field(one(row, 'libsource'), 'lib'),
    part: field(one(row, 'libsource'), 'part'),
  }));
  const nets = many(one(root, 'nets'), 'net').map(row => ({
    name: field(row, 'name'),
    endpoints: many(row, 'node').map(node => ({
      reference: field(node, 'ref'), pin: field(node, 'pin'),
    })).sort((a, b) => compare(a.reference, b.reference) || compare(a.pin, b.pin)),
  }));
  return { components: keyBy(components, row => row.reference), nets: keyBy(nets, row => row.name) };
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
const meaning = (value: Parameters<typeof deterministicJson>[0]) => hashBytes(deterministicJson(value));

function boardLayout(raw: Buffer) {
  const board = parseSexpr(raw.toString('utf8'), 'kicad_pcb');
  const netNames = new Map(many(board, 'net').map(net => [string(net[1]), string(net[2])]));
  const net = (item: Node) => {
    const token = field(item, 'net');
    return netNames.get(token) ?? token;
  };
  const footprints = [...many(board, 'footprint'), ...many(board, 'module')].map(row => {
    const at = one(row, 'at');
    const angle = at[3] === undefined ? 0 : coordinate(at[3]);
    const reference = string(many(row, 'property').find(prop => prop[1] === 'Reference')?.[2]) ||
      string(many(row, 'fp_text').find(prop => prop[1] === 'reference')?.[2]);
    return {
      reference,
      id: field(row, 'uuid') || field(row, 'tstamp') || reference,
      library: string(row[1]),
      position: xy(row, 'at'),
      angle: (angle % 360 + 360) % 360,
      layer: field(row, 'layer'),
    };
  });
  const copper = (elements: Node[]) => {
    const counts = new Map<string, number>();
    const items = elements.map(item => {
      const current = {
        type: string(item[0]),
        net: net(item),
        geometry: item.slice(1).filter((entry): entry is Node => Array.isArray(entry) &&
          !['uuid', 'tstamp', 'locked', 'net'].includes(string(entry[0]))),
      };
      const identity = field(item, 'uuid') || field(item, 'tstamp');
      if (identity) return { id: identity, ...current };
      const shape = meaning(current);
      const count = counts.get(shape) ?? 0;
      counts.set(shape, count + 1);
      return { id: shape + ':' + count, ...current };
    });
    return keyBy(items, row => row.id);
  };
  return {
    footprints: keyBy(footprints, row => row.id),
    tracks: copper([...many(board, 'segment'), ...many(board, 'arc')]),
    vias: copper(many(board, 'via')),
  };
}

function delta<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>, changed: (a: T, b: T) => boolean) {
  const added = [...b.keys()].filter(key => !a.has(key)).sort(compare).map(key => b.get(key)!);
  const removed = [...a.keys()].filter(key => !b.has(key)).sort(compare).map(key => a.get(key)!);
  const modified = [...a.keys()].filter(key => b.has(key)).sort(compare).flatMap(key => {
    const before = a.get(key)!, after = b.get(key)!;
    return changed(before, after) ? [{ before, after }] : [];
  });
  return { added, removed, modified };
}

function geometryDelta(a: ReturnType<typeof boardLayout>, b: ReturnType<typeof boardLayout>) {
  const footprints = delta(a.footprints, b.footprints, (x, y) => x.angle !== y.angle ||
    x.layer !== y.layer || x.position.some((value, i) => value !== y.position[i]));
  const summarize = (left: typeof a.tracks, right: typeof b.tracks) => {
    const changes = delta(left, right, (x, y) => meaning(x) !== meaning(y));
    return {
      before: left.size, after: right.size, added: changes.added.length,
      removed: changes.removed.length, modified: changes.modified.length,
    };
  };
  return {
    movedFootprints: footprints.modified,
    addedFootprints: footprints.added,
    removedFootprints: footprints.removed,
    tracks: summarize(a.tracks, b.tracks),
    vias: summarize(a.vias, b.vias),
  };
}

async function nativePlot(side: Stage, plot: NativeCommand, raster: NativeCommand) {
  const { workspace, board, schematic } = side;
  const layers = fabricationLayers(await boundedRead(join(workspace.input, board)))
    .filter(layer => layer === 'Edge.Cuts' || layer.endsWith('.Cu'));
  await mkdir(join(workspace.output, 'sheets'));
  plot(workspace, ['sch', 'export', 'netlist', '--format', 'kicadsexpr', '-o', '/output/design.net', '/input/' + schematic]);
  plot(workspace, ['pcb', 'export', 'svg', '--mode-single', '--page-size-mode', '1',
    '--exclude-drawing-sheet', '--black-and-white', '--layers', layers.join(','),
    '-o', '/output/board.svg', '/input/' + board]);
  plot(workspace, ['sch', 'export', 'svg', '--exclude-drawing-sheet', '--no-background-color',
    '--black-and-white', '-o', '/output/sheets/', '/input/' + schematic]);

  const sheetPaths = (await readdir(join(workspace.output, 'sheets'), { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.svg')).map(entry => entry.name).sort(compare);
  if (sheetPaths.length < 1 || sheetPaths.length > 12)
    throw new Error('KiCad did not produce an allowed set of schematic sheet plots');

  const plotDigests: { plot: string; sha256: string }[] = [];
  async function render(relative: string, number: number): Promise<Raster> {
    const svg = await boundedRead(join(workspace.output, relative));
    if (!/<svg(?:\s|>)/.test(svg.toString('utf8'))) throw new Error('Expected native KiCad SVG plot');
    // Keep uploaded filenames and external references out of the browser. The
    // renderer receives a private copy in the sandbox. Clients receive PNGs.
    const input = 'native-plot-' + number + '.svg';
    const result = 'render-' + number + '.png';
    await writeFile(join(workspace.output, input), svg, { mode: 0o400, flag: 'wx' });
    raster(workspace, ['--width', String(plotWidth), '--height', String(plotHeight),
      '--background-color', 'white', '-o', '/output/' + result, '/output/' + input]);
    const raw = await boundedRead(join(workspace.output, result));
    const pixels = PNG.sync.read(raw);
    if (pixels.width !== plotWidth || pixels.height !== plotHeight) throw new Error('Incorrect raster dimensions');
    plotDigests.push({ plot: relative, sha256: hashBytes(raw) });
    return pixels;
  }
  const boardPng = await render('board.svg', 0);
  const sheets = new Map<string, Raster>();
  const stem = basename(schematic, '.kicad_sch');
  for (const [i, name] of sheetPaths.entries()) {
    const key = name === stem + '.svg' ? 'root' : name.startsWith(stem + '-') ? name.slice(stem.length + 1, -4) : name.slice(0, -4);
    if (sheets.has(key)) throw new Error('Duplicate schematic sheet plot');
    sheets.set(key, await render('sheets/' + name, i + 1));
  }
  return {
    boardPng, sheets, plotDigests,
    design: designNetlist(await boundedRead(join(workspace.output, 'design.net'))),
    layout: boardLayout(await boundedRead(join(workspace.input, board))),
  };
}

function overlay(before?: Raster, after?: Raster) {
  const png = new PNG({ width: plotWidth, height: plotHeight });
  const additions = [10, 124, 101];
  const removals = [198, 44, 75];
  const mixed = [36, 44, 54];
  const background = [249, 250, 252];
  const totals = { addedPixels: 0, removedPixels: 0, commonPixels: 0 };
  const shade = (pixels: Raster | undefined, index: number) => !pixels ? 0 :
    (255 - Math.min(pixels.data[index], pixels.data[index + 1], pixels.data[index + 2])) *
      pixels.data[index + 3] / 255;
  for (let cursor = 0; cursor < png.data.length; cursor += 4) {
    const a = shade(before, cursor), b = shade(after, cursor);
    let color = background, coverage = 0;
    if (a < 18 && b >= 18) { totals.addedPixels++; color = additions; coverage = b / 255; }
    else if (b < 18 && a >= 18) { totals.removedPixels++; color = removals; coverage = a / 255; }
    else if (a >= 18 && b >= 18) { totals.commonPixels++; color = mixed; coverage = Math.min(a, b) / 255; }
    for (let channel = 0; channel < 3; channel++)
      png.data[cursor + channel] = Math.round(background[channel] * (1 - coverage) + color[channel] * coverage);
    png.data[cursor + 3] = 255;
  }
  return { bytes: PNG.sync.write(png), totals };
}

export async function makeVisualDiff(before: Stage, after: Stage, plot: NativeCommand, raster: NativeCommand) {
  const a = await nativePlot(before, plot, raster);
  const b = await nativePlot(after, plot, raster);
  const outputs = new Map<string, Buffer>();
  const board = overlay(a.boardPng, b.boardPng);
  outputs.set('pcb-overlay.png', board.bytes);
  const sheets = [];
  const names = [...new Set([...a.sheets.keys(), ...b.sheets.keys()])].sort(compare);
  const primary = names.includes('root') ? 'root' : names[0];
  for (const [i, sheet] of names.entries()) {
    const rendered = overlay(a.sheets.get(sheet), b.sheets.get(sheet));
    const file = sheet === primary ? 'schematic-overlay.png' : 'schematic-overlay-' + (i + 1) + '.png';
    outputs.set(file, rendered.bytes);
    sheets.push({ sheet, file, ...rendered.totals });
  }
  const components = delta(a.design.components, b.design.components, (x, y) => meaning(x) !== meaning(y));
  const nets = delta(a.design.nets, b.design.nets, (x, y) => meaning(x) !== meaning(y));
  outputs.set('visual-diff.json', deterministicJson({
    schema: 'fabric-electronics-visual-diff/v1',
    snapshotA: { id: before.snapshotId, sha256: before.manifestSha256 },
    snapshotB: { id: after.snapshotId, sha256: after.manifestSha256 },
    schematic: { components, changedNets: nets },
    layout: geometryDelta(a.layout, b.layout),
    overlays: { pcb: { file: 'pcb-overlay.png', ...board.totals }, sheets },
    overlayLegend: { additions: '#0a7c65', removals: '#c62c4b', common: '#242c36' },
    plots: { before: a.plotDigests, after: b.plotDigests, width: plotWidth, height: plotHeight },
  }));
  return outputs;
}
