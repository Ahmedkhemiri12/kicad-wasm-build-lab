import type { PadSite } from './router.js';
import { box, overlaps, type Box } from './placement.js';

type Node = string | Node[];
type Point = readonly [number, number];
const records = (node: Node[], name: string) => node.filter((value): value is Node[] => Array.isArray(value) && value[0] === name);
const record = (node: Node[], name: string) => records(node, name)[0];
const number = (value: Node | undefined) => Number(value);
const xyz = (node: Node[]): Point => [number(node[1]), number(node[2])];
const round = (value: number) => Number(value.toFixed(5)).toString();
const rect = (points: readonly Point[], expansion = 0): Box => ({
  left: Math.min(...points.map(p => p[0])) - expansion,
  top: Math.min(...points.map(p => p[1])) - expansion,
  right: Math.max(...points.map(p => p[0])) + expansion,
  bottom: Math.max(...points.map(p => p[1])) + expansion,
});

function footprintTransform(footprint: Node[]) {
  const pos = record(footprint, 'at')!;
  const [x, y] = xyz(pos);
  const angle = number(pos[3] ?? '0') * Math.PI / 180;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const toBoard = ([dx, dy]: Point): Point => [x + cosine * dx + sine * dy, y - sine * dx + cosine * dy];
  const toLocal = ([wx, wy]: Point): Point => [
    cosine * (wx - x) - sine * (wy - y),
    sine * (wx - x) + cosine * (wy - y),
  ];
  return { toBoard, toLocal };
}

function stockInk(footprint: Node[]) {
  const { toBoard } = footprintTransform(footprint);
  const hits: Box[] = [];
  for (const shape of footprint.filter((node): node is Node[] => Array.isArray(node) &&
    /^fp_(?:line|circle|arc|rect|poly)$/.test(String(node[0])) && record(node, 'layer')?.[1] === '"F.SilkS"')) {
    const center = record(shape, 'center'), end = record(shape, 'end');
    if (center && end && shape[0] === 'fp_circle') {
      const [x, y] = toBoard(xyz(center));
      const [x2, y2] = toBoard(xyz(end));
      const radius = Math.hypot(x - x2, y - y2) + 0.1;
      hits.push(box(x, y, radius, radius));
      continue;
    }
    const coords: Point[] = [];
    for (const id of ['start', 'mid', 'end']) {
      const point = record(shape, id);
      if (point) coords.push(toBoard(xyz(point)));
    }
    const poly = record(shape, 'pts');
    if (poly) coords.push(...records(poly, 'xy').map(xyz).map(toBoard));
    if (coords.length) hits.push(rect(coords, 0.1));
  }
  return hits;
}

const offsets: Point[] = [];
for (let dx = -20; dx <= 20; dx++) {
  for (let dy = -20; dy <= 20; dy++) offsets.push([dx * 0.32, dy * 0.32]);
}
offsets.sort(([ax, ay], [bx, by]) => Math.hypot(ax, ay) - Math.hypot(bx, by) || ay - by || ax - bx);

export function positionSilkReferences(footprints: readonly Node[][], legend: readonly Node[][], sites: readonly PadSite[],
  boardWidth: number, boardHeight: number, holes: readonly Box[], preferred: ReadonlyMap<string, Point>) {
  const obstacles = [...holes, ...footprints.flatMap(stockInk),
    ...sites.map(pad => box(pad.x, pad.y, pad.halfWidth + 0.1, pad.halfHeight + 0.1))];
  const conflicts: string[] = [];
  const labels = [
    ...footprints.map(footprint => {
      const ref = records(footprint, 'property').find(prop => prop[1] === '"Reference"')!;
      return { ref, label: JSON.parse(String(ref[2])) as string, ...footprintTransform(footprint) };
    }),
    ...legend.map(ref => ({ ref, label: JSON.parse(String(ref[1])) as string,
      toBoard: (position: Point) => position, toLocal: (position: Point) => position })),
  ].sort((a, b) => Number(preferred.has(b.label)) - Number(preferred.has(a.label)) ||
    b.label.length - a.label.length || a.label.localeCompare(b.label));

  for (const { ref, label, toBoard, toLocal } of labels) {
    const place = record(ref, 'at')!;
    const [x, y] = preferred.get(label) ?? toBoard(xyz(place));
    const sizes = record(record(record(ref, 'effects')!, 'font')!, 'size')!;
    const halfWidth = Math.max(0.5, label.length * 0.41 * number(sizes[1]));
    const halfHeight = Math.max(0.55, number(sizes[2]) * 0.59);
    const chosen = offsets.find(([dx, dy]) => {
      const bounds = box(x + dx, y + dy, halfWidth, halfHeight);
      return bounds.left > 0.35 && bounds.right < boardWidth - 0.35 && bounds.top > 0.35 &&
        bounds.bottom < boardHeight - 0.35 && !obstacles.some(occupied => overlaps(bounds, occupied, 0.19));
    });
    if (!chosen) {
      conflicts.push(label);
      continue;
    }
    const adjusted: Point = [x + chosen[0], y + chosen[1]];
    const [localX, localY] = toLocal(adjusted);
    place[1] = round(localX);
    place[2] = round(localY);
    obstacles.push(box(adjusted[0], adjusted[1], halfWidth, halfHeight));
  }
  return conflicts;
}
