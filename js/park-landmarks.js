import * as THREE from 'three/webgpu';
import { PARK } from './park-geodata.js';
import { parkGroundHeight, parkTerrainHeight } from './park-ground.js';
import { Mesher, boxCollider } from './park-mesher.js';
import { createWeatheredStoneMaterial } from './tsl-materials.js';

// The monuments & pavilions of Central Park and of the two circles at its southern corners, at their surveyed sites and
// real sizes, on the park's terrain

/** Surveyed buildings that these models replace, by a point inside each (buildings.js) */
const PARK_MODELS = [
  { x: -517, z: -3000 }, // Belvedere Castle
  { x: -470, z: -1828 }, // the Carousel
  { x: -311, z: -1811 }, // the Dairy
  { x: -305, z: -2267 }, // Naumburg Bandshell
  { x: -560, z: -3095 }, // Delacorte Theater
  { x: -145, z: -1768 } // the zoo's arcade
];

/** Draws & collides in a frame of its own: origin (x, y, z), its x axis turned by yaw */
class Site {
  constructor(mesher, colliders, x, y, z, yaw = 0) {
    Object.assign(this, { mesher, colliders, x, y, z, yaw, cs: Math.cos(yaw), sn: Math.sin(yaw) });
  }

  at(x, y, z) {
    return [this.x + x * this.cs + z * this.sn, this.y + y, this.z - x * this.sn + z * this.cs];
  }

  box(material, x, y, z, w, h, d, turn = 0) {
    const [px, py, pz] = this.at(x, y, z);
    this.mesher.box(material, px, py, pz, w, h, d, this.yaw + turn);
    // What hangs overhead is seen from below
    if (y > 2 && w * d > 2) {
      const cs = Math.cos(turn), sn = Math.sin(turn);
      this.face(material, [[-w, -d], [w, -d], [w, d], [-w, d]].map(([a, b]) => [x + (a * cs + b * sn) / 2, y, z + (b * cs - a * sn) / 2]), [0, -1, 0]);
    }
  }

  lathe(material, x, y, z, rings, sides = 16) {
    const [px, py, pz] = this.at(x, y, z);
    this.mesher.lathe(material, px, py, pz, rings, sides, -this.yaw + Math.PI / sides);
  }

  face(material, points, toward) {
    const ox = toward[0] * this.cs + toward[2] * this.sn, oz = -toward[0] * this.sn + toward[2] * this.cs;
    this.mesher.face(material, points.map((p) => this.at(...p)), { toward: [ox, toward[1], oz] });
  }

  block(x, z, w, d, y0, y1, turn = 0) {
    const [px, , pz] = this.at(x, 0, z);
    this.colliders.push(boxCollider(px, pz, w, d, this.yaw + turn, this.y + y0, this.y + y1, y1 - y0 < 6));
  }

  /** A round pier's collider, as an upright box */
  post(x, z, r, y0, y1) {
    this.block(x, z, r * 1.8, r * 1.8, y0, y1);
  }

  /** A gabled roof, its ridge along x */
  gable(material, end, x, y, z, w, h, d, over = 0.4) {
    const X = w / 2 + over, Z = d / 2 + over, drop = (h * over) / (d / 2);
    this.face(material, [[x - X, y - drop, z + Z], [x + X, y - drop, z + Z], [x + X, y + h, z], [x - X, y + h, z]], [0, 1, 1]);
    this.face(material, [[x - X, y - drop, z - Z], [x + X, y - drop, z - Z], [x + X, y + h, z], [x - X, y + h, z]], [0, 1, -1]);
    for (const s of [-1, 1]) this.face(end, [[x + s * w / 2, y, z - d / 2], [x + s * w / 2, y, z + d / 2], [x + s * w / 2, y + h, z]], [s, 0, 0]);
  }

  /** Battlements along the top of a w x d tower */
  battlements(material, x, y, z, w, d) {
    for (const [length, along] of [[w, true], [d, false]]) {
      const n = Math.max(2, Math.round(length / 1.3));
      for (let i = 0; i <= n; i++) {
        const t = -length / 2 + (length * i) / n;
        for (const s of [-1, 1]) {
          this.box(material, x + (along ? t : s * w / 2), y, z + (along ? s * d / 2 : t), along ? 0.62 : 0.4, 0.75, along ? 0.4 : 0.62);
        }
      }
    }
  }
}

/** A dark opening with a pointed or round head on a face at depth z (facing +z, or -z with s = -1) */
function archedWindow(site, material, x, y, z, w, h, s = 1) {
  const n = 8, pts = [[x - w / 2, y, z], [x + w / 2, y, z]];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI;
    pts.push([x + Math.cos(a) * w / 2, y + h - w / 2 + Math.sin(a) * w / 2, z]);
  }
  site.face(material, pts, [0, 0, s]);
}

/** A standing figure about h metres tall: robes, shoulders, head & an arm, which reads as a person from any side */
function figure(site, material, x, y, z, h) {
  const k = h / 1.8;
  site.lathe(material, x, y, z, [[0.3 * k, 0], [0.24 * k, 0.45 * k], [0.21 * k, 0.95 * k], [0.27 * k, 1.38 * k], [0.13 * k, 1.5 * k], [0.09 * k, 1.56 * k],
    [0.13 * k, 1.66 * k], [0.1 * k, 1.78 * k], [0, 1.82 * k]], 9);
  site.box(material, x + 0.27 * k, y + 0.75 * k, z + 0.08 * k, 0.13 * k, 0.62 * k, 0.16 * k);
  site.box(material, x - 0.27 * k, y + 0.85 * k, z + 0.12 * k, 0.13 * k, 0.52 * k, 0.24 * k);
}

function pedestal(site, material, x, z, w, h) {
  site.box(material, x, -0.4, z, w * 1.5, 0.65, w * 1.5);
  site.box(material, x, 0.25, z, w * 1.15, 0.2, w * 1.15);
  site.box(material, x, 0.45, z, w, h - 0.65, w);
  site.box(material, x, h - 0.2, z, w * 1.15, 0.2, w * 1.15);
  site.block(x, z, w * 1.5, w * 1.5, -0.4, h);
}

/** A basin of water with a coping, sides-sided or round */
function basin(site, { stone, water }, x, z, r, h, sides = 32) {
  site.lathe(stone, x, 0, z, [[r + 0.12, -0.6], [r + 0.12, h - 0.18], [r + 0.3, h - 0.16], [r + 0.3, h], [r - 0.35, h], [r - 0.35, h - 0.5]], sides);
  site.lathe(water, x, 0, z, [[r - 0.35, h - 0.22], [0, h - 0.22]], sides);
  // Eight sides, as four crossed boxes
  for (let i = 0; i < 4; i++) site.block(x, z, r * 1.85, r * 0.77, -0.6, h, (i / 4) * Math.PI);
}

/** Bethesda Terrace: the arcade under 72nd Street, two grand stairs down to the lakeside & the Angel of the Waters */
function buildBethesda(make, M) {
  const { x, z } = PARK.fountains.find((f) => f.name === 'Bethesda Fountain');
  const ground = parkTerrainHeight(x, z);
  // The terrace runs down the axis of the Mall: this frame's z points up it, away from the lake
  const site = make(x, ground, z, Math.atan2(0.2236, 0.9747));
  const upper = parkGroundHeight(...pick(site.at(0, 0, 62))) - ground;
  const { sandstone, dark, bronze } = M;

  // The front of the arcade, seven bays wide, with the way through in the middle
  const FRONT = 52.4, WIDE = 20, FLOOR = 0.4;
  const bays = [-7.2, -3.6, 0, 3.6, 7.2], open = 2.5;
  const top = upper + 0.1;
  site.box(sandstone, 0, top - 0.75, FRONT + 0.9, WIDE + 0.6, 0.35, 2.4);
  for (let i = 0; i < bays.length; i++) {
    const c = bays[i];
    // Spandrels round each arch
    const spring = 3.0, r = open / 2, n = 10, arch = [];
    for (let k = 0; k <= n; k++) {
      const a = Math.PI * (1 - k / n);
      arch.push([c + Math.cos(a) * r, spring + Math.sin(a) * r]);
    }
    for (let k = 1; k <= n; k++) {
      const [[x0, y0], [x1, y1]] = [arch[k - 1], arch[k]];
      site.face(sandstone, [[x0, y0, FRONT], [x1, y1, FRONT], [x1, top - 0.7, FRONT], [x0, top - 0.7, FRONT]], [0, 0, -1]);
      site.face(sandstone, [[x0, y0, FRONT], [x1, y1, FRONT], [x1, y1, FRONT + 1.2], [x0, y0, FRONT + 1.2]], [0, -1, 0]);
    }
    if (i === 0 || i === 4) site.face(dark, [[c - r, 0, FRONT + 1.15], [c + r, 0, FRONT + 1.15], [c + r, top - 0.8, FRONT + 1.15], [c - r, top - 0.8, FRONT + 1.15]], [0, 0, -1]);
  }
  for (const c of [-9.25, -5.4, -1.8, 1.8, 5.4, 9.25]) {
    const w = Math.abs(c) > 9 ? 1.6 : 1.1;
    site.box(sandstone, c, -0.6, FRONT + 0.62, w, top - 0.1, 1.24);
    site.box(sandstone, c, FLOOR + 2.35, FRONT + 0.55, w + 0.2, 0.22, 1.45);
    site.box(sandstone, c, 0, FRONT + 0.5, w + 0.25, 0.8, 1.5);
    site.block(c, FRONT + 0.7, w, 1.4, -1, top);
  }
  for (const s of [-1, 1]) site.block(s * 7.6, FRONT + 1.6, 5, 0.6, -1, top - 0.8);

  const balustrade = (x0, y0, z0, x1, y1, z1) => {
    const length = Math.hypot(x1 - x0, z1 - z0), n = Math.max(1, Math.round(length / 0.42));
    const turn = Math.atan2(-(z1 - z0), x1 - x0);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      site.box(sandstone, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t, 0.17, 0.88, 0.22, turn);
    }
    const across = [(z1 - z0) / length * 0.22, -(x1 - x0) / length * 0.22];
    const bar = (lo, hi) => {
      const P = (e, s, y) => (e ? [x1 + across[0] * s, y1 + y, z1 + across[1] * s] : [x0 + across[0] * s, y0 + y, z0 + across[1] * s]);
      site.face(sandstone, [P(0, -1, hi), P(1, -1, hi), P(1, 1, hi), P(0, 1, hi)], [0, 1, 0]);
      for (const s of [-1, 1]) site.face(sandstone, [P(0, s, lo), P(1, s, lo), P(1, s, hi), P(0, s, hi)], [across[0] * s, 0, across[1] * s]);
    };
    bar(-0.35, 0.16);
    bar(0.86, 1.04);
    site.block((x0 + x1) / 2, (z0 + z1) / 2, length, 0.4, Math.min(y0, y1) - 0.4, Math.max(y0, y1) + 1.0, turn);
  };
  const pier = (px, py, pz, h = 1.25) => {
    site.box(sandstone, px, py - 0.6, pz, 0.85, h + 0.6, 0.85);
    site.box(sandstone, px, py + h, pz, 1.05, 0.18, 1.05);
  };
  // Above the arcade, and round both stairwells
  balustrade(-WIDE / 2, upper + 0.02, FRONT + 0.3, WIDE / 2, upper + 0.02, FRONT + 0.3);
  for (const s of [-1, 1]) {
    const IN = s * 10.6, OUT = s * 23.6;
    // Two flights of the grand stairs, with a landing between them; the inner & outer walls carry the balustrades
    const profile = [[58.5, upper], [51.2, upper - 2.7], [47.6, upper - 2.7], [39.6, 0.8]];
    const heightAt = (d) => {
      for (let i = 1; i < profile.length; i++) {
        const [a, ya] = profile[i - 1], [b, yb] = profile[i];
        if (d >= b) return ya + (yb - ya) * ((a - d) / (a - b));
      }
      return 0;
    };
    const mid = (IN + OUT) / 2, wide = Math.abs(OUT - IN) - 0.6;
    for (let d = 58.3; d > 39.5; d -= 0.4) {
      const y = heightAt(d);
      site.box(sandstone, mid, y - 0.6, d - 0.2, wide, 0.6, 0.4);
    }
    for (const side of [IN, OUT]) {
      for (let i = 1; i < profile.length; i++) {
        const [a, ya] = profile[i - 1], [b, yb] = profile[i];
        balustrade(side, ya + 0.02, a, side, yb + 0.02, b);
        for (const o of [-0.3, 0.3]) site.face(sandstone, [[side + o, -1, a], [side + o, -1, b], [side + o, yb, b], [side + o, ya, a]], [o, 0, 0]);
        pier(side, yb, b);
      }
      pier(side, upper, 58.5);
      site.face(sandstone, [[side - 0.3, -1, 39.6], [side + 0.3, -1, 39.6], [side + 0.3, 0.8, 39.6], [side - 0.3, 0.8, 39.6]], [0, 0, -1]);
    }
    balustrade(IN, upper + 0.02, 58.5, s * WIDE / 2, upper + 0.02, FRONT + 0.3);
  }

  // The fountain: a basin 29 m across, two tiers, four cherubs and the angel, 7.9 m up
  basin(site, { stone: M.granite, water: M.water }, 0, 0, 14.2, 0.75, 40);
  site.lathe(sandstone, 0, 0, 0, [[3.0, 0.1], [2.8, 0.5], [1.5, 0.75], [1.25, 1.5], [1.5, 1.95], [3.1, 2.35], [3.3, 2.6], [3.1, 2.62], [2.9, 2.45], [0, 2.45]], 24);
  site.lathe(bronze, 0, 0, 0, [[1.0, 2.4], [0.8, 2.9], [0.75, 3.9], [1.55, 4.35], [1.65, 4.5], [0.6, 4.6], [0.45, 5.0], [0, 5.05]], 16);
  for (let i = 0; i < 4; i++) figure(site, bronze, Math.cos(i * Math.PI / 2 + 0.8) * 0.95, 2.45, Math.sin(i * Math.PI / 2 + 0.8) * 0.95, 1.25);
  figure(site, bronze, 0, 5.0, 0, 2.5);
  for (const s of [-1, 1]) { // her wings
    const w = [[s * 0.16, 7.0, 0.12], [s * 0.9, 7.75, 0.5], [s * 1.35, 7.2, 0.75], [s * 1.0, 6.2, 0.7], [s * 0.3, 5.7, 0.35]];
    site.face(bronze, w, [0, 0, 1]);
    site.face(bronze, w, [0, 0, -1]);
  }
}
const pick = ([x, , z]) => [x, z];

/** Belvedere Castle on Vista Rock: its terrace, the keep, the lookout tower & the turret with a conical cap */
function buildBelvedere(make, M) {
  const terrace = 16.1;
  // The terrace fills its surveyed outline, on walls that go down to the rock
  const ring = [[-536.5, -3004.5], [-534, -3004.5], [-534, -3017], [-523, -3017], [-523, -3012], [-500, -3006], [-498.5, -2995.5], [-515.5, -2990.5], [-524, -2990.5], [-536.5, -2996]];
  const site = make(-505.8, terrace, -2999.8, 0);
  const local = ring.map(([x, z]) => [x + 505.8, z + 2999.8]);
  site.face(M.trim, local.map(([x, z]) => [x, 0, z]), [0, 1, 0]);
  local.forEach(([x0, z0], i) => {
    const [x1, z1] = local[(i + 1) % local.length], length = Math.hypot(x1 - x0, z1 - z0), out = [z1 - z0, 0, -(x1 - x0)];
    const sign = (x0 + x1) / 2 * out[0] + (z0 + z1) / 2 * out[2] + 12 * out[0] < 0 ? -1 : 1;
    const n = [out[0] * sign, 0, out[2] * sign];
    site.face(M.wall, [[x0, -9, z0], [x1, -9, z1], [x1, 0.02, z1], [x0, 0.02, z0]], n);
    const turn = Math.atan2(-(z1 - z0), x1 - x0);
    site.box(M.wall, (x0 + x1) / 2, 0, (z0 + z1) / 2, length, 1.0, 0.4, turn);
    site.box(M.trim, (x0 + x1) / 2, 1.0, (z0 + z1) / 2, length + 0.2, 0.14, 0.55, turn);
    site.block((x0 + x1) / 2, (z0 + z1) / 2, length, 0.5, -9, 1.1, turn);
  });
  // The keep, two storeys with round-headed windows under battlements
  const keep = make(-508.5, terrace, -3000, 0);
  keep.box(M.wall, 0, -4, 0, 11, 11.6, 7.6);
  keep.box(M.trim, 0, 3.6, 0, 11.3, 0.25, 7.9);
  keep.box(M.trim, 0, 7.4, 0, 11.5, 0.35, 8.1);
  keep.battlements(M.wall, 0, 7.75, 0, 11, 7.6);
  for (const s of [-1, 1]) {
    for (const x of [-3.6, 0, 3.6]) {
      archedWindow(keep, M.trim, x, 0.75, s * 3.84, 1.75, 2.75, s);
      archedWindow(keep, M.dark, x, 0.9, s * 3.88, 1.35, 2.4, s);
      archedWindow(keep, M.trim, x, 4.35, s * 3.84, 1.5, 2.35, s);
      archedWindow(keep, M.dark, x, 4.5, s * 3.88, 1.1, 2.0, s);
    }
  }
  keep.block(0, 0, 11, 7.6, -4, 8);
  // The square tower with its corner turret & flag
  const tower = make(-501.6, terrace, -3001.4, 0);
  tower.box(M.wall, 0, -7, 0, 4.4, 19.4, 4.4);
  for (const y of [3.6, 7.4, 11.9]) tower.box(M.trim, 0, y, 0, 4.8, 0.3, 4.8);
  tower.battlements(M.wall, 0, 12.2, 0, 4.4, 4.4);
  for (const [y, h] of [[1, 2.3], [4.6, 2.1], [8.7, 2.2]]) {
    for (const s of [-1, 1]) archedWindow(tower, M.dark, 0, y, s * 2.24, 1.0, h, s);
  }
  tower.block(0, 0, 4.4, 4.4, -7, 13);
  tower.lathe(M.wall, 2.0, 0, 2.0, [[0.5, 5.6], [1.15, 7.2], [1.15, 14.6], [1.4, 14.7], [1.4, 15.0]], 12);
  tower.lathe(M.slate, 2.0, 0, 2.0, [[1.45, 15.0], [0, 18.0]], 12);
  tower.box(M.iron, 2.0, 18.0, 2.0, 0.07, 3.4, 0.07);
  // An open timber pavilion at the terrace's west end
  const pavilion = make(-529.5, terrace, -3000.3, 0);
  for (const x of [-4.4, -1.5, 1.5, 4.4]) for (const s of [-1, 1]) pavilion.box(M.trim, x, 0, s * 2.9, 0.35, 3.0, 0.35);
  pavilion.lathe(M.slate, 0, 0, 0, [[7.0, 3.0], [7.0, 3.2], [2.2, 5.0], [0, 5.3]], 4);
}

/** Cleopatra's Needle: 21.2 m of pink granite from Heliopolis, on bronze crabs, a pedestal & three steps */
function buildObelisk(make, M) {
  const x = -264.6, z = -3173.7, y = parkTerrainHeight(x, z);
  const site = make(x, y, z, 0.443);
  site.lathe(M.trim, 0, 0, 0, [[8.5, -0.8], [8.5, 0.12], [0, 0.12]], 8);
  for (let i = 0; i < 3; i++) site.box(M.granite, 0, 0.1 + i * 0.42, 0, 5.6 - i * 0.95, 0.43, 5.6 - i * 0.95);
  site.box(M.granite, 0, 1.35, 0, 2.75, 2.05, 2.75);
  site.box(M.bronze, 0, 3.4, 0, 2.1, 0.3, 2.1);
  const corner = (r) => r * Math.SQRT2;
  site.lathe(M.pink, 0, 0, 0, [[corner(1.18), 3.6], [corner(0.8), 22.9], [0, 24.8]], 4);
  site.block(0, 0, 2.8, 2.8, 0, 25);
  site.block(0, 0, 5.6, 5.6, -0.5, 1.35);
}

/** The Carousel's octagonal brick pavilion of 1951, open through its arches to the horses */
function buildCarousel(make, M) {
  const x = -469.9, z = -1828.6, y = parkTerrainHeight(x, z);
  const site = make(x, y, z, 0.17);
  const R = 11.9, inner = R * Math.cos(Math.PI / 8), side = 2 * R * Math.sin(Math.PI / 8);
  site.lathe(M.trim, 0, 0, 0, [[R + 0.6, -0.8], [R + 0.6, 0.12], [0, 0.12]], 8);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const wall = make(...site.at(Math.sin(a) * inner, 0, Math.cos(a) * inner), site.yaw + a);
    for (const s of [-1, 1]) {
      wall.box(M.brick, s * (side / 2 - 1.05), 0, 0, 2.1, 4.4, 0.5);
      for (const h of [0.9, 1.9, 2.9]) wall.box(M.cream, s * (side / 2 - 1.05), h, 0, 2.12, 0.3, 0.54);
      wall.block(s * (side / 2 - 1.05), 0, 2.1, 0.6, -0.5, 5);
    }
    wall.box(M.brick, 0, 3.55, 0, side, 0.85, 0.5);
    wall.box(M.cream, 0, 4.35, 0, side + 0.3, 0.3, 0.85);
    // Low gates across each arch
    wall.box(M.iron, 0, 0.12, 0, side - 4.2, 0.95, 0.06);
    wall.block(0, 0, side - 4.2, 0.3, 0, 1.0);
  }
  site.lathe(M.slate, 0, 0, 0, [[R + 0.7, 4.6], [3.0, 7.3], [2.3, 7.3], [2.3, 8.3], [2.7, 8.3], [0, 9.6]], 8);
  site.lathe(M.dark, 0, 0, 0, [[R - 0.5, 4.5], [0, 4.5]].reverse(), 8);
  // The machine: a turning platform of four rings of horses round a painted drum
  site.lathe(M.red, 0, 0, 0, [[8.3, 0.12], [8.3, 0.5], [0, 0.5]], 24);
  site.lathe(M.gold, 0, 0, 0, [[2.4, 0.5], [2.4, 3.8], [8.3, 3.9], [8.4, 4.4]], 24);
  const coats = [M.cream, M.brick, M.dark, M.gold];
  for (let ring = 0; ring < 4; ring++) {
    const r = 3.6 + ring * 1.25, n = 9 + ring * 4;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + ring * 0.3, up = 0.95 + 0.25 * Math.sin(k * 2.4 + ring);
      const horse = make(...site.at(Math.sin(a) * r, 0, Math.cos(a) * r), site.yaw + a);
      const coat = coats[(k + ring) % 4];
      horse.box(coat, 0, up + 0.2, 0, 1.25, 0.42, 0.34);
      horse.box(coat, 0.62, up + 0.42, 0, 0.28, 0.6, 0.22);
      horse.box(coat, 0.8, up + 0.86, 0, 0.5, 0.22, 0.2);
      for (const lx of [-0.48, 0.45]) horse.box(coat, lx, up - 0.35, 0, 0.12, 0.58, 0.28);
      horse.box(M.gold, 0.05, 0.5, 0, 0.05, 3.35, 0.05);
    }
  }
}

/** The Dairy: a Gothic cottage of granite & schist with a steep slate roof, a spirelet and a painted timber loggia */
function buildDairy(make, M) {
  const x = -311, z = -1811.5, y = parkTerrainHeight(x, z);
  const site = make(x, y, z, 0);
  site.box(M.wall, 0, -1.5, -3.5, 13.5, 5.7, 7.5);
  site.gable(M.slate, M.wall, 0, 4.2, -3.5, 13.5, 5.6, 7.5, 0.5);
  site.box(M.wall, -4.6, -1.5, -3.5, 5.2, 5.7, 12.5);
  const wing = make(...site.at(-4.6, 0, -3.5), Math.PI / 2);
  wing.gable(M.slate, M.wall, 0, 4.2, 0, 12.5, 4.6, 5.2, 0.5);
  for (const wx of [0.6, 3, 5.4]) archedWindow(site, M.dark, wx, 0.9, -7.28, 1.0, 2.4, -1);
  site.lathe(M.trim, 1.5, 0, -3.5, [[0.75, 8.9], [0.75, 11]], 4);
  site.lathe(M.slate, 1.5, 0, -3.5, [[1.15, 11], [0, 14.6]], 4);
  site.block(0, -3.5, 13.5, 7.5, -1.5, 8);
  site.block(-4.6, -3.5, 5.2, 12.5, -1.5, 7);
  // The loggia on the south side
  for (let i = 0; i <= 4; i++) {
    for (const lz of [1.2, 5.2, 9.4]) {
      site.box(M.cream, -6.4 + i * 3.3, 0, lz, 0.26, 3.3, 0.26);
      site.box(M.cream, -6.4 + i * 3.3, 2.75, lz, 1.4, 0.22, 0.16);
    }
  }
  site.box(M.cream, 0.2, 3.25, 5.2, 14.4, 0.35, 9.2);
  site.gable(M.slate, M.cream, 0.2, 3.6, 5.2, 14, 3.2, 9.2, 0.6);
}

/** Naumburg Bandshell: a half dome of Indiana limestone, open to the Mall's concert ground */
function buildBandshell(make, M) {
  const x = -304.5, z = -2267, y = parkTerrainHeight(x, z);
  const site = make(x, y, z, Math.PI * 0.5 + 0.2255 + Math.PI); // +z faces west, across the Mall's axis
  const R = 6.2, H = 6.4;
  site.box(M.trim, 0, -1.2, -0.5, 18, 2.4, 13);
  site.block(0, -0.5, 18, 13, -1.2, 1.2);
  const at = (i, j, r) => {
    const a = (i / 14) * Math.PI, b = (j / 7) * Math.PI / 2;
    return [Math.cos(a) * Math.cos(b) * r, 1.2 + H + Math.sin(b) * r - (r - R), -Math.sin(a) * Math.cos(b) * r];
  };
  for (let i = 0; i < 14; i++) {
    const wall = (r, toward) => {
      const a = at(i, 0, r), b = at(i + 1, 0, r);
      site.face(M.limestone, [[a[0], 1.2, a[2]], [b[0], 1.2, b[2]], b, a], [(a[0] + b[0]) * toward, 0, (a[2] + b[2]) * toward]);
    };
    wall(R, -1);
    wall(R + 0.7, 1);
    for (let j = 0; j < 7; j++) {
      for (const [r, toward] of [[R, -1], [R + 0.7, 1]]) {
        const quad = [at(i, j, r), at(i + 1, j, r), at(i + 1, j + 1, r), at(i, j + 1, r)];
        const c = quad.reduce((s, p) => [s[0] + p[0] / 4, s[1] + (p[1] - 1.2 - H) / 4, s[2] + p[2] / 4], [0, 0, 0]);
        site.face(j % 2 && toward < 0 ? M.trim : M.limestone, quad, c.map((v) => v * toward));
      }
    }
  }
  // The proscenium: piers, archivolt & cornice
  for (let i = 0; i < 16; i++) {
    const a0 = (i / 16) * Math.PI, a1 = ((i + 1) / 16) * Math.PI, y0 = 1.2 + H, r = R, top = y0 + R + 1.5;
    const p = (a) => [Math.cos(a) * r, y0 + Math.sin(a) * r];
    const [u0, v0] = p(a0), [u1, v1] = p(a1);
    site.face(M.limestone, [[u0, v0, 0.6], [u1, v1, 0.6], [u1, top, 0.6], [u0, top, 0.6]], [0, 0, 1]);
    site.face(M.limestone, [[u0, v0, 0.6], [u1, v1, 0.6], [u1, v1, 0], [u0, v0, 0]], [0, -1, 0]);
  }
  for (const s of [-1, 1]) {
    site.box(M.limestone, s * (R + 1.3), -1, -0.4, 2.6, H + R + 3.7, 2.0);
    site.block(s * (R + 1.3), -0.4, 2.6, 2.0, -1, 12);
  }
  site.box(M.trim, 0, 1.2 + H + R + 1.5, 0, 2 * R + 5.8, 0.55, 2.4);
  site.block(0, -R - 0.4, 2 * R, 1, 0, 10);
}

/** The Delacorte Theater: a horseshoe of benches climbing away from its stage, with Turtle Pond & the castle behind it */
function buildDelacorte(make, M) {
  const cx = -537, cz = -3079, y = parkTerrainHeight(-548, -3092);
  const site = make(cx, y, cz, 0);
  const ROWS = 13, R0 = 13, R1 = 36, from = Math.PI * 0.98, to = Math.PI * 1.64, n = 20;
  const p = (i, r, h) => {
    const a = from + (to - from) * (i / n);
    return [Math.cos(a) * r, h, Math.sin(a) * r];
  };
  for (let k = 0; k < ROWS; k++) {
    const r0 = R0 + (R1 - R0) * k / ROWS, r1 = R0 + (R1 - R0) * (k + 1) / ROWS, h = 0.5 + k * 0.46;
    for (let i = 0; i < n; i++) {
      const aisle = i % 5 === 0, seats = aisle ? M.trim : M.green;
      const a = from + (to - from) * ((i + 0.5) / n), out = [Math.cos(a), 0, Math.sin(a)];
      site.face(M.trim, [p(i, r0, h - 0.5), p(i + 1, r0, h - 0.5), p(i + 1, r0, h), p(i, r0, h)], out.map((v) => -v));
      site.face(M.trim, [p(i, r0, h), p(i + 1, r0, h), p(i + 1, r1, h), p(i, r1, h)], [0, 1, 0]);
      if (!aisle) {
        site.face(seats, [p(i, r0 + 0.5, h + 0.42), p(i + 1, r0 + 0.5, h + 0.42), p(i + 1, r0 + 1, h + 0.42), p(i, r0 + 1, h + 0.42)], [0, 1, 0]);
        site.face(seats, [p(i, r0 + 0.5, h), p(i + 1, r0 + 0.5, h), p(i + 1, r0 + 0.5, h + 0.42), p(i, r0 + 0.5, h + 0.42)], out.map((v) => -v));
        site.face(seats, [p(i, r0 + 1, h + 0.42), p(i + 1, r0 + 1, h + 0.42), p(i + 1, r0 + 1.05, h + 0.85), p(i, r0 + 1.05, h + 0.85)], out.map((v) => -v));
      }
    }
  }
  const top = 0.5 + ROWS * 0.46;
  for (let i = 0; i < n; i++) {
    const a = from + (to - from) * ((i + 0.5) / n), out = [Math.cos(a), 0, Math.sin(a)];
    site.face(M.timber, [p(i, R1, -1.5), p(i + 1, R1, -1.5), p(i + 1, R1, top + 1.2), p(i, R1, top + 1.2)], out);
    site.face(M.timber, [p(i, R1 - 0.1, top - 0.5), p(i + 1, R1 - 0.1, top - 0.5), p(i + 1, R1 - 0.1, top + 1.2), p(i, R1 - 0.1, top + 1.2)], out.map((v) => -v));
    const mid = (R0 + R1) / 2;
    site.block(Math.cos(a) * mid, Math.sin(a) * mid, R1 - R0, mid * (to - from) / n * 1.25, -1.5, top, -a);
  }
  for (const [i, s] of [[0, -1], [n, 1]]) {
    const a = i ? to : from, out = [-Math.sin(a) * s, 0, Math.cos(a) * s];
    site.face(M.timber, [p(i, R0, -1.5), p(i, R1, -1.5), p(i, R1, top + 1.2), p(i, R0, 0.6)], out);
    site.face(M.timber, [p(i, R0, -1.5), p(i, R1, -1.5), p(i, R1, top + 1.2), p(i, R0, 0.6)], out.map((v) => -v));
  }
  site.lathe(M.planks, 0, 0, 0, [[11, -1], [11, 0.75], [0, 0.75]], 24);
  site.post(0, 0, 9, -1, 0.75);
  // Light towers over the seats
  for (const a of [from + 0.06, from + 0.75, from + 1.4, to - 0.06]) {
    const [tx, tz] = [Math.cos(a) * (R1 + 1.2), Math.sin(a) * (R1 + 1.2)];
    site.box(M.iron, tx, -1, tz, 0.5, 15, 0.5);
    site.box(M.iron, tx, 13.4, tz, 3.2, 0.5, 0.5, -a + Math.PI / 2);
    site.post(tx, tz, 0.4, -1, 14);
  }
}

/** The Imagine mosaic in Strawberry Fields */
function buildImagine(make, M) {
  const { x, z } = PARK.statues.find((s) => s.name.includes('Imagine'));
  const slope = { x: 0, z: 0 }, y = parkTerrainHeight(x, z, slope);
  const site = make(x, y + 0.05, z);
  const N = 32, at = (i, r) => {
    const a = (i / N) * Math.PI * 2, px = Math.cos(a) * r, pz = Math.sin(a) * r;
    return [px, px * slope.x + pz * slope.z, pz];
  };
  for (let i = 0; i < N; i++) {
    const [r0, r1] = [0.62, 1.9];
    site.face(i % 2 ? M.dark : M.marble, [at(i, r0), at(i, r1), at(i + 1, r1), at(i + 1, r0)], [0, 1, 0]);
    site.face(M.marble, [at(i, r1), at(i, 2.05), at(i + 1, 2.05), at(i + 1, r1)], [0, 1, 0]);
    site.face(M.dark, [at(i, 2.05), at(i, 2.35), at(i + 1, 2.35), at(i + 1, 2.05)], [0, 1, 0]);
    site.face(M.marble, [at(i, 0), at(i, r0), at(i + 1, r0)], [0, 1, 0]);
  }
}

/** The bronzes: writers on their pedestals along the Literary Walk, soldiers, explorers & the animals children climb on */
function buildStatues(make, M) {
  const LOW = { 'Alice in Wonderland': 3.4, Balto: 1.5, 'Group of Bears': 1.3, 'Hans Christian Andersen': 1.9 };
  const RIDER = new Set(['José Martí', 'King Jagiello Monument']);
  for (const { name, x, z } of PARK.statues) {
    if (name.includes('Imagine') || name.includes('Fountain')) continue;
    const y = parkGroundHeight(x, z);
    if (y === null) continue;
    const site = make(x, y, z, facing(x, z));
    if (name === 'Alice in Wonderland') {
      // Alice on her mushroom among the Mad Hatter, the March Hare & the smaller caps
      site.lathe(M.trim, 0, 0, 0, [[4.2, -0.5], [4.2, 0.1], [0, 0.1]], 20);
      for (const [mx, mz, r, h] of [[0, 0, 1.25, 1.35], [-1.9, 0.5, 0.75, 0.75], [1.8, 0.8, 0.6, 0.6], [0.6, 1.9, 0.45, 0.4]]) {
        site.lathe(M.bronze, mx, 0, mz, [[0.28, 0], [0.24, h - 0.2], [r, h - 0.12], [r * 0.9, h + 0.08], [0, h + 0.2]], 14);
      }
      figure(site, M.bronze, 0, 1.45, 0, 1.7);
      figure(site, M.bronze, -2.4, 0.1, -0.7, 2.0);
      figure(site, M.bronze, 2.3, 0.1, -0.7, 1.9);
      site.post(0, 0, 2.4, 0, 3);
    } else if (LOW[name]) {
      site.lathe(M.schist, 0, 0, 0, [[1.9, -0.6], [1.7, 0.5], [1.1, 1.0], [0, 1.1]], 7);
      site.box(M.bronze, 0, 1.45, 0, 1.3, 0.5, 0.42);
      for (const lx of [-0.5, 0.5]) site.box(M.bronze, lx, 1.0, 0, 0.16, 0.5, 0.36);
      site.box(M.bronze, 0.78, 1.75, 0, 0.45, 0.4, 0.3);
      site.post(0, 0, 1.6, 0, 1.9);
    } else if (RIDER.has(name)) {
      pedestal(site, M.granite, 0, 0, 2.6, 3.4);
      horseman(site, M.bronze, 3.4);
    } else {
      const base = name === 'The Pilgrim' || name.includes('Memorial') || name === 'Alexander von Humboldt' ? 2.6 : 2.2;
      pedestal(site, M.granite, 0, 0, 1.35, base);
      figure(site, M.bronze, 0, base, 0, 2.6);
    }
  }
}

/** A horse at a walk with its rider, along x, on something y high */
function horseman(site, material, y, k = 1.25) {
  site.lathe(material, 0, y, 0, [[0.01, 1.0 * k], [0.36 * k, 1.05 * k], [0.4 * k, 1.35 * k], [0.3 * k, 1.62 * k], [0, 1.66 * k]], 10);
  site.box(material, 0, y + 1.08 * k, 0, 1.75 * k, 0.55 * k, 0.5 * k);
  for (const [lx, lz] of [[-0.7, -0.15], [-0.6, 0.15], [0.62, -0.15], [0.78, 0.15]]) site.box(material, lx * k, y, lz * k, 0.17 * k, 1.15 * k, 0.17 * k);
  site.box(material, 0.88 * k, y + 1.35 * k, 0, 0.42 * k, 0.85 * k, 0.28 * k);
  site.box(material, 1.12 * k, y + 1.95 * k, 0, 0.68 * k, 0.28 * k, 0.24 * k);
  site.box(material, -0.95 * k, y + 0.7 * k, 0, 0.16 * k, 0.85 * k, 0.14 * k);
  figure(site, material, 0, y + 1.3 * k, 0, 1.55 * k);
}

/** Towards the nearest path, for a statue at (x, z) */
function facing(x, z) {
  let best = Infinity, yaw = 0;
  for (const way of PARK.ways) {
    for (const p of way.pts) {
      const d = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (d < best) [best, yaw] = [d, Math.atan2(p.x - x, p.z - z)];
    }
  }
  return yaw;
}

function buildFountains(make, M) {
  for (const { name, x, z } of PARK.fountains) {
    if (name === 'Bethesda Fountain') continue;
    const y = parkGroundHeight(x, z);
    if (y === null || (x > -25 && z < -3190 && z > -3280)) continue; // (the Met's are part of its plaza)
    const site = make(x, y, z);
    const r = name === 'Untermyer Fountain' ? 4 : name === 'Cherry Hill Fountain' ? 4.6 : name === 'Center Fountain' ? 7 : 2.4;
    basin(site, { stone: M.granite, water: M.water }, 0, 0, r, 0.55, 24);
    if (name === 'Untermyer Fountain') {
      // Three dancing maidens, hand in hand
      for (let i = 0; i < 3; i++) figure(site, M.bronze, Math.cos(i * 2.1) * 0.75, 0.5, Math.sin(i * 2.1) * 0.75, 1.6);
    } else if (name === 'Cherry Hill Fountain') {
      site.lathe(M.bronze, 0, 0, 0, [[0.9, 0], [0.5, 0.9], [0.45, 1.9], [1.5, 2.2], [0.3, 2.4], [0.16, 4.2], [0.3, 4.4], [0, 5]], 12);
    }
    site.lathe(M.foam, 0, 0.3, 0, [[0.16, 0], [0.09, r * 0.28], [0, r * 0.4]], 7);
  }
}

/** Columbus Circle: the 23 m column in its ring of fountains, and the Maine Monument at the park's Merchants' Gate */
function buildColumbusCircle(make, M, { x, z }) {
  const site = make(x, 0.22, z);
  // Bench & planting rings round three fountains
  site.lathe(M.trim, 0, 0, 0, [[20, -0.2], [20, 0.12], [0, 0.12]], 48);
  for (let i = 0; i < 3; i++) {
    const a0 = i * 2.094 + 0.25, a1 = a0 + 1.6, n = 10;
    for (let k = 0; k < n; k++) {
      const u = a0 + (a1 - a0) * k / n, v = a0 + (a1 - a0) * (k + 1) / n, p = (a, r, y) => [Math.cos(a) * r, y, Math.sin(a) * r];
      site.face(M.water, [p(u, 11.5, 0.5), p(v, 11.5, 0.5), p(v, 15.5, 0.5), p(u, 15.5, 0.5)], [0, 1, 0]);
      const m = (u + v) / 2, out = [Math.cos(m), 0, Math.sin(m)];
      for (const [r, h, s] of [[11.2, 0.72, -1], [15.8, 0.72, 1]]) {
        site.face(M.granite, [p(u, r, 0), p(v, r, 0), p(v, r, h), p(u, r, h)], out.map((o) => o * s));
        site.face(M.granite, [p(u, r, h), p(v, r, h), p(v, r - s * 0.35, h), p(u, r - s * 0.35, h)], [0, 1, 0]);
        site.face(M.granite, [p(u, r - s * 0.35, 0.4), p(v, r - s * 0.35, 0.4), p(v, r - s * 0.35, h), p(u, r - s * 0.35, h)], out.map((o) => -o * s));
      }
      site.lathe(M.foam, ...p(m, 13.5, 0.45), [[0.1, 0], [0.05, 1.1], [0, 1.6]], 5);
      site.block(Math.cos(m) * 13.5, Math.sin(m) * 13.5, 4.9, 2.4, -0.2, 0.72, -m);
    }
  }
  for (let i = 0; i < 4; i++) site.box(M.granite, 0, i * 0.3, 0, 7.4 - i * 0.8, 0.32, 7.4 - i * 0.8);
  site.box(M.granite, 0, 1.2, 0, 3.3, 3.4, 3.3);
  site.box(M.marble, 0, 4.6, 0, 3.8, 0.4, 3.8);
  figure(site, M.marble, 0, 1.2, 2.3, 2.3); // the winged Genius of Discovery
  site.lathe(M.granite, 0, 0, 0, [[1.25, 5.0], [1.25, 5.5], [0.95, 5.75], [0.92, 10], [0.76, 18.6], [1.05, 18.9], [1.15, 19.3], [0, 19.35]], 18);
  for (const h of [8.2, 11.4, 14.6]) for (const s of [-1, 1]) { // prows of the Niña, Pinta & Santa María
    site.box(M.bronze, s * 1.15, h, 0, 1.1, 0.36, 0.34);
    site.box(M.bronze, s * 1.6, h + 0.1, 0, 0.5, 0.22, 0.2);
  }
  site.box(M.marble, 0, 19.3, 0, 1.0, 0.45, 1.0);
  figure(site, M.marble, 0, 19.75, 0, 3.4);
  site.block(0, 0, 7.4, 7.4, -0.2, 1.2);
  site.block(0, 0, 3.6, 3.6, 0, 23, 0);

  const maine = make(-821, parkGroundHeight(-821, -1440) ?? 0.22, -1440, Math.atan2(x + 821, z + 1440));
  for (let i = 0; i < 3; i++) maine.box(M.limestone, 0, -0.5 + i * 0.35, 0, 13 - i * 1.6, 0.86, 9 - i * 1.4);
  maine.box(M.limestone, 0, 0.9, 0, 4.6, 9.6, 3.4);
  maine.box(M.limestone, 0, 10.5, 0, 5.4, 0.7, 4.2);
  maine.box(M.limestone, 0, 11.2, 0, 3.4, 1.1, 2.6);
  figure(maine, M.gilt, 0, 12.6, 0, 3.8); // Columbia Triumphant, in her sea chariot drawn by three hippocampi
  maine.box(M.gilt, 0, 12.3, 0, 2.2, 0.6, 1.5);
  for (const hx of [-0.9, 0, 0.9]) {
    maine.box(M.gilt, hx, 12.3, 1.5, 0.4, 0.65, 1.7);
    maine.box(M.gilt, hx, 12.8, 2.3, 0.32, 0.95, 0.4);
  }
  maine.box(M.bronze, 0, 0.6, 3.6, 3.4, 0.9, 1.9);
  for (const fx of [-3.6, -1.2, 1.2, 3.6]) figure(maine, M.limestone, fx, 1.2, 2.6, 2.7);
  maine.block(0, 0, 13, 9, -0.6, 1.1);
  maine.block(0, 0, 4.6, 3.4, 0, 14);
}

/** The zoo's arcade around the sea lions' pool (64th Street): brick piers under a flat trellis roof, along its surveyed outline */
function buildZooArcade(make, M) {
  const outline = [[-146, -1772], [-143, -1774], [-143, -1800], [-135, -1801], [-128, -1808], [-128, -1816], [-77, -1816], [-76, -1797], [-82, -1796],
    [-83, -1811], [-122, -1810], [-122, -1805], [-134, -1794], [-138, -1794], [-138, -1774], [-136, -1772], [-135, -1763], [-138, -1761], [-138, -1740],
    [-133, -1740], [-122, -1729], [-122, -1724], [-83, -1725], [-83, -1739], [-77, -1739], [-76, -1718], [-129, -1718], [-129, -1726], [-136, -1733],
    [-143, -1733], [-143, -1761], [-146, -1763]];
  const base = Math.max(...outline.map(([x, z]) => parkTerrainHeight(x, z))), roof = base + 3.5;
  const site = make(0, 0, 0);
  const points = outline.map(([x, z]) => new THREE.Vector2(x, z));
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(points, [])) {
    for (const [y, up] of [[roof, -1], [roof + 0.45, 1]]) site.face(M.cream, [a, b, c].map((i) => [outline[i][0], y, outline[i][1]]), [0, up, 0]);
  }
  const turn = Math.sign(THREE.ShapeUtils.area(points));
  outline.forEach(([x0, z0], i) => {
    const [x1, z1] = outline[(i + 1) % outline.length];
    const length = Math.hypot(x1 - x0, z1 - z0), ux = (x1 - x0) / length, uz = (z1 - z0) / length;
    const nx = -uz * turn, nz = ux * turn; // inward
    site.face(M.cream, [[x0, roof, z0], [x1, roof, z1], [x1, roof + 0.45, z1], [x0, roof + 0.45, z0]], [-nx, 0, -nz]);
    const n = Math.round(length / 4.2);
    for (let k = 0; k < n; k++) {
      const s = ((k + 0.5) / n) * length, x = x0 + ux * s + nx * 0.5, z = z0 + uz * s + nz * 0.5, y = parkTerrainHeight(x, z) - 0.3;
      const yaw = Math.atan2(-uz, ux);
      site.box(M.brick, x, y, z, 0.6, roof - y, 0.6, yaw);
      site.block(x, z, 0.6, 0.6, y, roof, yaw);
    }
  });
  const pool = make(-103, parkTerrainHeight(-103, -1766), -1766);
  basin(pool, { stone: M.granite, water: M.water }, 0, 0, 6.6, 1, 8);
  pool.lathe(M.schist, 0.6, 0, -0.8, [[2.6, 0], [2.3, 1.1], [1.5, 1.5], [1.2, 2.1], [0, 2.3]], 7);
}

/** The Fifth Avenue front of the Metropolitan Museum of Art: Hunt's three arches between paired columns, and the stairs */
function buildMetropolitan(make, M) {
  const site = make(-36, parkTerrainHeight(-24, -3234), -3234, Math.PI / 2); // +z is the avenue
  const W = 44, floor = 3.2, H = 25;
  site.box(M.limestone, 0, -1, 0.9, W, floor + 1, 1.8);
  site.box(M.limestone, 0, floor, 0.4, W, H - floor - 6, 0.9);
  site.block(0, 0.6, W, 1.2, -1, H);
  const arches = [-12, 0, 12];
  for (const x of arches) {
    archedWindow(site, M.dark, x, floor, 0.88, 6, 11.5);
    site.box(M.bronze, x, floor, 0.92, 4.2, 4.4, 0.12);
    site.box(M.limestone, x, floor + 11.7, 0.95, 1.1, 1.3, 0.5);
  }
  for (const c of [-18, -6, 6, 18]) {
    site.box(M.limestone, c, 0, 2.6, 4.4, floor + 1.4, 2.6);
    site.block(c, 2.6, 4.4, 2.6, -1, H);
    for (const s of [-1.1, 1.1]) {
      site.lathe(M.limestone, c + s, floor + 1.4, 2.6, [[0.85, 0], [0.85, 0.35], [0.68, 0.6], [0.58, 11.6], [0.62, 11.7], [0.95, 12.9], [0.95, 13.1]], 14);
    }
    site.box(M.limestone, c, floor + 14.5, 2.3, 4.6, 2.2, 3.2);
    // The blocks of stone over the columns, which were never carved
    site.box(M.limestone, c, floor + 16.7, 2.4, 3.2, 2.6, 2);
  }
  site.box(M.limestone, 0, H - 6, 0.7, W + 1, 2.2, 1.6);
  site.box(M.limestone, 0, H - 3.8, 1, W + 2, 0.6, 2.4);
  site.box(M.limestone, 0, H - 3.2, 0.4, W, 3.2, 1);
  // The stairs, in tiers across the three doors
  const STEPS = 16;
  for (let i = 0; i < STEPS; i++) {
    const h = floor * (1 - i / STEPS);
    site.box(M.granite, 0, -0.6, 4.6 + i * 0.36, 40 + i * 0.25, h + 0.6, 0.36);
  }
  site.box(M.granite, 0, -0.6, 3.1, 40, floor + 0.6, 2.7);
  site.block(0, 4, 40, 3, -1, floor);
}

/** Grand Army Plaza: the Pulitzer Fountain's five basins with Pomona, and General Sherman led by Victory, all gilt */
function buildGrandArmyPlaza(make, M, { x, z }) {
  const site = make(x, 0.24, z);
  site.lathe(M.trim, 0, 0, 0, [[16.5, -0.2], [16.5, 0.1], [0, 0.1]], 32);
  basin(site, { stone: M.limestone, water: M.water }, 0, 0, 10.7, 0.8, 36);
  const TIERS = [[4.6, 1.5], [3.5, 2.5], [2.6, 3.4], [1.8, 4.2]];
  let below = 0;
  for (const [r, h] of TIERS) {
    site.lathe(M.limestone, 0, 0, 0, [[r * 0.55, below], [r * 0.5, h - 0.45], [r, h - 0.12], [r + 0.08, h + 0.08], [r - 0.16, h + 0.08], [r - 0.22, h - 0.02]], 28);
    site.lathe(M.water, 0, 0, 0, [[r - 0.2, h], [0, h]], 28);
    site.lathe(M.foam, 0, 0, 0, [[r + 0.14, below + 0.12], [r + 0.1, h]], 28);
    below = h;
  }
  site.lathe(M.limestone, 0, 0, 0, [[0.7, 4.1], [0.5, 5.2], [0.75, 5.4], [0, 5.45]], 14);
  figure(site, M.bronze, 0, 5.4, 0, 2.1);
  site.post(0, 0, 4.6, 0, 6);

  const sherman = make(-32, 0.24, -1412, -Math.PI / 2); // riding south
  sherman.box(M.pink, 0, -0.2, 0, 9, 0.75, 5.6);
  sherman.box(M.pink, 0, 0.55, 0, 7.6, 0.4, 4.2);
  sherman.box(M.pink, 0, 0.95, 0, 5.8, 1.9, 2.5);
  sherman.box(M.pink, 0, 2.85, 0, 6.3, 0.35, 2.9);
  horseman(sherman, M.gilt, 3.2, 1.75);
  figure(sherman, M.gilt, 2.6, 3.2, 0.5, 2.9);
  sherman.block(0, 0, 9, 5.6, -0.2, 0.55);
  sherman.block(0, 0, 6.2, 2.8, 0, 6.5);
}

/**
 * Builds them into `group`. materials: as for buildCentralPark (central-park.js); circles: { columbus, pulitzer }, the sites
 * of Columbus Circle & the Pulitzer Fountain { x, z }.
 */
function buildParkLandmarks({ group, colliders, materials, circles }) {
  const plain = (color, roughness = 0.8, metalness = 0) => new THREE.MeshStandardNodeMaterial({ color, roughness, metalness });
  const M = {
    ...materials,
    sandstone: createWeatheredStoneMaterial(0xb39a74), limestone: createWeatheredStoneMaterial(0xcdc3ac), granite: createWeatheredStoneMaterial(0x9b9891),
    pink: createWeatheredStoneMaterial(0xb18c78), marble: createWeatheredStoneMaterial(0xdcd8cd, { roughness: 0.55 }), schist: createWeatheredStoneMaterial(0x63625e),
    slate: createWeatheredStoneMaterial(0x4b5257), brick: createWeatheredStoneMaterial(0x9a4a38), dark: plain(0x16181a, 0.6), red: plain(0x8c2a22, 0.6),
    green: plain(0x35553c, 0.75), foam: plain(0xdfe8ec, 0.35), bronze: plain(0x4d6152, 0.5, 0.55), gold: plain(0xd2a03a, 0.4, 0.5), gilt: plain(0xffc938, 0.25, 0.8)
  };
  const mesher = new Mesher();
  const make = (x, y, z, yaw = 0) => new Site(mesher, colliders, x, y, z, yaw);
  buildBethesda(make, M);
  buildBelvedere(make, M);
  buildObelisk(make, M);
  buildCarousel(make, M);
  buildDairy(make, M);
  buildBandshell(make, M);
  buildDelacorte(make, M);
  buildImagine(make, M);
  buildStatues(make, M);
  buildFountains(make, M);
  buildZooArcade(make, M);
  buildMetropolitan(make, M);
  buildColumbusCircle(make, M, circles.columbus);
  buildGrandArmyPlaza(make, M, circles.pulitzer);
  mesher.build(group, 'CentralParkLandmarks', { shadowless: [M.water, M.foam], cell: 700 });
}

export { buildParkLandmarks, PARK_MODELS };
