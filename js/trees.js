import * as THREE from 'three/webgpu';
import { createTreeMaterial } from './tsl-materials.js';
import { createTreeImpostors, createImpostorCard } from './tree-impostors.js';
import { polygonBoxOverlaps } from './building-collision.js';
import { mulberry32, hashPos } from './random.js';

// Seeded street and park trees, regrouped by spatial cell and level of detail as the camera moves: two levels of geometry
// near the camera, and beyond them impostors, which show pictures of the first one (tree-impostors.js).
// Bark tubes and leaf cards share a material; atlas mipmaps preserve leaf coverage at a distance.
// Crown normals, occlusion and wind weights are baked into the geometry (see createTreeMaterial).

const V3 = THREE.Vector3;


const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// =====================================================================================================================
// 1. LEAF ATLAS: 2x2 tiles of leaf sprays drawn in metres and fitted to their tile (tileMeters = the card's world size)
//    0 & 3 London plane · 1 honey locust · 2 American elm
//    Texels: r = leaf brightness, g = per-leaf hue jitter, b = twig / stalk mask, a = coverage
//    A second texture has how each half of a leaf's blade tilts: rg = the lean of its normal along the card's right & up
// =====================================================================================================================
const ATLAS_SIZE = 1024;
const TILE = ATLAS_SIZE / 2;
const GUTTER = 8; // px kept clear round every tile, so mip levels don't bleed between tiles
const tileOrigin = (k) => [(k % 2) * TILE, (k >> 1) * TILE];

// Spray primitives in metres (x right, y up from the card's attachment point): twigs (polylines) & leaves
function buildSprays(rng) {
  const R = (a, b) => a + (b - a) * rng();

  // Curving twig from (x, y) at angle a off vertical, len m long, curling by `curl` rad over its length
  const twig = (x, y, a, len, curl, segs = 12) => {
    const pts = [[x, y]];
    let ang = a;
    for (let i = 1; i <= segs; i++) {
      ang += curl / segs + R(-0.035, 0.035);
      const p = pts[i - 1];
      pts.push([p[0] + Math.sin(ang) * len / segs, p[1] + Math.cos(ang) * len / segs]);
    }
    return pts;
  };
  // Point & direction angle at arc fraction t of a polyline
  const at = (pts, t) => {
    const f = Math.min(pts.length - 1.001, t * (pts.length - 1));
    const i = Math.floor(f);
    const k = f - i;
    const a = pts[i];
    const b = pts[i + 1];
    return { p: [lerp(a[0], b[0], k), lerp(a[1], b[1], k)], a: Math.atan2(b[0] - a[0], b[1] - a[1]) };
  };

  const sprays = [];

  // London plane: twigs fanning out, big lobed leaves on long stalks, alternating along them. The leaves of a spray
  // overlap, those underneath in the shade of the others (`layer`, 0 at the back .. 1 in front).
  const plane = () => {
    const twigs = [];
    const leaves = [];
    const n = 5;
    for (let i = 0; i < n; i++) {
      const f = (i + 0.5) / n - 0.5;
      const pts = twig(f * 0.05, 0, f * 1.25 + R(-0.1, 0.1), R(0.66, 0.8) * (1 - Math.abs(f) * 0.4), f * 0.3);
      twigs.push({ type: 'twig', pts, w0: 0.011, w1: 0.004 });
      let side = rng() < 0.5 ? 1 : -1;
      for (let t = R(0.08, 0.14); t < 0.97; t += R(0.07, 0.1)) {
        const { p, a } = at(pts, t);
        side = -side;
        const la = a + side * R(0.5, 1.15);
        const len = R(0.115, 0.175) * (1 - t * 0.2);
        const stalk = len * R(0.3, 0.5);
        const q = [p[0] + Math.sin(la) * stalk, p[1] + Math.cos(la) * stalk];
        const layer = rng();
        leaves.push({ type: 'stalk', a: p, b: q, w: 0.0035, layer });
        leaves.push({ type: 'lobed', p: q, a: la + R(-0.35, 0.35), len, wid: R(0.75, 1), t, layer });
      }
      const tip = at(pts, 1);
      leaves.push({ type: 'lobed', p: tip.p, a: tip.a + R(-0.2, 0.2), len: R(0.09, 0.13), wid: 0.95, t: 1, layer: 1 });
    }
    return [...twigs, ...leaves.sort((a, b) => a.layer - b.layer)];
  };
  sprays.push(plane());

  // Honey locust: slender twigs bearing feathery compound fronds of tiny paired leaflets (lacy, light-dappled)
  {
    const prims = [];
    const n = 5;
    for (let i = 0; i < n; i++) {
      const f = (i + 0.5) / n - 0.5;
      const pts = twig(0, 0, f * 1.1 + R(-0.1, 0.1), R(0.56, 0.68) * (1 - Math.abs(f) * 0.3), f * 0.3);
      prims.push({ type: 'twig', pts, w0: 0.009, w1: 0.004 });
      let side = rng() < 0.5 ? 1 : -1;
      for (let t = R(0.06, 0.12); t <= 1.0; t += R(0.09, 0.125)) {
        const { p, a } = at(pts, Math.min(t, 1));
        side = -side;
        const fa = a + side * R(0.35, 0.9);
        const rachis = twig(p[0], p[1], fa, R(0.2, 0.3), side * R(-0.3, 0.2), 8);
        const layer = rng();
        prims.push({ type: 'stalk', pts: rachis, w: 0.003, layer });
        for (let s = 0.1; s < 0.98; s += 0.075) {
          const r = at(rachis, s);
          for (const sd of [-1, 1]) {
            prims.push({ type: 'oval', p: r.p, a: r.a + sd * R(0.95, 1.35), len: R(0.04, 0.054), wid: 0.46, t: Math.min(1, t + s * 0.3), layer });
          }
        }
        const end = at(rachis, 1);
        prims.push({ type: 'oval', p: end.p, a: end.a, len: 0.036, wid: 0.4, t: 1, layer });
      }
    }
    sprays.push(prims);
  }

  // American elm: zigzag twigs, drooping a little, with two ranks of oval, pointed, lopsided leaves
  {
    const twigs = [];
    const leaves = [];
    const n = 6;
    for (let i = 0; i < n; i++) {
      const f = (i + 0.5) / n - 0.5;
      const pts = twig(f * 0.06, 0, f * 1.5 + R(-0.1, 0.1), R(0.5, 0.76) * (1 - Math.abs(f) * 0.4), f * 0.4, 14);
      twigs.push({ type: 'twig', pts, w0: 0.009, w1: 0.003 });
      let side = rng() < 0.5 ? 1 : -1;
      for (let t = R(0.05, 0.08); t < 0.97; t += R(0.058, 0.08)) {
        const { p, a } = at(pts, t);
        side = -side;
        leaves.push({ type: 'oval', p, a: a + side * R(0.55, 1.15), len: R(0.115, 0.155) * (1 - t * 0.2), wid: 0.62, skew: side * 0.12, t, layer: rng() });
      }
      const tip = at(pts, 1);
      leaves.push({ type: 'oval', p: tip.p, a: tip.a, len: 0.08, wid: 0.5, t: 1, layer: 1 });
    }
    sprays.push([...twigs, ...leaves.sort((a, b) => a.layer - b.layer)]);
  }

  sprays.push(plane());
  return sprays;
}

// Half of a London plane leaf's outline, from the stalk to the tip: along the leaf, and out from its midrib
const LOBED_HALF = [
  [0.02, 0.1], [-0.05, 0.2], [0.04, 0.27], [0.08, 0.42], [0.19, 0.38], [0.27, 0.36], [0.36, 0.47], [0.44, 0.48], [0.62, 0.62],
  [0.6, 0.45], [0.63, 0.36], [0.53, 0.27], [0.5, 0.2], [0.63, 0.2], [0.7, 0.27], [0.76, 0.17], [0.86, 0.12]
];

// Bounding box of a spray (metres), with leaves treated as discs round their centre
function sprayBounds(prims) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const add = (x, y, r = 0) => {
    minX = Math.min(minX, x - r);
    maxX = Math.max(maxX, x + r);
    minY = Math.min(minY, y - r);
    maxY = Math.max(maxY, y + r);
  };
  for (const q of prims) {
    if (q.type === 'twig' || (q.type === 'stalk' && q.pts)) for (const p of q.pts) add(p[0], p[1]);
    else if (q.type === 'stalk') {
      add(q.a[0], q.a[1]);
      add(q.b[0], q.b[1]);
    } else {
      add(q.p[0] + Math.sin(q.a) * q.len * 0.5, q.p[1] + Math.cos(q.a) * q.len * 0.5, q.len * 0.62);
    }
  }
  return { minX, maxX, minY, maxY };
}

function createLeafAtlas() {
  const ctx2d = () => {
    const c = document.createElement('canvas');
    c.width = c.height = ATLAS_SIZE;
    return c.getContext('2d', { willReadFrequently: true });
  };
  const col = ctx2d(); // r leaf brightness, g hue jitter, b twig mask
  const cov = ctx2d(); // coverage
  const tilt = ctx2d(); // rg the lean of the blade
  tilt.fillStyle = 'rgb(128, 128, 0)';
  tilt.fillRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
  // Mean leaf value under the empty texels, so filtering never pulls black (or twig brown) into the leaf edges
  col.fillStyle = 'rgb(170, 128, 0)';
  col.fillRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
  for (const c of [col, cov, tilt]) {
    c.lineCap = 'round';
    c.lineJoin = 'round';
  }
  const rng = mulberry32(20261015);
  const R = (a, b) => a + (b - a) * rng();
  const sprays = buildSprays(rng);
  const tileMeters = [];

  sprays.forEach((prims, k) => {
    // Fit: attachment point at the bottom centre of the tile widest extent to the gutter
    const b = sprayBounds(prims);
    const [ox, oy] = tileOrigin(k);
    const room = TILE - 2 * GUTTER;
    const s = Math.min((room / 2) / Math.max(-b.minX, b.maxX), room / Math.max(b.maxY, 0.01));
    const cx = ox + TILE / 2;
    const by = oy + TILE - GUTTER;
    tileMeters[k] = room / s;
    const X = (p) => cx + p[0] * s;
    const Y = (p) => by - p[1] * s;
    // Point (u along, v across) of a leaf from P at angle a, L long & W wide (canvas space)
    const frame = (P, a, L, W) => {
      const d = [Math.sin(a), -Math.cos(a)];
      const x0 = X(P);
      const y0 = Y(P);
      return (u, v) => [x0 + d[0] * u * L * s - d[1] * v * W * s, y0 + d[1] * u * L * s + d[0] * v * W * s];
    };
    const ovalPath = (c, f, skew = 0) => {
      c.moveTo(...f(0, 0));
      c.bezierCurveTo(...f(0.05, 0.6 + skew), ...f(0.6, 0.62), ...f(1, 0));
      c.bezierCurveTo(...f(0.6, -0.62), ...f(0.05, -0.6 + skew), ...f(0, 0));
    };
    const halfPath = (c, f, skew = 0) => {
      c.moveTo(...f(0, 0));
      c.bezierCurveTo(...f(0.05, 0.6 + skew), ...f(0.6, 0.62), ...f(1, 0));
      c.closePath();
    };
    const lobedPath = (c, f) => {
      c.moveTo(...f(0, 0));
      for (const [u, v] of LOBED_HALF) c.lineTo(...f(u, v));
      c.lineTo(...f(1, 0));
      for (let i = LOBED_HALF.length - 1; i >= 0; i--) c.lineTo(...f(LOBED_HALF[i][0], -LOBED_HALF[i][1]));
      c.closePath();
    };
    const lobedHalf = (c, f) => {
      c.moveTo(...f(0, 0));
      for (const [u, v] of LOBED_HALF) c.lineTo(...f(u, v));
      c.lineTo(...f(1, 0));
      c.closePath();
    };
    // Same path on every canvas: data colour, white coverage & the lean of the normal
    const fill = (path, rgb, lean) => {
      for (const [c, style] of [[col, rgb], [cov, '#fff'], [tilt, lean]]) {
        c.beginPath();
        path(c);
        c.fillStyle = style;
        c.fill();
      }
    };
    const stroke = (pts, w0, w1, rgb) => {
      for (let i = 0; i < pts.length - 1; i++) {
        const w = Math.max(0.8, lerp(w0, w1, i / (pts.length - 1)) * s);
        for (const [c, style] of [[col, rgb], [cov, '#fff'], [tilt, 'rgb(128, 128, 0)']]) {
          c.beginPath();
          c.moveTo(X(pts[i]), Y(pts[i]));
          c.lineTo(X(pts[i + 1]), Y(pts[i + 1]));
          c.lineWidth = w;
          c.strokeStyle = style;
          c.stroke();
        }
      }
    };
    const rgb = (r, g, bl = 0) => `rgb(${Math.min(255, Math.round(r))}, ${Math.round(g)}, ${bl})`;
    const leanStyle = (x, y) => rgb(128 + 127 * Math.max(-1, Math.min(1, x)), 128 + 127 * Math.max(-1, Math.min(1, y)));

    // A blade: folded along its midrib, each half leaning its own way, with a paler midrib and veins
    const leaf = (q, whole, half, veins) => {
      // in the shade of the leaves in front, brighter towards the sunlit outer end of the spray
      const r = 255 * R(0.62, 0.86) * (0.5 + 0.5 * q.layer) * (0.82 + 0.18 * q.t);
      const g = 255 * rng();
      const f = frame(q.p, q.a, q.len, q.len * q.wid);
      const lean = [R(-0.6, 0.6), R(-0.6, 0.6)];
      const fold = R(0.15, 0.4);
      const across = [Math.cos(q.a) * fold, -Math.sin(q.a) * fold];
      fill((c) => whole(c, f), rgb(r, g), leanStyle(lean[0] + across[0], lean[1] + across[1]));
      if (q.len * s < 9) return;
      for (const [c, style] of [[col, rgb(r * 0.9, g)], [tilt, leanStyle(lean[0] - across[0], lean[1] - across[1])]]) {
        c.beginPath();
        half(c, f);
        c.fillStyle = style;
        c.fill();
      }
      col.strokeStyle = rgb(r * 1.18, g, 20);
      for (const [w, ...line] of veins) {
        col.beginPath();
        col.moveTo(...f(line[0], line[1]));
        col.lineTo(...f(line[2], line[3]));
        col.lineWidth = Math.max(0.5, w * q.len * s);
        col.stroke();
      }
    };
    const ovalVeins = [[0.03, 0, 0, 0.92, 0]];
    const lobedVeins = [[0.028, 0, 0, 0.92, 0], [0.02, 0.06, 0, 0.55, 0.5], [0.02, 0.06, 0, 0.55, -0.5], [0.014, 0.04, 0, 0.1, 0.34], [0.014, 0.04, 0, 0.1, -0.34]];

    for (const q of prims) {
      if (q.type === 'twig') stroke(q.pts, q.w0, q.w1, rgb(110, 128, 255));
      else if (q.type === 'stalk') stroke(q.pts || [q.a, q.b], q.w, q.w * 0.7, rgb(150, 140, 90));
      else if (q.type === 'oval') leaf(q, (c, f) => ovalPath(c, f, q.skew || 0), (c, f) => halfPath(c, f, q.skew || 0), ovalVeins);
      else if (q.type === 'lobed') leaf(q, lobedPath, lobedHalf, lobedVeins);
    }
  });

  // Colour data + coverage -> level 0, then a mip chain whose alpha keeps each tile's coverage
  const data = col.getImageData(0, 0, ATLAS_SIZE, ATLAS_SIZE).data;
  const mask = cov.getImageData(0, 0, ATLAS_SIZE, ATLAS_SIZE).data;
  const level0 = new Uint8Array(ATLAS_SIZE * ATLAS_SIZE * 4);
  for (let i = 0; i < level0.length; i += 4) {
    level0[i] = data[i];
    level0[i + 1] = data[i + 1];
    level0[i + 2] = data[i + 2];
    level0[i + 3] = mask[i + 3];
  }
  const tex = new THREE.DataTexture(level0, ATLAS_SIZE, ATLAS_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.mipmaps = coverageMips(level0, ATLAS_SIZE, 2);
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  tex.name = 'TreeLeafAtlas';
  const lean = tilt.getImageData(0, 0, ATLAS_SIZE, ATLAS_SIZE).data;
  const normals = new THREE.DataTexture(new Uint8Array(lean.buffer), ATLAS_SIZE, ATLAS_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  normals.generateMipmaps = true;
  normals.minFilter = THREE.LinearMipmapLinearFilter;
  normals.magFilter = THREE.LinearFilter;
  normals.colorSpace = THREE.NoColorSpace;
  normals.needsUpdate = true;
  normals.name = 'TreeLeafNormals';
  return { texture: tex, normals, tileMeters, outlines: sprays.map((_, k) => tileOutline(mask, k)) };
}

// The smallest symmetric trapezoid round a tile's spray, as half widths at its foot & top and its height, all as shares of the
// tile. The cards are cut to it, so that less of what they draw is empty.
function tileOutline(mask, k) {
  const [ox, oy] = tileOrigin(k);
  const room = TILE - 2 * GUTTER;
  const reach = []; // the furthest covered texel from the middle, by row from the foot up
  for (let row = 0; row < room; row++) {
    const y = oy + TILE - GUTTER - 1 - row;
    let far = 0;
    for (let x = 0; x < TILE; x++) if (mask[(y * ATLAS_SIZE + ox + x) * 4 + 3] > 8) far = Math.max(far, Math.abs(x + 0.5 - TILE / 2) + 2);
    reach.push(far / room);
  }
  const rows = reach.findLastIndex((r) => r > 0) + 1;
  let best = { foot: 0.5, top: 0.5, height: 1 };
  if (rows < 2) return best;
  const height = Math.min(1, (rows + 1) / room);
  let least = Infinity;
  for (let foot = 0.5; foot > 0.02; foot -= 0.02) {
    if (foot < reach[0]) break;
    let top = 0.02;
    for (let row = 1; row < rows; row++) top = Math.max(top, foot + (reach[row] - foot) * rows / row);
    if (top <= 0.5 && foot + top < least) {
      least = foot + top;
      best = { foot, top, height };
    }
  }
  return best;
}

// Box-filtered mip chain whose alpha is rescaled per tile so the share of texels above the alpha-test cutoff stays as
// it is at level 0 (otherwise alpha-tested foliage thins out and vanishes at distance)
function coverageMips(level0, size, tiles, cutoff = 128) {
  const levels = [{ data: level0, width: size, height: size }];
  const target = [];
  const tilePx = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      let n = 0;
      for (let y = ty * tilePx; y < (ty + 1) * tilePx; y++) {
        for (let x = tx * tilePx; x < (tx + 1) * tilePx; x++) if (level0[(y * size + x) * 4 + 3] >= cutoff) n++;
      }
      target.push(n / (tilePx * tilePx));
    }
  }
  const meanTarget = target.reduce((a, b) => a + b, 0) / target.length;
  let src = level0;
  let w = size;
  const hist = new Uint32Array(256);
  while (w > 1) {
    const h = w >> 1;
    const dst = new Uint8Array(h * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < h; x++) {
        const i0 = ((2 * y) * w + 2 * x) * 4;
        const i1 = i0 + w * 4;
        const o = (y * h + x) * 4;
        for (let c = 0; c < 4; c++) dst[o + c] = (src[i0 + c] + src[i0 + 4 + c] + src[i1 + c] + src[i1 + 4 + c] + 2) >> 2;
      }
    }
    const nt = h >= tiles ? tiles : 1;
    const tp = h / nt;
    for (let ty = 0; ty < nt; ty++) {
      for (let tx = 0; tx < nt; tx++) {
        const want = (nt === tiles ? target[ty * tiles + tx] : meanTarget) * tp * tp;
        hist.fill(0);
        for (let y = ty * tp; y < (ty + 1) * tp; y++) for (let x = tx * tp; x < (tx + 1) * tp; x++) hist[dst[(y * h + x) * 4 + 3]]++;
        let acc = 0;
        let aStar = 255;
        for (let a = 255; a >= 1; a--) {
          acc += hist[a];
          if (acc >= want) {
            aStar = a;
            break;
          }
        }
        const scale = cutoff / Math.max(aStar, 1);
        if (Math.abs(scale - 1) < 0.01) continue;
        for (let y = ty * tp; y < (ty + 1) * tp; y++) {
          for (let x = tx * tp; x < (tx + 1) * tp; x++) {
            const i = (y * h + x) * 4 + 3;
            dst[i] = Math.min(255, Math.round(dst[i] * scale));
          }
        }
      }
    }
    levels.push({ data: dst, width: h, height: h });
    src = dst;
    w = h;
  }
  return levels;
}

// =====================================================================================================================
// 2. SPECIES: trunk / leader (radius, top, lean), scaffold limbs (count, heights up the leader, tilt off vertical and
//    length blended from the lowest to the highest limb), branches & twigs (count, span along the parent, angle off it,
//    length as a share of the parent or in metres), bending per metre (up: toward the sky, out: away from the trunk,
//    droop: down, growing toward the tips), leaf cards per twig (scale, droop) and the per-tree foliage tints (sRGB).
//    Scale 1 is a mature park tree; street trees are planted smaller.
// =====================================================================================================================
const SPECIES = [
  { // 0: London plane: tall clear trunk and leader with heavy ascending limbs, a broad rounded crown of big leaves
    name: 'plane', tiles: [0, 3],
    trunk: { r: 0.36, top: 8.6, lean: 0.04, segs: 8 },
    limbs: { n: 9, y: [3.3, 8.1], tilt: [1.12, 0.3], len: [4.7, 2.5], r: 0.55, up: 0.07, out: 0, droop: 0, jitter: 0.12, segs: 6 },
    branches: { n: 6, t: [0.25, 0.98], angle: [0.5, 0.95], len: [0.6, 0.36], up: 0.06, out: 0.02, droop: 0, jitter: 0.14, segs: 4 },
    twigs: { n: 4, t: [0.25, 1.0], angle: [0.6, 1.1], len: [1.05, 0.6], up: 0.02, out: 0, droop: 0.06, jitter: 0.16, segs: 2 },
    cards: { perTwig: 3, scale: [1.2, 1.6], droop: 0.12 },
    tints: [0x4b6630, 0x587237, 0x405a2a]
  },
  { // 1: Honey locust: slim trunk forking into spreading, zigzag limbs, an open layered crown of feathery fronds
    name: 'locust', tiles: [1],
    trunk: { r: 0.24, top: 5.6, lean: 0.07, segs: 7 },
    limbs: { n: 8, y: [2.6, 5.3], tilt: [1.2, 0.35], len: [4.2, 2.9], r: 0.6, up: 0.05, out: 0, droop: 0, jitter: 0.2, segs: 6 },
    branches: { n: 5, t: [0.25, 0.98], angle: [0.55, 1.05], len: [0.58, 0.38], up: 0.03, out: 0.03, droop: 0.02, jitter: 0.18, segs: 4 },
    twigs: { n: 4, t: [0.25, 1.0], angle: [0.55, 1.05], len: [0.95, 0.6], up: 0, out: 0, droop: 0.08, jitter: 0.16, segs: 2 },
    cards: { perTwig: 3, scale: [1.2, 1.6], droop: 0.15 },
    tints: [0x667a34, 0x73863c, 0x5a6f30]
  },
  { // 2: American elm: trunk forking low into upright limbs that arch outward, a tall vase with drooping twigs
    name: 'elm', tiles: [2],
    trunk: { r: 0.34, top: 4.3, lean: 0.03, segs: 6 },
    limbs: { n: 9, y: [2.9, 4.1], tilt: [0.6, 0.08], len: [6.5, 7.0], r: 0.56, up: 0, out: 0.075, droop: 0, jitter: 0.1, segs: 7 },
    branches: { n: 8, t: [0.2, 1.0], angle: [0.5, 1.05], len: [0.44, 0.24], up: 0, out: 0.05, droop: 0.07, jitter: 0.12, segs: 4 },
    twigs: { n: 4, t: [0.2, 1.0], angle: [0.5, 1.2], len: [1.25, 0.8], up: 0, out: 0, droop: 0.16, jitter: 0.16, segs: 2 },
    cards: { perTwig: 3, scale: [1.35, 1.8], droop: 0.35 },
    tints: [0x45602d, 0x516b33, 0x3c5528]
  }
];

// =====================================================================================================================
// 3. SKELETON
// =====================================================================================================================

// Unit vector `angle` off `dir`, turned `azimuth` round it
function deflect(dir, angle, azimuth) {
  const ref = Math.abs(dir.y) < 0.95 ? new V3(0, 1, 0) : new V3(1, 0, 0);
  const u = new V3().crossVectors(dir, ref).normalize();
  const w = new V3().crossVectors(dir, u);
  return dir.clone().multiplyScalar(Math.cos(angle))
    .addScaledVector(u, Math.sin(angle) * Math.cos(azimuth))
    .addScaledVector(w, Math.sin(angle) * Math.sin(azimuth))
    .normalize();
}

// A branch as a polyline from p0 along dir, len metres in segs steps (or at the given length fractions), bending per
// metre toward the sky (up), away from the trunk axis (out) and downward toward its tip (droop), with some wander
function growBranch(p0, dir, len, r0, r1, segs, bend, rng, level, schedule = null) {
  const ts = schedule || Array.from({ length: segs + 1 }, (_, i) => i / segs);
  const pts = [p0.clone()];
  const rad = [r0];
  const d = dir.clone();
  const p = p0.clone();
  const out = new V3();
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i];
    const step = (t - ts[i - 1]) * len;
    out.set(p.x, 0, p.z);
    if (out.lengthSq() > 1e-6) out.normalize();
    d.x += out.x * bend.out * step + (rng() - 0.5) * bend.jitter;
    d.y += (bend.up - bend.droop * t * 2.0) * step + (rng() - 0.5) * bend.jitter * 0.6;
    d.z += out.z * bend.out * step + (rng() - 0.5) * bend.jitter;
    d.normalize();
    p.addScaledVector(d, step);
    pts.push(p.clone());
    rad.push(r0 + (r1 - r0) * Math.pow(t, 0.8));
  }
  return { pts, rad, len, level, ts };
}

// Point, direction & radius at length fraction t of a branch
function along(b, t) {
  const ts = b.ts;
  let i = 0;
  while (i < ts.length - 2 && ts[i + 1] < t) i++;
  const k = Math.min(1, Math.max(0, (t - ts[i]) / (ts[i + 1] - ts[i])));
  return {
    p: b.pts[i].clone().lerp(b.pts[i + 1], k),
    d: b.pts[i + 1].clone().sub(b.pts[i]).normalize(),
    r: lerp(b.rad[i], b.rad[i + 1], k)
  };
}

function growTree(sp, seed) {
  const rng = mulberry32(seed);
  const R = (a, b) => a + (b - a) * rng();
  const branches = [];
  const still = { up: 0, out: 0, droop: 0, jitter: 0.025 };

  // Trunk & leader: leaning a little, flaring at the root (dense rings at the base), tapering to a slim top
  const T = sp.trunk;
  const lean = R(0, Math.PI * 2);
  const trunkDir = new V3(Math.cos(lean) * T.lean, 1, Math.sin(lean) * T.lean).normalize();
  const schedule = [0, 0.03, 0.08];
  for (let i = 1; i <= T.segs; i++) schedule.push(0.08 + (0.92 * i) / T.segs);
  const trunk = growBranch(new V3(0, 0, 0), trunkDir, T.top, T.r, T.r * 0.3, T.segs, still, rng, 0, schedule);
  trunk.rad = trunk.rad.map((r, i) => r * (1 + 0.75 * Math.exp(-(trunk.ts[i] * T.top) / 0.28)));
  branches.push(trunk);

  // Scaffold limbs spiralling up the leader by the golden angle; branches along each limb; twigs along each branch
  const L = sp.limbs;
  const B = sp.branches;
  const W = sp.twigs;
  let az = R(0, Math.PI * 2);
  for (let i = 0; i < L.n; i++) {
    const f = L.n > 1 ? i / (L.n - 1) : 0;
    const y = lerp(L.y[0], L.y[1], f) + R(-0.25, 0.25);
    const base = along(trunk, Math.min(0.98, y / T.top));
    az += 2.39996 + R(-0.35, 0.35);
    const tilt = lerp(L.tilt[0], L.tilt[1], f) + R(-0.08, 0.08);
    const dir = new V3(Math.sin(tilt) * Math.cos(az), Math.cos(tilt), Math.sin(tilt) * Math.sin(az));
    const len = lerp(L.len[0], L.len[1], f) * R(0.84, 1.12);
    const limb = growBranch(base.p, dir, len, base.r * L.r, 0.035, L.segs, L, rng, 1);
    branches.push(limb);

    const nb = B.n + (rng() < 0.5 ? 1 : 0);
    let baz = R(0, Math.PI * 2);
    for (let j = 0; j < nb; j++) {
      const bt = lerp(B.t[0], B.t[1], (j + R(0.15, 0.85)) / nb);
      const a = along(limb, bt);
      baz += 2.39996 + R(-0.4, 0.4);
      const bdir = deflect(a.d, R(B.angle[0], B.angle[1]), baz);
      const outw = new V3(a.p.x, 0, a.p.z).normalize();
      if (bdir.dot(outw) < -0.15) bdir.addScaledVector(outw, 0.7).normalize(); // keep out of the crown core
      const blen = len * lerp(B.len[0], B.len[1], bt) * R(0.85, 1.12);
      const br = growBranch(a.p, bdir, blen, Math.max(0.022, a.r * 0.62), 0.014, B.segs, B, rng, 2);
      br.parentT = bt;
      branches.push(br);

      const nw = W.n + (rng() < 0.4 ? 1 : 0);
      let taz = R(0, Math.PI * 2);
      for (let k = 0; k < nw; k++) {
        const tt = lerp(W.t[0], W.t[1], (k + R(0.2, 0.8)) / nw);
        const ta = along(br, tt);
        taz += 2.39996 + R(-0.5, 0.5);
        const tdir = deflect(ta.d, R(W.angle[0], W.angle[1]), taz);
        const tw = growBranch(ta.p, tdir, lerp(W.len[0], W.len[1], tt) * R(0.8, 1.2), Math.max(0.012, ta.r * 0.7), 0.006, W.segs, W, rng, 3);
        tw.parentT = tt;
        tw.parent = br;
        branches.push(tw);
      }
    }
  }
  return branches;
}

// =====================================================================================================================
// 4. GEOMETRY: bark tubes & leaf cards of one species / variant at one level of detail
// =====================================================================================================================
class TreeGeometryBuilder {
  constructor() {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this.attr = [];
    this.idx = [];
  }

  vertex(p, n, u, v, leaf, ao, sway, rnd) {
    this.pos.push(p.x, p.y, p.z);
    this.nrm.push(n.x, n.y, n.z);
    this.uv.push(u, v);
    this.attr.push(leaf, ao, sway, rnd);
    return this.pos.length / 3 - 1;
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aTree', new THREE.Float32BufferAttribute(this.attr, 4));
    const vCount = this.pos.length / 3;
    g.setIndex(vCount > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// Tapered tube along a branch with parallel-transported rings (every `stride`-th skeleton point); uv in metres
function addTube(gb, b, radial, stride, aoAt, swayAt) {
  const n = b.pts.length;
  const keep = [];
  for (let i = 0; i < n; i += stride) keep.push(i);
  if (keep[keep.length - 1] !== n - 1) keep.push(n - 1);
  const tangent = (i) => {
    const a = b.pts[Math.max(0, i - 1)];
    const c = b.pts[Math.min(n - 1, i + 1)];
    return c.clone().sub(a).normalize();
  };
  let T = tangent(keep[0]);
  let N = Math.abs(T.y) < 0.9 ? new V3(0, 1, 0).cross(T).normalize() : new V3(1, 0, 0).cross(T).normalize();
  const q = new THREE.Quaternion();
  const around = 2 * Math.PI * Math.max(b.rad[0], 0.02);
  let vLen = 0;
  const base = gb.pos.length / 3;
  const dir = new V3();
  const p = new V3();
  keep.forEach((i, ki) => {
    if (ki > 0) {
      const T2 = tangent(i);
      q.setFromUnitVectors(T, T2);
      N.applyQuaternion(q).normalize();
      T = T2;
      vLen += b.pts[i].distanceTo(b.pts[keep[ki - 1]]);
    }
    const Bn = new V3().crossVectors(T, N);
    const t = b.ts[i];
    const ao = aoAt(b.pts[i]);
    const sway = swayAt(b, t);
    for (let j = 0; j <= radial; j++) {
      const ang = (j / radial) * Math.PI * 2;
      dir.copy(N).multiplyScalar(Math.cos(ang)).addScaledVector(Bn, Math.sin(ang));
      p.copy(b.pts[i]).addScaledVector(dir, b.rad[i]);
      gb.vertex(p, dir, (j / radial) * around, vLen, 0, ao, sway, 0);
    }
  });
  // Rings run counter-clockwise round the tangent, so (a, a + 1, c) is counter-clockwise seen from outside: the front
  // faces point out along the normals (the material drops the bark's back faces)
  for (let k = 0; k < keep.length - 1; k++) {
    for (let j = 0; j < radial; j++) {
      const a = base + k * (radial + 1) + j;
      const c = a + radial + 1;
      gb.idx.push(a, a + 1, c, a + 1, c + 1, c);
    }
  }
}

// Leaf card: bottom edge centred on `at`, rising along `up`, facing `face`; uv over atlas tile `tile` (mirrored or not).
// `bent` cards are two strips, folded back along the middle and curving down to the tip, so none is seen as a flat sheet.
function addCard(gb, { at, up, face, size, tile, mirror, random, shade, outline }, bent) {
  const side = new V3().crossVectors(up, face).normalize();
  const nrm = new V3().crossVectors(side, up).normalize();
  const [ox, oy] = tileOrigin(tile);
  let u0 = (ox + GUTTER) / ATLAS_SIZE;
  let u1 = (ox + TILE - GUTTER) / ATLAS_SIZE;
  if (mirror) [u0, u1] = [u1, u0];
  const vTop = (oy + GUTTER) / ATLAS_SIZE;
  const vBot = (oy + TILE - GUTTER) / ATLAS_SIZE;
  const columns = bent ? [-1, 0, 1] : [-1, 1];
  const base = gb.pos.length / 3;
  const p = new V3();
  for (const sy of [0, 1]) {
    for (const column of columns) {
      const sx = column * (sy ? outline.top : outline.foot);
      const height = sy * outline.height;
      p.copy(at).addScaledVector(side, sx * size).addScaledVector(up, height * size);
      if (bent) p.addScaledVector(nrm, (0.09 - Math.abs(sx) * 0.36 + sy * (sx === 0 ? -0.12 : -0.04)) * size);
      const { n, ao } = shade(p, nrm);
      gb.vertex(p, n, lerp(u0, u1, sx + 0.5), lerp(vBot, vTop, height), 1, ao, lerp(0.8, 1.0, sy), random);
    }
  }
  const n = columns.length;
  for (let i = 0; i < n - 1; i++) {
    const a = base + i;
    gb.idx.push(a, a + 1, a + n + 1, a, a + n + 1, a + n);
  }
}

// Crown ellipsoid (from the foliage)
function makeCrown(points) {
  const box = new THREE.Box3().setFromPoints(points);
  const C = box.getCenter(new V3());
  const Rr = box.getSize(new V3()).multiplyScalar(0.5).max(new V3(0.5, 0.5, 0.5));
  const tmp = new V3();
  return {
    C,
    R: Rr,
    // Bark: open below the crown, darker the deeper inside it
    barkAO(p) {
      if (p.y < box.min.y) return 0.9;
      tmp.copy(p).sub(C).divide(Rr);
      return lerp(0.3, 0.75, smooth(0.2, 1.0, tmp.length()));
    }
  };
}

// Sets how the leaves of a crown are lit. A crown is made of clumps, one per branch, with gaps between them: the normals point
// out of the clump as much as out of the crown, and the occlusion is what the leaf cards around leave of the open sky.
function shadeCards(cards, crown) {
  const clumps = new Map();
  for (const c of cards) {
    c.center = c.at.clone().addScaledVector(c.up, c.size * 0.5);
    let clump = clumps.get(c.clump);
    if (!clump) clumps.set(c.clump, (clump = { center: new V3(), n: 0 }));
    clump.center.add(c.center);
    clump.n++;
  }
  for (const clump of clumps.values()) clump.center.multiplyScalar(1 / clump.n);
  const REACH = 3.2;
  const open = new V3();
  const d = new V3();
  const occlusion = cards.map((c) => {
    open.copy(c.center).sub(crown.C).divide(crown.R);
    open.y += 0.7;
    open.normalize();
    let sum = 0;
    for (const o of cards) {
      if (o === c) continue;
      const l2 = d.copy(o.center).sub(c.center).lengthSq();
      if (l2 > REACH * REACH || l2 < 1e-4) continue;
      const facing = d.dot(open) / Math.sqrt(l2);
      if (facing > 0) sum += facing * o.size * o.size / (l2 + 0.6) * (1 - Math.sqrt(l2) / REACH);
    }
    return Math.exp(-0.11 * sum);
  });
  cards.forEach((c, i) => {
    c.open = occlusion[i];
    const { center } = clumps.get(c.clump);
    const shell = new V3();
    const lump = new V3();
    c.shade = (p, face) => {
      shell.copy(p).sub(crown.C).divide(crown.R).normalize();
      lump.copy(p).sub(center);
      lump.y += 0.35;
      lump.normalize();
      const n = shell.multiplyScalar(0.5).addScaledVector(lump, 0.6);
      n.y += 0.12;
      n.addScaledVector(face, face.dot(n) < 0 ? -0.35 : 0.35).normalize();
      return { n, ao: Math.min(1, Math.max(0.06, occlusion[i])) };
    };
  });
}

// Sway weight along the hierarchy: 0 on the trunk (whole-tree bend is height based), rising to 1 at the twig tips
function swayWeight(b, t) {
  switch (b.level) {
    case 0: return 0;
    case 1: return 0.18 * t;
    case 2: return 0.18 + 0.4 * t;
    default: return 0.58 + 0.4 * t;
  }
}

// A crown's leaf cards: along every twig, and at the end of every branch, which fills the gap between its twigs
function placeCards(sp, branches, { tileMeters, outlines }, rng, crown) {
  const R = (a, b) => a + (b - a) * rng();
  const cards = [];
  const outward = (p) => new V3(p.x - crown.C.x, (p.y - crown.C.y) * 0.6, p.z - crown.C.z).normalize();
  const add = (b, t, clump, scale) => {
    const { p, d } = along(b, t);
    const o = outward(p);
    const up = d.clone().multiplyScalar(0.6).addScaledVector(o, 0.35).add(new V3(R(-0.6, 0.6), R(-0.35, 0.35), R(-0.6, 0.6)));
    up.y -= sp.cards.droop;
    up.normalize();
    // Leaves turn to the light, up and out of the crown
    let face = o.clone().multiplyScalar(0.6).add(new V3(R(-0.8, 0.8), 0.45 + R(-0.7, 0.7), R(-0.8, 0.8)));
    face.addScaledVector(up, -face.dot(up));
    if (face.lengthSq() < 1e-4) face = new V3(0, 1, 0).cross(up);
    face.normalize();
    const tile = sp.tiles[Math.floor(rng() * sp.tiles.length)];
    cards.push({ at: p, up, face, size: tileMeters[tile] * scale, tile, outline: outlines[tile], clump, mirror: rng() < 0.5, random: rng() });
  };
  for (const b of branches) {
    if (b.level === 3) {
      const n = sp.cards.perTwig;
      for (let k = 0; k < n; k++) add(b, lerp(0.2, 1.0, (k + R(0.3, 0.9)) / n), b.parent, R(...sp.cards.scale));
    } else if (b.level === 2) add(b, 1, b, R(...sp.cards.scale));
  }
  return cards;
}

// One species / variant: its two levels of geometry. The second has every other card, larger, on the same twigs.
function buildTreeGeometries(speciesIndex, variant, atlas) {
  const sp = SPECIES[speciesIndex];
  const seed = 7919 * (speciesIndex + 1) + 104729 * (variant + 1);
  const branches = growTree(sp, seed);

  const tips = [];
  for (const b of branches) if (b.level === 3) tips.push(b.pts[b.pts.length - 1]);
  const cards = placeCards(sp, branches, atlas, mulberry32(seed ^ 0x5bd1e995), makeCrown(tips));
  const crown = makeCrown(cards.map((c) => c.at.clone().addScaledVector(c.up, c.size * 0.75)));
  shadeCards(cards, crown);
  // The leaves deepest in the crown are dark and behind others from all sides: drawing them costs, and doesn't show
  const visible = (share) => {
    const least = cards.map((c) => c.open).sort((a, b) => a - b)[Math.floor(cards.length * (1 - share))];
    // The outermost first, so that they hide the others before those are shaded
    return cards.filter((c) => c.open >= least).sort((a, b) => b.open - a.open);
  };

  const aoAt = (p) => crown.barkAO(p);
  return [0, 1].map((lod) => {
    const gb = new TreeGeometryBuilder();
    for (const b of branches) {
      if (lod === 0) addTube(gb, b, [9, 6, 4, 3][b.level], [1, 1, 2, 2][b.level], aoAt, swayWeight);
      else if (b.level <= 1) addTube(gb, b, [5, 3][b.level], [3, 3][b.level], aoAt, swayWeight);
    }
    const used = lod === 0 ? visible(0.7) : visible(0.8).filter((_, i) => i % 2 === 0).map((c) => ({ ...c, size: c.size * 1.35 }));
    for (const c of used) addCard(gb, c, lod === 0);
    const g = gb.build();
    g.userData = { species: sp.name, variant, lod, cards: used.length, triangles: gb.idx.length / 3 };
    return g;
  });
}

// =====================================================================================================================
// 5. TREE FIELD: per-tree level of detail, with spatial cells culled separately in the view and shadow passes
// =====================================================================================================================
const TREE_CELL_SIZE = 200;
const LOD_NEAR = 26; // full detail within (m)
const LOD_MID = 75; // fewer, larger cards within; impostors beyond
const LOD_HYSTERESIS = 6;
// Draw distance per tier (0 park & plaza, 1 avenue & esplanade, 2 cross-street); at street level everything beyond
// LOW_CUTOFF is behind the buildings anyway
const MAX_DIST = [3000, 1600, 950];
const LOW_CUTOFF = 1150;

// Placement checks run once, against nearby buildings and bridge structures.
function createTreeClearance(colliders) {
  const cellSize = 64;
  const cells = new Map();
  for (const c of colliders) {
    if (c.open) continue; // parapets & walls that crowns reach over
    for (let x = Math.floor(c.minX / cellSize); x <= Math.floor(c.maxX / cellSize); x++) {
      for (let z = Math.floor(c.minZ / cellSize); z <= Math.floor(c.maxZ / cellSize); z++) {
        const key = `${x},${z}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(c);
      }
    }
  }
  return (bounds) => {
    const { min, max } = bounds;
    for (let x = Math.floor(min.x / cellSize); x <= Math.floor(max.x / cellSize); x++) {
      for (let z = Math.floor(min.z / cellSize); z <= Math.floor(max.z / cellSize); z++) {
        for (const c of cells.get(`${x},${z}`) || []) {
          if (min.y >= c.maxY || max.y <= (c.minY ?? 0)
            || min.x >= c.maxX || max.x <= c.minX || min.z >= c.maxZ || max.z <= c.minZ) continue;
          if (c.polygon && !polygonBoxOverlaps(c.polygon, (min.x + max.x) / 2, (min.z + max.z) / 2,
            (max.x - min.x) / 2, (max.z - min.z) / 2)) continue;
          if (c.obb) {
            const o = c.obb;
            const dx = (min.x + max.x) * 0.5 - o.cx, dz = (min.z + max.z) * 0.5 - o.cz;
            const hx = (max.x - min.x) * 0.5, hz = (max.z - min.z) * 0.5;
            // Also test the building's axes, so its enclosing box doesn't block an angled sidewalk.
            if (Math.abs(dx * o.cs - dz * o.sn) >= o.hx + hx * Math.abs(o.cs) + hz * Math.abs(o.sn)
              || Math.abs(dx * o.sn + dz * o.cs) >= o.hz + hx * Math.abs(o.sn) + hz * Math.abs(o.cs)) continue;
          }
          return false;
        }
      }
    }
    return true;
  };
}

/**
 * Builds the instanced tree field for `sites` ({ x, y, z, scale, species, yaw?, sx?, sz?, tier? }). Call
 * `update(cameraPosition)` from the frame loop to keep each tree's level of detail up to date. Returns
 * { group, material, atlas, sites (accepted placements), update(cameraPosition) }.
 */
function createTreeField(renderer, sites, colliders = []) {
  const group = new THREE.Group();
  group.name = 'Trees';
  const atlas = createLeafAtlas();
  const material = createTreeMaterial(atlas);

  // Geometries: [species][variant][lod]
  const geos = SPECIES.map((_, s) => [0, 1].map((v) => buildTreeGeometries(s, v, atlas)));
  const impostors = createTreeImpostors(renderer, geos.flatMap((variants, species) => variants.map(([geometry]) => ({ geometry, species }))), atlas);
  geos.forEach((variants, s) => variants.forEach((levels, v) => {
    const g = createImpostorCard();
    g.boundingBox = levels[0].boundingBox;
    g.boundingSphere = levels[0].boundingSphere;
    g.userData = { species: SPECIES[s].name, variant: v, lod: 2, cards: 1, triangles: g.index.count / 3, material: impostors[s * 2 + v] };
    levels.push(g);
  }));
  const clearOfBuildings = createTreeClearance(colliders);
  const treeBounds = geos.map((variants) => variants.map((levels) => {
    const bounds = levels[0].boundingBox;
    const height = Math.max(Math.abs(bounds.min.y), Math.abs(bounds.max.y));
    // Maximum wind sway, with clearance for flutter and facade trim.
    const margin = Math.hypot(0.2, 0.06) * Math.hypot(0.86, 0.51) * (height / 11) ** 2 + 0.5;
    return { bounds, margin };
  }));
  const worldBounds = new THREE.Box3();
  const plantedSites = new Set();

  // Allocate for candidate sites; N counts only trees clear of buildings.
  const capacity = sites.length;
  let N = 0;
  const mats = new Float32Array(capacity * 16);
  const data = new Float32Array(capacity * 4);
  const places = new Float32Array(capacity * 4);
  const scales = new Float32Array(capacity * 3);
  const px = new Float32Array(capacity);
  const py = new Float32Array(capacity);
  const pz = new Float32Array(capacity);
  const meshOf = new Int32Array(capacity * 3); // mesh index per level
  const tier = new Uint8Array(capacity);
  const lod = new Uint8Array(capacity).fill(255);

  // Shared geometry types per species, variant and level.
  const types = [];
  const makeType = (geo, name) => {
    const height = Math.max(Math.abs(geo.boundingBox.min.y), Math.abs(geo.boundingBox.max.y));
    // The material adds wind after the instance transform: height-squared lean/rock, plus bob and flutter.
    const windPadding = Math.hypot(0.2, 0.06) * Math.hypot(0.86, 0.51) * (height / 11) ** 2 + 2;
    const type = { geo, name, windPadding, meshes: [] };
    types.push(type);
    return type;
  };
  const meshIndex = SPECIES.map((sp, s) => ({
    l0: [0, 1].map((v) => makeType(geos[s][v][0], `Trees_${sp.name}_v${v}_lod0`)),
    l1: [0, 1].map((v) => makeType(geos[s][v][1], `Trees_${sp.name}_v${v}_lod1`)),
    l2: [0, 1].map((v) => makeType(geos[s][v][2], `Trees_${sp.name}_v${v}_lod2`))
  }));
  const cells = new Map();
  const meshes = [];
  const counts = [];

  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();
  sites.forEach((t) => {
    const sp = Math.min(SPECIES.length - 1, Math.max(0, t.species || 0));
    const r1 = hashPos(t.x, 1.3, t.z);
    const r2 = hashPos(t.z, 7.1, t.x);
    const r3 = hashPos(t.x + t.z, 3.3, 0.7);
    const variant = hashPos(t.x, 5.9, t.z) < 0.5 ? 0 : 1;
    const s = t.scale * (0.9 + r1 * 0.2);
    dummy.position.set(t.x, t.y || 0, t.z);
    dummy.rotation.set(0, t.yaw ?? r2 * Math.PI * 2, 0);
    dummy.scale.set(s * (0.9 + r3 * 0.2) * (t.sx || 1), s * (0.88 + r1 * 0.24), s * (0.9 + r2 * 0.2) * (t.sz || 1));
    dummy.updateMatrix();
    const tree = treeBounds[sp][variant];
    worldBounds.copy(tree.bounds).applyMatrix4(dummy.matrix).expandByScalar(tree.margin);
    if (!clearOfBuildings(worldBounds)) return;
    const i = N++;
    plantedSites.add(t);
    dummy.matrix.toArray(mats, i * 16);
    places.set([dummy.position.x, dummy.position.y, dummy.position.z, dummy.rotation.y], i * 4);
    scales.set([dummy.scale.x, dummy.scale.y, dummy.scale.z], i * 3);
    tint.setHex(SPECIES[sp].tints[Math.floor(r3 * 2.999)]).multiplyScalar(0.82 + r1 * 0.36);
    data.set([tint.r, tint.g, tint.b, sp + r2 * 0.999], i * 4);
    px[i] = t.x;
    py[i] = (t.y || 0) + 6 * s;
    pz[i] = t.z;
    tier[i] = Math.min(2, t.tier || 0);
    const cellX = Math.floor(t.x / TREE_CELL_SIZE);
    const cellZ = Math.floor(t.z / TREE_CELL_SIZE);
    const cellKey = (cellX + 32768) * 65536 + (cellZ + 32768);
    let cell = cells.get(cellKey);
    if (!cell) {
      const label = `${cellX},${cellZ}`;
      const cellGroup = new THREE.Group();
      cellGroup.name = `TreeCell_${label}`;
      cellGroup.visible = false;
      group.add(cellGroup);
      cell = { group: cellGroup, label, trees: [], meshes: new Map() };
      cells.set(cellKey, cell);
    }
    cell.trees.push(i);
    const mi = meshIndex[sp];
    const treeTypes = [mi.l0[variant], mi.l1[variant], mi.l2[variant]];
    for (let l = 0; l < 3; l++) {
      const type = treeTypes[l];
      let index = cell.meshes.get(type);
      if (index === undefined) {
        index = meshes.length;
        meshes.push({ type, cell, name: `${type.name}_${cell.label}`, capacity: 0 });
        cell.meshes.set(type, index);
      }
      meshOf[i * 3 + l] = index;
      meshes[index].capacity++;
    }
  });

  // Finalize per-cell 3D bounding spheres, tier cutoffs, and typed index arrays for cell-hierarchical LOD checks.
  const cellList = Array.from(cells.values(), (cell) => {
    const trees = Int32Array.from(cell.trees);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let maxCutoffAloft = 0;
    let minCutoffAloft = Infinity;
    for (let k = 0; k < trees.length; k++) {
      const i = trees[k];
      const x = px[i], y = py[i], z = pz[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      const td = MAX_DIST[tier[i]];
      if (td > maxCutoffAloft) maxCutoffAloft = td;
      if (td < minCutoffAloft) minCutoffAloft = td;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    let maxR2 = 0;
    for (let k = 0; k < trees.length; k++) {
      const i = trees[k];
      const dx = px[i] - cx, dy = py[i] - cy, dz = pz[i] - cz;
      const r2 = dx * dx + dy * dy + dz * dz;
      if (r2 > maxR2) maxR2 = r2;
    }
    cell.trees = trees;
    cell.meshIndices = Int32Array.from(cell.meshes.values());
    cell.cx = cx;
    cell.cy = cy;
    cell.cz = cz;
    cell.radius = Math.sqrt(maxR2) + 1e-3;
    cell.maxCutoffAloft = maxCutoffAloft;
    cell.maxCutoffLow = Math.min(maxCutoffAloft, LOW_CUTOFF);
    cell.minCutoffAloft = minCutoffAloft;
    cell.minCutoffLow = Math.min(minCutoffAloft, LOW_CUTOFF);
    cell.uniformLod = 255;
    return cell;
  });

  const instanced = meshes.map((m) => {
    const geo = new THREE.BufferGeometry();
    for (const name of Object.keys(m.type.geo.attributes)) geo.setAttribute(name, m.type.geo.attributes[name]);
    geo.setIndex(m.type.geo.index);
    geo.boundingSphere = m.type.geo.boundingSphere;
    geo.boundingBox = m.type.geo.boundingBox;
    const cap = m.capacity;
    // Static usage on purpose: three.js re-uploads a DynamicDrawUsage attribute in every render pass of every frame
    // (both shadow cascades + the scene pass, ~7 MB/frame here). rebuild() uploads just the instances in use, and only
    // when the levels change.
    geo.setAttribute('aTreeData', new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4));
    m.instances = [[geo.attributes.aTreeData, data]];
    const impostor = m.type.geo.userData.material;
    if (impostor) {
      geo.setAttribute('aTreePlace', new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4));
      geo.setAttribute('aTreeScale', new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3));
      m.instances.push([geo.attributes.aTreePlace, places], [geo.attributes.aTreeScale, scales]);
    }
    const mesh = new THREE.InstancedMesh(geo, impostor || material, cap);
    m.instances.push([mesh.instanceMatrix, mats]);
    mesh.name = m.name;
    mesh.count = 0;
    mesh.visible = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    m.cell.group.add(mesh);
    m.type.meshes.push(mesh);
    counts.push(0);
    return mesh;
  });

  // Repack only cells whose trees changed level; the meshes and their buffer capacities stay fixed.
  const dirtyCells = new Set();
  function rebuild() {
    for (const cell of dirtyCells) {
      const mIndices = cell.meshIndices;
      if (cell.uniformLod === 255) {
        for (let m = 0; m < mIndices.length; m++) {
          const mi = mIndices[m];
          counts[mi] = 0;
          const mesh = instanced[mi];
          mesh.count = 0;
          mesh.visible = false;
        }
        cell.group.visible = false;
        continue;
      }
      for (let m = 0; m < mIndices.length; m++) counts[mIndices[m]] = 0;
      const trees = cell.trees;
      for (let k = 0; k < trees.length; k++) {
        const i = trees[k];
        const l = lod[i];
        if (l === 255) continue;
        const mi = meshOf[i * 3 + l];
        const c = counts[mi]++;
        for (const [attr, source] of meshes[mi].instances) {
          const size = attr.itemSize;
          for (let j = 0; j < size; j++) attr.array[c * size + j] = source[i * size + j];
        }
      }
      let visible = false;
      for (let m = 0; m < mIndices.length; m++) {
        const mi = mIndices[m];
        const mesh = instanced[mi];
        const n = counts[mi];
        mesh.count = n;
        mesh.visible = n > 0;
        if (n > 0) {
          visible = true;
          for (const [attr] of meshes[mi].instances) {
            attr.clearUpdateRanges();
            attr.addUpdateRange(0, n * attr.itemSize);
            attr.needsUpdate = true;
          }
          mesh.computeBoundingSphere();
          mesh.boundingSphere.radius += meshes[mi].type.windPadding;
        }
      }
      // Hidden cells avoid traversing all their dormant species/variant/LOD meshes in every render pass.
      cell.group.visible = visible;
    }
    dirtyCells.clear();
  }

  // Squared LOD and hysteresis thresholds eliminate per-tree Math.sqrt and temporary array allocations.
  const NEAR_SQ = LOD_NEAR * LOD_NEAR;
  const NEAR_LO_SQ = (LOD_NEAR - LOD_HYSTERESIS) * (LOD_NEAR - LOD_HYSTERESIS);
  const NEAR_HI_SQ = (LOD_NEAR + LOD_HYSTERESIS) * (LOD_NEAR + LOD_HYSTERESIS);
  const MID_SQ = LOD_MID * LOD_MID;
  const MID_LO_SQ = (LOD_MID - LOD_HYSTERESIS) * (LOD_MID - LOD_HYSTERESIS);
  const MID_HI_SQ = (LOD_MID + LOD_HYSTERESIS) * (LOD_MID + LOD_HYSTERESIS);
  const MAX_DIST_LOW = MAX_DIST.map((d) => Math.min(d, LOW_CUTOFF));
  const MAX_SQ_ALOFT = MAX_DIST.map((d) => d * d);
  const MAX_LO_SQ_ALOFT = MAX_DIST.map((d) => (d - LOD_HYSTERESIS) * (d - LOD_HYSTERESIS));
  const MAX_HI_SQ_ALOFT = MAX_DIST.map((d) => (d + LOD_HYSTERESIS) * (d + LOD_HYSTERESIS));
  const MAX_SQ_LOW = MAX_DIST_LOW.map((d) => d * d);
  const MAX_LO_SQ_LOW = MAX_DIST_LOW.map((d) => (d - LOD_HYSTERESIS) * (d - LOD_HYSTERESIS));
  const MAX_HI_SQ_LOW = MAX_DIST_LOW.map((d) => (d + LOD_HYSTERESIS) * (d + LOD_HYSTERESIS));

  function setCellUniformLod(cell, target) {
    if (cell.uniformLod === target) return false;
    const trees = cell.trees;
    let cellChanged = false;
    for (let k = 0; k < trees.length; k++) {
      const i = trees[k];
      if (lod[i] !== target) {
        lod[i] = target;
        cellChanged = true;
      }
    }
    cell.uniformLod = target;
    if (cellChanged) dirtyCells.add(cell);
    return cellChanged;
  }

  // Cell-hierarchical LOD update (3D distance to mid-crown) with exact hysteresis at every boundary.
  const last = new V3(Infinity, Infinity, Infinity);
  const cam = new V3();
  function update(position) {
    cam.copy(position);
    if (cam.distanceToSquared(last) < 16) return false;
    last.copy(cam);
    const camX = cam.x, camY = cam.y, camZ = cam.z;
    const low = camY < 40;
    const maxSq = low ? MAX_SQ_LOW : MAX_SQ_ALOFT;
    const maxLoSq = low ? MAX_LO_SQ_LOW : MAX_LO_SQ_ALOFT;
    const maxHiSq = low ? MAX_HI_SQ_LOW : MAX_HI_SQ_ALOFT;
    let changed = false;

    for (let ci = 0; ci < cellList.length; ci++) {
      const cell = cellList[ci];
      const cdx = cell.cx - camX;
      const cdy = cell.cy - camY;
      const cdz = cell.cz - camZ;
      const centerDist = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
      const minD = centerDist - cell.radius;
      const maxDCell = centerDist + cell.radius;
      const cellMaxCutoff = low ? cell.maxCutoffLow : cell.maxCutoffAloft;

      // Fast-path cells lying wholly outside the cutoff or wholly inside a single interior LOD band.
      if (minD >= cellMaxCutoff + LOD_HYSTERESIS) {
        if (setCellUniformLod(cell, 255)) changed = true;
        continue;
      }
      if (maxDCell < LOD_NEAR - LOD_HYSTERESIS) {
        if (setCellUniformLod(cell, 0)) changed = true;
        continue;
      }
      if (minD >= LOD_NEAR + LOD_HYSTERESIS && maxDCell < LOD_MID - LOD_HYSTERESIS) {
        if (setCellUniformLod(cell, 1)) changed = true;
        continue;
      }
      const cellMinCutoff = low ? cell.minCutoffLow : cell.minCutoffAloft;
      if (minD >= LOD_MID + LOD_HYSTERESIS && maxDCell < cellMinCutoff - LOD_HYSTERESIS) {
        if (setCellUniformLod(cell, 2)) changed = true;
        continue;
      }

      // Only cells straddling an LOD / hysteresis boundary evaluate per-tree squared distances.
      const trees = cell.trees;
      let cellChanged = false;
      let firstLod = 0;
      let allSame = true;
      for (let k = 0; k < trees.length; k++) {
        const i = trees[k];
        const dx = px[i] - camX;
        const dy = py[i] - camY;
        const dz = pz[i] - camZ;
        const d2 = dx * dx + dy * dy + dz * dz;
        const t = tier[i];
        const cur = lod[i];
        const curL = cur === 255 ? 3 : cur;
        let nextL = d2 < NEAR_SQ ? 0 : d2 < MID_SQ ? 1 : d2 < maxSq[t] ? 2 : 3;
        if (nextL - curL === 1) {
          const hiSq = curL === 0 ? NEAR_HI_SQ : curL === 1 ? MID_HI_SQ : maxHiSq[t];
          if (d2 < hiSq) nextL = curL;
        } else if (curL - nextL === 1) {
          const loSq = nextL === 0 ? NEAR_LO_SQ : nextL === 1 ? MID_LO_SQ : maxLoSq[t];
          if (d2 > loSq) nextL = curL;
        }
        const next = nextL === 3 ? 255 : nextL;
        if (next !== cur) {
          lod[i] = next;
          cellChanged = true;
        }
        if (k === 0) firstLod = next;
        else if (next !== firstLod) allSame = false;
      }
      cell.uniformLod = allSame ? firstLod : -1;
      if (cellChanged) {
        dirtyCells.add(cell);
        changed = true;
      }
    }

    if (changed) rebuild();
    return changed;
  }

  // Levels for the start-up view (Midtown, 5th Ave), so the precompile pass sees the tree meshes
  update(new V3(0, 10, 140));

  // Precompile one visible representative per geometry; the other cells use exactly the same pipeline.
  for (const type of types) {
    const representative = type.meshes.find((mesh) => mesh.visible) || type.meshes[0];
    for (const mesh of type.meshes) if (mesh !== representative) mesh.userData.sharesPipelineWith = representative;
  }

  // Tree placements are world-space instance matrices; the field, cells and meshes keep identity transforms.
  // Freezing both avoids recomputing thousands of dormant objects in every view and shadow pass.
  group.traverse((object) => {
    object.matrixAutoUpdate = false;
    object.matrixWorldAutoUpdate = false;
  });

  const stats = {
    trees: N,
    triangles: geos.map((v) => v.map((l) => l.map((g) => g && g.userData.triangles))),
    cards: geos.map((v) => v.map((l) => l.map((g) => g && g.userData.cards)))
  };
  return { group, material, atlas, update, meshes: instanced, stats, sites: plantedSites };
}

export { createTreeField };
