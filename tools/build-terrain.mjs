#!/usr/bin/env node
// Bakes js/terrain-data.js: a ground-height grid for the map area (Malabar Hill, Cumballa Hill, Worli, Pali Hill...).
//
// Source: the open "Terrarium" elevation tiles (Mapzen / AWS Open Data, mostly SRTM 30 m) at zoom 13. SRTM is a surface
// model, so Mumbai's towers show up as bumps; a grey-scale opening (erode then dilate, ~120 m) removes anything
// narrower than a hill, a blur smooths it, the sea and the reclaimed flats are clamped to 0, and heights near the
// coast ease to 0 so the shore still meets the water.
//
//   NODE_USE_ENV_PROXY=1 node tools/build-terrain.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const Z = 13;
const CELL = 25; // metres per grid cell
const ORIGIN = { lat: 18.932, lon: 72.826 }; // world origin (Churchgate), as js/mumbai-geodata.js
const BBOX = { s: 18.895, w: 72.79, n: 19.12, e: 72.87 };
const M_LAT = 110574, M_LON = 111320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
const toWorld = (lat, lon) => [(lon - ORIGIN.lon) * M_LON, -(lat - ORIGIN.lat) * M_LAT];

// --- PNG (8-bit RGB/RGBA, non-interlaced) -------------------------------------------------------------------------
function decodePNG(buf) {
  let p = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8);
    const d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; if (d[8] !== 8 || d[12]) throw new Error('unsupported png'); }
    else if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : (() => { throw new Error('png colour type ' + ct); })();
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0, b = y ? out[dst - stride + x] : 0, c = x >= bpp && y ? out[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[dst + x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}

const tileX = (lon) => ((lon + 180) / 360) * 2 ** Z;
const tileY = (lat) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z; };
const tiles = new Map();
async function loadTiles() {
  const cache = path.join(ROOT, 'tools', '.terrain-cache');
  fs.mkdirSync(cache, { recursive: true });
  for (let ty = Math.floor(tileY(BBOX.n)); ty <= Math.floor(tileY(BBOX.s)); ty++) {
    for (let tx = Math.floor(tileX(BBOX.w)); tx <= Math.floor(tileX(BBOX.e)); tx++) {
      const file = path.join(cache, `${Z}-${tx}-${ty}.png`);
      if (!fs.existsSync(file)) {
        const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${tx}/${ty}.png`;
        const r = await fetch(url);
        if (!r.ok) throw new Error(`${url}: ${r.status}`);
        fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      }
      tiles.set(`${tx},${ty}`, decodePNG(fs.readFileSync(file)));
    }
  }
}
function demAt(lat, lon) {
  const fx = tileX(lon), fy = tileY(lat), tx = Math.floor(fx), ty = Math.floor(fy);
  const t = tiles.get(`${tx},${ty}`);
  if (!t) return 0;
  const px = Math.min(255, Math.floor((fx - tx) * 256)), py = Math.min(255, Math.floor((fy - ty) * 256));
  const i = (py * t.w + px) * t.bpp;
  return t.data[i] * 256 + t.data[i + 1] + t.data[i + 2] / 256 - 32768;
}

// --- land mask from the map's coastline -----------------------------------------------------------------------------
function loadGeo() {
  const src = fs.readFileSync(path.join(ROOT, 'js', 'mumbai-geodata.js'), 'utf8');
  return (0, eval)('(' + src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1) + ')');
}
function pip(ring, x, z) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}
const asPts = (r) => (Array.isArray(r[0]) ? r : r.reduce((a, v, i) => (i % 2 ? (a[a.length - 1].push(v), a) : (a.push([v]), a)), []));

function morph(g, W, H, r, fn) {
  const tmp = new Float32Array(g.length), out = new Float32Array(g.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = g[y * W + x];
    for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < W) v = fn(v, g[y * W + xx]); }
    tmp[y * W + x] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = tmp[y * W + x];
    for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < H) v = fn(v, tmp[yy * W + x]); }
    out[y * W + x] = v;
  }
  return out;
}
const blur = (g, W, H, r) => {
  let a = g;
  for (let pass = 0; pass < 2; pass++) {
    const t = new Float32Array(a.length), o = new Float32Array(a.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0, n = 0; for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < W) { s += a[y * W + xx]; n++; } } t[y * W + x] = s / n; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0, n = 0; for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < H) { s += t[yy * W + x]; n++; } } o[y * W + x] = s / n; }
    a = o;
  }
  return a;
};

await loadTiles();
const GEO = loadGeo();
const [x0, z1] = toWorld(BBOX.s, BBOX.w), [x1, z0] = toWorld(BBOX.n, BBOX.e);
const W = Math.ceil((x1 - x0) / CELL) + 1, H = Math.ceil((z1 - z0) / CELL) + 1;
const rings = [GEO.peninsula, GEO.northCity, ...Object.values(GEO.islands || {})].filter(Boolean).map(asPts);
// scanline fill of the land rings (even-odd per ring, union across rings)
const land = new Uint8Array(W * H);
for (const ring of rings) for (let j = 0; j < H; j++) {
  const z = z0 + j * CELL, xs = [];
  for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
    const [xa, za] = ring[a], [xb, zb] = ring[b];
    if ((za > z) !== (zb > z)) xs.push(xa + ((z - za) * (xb - xa)) / (zb - za));
  }
  xs.sort((u, v) => u - v);
  for (let k = 0; k + 1 < xs.length; k += 2) for (let i = Math.max(0, Math.ceil((xs[k] - x0) / CELL)); i < W && x0 + i * CELL <= xs[k + 1]; i++) land[j * W + i] = 1;
}
let g = new Float32Array(W * H);
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const x = x0 + i * CELL, z = z0 + j * CELL;
  const lat = ORIGIN.lat - z / M_LAT, lon = ORIGIN.lon + x / M_LON;
  g[j * W + i] = land[j * W + i] ? Math.max(0, demAt(lat, lon)) : 0;
}
// open (remove towers & tree canopies), then lower the base so the flats sit at 0
g = morph(morph(g, W, H, 5, Math.min), W, H, 5, Math.max);
for (let k = 0; k < g.length; k++) g[k] = Math.max(0, g[k] - 6);
g = blur(g, W, H, 2);
// ease to 0 within ~150 m of water
const dist = new Float32Array(W * H).fill(1e9);
for (let k = 0; k < g.length; k++) if (!land[k]) dist[k] = 0;
for (let pass = 0; pass < 2; pass++) for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const jj = pass ? H - 1 - j : j, ii = pass ? W - 1 - i : i, k = jj * W + ii, s = pass ? 1 : -1;
  if (ii + s >= 0 && ii + s < W) dist[k] = Math.min(dist[k], dist[k + s] + 1);
  if (jj + s >= 0 && jj + s < H) dist[k] = Math.min(dist[k], dist[k + s * W] + 1);
}
for (let k = 0; k < g.length; k++) g[k] *= Math.min(1, Math.max(0, (dist[k] * CELL - 40) / 150));

const q = new Uint8Array(W * H);
let max = 0;
for (let k = 0; k < g.length; k++) { q[k] = Math.min(255, Math.round(g[k] * 4)); max = Math.max(max, g[k]); }
const out = `// Generated by tools/build-terrain.mjs from Terrarium elevation tiles (Mapzen / AWS Open Data; SRTM). Do not edit.
// Ground height grid: ${W} x ${H} cells of ${CELL} m from world (x0, z0); values are quarter-metres.
export const TERRAIN = { x0: ${x0.toFixed(1)}, z0: ${z0.toFixed(1)}, cell: ${CELL}, w: ${W}, h: ${H}, scale: 0.25, data: '${Buffer.from(q).toString('base64')}' };
`;
fs.writeFileSync(path.join(ROOT, 'js', 'terrain-data.js'), out);
console.log(`terrain ${W}x${H}, max ${max.toFixed(1)} m, ${(out.length / 1024).toFixed(0)} KB`);
