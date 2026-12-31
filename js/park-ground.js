import { PARK, PARK_TERRAIN, PASSAGE_MARGIN } from './park-geodata.js';
import { pointInPolygon, polygonBounds } from './polygon.js';

// Central Park's walking surfaces: the lidar terrain, the ways carried over others by its bridges & arches, and the
// beds of its lakes a wader finds

const CELL = 8;
const WADING_DEPTH = 0.55; // how far below a lake's surface people stand in it
const HEADROOM = 1.3; // someone this far below a bridge's deck is under it
const EMBED = 0.05; // the water's surface lies this far above its surveyed level

const { positions: P, index: I } = PARK_TERRAIN;
const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
for (let i = 0; i < P.length; i += 3) {
  bounds.minX = Math.min(bounds.minX, P[i]);
  bounds.maxX = Math.max(bounds.maxX, P[i]);
  bounds.minZ = Math.min(bounds.minZ, P[i + 2]);
  bounds.maxZ = Math.max(bounds.maxZ, P[i + 2]);
}
const columns = Math.floor((bounds.maxX - bounds.minX) / CELL) + 1;
const rows = Math.floor((bounds.maxZ - bounds.minZ) / CELL) + 1;

// The triangles over each cell of a grid: those of cell c are triangles[starts[c]] .. triangles[starts[c + 1] - 1]
const starts = new Uint32Array(columns * rows + 1);
let triangles;
function eachCell(callback) {
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const x0 = Math.floor((Math.min(P[a], P[b], P[c]) - bounds.minX) / CELL), x1 = Math.floor((Math.max(P[a], P[b], P[c]) - bounds.minX) / CELL);
    const z0 = Math.floor((Math.min(P[a + 2], P[b + 2], P[c + 2]) - bounds.minZ) / CELL), z1 = Math.floor((Math.max(P[a + 2], P[b + 2], P[c + 2]) - bounds.minZ) / CELL);
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) callback(z * columns + x, t);
  }
}
eachCell((cell) => starts[cell + 1]++);
for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];
{
  const next = starts.slice();
  triangles = new Uint32Array(starts[starts.length - 1]);
  eachCell((cell, t) => { triangles[next[cell]++] = t; });
}

/** Height of the park's terrain at (x, z), under any bridge there; null outside the park. slope receives { x, z }, its gradient. */
function parkTerrainHeight(x, z, slope = null) {
  const cx = Math.floor((x - bounds.minX) / CELL), cz = Math.floor((z - bounds.minZ) / CELL);
  if (!(cx >= 0 && cz >= 0 && cx < columns && cz < rows)) return null;
  const cell = cz * columns + cx;
  for (let i = starts[cell]; i < starts[cell + 1]; i++) {
    const t = triangles[i];
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ux = P[b] - P[a], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vz = P[c + 2] - P[a + 2];
    const px = x - P[a], pz = z - P[a + 2];
    const det = ux * vz - vx * uz;
    const u = (px * vz - vx * pz) / det, v = (ux * pz - px * uz) / det;
    if (u < -1e-4 || v < -1e-4 || u + v > 1.0001) continue;
    const du = P[b + 1] - P[a + 1], dv = P[c + 1] - P[a + 1];
    if (slope) {
      slope.x = (du * vz - dv * uz) / det;
      slope.z = (dv * ux - du * vx) / det;
    }
    return P[a + 1] + u * du + v * dv;
  }
  return null;
}

// Decks: one row of stations per bridge, each { x, z, nx, nz, heights } with the deck's height at even offsets across it
// from -half to half along the normal
const decks = [];
for (const p of PARK.passages) {
  const half = p.w / 2 + PASSAGE_MARGIN;
  decks.push({ half, passage: p, stations: p.rows.map(([x, z, nx, nz, , ...heights]) => ({ x, z, nx, nz, heights })) });
}

/** How high a bridge with no way under it arches over the line between its ends */
const CAMBER = { 'Bow Bridge': 1.15, 'Gapstow Bridge': 1.7, 'Oak Bridge': 0.35 };
for (const d of PARK.decks) {
  const lengths = [0];
  for (let i = 1; i < d.pts.length; i++) lengths.push(lengths[i - 1] + Math.hypot(d.pts[i].x - d.pts[i - 1].x, d.pts[i].z - d.pts[i - 1].z));
  const length = lengths[lengths.length - 1];
  const camber = CAMBER[d.name] ?? Math.min(0.35, length * 0.02);
  const stations = [];
  const count = Math.max(2, Math.round(length / 1.5));
  for (let i = 0, k = 1; i <= count; i++) {
    const s = length * i / count;
    while (k < lengths.length - 1 && lengths[k] < s) k++;
    const a = d.pts[k - 1], b = d.pts[k], run = lengths[k] - lengths[k - 1];
    const t = (s - lengths[k - 1]) / run, u = i / count;
    stations.push({
      x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, nx: -(b.z - a.z) / run, nz: (b.x - a.x) / run, s,
      heights: [d.ends[0] + (d.ends[1] - d.ends[0]) * u + 4 * u * (1 - u) * camber + 0.04]
    });
  }
  decks.push({ half: d.w / 2 + 0.15, bridge: d, stations, length });
}
for (const d of decks) {
  Object.assign(d, polygonBounds(d.stations.flatMap((s) => [-1, 1].map((k) => ({ x: s.x + s.nx * d.half * k, z: s.z + s.nz * d.half * k })))));
}

const at = (heights, k) => {
  if (heights.length === 1) return heights[0];
  const u = Math.max(0, Math.min(heights.length - 1, (k * 0.5 + 0.5) * (heights.length - 1))), i = Math.min(heights.length - 2, Math.floor(u));
  return heights[i] + (heights[i + 1] - heights[i]) * (u - i);
};

function deckHeight(x, z) {
  let height = null;
  for (const d of decks) {
    if (x < d.minX || x > d.maxX || z < d.minZ || z > d.maxZ) continue;
    for (let i = 1; i < d.stations.length; i++) {
      const a = d.stations[i - 1], b = d.stations[i];
      const dx = b.x - a.x, dz = b.z - a.z;
      const t = ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz);
      if (t < -0.01 || t > 1.01) continue;
      const nx = a.nx + (b.nx - a.nx) * t, nz = a.nz + (b.nz - a.nz) * t;
      const s = ((x - a.x - dx * t) * nx + (z - a.z - dz * t) * nz) / d.half;
      if (Math.abs(s) > 1) continue;
      const h = at(a.heights, s) * (1 - t) + at(b.heights, s) * t;
      if (height === null || h > height) height = h;
      break;
    }
  }
  return height;
}

const lakes = PARK.water.map((w) => ({ pts: w.pts, bed: w.level + EMBED - WADING_DEPTH, ...polygonBounds(w.pts) }));

/**
 * Height of the ground at (x, z) for someone whose feet are at height y: a bridge's deck, unless they are under it, else
 * the terrain, or a lake's bed where they can stand in it. Without y, the highest. Null outside the park.
 */
function parkGroundHeight(x, z, y = Infinity) {
  const terrain = parkTerrainHeight(x, z);
  if (terrain === null) return null;
  const deck = deckHeight(x, z);
  if (deck !== null && deck > terrain && y >= deck - HEADROOM) return deck;
  let ground = terrain;
  for (const l of lakes) {
    if (l.bed > ground && x > l.minX && x < l.maxX && z > l.minZ && z < l.maxZ && pointInPolygon(l.pts, x, z)) ground = l.bed;
  }
  return ground;
}

export { parkGroundHeight, parkTerrainHeight, decks as PARK_DECKS, bounds as PARK_TERRAIN_BOUNDS, EMBED as PARK_WATER_RISE };
