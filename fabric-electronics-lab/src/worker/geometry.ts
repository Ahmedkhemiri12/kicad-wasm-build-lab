
import { posix as path } from 'node:path';

export type SExpression = string | SExpression[];
type Node = SExpression;
type Point = [number, number];
type Ring = Point[];
const same = (a: Point, b: Point) => Math.abs(a[0] - b[0]) <= 0.000001 && Math.abs(a[1] - b[1]) <= 0.000001;
const round = (n: number) => Number(n.toFixed(6));
const normalizePoint = ([x, y]: Point): Point => [round(x), round(y)];
const parts = (node: Node[], key: string): Node[][] =>
  node.filter((child): child is Node[] => Array.isArray(child) && child[0] === key);
const field = (node: Node[], key: string): Node[] => parts(node, key)[0] ?? [];
const asText = (node: Node | undefined) => typeof node === 'string' ? node : '';
function number(node: Node | undefined): number {
  const value = Number(asText(node));
  if (!asText(node).trim() || !Number.isFinite(value) || Math.abs(value) > 100_000)
    throw new Error('Invalid board coordinate');
  return value;
}
const point = (node: Node[]): Point => [number(node[1]), number(node[2])];

export function parseSexpr(text: string, root: string): Node[] {
  const stack: Node[][] = [[]];
  const tokens = /\s+|"(?:\\.|[^"\\])*"|[()]|[^\s()"\\]+/gy;
  for (let offset = 0; offset < text.length;) {
    const match = tokens.exec(text);
    if (!match) throw new Error('Malformed KiCad S-expression at character ' + offset);
    const token = match[0];
    offset += token.length;
    if (/^\s+$/.test(token)) continue;
    const current = stack.at(-1)!;
    if (token === '(') {
      if (stack.length > 128) throw new Error('KiCad nesting exceeds limit');
      const list: Node[] = [];
      current.push(list);
      stack.push(list);
    } else if (token === ')') {
      if (stack.length <= 1) throw new Error('Unexpected KiCad closing delimiter');
      stack.pop();
    } else {
      current.push(token[0] === '"' ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token);
    }
  }
  const tree = stack[0][0];
  if (stack.length !== 1 || stack[0].length !== 1 || !Array.isArray(tree) || tree[0] !== root)
    throw new Error('Expected one KiCad S-expression with root ' + root);
  return tree;
}

const parseBoard = (text: string) => parseSexpr(text, 'kicad_pcb');

function arc(start: Point, middle: Point, end: Point): Ring {
  const [x, y] = start, [u, v] = middle, [p, q] = end;
  const divisor = 2 * (x * (v - q) + u * (q - y) + p * (y - v));
  if (Math.abs(divisor) < 1e-8) throw new Error('Degenerate outline arc');
  const squares = [x * x + y * y, u * u + v * v, p * p + q * q];
  const cx = (squares[0] * (v - q) + squares[1] * (q - y) + squares[2] * (y - v)) / divisor;
  const cy = (squares[0] * (p - u) + squares[1] * (x - p) + squares[2] * (u - x)) / divisor;
  const atan = ([a, b]: Point) => Math.atan2(b - cy, a - cx);
  const a = atan(start), b = atan(middle), c = atan(end);
  const full = Math.PI * 2;
  const forward = (from: number, to: number) => ((to - from) % full + full) % full;
  const sweep = forward(a, b) <= forward(a, c) ? forward(a, c) : forward(a, c) - full;
  const radius = Math.hypot(x - cx, y - cy);
  const count = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 36)));
  return [start, ...Array.from({ length: count - 1 }, (_, index): Point => {
    const theta = a + sweep * (index + 1) / count;
    return [cx + radius * Math.cos(theta), cy + radius * Math.sin(theta)];
  }), end];
}

function outlinePrimitives(nodes: Node[][]): Ring[] {
  return nodes.map(shape => {
    const start = () => point(field(shape, 'start'));
    const end = () => point(field(shape, 'end'));
    switch (shape[0]) {
      case 'gr_line':
      case 'fp_line':
        return [start(), end()];
      case 'gr_rect':
      case 'fp_rect': {
        const [x, y] = start(), [u, v] = end();
        return [[x, y], [u, y], [u, v], [x, v], [x, y]];
      }
      case 'gr_poly':
      case 'fp_poly': {
        const polygon = parts(field(shape, 'pts'), 'xy').map(point);
        if (polygon.length < 3) throw new Error('Edge.Cuts polygon is incomplete');
        return same(polygon[0], polygon.at(-1)!) ? polygon : [...polygon, polygon[0]];
      }
      case 'gr_arc':
      case 'fp_arc':
        return arc(start(), point(field(shape, 'mid')), end());
      case 'gr_circle':
      case 'fp_circle': {
        const [x, y] = point(field(shape, 'center'));
        const [u, v] = end();
        const radius = Math.hypot(u - x, v - y);
        const ring = Array.from({ length: 72 }, (_, i): Point => {
          const theta = i * Math.PI / 36;
          return [x + radius * Math.cos(theta), y + radius * Math.sin(theta)];
        });
        return [...ring, ring[0]];
      }
      case 'gr_curve':
      case 'fp_curve': {
        const [a, b, c, d] = parts(field(shape, 'pts'), 'xy').map(point);
        if (!d) throw new Error('Edge.Cuts curve has invalid control points');
        return Array.from({ length: 73 }, (_, index): Point => {
          const t = index / 72;
          const u = 1 - t;
          return [0, 1].map(axis =>
            a[axis] * u ** 3 + 3 * b[axis] * u ** 2 * t + 3 * c[axis] * u * t ** 2 + d[axis] * t ** 3,
          ) as Point;
        });
      }
      default:
        throw new Error('Unsupported Edge.Cuts primitive ' + asText(shape[0]));
    }
  });
}

function area(ring: Ring): number {
  return ring.slice(1).reduce((sum, [x, y], i) => sum + ring[i][0] * y - x * ring[i][1], 0) / 2;
}

function closeRings(pieces: Ring[]): Ring[] {
  const pending = pieces.slice();
  const rings: Ring[] = [];
  while (pending.length) {
    const ring = [...pending.shift()!];
    while (!same(ring[0], ring.at(-1)!)) {
      const last = ring.at(-1)!;
      const joins = pending.map((piece, index) => same(piece[0], last) || same(piece.at(-1)!, last) ? index : -1)
        .filter(index => index !== -1);
      if (joins.length !== 1) throw new Error('Edge.Cuts contains an open or branched outline');
      const [piece] = pending.splice(joins[0], 1);
      if (!same(piece[0], last)) piece.reverse();
      ring.push(...piece.slice(1));
    }
    const normalized = ring.map(normalizePoint);
    normalized[normalized.length - 1] = normalized[0];
    if (ring.length < 4 || Math.abs(area(normalized)) < 0.000001)
      throw new Error('Edge.Cuts has a degenerate outline');
    rings.push(normalized);
  }
  if (!rings.length) throw new Error('Board is missing Edge.Cuts');
  return rings.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)));
}

type Footprint = { node: Node[]; id: string; ref: string; transform: (p: Point) => Point };

function footprint(node: Node[]): Footprint {
  const at = field(node, 'at');
  const [x, y] = point(at);
  const angle = at[3] === undefined ? 0 : number(at[3]) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const ref = asText(parts(node, 'property').find(entry => entry[1] === 'Reference')?.[2])
    || asText(parts(node, 'fp_text').find(entry => entry[1] === 'reference')?.[2]);
  return { node, ref, id: asText(node[1]), transform: ([u, v]) => [x + u * cos + v * sin, y - u * sin + v * cos] };
}

function getMountingHoles({ node, ref, id, transform }: Footprint) {
  return parts(node, 'pad').flatMap(pad => {
    const isNonPlated = pad[2] === 'np_thru_hole';
    if (!isNonPlated && (pad[2] !== 'thru_hole' || !/Mounting[_ ]?Hole/i.test(id))) return [];
    const drill = field(pad, 'drill');
    if (!drill.length) throw new Error('Mounting pad does not declare a drill');
    const oval = drill[1] === 'oval';
    const width = number(drill[oval ? 2 : 1]);
    const height = oval ? number(drill[3]) : width;
    if (width <= 0 || height <= 0) throw new Error('Invalid mounting drill size');
    const at = field(pad, 'at');
    const location = point(at);
    const offset = field(drill, 'offset');
    if (offset.length) {
      const [x, y] = point(offset);
      const angle = at[3] === undefined ? 0 : number(at[3]) * Math.PI / 180;
      location[0] += x * Math.cos(angle) + y * Math.sin(angle);
      location[1] += -x * Math.sin(angle) + y * Math.cos(angle);
    }
    return [{ reference: ref, centerMm: normalizePoint(transform(location)),
      shape: oval ? 'slot' : 'round', drillMm: [width, height], plated: !isNonPlated }];
  });
}

function modelPath(model: string, boardPath: string): string | null {
  const substitutions = ['${KIPRJMOD}/', '$(KIPRJMOD)/'];
  const prefix = substitutions.find(candidate => model.startsWith(candidate));
  if (model.includes('\\') || /[{}:$]/.test(prefix ? model.slice(prefix.length) : model)
      || path.isAbsolute(model) || model.split('/').includes('..')) return null;
  return path.join(path.dirname(boardPath), prefix ? model.slice(prefix.length) : model);
}

export function fabricationLayers(boardBytes: Buffer): string[] {
  const board = parseBoard(boardBytes.toString('utf8'));
  const all = field(board, 'layers').filter((layer): layer is Node[] => Array.isArray(layer));
  const inner = all.map(layer => asText(layer[1])).filter(name => /^In[1-9][0-9]*.Cu$/.test(name));
  return ['F.Cu', ...inner, 'B.Cu', 'F.Paste', 'B.Paste', 'F.SilkS', 'B.SilkS', 'F.Mask', 'B.Mask', 'Edge.Cuts'];
}

export function readGeometry(boardBytes: Buffer, boardPath: string, paths: ReadonlySet<string>) {
  const board = parseBoard(boardBytes.toString('utf8'));
  const thicknessMm = number(field(field(board, 'general'), 'thickness')[1]);
  if (thicknessMm <= 0) throw new Error('Invalid board thickness');
  const footprints = [...parts(board, 'footprint'), ...parts(board, 'module')].map(footprint);
  const edgeShapes = (nodes: Node[]) => nodes.filter((entry): entry is Node[] =>
    Array.isArray(entry) && field(entry, 'layer')[1] === 'Edge.Cuts');
  const loops = closeRings([
    ...outlinePrimitives(edgeShapes(board)),
    ...footprints.flatMap(({ node, transform }) =>
      outlinePrimitives(edgeShapes(node)).map(ring => ring.map(transform))),
  ]);
  const models = footprints.flatMap(({ node, ref }) => parts(node, 'model').map(entry => {
    const model = asText(entry[1]);
    const resolved = modelPath(model, boardPath);
    const stepEquivalent = resolved?.replace(/\.wrl$/i, '.step');
    const shortEquivalent = resolved?.replace(/\.wrl$/i, '.stp');
    const available = !!resolved && [resolved, stepEquivalent, shortEquivalent]
      .some(candidate => candidate !== undefined && paths.has(candidate));
    return { reference: ref, model, diagnostic: !resolved ? 'model-root-unavailable'
      : available ? 'available-in-snapshot' : 'model-file-missing' };
  }));
  return {
    schema: 'fabric-ecad-mcad/v1',
    units: 'mm',
    boardThickness: thicknessMm,
    outlinePolygon: loops[0],
    otherOutlineRings: loops.slice(1),
    outlineCurveApproximation: 'arcs and circles at <=5 degree increments, Beziers at 72 uniform intervals',
    mountingHoles: footprints.flatMap(getMountingHoles),
    origin: { method: 'explicit-board-coordinate', boardXY: [0, 0],
      stepXAxis: 'board-positive-x', stepYAxis: 'board-negative-y', stepZAxis: 'toward-board-top',
      stepZZero: 'bottom-board-body-face' },
    missing3DModels: models.filter(model => model.diagnostic !== 'available-in-snapshot'),
  };
}
