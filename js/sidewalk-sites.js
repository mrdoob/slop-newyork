import { mulberry32 } from './random.js';
import { STOREFRONTS } from './tsl-materials.js';
import { box, overlaps } from './subway-entrances.js';
import { BAY, BAGS } from './sidewalk-models.js';

// Where things stand on the sidewalks. Most keep to the strip along the curb, between the trees & lamps, which is how the
// city's rules have it; cafés, grocers & florists keep to the wall of their shop. Whatever is put down leaves AISLE m free
// to walk past it, and stays clear of what stood there before.

const AISLE = 2.2;
const CORNER = 5.5; // m from a corner kept free for the people crossing
const MAX_TURN = Math.cos(Math.PI / 6); // a curb that turns more than this has a corner there
const HIGH = 2.8; // what is higher up doesn't stand on the sidewalk

// How busy a neighbourhood's sidewalks are
const BUSY = {
  midtown: 1, garment: 1, billionaires_row: 0.9, chinatown: 0.9, fidi: 0.85, nomad: 0.8, flatiron: 0.8, soho: 0.8, village: 0.7, little_italy: 0.7, murray_hill: 0.7,
  chelsea: 0.65, turtle_bay: 0.6, east_village: 0.6, hells_kitchen: 0.6, civic_center: 0.6, lower_east_side: 0.5, hudson_yards: 0.5, tribeca: 0.5, west_village: 0.5, uws: 0.5, ues: 0.5
};
const EATERIES = new Set(['CAFE', 'PIZZA', 'THAI', 'BAGELS', 'NOODLES']), GROCERS = new Set(['DELI']), FLORISTS = new Set(['FLOWERS', 'PLANTS']);

// Half sizes on the ground (along the curb or wall, across), and height. `light`: gives way to a car
const SIZES = {
  basket: [0.34, 0.34, 0.82, true], newsbox: [0.24, 0.22, 1.13], mailbox: [0.3, 0.3, 1.27], rack: [0.1, 0.39, 0.85], tub: [0.45, 0.45, 0.95], trough: [0.5, 0.19, 0.9], cart: [1.15, 0.5, 2.5],
  kitchen: [1.3, 0.85, 2.3], kiosk: [0.17, 0.48, 2.9], board: [0.3, 0.32, 0.98, true], produce: [0.78, 0.52, 1, true], flowers: [0.76, 0.38, 0.9, true]
};

const TABLE = 1.75; // m along the wall for a table for two

/** At which end of its front a shop has its door: as storefront() in tsl-materials.js works it out */
function doorOnRight(seed) {
  const fract = (x) => x - Math.floor(x);
  const x = fract((seed + 3) * 0.1031), y = fract(17 * 0.103), z = fract((seed + 3) * 0.0973), w = fract(17 * 0.1099);
  const d = x * (w + 33.33) + y * (z + 33.33) + z * (x + 33.33) + w * (y + 33.33);
  return fract((x + y + 2 * d) * (z + d)) >= 0.5;
}

/** Buckets for finding what is near on the whole island */
class Places {
  constructor(cell = 32) { this.cell = cell; this.cells = new Map(); }

  add(b) {
    const { cell, cells } = this, x1 = Math.floor(b.maxX / cell), z1 = Math.floor(b.maxZ / cell);
    for (let x = Math.floor(b.minX / cell); x <= x1; x++) {
      for (let z = Math.floor(b.minZ / cell); z <= z1; z++) {
        const key = x * 65536 + z, list = cells.get(key);
        if (list) list.push(b); else cells.set(key, [b]);
      }
    }
  }

  hit(b) {
    const { cell, cells } = this, x1 = Math.floor(b.maxX / cell), z1 = Math.floor(b.maxZ / cell);
    for (let x = Math.floor(b.minX / cell); x <= x1; x++) {
      for (let z = Math.floor(b.minZ / cell); z <= z1; z++) {
        const list = cells.get(x * 65536 + z);
        if (list) for (let i = 0; i < list.length; i++) if (overlaps(b, list[i])) return true;
      }
    }
    return false;
  }
}

const toBox = (c) => (c.polygon ? c : c.obb ? box(c.obb.cx, c.obb.cz, c.obb.hx, c.obb.hz, c.obb.cs, c.obb.sn)
  : box((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2, (c.maxX - c.minX) / 2, (c.maxZ - c.minZ) / 2));

function inside({ poly, rect, minX, maxX, minZ, maxZ }, x, z) {
  if (x < minX || x > maxX || z < minZ || z > maxZ) return false;
  let is = !!rect;
  if (!rect) {
    for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) {
      const a = poly[i], b = poly[k];
      if ((a.z > z) !== (b.z > z) && x < a.x + ((b.x - a.x) * (z - a.z)) / (b.z - a.z)) is = !is;
    }
  }
  return is;
}

/** The sides of a block between its corners: { length, at(s) -> { x, z, nx, nz } }, the place on the curb & the way in from it */
function sidesOf({ poly }) {
  let area = 0;
  for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) area += poly[k].x * poly[i].z - poly[i].x * poly[k].z;
  const inward = area > 0 ? 1 : -1;
  const edges = poly.map((a, i) => {
    const b = poly[(i + 1) % poly.length], dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz) || 1e-6;
    return { a, ux: dx / length, uz: dz / length, length };
  });
  const corner = (i) => { const e = edges[i], f = edges[(i + edges.length - 1) % edges.length]; return e.length < 4 || f.length < 4 || e.ux * f.ux + e.uz * f.uz < MAX_TURN; };
  const first = Math.max(0, edges.findIndex((_, i) => corner(i))), sides = [];
  let side = null;
  for (let k = 0; k < edges.length; k++) {
    const i = (first + k) % edges.length, e = edges[i];
    if (!side || corner(i)) sides.push(side = { parts: [], length: 0 });
    side.parts.push({ ...e, from: side.length });
    side.length += e.length;
  }
  for (const s of sides) {
    s.at = (d) => {
      const e = s.parts.findLast((p) => p.from <= d) ?? s.parts[0], t = d - e.from;
      return { x: e.a.x + e.ux * t, z: e.a.z + e.uz * t, nx: -e.uz * inward, nz: e.ux * inward };
    };
    const e = s.parts.reduce((p, q) => (q.length > p.length ? q : p));
    s.avenue = Math.abs(e.uz) > Math.abs(e.ux);
  }
  return sides;
}

/**
 * @param blocks, blockAt - the curb islands (city-config.js)
 * @param standing - what stands on the ground already: colliders & footprints
 * @param details - what hangs on the buildings (building-details.js): { awnings, scaffoldSheds }
 * @param mailboxes - [[x, z], ...]
 * @param plazas - rectangles: squares have furniture of their own
 * @param keepFree - { x, z, r }: where nothing goes
 * @returns sites: { kind, x, z, yaw (of their front, +z), seed, n, ... }, what people on foot keep clear of & what the player bumps into
 */
function placeSidewalkObjects({ blocks, blockAt, standing, details, mailboxes = [], plazas = [], keepFree = [] }) {
  const places = new Places();
  for (const c of standing) if (!c.trafficOnly && (c.minY ?? 0) < HIGH && (c.maxY ?? Infinity) > 0.3) places.add(toBox(c));
  for (const r of plazas) places.add(toBox(r));
  for (const { x, z, r } of keepFree) places.add(box(x, z, r, r));
  const sites = [], footprints = [], colliders = [];

  // Whether all four corners of a box are on a block
  function onBlock(b, block) {
    const ux = b.hx * b.cs, uz = -b.hx * b.sn, vx = b.hz * b.sn, vz = b.hz * b.cs;
    return inside(block, b.x - ux - vx, b.z - uz - vz) && inside(block, b.x + ux - vx, b.z + uz - vz) && inside(block, b.x + ux + vx, b.z + uz + vz) && inside(block, b.x - ux + vx, b.z - uz + vz);
  }

  // Something solid: people walk round it, and the player can't walk or drive through it
  function stand(b, height, { light = false, from = 0, thin = false, walkers = true } = {}) {
    const { minX, maxX, minZ, maxZ } = b, obb = { cx: b.x, cz: b.z, hx: b.hx, hz: b.hz, cs: b.cs, sn: b.sn };
    if (walkers) footprints.push({ minX, maxX, minZ, maxZ, obb, pedestrianOnly: true });
    const collider = { minX, maxX, minZ, maxZ, obb, minY: 0.22 + from, maxY: 0.22 + height, furniture: light ? 'light' : 'solid', thin };
    colliders.push(collider);
    return collider;
  }

  // Puts something [hx, hz] in half down with its middle at (x, z) & its front towards (nx, nz), if it fits & leaves an aisle
  function put(kind, block, x, z, nx, nz, { seed = 0, size = SIZES[kind], aisle = AISLE, gap = 0.2, solid = true, light = size[3], ...more } = {}) {
    const [hx, hz, height] = size;
    const own = box(x, z, hx, hz, nz, nx);
    const front = box(x + nx * (hz + aisle / 2), z + nz * (hz + aisle / 2), hx, aisle / 2, nz, nx);
    if (!onBlock(own, block) || !onBlock(front, block) || places.hit(front)) return null;
    if (places.hit(box(x, z, hx + gap, hz + 0.05, nz, nx))) return null;
    places.add(own);
    const site = { kind, x, z, yaw: Math.atan2(nx, nz), seed, ...more };
    if (solid) site.collider = stand(own, height, { light });
    sites.push(site);
    return site;
  }

  // ---- Sheds: from the wall to short of the curb, or of the trees and lamps along it ----
  for (const { scaffoldSheds } of details) {
    for (const { x, z, w, d, ry } of scaffoldSheds) {
      const nx = Math.cos(ry), nz = -Math.sin(ry), ux = nz, uz = -nx, wx = x - nx * w / 2, wz = z - nz * w / 2;
      const block = blockAt(wx + nx, wz + nz);
      if (!block || block.median || block.park > 0.6) continue;
      let deep = Infinity;
      for (const t of [-0.5, -0.25, 0, 0.25, 0.5]) {
        let out = 1;
        while (out < 6 && inside(block, wx + ux * d * t + nx * out, wz + uz * d * t + nz * out)) out += 0.2;
        deep = Math.min(deep, out);
      }
      const clear = (depth) => !places.hit(box(wx + nx * (depth / 2 + 0.1), wz + nz * (depth / 2 + 0.1), d / 2, depth / 2, nz, nx));
      const depth = [Math.min(deep - 0.6, 4.2), deep - 2, deep - 2.4].find((v) => v >= 1.8 && clear(v));
      if (!depth) continue;
      const n = Math.max(1, Math.round(d / BAY.length)), sz = depth / BAY.depth;
      for (let i = 0; i <= n; i++) {
        for (const out of [0.18 * sz, depth - 0.16 * sz]) {
          const t = (i / n - 0.5) * d, leg = box(wx + ux * t + nx * out, wz + uz * t + nz * out, 0.1, 0.1, nz, nx);
          places.add(leg);
          stand(leg, BAY.clear, { thin: true });
        }
      }
      places.add(box(wx + nx * 0.6, wz + nz * 0.6, d / 2, 0.6, nz, nx)); // (nothing else by the wall)
      stand(box(wx + nx * depth / 2, wz + nz * depth / 2, d / 2, depth / 2, nz, nx), BAY.top, { from: BAY.clear + 0.1, walkers: false });
      sites.push({ kind: 'shed', x: wx, z: wz, yaw: Math.atan2(nx, nz), seed: Math.round(wx * 7 + wz * 13), n, d, sz });
    }
  }

  // ---- Along the curbs ----
  // First what has its place near a corner, then the rest
  const sides = [];
  for (const block of blocks) {
    if (block.median || block.park > 0.6) continue;
    const random = mulberry32(block.id * 7919 + 17), busy = BUSY[block.district] ?? 0.4;
    sidesOf(block).forEach((side) => {
      if (side.length < 14) return;
      const middle = side.at(side.length / 2);
      if (blockAt(middle.x + middle.nx, middle.z + middle.nz) !== block || blockAt(middle.x - middle.nx * 2.5, middle.z - middle.nz * 2.5)) return;
      sides.push({ ...side, block, random, busy });
    });
  }
  const along = (kind, { block, at, random }, s, more = {}) => {
    const size = more.size ?? SIZES[kind], p = at(s), off = (more.off ?? 0.42) + size[1];
    return put(kind, block, p.x + p.nx * off, p.z + p.nz * off, p.nx, p.nz, { seed: Math.floor(random() * 1e6), ...more });
  };

  const avenues = new Map();
  for (const s of sides) if (s.avenue) avenues.get(s.block)?.push(s) ?? avenues.set(s.block, [s]);
  for (const [x, z] of mailboxes) {
    const block = blockAt(x, z), side = avenues.get(block)?.find((s) => Math.abs(s.at(s.length / 2).x - x) < 4);
    if (side) { const p = side.at(0), q = side.at(side.length); along('mailbox', side, side.length * ((z - p.z) / (q.z - p.z || 1))); }
  }
  for (const side of sides) {
    const { length: L, avenue, busy, random } = side;
    for (const end of [0, 1]) {
      const from = (d) => (end ? L - d : d);
      if (random() < (avenue ? 0.85 : 0.4) * (0.5 + busy / 2)) along('basket', side, from(CORNER));
      if (L < 30) continue;
      if (random() < (avenue ? 0.55 : 0.12) * busy) {
        const n = 2 + Math.floor(random() * 4), half = n * 0.26;
        along('newsbox', side, from(CORNER + 1.2 + half), { size: [half, 0.22, 1.13], n });
      }
      if (random() < (avenue ? 0.42 : 0.12) * busy ** 2) {
        const kind = random() < 0.55 ? 'cart' : 'kitchen';
        along(kind, side, from(CORNER + 7 + random() * 4), { lamp: kind === 'kitchen' });
      }
    }
  }

  // ---- By the shops' walls ----
  for (const { awnings } of details) {
    for (const a of awnings) {
      const word = STOREFRONTS[Math.floor(a.namePick * STOREFRONTS.length)].blade, pick = a.seed / 1000;
      const kind = EATERIES.has(word) ? 'cafe' : GROCERS.has(word) ? 'produce' : FLORISTS.has(word) ? 'flowers' : pick < 0.3 ? 'board' : null;
      if (!kind || (!a.lit && kind !== 'cafe')) continue;
      const nx = Math.cos(a.ry), nz = -Math.sin(a.ry), ux = nz, uz = -nx, x = a.x - nx * a.w / 2, z = a.z - nz * a.w / 2;
      const block = blockAt(x + nx, z + nz);
      if (!block || block.median) continue;
      const spot = (what, t, out, more) => put(what, block, x + ux * t + nx * out, z + uz * t + nz * out, nx, nz, { seed: a.seed, ...more });
      // The rest of the shop's front, away from its door
      const door = doorOnRight(a.seed) ? 1 : -1, free = a.d - 1.7;
      const fill = (half) => -door * (a.d / 2 - half);
      if (kind === 'cafe') {
        for (let n = Math.min(3, Math.floor((free - 0.5) / TABLE)); n > 0; n--) {
          const half = (n * TABLE + 0.5) / 2;
          if (spot('tables', fill(half), 0.72, { size: [half, 0.55, 0.9], light: true, n })) break;
        }
      } else if (kind === 'board') spot('board', door * (a.d / 2 - 1.9), 1.15, { print: Math.floor(pick * 997) % 4 });
      else for (let i = 0; i < Math.min(2, Math.floor(free / 1.66)); i++) spot(kind, fill(0.8 + i * 1.66), 0.62, { seed: a.seed + i });
    }
  }

  for (const side of sides) {
    const { length: L, avenue, busy, random } = side;
    if (L < 30) continue;
    if (avenue && random() < 0.55 * busy) along('kiosk', side, L * (0.3 + random() * 0.4), { aisle: 2.6 });
    // Racks, two to five in a row, some with bicycles on them
    for (let s = 14 + random() * 20; s < L - 12; s += 45 + random() * 60) {
      if (random() > 0.35 + busy * 0.35) continue;
      const n = 2 + Math.floor(random() * 4), half = n * 0.45;
      along('rack', side, s + half, { size: [half, 0.9, 1.05], n, off: 0.1, aisle: 1.9 });
    }
    if (avenue && random() < 0.3 * busy) { // tubs, every few metres
      const from = L * (0.2 + random() * 0.3);
      for (let i = 0; i < 5; i++) along('tub', side, from + i * 3.6);
    }
    // Trash, out for collection
    for (let s = CORNER + 4 + random() * 12; s < L - CORNER - 4; s += 8 + random() * (avenue ? 36 : 20)) {
      if (random() > 0.5 + busy * 0.3) continue;
      const n = 2 + Math.floor(random() ** 1.5 * 12), half = 0.5 + n * 0.19;
      along('pile', side, s, { size: [half, 0.5, 0.75], n, half, off: 0.25, aisle: 1.9, light: true });
    }
  }
  return { sites, footprints, colliders };
}

// ---- What a site is made of -----------------------------------------------------------------------------------------------

// sRGB, the likelier more than once
const PAINTS = {
  bag: [0x141517, 0x17181a, 0x1a1a1c, 0x141517, 0x191b1d, 0x8fa0aa, 0xb4bdc0, 0x2a3a5c], newsbox: [0xb3231f, 0x1c4f9a, 0xe0b020, 0x1b7a48, 0xd8d8d2, 0xd9661f, 0x202225],
  bicycle: [0x16181b, 0x8a1f1c, 0x1f4f7a, 0xb9bdbd, 0x2c5a3c, 0xc9a22a, 0x5a6a72], chair: [0x2f5d48, 0x8a1f1c, 0x26323c, 0xb9b3a4], cart: [0x1f56a3, 0xb3261f, 0x1b7a48, 0xc8641e],
  shed: [0x1d4a33, 0x1d4a33, 0x1d4a33, 0x1f5a3c, 0x2a3f6a, 0x8f9490]
};

/** The objects standing at a site: [{ model, x, y, z, yaw, size, sx, sz, paint, print, half (sizes, for when it is knocked over) }] */
function partsOf(site) {
  const { kind, n, seed } = site, random = mulberry32(seed + 1), parts = [];
  const cs = Math.cos(site.yaw), sn = Math.sin(site.yaw);
  const pick = (list) => list[Math.floor(random() * list.length)];
  // u along (+x), v out to the front (+z)
  const add = (model, u = 0, v = 0, more = {}) => parts.push({ model, x: site.x + u * cs + v * sn, y: 0.22 + (more.up ?? 0), z: site.z - u * sn + v * cs, paint: 0xffffff, ...more, yaw: site.yaw + (more.turn ?? 0) });
  const size = SIZES[kind], light = size?.[3] && { half: [size[0], size[2] / 2, size[1]] };
  if (kind === 'pile') {
    const paint = random() < 0.25 ? pick([0x8fa0aa, 0xb4bdc0]) : 0, boxes = random() < 0.35 && n > 2, span = site.half - 0.36, low = Math.min(n, Math.max(boxes ? 4 : 3, Math.ceil(n * 0.65))), lower = [];
    for (let i = 0; i < n; i++) {
      const size = 0.8 + random() * 0.35, half = [0.33 * size, 0.3 * size, 0.33 * size], look = { size, half, turn: random() * 6.28, paint: paint && random() < 0.8 ? paint : pick(PAINTS.bag) };
      if (i < low) {
        const u = low > 1 ? (i / (low - 1)) * 2 * span - span : 0, v = (i % 2 ? 0.15 : -0.15) + (random() - 0.5) * 0.08;
        if (boxes && i === 0) { add('cartons', u, 0, { turn: (random() - 0.5) * 0.5, half: [0.42, 0.28, 0.3] }); continue; }
        lower.push(u);
        add(`bag${i % BAGS}`, u, v, look);
      } else { // on top, between two of them
        const k = (i - low) % Math.max(1, lower.length - 1), u = lower.length > 1 ? (lower[k] + lower[k + 1]) / 2 : lower[0] ?? 0;
        add(`bag${i % BAGS}`, u, (random() - 0.5) * 0.2, { ...look, up: 0.27 + (i - low >= lower.length - 1 ? 0.2 : 0) });
      }
    }
  } else if (kind === 'newsbox') {
    for (let i = 0; i < n; i++) add('newsbox', (i - (n - 1) / 2) * 0.52, (random() - 0.5) * 0.05, { paint: pick(PAINTS.newsbox), print: Math.floor(random() * 4), turn: (random() - 0.5) * 0.08 });
  } else if (kind === 'rack') {
    for (let i = 0; i < n; i++) {
      const u = (i - (n - 1) / 2) * 0.9;
      add('rack', u);
      for (const e of [-1, 1]) if (random() < 0.42) add('bicycle', u + e * 0.13, (random() - 0.5) * 0.2, { turn: (random() < 0.5 ? 0 : Math.PI) + (random() - 0.5) * 0.12, paint: pick(PAINTS.bicycle), size: 0.95 + random() * 0.1 });
    }
  } else if (kind === 'tables') {
    const paint = PAINTS.chair[seed % PAINTS.chair.length];
    for (let i = 0; i < n; i++) {
      const u = (i - (n - 1) / 2) * TABLE;
      add('table', u, 0, { half: [0.34, 0.37, 0.34] });
      for (const e of [-1, 1]) add('chair', u + e * 0.56, (random() - 0.5) * 0.12, { turn: (e > 0 ? 0 : Math.PI) + (random() - 0.5) * 0.4, paint, half: [0.23, 0.43, 0.2] });
    }
    for (const e of [-1, 1]) add('trough', e * ((n * TABLE) / 2 + 0.06), 0, { turn: Math.PI / 2, half: [0.5, 0.45, 0.19] });
  } else if (kind === 'shed') {
    const paint = pick(PAINTS.shed), step = site.d / n;
    for (let i = 0; i < n; i++) add('shed', (i + 0.5) * step - site.d / 2, 0, { paint, sx: step / BAY.length, sz: site.sz });
    for (const e of [-1, 1]) add('shedEnd', (e * site.d) / 2, 0, { paint, sz: site.sz });
  } else {
    const print = site.print ?? (kind === 'cart' ? [0, 1, 0, 3][seed % 4] : kind === 'kitchen' ? [2, 1, 2, 3][seed % 4] : 0);
    add(kind, 0, 0, { print, paint: pick(PAINTS.cart), ...light });
  }
  return parts;
}

export { placeSidewalkObjects, partsOf, sidesOf, AISLE };
