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
