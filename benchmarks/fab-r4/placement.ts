import type { Placement, Position } from './design.js';

type Node = string | Node[];
export type Box = { left: number; top: number; right: number; bottom: number };
const parts = (root: Node[], name: string) => root.filter((item): item is Node[] => Array.isArray(item) && item[0] === name);
const item = (root: Node[], name: string) => parts(root, name)[0];
const layer = (root: Node[], name: string) => item(root, 'layer')?.[1] === '"' + name + '"';
type XY = readonly [number, number];
const point = (entry: Node[]): XY => [Number(entry[1]), Number(entry[2])];
const padding = 0.13;
export const overlaps = (a: Box, b: Box, gap = 0) => a.left < b.right + gap && a.right > b.left - gap &&
   a.top < b.bottom + gap && a.bottom > b.top - gap;
export const box = (x: number, y: number, a: number, b: number): Box =>
  ({ left: x - a, top: y - b, right: x + a, bottom: y + b });

const n = (value: number) => Number(value.toFixed(5));

function transform([x, y, angle = 0]: Position, [dx, dy]: XY): XY {
  const turn = angle * Math.PI / 180;
  return [x + Math.cos(turn) * dx + Math.sin(turn) * dy, y - Math.sin(turn) * dx + Math.cos(turn) * dy];
}

function bounds(points: XY[]): Box {
  const x = points.map(value => value[0]);
  const y = points.map(value => value[1]);
  return { left: Math.min(...x), top: Math.min(...y), right: Math.max(...x), bottom: Math.max(...y) };
}

function courtyardPoints(footprint: Node[]) {
  const result: XY[] = [];
  for (const shape of footprint.filter((node): node is Node[] => Array.isArray(node) && layer(node, 'F.CrtYd'))) {
    for (const key of ['start', 'mid', 'end']) {
      const field = item(shape, key);
      if (field) result.push(point(field));
    }
    const list = item(shape, 'pts');
    if (list) result.push(...parts(list, 'xy').map(point));
    const center = item(shape, 'center');
    const end = item(shape, 'end');
    if (center && end && shape[0] === 'fp_circle') {
      const [x, y] = point(center);
      const [cx, cy] = point(end);
      const radius = Math.hypot(cx - x, cy - y);
      result.push([x - radius, y - radius], [x + radius, y + radius]);
    }
  }
  if (result.length) return result;
  for (const pad of parts(footprint, 'pad')) {
    const [x, y] = point(item(pad, 'at')!);
    const [w, h] = point(item(pad, 'size')!);
    result.push([x - w / 2 - 0.5, y - h / 2 - 0.5], [x + w / 2 + 0.5, y + h / 2 + 0.5]);
  }
  return result;
}

function courtyard(placement: Placement, root: Node[], at: Position): Box[] {
  if (placement.part === 'mcu') {
    // KiCad retains 15 mm clearance outside the ESP32-S3 antenna. This
    // stepped stock courtyard is the union of the body and antenna areas.
    const stepped: readonly [XY, XY][] = [[[-9.75, -6.75], [9.75, 13.45]], [[-24, -27.75], [24, -6.75]]];
    return stepped.map(corners => bounds(corners.map(local => transform(at, local))));
  }
  const points = courtyardPoints(root);
  return points.length ? [bounds(points.map(local => transform(at, local)))] : [];
}

function area(footprint: readonly Box[]) {
  return footprint.reduce((sum, item) => sum + (item.right - item.left) * (item.bottom - item.top), 0);
}

const offsets: XY[] = [];
for (let y = -24; y <= 24; y++) {
  for (let x = -24; x <= 24; x++) offsets.push([x * 0.35, y * 0.35]);
}
offsets.sort(([ax, ay], [bx, by]) => Math.hypot(ax, ay) - Math.hypot(bx, by) ||
  Math.abs(ay) - Math.abs(by) || ay - by || ax - bx);

export function placeFootprints(placements: Placement[], footprints: ReadonlyMap<string, Node[]>,
  boardWidth: number, boardHeight: number, holeKeepouts: readonly Box[], fixedReferences: ReadonlySet<string>) {
  const present = placements.filter((placement): placement is Placement & { at: Position } =>
    placement.at !== undefined && footprints.has(placement.part));
  const obstacles = [...holeKeepouts];
  const moved = [];
  const conflicts = [];
  const byRef: Record<string, Box[]> = {};
  const register = (placement: Placement & { at: Position }, bounds: Box[]) => {
    byRef[placement.ref] = bounds;
    obstacles.push(...bounds);
  };
  for (const placement of present.filter(item => fixedReferences.has(item.ref))) {
    const reserved = courtyard(placement, footprints.get(placement.part)!, placement.at);
    if (reserved.some(region => obstacles.some(other => overlaps(region, other, padding)))) conflicts.push(placement.ref);
    register(placement, reserved);
  }
  const movable = present.filter(item => !fixedReferences.has(item.ref)).map(placement => {
    const root = footprints.get(placement.part)!;
    return { placement, root, area: area(courtyard(placement, root, placement.at)) };
  }).sort((a, b) => b.area - a.area || a.placement.ref.localeCompare(b.placement.ref, 'en', { numeric: true }));

  for (const { placement, root } of movable) {
    const initial = placement.at;
    const [x, y, angle] = initial;
    const initialShapes = courtyard(placement, root, initial);
    const near = offsets.find(([dx, dy]) => initialShapes.every(shape => {
      const relocated = { left: shape.left + dx, right: shape.right + dx, top: shape.top + dy, bottom: shape.bottom + dy };
      return relocated.left >= 0.35 && relocated.right <= boardWidth - 0.35 && relocated.top >= 0.35 &&
        relocated.bottom <= boardHeight - 0.35 && !obstacles.some(other => overlaps(relocated, other, padding));
    }));
    if (!near) conflicts.push(placement.ref);
    else if (near[0] || near[1]) {
      placement.at = [n(x + near[0]), n(y + near[1]), angle];
      moved.push({ ref: placement.ref, from: initial, to: placement.at });
    }
    register(placement, courtyard(placement, root, placement.at));
  }
  return { moved, conflicts, byRef };
}
