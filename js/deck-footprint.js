// Where the raised roads (flyovers, viaducts, the Sea Link) are, for the city builders: buildings, street lamps,
// props and trees aren't placed in a deck's footprint (they would stand on the street and poke up through it).
import { GEO } from './mumbai-geodata.js';

const CELL = 64;
const cells = new Map();
const segs = [];
for (const s of GEO.structures || []) {
  const w = s[1], f = s[5];
  for (let i = 0; i + 5 < f.length; i += 3) {
    const ax = f[i], az = f[i + 1], ay = f[i + 2], bx = f[i + 3], bz = f[i + 4], by = f[i + 5];
    if (Math.max(ay, by) < 2.5) continue; // at grade, sunk or a low ramp start: nothing stands under those
    const k = segs.length;
    segs.push([ax, az, bx, bz, w / 2 + 1, ay, by]);
    const r = w / 2 + 2;
    for (let ix = Math.floor((Math.min(ax, bx) - r) / CELL); ix <= Math.floor((Math.max(ax, bx) + r) / CELL); ix++)
      for (let iz = Math.floor((Math.min(az, bz) - r) / CELL); iz <= Math.floor((Math.max(az, bz) + r) / CELL); iz++) {
        const key = ix * 100003 + iz;
        let l = cells.get(key);
        if (!l) cells.set(key, (l = []));
        l.push(k);
      }
  }
}

/** Is (x, z) under a raised deck (within its width plus `margin` metres), where the deck is over 2.5 m up? */
function underDeck(x, z, margin = 0) {
  const l = cells.get(Math.floor(x / CELL) * 100003 + Math.floor(z / CELL));
  if (!l) return false;
  for (const k of l) {
    const [ax, az, bx, bz, hw, ay, by] = segs[k];
    const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1e-9;
    let t = ((x - ax) * dx + (z - az) * dz) / L2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    if (ay + (by - ay) * t < 2.5) continue;
    const ex = ax + dx * t - x, ez = az + dz * t - z;
    if (ex * ex + ez * ez < (hw + margin) ** 2) return true;
  }
  return false;
}

export { underDeck };

// Road centrelines (the street grid's ways), for the same purpose at grade: a mapped building whose footprint reaches
// into the middle of a road (the data overlaps a narrow lane) would wall it off, so it is left out.
const RCELL = 32;
const rcells = new Map();
const rsegs = [];
for (const r of GEO.roads || []) {
  const f = r[5];
  for (let i = 0; i + 3 < f.length; i += 2) {
    const k = rsegs.length;
    rsegs.push([f[i], f[i + 1], f[i + 2], f[i + 3], r[1]]);
    for (let ix = Math.floor(Math.min(f[i], f[i + 2]) / RCELL); ix <= Math.floor(Math.max(f[i], f[i + 2]) / RCELL); ix++)
      for (let iz = Math.floor(Math.min(f[i + 1], f[i + 3]) / RCELL); iz <= Math.floor(Math.max(f[i + 1], f[i + 3]) / RCELL); iz++) {
        const key = ix * 100003 + iz;
        let l = rcells.get(key);
        if (!l) rcells.set(key, (l = []));
        l.push(k);
      }
  }
}
const cross = (ax, az, bx, bz, cx, cz, dx, dz) => {
  const d1 = (bx - ax) * (cz - az) - (bz - az) * (cx - ax), d2 = (bx - ax) * (dz - az) - (bz - az) * (dx - ax);
  const d3 = (dx - cx) * (az - cz) - (dz - cz) * (ax - cx), d4 = (dx - cx) * (bz - cz) - (dz - cz) * (bx - cx);
  return d1 * d2 < 0 && d3 * d4 < 0;
};
const segDist = (px, pz, ax, az, bx, bz) => {
  const dx = bx - ax, dz = bz - az;
  let u = ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz || 1);
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  return Math.hypot(ax + dx * u - px, az + dz * u - pz);
};

/** Does the polygon (points {x, z}) reach within `clear` metres of a road's centreline (or across it)? */
function blocksRoad(pts, clear = 1.4) {
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const seen = new Set();
    for (let ix = Math.floor((Math.min(a.x, b.x) - clear) / RCELL); ix <= Math.floor((Math.max(a.x, b.x) + clear) / RCELL); ix++)
      for (let iz = Math.floor((Math.min(a.z, b.z) - clear) / RCELL); iz <= Math.floor((Math.max(a.z, b.z) + clear) / RCELL); iz++) {
        const l = rcells.get(ix * 100003 + iz);
        if (!l) continue;
        for (const k of l) {
          if (seen.has(k)) continue;
          seen.add(k);
          const [cx, cz, dx, dz, w] = rsegs[k];
          if (w < 5) continue; // (footpaths & alleys narrower than a car: buildings may crowd them)
          if (cross(a.x, a.z, b.x, b.z, cx, cz, dx, dz) || segDist(a.x, a.z, cx, cz, dx, dz) < clear
            || segDist(cx, cz, a.x, a.z, b.x, b.z) < clear || segDist(dx, dz, a.x, a.z, b.x, b.z) < clear) return true;
        }
      }
  }
  return false;
}

export { blocksRoad };
