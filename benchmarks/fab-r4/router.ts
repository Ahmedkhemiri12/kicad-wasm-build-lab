export type Point = readonly [number, number];
export interface PadSite {
  ref: string;
  number: string;
  x: number;
  y: number;
  halfWidth: number;
  halfHeight: number;
  through: boolean;
  net: number;
}
export interface Track {
  a: Point;
  b: Point;
  layer: 'F.Cu' | 'B.Cu';
  net: number;
  width: number;
}
export interface Via {
  at: Point;
  net: number;
}
interface Block {
  x: number;
  y: number;
  radius: number;
  halfWidth?: number;
  halfHeight?: number;
}
interface RouteResult {
  tracks: Track[];
  vias: Via[];
  incomplete: { net: number; pin: string }[];
}
type Position = { cell: number; priority: number };
const grid = 0.18;
const trackWidth = 0.22;
const routeClearance = 0.16;

class Queue {
  private entries: Position[] = [];
  push(cell: number, priority: number) {
    const next = { cell, priority };
    let slot = this.entries.length;
    this.entries.push(next);
    while (slot > 0) {
      const parent = (slot - 1) >> 1;
      if (this.entries[parent].priority <= priority) break;
      this.entries[slot] = this.entries[parent];
      slot = parent;
    }
    this.entries[slot] = next;
  }
  pop(): Position | undefined {
    const first = this.entries[0];
    const last = this.entries.pop();
    if (this.entries.length === 0 || last === undefined) return first;
    let slot = 0;
    for (;;) {
      const left = slot * 2 + 1;
      if (left >= this.entries.length) break;
      const right = left + 1;
      const child = right < this.entries.length && this.entries[right].priority < this.entries[left].priority ? right : left;
      if (last.priority <= this.entries[child].priority) break;
      this.entries[slot] = this.entries[child];
      slot = child;
    }
    this.entries[slot] = last;
    return first;
  }
}

const deltas = [
  [-1, 0], [1, 0], [0, -1], [0, 1],
  [-1, -1], [1, -1], [-1, 1], [1, 1],
] as const;
const distance = (a: PadSite, b: PadSite) => Math.hypot(a.x - b.x, a.y - b.y);
const rounded = (value: number) => Number(value.toFixed(5));
const point = (pad: PadSite): Point => [rounded(pad.x), rounded(pad.y)];

class Router {
  private readonly nx: number;
  private readonly ny: number;
  private readonly plane: number;
  private readonly pads: Int32Array;
  private readonly tracksGrid: Int32Array;
  private readonly score: Float64Array;
  private readonly previous: Int32Array;
  private readonly visited: Uint32Array;
  private generation = 0;
  readonly result: RouteResult = { tracks: [], vias: [], incomplete: [] };

  constructor(width: number, height: number, private readonly keepouts: readonly Block[], pads: readonly PadSite[]) {
    this.nx = Math.floor(width / grid);
    this.ny = Math.floor(height / grid);
    this.plane = this.nx * this.ny;
    const size = this.plane * 2;
    this.pads = new Int32Array(size);
    this.tracksGrid = new Int32Array(size);
    this.score = new Float64Array(size);
    this.previous = new Int32Array(size);
    this.visited = new Uint32Array(size);
    for (const pad of pads) {
      const expand = routeClearance + trackWidth / 2 + 0.027;
      const x0 = Math.ceil((pad.x - pad.halfWidth - expand) / grid);
      const x1 = Math.floor((pad.x + pad.halfWidth + expand) / grid);
      const y0 = Math.ceil((pad.y - pad.halfHeight - expand) / grid);
      const y1 = Math.floor((pad.y + pad.halfHeight + expand) / grid);
      for (let layer = 0; layer < (pad.through ? 2 : 1); layer++) {
        for (let y = Math.max(0, y0); y <= Math.min(y1, this.ny - 1); y++) {
          for (let x = Math.max(0, x0); x <= Math.min(x1, this.nx - 1); x++) {
            const index = this.cell(x, y, layer);
            const existing = this.pads[index];
            const net = pad.net || -1;
            this.pads[index] = !existing || existing === net ? net : -1;
          }
        }
      }
    }
  }

  private cell(x: number, y: number, layer: number) {
    return x + y * this.nx + layer * this.plane;
  }

  private back(index: number) {
    return index >= this.plane ? 1 : 0;
  }

  private coordinates(index: number): readonly [number, number] {
    const flat = index % this.plane;
    return [flat % this.nx, Math.floor(flat / this.nx)];
  }

  private padCell(pad: PadSite, layer: number) {
    return this.cell(Math.round(pad.x / grid), Math.round(pad.y / grid), layer);
  }

  private boardPoint(index: number): Point {
    const [x, y] = this.coordinates(index);
    return [rounded(x * grid), rounded(y * grid)];
  }

  private free(x: number, y: number, layer: number, net: number, target: number) {
    if (x < 3 || y < 3 || x >= this.nx - 2 || y >= this.ny - 2) return false;
    const index = this.cell(x, y, layer);
    if (index === target) return true;
    if (this.pads[index] && this.pads[index] !== net) return false;
    if (this.tracksGrid[index] && this.tracksGrid[index] !== net) return false;
    const px = x * grid, py = y * grid;
    return !this.keepouts.some(area => area.halfWidth && area.halfHeight
      ? Math.abs(px - area.x) < area.halfWidth && Math.abs(py - area.y) < area.halfHeight
      : Math.abs(px - area.x) < area.radius && Math.abs(py - area.y) < area.radius &&
        Math.hypot(area.x - px, area.y - py) < area.radius);
  }

  private canDropVia(x: number, y: number, net: number) {
    if (x < 6 || y < 6 || x >= this.nx - 5 || y >= this.ny - 5) return false;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx * dx + dy * dy > 4) continue;
        for (let layer = 0; layer < 2; layer++) {
          const index = this.cell(x + dx, y + dy, layer);
          if (this.pads[index] || !this.free(x + dx, y + dy, layer, net, -1)) return false;
        }
      }
    }
    return true;
  }

  private path(start: number, end: number, net: number): number[] | undefined {
    if (start === end) return [start];
    const [targetX, targetY] = this.coordinates(end);
    const heuristic = (x: number, y: number, layer: number) =>
      Math.hypot(targetX - x, targetY - y) + (layer !== this.back(end) ? 6 : 0);
    const queue = new Queue();
    const generation = ++this.generation;
    this.score[start] = 0;
    this.visited[start] = generation;
    this.previous[start] = -1;
    const [sx, sy] = this.coordinates(start);
    queue.push(start, heuristic(sx, sy, this.back(start)));
    const offer = (index: number, previous: number, next: number, h: number) => {
      if (this.visited[index] === generation && this.score[index] <= next) return;
      this.visited[index] = generation;
      this.score[index] = next;
      this.previous[index] = previous;
      queue.push(index, next + h);
    };
    for (let visits = 0; visits < 140_000; visits++) {
      const entry = queue.pop();
      if (!entry) return undefined;
      const { cell, priority } = entry;
      if (cell === end) {
        const path: number[] = [];
        for (let index = end; index !== -1; index = this.previous[index]) path.push(index);
        return path.reverse();
      }
      const [x, y] = this.coordinates(cell);
      const layer = this.back(cell);
      const score = this.score[cell];
      if (priority > score + heuristic(x, y, layer) + 1e-8) continue;
      for (const [dx, dy] of deltas) {
        const avoidCorner = dx !== 0 && dy !== 0;
        if (!this.free(x + dx, y + dy, layer, net, end)) continue;
        if (avoidCorner && (!this.free(x + dx, y, layer, net, end) || !this.free(x, y + dy, layer, net, end))) continue;
        const tendency = (layer === 0 && dy !== 0 || layer === 1 && dx !== 0) ? 0.08 : 0;
        offer(this.cell(x + dx, y + dy, layer), cell, score + (avoidCorner ? 1.414214 : 1) + tendency,
          heuristic(x + dx, y + dy, layer));
      }
      const other = 1 - layer;
      if (this.canDropVia(x, y, net)) offer(this.cell(x, y, other), cell, score + 10, heuristic(x, y, other));
    }
  }

  private occupy(index: number, net: number, radius: number) {
    const [x, y] = this.coordinates(index);
    const z = this.back(index);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        if (x + dx < 0 || x + dx >= this.nx || y + dy < 0 || y + dy >= this.ny) continue;
        const cell = this.cell(x + dx, y + dy, z);
        this.tracksGrid[cell] ||= net;
      }
    }
  }

  private record(path: number[], from: PadSite, to: PadSite, net: number) {
    const addTrack = (a: Point, b: Point, layer: number) => {
      if (a[0] !== b[0] || a[1] !== b[1]) this.result.tracks.push({ a, b, layer: layer ? 'B.Cu' : 'F.Cu', net, width: trackWidth });
    };
    addTrack(point(from), this.boardPoint(path[0]), this.back(path[0]));
    let start = path[0];
    let last = start;
    let direction: number | undefined;
    for (const index of path) {
      this.occupy(index, net, 2);
      if (index === last) continue;
      const change = this.back(index) !== this.back(last);
      const vector = index - last;
      if (change || (direction !== undefined && vector !== direction)) {
        addTrack(this.boardPoint(start), this.boardPoint(last), this.back(last));
        start = last;
      }
      if (change) {
        this.result.vias.push({ at: this.boardPoint(last), net });
        this.occupy(last, net, 3);
        this.occupy(index, net, 3);
        start = index;
        direction = undefined;
      } else {
        direction = vector;
      }
      last = index;
    }
    addTrack(this.boardPoint(start), this.boardPoint(last), this.back(last));
    addTrack(this.boardPoint(last), point(to), this.back(last));
  }

  connect(points: PadSite[], net: number) {
    const connected = [points[0]];
    const detached = points.slice(1);
    while (detached.length) {
      let closest = Number.POSITIVE_INFINITY;
      let targetIndex = 0;
      for (const a of connected) {
        for (const [index, b] of detached.entries()) {
          const estimate = distance(a, b);
          if (estimate < closest) {
            closest = estimate;
            targetIndex = index;
          }
        }
      }
      const [target] = detached.splice(targetIndex, 1);
      const alternatives = [...connected].sort((a, b) => distance(a, target) - distance(b, target)).slice(0, 4);
      const succeeded = alternatives.some(source => {
        for (const [startLayer, endLayer] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          if ((startLayer && !source.through) || (endLayer && !target.through)) continue;
          const start = this.padCell(source, startLayer);
          const end = this.padCell(target, endLayer);
          const candidate = this.path(start, end, net);
          if (!candidate) continue;
          this.record(candidate, source, target, net);
          return true;
        }
        return false;
      });
      if (succeeded) connected.push(target);
      else this.result.incomplete.push({ net, pin: target.ref + '.' + target.number });
    }
  }
}

export function routeBoard(width: number, height: number, pads: readonly PadSite[], keepouts: readonly Block[],
  priorityNets: readonly number[]) {
  const netSites = new Map<number, PadSite[]>();
  for (const pad of pads) {
    if (!pad.net) continue;
    const sites = netSites.get(pad.net) ?? [];
    sites.push(pad);
    netSites.set(pad.net, sites);
  }
  const span = (sites: PadSite[]) => {
    const xx = sites.map(site => site.x);
    const yy = sites.map(site => site.y);
    return Math.max(...xx) - Math.min(...xx) + Math.max(...yy) - Math.min(...yy);
  };
  const ranking = (net: number) => priorityNets.includes(net) ? priorityNets.indexOf(net) : Number.POSITIVE_INFINITY;
  const nets = [...netSites].filter(([, sites]) => sites.length > 1).sort(([a, first], [b, next]) => {
    const delta = ranking(a) - ranking(b);
    return Number.isNaN(delta) || delta === 0 ? span(first) - span(next) || a - b : delta;
  });
  const router = new Router(width, height, keepouts, pads);
  for (const [net, sites] of nets) router.connect(sites, net);
  return router.result;
}
