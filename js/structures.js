// js/structures.js — the roads that leave street level: the Coastal Road's twin tunnels under Girgaon & Malabar Hill
// with their open approach cuttings, the Sea Link & the expressway viaducts, flyovers, creek bridges and the decks
// that carry the Coastal Road over reclaimed land. Built from GEO.structures (tools/build-mumbai-geodata.mjs), whose
// heights come from OpenStreetMap's layer / bridge / tunnel tags with ramps graded between.
//
// Also answers, for the player's vehicles, the height of the road under them (the level nearest to where they
// are, so a car above a tunnel stays on the street and one inside stays in the tunnel) and whether a move would take
// them through a tunnel wall, over a parapet or into a cutting from the street.
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GEO } from './mumbai-geodata.js';
import { createRoadSurfaceMaterial } from './tsl-materials.js';

const DECK = 0; // at street level / just above the water
const RAISED = 1; // on piers
const CUT = 2; // open cutting below street level
const TUNNEL = 3; // covered
const DECK_DEPTH = 1.5; // viaduct deck thickness below the road
const TUNNEL_H = 6.4; // roadway to ceiling
const PARAPET_H = 0.95;
const CELL = 48;

// Sea Link cable-stayed spans: the Bandra channel's 128 m inverted-Y tower and the Worli channel's smaller one, as
// fractions along the bridge (approximate positions)
const SEA_LINK_PYLONS = [
  { at: 0.66, height: 128, spanHalf: 250 },
  { at: 0.2, height: 62, spanHalf: 75 }
];

function parse() {
  return (GEO.structures || []).map((rec) => {
    let [name, w, lanes, dir, express, flat3, kinds] = rec;
    const pts = [];
    for (let k = 0; k < flat3.length; k += 3) pts.push({ x: flat3[k], z: flat3[k + 1], y: flat3[k + 2] });
    kinds = kinds.slice();
    // mapping glitches: a short stub that doubles back on itself (a hairpin of a few metres) is dropped, or the
    // road folds over and the car snags on the fold
    for (let k = 1; k + 1 < pts.length; k++) {
      const a = pts[k - 1], b = pts[k], c = pts[k + 1];
      const ux = b.x - a.x, uz = b.z - a.z, vx = c.x - b.x, vz = c.z - b.z;
      const lu = Math.hypot(ux, uz), lv = Math.hypot(vx, vz);
      const cos = (ux * vx + uz * vz) / (lu * lv || 1);
      // (also a short kinked stub at either end, which leaves a gap in the deck where it joins the next road)
      const endStub = (k === 1 && lu < 20) || (k === pts.length - 2 && lv < 20);
      if ((Math.min(lu, lv) < 25 && cos < -0.5) || (endStub && cos < 0.7 && pts.length > 3)) {
        pts.splice(k, 1);
        kinds.splice(lu < lv ? k - 1 : k, 1);
        k = Math.max(0, k - 2);
      }
    }
    if (pts.length * 3 !== flat3.length) { rec[5] = pts.flatMap((p) => [p.x, p.z, p.y]); rec[6] = kinds; } // (shared)
    return { name, w, lanes, dir, express: !!express, pts, kinds };
  });
}

function pointInRing(flat, x, z) {
  let inside = false;
  for (let i = 0, j = flat.length - 2; i < flat.length; j = i, i += 2) {
    const ax = flat[j], az = flat[j + 1], bx = flat[i], bz = flat[i + 1];
    if ((az > z) !== (bz > z) && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside;
}

// Left & right edges of a polyline offset by ±half (mitred, capped at 2.5x): [{ lx, lz, rx, rz, nx, nz }]
function edges(pts, half) {
  const out = [];
  for (let k = 0; k < pts.length; k++) {
    const a = pts[Math.max(0, k - 1)], b = pts[k], c = pts[Math.min(pts.length - 1, k + 1)];
    let d1x = b.x - a.x, d1z = b.z - a.z, d2x = c.x - b.x, d2z = c.z - b.z;
    const l1 = Math.hypot(d1x, d1z) || 1, l2 = Math.hypot(d2x, d2z) || 1;
    d1x /= l1; d1z /= l1; d2x /= l2; d2z /= l2;
    if (k === 0) { d1x = d2x; d1z = d2z; }
    if (k === pts.length - 1) { d2x = d1x; d2z = d1z; }
    // left normal of the direction (x = east, z = south): (dz, -dx)
    let nx = d1z + d2z, nz = -(d1x + d2x);
    const nl = Math.hypot(nx, nz) || 1;
    nx /= nl; nz /= nl;
    const cos = Math.max(0.4, nx * d1z - nz * d1x);
    const s = half / cos;
    out.push({ lx: b.x + nx * s, lz: b.z + nz * s, rx: b.x - nx * s, rz: b.z - nz * s, nx, nz });
  }
  return out;
}

class GeoBuilder {
  constructor() { this.pos = []; this.nor = []; this.idx = []; }
  quad(a, b, c, d, n) {
    // a-b-c-d counter-clockwise seen from the side the normal points to
    const i = this.pos.length / 3;
    for (const p of [a, b, c, d]) { this.pos.push(p[0], p[1], p[2]); this.nor.push(n[0], n[1], n[2]); }
    this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  // A quad between two points on a vertical wall from y0 to y1, facing (nx, nz)
  wall(x0, z0, x1, z1, yb0, yt0, yb1, yt1, nx, nz) {
    const n = [nx, 0, nz];
    // orient so the face points along n
    const cross = (x1 - x0) * nz - (z1 - z0) * nx; // >0: a->b runs clockwise seen from n
    if (cross > 0) this.quad([x0, yb0, z0], [x1, yb1, z1], [x1, yt1, z1], [x0, yt0, z0], n);
    else this.quad([x1, yb1, z1], [x0, yb0, z0], [x0, yt0, z0], [x1, yt1, z1], n);
  }
  geometry() {
    if (!this.idx.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

function buildStructures(scene) {
  const group = new THREE.Group();
  group.name = 'MumbaiStructures';
  const S = parse();
  const cuttings = (GEO.cuttings || []).map((ring) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) { x0 = Math.min(x0, ring[i]); x1 = Math.max(x1, ring[i]); z0 = Math.min(z0, ring[i + 1]); z1 = Math.max(z1, ring[i + 1]); }
    return { ring, x0, x1, z0, z1 };
  });

  // --- Spatial index of every segment -----------------------------------------------------------------------------
  const cells = new Map();
  const key = (ix, iz) => (ix + 4096) * 8192 + (iz + 4096);
  S.forEach((s, si) => {
    for (let k = 0; k + 1 < s.pts.length; k++) {
      const a = s.pts[k], b = s.pts[k + 1], r = s.w / 2 + 2;
      for (let ix = Math.floor((Math.min(a.x, b.x) - r) / CELL); ix <= Math.floor((Math.max(a.x, b.x) + r) / CELL); ix++) {
        for (let iz = Math.floor((Math.min(a.z, b.z) - r) / CELL); iz <= Math.floor((Math.max(a.z, b.z) + r) / CELL); iz++) {
          const kk = key(ix, iz);
          let list = cells.get(kk);
          if (!list) cells.set(kk, (list = []));
          list.push(si, k);
        }
      }
    }
  });
  // Road heights under (x, z): calls fn(y, structure, segment, lateral distance - half width) for each segment there
  function each(x, z, margin, fn) {
    const list = cells.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return;
    for (let i = 0; i < list.length; i += 2) {
      const s = S[list[i]], k = list[i + 1];
      const a = s.pts[k], b = s.pts[k + 1];
      const dx = b.x - a.x, dz = b.z - a.z, L2 = dx * dx + dz * dz || 1e-9;
      let t = ((x - a.x) * dx + (z - a.z) * dz) / L2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = a.x + dx * t - x, ez = a.z + dz * t - z;
      const over = Math.sqrt(ex * ex + ez * ez) - s.w / 2;
      if (over > margin) continue;
      fn(a.y + (b.y - a.y) * t, s, k, over);
    }
  }
  const inCutting = (x, z) => cuttings.some((c) => x > c.x0 && x < c.x1 && z > c.z0 && z < c.z1 && pointInRing(c.ring, x, z));

  // The road level nearest to `y` at (x, z), or null where only the street is (callers use their own street height)
  function heightAt(x, z, y = 0) {
    let best = null, bd = Infinity;
    // at a fork (a ramp peeling off a wider road) the surfaces overlap at nearly the same height: of those within a
    // step of the car, take the one it is most squarely on (the lane it is following), not just the nearest height
    let fork = null, fo = Infinity;
    each(x, z, 0.4, (h, s, k, over) => {
      const d = Math.abs(h - y);
      if (d < bd) { bd = d; best = h; }
      const lat = over + s.w / 2; // distance from its centreline (a wide road must not win just for being wide)
      if (d < 0.6 && lat < fo) { fo = lat; fork = h; }
    });
    if (best === null) return null;
    if (fork !== null) { best = fork; bd = Math.abs(fork - y); }
    // the street wins where it is nearer, except over a cutting's opening, or where the roadway is within a step of
    // the car or just above it (a car can't sit inside a deck: a ramp rising from the street, or a deck it was pushed
    // onto from the side, lifts it up)
    const inside = best > y && best - y < 1.2;
    if (!inCutting(x, z) && bd > 0.5 && !inside && Math.abs(y) < bd) return null;
    return best;
  }
  // Is (x, z) on a structure's roadway at about height y? (decks at street level included)
  function onDeck(x, z, y = 0) {
    let on = false;
    each(x, z, 0.4, (h) => { if (Math.abs(h - y) < 1.6) on = true; });
    return on;
  }
  // Would moving a vehicle at height y to (x, z) take it through a structure's side? (into a cutting from the
  // street, off a deck over its parapet, out through a tunnel wall)
  function blocks(x, z, y) {
    let near = false;
    each(x, z, -0.6, (h) => { if (Math.abs(h - y) < 1.6) near = true; });
    if (near) return false;
    if (Math.abs(y) > 1.2) return true; // raised or sunk, and no roadway at this height here
    return inCutting(x, z);
  }

  // --- Geometry -----------------------------------------------------------------------------------------------------
  const road = new GeoBuilder(); // road surfaces on every structure
  const concrete = new GeoBuilder(); // deck sides & soffits, cutting & parapet walls, piers
  const tile = new GeoBuilder(); // tunnel walls (pale tiles)
  const ceiling = new GeoBuilder();
  const lamps = new GeoBuilder(); // tunnel light strips
  const paint = new GeoBuilder(); // lane lines
  const UP = [0, 1, 0], DOWN = [0, -1, 0];
  const pierAt = [];

  for (const s of S) {
    const P = s.pts;
    if (P.length < 2) continue;
    const half = s.w / 2;
    const E = edges(P, half);
    const Eo = edges(P, half + 0.5); // outer face of the parapets / deck sides
    let run = 0;
    for (let k = 0; k + 1 < P.length; k++) {
      const kind = s.kinds[k];
      const a = P[k], b = P[k + 1], ea = E[k], eb = E[k + 1], oa = Eo[k], ob = Eo[k + 1];
      const lift = kind === DECK ? 0.05 : 0.02;
      const ya = a.y + lift, yb = b.y + lift;
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      // roadway (wound counter-clockwise from above: left a, right a, right b, left b)
      road.quad([ea.rx, ya, ea.rz], [eb.rx, yb, eb.rz], [eb.lx, yb, eb.lz], [ea.lx, ya, ea.lz], UP);
      // lane lines: solid edge lines, dashed between lanes
      const stripe = (off, dashed) => {
        const f0 = 0.5 + off / s.w; // 0 = right edge .. 1 = left edge
        const ax = ea.rx + (ea.lx - ea.rx) * f0, az = ea.rz + (ea.lz - ea.rz) * f0;
        const bx = eb.rx + (eb.lx - eb.rx) * f0, bz = eb.rz + (eb.lz - eb.rz) * f0;
        const ux = (bx - ax) / (len || 1), uz = (bz - az) / (len || 1);
        const nx = -uz * 0.08, nz = ux * 0.08;
        const step = dashed ? 9 : len;
        for (let t = dashed ? (run % 9) : 0; t < len; t += step) {
          const t1 = Math.min(len, t + (dashed ? 3 : len));
          const y0 = ya + ((yb - ya) * t) / len + 0.02, y1 = ya + ((yb - ya) * t1) / len + 0.02;
          paint.quad([ax + ux * t - nx, y0, az + uz * t - nz], [ax + ux * t1 - nx, y1, az + uz * t1 - nz], [ax + ux * t1 + nx, y1, az + uz * t1 + nz], [ax + ux * t + nx, y0, az + uz * t + nz], UP);
        }
      };
      if (len > 0.5 && s.w >= 6) {
        stripe(-half + 0.35, false);
        stripe(half - 0.35, false);
        const n = s.dir !== 0 ? Math.max(1, Math.min(4, s.lanes)) : Math.max(2, Math.min(6, s.lanes));
        for (let i = 1; i < n; i++) stripe(-half + (s.w * i) / n, !(s.dir === 0 && i === n / 2));
      }
      run += len;

      if (kind === RAISED || (kind === DECK && (a.y > 0.3 || b.y > 0.3))) {
        // deck sides & soffit
        const da = ya - DECK_DEPTH, db = yb - DECK_DEPTH;
        concrete.wall(oa.lx, oa.lz, ob.lx, ob.lz, da, ya + PARAPET_H, db, yb + PARAPET_H, ea.nx, ea.nz);
        concrete.wall(oa.rx, oa.rz, ob.rx, ob.rz, da, ya + PARAPET_H, db, yb + PARAPET_H, -ea.nx, -ea.nz);
        concrete.quad([oa.lx, da, oa.lz], [ob.lx, db, ob.lz], [ob.rx, db, ob.rz], [oa.rx, da, oa.rz], DOWN);
        // parapet inner faces
        concrete.wall(ea.lx, ea.lz, eb.lx, eb.lz, ya, ya + PARAPET_H, yb, yb + PARAPET_H, -ea.nx, -ea.nz);
        concrete.wall(ea.rx, ea.rz, eb.rx, eb.rz, ya, ya + PARAPET_H, yb, yb + PARAPET_H, ea.nx, ea.nz);
        // parapet tops
        concrete.quad([ea.lx, ya + PARAPET_H, ea.lz], [eb.lx, yb + PARAPET_H, eb.lz], [ob.lx, yb + PARAPET_H, ob.lz], [oa.lx, ya + PARAPET_H, oa.lz], UP);
        concrete.quad([oa.rx, ya + PARAPET_H, oa.rz], [ob.rx, yb + PARAPET_H, ob.rz], [eb.rx, yb + PARAPET_H, eb.rz], [ea.rx, ya + PARAPET_H, ea.rz], UP);
        // piers every ~32 m where the deck is high enough to need them
        for (let t = 16 - ((run - len) % 32); t < len; t += 32) {
          const y = a.y + ((b.y - a.y) * t) / len;
          if (y > 2.2) pierAt.push({ x: a.x + ((b.x - a.x) * t) / len, z: a.z + ((b.z - a.z) * t) / len, top: y - DECK_DEPTH, w: s.w, ang: Math.atan2(b.x - a.x, b.z - a.z) });
        }
      } else if (kind === DECK && s.express) {
        // low parapets along the expressway at street level (Jersey barriers)
        concrete.wall(ea.lx, ea.lz, eb.lx, eb.lz, ya, ya + 0.85, yb, yb + 0.85, -ea.nx, -ea.nz);
        concrete.wall(ea.rx, ea.rz, eb.rx, eb.rz, ya, ya + 0.85, yb, yb + 0.85, ea.nx, ea.nz);
        concrete.wall(oa.lx, oa.lz, ob.lx, ob.lz, ya - 0.05, ya + 0.85, yb - 0.05, yb + 0.85, ea.nx, ea.nz);
        concrete.wall(oa.rx, oa.rz, ob.rx, ob.rz, ya - 0.05, ya + 0.85, yb - 0.05, yb + 0.85, -ea.nx, -ea.nz);
        concrete.quad([ea.lx, ya + 0.85, ea.lz], [eb.lx, yb + 0.85, eb.lz], [ob.lx, yb + 0.85, ob.lz], [oa.lx, ya + 0.85, oa.lz], UP);
        concrete.quad([oa.rx, ya + 0.85, oa.rz], [ob.rx, yb + 0.85, ob.rz], [eb.rx, yb + 0.85, eb.rz], [ea.rx, ya + 0.85, ea.rz], UP);
      } else if (kind === CUT) {
        // retaining walls from the roadway up to a parapet 1.1 m above the street, and their tops
        const top = 1.1;
        concrete.wall(ea.lx, ea.lz, eb.lx, eb.lz, ya - 0.1, top, yb - 0.1, top, -ea.nx, -ea.nz);
        concrete.wall(ea.rx, ea.rz, eb.rx, eb.rz, ya - 0.1, top, yb - 0.1, top, ea.nx, ea.nz);
        concrete.wall(oa.lx, oa.lz, ob.lx, ob.lz, -0.1, top, -0.1, top, ea.nx, ea.nz);
        concrete.wall(oa.rx, oa.rz, ob.rx, ob.rz, -0.1, top, -0.1, top, -ea.nx, -ea.nz);
        concrete.quad([ea.lx, top, ea.lz], [eb.lx, top, eb.lz], [ob.lx, top, ob.lz], [oa.lx, top, oa.lz], UP);
        concrete.quad([oa.rx, top, oa.rz], [ob.rx, top, ob.rz], [eb.rx, top, eb.rz], [ea.rx, top, ea.rz], UP);
      } else if (kind === TUNNEL) {
        const ca = ya + TUNNEL_H, cb = yb + TUNNEL_H;
        tile.wall(ea.lx, ea.lz, eb.lx, eb.lz, ya - 0.1, ca, yb - 0.1, cb, -ea.nx, -ea.nz);
        tile.wall(ea.rx, ea.rz, eb.rx, eb.rz, ya - 0.1, ca, yb - 0.1, cb, ea.nx, ea.nz);
        ceiling.quad([ea.lx, ca, ea.lz], [eb.lx, cb, eb.lz], [eb.rx, cb, eb.rz], [ea.rx, ca, ea.rz], DOWN);
        // light strips 0.4 m in from each wall, just under the ceiling
        for (const f of [0.08, 0.92]) {
          const ax = ea.rx + (ea.lx - ea.rx) * f, az = ea.rz + (ea.lz - ea.rz) * f;
          const bx = eb.rx + (eb.lx - eb.rx) * f, bz = eb.rz + (eb.lz - eb.rz) * f;
          const ux = (bx - ax) / (len || 1), uz = (bz - az) / (len || 1);
          const nx = -uz * 0.18, nz = ux * 0.18;
          lamps.quad([ax + nx, ca - 0.05, az + nz], [bx + nx, cb - 0.05, bz + nz], [bx - nx, cb - 0.05, bz - nz], [ax - nx, ca - 0.05, az - nz], DOWN);
        }
        // portal headwall where a cutting meets the tunnel: from the ceiling up to the street, facing the cutting
        for (const [side, nb] of [[k, s.kinds[k - 1]], [k + 1, s.kinds[k + 1]]]) {
          if (nb !== CUT) continue;
          const e = E[side], p = P[side];
          const towardCut = side === k ? -1 : 1;
          const d = side === k ? { x: a.x - b.x, z: a.z - b.z } : { x: b.x - a.x, z: b.z - a.z };
          const dl = Math.hypot(d.x, d.z) || 1;
          const ext = 1.4;
          const lx = e.lx + e.nx * ext, lz = e.lz + e.nz * ext, rx = e.rx - e.nx * ext, rz = e.rz - e.nz * ext;
          concrete.wall(lx, lz, rx, rz, p.y + TUNNEL_H, 1.6, p.y + TUNNEL_H, 1.6, d.x / dl, d.z / dl);
          void towardCut;
        }
      }
    }
  }

  // Piers: a pair of columns under wide decks, one under narrow ramps, on a shared box geometry
  const pierGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, -0.5, 0);
  const pierMat = new THREE.MeshStandardNodeMaterial({ color: 0x9c978d, roughness: 0.88 });
  if (pierAt.length) {
    const list = [];
    for (const p of pierAt) {
      const h = p.top + 3; // down below the waterline / into the ground
      const cols = p.w > 11 ? [-p.w * 0.28, p.w * 0.28] : [0];
      for (const o of cols) list.push({ x: p.x + Math.cos(p.ang) * o, z: p.z - Math.sin(p.ang) * o, h, top: p.top, ang: p.ang, s: Math.min(2.2, 1.1 + p.w * 0.05) });
      // the pier cap across the deck
      list.push({ x: p.x, z: p.z, h: 1.0, top: p.top, ang: p.ang + Math.PI / 2, s: p.w * 0.85, thin: true });
    }
    const inst = new THREE.InstancedMesh(pierGeo, pierMat, list.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), pos = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    list.forEach((c, i) => {
      q.setFromAxisAngle(Y, c.ang);
      sc.set(c.thin ? 1.4 : c.s, c.h, c.thin ? c.s : c.s);
      m.compose(pos.set(c.x, c.top, c.z), q, sc);
      inst.setMatrixAt(i, m);
    });
    inst.castShadow = true;
    inst.receiveShadow = true;
    inst.computeBoundingSphere();
    group.add(inst);
  }

  // Sea Link pylons & stay cables
  const pylons = new GeoBuilder();
  const cables = [];
  {
    const link = S.filter((s) => /sea link/i.test(s.name) && !/flyover/i.test(s.name) && s.express);
    // the longest carriageway in each direction
    const byLen = link.map((s) => ({ s, len: s.pts.reduce((a, p, k) => (k ? a + Math.hypot(p.x - s.pts[k - 1].x, p.z - s.pts[k - 1].z) : 0), 0) })).sort((a, b) => b.len - a.len);
    const main = byLen[0];
    if (main && main.len > 1500) {
      const other = byLen.find((o) => o !== main && o.len > 1000);
      const along = (s, f) => {
        const target = f * s.pts.reduce((a, p, k) => (k ? a + Math.hypot(p.x - s.pts[k - 1].x, p.z - s.pts[k - 1].z) : 0), 0);
        let acc = 0;
        for (let k = 1; k < s.pts.length; k++) {
          const a = s.pts[k - 1], b = s.pts[k], L = Math.hypot(b.x - a.x, b.z - a.z);
          if (acc + L >= target) { const t = (target - acc) / L; return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, y: a.y + (b.y - a.y) * t, dx: (b.x - a.x) / L, dz: (b.z - a.z) / L }; }
          acc += L;
        }
        const p = s.pts[s.pts.length - 1];
        return { x: p.x, z: p.z, y: p.y, dx: 1, dz: 0 };
      };
      for (const py of SEA_LINK_PYLONS) {
        const c = along(main.s, py.at);
        // centre between the two carriageways (the nearest point of the other one)
        let cx = c.x, cz = c.z;
        if (other) {
          let best = null, bd = Infinity;
          for (const p of other.s.pts) { const d = Math.hypot(p.x - c.x, p.z - c.z); if (d < bd) { bd = d; best = p; } }
          if (best && bd < 60) { cx = (c.x + best.x) / 2; cz = (c.z + best.z) / 2; }
        }
        const nx = c.dz, nz = -c.dx; // across the bridge
        const spread = Math.max(14, Math.hypot(cx - c.x, cz - c.z) * 2 + main.s.w + 2);
        const deckY = c.y;
        const top = deckY + py.height;
        // inverted Y: two legs from either side of the deck up to a shared upper shaft
        const legTopY = deckY + py.height * 0.55;
        const leg = (sx) => {
          const bx = cx + nx * sx * (spread / 2 + 1.5), bz = cz + nz * sx * (spread / 2 + 1.5);
          const tx = cx, tz = cz;
          const box = new THREE.BoxGeometry(2.6, 1, 3.2).translate(0, 0.5, 0);
          const from = new THREE.Vector3(bx, -3, bz), to = new THREE.Vector3(tx, legTopY, tz);
          const dir = to.clone().sub(from);
          box.scale(1, dir.length(), 1);
          box.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()));
          box.translate(from.x, from.y, from.z);
          return box;
        };
        const shaft = new THREE.BoxGeometry(3.4, top - legTopY, 4.2).translate(cx, (top + legTopY) / 2, cz);
        shaft.rotateY(0);
        const parts = [leg(-1), leg(1), shaft, new THREE.BoxGeometry(spread + 6, 2.2, 3.6).rotateY(Math.atan2(nx, nz) + Math.PI / 2).translate(cx, deckY - 2.6, cz)];
        pylons.extra = (pylons.extra || []).concat(parts);
        // stays: a fan to each carriageway's outer & inner edge, 24 a side, along ±spanHalf
        for (const along2 of [-1, 1]) {
          for (let i = 1; i <= 24; i++) {
            const t = (i / 24) * py.spanHalf;
            const anchorY = top - 4 - (i / 24) * py.height * 0.32;
            for (const sx of [-1, 1]) {
              const dx = cx + c.dx * along2 * t + nx * sx * (spread / 2 - 2), dz = cz + c.dz * along2 * t + nz * sx * (spread / 2 - 2);
              const dy = heightAt(dx, dz, deckY) ?? deckY;
              cables.push([cx, anchorY, cz, dx, dy + 1.2, dz]);
            }
          }
        }
      }
    }
  }

  // --- Meshes -----------------------------------------------------------------------------------------------------
  const roadMat = createRoadSurfaceMaterial();
  const concreteMat = new THREE.MeshStandardNodeMaterial({ color: 0xa7a298, roughness: 0.86 });
  // Tunnel walls: pale tiles lit by the tunnel's own lamps (a faint glow), shut to the sun from either side
  const tileMat = new THREE.MeshStandardNodeMaterial({ color: 0xbdb9ae, roughness: 0.42, emissive: 0x2e2b25 });
  tileMat.shadowSide = THREE.DoubleSide;
  const ceilingMat = new THREE.MeshStandardNodeMaterial({ color: 0x2b2d30, roughness: 0.9 });
  const lampMat = new THREE.MeshBasicNodeMaterial({ color: 0xfff1cf });
  const paintMat = new THREE.MeshStandardNodeMaterial({ color: 0xe9e6dc, roughness: 0.6 });
  const pylonMat = new THREE.MeshStandardNodeMaterial({ color: 0xc9c4b8, roughness: 0.7 });
  const cableMat = new THREE.MeshStandardNodeMaterial({ color: 0xe8e4dc, roughness: 0.35, metalness: 0.4 });
  const add = (b, mat, cast, recv = true) => {
    const g = b.geometry();
    if (!g) return null;
    const m = new THREE.Mesh(g, mat);
    m.castShadow = cast;
    m.receiveShadow = recv;
    group.add(m);
    return m;
  };
  add(road, roadMat, false);
  add(concrete, concreteMat, true);
  add(tile, tileMat, true);
  const ceil = add(ceiling, ceilingMat, true);
  if (ceil) { ceil.material.side = THREE.DoubleSide; ceil.material.shadowSide = THREE.DoubleSide; } // also shades the tunnel from the sun
  add(lamps, lampMat, false, false);
  add(paint, paintMat, false);
  if (pylons.extra && pylons.extra.length) {
    const m = new THREE.Mesh(mergeGeometries(pylons.extra.map((g) => g.toNonIndexed ? g.toNonIndexed() : g), false), pylonMat);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
  }
  if (cables.length) {
    const geos = cables.map(([x0, y0, z0, x1, y1, z1]) => {
      const from = new THREE.Vector3(x0, y0, z0), to = new THREE.Vector3(x1, y1, z1);
      const dir = to.clone().sub(from);
      const g = new THREE.CylinderGeometry(0.09, 0.09, 1, 4, 1, true).translate(0, 0.5, 0);
      g.scale(1, dir.length(), 1);
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()));
      g.translate(x0, y0, z0);
      return g;
    });
    group.add(new THREE.Mesh(mergeGeometries(geos, false), cableMat));
  }
  scene.add(group);

  // Lanes for the expressway traffic (traffic.js createHighwayTraffic): cars hidden near the lane ends, where the
  // expressway runs on past the detailed map or merges into the streets
  const lanes = (GEO.expressLanes || []).map((l) => {
    const pts = [];
    for (let k = 0; k < l.pts.length; k += 3) pts.push(new THREE.Vector3(l.pts[k], l.pts[k + 1] + 0.02, l.pts[k + 2]));
    return { pts, speed: l.speed, name: l.name, hideEnds: 40 };
  }).filter((l) => l.pts.length >= 2);

  return { group, heightAt, onDeck, blocks, inCutting, lanes, structures: S };
}

export { buildStructures };
