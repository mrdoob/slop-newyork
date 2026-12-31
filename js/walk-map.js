import { BLOCKS, getIslandBoundsAtZ } from './city-config.js';

// Where people can walk: the curb islands and pedestrian plazas less the buildings, street furniture and tree pits on
// them, as a grid of CELL cells with room for a body around their middles. Tiles are drawn the first time anyone gets near.
const CELL = 0.4; // m
const TILE = 80; // cells a side
const SPAN = CELL * TILE;
const PAD = 2; // cells drawn around each tile, to wear its edges down
const SIZE = TILE + PAD * 2;
const BODY = 0.28; // m kept clear of whatever stands on the sidewalk (off the curb: a cell)
const SHORE_MARGIN = 6;
const key = (tx, tz) => (tx + 4096) * 8192 + tz + 4096;

const ringBounds = (ring) => {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
  }
  return { minX, maxX, minZ, maxZ };
};

/**
 * @param obstacles - what stands on the ground: { minX, maxX, minZ, maxZ } with a `polygon` ({ outer, holes }) or an
 *   `obb` where it isn't that box. `trafficOnly` ones are left out
 * @param plazas - outlines [{ x, z }, ...] people may walk on besides the curb islands
 */
function createWalkMap(obstacles, plazas = [], blocks = BLOCKS, shoreAt = getIslandBoundsAtZ) {
  const index = new Map(); // tile -> { surfaces, obstacles } reaching into it
  const all = { tx0: Infinity, tx1: -Infinity, tz0: Infinity, tz1: -Infinity }; // the tiles with any ground to walk on
  const pad = PAD * CELL + BODY;
  function addSurface(ring, { minX, maxX, minZ, maxZ }) {
    for (let tx = Math.floor((minX - pad) / SPAN); tx <= Math.floor((maxX + pad) / SPAN); tx++) {
      for (let tz = Math.floor((minZ - pad) / SPAN); tz <= Math.floor((maxZ + pad) / SPAN); tz++) {
        const k = key(tx, tz);
        let entry = index.get(k);
        if (!entry) index.set(k, (entry = { surfaces: [], obstacles: [] }));
        entry.surfaces.push(ring);
        all.tx0 = Math.min(all.tx0, tx); all.tx1 = Math.max(all.tx1, tx);
        all.tz0 = Math.min(all.tz0, tz); all.tz1 = Math.max(all.tz1, tz);
      }
    }
  }
  function addObstacle(o) {
    const tx1 = Math.min(all.tx1, Math.floor((o.maxX + pad) / SPAN)), tz1 = Math.min(all.tz1, Math.floor((o.maxZ + pad) / SPAN));
    for (let tx = Math.max(all.tx0, Math.floor((o.minX - pad) / SPAN)); tx <= tx1; tx++) {
      for (let tz = Math.max(all.tz0, Math.floor((o.minZ - pad) / SPAN)); tz <= tz1; tz++) index.get(key(tx, tz))?.obstacles.push(o);
    }
  }
  for (const b of blocks) if (!b.median) addSurface(b.poly, b);
  for (const ring of plazas) addSurface(ring, ringBounds(ring));
  for (const o of obstacles) if (!o.trafficOnly) addObstacle(o);

  const draft = new Uint8Array(SIZE * SIZE);
  const crossings = Array.from({ length: SIZE }, () => []); // where the outlines cross each row of it
  let x0 = 0, z0 = 0; // the middle of the draft's first cell

  // Sets the cells whose middles lie inside the rings (even-odd)
  function fill(rings, value) {
    let first = SIZE, last = -1; // rows with anything in them
    for (const ring of rings) {
      for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
        const a = ring[k], b = ring[i], down = a.z < b.z, top = down ? a.z : b.z, bottom = down ? b.z : a.z;
        const j0 = Math.max(0, Math.ceil((top - z0) / CELL)), j1 = Math.min(SIZE - 1, Math.ceil((bottom - z0) / CELL) - 1);
        if (j0 > j1) continue;
        const slope = (b.x - a.x) / (b.z - a.z);
        for (let j = j0; j <= j1; j++) crossings[j].push(a.x + (z0 + j * CELL - a.z) * slope);
        if (j0 < first) first = j0;
        if (j1 > last) last = j1;
      }
    }
    for (let j = first; j <= last; j++) {
      const row = crossings[j];
      if (row.length > 2) row.sort((a, b) => a - b);
      else if (row[0] > row[1]) row.reverse();
      for (let c = 0; c + 1 < row.length; c += 2) {
        const i0 = Math.max(0, Math.ceil((row[c] - x0) / CELL)), i1 = Math.min(SIZE - 1, Math.floor((row[c + 1] - x0) / CELL));
        if (i1 >= i0) draft.fill(value, j * SIZE + i0, j * SIZE + i1 + 1);
      }
      row.length = 0;
    }
  }

  // Clears the cells within BODY of a ring's sides
  function clearSides(ring) {
    for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
      const a = ring[k], b = ring[i], dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz || 1;
      if (Math.max(a.z, b.z) + BODY < z0 || Math.min(a.z, b.z) - BODY > z0 + SPAN + pad * 2) continue;
      const j0 = Math.max(0, Math.ceil((Math.min(a.z, b.z) - BODY - z0) / CELL)), j1 = Math.min(SIZE - 1, Math.floor((Math.max(a.z, b.z) + BODY - z0) / CELL));
      const i0 = Math.max(0, Math.ceil((Math.min(a.x, b.x) - BODY - x0) / CELL)), i1 = Math.min(SIZE - 1, Math.floor((Math.max(a.x, b.x) + BODY - x0) / CELL));
      for (let j = j0; j <= j1; j++) {
        for (let n = i0; n <= i1; n++) {
          const x = x0 + n * CELL - a.x, z = z0 + j * CELL - a.z;
          const t = Math.max(0, Math.min(1, (x * dx + z * dz) / l2));
          const ex = x - dx * t, ez = z - dz * t;
          if (ex * ex + ez * ez < BODY * BODY) draft[j * SIZE + n] = 0;
        }
      }
    }
  }

  const corners = ({ cx, cz, hx, hz, cs, sn }) => [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]]
    .map(([x, z]) => ({ x: cx + x * cs + z * sn, z: cz - x * sn + z * cs }));

  const EMPTY = new Uint8Array(TILE * TILE);
  function draw(tx, tz) {
    const entry = index.get(key(tx, tz));
    if (!entry?.surfaces.length) return EMPTY;
    x0 = tx * SPAN + (0.5 - PAD) * CELL;
    z0 = tz * SPAN + (0.5 - PAD) * CELL;
    draft.fill(0);
    for (const ring of entry.surfaces) fill([ring], 1);
    // no curb between a plaza and the sidewalk it adjoins: close the slivers left between their outlines
    if (entry.surfaces.length > 1) for (let o = SIZE * 2; o < SIZE * (SIZE - 2); o++) {
      if (!draft[o] && (((draft[o - 1] || draft[o - 2]) && (draft[o + 1] || draft[o + 2])) || ((draft[o - SIZE] || draft[o - 2 * SIZE]) && (draft[o + SIZE] || draft[o + 2 * SIZE])))) draft[o] = 2;
    }
    // off the curbs
    const tile = new Uint8Array(TILE * TILE);
    for (let j = 0; j < TILE; j++) {
      const shore = shoreAt(tz * SPAN + (j + 0.5) * CELL);
      for (let i = 0; i < TILE; i++) {
        const o = (j + PAD) * SIZE + i + PAD, x = tx * SPAN + (i + 0.5) * CELL;
        tile[j * TILE + i] = draft[o] && draft[o - 1] && draft[o + 1] && draft[o - SIZE] && draft[o + SIZE]
          && x > shore.westX + SHORE_MARGIN && x < shore.eastX - SHORE_MARGIN ? 1 : 0;
      }
    }
    draft.fill(1);
    for (const o of entry.obstacles) {
      const ring = o.polygon ? o.polygon.outer : o.obb ? corners(o.obb) : null;
      if (ring) {
        const rings = o.polygon ? [ring, ...o.polygon.holes] : [ring];
        fill(rings, 0);
        rings.forEach(clearSides);
      } else {
        const i0 = Math.max(0, Math.ceil((o.minX - BODY - x0) / CELL)), i1 = Math.min(SIZE - 1, Math.floor((o.maxX + BODY - x0) / CELL));
        const j0 = Math.max(0, Math.ceil((o.minZ - BODY - z0) / CELL)), j1 = Math.min(SIZE - 1, Math.floor((o.maxZ + BODY - z0) / CELL));
        if (i1 >= i0) for (let j = j0; j <= j1; j++) draft.fill(0, j * SIZE + i0, j * SIZE + i1 + 1);
      }
    }
    for (let j = 0; j < TILE; j++) {
      for (let i = 0; i < TILE; i++) tile[j * TILE + i] &= draft[(j + PAD) * SIZE + i + PAD];
    }
    return tile;
  }

  const tiles = new Map();
  let lastKey = NaN, lastTile = null; // (most questions are about the tile the last one was)
  function freeCell(ix, iz) {
    const tx = Math.floor(ix / TILE), tz = Math.floor(iz / TILE), k = key(tx, tz);
    if (k !== lastKey) {
      lastKey = k;
      lastTile = tiles.get(k);
      if (!lastTile) tiles.set(k, (lastTile = draw(tx, tz)));
    }
    return lastTile[(iz - tz * TILE) * TILE + ix - tx * TILE] === 1;
  }
  const free = (x, z) => freeCell(Math.floor(x / CELL), Math.floor(z / CELL));

  /** How far (up to max) one can walk from (x, z) the way (ux, uz) */
  function reach(x, z, ux, uz, max) {
    for (let d = CELL; d <= max; d += CELL) if (!free(x + ux * d, z + uz * d)) return d - CELL;
    return max;
  }
  function clear(ax, az, bx, bz) {
    const n = Math.ceil(Math.hypot(bx - ax, bz - az) / (CELL * 0.6)) || 1;
    for (let i = 0; i <= n; i++) if (!free(ax + ((bx - ax) * i) / n, az + ((bz - az) * i) / n)) return false;
    return true;
  }

  // Shortest way round whatever stands between two points up to about 20 m apart (A* on the cells), as the points to
  // walk through, or null
  const WINDOW = 160;
  const cost = new Float64Array(WINDOW * WINDOW), from = new Int32Array(WINDOW * WINDOW), heap = [];
  const push = (f, c) => {
    let i = heap.push([f, c]) - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (heap[up][0] <= heap[i][0]) break;
      [heap[up], heap[i]] = [heap[i], heap[up]];
      i = up;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        let c = i * 2 + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++;
        if (heap[i][0] <= heap[c][0]) break;
        [heap[c], heap[i]] = [heap[i], heap[c]];
        i = c;
      }
    }
    return top;
  };
  function path(ax, az, bx, bz) {
    if (!free(ax, az) || !free(bx, bz)) return null;
    if (clear(ax, az, bx, bz)) return [{ x: ax, z: az }, { x: bx, z: bz }];
    const ox = Math.floor((ax + bx) / 2 / CELL) - WINDOW / 2, oz = Math.floor((az + bz) / 2 / CELL) - WINDOW / 2;
    const cell = (x, z) => {
      const i = Math.floor(x / CELL) - ox, j = Math.floor(z / CELL) - oz;
      return i > 0 && j > 0 && i < WINDOW - 1 && j < WINDOW - 1 ? j * WINDOW + i : -1;
    };
    const start = cell(ax, az), goal = cell(bx, bz);
    if (start < 0 || goal < 0) return null;
    const gi = goal % WINDOW, gj = (goal - gi) / WINDOW;
    cost.fill(Infinity);
    heap.length = 0;
    cost[start] = 0;
    from[start] = -1;
    push(0, start);
    const most = 1.6 * (Math.hypot(bx - ax, bz - az) / CELL) + 30; // cells: a longer way round is no way
    while (heap.length) {
      const [f, c] = pop();
      if (f > most) return null;
      if (c === goal) break;
      const i = c % WINDOW, j = (c - i) / WINDOW;
      if (i === 0 || j === 0 || i === WINDOW - 1 || j === WINDOW - 1) continue;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if ((!di && !dj) || !freeCell(ox + i + di, oz + j + dj)) continue;
          if (di && dj && (!freeCell(ox + i + di, oz + j) || !freeCell(ox + i, oz + j + dj))) continue;
          const n = c + dj * WINDOW + di, g = cost[c] + (di && dj ? Math.SQRT2 : 1);
          if (g >= cost[n]) continue;
          cost[n] = g;
          from[n] = c;
          push(g + Math.hypot(gi - i - di, gj - j - dj), n);
        }
      }
    }
    if (cost[goal] === Infinity) return null;
    const cells = [{ x: bx, z: bz }];
    for (let c = from[goal]; c !== start && c >= 0; c = from[c]) cells.push({ x: (ox + (c % WINDOW) + 0.5) * CELL, z: (oz + Math.floor(c / WINDOW) + 0.5) * CELL });
    cells.push({ x: ax, z: az });
    return tighten(cells.reverse());
  }

  /** The points of a walk without those it can do without, straying at most `stray` m from it */
  function tighten(points, stray = Infinity) {
    const out = [points[0]];
    for (let i = 0; i < points.length - 1;) {
      let next = i + 1;
      for (let j = i + 2; j < points.length && j < i + 60; j++) {
        const a = points[i], b = points[j], dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1;
        let near = true;
        for (let k = i + 1; k < j && near && stray < Infinity; k++) near = Math.abs((points[k].x - a.x) * dz - (points[k].z - a.z) * dx) / l < stray;
        if (!near || !clear(a.x, a.z, b.x, b.z)) break;
        next = j;
      }
      out.push(points[next]);
      i = next;
    }
    return out;
  }

  return { free, reach, clear, path, tighten };
}

export { createWalkMap };
