import * as THREE from 'three/webgpu';
import { PARK, PARK_TERRAIN, PASSAGE_MARGIN, WAY } from './park-geodata.js';
import { parkGroundHeight, parkTerrainHeight, PARK_DECKS, PARK_WATER_RISE } from './park-ground.js';
import { createParkGroundMaps, parkGroundUV, parkRoofUV, coverDistance, COVER_RANGE } from './park-fields.js';
import { Mesher, boxCollider } from './park-mesher.js';
import { polygonArea, pointInPolygon, distToSegment } from './polygon.js';
import { createParkGroundMaterial } from './tsl-materials.js';

// Central Park, 59th to 110th St, as surveyed (park-geodata.js): the terrain with its paths, lawns & rocks, the lakes, the
// bridges & arches that carry one way over another, stairs, the wall around it all, and its benches & lampposts.
// park-landmarks.js adds the monuments.

const TERRAIN_CELL = 260; // m: the terrain is cut into meshes this large, to be culled
const WALL_HEIGHT = 1.1, WALL_THICKNESS = 0.5;
const PARAPET = 1.0;

function buildTerrain(group, material) {
  const { positions: P, index: I } = PARK_TERRAIN;
  const normals = new Float32Array(P.length);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      normals[v] += nx;
      normals[v + 1] += ny;
      normals[v + 2] += nz;
    }
  }
  const cells = new Map();
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3;
    const key = Math.floor(P[a] / TERRAIN_CELL) + ',' + Math.floor(P[a + 2] / TERRAIN_CELL);
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { map: new Map(), pos: [], nor: [], uv: [], index: [] }));
    for (let k = 0; k < 3; k++) {
      const v = I[t + k];
      let i = cell.map.get(v);
      if (i === undefined) {
        cell.map.set(v, (i = cell.pos.length / 3));
        const o = v * 3, l = Math.hypot(normals[o], normals[o + 1], normals[o + 2]);
        cell.pos.push(P[o], P[o + 1], P[o + 2]);
        cell.nor.push(normals[o] / l, normals[o + 1] / l, normals[o + 2] / l);
        cell.uv.push(...parkGroundUV(P[o], P[o + 2]));
      }
      cell.index.push(i);
    }
  }
  for (const cell of cells.values()) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(cell.pos, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(cell.nor, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(cell.uv, 2));
    geometry.setIndex(cell.index);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'CentralParkTerrain';
    mesh.receiveShadow = true;
    group.add(mesh);
  }
}

function buildWater(group, material) {
  for (const { name, level, pts } of PARK.water) {
    const shape = new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, -p.z)));
    const geometry = new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2).translate(0, level + PARK_WATER_RISE, 0);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name || 'CentralParkWater';
    mesh.receiveShadow = true;
    group.add(mesh);
  }
}

/** The stones of a bridge's face: the wall from below to above, open under an arch */
function archedFace(mesher, { wall, trim }, at, opening, reach, bottom, top, out) {
  const face = (points, material = wall, toward = out) => mesher.face(material, points, { toward });
  const half = opening[opening.length - 1][0];
  for (const side of [-1, 1]) {
    // Its top bends where the coping does
    const stops = [half, ...(reach > half * 2 ? [reach / 2] : []), reach].map((s) => s * side).sort((a, b) => a - b);
    for (let i = 1; i < stops.length; i++) {
      const [s0, s1] = [stops[i - 1], stops[i]];
      face([at(s0, bottom(s0)), at(s1, bottom(s1)), at(s1, top(s1)), at(s0, top(s0))]);
    }
  }
  for (let i = 1; i < opening.length; i++) {
    const [s0, y0] = opening[i - 1], [s1, y1] = opening[i];
    face([at(s0, y0), at(s1, y1), at(s1, top(s1)), at(s0, top(s0))]);
  }
  if (!trim) return;
  // Voussoirs stand a little proud of the wall
  const cy = opening[0][1];
  const outer = opening.map(([s, y]) => {
    const l = Math.hypot(s, y - cy + half * 0.35) || 1;
    return [s + (s / l) * 0.42, y + ((y - cy + half * 0.35) / l) * 0.42];
  });
  for (let i = 1; i < opening.length; i++) {
    const [a, b, c, d] = [opening[i - 1], opening[i], outer[i], outer[i - 1]];
    face([at(...a, 0.06), at(...b, 0.06), at(...c, 0.06), at(...d, 0.06)], trim);
    face([at(...d, 0.06), at(...c, 0.06), at(...c, -0.02), at(...d, -0.02)], trim, [0, 1, 0]);
  }
}

/** A way that runs under others: its vault, the faces at its two ends with parapets above, and the ground over it */
function buildPassage(mesher, colliders, p, materials) {
  const rows = p.rows.map(([x, z, nx, nz, floor, ...roof]) => ({ x, z, nx, nz, floor, roof }));
  const half = p.w / 2, reach = half + PASSAGE_MARGIN, road = p.w > 8;
  const roofAt = (row, s) => {
    const u = Math.max(0, Math.min(3.9999, (s / reach + 1) * 2)), i = Math.floor(u);
    return row.roof[i] + (row.roof[i + 1] - row.roof[i]) * (u - i);
  };
  // The vault's rise & the height of its walls, all along the way
  const clear = Math.min(...rows.map((r) => Math.min(r.roof[1], r.roof[2], r.roof[3]) - r.floor)) - 0.5;
  const crown = Math.max(1.9, Math.min(clear, road ? 5.2 : p.w * 0.95));
  const rise = Math.min(half, road ? 1.7 : half * 0.9, crown - 0.9);
  const ARC = 10;
  const profile = [];
  for (let i = 0; i <= ARC; i++) {
    const a = Math.PI * (1 - i / ARC);
    profile.push([Math.cos(a) * half, crown - rise + Math.sin(a) * rise]);
  }
  const vault = [[-half, -0.4], ...profile, [half, -0.4]];
  const point = (row, s, y, out = 0) => [row.x + row.nx * s + (row.ox || 0) * out, y, row.z + row.nz * s + (row.oz || 0) * out];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    for (let k = 1; k < vault.length; k++) {
      const [s0, y0] = vault[k - 1], [s1, y1] = vault[k];
      const quad = [point(a, s0, a.floor + y0), point(a, s1, a.floor + y1), point(b, s1, b.floor + y1), point(b, s0, b.floor + y0)];
      mesher.face(materials.vault, quad, { toward: [a.x - quad[0][0], a.floor + crown * 0.4 - (quad[0][1] + quad[1][1]) / 2, a.z - quad[0][2]] });
    }
    const uv = parkRoofUV(p);
    for (let k = 0; k < 4; k++) {
      const s0 = (k / 2 - 1) * reach, s1 = ((k + 1) / 2 - 1) * reach;
      const quad = [point(a, s0, a.roof[k]), point(b, s0, b.roof[k]), point(b, s1, b.roof[k + 1]), point(a, s1, a.roof[k + 1])];
      mesher.face(materials.ground, quad, { uvs: quad.map(([x, , z]) => uv(x, z)), toward: [0, 1, 0] });
    }
  }
  // Walls hold whoever walks through
  for (let i = 0; i < rows.length - 1; i += 4) {
    const a = rows[i], b = rows[Math.min(rows.length - 1, i + 4)];
    const length = Math.hypot(b.x - a.x, b.z - a.z), yaw = Math.atan2(-(b.z - a.z), b.x - a.x);
    const floor = Math.min(a.floor, b.floor);
    for (const side of [-1, 1]) {
      const s = side * (half + 0.5);
      colliders.push(boxCollider((a.x + b.x) / 2 + (a.nx + b.nx) / 2 * s, (a.z + b.z) / 2 + (a.nz + b.nz) / 2 * s, length, 1, yaw, floor - 1, floor + crown));
    }
  }
  for (const end of [0, rows.length - 1]) {
    if (p.name === 'Bethesda Arcade' && rows[end].z < rows[rows.length - 1 - end].z) continue; // its front is a landmark
    const row = { ...rows[end] };
    const next = rows[end ? end - 1 : 1];
    const l = Math.hypot(row.x - next.x, row.z - next.z);
    row.ox = (row.x - next.x) / l;
    row.oz = (row.z - next.z) / l;
    const at = (s, y, out = 0) => point(row, s, y, out + 0.22);
    const back = (s, y) => point(row, s, y, -0.22);
    const out = [row.ox, 0, row.oz], into = [-row.ox, 0, -row.oz];
    const opening = profile.map(([s, y]) => [s, row.floor + y]);
    // The parapet is level over the way, and follows the fill down beside it
    const level = Math.max(row.roof[1], row.roof[2], row.roof[3]) + PARAPET;
    const top = (s) => {
      const k = Math.max(0, Math.abs(s) * 2 / reach - 1);
      return level + (Math.max(level - 1.2, row.roof[s < 0 ? 0 : 4] + PARAPET) - level) * k;
    };
    const bottom = (s) => Math.min(row.floor, parkTerrainHeight(row.x + row.nx * s + row.ox * 0.4, row.z + row.nz * s + row.oz * 0.4) ?? row.floor) - 0.5;
    archedFace(mesher, materials, at, opening, reach, bottom, top, out);
    for (const side of [-1, 1]) {
      const quad = [at(side * half, row.floor - 0.4), at(side * half, opening[0][1]), back(side * half, opening[0][1]), back(side * half, row.floor - 0.4)];
      mesher.face(materials.vault, quad, { toward: [-side * row.nx, 0, -side * row.nz] });
    }
    for (let k = 1; k < opening.length; k++) {
      const [a, b] = [opening[k - 1], opening[k]];
      const quad = [at(...a), at(...b), back(...b), back(...a)];
      mesher.face(materials.vault, quad, { toward: [0, -1, 0] });
    }
    for (let k = 0; k < 4; k++) {
      const s0 = (k / 2 - 1) * reach, s1 = ((k + 1) / 2 - 1) * reach;
      const inner = [back(s0, roofAt(row, s0) - 0.2), back(s1, roofAt(row, s1) - 0.2), back(s1, top(s1)), back(s0, top(s0))];
      mesher.face(materials.wall, inner, { toward: into });
      const cap = (s, out, y) => point(row, s, y, out);
      const coping = [cap(s0, 0.3, top(s0) + 0.12), cap(s1, 0.3, top(s1) + 0.12), cap(s1, -0.3, top(s1) + 0.12), cap(s0, -0.3, top(s0) + 0.12)];
      mesher.face(materials.trim, coping, { toward: [0, 1, 0] });
      mesher.face(materials.trim, [cap(s0, 0.3, top(s0)), cap(s1, 0.3, top(s1)), coping[1], coping[0]], { toward: out });
      mesher.face(materials.trim, [coping[3], coping[2], cap(s1, -0.3, top(s1)), cap(s0, -0.3, top(s0))], { toward: into });
    }
    for (const side of [-1, 1]) {
      const quad = [at(side * reach, bottom(side * reach)), back(side * reach, bottom(side * reach)), back(side * reach, top(side * reach)), at(side * reach, top(side * reach))];
      mesher.face(materials.wall, quad, { toward: [side * row.nx, 0, side * row.nz] });
    }
    const yaw = Math.atan2(-row.nz, row.nx), highest = Math.max(level, top(-reach), top(reach));
    colliders.push(boxCollider(row.x, row.z, reach * 2, 0.5, yaw, row.floor + crown, highest));
    for (const side of [-1, 1]) {
      const s = side * (half + reach) / 2;
      colliders.push(boxCollider(row.x + row.nx * s, row.z + row.nz * s, reach - half, 0.5, yaw, row.floor - 1, highest));
    }
  }
}

/** Shared parts of the bridges over water: the way across, its edges, and the colliders of its parapets */
function buildDeck(mesher, colliders, deck, surface, edge, depth) {
  const { stations, half } = deck;
  const at = (s, side, y) => [s.x + s.nx * side, s.heights[0] + y, s.z + s.nz * side];
  for (let i = 1; i < stations.length; i++) {
    const a = stations[i - 1], b = stations[i];
    mesher.face(surface, [at(a, half, 0), at(b, half, 0), at(b, -half, 0), at(a, -half, 0)], { toward: [0, 1, 0] });
    if (depth > 0) {
      mesher.face(edge, [at(a, -half, -depth), at(b, -half, -depth), at(b, half, -depth), at(a, half, -depth)], { toward: [0, -1, 0] });
      for (const side of [-1, 1]) mesher.face(edge, [at(b, side * half, -depth), at(b, side * half, 0), at(a, side * half, 0), at(a, side * half, -depth)], { toward: [side * a.nx, 0, side * a.nz] });
    }
  }
  const STEP = 5;
  for (let i = 0; i < stations.length - 1; i += STEP) {
    const a = stations[i], b = stations[Math.min(stations.length - 1, i + STEP)];
    const length = Math.hypot(b.x - a.x, b.z - a.z), yaw = Math.atan2(-(b.z - a.z), b.x - a.x);
    for (const side of [-half, half]) {
      colliders.push(boxCollider((a.x + b.x) / 2 + a.nx * side, (a.z + b.z) / 2 + a.nz * side, length, 0.2, yaw,
        Math.min(a.heights[0], b.heights[0]) - depth, Math.max(a.heights[0], b.heights[0]) + PARAPET));
    }
  }
}

/** A footbridge of timber or iron: posts & rails, or an iron fence, along a planked deck */
function buildFootbridge(mesher, colliders, deck, materials) {
  const rustic = deck.bridge.kind !== WAY.road && deck.length < 30;
  buildDeck(mesher, colliders, deck, materials.planks, rustic ? materials.timber : materials.iron, 0.35);
  const { stations, half } = deck;
  const beam = (a, b, y, side, r) => {
    const p = (s, dy, o) => [s.x + s.nx * (side + o), s.heights[0] + y + dy, s.z + s.nz * (side + o)];
    for (const [u, v] of [[[r, -r], [r, r]], [[r, r], [-r, r]], [[-r, r], [-r, -r]], [[-r, -r], [r, -r]]]) {
      const o = (u[0] + v[0]) / 2;
      mesher.face(materials.timber, [p(a, u[1], u[0]), p(a, v[1], v[0]), p(b, v[1], v[0]), p(b, u[1], u[0])], { toward: [a.nx * o, (u[1] + v[1]) / 2, a.nz * o] });
    }
  };
  for (const side of [-half, half]) {
    for (let i = 0; i < stations.length; i++) {
      const s = stations[i], yaw = Math.atan2(s.nx, s.nz);
      mesher.box(materials.timber, s.x + s.nx * side, s.heights[0] - 0.35, s.z + s.nz * side, 0.13, 1.45, 0.13, yaw);
      if (!i) continue;
      const a = stations[i - 1];
      beam(a, s, 1.02, side, 0.06);
      beam(a, s, 0.55, side, 0.045);
      beam(a, s, 0.15, side, 0.045);
    }
  }
}

/** A masonry bridge of one arch: Gapstow Bridge over the Pond, Balcony Bridge over the Lake's west arm */
function buildStoneBridge(mesher, colliders, deck, materials, water, surface) {
  const { stations, half } = deck;
  buildDeck(mesher, colliders, deck, surface, materials.wall, 0);
  const length = deck.length, springing = water - 0.4;
  const n = stations.length - 1;
  const crown = Math.min(...stations.slice(n >> 1, (n >> 1) + 2).map((s) => s.heights[0])) - 0.75;
  const span = Math.min(length * 0.62, 13.5) / 2;
  const under = (s) => {
    const u = (s - length / 2) / span;
    return Math.abs(u) < 1 ? springing + (crown - springing) * Math.sqrt(1 - u * u) : springing - 1.2;
  };
  // Finer than the stations, for the arch
  const heightAt = (s) => {
    const u = Math.min(n - 1e-6, s / length * n), i = Math.floor(u);
    return stations[i].heights[0] + (stations[i + 1].heights[0] - stations[i].heights[0]) * (u - i);
  };
  const first = stations[0], last = stations[n];
  const at = (s, side, y) => [first.x + (last.x - first.x) * s / length + first.nx * side, y, first.z + (last.z - first.z) * s / length + first.nz * side];
  const cuts = new Set([0, length / 2 - span, length / 2 + span, length]);
  for (let i = 1; i < 20; i++) cuts.add(length / 2 - Math.cos(Math.PI * i / 20) * span);
  for (let s = 1.5; s < length; s += 1.5) if (Math.abs(s - length / 2) > span) cuts.add(s);
  const marks = [...cuts].sort((a, b) => a - b);
  const outside = half + 0.38;
  for (let i = 1; i < marks.length; i++) {
    const s0 = marks[i - 1], s1 = marks[i];
    const inArch = Math.abs((s0 + s1) / 2 - length / 2) < span;
    const b0 = inArch ? under(s0 === length / 2 - span ? s0 + 1e-3 : s0) : springing - 1.2, b1 = inArch ? under(s1) : springing - 1.2;
    const bottom0 = inArch && Math.abs(s0 - length / 2) >= span - 1e-6 ? springing : b0;
    const bottom1 = inArch && Math.abs(s1 - length / 2) >= span - 1e-6 ? springing : b1;
    const t0 = heightAt(s0) + PARAPET, t1 = heightAt(s1) + PARAPET;
    for (const side of [-1, 1]) {
      const face = (m, points, toward) => mesher.face(m, points, { toward });
      const outward = [side * first.nx, 0, side * first.nz], inward = [-side * first.nx, 0, -side * first.nz], up = [0, 1, 0];
      face(materials.wall, [at(s0, side * outside, bottom0), at(s0, side * outside, t0), at(s1, side * outside, t1), at(s1, side * outside, bottom1)], outward);
      face(materials.wall, [at(s1, side * half, t1 - PARAPET - 0.1), at(s1, side * half, t1), at(s0, side * half, t0), at(s0, side * half, t0 - PARAPET - 0.1)], inward);
      face(materials.trim, [at(s0, side * (outside + 0.06), t0), at(s0, side * (outside + 0.06), t0 + 0.12), at(s1, side * (outside + 0.06), t1 + 0.12), at(s1, side * (outside + 0.06), t1)], outward);
      face(materials.trim, [at(s0, side * (outside + 0.06), t0 + 0.12), at(s0, side * (half - 0.06), t0 + 0.12), at(s1, side * (half - 0.06), t1 + 0.12), at(s1, side * (outside + 0.06), t1 + 0.12)], up);
      if (inArch) {
        const k = 0.5; // the ring of voussoirs
        face(materials.trim, [at(s0, side * (outside + 0.05), bottom0), at(s0, side * (outside + 0.05), Math.min(bottom0 + k, t0)), at(s1, side * (outside + 0.05), Math.min(bottom1 + k, t1)), at(s1, side * (outside + 0.05), bottom1)], outward);
      }
    }
    if (inArch) mesher.face(materials.vault, [at(s0, -outside, bottom0), at(s1, -outside, bottom1), at(s1, outside, bottom1), at(s0, outside, bottom0)], { toward: [0, -1, 0] });
  }
}

/** Bow Bridge: cast iron, one long low arch between the Ramble & Cherry Hill, its balustrades of interlaced rings */
function buildBowBridge(mesher, colliders, deck, materials, water) {
  const { stations, half, length } = deck;
  buildDeck(mesher, colliders, deck, materials.planks, materials.cream, 0);
  const at = (s, side, y) => [s.x + s.nx * side, y, s.z + s.nz * side];
  const first = stations[0], last = stations[stations.length - 1];
  const span = 11.5, mid = length / 2;
  const under = (s) => {
    const u = (s.s - mid) / span, top = s.heights[0] - 0.55;
    return Math.abs(u) < 1 ? Math.max(water - 0.3, top - (top - water - 0.15) * u * u) : water - 1.5;
  };
  const rail = 1.02;
  for (let i = 1; i < stations.length; i++) {
    const a = stations[i - 1], b = stations[i], ha = a.heights[0], hb = b.heights[0], ua = under(a), ub = under(b);
    const over = Math.min(Math.abs(a.s - mid), Math.abs(b.s - mid)) < span;
    const material = over ? materials.cream : materials.wall;
    for (const side of [-1, 1]) {
      const face = (m, points, toward) => mesher.face(m, points, { toward });
      const outward = [side * first.nx, 0, side * first.nz], inward = [-side * first.nx, 0, -side * first.nz], up = [0, 1, 0];
      const o = side * (half + 0.12), f = side * (half + 0.26), e = side * (half - 0.08);
      face(material, [at(a, o, ua), at(a, o, ha), at(b, o, hb), at(b, o, ub)], outward);
      // Mouldings along the arch & the deck, the handrail & its foot
      for (const [y0, y1] of [[-0.02, 0.16], [rail - 0.08, rail + 0.06]]) {
        face(materials.cream, [at(a, f, ha + y0), at(a, f, ha + y1), at(b, f, hb + y1), at(b, f, hb + y0)], outward);
        face(materials.cream, [at(a, f, ha + y1), at(a, e, ha + y1), at(b, e, hb + y1), at(b, f, hb + y1)], up);
        face(materials.cream, [at(b, e, hb + y0), at(b, e, hb + y1), at(a, e, ha + y1), at(a, e, ha + y0)], inward);
      }
      if (over) face(materials.cream, [at(a, f, ua - 0.02), at(a, f, ua + 0.24), at(b, f, ub + 0.24), at(b, f, ub - 0.02)], outward);
    }
    if (over) mesher.face(materials.cream, [at(a, -half - 0.26, ua - 0.02), at(b, -half - 0.26, ub - 0.02), at(b, half + 0.26, ub - 0.02), at(a, half + 0.26, ua - 0.02)], { toward: [0, -1, 0] });
  }
  // Rings between the rail & its foot, and eight great urns on the piers
  const ring = new THREE.TorusGeometry(0.33, 0.035, 4, 12);
  const m = new THREE.Matrix4();
  const yaw = Math.atan2(-(last.z - first.z), last.x - first.x);
  const count = Math.round(length / 0.62);
  for (let i = 0; i < count; i++) {
    const u = (i + 0.5) / count, k = Math.min(stations.length - 2, Math.floor(u * (stations.length - 1)));
    const t = u * (stations.length - 1) - k, y = stations[k].heights[0] * (1 - t) + stations[k + 1].heights[0] * t;
    for (const side of [-half - 0.1, half + 0.1]) {
      m.makeRotationY(yaw).setPosition(first.x + (last.x - first.x) * u + first.nx * side, y + 0.55, first.z + (last.z - first.z) * u + first.nz * side);
      mesher.add(materials.cream, ring, m);
    }
  }
  for (const u of [0.012, 0.23, 0.77, 0.988]) {
    const k = Math.round(u * (stations.length - 1)), s = stations[k];
    for (const side of [-half - 0.12, half + 0.12]) {
      const x = s.x + s.nx * side, z = s.z + s.nz * side, y = s.heights[0];
      mesher.box(materials.cream, x, y - 0.1, z, 0.56, 1.35, 0.56, yaw);
      mesher.lathe(materials.cream, x, y + 1.25, z, [[0.16, 0], [0.12, 0.12], [0.3, 0.32], [0.4, 0.52], [0.44, 0.56], [0, 0.6]], 10);
    }
  }
}

/** Flights of stone steps down the slopes that the paths climb */
function buildSteps(mesher, material) {
  const TREAD = 0.42;
  for (const way of PARK.ways) {
    if (way.kind !== WAY.steps) continue;
    for (let i = 1; i < way.pts.length; i++) {
      const a = way.pts[i - 1], b = way.pts[i], length = Math.hypot(b.x - a.x, b.z - a.z);
      const count = Math.floor(length / TREAD);
      if (!count) continue;
      const dx = (b.x - a.x) / length, dz = (b.z - a.z) / length, yaw = Math.atan2(-dz, dx);
      for (let k = 0; k < count; k++) {
        const s = (k + 0.5) * length / count, x = a.x + dx * s, z = a.z + dz * s;
        const h = parkTerrainHeight(x, z), before = parkTerrainHeight(x - dx * TREAD / 2, z - dz * TREAD / 2), after = parkTerrainHeight(x + dx * TREAD / 2, z + dz * TREAD / 2);
        if (h === null || before === null || after === null || Math.abs(after - before) < 0.03) continue;
        const top = Math.max(before, after) + 0.02;
        mesher.box(material, x, top - 0.35, z, length / count, 0.35, Math.max(1.6, way.w), yaw);
      }
    }
  }
}

/** The schist wall around the park, open where the drives & paths go through */
function buildWall(mesher, colliders, outline, material) {
  const gates = [];
  const LIMIT = 3;
  const near = (x, z) => outline.some((p, i) => {
    const q = outline[(i + 1) % outline.length];
    return distToSegment(x, z, p.x, p.z, q.x, q.z) < LIMIT;
  });
  for (const way of PARK.ways) {
    for (const p of [way.pts[0], way.pts[way.pts.length - 1]]) if (near(p.x, p.z)) gates.push({ ...p, r: way.w / 2 + (way.kind === WAY.road ? 1.2 : 0.7) });
    // Ways along the wall leave it standing
  }
  // The Metropolitan Museum stands at Fifth Avenue's sidewalk, without a wall
  gates.push({ x: -13.8, z: -3235, r: 158 });
  const inside = polygonArea(outline) > 0 ? 1 : -1;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i], b = outline[(i + 1) % outline.length], length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length < 0.3) continue;
    const dx = (b.x - a.x) / length, dz = (b.z - a.z) / length;
    let from = 0;
    const spans = [];
    const open = gates.map((g) => {
      const s = (g.x - a.x) * dx + (g.z - a.z) * dz, off = Math.abs((g.z - a.z) * dx - (g.x - a.x) * dz);
      return off < LIMIT ? [s - g.r, s + g.r] : null;
    }).filter((g) => g && g[1] > 0 && g[0] < length).sort((p, q) => p[0] - q[0]);
    for (const [s0, s1] of open) {
      if (s0 > from) spans.push([from, s0]);
      from = Math.max(from, s1);
    }
    if (from < length) spans.push([from, length]);
    const yaw = Math.atan2(-dz, dx), ix = -dz * inside * WALL_THICKNESS / 2, iz = dx * inside * WALL_THICKNESS / 2;
    for (const [s0, s1] of spans) {
      if (s1 - s0 < 0.5) continue;
      const s = (s0 + s1) / 2, x = a.x + dx * s + ix, z = a.z + dz * s + iz;
      mesher.box(material, x, -0.6, z, s1 - s0, WALL_HEIGHT + 0.7, WALL_THICKNESS, yaw);
      mesher.box(material, x, WALL_HEIGHT + 0.1, z, s1 - s0, 0.14, WALL_THICKNESS + 0.12, yaw);
      colliders.push(boxCollider(x, z, s1 - s0, WALL_THICKNESS, yaw, -0.6, WALL_HEIGHT + 0.24));
    }
  }
}

/**
 * The sidewalk around the park, between its curb (`curb`, which runs up every entrance some way into the park) and its
 * edge: { pieces: [[{ x, z }]], entrances: [[a, b, c, d]] }, a & b being an entrance's two curbs and c & d the park's edge
 * behind them
 */
function parkSidewalk(curb, outline) {
  if (polygonArea(curb) * polygonArea(outline) < 0) outline = outline.slice().reverse();
  const at = [0];
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length];
    at.push(at[i] + Math.hypot(q.x - p.x, q.z - p.z));
  });
  const total = at[outline.length];
  const project = (p) => {
    let best = Infinity, s = 0;
    outline.forEach((a, i) => {
      const b = outline[(i + 1) % outline.length], dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2));
      const d = Math.hypot(a.x + dx * t - p.x, a.z + dz * t - p.z);
      if (d < best) [best, s] = [d, at[i] + t * Math.sqrt(l2)];
    });
    return { d: best, s };
  };
  const point = (s) => {
    s = ((s % total) + total) % total;
    let i = 0;
    while (i < outline.length - 1 && at[i + 1] < s) i++;
    const a = outline[i], b = outline[(i + 1) % outline.length], t = (s - at[i]) / (at[i + 1] - at[i]);
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
  };
  const inside = curb.map((p) => pointInPolygon(outline, p.x, p.z) && project(p).d > 5);
  const pieces = [], entrances = [];
  const n = curb.length;
  let start = 0;
  while (!(inside[(start + n - 1) % n] && !inside[start])) start++;
  for (let k = 0; k < n;) {
    const chain = [];
    while (k < n && !inside[(start + k) % n]) chain.push(curb[(start + k++) % n]);
    while (k < n && inside[(start + k) % n]) k++;
    const next = curb[(start + k) % n], last = chain[chain.length - 1];
    const s0 = project(chain[0]).s;
    let s1 = project(last).s;
    if (chain.length > 1 && s1 < s0) s1 += total;
    const back = [point(s1)];
    for (let turn = 1; turn >= 0; turn--) {
      for (let i = outline.length - 1; i >= 0; i--) if (at[i] + turn * total < s1 && at[i] + turn * total > s0) back.push(outline[i]);
    }
    back.push(point(s0));
    if (chain.length > 1) pieces.push([...chain, ...back]);
    entrances.push([last, next, point(project(next).s), point(s1)]);
  }
  return { pieces, entrances };
}

/** Lampposts & benches along the paths, besides the surveyed ones */
function furnish(addLamp, addBench) {
  const LAMP_SPACING = 46;
  const taken = new Map();
  const key = (x, z, cell) => Math.floor(x / cell) + ',' + Math.floor(z / cell);
  const crowded = (x, z, d) => {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const p of taken.get(key(x + i * LAMP_SPACING, z + j * LAMP_SPACING, LAMP_SPACING)) ?? []) if (Math.hypot(p.x - x, p.z - z) < d) return true;
    }
    return false;
  };
  const clear = (x, z) => Math.max(...['road', 'path', 'dirt', 'rock', 'plaza', 'court'].map((c) => coverDistance(c, x, z))) < -0.2;
  const place = (x, z) => {
    const y = parkTerrainHeight(x, z);
    if (y === null) return;
    const k = key(x, z, LAMP_SPACING);
    if (!taken.has(k)) taken.set(k, []);
    taken.get(k).push({ x, z });
    addLamp(x, y, z);
  };
  for (const { x, z } of PARK.lamps) place(x, z);
  const wet = (x, z) => parkGroundHeight(x, z) > (parkTerrainHeight(x, z) ?? Infinity) + 0.05;
  let turn = 0;
  for (const way of PARK.ways) {
    if (way.kind === WAY.steps || way.kind === WAY.dirt) continue;
    for (let i = 1; i < way.pts.length; i++) {
      const a = way.pts[i - 1], b = way.pts[i], length = Math.hypot(b.x - a.x, b.z - a.z);
      const dx = (b.x - a.x) / length, dz = (b.z - a.z) / length;
      for (let s = 3; s < length; s += 6) {
        const side = turn++ % 2 ? 1 : -1;
        const at = (off) => [a.x + dx * s - dz * off * side, a.z + dz * s + dx * off * side];
        const [x, z] = at(way.w / 2 + 0.7);
        if (clear(x, z) && !wet(x, z) && !crowded(x, z, LAMP_SPACING)) place(x, z);
        else if (way.kind === WAY.path && turn % 5 === 0) {
          const [bx, bz] = at(way.w / 2 + 0.75);
          if (!clear(bx, bz) || wet(bx, bz) || crowded(bx, bz, 2.5)) continue;
          // Facing the path
          addBench(bx, parkTerrainHeight(bx, bz), bz, Math.atan2(dz * side, -dx * side));
        }
      }
    }
  }
  for (const { x, z } of PARK.benches) {
    const y = parkGroundHeight(x, z);
    if (y === null) continue;
    // Turned to the nearest path
    let best = Infinity, yaw = 0;
    for (let k = 0; k < 16; k++) {
      const angle = k / 16 * Math.PI * 2, d = -Math.max(...['path', 'road', 'plaza'].map((c) => coverDistance(c, x + Math.sin(angle) * 1.5, z + Math.cos(angle) * 1.5)));
      if (d < best) [best, yaw] = [d, angle];
    }
    addBench(x, y, z, yaw);
  }
}

/**
 * Builds the park into `group`. outline: the park's edge [{ x, z }]; entrances: from parkSidewalk; colliders: receives what the player can't pass;
 * materials: { water, wall, vault, trim, planks, timber, iron, fence, cream, asphalt }; addLamp(x, y, z) & addBench(x, y, z, yaw)
 * place the street furniture that city-grid.js instances.
 */
function buildCentralPark({ group, outline, entrances, colliders, materials, addLamp, addBench }) {
  const ground = createParkGroundMaterial(createParkGroundMaps(), COVER_RANGE);
  const all = { ...materials, ground };
  buildTerrain(group, ground);
  buildWater(group, materials.water);

  const mesher = new Mesher();
  const lakeLevel = (x, z) => PARK.water.reduce((best, w) => {
    const d = Math.min(...w.pts.map((p) => Math.hypot(p.x - x, p.z - z)));
    return d < best.d ? { d, level: w.level } : best;
  }, { d: 60, level: null }).level;
  for (const deck of PARK_DECKS) {
    if (deck.passage) {
      buildPassage(mesher, colliders, deck.passage, all);
      continue;
    }
    const mid = deck.stations[deck.stations.length >> 1], water = lakeLevel(mid.x, mid.z);
    if (deck.bridge.name === 'Bow Bridge') buildBowBridge(mesher, colliders, deck, all, water);
    else if (deck.bridge.name === 'Gapstow Bridge') buildStoneBridge(mesher, colliders, deck, all, water, materials.asphalt);
    else if (deck.bridge.name === 'Balcony Bridge' && deck.bridge.kind === WAY.road) buildStoneBridge(mesher, colliders, deck, all, water, materials.asphalt);
    else buildFootbridge(mesher, colliders, deck, all);
  }
  buildSteps(mesher, materials.trim);
  buildWall(mesher, colliders, outline, materials.wall);

  // Every entrance climbs from the street to the park's edge
  for (const [a, b, c, d] of entrances) {
    mesher.face(materials.asphalt, [[a.x, 0.015, a.z], [b.x, 0.015, b.z], [c.x, 0.22, c.z], [d.x, 0.22, d.z]], { toward: [0, 1, 0] });
  }

  // The fence around the Reservoir, between it & the running track
  const reservoir = PARK.water.find((w) => w.name.includes('Reservoir'));
  let run = 0;
  reservoir.pts.forEach((a, i) => {
    const b = reservoir.pts[(i + 1) % reservoir.pts.length], length = Math.hypot(b.x - a.x, b.z - a.z);
    const y = reservoir.level + 0.45;
    mesher.face(materials.fence, [[a.x, y, a.z], [b.x, y, b.z], [b.x, y + 1.2, b.z], [a.x, y + 1.2, a.z]], { uvs: [[run, 0], [run + length, 0], [run + length, 1], [run, 1]] });
    run += length;
  });
  mesher.build(group, 'CentralParkBridges', { shadowless: [ground, materials.fence, materials.asphalt] });
  furnish(addLamp, addBench);
  return { ground };
}

export { buildCentralPark, parkSidewalk };
