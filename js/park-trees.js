import { PARK } from './park-geodata.js';
import { parkGroundHeight, parkTerrainHeight, PARK_DECKS, PARK_TERRAIN_BOUNDS } from './park-ground.js';
import { coverDistance } from './park-fields.js';
import { distToSegment } from './polygon.js';
import { hashPos } from './random.js';

// Where Central Park's trees stand: the surveyed ones, the four rows of American elms on the Mall, and woods & groves
// that fill the ground between the paths, lawns, rocks & lakes, dense in the Ramble and the North Woods

const PLANE = 0, LOCUST = 1, ELM = 2;
/** The axis of the Mall, from its south end to Bethesda Terrace */
const MALL = { ax: -270.8, az: -1947, bx: -366.5, bz: -2364, half: 6 };
const ELM_SCALE = 1.2; // 17 m
const PAVED = ['road', 'path', 'dirt', 'rock', 'plaza', 'court'];

/** Sites { x, y, z, scale, species } for createTreeField. blocked(x, z, r): is there a building within r metres? */
function parkTreePlan(blocked = () => false) {
  const sites = [];
  const CELL = 8;
  const cells = new Map();
  const near = (x, z, d) => {
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cz - 1; j <= cz + 1; j++) {
      for (const s of cells.get(i + ',' + j) ?? []) if ((s.x - x) ** 2 + (s.z - z) ** 2 < d * d) return true;
    }
    return false;
  };
  const plant = (x, z, scale, species) => {
    const y = parkTerrainHeight(x, z);
    if (y === null) return;
    const site = { x, y: y - 0.05, z, scale, species };
    sites.push(site);
    const key = Math.floor(x / CELL) + ',' + Math.floor(z / CELL);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(site);
  };
  const species = (x, z) => {
    const r = hashPos(x, 4.4, z);
    return r < 0.42 ? PLANE : r < 0.57 ? LOCUST : ELM;
  };
  // Clear of paving, water (whose bed is above the dredged terrain) and the bridges
  const open = (x, z, margin) => {
    for (const cover of PAVED) if (coverDistance(cover, x, z) > -margin) return false;
    if (coverDistance('meadow', x, z) > -1) return false;
    for (const [dx, dz] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const terrain = parkTerrainHeight(x + dx, z + dz);
      if (terrain === null || parkGroundHeight(x + dx, z + dz) > terrain + 0.01) return false;
    }
    for (const d of PARK_DECKS) {
      if (x < d.minX - 3 || x > d.maxX + 3 || z < d.minZ - 3 || z > d.maxZ + 3) continue;
      const s = d.stations;
      for (let i = 1; i < s.length; i++) if (distToSegment(x, z, s[i - 1].x, s[i - 1].z, s[i].x, s[i].z) < d.half + 2) return false;
    }
    return !blocked(x, z, 2.5);
  };

  // The Mall: two rows on either side of its walk
  const length = Math.hypot(MALL.bx - MALL.ax, MALL.bz - MALL.az), dx = (MALL.bx - MALL.ax) / length, dz = (MALL.bz - MALL.az) / length;
  for (let s = 5; s < length - 30; s += 9.5) {
    for (const side of [-16.5, -8.8, 8.8, 16.5]) {
      const x = MALL.ax + dx * s - dz * side, z = MALL.az + dz * s + dx * side;
      if (coverDistance('road', x, z) < -1 && !blocked(x, z, 3)) plant(x, z, ELM_SCALE, ELM);
    }
  }
  for (const t of PARK.trees) {
    if (near(t.x, t.z, 4) || coverDistance('road', t.x, t.z) > 0 || distToSegment(t.x, t.z, MALL.ax, MALL.az, MALL.bx, MALL.bz) < 20) continue;
    plant(t.x, t.z, 0.72 + hashPos(t.x, 6.6, t.z) * 0.5, t.species < 0 || t.species > ELM ? species(t.x, t.z) : t.species);
  }

  const { minX, maxX, minZ, maxZ } = PARK_TERRAIN_BOUNDS;
  const STEP = 9.5;
  for (let gz = minZ + 4; gz < maxZ - 3; gz += STEP) {
    for (let gx = minX + 4; gx < maxX - 3; gx += STEP) {
      const x = gx + (hashPos(gx, 2.1, gz) - 0.5) * STEP * 0.95, z = gz + (hashPos(gz, 5.7, gx) - 0.5) * STEP * 0.95;
      const wooded = coverDistance('wood', x, z) > -1;
      const edge = Math.min(x - minX, maxX - x, z - minZ, maxZ - z) < 26; // a screen of trees inside the wall
      const grove = Math.sin(x * 0.021 + z * 0.009) + Math.sin(z * 0.023 - x * 0.013 + 2.0);
      const chance = wooded ? 0.98 : edge ? 0.85 : grove > 0.5 ? 0.62 : grove < -0.7 ? 0.18 : 0.4;
      if (hashPos(x, 9.1, z) > chance || near(x, z, wooded ? 5 : 7) || !open(x, z, 1.4)) continue;
      const r = hashPos(z, 6.6, x);
      // Some young trees in the understory
      plant(x, z, r < 0.18 ? 0.55 + r * 0.8 : 0.72 + Math.pow(r, 0.8) * 0.6, species(x, z));
    }
  }
  return sites;
}

export { parkTreePlan, MALL };
