import * as THREE from 'three/webgpu';
import { GEO } from './mumbai-geodata.js';
import { vec2, color, positionWorld, floor, fract, sin, dot, step, mix, smoothstep } from 'three/tsl';
import {
  HARBOUR_ISLANDS,
  MAINLAND_POLYGON,
  NORTH_CITY_POLYGON,
  MANHATTAN_COASTLINE,
  ISLAND_BOUNDS,
  CUT_Z
} from './city-config.js';
import { cityUniforms } from './tsl-materials.js';
import { pointInPolygon, polygonBounds } from './polygon.js';
import { mulberry32 } from './random.js';

// What lies beyond the detailed map, out to the fogged horizon: the rest of the island city to the north (Malabar
// Hill's towers rising over Girgaon Chowpatty, Girgaon & Byculla), the harbour islands (Elephanta's wooded hills,
// Butcher Island's oil tanks, Cross Island, Oyster Rock) and the low mainland across Mumbai Harbour (Navi Mumbai,
// Uran and the Trombay hills behind them). Low-detail land heightfields under instanced box skylines whose windows
// light up after dusk.

const WATER_Y = ISLAND_BOUNDS.waterLevel;

// Distance from (x, z) to a polygon's outline
function edgeDistance(poly, x, z) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    const dx = b.x - a.x, dz = b.z - a.z;
    const L2 = dx * dx + dz * dz || 1e-9;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / L2));
    best = Math.min(best, Math.hypot(a.x + t * dx - x, a.z + t * dz - z));
  }
  return best;
}

// A land heightfield over a polygon: a grid whose vertices inside rise from the shore to `hill` metres (with some
// lumps), those outside sink under the water. `skip(x, z)` keeps land out of a region (the detailed map).
function landGeometry(poly, { cell = 40, hill = 20, rise = 300, seed = 1, skip = null } = {}) {
  const b = polygonBounds(poly);
  const nx = Math.max(2, Math.ceil((b.maxX - b.minX) / cell) + 3);
  const nz = Math.max(2, Math.ceil((b.maxZ - b.minZ) / cell) + 3);
  const x0 = b.minX - cell, z0 = b.minZ - cell;
  const rnd = mulberry32(seed);
  const ph = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
  const pos = new Float32Array(nx * nz * 3);
  const inside = new Uint8Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * cell, z = z0 + j * cell;
      const k = j * nx + i;
      const on = pointInPolygon(poly, x, z) && !(skip && skip(x, z));
      inside[k] = on ? 1 : 0;
      let y = WATER_Y - 4;
      if (on) {
        const d = edgeDistance(poly, x, z);
        const lump = 0.65 + 0.35 * Math.sin(x * 0.0021 + ph[0]) * Math.sin(z * 0.0017 + ph[1]) + 0.15 * Math.sin((x + z) * 0.006 + ph[2]);
        y = 1.2 + hill * Math.min(1, d / rise) ** 1.4 * lump;
      }
      pos[k * 3] = x;
      pos[k * 3 + 1] = y;
      pos[k * 3 + 2] = z;
    }
  }
  const idx = [];
  for (let j = 0; j + 1 < nz; j++) {
    for (let i = 0; i + 1 < nx; i++) {
      const a = j * nx + i, c = a + 1, d = a + nx, e = d + 1;
      if (!(inside[a] || inside[c] || inside[d] || inside[e])) continue;
      idx.push(a, d, c, c, d, e);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return { geometry: g, heightAt: (x, z) => {
    const fi = (x - x0) / cell, fj = (z - z0) / cell;
    const i = Math.max(0, Math.min(nx - 2, Math.floor(fi))), j = Math.max(0, Math.min(nz - 2, Math.floor(fj)));
    const tx = Math.min(1, Math.max(0, fi - i)), tz = Math.min(1, Math.max(0, fj - j));
    const h = (ii, jj) => pos[(jj * nx + ii) * 3 + 1];
    return (h(i, j) * (1 - tx) + h(i + 1, j) * tx) * (1 - tz) + (h(i, j + 1) * (1 - tx) + h(i + 1, j + 1) * tx) * tz;
  } };
}

// Ground: dusty laterite & scrub on the low land, monsoon-green forest on the hills
function createGroundMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 });
  const wp = positionWorld;
  const n = sin(wp.x.mul(0.013)).mul(sin(wp.z.mul(0.011))).mul(0.5).add(0.5);
  const forest = smoothstep(14.0, 45.0, wp.y);
  const low = mix(color(0x6d6a4e), color(0x7f6b4f), n);
  const high = mix(color(0x2f4a2a), color(0x3c5a31), n);
  mat.colorNode = mix(low, high, forest);
  return mat;
}

// Distant buildings: whitewashed concrete, pastel paint & glass, with a grid of windows that light up after dusk
function createSkylineMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.8, metalness: 0.05 });
  const wp = positionWorld;
  const tint = fract(sin(dot(floor(wp.xz.div(23.0)), vec2(12.9898, 78.233))).mul(43758.5453));
  mat.colorNode = mix(mix(color(0xc9c2b2), color(0xa9b7b5), step(0.55, tint)), color(0xd8c7a6), step(0.85, tint));
  const cellX = floor(wp.x.add(wp.z).div(3.4));
  const cellY = floor(wp.y.div(3.2));
  const win = step(0.5, fract(wp.x.add(wp.z).div(3.4))).mul(step(0.35, fract(wp.y.div(3.2))));
  const lit = step(0.62, fract(sin(cellX.mul(91.7).add(cellY.mul(47.3))).mul(43758.5453)));
  const night = smoothstep(0.55, 1.35, cityUniforms.uInteriorGlow);
  mat.emissiveNode = color(0xffc77a).mul(win.mul(lit).mul(night).mul(1.6)).mul(step(2.0, wp.y));
  return mat;
}

// Instanced skyline boxes scattered over a polygon: `density` per km², heights from `heightOf(x, z, r)`
function scatterBuildings(list, poly, { density, heightOf, footprint = [14, 30], seed = 7, skip = null, heightAt = null }) {
  const b = polygonBounds(poly);
  const area = (b.maxX - b.minX) * (b.maxZ - b.minZ) / 1e6;
  const n = Math.round(area * density);
  const rnd = mulberry32(seed);
  for (let k = 0; k < n; k++) {
    const x = b.minX + rnd() * (b.maxX - b.minX), z = b.minZ + rnd() * (b.maxZ - b.minZ);
    if (!pointInPolygon(poly, x, z) || (skip && skip(x, z))) continue;
    if (edgeDistance(poly, x, z) < 40) continue;
    const h = heightOf(x, z, rnd);
    if (h <= 0) continue;
    const w = footprint[0] + rnd() * (footprint[1] - footprint[0]);
    const d = footprint[0] + rnd() * (footprint[1] - footprint[0]);
    list.push({ x, z, w, d, h, y: heightAt ? heightAt(x, z) : 1, rot: rnd() * Math.PI });
  }
}

function buildBoroughs(scene) {
  const t0 = performance.now();
  const group = new THREE.Group();
  group.name = 'MumbaiSurroundings';
  const groundMat = createGroundMaterial();
  const heights = [];

  // Keep the scenery land clear of the detailed peninsula (north of its cut line it continues as the island city)
  const inDetail = (x, z) => z > CUT_Z + 5 && pointInPolygon(MANHATTAN_COASTLINE, x, z);

  // The rest of Salsette island beyond the detailed map: the western suburbs north of Juhu (Vile Parle, Andheri) and
  // Kurla, Sion, Wadala & Chembur to the east, low land rising to the Powai & Trombay hills further out
  const WB = GEO.frame.world;
  // inside the map box the city draws its own land, but only within the peninsula's coastline: the rest (Bandra East,
  // Santacruz & the Western Express Highway) is drawn here
  const inBox = (x, z) => x > WB.x0 + 2 && x < WB.x1 - 2 && z > WB.z0 + 2 && z < WB.z1 - 2 && pointInPolygon(MANHATTAN_COASTLINE, x, z);
  const north = landGeometry(NORTH_CITY_POLYGON, { cell: 60, hill: 8, rise: 600, seed: 3, skip: inBox });
  const hills = (x, z) => {
    // Powai / Vikhroli ridge north-east and Trombay's hill east, beyond the edge of the map
    const powai = 70 * Math.exp(-(((x - (WB.x1 + 6500)) / 2200) ** 2) - (((z - (WB.z0 - 2500)) / 3000) ** 2));
    const trombay = 110 * Math.exp(-(((x - (WB.x1 + 7500)) / 1800) ** 2) - (((z - (WB.z0 + 14000)) / 1800) ** 2));
    return powai + trombay;
  };
  {
    const p = north.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) if (p.getY(i) > 0) p.setY(i, p.getY(i) + hills(p.getX(i), p.getZ(i)));
    north.geometry.computeVertexNormals();
  }
  const northHeight = (x, z) => north.heightAt(x, z) + hills(x, z);
  group.add(new THREE.Mesh(north.geometry, groundMat));
  heights.push({ poly: NORTH_CITY_POLYGON, at: northHeight });

  // The mainland across the harbour, with the Trombay & Parsik hills behind the shore
  const main = landGeometry(MAINLAND_POLYGON, { cell: 220, hill: 140, rise: 4000, seed: 5 });
  group.add(new THREE.Mesh(main.geometry, groundMat));
  heights.push({ poly: MAINLAND_POLYGON, at: main.heightAt });

  // Harbour islands
  for (const isl of HARBOUR_ISLANDS) {
    const land = landGeometry(isl.poly, { cell: isl.hill > 40 ? 30 : 10, hill: isl.hill, rise: isl.hill > 40 ? 500 : 60, seed: isl.id.length * 7 });
    const m = new THREE.Mesh(land.geometry, groundMat);
    m.name = isl.name;
    group.add(m);
    heights.push({ poly: isl.poly, at: land.heightAt });
  }

  // Skylines
  const list = [];
  scatterBuildings(list, NORTH_CITY_POLYGON, {
    density: 220, seed: 11, footprint: [14, 34], heightAt: northHeight, skip: (x, z) => (x > WB.x0 && x < WB.x1 && z > WB.z0 && z < WB.z1) || Math.hypot(x - WB.x1, z - WB.z0) > 16000,
    heightOf: (x, z, r) => (hills(x, z) > 25 ? 0 : r() < 0.13 ? 55 + r() * 150 : 9 + r() * 24) // suburban towers & housing
  });
  scatterBuildings(list, MAINLAND_POLYGON, {
    density: 25, seed: 13, footprint: [20, 50], heightAt: main.heightAt,
    heightOf: (x, z, r) => (main.heightAt(x, z) > 40 ? 0 : r() < 0.08 ? 50 + r() * 70 : 8 + r() * 18)
  });
  const butcher = HARBOUR_ISLANDS.find((i) => i.id === 'butcher');
  const tanks = [];
  if (butcher) {
    // Jawahar Dweep's oil terminal: rows of white storage tanks
    const b = polygonBounds(butcher.poly);
    const rnd = mulberry32(17);
    for (let x = b.minX + 60; x < b.maxX - 60; x += 55) {
      for (let z = b.minZ + 60; z < b.maxZ - 60; z += 55) {
        if (pointInPolygon(butcher.poly, x, z) && edgeDistance(butcher.poly, x, z) > 50 && rnd() < 0.75) tanks.push({ x, z, r: 14 + rnd() * 8, h: 12 + rnd() * 6 });
      }
    }
  }
  void inDetail;

  const skyMat = createSkylineMaterial();
  if (list.length) {
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), skyMat, list.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    list.forEach((bd, i) => {
      q.setFromAxisAngle(up, bd.rot);
      inst.setMatrixAt(i, m.compose(p.set(bd.x, bd.y - 1, bd.z), q, s.set(bd.w, bd.h + 1, bd.d)));
    });
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    inst.name = 'SkylineBuildings';
    group.add(inst);
  }
  if (tanks.length) {
    const tankMat = new THREE.MeshStandardNodeMaterial({ color: 0xe8e6e0, roughness: 0.5, metalness: 0.3 });
    const inst = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 20).translate(0, 0.5, 0), tankMat, tanks.length);
    const m = new THREE.Matrix4();
    tanks.forEach((t, i) => inst.setMatrixAt(i, m.makeScale(t.r, t.h, t.r).setPosition(t.x, butcher ? 1.5 : 0, t.z)));
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    group.add(inst);
  }

  // Elephanta's forest: a stippling of tree crowns over the island's hills
  const elephanta = HARBOUR_ISLANDS.find((i) => i.id === 'elephanta');
  if (elephanta) {
    const h = heights.find((e) => e.poly === elephanta.poly);
    const b = polygonBounds(elephanta.poly);
    const rnd = mulberry32(23);
    const crowns = [];
    for (let k = 0; k < 2200; k++) {
      const x = b.minX + rnd() * (b.maxX - b.minX), z = b.minZ + rnd() * (b.maxZ - b.minZ);
      if (pointInPolygon(elephanta.poly, x, z) && edgeDistance(elephanta.poly, x, z) > 25) crowns.push({ x, z, y: h.at(x, z), s: 6 + rnd() * 6 });
    }
    const crownMat = new THREE.MeshStandardNodeMaterial({ color: 0x2c4a26, roughness: 0.9 });
    const inst = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), crownMat, crowns.length);
    const m = new THREE.Matrix4();
    crowns.forEach((c, i) => inst.setMatrixAt(i, m.makeScale(c.s, c.s * 0.8, c.s).setPosition(c.x, c.y + c.s * 0.5, c.z)));
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    group.add(inst);
  }

  // Night-time harbour: the JNPT container cranes' and the mainland's sodium glow are carried by the skyline windows

  scene.add(group);
  const landAt = (x, z) => heights.find((e) => pointInPolygon(e.poly, x, z)) || null;
  const ridgeHeightAt = (x, z) => {
    const l = landAt(x, z);
    return l ? Math.max(0, l.at(x, z)) : 0;
  };
  console.info(`[surroundings] ${list.length} skyline buildings, ${tanks.length} tanks, ${HARBOUR_ISLANDS.length} islands in ${(performance.now() - t0).toFixed(0)} ms`);
  return { group, ridgeHeightAt, landAt, colliders: [], update: null };
}

// Mumbai's surroundings stand in for the engine's former "boroughs" (main.js builds them under that name)
export { buildBoroughs, buildBoroughs as buildSurroundings };
