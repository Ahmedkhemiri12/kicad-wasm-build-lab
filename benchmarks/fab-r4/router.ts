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
export interface FixedConnection {
  from: readonly [ref: string, pin: string];
  to: readonly [ref: string, pin: string];
  corners: readonly Point[];
}
export interface FixedEscape {
  pin: FixedConnection['from'];
  at: Point;
  retryOnly?: boolean;
}
export interface BackTraceRepair {
  pin: FixedConnection['from'];
  origin: Point;
  frontCorners: readonly Point[];
  via: Point;
  backCorners: readonly Point[];
  join: Point;
  target: readonly [Point, Point];
}
interface Block {
  x: number;
  y: number;
  radius: number;
  halfWidth?: number;
  halfHeight?: number;
}
interface EscapeReceipt {
  pin: string;
  at: Point;
  accepted: boolean;
  blockedBy?: 'via' | 'trace';
  cleanup?: 'connected' | 'unused-via-removed' | 'unused-stub-and-via-removed';
}
interface RouteResult {
  tracks: Track[];
  vias: Via[];
  incomplete: { net: number; pin: string }[];
  fixedConnections: { from: string; to: string; accepted: boolean; blockedSegment?: number }[];
  fixedEscapes: EscapeReceipt[];
}
type Position = { cell: number; priority: number };
const grid = 0.18;
const trackWidth = 0.22;
const routeClearance = 0.16;
const edgeClearance = 0.25;
const viaRadius = 0.31;
const trackSpacing = trackWidth + routeClearance;
const viaTrackSpacing = viaRadius + trackWidth / 2 + routeClearance;
const viaSpacing = viaRadius * 2 + routeClearance;
const maxLocalEscape = 4;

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

// Rasterize each undirected grid edge from its canonical start. A grid vertex
// alone cannot express the clearance between two diagonal track centerlines.
const forward = [[1, 0], [0, 1], [1, 1], [-1, 1]] as const;
const deltas = [
  [-1, 0, 0, true], [1, 0, 0, false], [0, -1, 1, true], [0, 1, 1, false],
  [-1, -1, 2, true], [1, -1, 3, true], [-1, 1, 3, false], [1, 1, 2, false],
] as const;
const distance = (a: PadSite, b: PadSite) => Math.hypot(a.x - b.x, a.y - b.y);
const rounded = (value: number) => Number(value.toFixed(5));
const point = (pad: PadSite): Point => [rounded(pad.x), rounded(pad.y)];
const samePoint = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-8;
const sq = (n: number) => n * n;

function pointSegment(p: Point, a: Point, b: Point) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const span = sq(dx) + sq(dy);
  const parameter = span ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / span)) : 0;
  return sq(p[0] - a[0] - dx * parameter) + sq(p[1] - a[1] - dy * parameter);
}

function overlap(a: Point, b: Point, c: Point, d: Point, spacing: number) {
  return Math.min(a[0], b[0]) <= Math.max(c[0], d[0]) + spacing &&
    Math.min(c[0], d[0]) <= Math.max(a[0], b[0]) + spacing &&
    Math.min(a[1], b[1]) <= Math.max(c[1], d[1]) + spacing &&
    Math.min(c[1], d[1]) <= Math.max(a[1], b[1]) + spacing;
}

function segmentSpacing(a: Point, b: Point, c: Point, d: Point, spacing: number) {
  if (!overlap(a, b, c, d, spacing)) return false;
  const cross = (x: Point, y: Point, z: Point) =>
    (y[0] - x[0]) * (z[1] - x[1]) - (y[1] - x[1]) * (z[0] - x[0]);
  // Strict straddling covers crossing interiors. Endpoint/collinear contacts
  // are covered by the point-to-segment comparisons, including a via center.
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
  const limit = sq(spacing);
  return pointSegment(a, c, d) < limit || pointSegment(b, c, d) < limit ||
    pointSegment(c, a, b) < limit || pointSegment(d, a, b) < limit;
}

function insideEnvelope(a: Point, b: Point, x: number, y: number, halfWidth: number, halfHeight: number) {
  const left = x - halfWidth, right = x + halfWidth, top = y - halfHeight, bottom = y + halfHeight;
  let enter = 0, exit = 1;
  for (const [axis, low, high] of [[0, left, right], [1, top, bottom]] as const) {
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (a[axis] < low || a[axis] > high) return false;
      continue;
    }
    const first = (low - a[axis]) / delta, last = (high - a[axis]) / delta;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
    if (enter > exit) return false;
  }
  return true;
}

class Router {
  private readonly nx: number;
  private readonly ny: number;
  private readonly plane: number;
  private readonly occupiedEdges: Int32Array[];
  private readonly viaPads: Uint8Array;
  private readonly viaSpacingGrid: Uint8Array;
  private readonly viaTracks: Int32Array;
  private readonly viaCenters: Int32Array;
  private readonly score: Float64Array;
  private readonly previous: Int32Array;
  private readonly visited: Uint32Array;
  private readonly signalEscapes = new Map<PadSite, number>();
  private readonly fixedGroups = new Map<PadSite, Set<PadSite>>();
  private readonly fixedSignalCopper: { pad: PadSite; trace: Track; via: Via; receipt: EscapeReceipt }[] = [];
  private generation = 0;
  readonly missedSites = new Set<PadSite>();
  readonly result: RouteResult = { tracks: [], vias: [], incomplete: [], fixedConnections: [], fixedEscapes: [] };

  constructor(private readonly width: number, private readonly height: number, private readonly keepouts: readonly Block[],
    private readonly sites: readonly PadSite[]) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2)
      throw new Error('Invalid benchmark routing board dimensions');
    this.nx = Math.floor(width / grid);
    this.ny = Math.floor(height / grid);
    this.plane = this.nx * this.ny;
    const size = this.plane * 2;
    this.occupiedEdges = forward.map(() => new Int32Array(size));
    this.viaPads = new Uint8Array(this.plane);
    this.viaSpacingGrid = new Uint8Array(this.plane);
    this.viaTracks = new Int32Array(this.plane);
    this.viaCenters = new Int32Array(this.plane);
    this.score = new Float64Array(size);
    this.previous = new Int32Array(size);
    this.visited = new Uint32Array(size);
    for (const pad of sites) {
      const snapX = Math.round(pad.x / grid), snapY = Math.round(pad.y / grid);
      if (!Number.isFinite(pad.x) || !Number.isFinite(pad.y) || pad.x < 0 || pad.y < 0 ||
          pad.x > width || pad.y > height || !this.contains(snapX, snapY))
        throw new Error('Pad ' + pad.ref + '.' + pad.number + ' center outside routing grid at ' + pad.x + ',' + pad.y);
      const topLeft: Point = [pad.x - pad.halfWidth, pad.y - pad.halfHeight];
      const bottomRight: Point = [pad.x + pad.halfWidth, pad.y + pad.halfHeight];
      const gap = routeClearance + trackWidth / 2;
      this.forBounds(topLeft, bottomRight, gap + grid * Math.SQRT2, (x, y) => {
        const from: Point = [x * grid, y * grid];
        for (const [orientation, [dx, dy]] of forward.entries()) {
          if (!this.contains(x + dx, y + dy) ||
              !insideEnvelope(from, [(x + dx) * grid, (y + dy) * grid], pad.x, pad.y,
                pad.halfWidth + gap, pad.halfHeight + gap)) continue;
          this.block(this.occupiedEdges[orientation], this.cell(x, y, 0), pad.net || -1);
          if (pad.through) this.block(this.occupiedEdges[orientation], this.cell(x, y, 1), pad.net || -1);
        }
      });
      const padViaGap = viaRadius + routeClearance;
      this.forBounds(topLeft, bottomRight, padViaGap, (x, y) => { this.viaPads[this.cell(x, y, 0)] = 1; });
    }
    for (const area of keepouts) {
      const rx = area.halfWidth ?? area.radius;
      const ry = area.halfHeight ?? area.radius;
      const border = trackWidth / 2 + grid * Math.SQRT2;
      this.forBounds([area.x - rx, area.y - ry], [area.x + rx, area.y + ry], border, (x, y) => {
        const from: Point = [x * grid, y * grid];
        for (const [orientation, [dx, dy]] of forward.entries()) {
          if (!this.contains(x + dx, y + dy) ||
              this.outsideKeepouts(from, [(x + dx) * grid, (y + dy) * grid], trackWidth / 2)) continue;
          this.occupiedEdges[orientation][this.cell(x, y, 0)] = -1;
          this.occupiedEdges[orientation][this.cell(x, y, 1)] = -1;
        }
      });
    }
  }

  private contains(x: number, y: number) {
    return x >= 0 && x < this.nx && y >= 0 && y < this.ny;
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

  private forBounds(a: Point, b: Point, border: number, visit: (x: number, y: number) => void) {
    const x0 = Math.max(0, Math.ceil((Math.min(a[0], b[0]) - border) / grid));
    const y0 = Math.max(0, Math.ceil((Math.min(a[1], b[1]) - border) / grid));
    const x1 = Math.min(this.nx - 1, Math.floor((Math.max(a[0], b[0]) + border) / grid));
    const y1 = Math.min(this.ny - 1, Math.floor((Math.max(a[1], b[1]) + border) / grid));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) visit(x, y);
  }

  private boardPoint(index: number): Point {
    const [x, y] = this.coordinates(index);
    return [rounded(x * grid), rounded(y * grid)];
  }

  private outsideKeepouts(a: Point, b: Point, radius: number) {
    return !this.keepouts.some(area => area.halfWidth && area.halfHeight
      ? insideEnvelope(a, b, area.x, area.y, area.halfWidth + radius, area.halfHeight + radius)
      : pointSegment([area.x, area.y], a, b) < sq(area.radius + radius));
  }

  private insideEdge(point: Point, radius: number) {
    const gap = edgeClearance + radius;
    return point[0] >= gap - 1e-8 && point[1] >= gap - 1e-8 &&
      point[0] <= this.width - gap + 1e-8 && point[1] <= this.height - gap + 1e-8;
  }

  private gridPointInsideEdge(x: number, y: number) {
    return this.contains(x, y) && this.insideEdge([x * grid, y * grid], trackWidth / 2);
  }

  private canDropVia(x: number, y: number, net: number) {
    const cell = this.cell(x, y, 0);
    if (this.viaCenters[cell]) return this.viaCenters[cell] === net;
    const center: Point = [x * grid, y * grid];
    return !this.viaPads[cell] && !this.viaSpacingGrid[cell] &&
      (!this.viaTracks[cell] || this.viaTracks[cell] === net) &&
      this.insideEdge(center, viaRadius) && this.outsideKeepouts(center, center, viaRadius);
  }

  private path(starts: number[], ends: number[], net: number, excludedVias: ReadonlySet<number>,
    localCostLimit?: number): number[] | undefined {
    if (!starts.length || !ends.length) return undefined;
    const destinations = new Set(ends);
    const [targetX, targetY] = this.coordinates(ends[0]);
    const targetLayer = this.back(ends[0]);
    const targetRadius = Math.max(...ends.map(index => {
      const [x, y] = this.coordinates(index);
      return Math.hypot(x - targetX, y - targetY);
    }));
    const heuristic = (x: number, y: number, layer: number) =>
      Math.max(0, Math.hypot(targetX - x, targetY - y) - targetRadius) + (layer !== targetLayer ? 6 : 0);
    const queue = new Queue();
    const generation = ++this.generation;
    for (const [rank, start] of starts.entries()) {
      const distancePenalty = rank / starts.length;
      this.score[start] = distancePenalty;
      this.visited[start] = generation;
      this.previous[start] = -1;
      const [sx, sy] = this.coordinates(start);
      queue.push(start, distancePenalty + heuristic(sx, sy, this.back(start)));
    }
    const offer = (index: number, previous: number, next: number, h: number) => {
      if (localCostLimit !== undefined && next > localCostLimit) return;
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
      if (destinations.has(cell)) {
        const path: number[] = [];
        for (let index = cell; index !== -1; index = this.previous[index]) path.push(index);
        return path.reverse();
      }
      const [x, y] = this.coordinates(cell);
      const layer = this.back(cell);
      const score = this.score[cell];
      if (priority > score + heuristic(x, y, layer) + 1e-8) continue;
      for (const [dx, dy, orientation, reverse] of deltas) {
        const avoidCorner = dx !== 0 && dy !== 0;
        if (!this.gridPointInsideEdge(x + dx, y + dy)) continue;
        const nextCell = this.cell(x + dx, y + dy, layer);
        const obstacle = this.occupiedEdges[orientation][reverse ? nextCell : cell];
        if (obstacle && obstacle !== net) continue;
        const tendency = (layer === 0 && dy !== 0 || layer === 1 && dx !== 0) ? 0.08 : 0;
        offer(nextCell, cell, score + (avoidCorner ? 1.414214 : 1) + tendency,
          heuristic(x + dx, y + dy, layer));
      }
      const other = 1 - layer;
      if (localCostLimit === undefined && !excludedVias.has(cell % this.plane) && this.canDropVia(x, y, net))
        offer(this.cell(x, y, other), cell, score + 10, heuristic(x, y, other));
    }
  }

  private block(array: Int32Array, cell: number, net: number) {
    const current = array[cell];
    array[cell] = !current || current === net ? net : -1;
  }

  private occupyEdges(a: Point, b: Point, layer: number, net: number, spacing: number) {
    const stop = spacing + grid * Math.SQRT2;
    this.forBounds(a, b, stop, (x, y) => {
      const p: Point = [x * grid, y * grid];
      const index = this.cell(x, y, layer);
      for (const [orientation, [dx, dy]] of forward.entries()) {
        if (this.contains(x + dx, y + dy) &&
            segmentSpacing(a, b, p, [(x + dx) * grid, (y + dy) * grid], spacing))
          this.block(this.occupiedEdges[orientation], index, net);
      }
    });
  }

  private occupyTrack(a: Point, b: Point, layer: number, net: number) {
    // Subdivide long segments only for the raster bounds, not in the output.
    // A long diagonal would otherwise visit nearly an entire board rectangle.
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const slices = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 1.5));
    let start = a;
    for (let i = 1; i <= slices; i++) {
      const finish: Point = i === slices ? b : [a[0] + dx * i / slices, a[1] + dy * i / slices];
      this.occupyEdges(start, finish, layer, net, trackSpacing);
      this.forBounds(start, finish, viaTrackSpacing, (x, y) => {
        if (pointSegment([x * grid, y * grid], start, finish) < sq(viaTrackSpacing))
          this.block(this.viaTracks, this.cell(x, y, 0), net);
      });
      start = finish;
    }
  }

  private occupyVia(index: number, net: number) {
    const xy = index % this.plane;
    if (this.viaCenters[xy] === net) return;
    this.viaCenters[xy] = net;
    const at = this.boardPoint(index);
    const via = { at, net };
    this.result.vias.push(via);
    for (const layer of [0, 1]) this.occupyEdges(at, at, layer, net, viaTrackSpacing);
    this.forBounds(at, at, viaSpacing, (x, y) => {
      if (sq(x * grid - at[0]) + sq(y * grid - at[1]) < sq(viaSpacing))
        this.viaSpacingGrid[this.cell(x, y, 0)] = 1;
    });
    return via;
  }

  private trackAvailable(a: Point, b: Point, layer: number, net: number) {
    const radius = trackWidth / 2;
    if (!this.insideEdge(a, radius) || !this.insideEdge(b, radius) || !this.outsideKeepouts(a, b, radius))
      return false;
    const gap = routeClearance + radius;
    if (this.sites.some(other => other.net !== net && (!layer || other.through) &&
        insideEnvelope(a, b, other.x, other.y, other.halfWidth + gap, other.halfHeight + gap))) return false;
    const trackLayer = layer ? 'B.Cu' : 'F.Cu';
    return !this.result.tracks.some(track => track.net !== net && track.layer === trackLayer &&
      segmentSpacing(a, b, track.a, track.b, trackSpacing)) &&
      !this.result.vias.some(via => via.net !== net && pointSegment(via.at, a, b) < sq(viaTrackSpacing));
  }

  private endpoints(pad: PadSite, layer: number, net: number) {
    if (layer && !pad.through) {
      const via = this.signalEscapes.get(pad);
      return via === undefined ? [] : [via + this.plane];
    }
    const origin = point(pad);
    const x0 = Math.round(origin[0] / grid), y0 = Math.round(origin[1] / grid);
    const candidates: number[] = [];
    if (!this.insideEdge(origin, trackWidth / 2)) return candidates;
    for (const [dx, dy] of [[0, 0], ...deltas]) {
      const x = x0 + dx, y = y0 + dy;
      if (!this.gridPointInsideEdge(x, y)) continue;
      const at: Point = [x * grid, y * grid];
      if (this.trackAvailable(origin, at, layer, net)) candidates.push(this.cell(x, y, layer));
    }
    return candidates.sort((a, b) => pointSegment(origin, this.boardPoint(a), this.boardPoint(a)) -
      pointSegment(origin, this.boardPoint(b), this.boardPoint(b)));
  }

  private conflictingVia(path: number[]) {
    const newVias: Point[] = [];
    for (let i = 1; i < path.length; i++) {
      const now = path[i];
      if (this.back(now) === this.back(path[i - 1]) || this.viaCenters[now % this.plane]) continue;
      const at = this.boardPoint(now);
      if (newVias.some(other => sq(at[0] - other[0]) + sq(at[1] - other[1]) < sq(viaSpacing))) return now % this.plane;
      newVias.push(at);
    }
  }

  private addTrack(a: Point, b: Point, layer: number, net: number) {
    if (a[0] === b[0] && a[1] === b[1]) return;
    const track: Track = { a, b, layer: layer ? 'B.Cu' : 'F.Cu', net, width: trackWidth };
    this.result.tracks.push(track);
    this.occupyTrack(a, b, layer, net);
    return track;
  }

  private record(path: number[], from: Point, to: Point, net: number) {
    this.addTrack(from, this.boardPoint(path[0]), this.back(path[0]), net);
    let start = path[0];
    let last = start;
    let direction: number | undefined;
    for (const index of path) {
      if (index === last) continue;
      const change = this.back(index) !== this.back(last);
      const vector = index - last;
      if (change || (direction !== undefined && vector !== direction)) {
        this.addTrack(this.boardPoint(start), this.boardPoint(last), this.back(last), net);
        start = last;
      }
      if (change) {
        this.occupyVia(last, net);
        start = index;
        direction = undefined;
      } else {
        direction = vector;
      }
      last = index;
    }
    this.addTrack(this.boardPoint(start), this.boardPoint(last), this.back(last), net);
    this.addTrack(this.boardPoint(last), to, this.back(last), net);
  }

  private groupOf(pad: PadSite) {
    return this.fixedGroups.get(pad) ?? new Set([pad]);
  }

  private findPad([ref, pin]: FixedConnection['from']) {
    const matches = this.sites.filter(site => site.ref === ref && site.number === pin);
    if (matches.length !== 1) throw new Error('Routing guide requires a unique pad ' + ref + '.' + pin);
    return matches[0];
  }

  addFixedConnection(connection: FixedConnection) {
    const from = this.findPad(connection.from), to = this.findPad(connection.to);
    if (!from.net || from.net !== to.net || from === to)
      throw new Error('Fixed trace endpoints must be two separate pins on the same assigned net');
    const path = [point(from), ...connection.corners, point(to)];
    const segments = path.slice(1).map((end, i) => [path[i], end] as const);
    const blocked = segments.findIndex(([a, b]) => !this.trackAvailable(a, b, 0, from.net));
    this.result.fixedConnections.push({ from: connection.from.join('.'), to: connection.to.join('.'), accepted: blocked < 0,
      ...(blocked >= 0 ? { blockedSegment: blocked + 1 } : {}) });
    if (blocked >= 0) return;
    for (const [a, b] of segments) this.addTrack(a, b, 0, from.net);
    const group = new Set([...this.groupOf(from), ...this.groupOf(to)]);
    for (const pad of group) this.fixedGroups.set(pad, group);
  }

  private localViaEscape(pad: PadSite) {
    if (pad.through) return undefined;
    const net = pad.net;
    const origin = point(pad);
    const starts = this.endpoints(pad, 0, net);
    if (!starts.length) return undefined;
    const ends: number[] = [];
    this.forBounds(origin, origin, maxLocalEscape, (x, y) => {
      if (sq(x * grid - origin[0]) + sq(y * grid - origin[1]) <= sq(maxLocalEscape) && this.canDropVia(x, y, net))
        ends.push(this.cell(x, y, 0));
    });
    const path = this.path(starts, ends, net, new Set(), (maxLocalEscape - grid * 2) / grid);
    if (!path) return undefined;
    const landing = path[path.length - 1];
    this.record(path, origin, this.boardPoint(landing), net);
    this.occupyVia(landing, net);
    return landing;
  }

  tapGroundPlane(pad: PadSite) {
    // The F↔B plated via passes through In1.Cu. KiCad's signed refill and
    // connectivity check must still establish contact with the actual plane.
    return this.localViaEscape(pad) !== undefined;
  }

  escapeSignal(pad: PadSite) {
    const landing = this.localViaEscape(pad);
    if (landing !== undefined) this.signalEscapes.set(pad, landing);
  }

  addFixedEscape(escape: FixedEscape) {
    const pad = this.findPad(escape.pin);
    if (pad.through || !pad.net) throw new Error('Routing escape must start at an assigned surface-mount pad');
    const [x, y] = escape.at.map(value => Math.round(value / grid));
    const origin = point(pad);
    if (!this.contains(x, y) || Math.hypot(x * grid - escape.at[0], y * grid - escape.at[1]) > 1e-8 ||
        Math.hypot(escape.at[0] - origin[0], escape.at[1] - origin[1]) > maxLocalEscape)
      throw new Error('Routing escape must land on a local via grid point: ' + escape.pin.join('.'));
    const landing = this.cell(x, y, 0);
    const at = this.boardPoint(landing);
    const blocked = !this.canDropVia(x, y, pad.net) ? 'via' : !this.trackAvailable(origin, at, 0, pad.net) ? 'trace' : undefined;
    const receipt: EscapeReceipt = { pin: escape.pin.join('.'), at, accepted: blocked === undefined, blockedBy: blocked };
    this.result.fixedEscapes.push(receipt);
    if (blocked) return;
    const trace = this.addTrack(origin, at, 0, pad.net);
    const via = this.occupyVia(landing, pad.net);
    if (trace && via) this.fixedSignalCopper.push({ pad, trace, via, receipt });
    this.signalEscapes.set(pad, landing);
  }

  removeUnusedFixedEscapes() {
    const viaTouches = (via: Via, track: Track) => via.net === track.net &&
      pointSegment(via.at, track.a, track.b) < sq(viaRadius + track.width / 2);
    for (const { pad, trace, via, receipt } of this.fixedSignalCopper) {
      // These explicit signal guides never connect to the power planes.
      // A landing with a same-net back trace is part of the finished route.
      if (this.result.tracks.some(track => track.layer === 'B.Cu' && viaTouches(via, track))) {
        receipt.cleanup = 'connected';
        continue;
      }
      this.result.vias.splice(this.result.vias.indexOf(via), 1);
      receipt.cleanup = 'unused-via-removed';

      // Treat the remaining same-net front copper as a graph. A touching
      // branch can survive the spur removal only if it still reaches the pad.
      const front = this.result.tracks.filter(other => other !== trace && other.layer === 'F.Cu' && other.net === trace.net);
      const touching = (first: Track, second: Track) =>
        segmentSpacing(first.a, first.b, second.a, second.b, (first.width + second.width) / 2);
      const pending = front.filter(track => pointSegment(point(pad), track.a, track.b) < sq(track.width / 2));
      const reachable = new Set(pending);
      for (let cursor = 0; cursor < pending.length; cursor++) {
        for (const other of front) {
          if (reachable.has(other) || !touching(pending[cursor], other)) continue;
          reachable.add(other);
          pending.push(other);
        }
      }
      const uncoupledTrace = front.some(other => touching(trace, other) && !reachable.has(other));
      const uncoupledVia = this.result.vias.some(other => viaTouches(other, trace) &&
        !pending.some(connected => viaTouches(other, connected)));
      const touchesOtherPad = this.sites.some(other => other !== pad && other.net === pad.net &&
        insideEnvelope(trace.a, trace.b, other.x, other.y, other.halfWidth + trace.width / 2,
          other.halfHeight + trace.width / 2));
      if (uncoupledTrace || uncoupledVia || touchesOtherPad) continue;
      this.result.tracks.splice(this.result.tracks.indexOf(trace), 1);
      receipt.cleanup = 'unused-stub-and-via-removed';
    }
  }

  repairOpenPin(repair: BackTraceRepair) {
    const pad = this.findPad(repair.pin);
    const name = repair.pin.join('.');
    const { via, join, target } = repair;
    const report = { pin: name, via, join };
    if (this.result.incomplete.length !== 1 || !this.missedSites.has(pad) || pad.through)
      return { ...report, status: 'not-applicable' } as const;
    const origin = point(pad);
    if (!samePoint(origin, repair.origin)) return { ...report, status: 'pad-moved' } as const;

    const match = this.result.tracks.find(track => track.net === pad.net && track.layer === 'B.Cu' &&
      (samePoint(track.a, target[0]) && samePoint(track.b, target[1]) ||
        samePoint(track.a, target[1]) && samePoint(track.b, target[0])));
    if (!match || pointSegment(join, match.a, match.b) > 1e-16 || samePoint(join, match.a) || samePoint(join, match.b))
      return { ...report, status: 'target-mismatch' } as const;
    const x = Math.round(via[0] / grid), y = Math.round(via[1] / grid);
    const landing = this.cell(x, y, 0);
    if (!this.contains(x, y) || !samePoint(via, this.boardPoint(landing)) ||
        this.viaCenters[landing] || !this.canDropVia(x, y, pad.net))
      return { ...report, status: 'via-blocked' } as const;

    const fronts = [origin, ...repair.frontCorners, via];
    const backs = [via, ...repair.backCorners, join];
    const frontLegs = fronts.slice(1).map((b, i) => [fronts[i], b] as const);
    const backLegs = backs.slice(1).map((b, i) => [backs[i], b] as const);
    if (frontLegs.some(([a, b]) => !this.trackAvailable(a, b, 0, pad.net)) ||
        backLegs.some(([a, b]) => !this.trackAvailable(a, b, 1, pad.net)))
      return { ...report, status: 'trace-blocked' } as const;

    for (const [a, b] of frontLegs) this.addTrack(a, b, 0, pad.net);
    this.occupyVia(landing, pad.net);
    for (const [a, b] of backLegs) this.addTrack(a, b, 1, pad.net);
    // Keep an explicit three-way junction where the new lead meets the
    // pre-existing trace. The rest of the selected layout remains intact.
    this.result.tracks.splice(this.result.tracks.indexOf(match), 1,
      { ...match, b: join }, { ...match, a: join });
    this.result.incomplete.pop();
    this.missedSites.delete(pad);
    return { ...report, status: 'connected', target: [match.a, match.b], frontLegs, backLegs } as const;
  }

  private contact(pad: PadSite, cell: number) {
    return this.back(cell) && !pad.through ? this.boardPoint(cell) : point(pad);
  }

  private connectPair(source: PadSite, target: PadSite, net: number) {
    for (const [startLayer, endLayer] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const starts = this.endpoints(source, startLayer, net);
      const ends = this.endpoints(target, endLayer, net);
      const excluded = new Set<number>();
      for (let attempt = 0; attempt < 4; attempt++) {
        const candidate = this.path(starts, ends, net, excluded);
        if (!candidate) break;
        const conflict = this.conflictingVia(candidate);
        if (conflict !== undefined) { excluded.add(conflict); continue; }
        this.record(candidate, this.contact(source, candidate[0]), this.contact(target, candidate[candidate.length - 1]), net);
        return true;
      }
    }
    return false;
  }

  private recordMisses(pads: readonly PadSite[], net: number) {
    for (const pad of pads) {
      this.missedSites.add(pad);
      this.result.incomplete.push({ net, pin: pad.ref + '.' + pad.number });
    }
  }

  private connectNearestPairs(points: PadSite[], seed: PadSite, net: number) {
    const groups = new Map(points.map(pad => [pad, this.groupOf(pad)] as const));
    const pairs = points.flatMap((source, i) => points.slice(i + 1).map(target => ({ source, target,
      distance: distance(source, target) })));
    pairs.sort((a, b) => a.distance - b.distance);
    for (const { source, target } of pairs) {
      const first = groups.get(source)!;
      const second = groups.get(target)!;
      if (first === second || !this.connectPair(source, target, net)) continue;
      const joined = new Set([...first, ...second]);
      for (const pad of joined) groups.set(pad, joined);
    }
    const connected = groups.get(seed)!;
    this.recordMisses(points.filter(pad => !connected.has(pad)), net);
  }

  connect(points: PadSite[], net: number, alternates = 4, nearestPairs = false) {
    if (points.length < 2) return;
    // The first listed pin can be a dense package's buried pad. Start the
    // tree from the usable pin with the most ways to enter either layer.
    const seed = points.map((pad, index) => ({ index, anchors: this.endpoints(pad, 0, net).length +
      this.endpoints(pad, 1, net).length }))
      .sort((a, b) => b.anchors - a.anchors || a.index - b.index)[0];
    if (nearestPairs && points.length <= 6) {
      this.connectNearestPairs(points, points[seed.index], net);
      return;
    }
    const initial = this.groupOf(points[seed.index]);
    const connected = [...initial];
    let detached = points.filter(pad => !initial.has(pad));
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
      const group = this.groupOf(target);
      detached = detached.filter(pad => !group.has(pad));
      const succeeded = [...group].some(pad => [...connected].sort((a, b) => distance(a, pad) - distance(b, pad))
        .slice(0, alternates).some(source => this.connectPair(source, pad, net)));
      if (succeeded) connected.push(...group);
      else this.recordMisses([...group], net);
    }
  }
}

export function routeBoard(width: number, height: number, pads: readonly PadSite[], keepouts: readonly Block[],
  priorityNets: readonly number[], groundPlaneNet?: number, fixedConnections: readonly FixedConnection[] = [],
  fixedEscapes: readonly FixedEscape[] = [], repair?: BackTraceRepair) {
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
  interface AttemptOptions {
    taps?: ReadonlySet<PadSite>;
    retryNets?: ReadonlySet<number>;
    signalEscapes?: readonly PadSite[];
    guides?: boolean;
    fixedEscapes?: 'primary' | 'all';
    nearestPairs?: boolean;
  }
  const candidates: {
    name: string;
    incomplete: RouteResult['incomplete'];
    fixedConnections: RouteResult['fixedConnections'];
    fixedEscapes: RouteResult['fixedEscapes'];
  }[] = [];
  const attempt = (name: string, ordered: typeof nets, options: AttemptOptions = {}) => {
    const { taps = new Set<PadSite>(), retryNets = new Set<number>(), signalEscapes = [] } = options;
    const router = new Router(width, height, keepouts, pads);
    if (options.guides) for (const connection of fixedConnections) router.addFixedConnection(connection);
    if (options.fixedEscapes) {
      for (const escape of fixedEscapes) {
        if (!escape.retryOnly || options.fixedEscapes === 'all') router.addFixedEscape(escape);
      }
    }
    const planeStubs = new Set([...taps].filter(site => site.net === groundPlaneNet && router.tapGroundPlane(site)));
    for (const site of signalEscapes) router.escapeSignal(site);
    for (const [net, sites] of ordered) router.connect(sites.filter(site => !planeStubs.has(site)), net,
      retryNets.has(net) ? 8 : 4, options.nearestPairs && retryNets.has(net));
    router.removeUnusedFixedEscapes();
    const { result, missedSites } = router;
    candidates.push({ name, incomplete: [...result.incomplete], fixedConnections: result.fixedConnections,
      fixedEscapes: result.fixedEscapes });
    return { name, result, missedSites, ordered, originalOptions: { ...options, taps: new Set(taps) }, router };
  };
  let best = attempt('baseline', nets);
  let latest = best;
  const taps = new Set([...latest.missedSites].filter(site => !site.through && site.net === groundPlaneNet));
  const inspectedOrders = new Set([nets.map(([net]) => net).join(',') + '/taps=/retry=']);
  const earliestNets = priorityNets.slice(0, 2);
  for (let retry = 0; retry < 2 && best.result.incomplete.length; retry++) {
    const missed = new Set(latest.result.incomplete.map(item => item.net));
    const priority = ([net, sites]: typeof nets[number]) => {
      if (earliestNets.includes(net)) return 0;
      const designated = priorityNets.includes(net);
      if (retry === 1 && missed.has(net) && (designated || sites.length <= 6)) return 1;
      if (designated) return 2;
      return missed.has(net) ? 3 : 4;
    };
    const reordered = nets.slice().sort((a, b) => priority(a) - priority(b));
    const signature = reordered.map(([net]) => net).join(',') + '/taps=' + [...taps].map(site => pads.indexOf(site)).join(',') +
      '/retry=' + [...missed].join(',');
    if (inspectedOrders.has(signature)) continue;
    inspectedOrders.add(signature);
    latest = attempt('retry-' + (retry + 1), reordered, { taps, retryNets: missed });
    if (latest.result.incomplete.length < best.result.incomplete.length) best = latest;
    for (const site of latest.missedSites) if (!site.through && site.net === groundPlaneNet) taps.add(site);
  }
  const unguided = best;
  if (best.result.incomplete.length) {
    const missed = new Set(best.result.incomplete.map(item => item.net));
    const counts = new Map<string, number>();
    for (const pad of pads) if (!pad.through) counts.set(pad.ref, (counts.get(pad.ref) ?? 0) + 1);
    // Reserve a real escape on the other signal layer for blocked nets on
    // dense packages. A stub is only an additional endpoint for the normal
    // route and does not by itself count as a signal connection.
    const candidates = pads.filter(site => missed.has(site.net) && site.net !== groundPlaneNet &&
      !site.through && (counts.get(site.ref) ?? 0) >= 6);
    const escapePads = [...candidates.filter(site => best.missedSites.has(site)),
      ...candidates.filter(site => !best.missedSites.has(site))].slice(0, 12);
    if (escapePads.length) {
      const priority = (net: number) => earliestNets.includes(net) ? 0 : missed.has(net) ? 1 : 2;
      const reordered = nets.slice().sort(([a], [b]) => priority(a) - priority(b));
      const rescue = attempt('priority-signal-escapes', reordered, { taps, retryNets: missed, signalEscapes: escapePads,
        guides: fixedConnections.length > 0, nearestPairs: fixedConnections.length > 0 });
      if (rescue.result.incomplete.length < best.result.incomplete.length) best = rescue;
    }
    if (fixedConnections.length && best.result.incomplete.length) {
      const priority = (net: number) => earliestNets.includes(net) ? 0 : missed.has(net) ? 1 : 2;
      const reordered = nets.slice().sort(([a], [b]) => priority(a) - priority(b));
      const guided = attempt('priority-guides', reordered, { taps, retryNets: missed, guides: true, nearestPairs: true });
      if (guided.result.incomplete.length < best.result.incomplete.length) best = guided;
    }
  }
  if (fixedConnections.length && best.result.incomplete.length) {
    const guided = attempt('winning-order-guides', unguided.ordered, { ...unguided.originalOptions, guides: true });
    if (guided.result.incomplete.length < best.result.incomplete.length) best = guided;
  }
  if (fixedEscapes.length && best.result.incomplete.length) {
    const guided = attempt('winning-order-guides-with-fixed-escapes', unguided.ordered,
      { ...unguided.originalOptions, guides: true, fixedEscapes: 'primary' });
    if (guided.result.incomplete.length < best.result.incomplete.length) best = guided;
  }
  if (fixedEscapes.some(escape => escape.retryOnly) && best.result.incomplete.length) {
    const guided = attempt('winning-order-guides-with-targeted-escapes', unguided.ordered,
      { ...unguided.originalOptions, guides: true, fixedEscapes: 'all' });
    if (guided.result.incomplete.length < best.result.incomplete.length) best = guided;
  }
  const repairReceipt = repair && best.router.repairOpenPin(repair);
  return { ...best.result, selectedCandidate: best.name, candidates, repair: repairReceipt };
}
