#!/usr/bin/env node
// tools/build-mumbai-geodata.mjs — writes js/mumbai-geodata.js: South Mumbai's streets, curb islands ("blocks"),
// parks, peninsula coastline, harbour islands, landmark footprints and rail / metro station entrances, in the same
// GEO schema js/city-config.js reads (see PORTING.md). No dependencies beyond Node 18+.
//
// usage:
//   node tools/build-mumbai-geodata.mjs [--bbox s,w,n,e] [--origin lat,lon] [--input osm.json] [--save osm.json]
//
// The input is an Overpass API JSON response ("out geom"), downloaded with the query below unless --input is given.
// tools/overture-to-osm.py can produce an equivalent file from Overture Maps (itself derived from OpenStreetMap).
//
// World frame: 1 unit = 1 m, x = east, z = south (north = -z), origin at Churchgate / Oval Maidan, true north up.
// Data © OpenStreetMap contributors, ODbL 1.0.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFrame } from './build-osm.mjs';
import { rdp, rdpRing, ringArea, bbox, Raster } from './geo-util.mjs';
import { buildBlocks } from './geo-blocks-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const log = (...a) => console.log('[mumbai]', ...a);
const q = (v) => Math.round(v * 10) / 10;
const flat = (pts) => pts.flatMap(([x, z]) => [q(x), q(z)]);

// --- Options -----------------------------------------------------------------------------------------------------------
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const BBOX = opt('--bbox', '18.905,72.805,18.955,72.845').split(',').map(Number); // south, west, north, east
const ORIGIN = opt('--origin', '18.932,72.826').split(',').map(Number);
const INPUT = opt('--input', null);
const SAVE = opt('--save', null);
const OUT = opt('--out', `${ROOT}js/mumbai-geodata.js`);
const STRIP = 6; // waterfront strip kept clear of blocks (sea wall & promenade), metres in from the shore
const SIDEWALK = 3.0; // property line in from the curb

const frame = createFrame({ lat: ORIGIN[0], lon: ORIGIN[1], bearing: 0 });
const W = ([lat, lon]) => frame.toWorld(lon, lat);
const toW = (g) => frame.toWorld(g.lon, g.lat);
const [S, Wb, N, E] = BBOX;
const corners = [W([N, Wb]), W([S, E])];
const WORLD = { x0: corners[0][0], z0: corners[0][1], x1: corners[1][0], z1: corners[1][1] };
log(frame.description, `bbox world x ${WORLD.x0.toFixed(0)}..${WORLD.x1.toFixed(0)}, z ${WORLD.z0.toFixed(0)}..${WORLD.z1.toFixed(0)}`);

// --- Download ----------------------------------------------------------------------------------------------------------
function query() {
  const b = `${S},${Wb},${N},${E}`;
  const wide = `${S - 0.04},${Wb - 0.03},${N + 0.03},${E + 0.13}`; // coastline out to the harbour islands & mainland
  return `[out:json][timeout:240];
(
  way["highway"](${b});
  way["building"](${b});
  way["natural"="coastline"](${wide});
  way["leisure"~"^(park|garden|recreation_ground|pitch|stadium)$"](${b});
  relation["leisure"~"^(park|garden|recreation_ground)$"](${b});
  way["landuse"~"^(recreation_ground|grass|village_green)$"](${b});
  node["railway"~"^(station|halt|subway_entrance|train_station_entrance)$"](${b});
  way["railway"="station"](${b});
  node["public_transport"="station"](${b});
  way["name"~"Gateway of India|Chhatrapati Shivaji (Maharaj )?Terminus|Taj Mahal Palace|Rajabai|Victoria Terminus|Flora Fountain|Hutatma Chowk|Horniman Circle|Asiatic Society|Bombay High Court|Bombay Stock Exchange|Phiroze Jeejeebhoy"](${b});
  relation["name"~"Gateway of India|Chhatrapati Shivaji (Maharaj )?Terminus|Taj Mahal Palace|Rajabai"](${b});
);
out geom tags;`;
}
function download() {
  const tmp = `${SAVE || '/tmp/mumbai-osm.json'}`;
  const qf = `${tmp}.overpassql`;
  fs.writeFileSync(qf, query());
  execFileSync('bash', [`${ROOT}tools/overpass.sh`, tmp, qf, '6'], { stdio: 'inherit' });
  return fs.readFileSync(tmp, 'utf8');
}
const osm = JSON.parse(INPUT ? fs.readFileSync(INPUT, 'utf8') : download());
if (SAVE && INPUT) fs.copyFileSync(INPUT, SAVE);
const els = osm.elements || [];
log(`${els.length} OSM elements`);

// --- Coastline -> the peninsula's land outline -------------------------------------------------------------------------
// Coastline ways are drawn into a 2 m raster as walls; the sea is flood-filled from seeds in the Arabian Sea, Back Bay,
// Mumbai Harbour and off Colaba; what the sea doesn't reach (inside the bbox) is land.
const coastWays = els.filter((e) => e.type === 'way' && e.tags && e.tags.natural === 'coastline' && e.geometry);
log(`${coastWays.length} coastline ways`);
function drawLine(r, pts, val) {
  for (let k = 0; k + 1 < pts.length; k++) {
    const [ax, az] = pts[k], [bx, bz] = pts[k + 1];
    const n = Math.ceil(Math.hypot(bx - ax, bz - az) / (r.res * 0.5)) + 1;
    for (let t = 0; t <= n; t++) {
      const x = ax + ((bx - ax) * t) / n, z = az + ((bz - az) * t) / n;
      const i = Math.floor((x - r.x0) / r.res), j = Math.floor((z - r.z0) / r.res);
      if (i >= 0 && j >= 0 && i < r.w && j < r.h) r.d[j * r.w + i] = val;
    }
  }
}
function floodFrom(r, seeds, passable, mark) {
  const stack = [];
  for (const [x, z] of seeds) {
    const i = Math.floor((x - r.x0) / r.res), j = Math.floor((z - r.z0) / r.res);
    if (i >= 0 && j >= 0 && i < r.w && j < r.h && passable(r.d[j * r.w + i])) { r.d[j * r.w + i] = mark; stack.push(j * r.w + i); }
  }
  while (stack.length) {
    const p = stack.pop();
    const i = p % r.w;
    for (const nb of [i > 0 ? p - 1 : -1, i < r.w - 1 ? p + 1 : -1, p - r.w, p + r.w]) {
      if (nb < 0 || nb >= r.d.length || !passable(r.d[nb])) continue;
      r.d[nb] = mark;
      stack.push(nb);
    }
  }
}
function landOutline() {
  const r = new Raster(WORLD.x0, WORLD.z0, WORLD.x1, WORLD.z1, 2);
  const chains = chainCoast(coastWays);
  if (chains.length && chains.every((c) => c.closed)) {
    // Closed land polygons (Overture, or OSM coastline wholly inside the query): their union is the land
    const tmp = new Raster(WORLD.x0, WORLD.z0, WORLD.x1, WORLD.z1, 2);
    for (const c of chains) {
      tmp.d.fill(0);
      tmp.fillRing(c.pts, 1);
      for (let k = 0; k < r.d.length; k++) if (tmp.d[k]) r.d[k] = 1;
    }
    log(`coast: union of ${chains.length} closed land polygons`);
  } else {
    // Open OSM coastline: drawn as walls (2); the sea (3) flood-filled from seeds in the Arabian Sea, Back Bay, off
    // Colaba and in Mumbai Harbour; what the sea doesn't reach is land
    for (const w of coastWays) drawLine(r, w.geometry.map(toW), 2);
    const seeds = [[18.93, 72.807], [18.945, 72.815], [18.908, 72.807], [18.908, 72.843], [18.925, 72.844]]
      .map(W).filter(([x, z]) => x > WORLD.x0 && x < WORLD.x1 && z > WORLD.z0 && z < WORLD.z1);
    floodFrom(r, seeds, (v) => v === 0, 3);
    for (let k = 0; k < r.d.length; k++) r.d[k] = r.d[k] === 0 || r.d[k] === 2 ? 1 : 0;
  }
  let sea = 0;
  for (let k = 0; k < r.d.length; k++) if (!r.d[k]) sea++;
  log(`coast raster: ${((sea / r.d.length) * 100).toFixed(0)}% sea`);
  if (sea < r.d.length * 0.05 || sea > r.d.length * 0.95) throw new Error('implausible land / sea split: is the coastline in the input?');
  r.open(6); // jetty stubs & breakwater slivers
  r.keepLargest();
  let ring = rdpRing(r.traceOuter(), 2.0);
  if (ringArea(ring) > 0) ring.reverse(); // negative shoelace area in (x, z), like the Manhattan ring
  log(`peninsula ring: ${ring.length} pts, ${(Math.abs(ringArea(ring)) / 1e6).toFixed(2)} km²`);
  return ring;
}
const peninsula = landOutline();
function inRing(ring, x, z) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j], [bx, bz] = ring[i];
    if ((az > z) !== (bz > z) && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside;
}

// --- Harbour islands & mainland beyond the bbox (scenery, from the wider coastline where present) ------------------------
function chainCoast(ways) {
  const byStart = new Map();
  for (const w of ways) byStart.set(w.nodes ? w.nodes[0] : `${w.geometry[0].lat},${w.geometry[0].lon}`, w);
  const key = (w, end) => (w.nodes ? w.nodes[end ? w.nodes.length - 1 : 0] : `${w.geometry[end ? w.geometry.length - 1 : 0].lat},${w.geometry[end ? w.geometry.length - 1 : 0].lon}`);
  const used = new Set();
  const chains = [];
  for (const w of ways) {
    if (used.has(w)) continue;
    let first = w;
    const seen = new Set([w]);
    for (;;) {
      const prev = ways.find((u) => !seen.has(u) && !used.has(u) && key(u, true) === key(first, false));
      if (!prev) break;
      seen.add(prev);
      first = prev;
    }
    const pts = [];
    let cur = first;
    while (cur && !used.has(cur)) {
      used.add(cur);
      const g = cur.geometry.map(toW);
      pts.push(...(pts.length ? g.slice(1) : g));
      cur = byStart.get(key(cur, true));
    }
    chains.push({ pts, closed: pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1 });
  }
  return chains;
}
// Approximate outlines (km-scale silhouettes for the fogged distance) where the input has no closed coastline
const ISLAND_SKETCH = {
  elephanta: { c: [18.9633, 72.9313], rx: 1300, rz: 1100, seed: 3 },
  butcher: { c: [18.9575, 72.9005], rx: 650, rz: 420, seed: 5 },
  cross: { c: [18.9450, 72.8640], rx: 160, rz: 120, seed: 7 },
  oysterRock: { c: [18.9010, 72.8180], rx: 90, rz: 70, seed: 11 }
};
function sketchRing({ c, rx, rz, seed }) {
  const [cx, cz] = W(c);
  const out = [];
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let k = 0; k < 36; k++) {
    const a = (k / 36) * Math.PI * 2;
    const f = 0.82 + rnd() * 0.3;
    out.push([cx + Math.cos(a) * rx * f, cz + Math.sin(a) * rz * f]);
  }
  return out.reverse();
}
const islands = {};
{
  const chains = chainCoast(coastWays).filter((c) => c.closed);
  for (const [k, sk] of Object.entries(ISLAND_SKETCH)) {
    const [cx, cz] = W(sk.c);
    const hit = chains.find((c) => inRing(c.pts, cx, cz) && Math.abs(ringArea(c.pts)) < 2e7);
    let ring = hit ? rdpRing(hit.pts.slice(0, -1), 4) : sketchRing(sk);
    if (ringArea(ring) > 0) ring.reverse();
    islands[k] = ring;
    log(`island ${k}: ${hit ? 'OSM coastline' : 'sketched'} (${ring.length} pts)`);
  }
}
// The mainland across Mumbai Harbour (Navi Mumbai, Uran, the Trombay hills): a broad band out to the horizon
const MAINLAND = [[19.08, 72.955], [19.02, 72.950], [18.985, 72.952], [18.955, 72.965], [18.925, 72.975], [18.885, 72.960],
  [18.850, 72.955], [18.80, 72.97], [18.70, 73.10], [19.10, 73.10]].map(W);
// Northern island city beyond the bbox (Girgaon, Malabar Hill, Byculla...) as low-detail land
const NORTH_CITY = [[N - 0.0005, Wb + 0.006], [18.958, 72.808], [18.966, 72.802], [19.0, 72.81], [19.06, 72.83], [19.06, 72.88],
  [18.99, 72.86], [18.965, 72.852], [N - 0.0005, E - 0.003]].map(W);

// --- Streets -----------------------------------------------------------------------------------------------------------
const DRIVABLE = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$/;
// Curb-to-curb widths (m) by class for two-way roads; one-way roads take 65%
const CLASS_W = { motorway: 24, trunk: 20, primary: 16, secondary: 13, tertiary: 11, unclassified: 8, residential: 7.5, living_street: 6 };
// Everyday names for roads OSM files under their official ones
const ALIASES = [
  [/Netaji Subhash Chandra Bose|Netaji Subhash Road|N\.? ?S\.? Road/i, 'Marine Drive'],
  [/Dadabhai Naoroji|^D\.? ?N\.? Road$/i, 'DN Road'],
  [/Mahatma Gandhi Road|^M\.? ?G\.? Road$/i, 'MG Road'],
  [/Shahid Bhagat Singh/i, 'Shahid Bhagat Singh Road'],
  [/^Maharshi Karve/i, 'Maharshi Karve Road'],
  [/^Veer Nariman/i, 'Veer Nariman Road'],
  [/^Madame? Cama/i, 'Madam Cama Road'],
  [/^Jamshedji Tata/i, 'Jamshedji Tata Road'],
  [/^Walchand Hirachand/i, 'Walchand Hirachand Marg'],
  [/^P\.? ?D'?Mello/i, "P D'Mello Road"]
];
function roadName(t) {
  const n = t['name:en'] || t.name || t.ref || '';
  for (const [re, alias] of ALIASES) if (re.test(n) || (t.alt_name && re.test(t.alt_name))) return alias;
  return n;
}
function roadWidth(t, oneway) {
  const w = parseFloat(String(t.width || '').replace(',', '.'));
  if (w > 3 && w < 60) return w;
  const cls = t.highway.replace('_link', '');
  const lanes = parseInt(t.lanes || '0', 10);
  if (lanes > 0) return Math.max(5.5, lanes * 3.4 + 1);
  const base = CLASS_W[cls] || 7.5;
  return t.highway.endsWith('_link') ? 7 : oneway ? Math.max(6.5, base * 0.65) : base;
}
const ways = [];
for (const e of els) {
  if (e.type !== 'way' || !e.tags || !e.tags.highway || !e.geometry || e.geometry.length < 2) continue;
  const t = e.tags;
  if (!DRIVABLE.test(t.highway)) continue;
  if (t.area === 'yes' || t.access === 'private' || t.access === 'no') continue;
  if (t.bridge && t.bridge !== 'no') continue; // flyovers & the Eastern Freeway's viaducts
  if (t.tunnel && t.tunnel !== 'no') continue; // the Coastal Road's tunnels
  if (t.layer && parseInt(t.layer, 10) !== 0) continue;
  const ow = t.oneway === 'yes' || t.oneway === '1' || t.junction === 'roundabout' || t.junction === 'circular' ? 1 : t.oneway === '-1' ? -1 : 0;
  const pts = e.geometry.map(toW);
  // inside the bbox & on the peninsula
  const inside = pts.filter(([x, z]) => x > WORLD.x0 + 15 && x < WORLD.x1 - 15 && z > WORLD.z0 + 15 && z < WORLD.z1 - 15 && inRing(peninsula, x, z));
  if (inside.length < pts.length) continue; // wholly on land: no breakwaters, jetties or roads off the map's edge
  const w = roadWidth(t, ow !== 0);
  const lanes = parseInt(t.lanes || '0', 10) || (ow ? (w >= 9 ? 2 : 1) : w >= 15 ? 4 : 2);
  ways.push({ id: e.id, nodes: e.nodes || null, pts, name: roadName(t), w: q(w), dir: ow, lanes, cls: t.highway });
}
log(`${ways.length} drivable at-grade ways`);

// Fit every street between the surveyed buildings: its curb-to-curb width is capped so that a footpath of at least
// MIN_FOOTPATH m still lies between the curb and the building line on the tighter side (the 15th percentile of the
// clearance along the street, so a single protruding porch doesn't narrow the whole street)
const MIN_FOOTPATH = 1.4;
{
  const bld = new Raster(WORLD.x0, WORLD.z0, WORLD.x1, WORLD.z1, 1);
  let n = 0;
  for (const e of els) {
    if (e.type !== 'way' || !e.tags || !e.tags.building || !e.geometry || e.geometry.length < 4) continue;
    if (/^(roof|canopy|carport|no)$/.test(e.tags.building)) continue;
    bld.fillRing(e.geometry.map(toW), 1);
    n++;
  }
  if (n) {
    const d2 = bld.edt((v) => v === 1); // squared distance (cells = m) to the nearest building
    const distAt = (x, z) => {
      const i = Math.floor((x - bld.x0) / bld.res), j = Math.floor((z - bld.z0) / bld.res);
      return i >= 0 && j >= 0 && i < bld.w && j < bld.h ? Math.sqrt(d2[j * bld.w + i]) : 99;
    };
    let narrowed = 0;
    for (const w of ways) {
      const ds = [];
      for (let k = 0; k + 1 < w.pts.length; k++) {
        const [ax, az] = w.pts[k], [bx, bz] = w.pts[k + 1];
        const L = Math.hypot(bx - ax, bz - az);
        for (let t = 2; t < L - 2; t += 3) ds.push(distAt(ax + ((bx - ax) * t) / L, az + ((bz - az) * t) / L));
      }
      if (ds.length < 3) continue;
      ds.sort((a, b) => a - b);
      const clear = ds[Math.floor(ds.length * 0.15)];
      const fit = Math.max(5.5, 2 * (clear - MIN_FOOTPATH));
      if (fit < w.w) {
        w.w = q(fit);
        if (w.dir === 0 && w.lanes > 2 && fit < 13) w.lanes = 2;
        if (w.dir !== 0 && w.lanes > 1 && fit < 8) w.lanes = 1;
        narrowed++;
      }
    }
    log(`fitted between ${n} buildings: ${narrowed} of ${ways.length} streets narrowed`);
  }
}

// Road graph: ways split at the nodes they share (intersections)
const nodeUse = new Map();
const nkey = (w, k) => (w.nodes ? w.nodes[k] : `${q(w.pts[k][0])},${q(w.pts[k][1])}`);
for (const w of ways) for (let k = 0; k < w.pts.length; k++) nodeUse.set(nkey(w, k), (nodeUse.get(nkey(w, k)) || 0) + 1);
const gNodes = [];
const gIndex = new Map();
const gNode = (key, p) => {
  if (!gIndex.has(key)) { gIndex.set(key, gNodes.length); gNodes.push(p); }
  return gIndex.get(key);
};
const names = [];
const nameIds = new Map();
const nameId = (n) => {
  if (!nameIds.has(n)) { nameIds.set(n, names.length); names.push(n); }
  return nameIds.get(n);
};
const links = [];
for (const w of ways) {
  let start = 0;
  for (let k = 1; k < w.pts.length; k++) {
    if (k < w.pts.length - 1 && nodeUse.get(nkey(w, k)) < 2) continue;
    const a = gNode(nkey(w, start), w.pts[start]);
    const b = gNode(nkey(w, k), w.pts[k]);
    if (a !== b) {
      const inner = rdp(w.pts.slice(start, k + 1), 0.4).slice(1, -1);
      links.push([a, b, nameId(w.name), w.w, w.lanes, w.dir, flat(inner)]);
    }
    start = k;
  }
}
const roadGraph = { nodes: flat(gNodes), links, names };
log(`road graph: ${gNodes.length} nodes, ${links.length} links, ${names.length} names`);

// Named road polylines (maps, labels, nearest-road lookups)
const roadLines = ways.filter((w) => w.name).map((w) => [w.name, w.w, w.dir, w.lanes, /^(motorway|trunk)/.test(w.cls) ? 1 : 0, flat(rdp(w.pts, 0.8))]);

// --- Parks ---------------------------------------------------------------------------------------------------------------
function rings(e) {
  if (e.type === 'way') return e.geometry ? [e.geometry.map(toW)] : [];
  const parts = (e.members || []).filter((m) => m.role === 'outer' && m.geometry).map((m) => m.geometry.map(toW));
  const out = [];
  const close = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.5;
  while (parts.length) {
    let ring = parts.shift();
    for (let g = 0; g < 500 && !close(ring[0], ring[ring.length - 1]); g++) {
      const i = parts.findIndex((p) => close(p[0], ring[ring.length - 1]) || close(p[p.length - 1], ring[ring.length - 1]));
      if (i < 0) break;
      const p = parts.splice(i, 1)[0];
      ring = ring.concat(close(p[0], ring[ring.length - 1]) ? p.slice(1) : p.reverse().slice(1));
    }
    out.push(ring);
  }
  return out;
}
const parks = [];
for (const e of els) {
  const t = e.tags || {};
  const isPark = /^(park|garden|recreation_ground|pitch|stadium)$/.test(t.leisure || '') || /^(recreation_ground|grass|village_green)$/.test(t.landuse || '');
  if (!isPark || (e.type !== 'way' && e.type !== 'relation')) continue;
  const rs = rings(e).filter((r) => r.length > 3 && Math.abs(ringArea(r)) > 400).map((r) => {
    const s = rdpRing(r.slice(0, -1), 0.8);
    if (ringArea(s) > 0) s.reverse();
    return s;
  }).filter((r) => r.length >= 3 && r.some(([x, z]) => inRing(peninsula, x, z)));
  if (!rs.length) continue;
  const area = rs.reduce((a, r) => a + Math.abs(ringArea(r)), 0);
  const name = t.name || (t.leisure === 'pitch' ? 'Playing field' : t.landuse === 'grass' ? '' : 'Garden');
  // pitches inside a maidan come along with it; skip unnamed grass verges & tiny pitches
  if (!t.name && area < 2500) continue;
  parks.push({ name, cat: /maidan/i.test(name) ? 'Maidan' : t.leisure || t.landuse, acres: q(area / 4046.86), rings: rs });
}
// biggest first, so a maidan names the blocks it covers before the pitches inside it
parks.sort((a, b) => b.acres - a.acres);
log(`${parks.length} parks & maidans (${parks.slice(0, 6).map((p) => p.name).join(', ')})`);

// --- Blocks --------------------------------------------------------------------------------------------------------------
const capsules = [];
for (const w of ways) {
  for (let k = 0; k + 1 < w.pts.length; k++) capsules.push({ x0: w.pts[k][0], z0: w.pts[k][1], x1: w.pts[k + 1][0], z1: w.pts[k + 1][1], r: w.w / 2, name: w.name });
}
const { blocks, innerRing, R, lab } = buildBlocks({ landRing: peninsula, roads: capsules, cutZ: WORLD.z0 + 10, strip: STRIP, sidewalk: SIDEWALK, log });
// park share of every block: park outlines rasterised onto the block labels
{
  const pr = new Raster(R.x0, R.z0, R.x0 + (R.w - 1) * R.res, R.z0 + (R.h - 1) * R.res, R.res);
  if (pr.w !== R.w || pr.h !== R.h) throw new Error('park raster misaligned with the block raster');
  const owner = new Int16Array(pr.w * pr.h).fill(-1);
  parks.forEach((p, pi) => {
    pr.d.fill(0);
    for (const r of p.rings) pr.fillRing(r, 1);
    for (let k = 0; k < pr.d.length && k < owner.length; k++) if (pr.d[k] && owner[k] < 0) owner[k] = pi;
  });
  const counts = new Map(); // block label -> { n, park, who: Map(park index -> cells) }
  for (let k = 0; k < lab.length; k++) {
    const L = lab[k];
    if (!L) continue;
    let c = counts.get(L);
    if (!c) counts.set(L, (c = { n: 0, park: 0, who: new Map() }));
    c.n++;
    const o = owner[k];
    if (o >= 0) { c.park++; c.who.set(o, (c.who.get(o) || 0) + 1); }
  }
  for (const b of blocks) {
    const c = counts.get(b.label);
    b.park = c && c.park ? Math.min(1, Math.round((c.park / c.n) * 100) / 100) : 0;
    if (c && b.park > 0.25) {
      let best = -1, bn = 0;
      for (const [o, n] of c.who) if (n > bn) { bn = n; best = o; }
      b.parkName = parks[best] ? parks[best].name : '';
    }
  }
  log(`blocks in parks (>60%): ${blocks.filter((b) => b.park > 0.6).length}`);
}

// --- Landmarks -----------------------------------------------------------------------------------------------------------
const LANDMARK_NAMES = [
  ['Gateway of India', /Gateway of India/i, 26],
  ['Chhatrapati Shivaji Maharaj Terminus', /Chhatrapati Shivaji (Maharaj )?Terminus|Victoria Terminus/i, 50],
  ['Taj Mahal Palace Hotel', /Taj Mahal Palace/i, 70],
  ['Rajabai Clock Tower', /Rajabai/i, 85],
  ['Flora Fountain', /Flora Fountain|Hutatma Chowk/i, 8],
  ['Horniman Circle Garden', /Horniman Circle/i, 0],
  ['Asiatic Society', /Asiatic Society/i, 20],
  ['Bombay High Court', /Bombay High Court/i, 35],
  ['Bombay Stock Exchange', /Bombay Stock Exchange|Phiroze Jeejeebhoy/i, 120]
];
// Fallback sites (real coordinates) for landmarks the input misses
const LANDMARK_FALLBACK = {
  'Gateway of India': [18.92198, 72.83465, 26, 20, 26],
  'Chhatrapati Shivaji Maharaj Terminus': [18.94004, 72.83535, 180, 90, 50],
  'Taj Mahal Palace Hotel': [18.92166, 72.83308, 110, 70, 70],
  'Rajabai Clock Tower': [18.92975, 72.83065, 18, 18, 85],
  'Flora Fountain': [18.93218, 72.83165, 12, 12, 8],
  'Horniman Circle Garden': [18.93235, 72.83545, 90, 90, 0],
  'Asiatic Society': [18.93160, 72.83640, 90, 45, 20],
  'Bombay High Court': [18.93085, 72.82995, 170, 50, 35],
  'Bombay Stock Exchange': [18.92965, 72.83350, 40, 40, 120]
};
const landmarks = {};
for (const e of els) {
  const t = e.tags || {};
  if (!t.name || (e.type !== 'way' && e.type !== 'relation')) continue;
  const hit = LANDMARK_NAMES.find(([, re]) => re.test(t.name) || (t['name:en'] && re.test(t['name:en'])));
  if (!hit) continue;
  if (t.railway === 'platform' || t.public_transport === 'platform' || t.highway) continue;
  const r = rings(e).reduce((a, x) => (Math.abs(ringArea(x)) > Math.abs(ringArea(a)) ? x : a), [[0, 0], [0, 0], [0, 0]]);
  const area = Math.abs(ringArea(r));
  if (area < 30) continue;
  const prev = landmarks[hit[0]];
  if (prev && prev.area >= area) continue;
  const b = bbox(r);
  const h = parseFloat(t.height || '') || hit[2];
  landmarks[hit[0]] = { x: q((b.x0 + b.x1) / 2), z: q((b.z0 + b.z1) / 2), w: q(b.x1 - b.x0), d: q(b.z1 - b.z0), h, area: Math.round(area), ring: flat(rdpRing(r.slice(0, -1), 0.4)) };
}
for (const [name, [lat, lon, w, d, h]] of Object.entries(LANDMARK_FALLBACK)) {
  if (landmarks[name]) continue;
  const [x, z] = W([lat, lon]);
  landmarks[name] = { x: q(x), z: q(z), w, d, h, area: w * d, ring: flat([[x - w / 2, z - d / 2], [x + w / 2, z - d / 2], [x + w / 2, z + d / 2], [x - w / 2, z + d / 2]]), approximate: true };
}
log(`landmarks: ${Object.entries(landmarks).map(([k, v]) => `${k}${v.approximate ? ' (approx.)' : ''}`).join(', ')}`);

// --- Rail & metro stations -----------------------------------------------------------------------------------------------
// Stations: [name, lines]; entrances: [x, z, station index]
const STATION_FALLBACK = [
  ['Churchgate', 'Western Railway', [18.93533, 72.82708]],
  ['CSMT', 'Central Railway', [18.93999, 72.83548]],
  ['Churchgate', 'Metro Line 3 (Aqua)', [18.93330, 72.82620]],
  ['Hutatma Chowk', 'Metro Line 3 (Aqua)', [18.93300, 72.83250]],
  ['CSMT', 'Metro Line 3 (Aqua)', [18.94080, 72.83430]],
  ['Vidhan Bhavan', 'Metro Line 3 (Aqua)', [18.92530, 72.82390]],
  ['Cuffe Parade', 'Metro Line 3 (Aqua)', [18.91520, 72.82150]],
  ['Marine Lines', 'Western Railway', [18.94600, 72.82380]],
  ['Kalbadevi', 'Metro Line 3 (Aqua)', [18.94700, 72.83070]]
];
const stations = [];
const entrances = [];
const stationIndex = (name, line) => {
  let i = stations.findIndex(([n, l]) => n === name && l === line);
  if (i < 0) { i = stations.length; stations.push([name, line]); }
  return i;
};
const lineOf = (t) => {
  const s = `${t.network || ''} ${t.operator || ''} ${t.line || ''} ${t.name || ''} ${t.subway || ''} ${t.station || ''}`;
  if (/metro|aqua|line 3|MMRC|subway/i.test(s)) return 'Metro Line 3 (Aqua)';
  if (/central/i.test(s) || /Shivaji|CSMT|Masjid|Sandhurst/i.test(t.name || '')) return 'Central Railway';
  return 'Western Railway';
};
const osmStations = els.filter((e) => e.type === 'node' && e.tags && (/^(station|halt)$/.test(e.tags.railway || '') || e.tags.public_transport === 'station'));
const osmEntrances = els.filter((e) => e.type === 'node' && e.tags && /^(subway_entrance|train_station_entrance)$/.test(e.tags.railway || ''));
for (const s of osmStations) {
  const name = (s.tags['name:en'] || s.tags.name || '').replace(/\s+(Metro|Railway)?\s*Station$/i, '')
    .replace(/^(Mumbai )?CSMT$|^Chhatrapati Shivaji Maharaj Terminus$/, 'CSMT');
  if (!name) continue;
  const [x, z] = toW(s);
  if (!inRing(peninsula, x, z)) continue;
  const line = lineOf(s.tags);
  const si = stationIndex(name, line);
  // entrances near this station (within 250 m) belong to it; a station with none gets one at its node
  const near = osmEntrances.filter((en) => {
    const [ex, ez] = toW(en);
    return Math.hypot(ex - x, ez - z) < 250 && lineOf({ ...s.tags, ...en.tags }) === line;
  });
  if (near.length) for (const en of near) { const [ex, ez] = toW(en); entrances.push([q(ex), q(ez), si]); }
  else for (const [ex, ez] of kerbEntrances(x, z)) entrances.push([q(ex), q(ez), si]);
}
// A station surveyed only by its centre: entrances on the footpaths of the (up to two) nearest streets, on the
// station's side of each, 1.6 m beyond the curb
function kerbEntrances(x, z, count = 2) {
  const found = [];
  for (const w of ways) {
    let best = null;
    for (let k = 0; k + 1 < w.pts.length; k++) {
      const [ax, az] = w.pts[k], [bx, bz] = w.pts[k + 1];
      const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1e-9;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2));
      const px = ax + t * dx, pz = az + t * dz, d = Math.hypot(px - x, pz - z);
      if (!best || d < best.d) best = { d, px, pz, w: w.w };
    }
    if (best && best.d < 220 && best.d > best.w / 2 + 2) found.push(best);
  }
  found.sort((a, b) => a.d - b.d);
  const out = [];
  for (const f of found) {
    const ux = (x - f.px) / f.d, uz = (z - f.pz) / f.d;
    const p = [f.px + ux * (f.w / 2 + 1.6), f.pz + uz * (f.w / 2 + 1.6)];
    if (out.some(([ox, oz]) => Math.hypot(ox - p[0], oz - p[1]) < 30)) continue;
    out.push(p);
    if (out.length === count) break;
  }
  return out.length ? out : [[x, z]];
}
for (const [name, line, ll] of STATION_FALLBACK) {
  const [x, z] = W(ll);
  // already surveyed: an entrance of a station on the same line within 400 m
  if (entrances.some(([ex, ez, si]) => stations[si][1] === line && Math.hypot(ex - x, ez - z) < 400)) continue;
  const si = stationIndex(name, line);
  for (const [ex, ez] of kerbEntrances(x, z)) entrances.push([q(ex), q(ez), si]);
}
log(`stations: ${stations.map(([n, l]) => `${n} (${l})`).join('; ')}; ${entrances.length} entrances`);

// --- Assemble ------------------------------------------------------------------------------------------------------------
const GEO = {
  version: 1,
  city: 'mumbai',
  frame: { bearingDeg: 0, origin: 'Churchgate / Oval Maidan', originLatLon: ORIGIN, bbox: BBOX, units: 'm', cutZ: q(WORLD.z0), strip: STRIP, sidewalk: SIDEWALK, leftHandTraffic: true },
  // the South Mumbai peninsula inside the bbox (its north edge is the bbox's: the island city goes on beyond)
  peninsula: flat(peninsula),
  innerShore: flat(innerRing),
  northCity: flat(NORTH_CITY),
  islands: Object.fromEntries(Object.entries(islands).map(([k, r]) => [k, flat(r)])),
  mainland: flat(MAINLAND),
  roads: roadLines,
  // nodes [x, z, ...]; links [node a, node b, name index, curb-to-curb width, travel lanes, direction (1: a -> b,
  // -1: b -> a, 0: both), inner shape points [x, z, ...]]
  roadGraph,
  // [outline, lot rects, park share, park name, rectangular, frontage frames [[θ, px, pz, lot rects], ...] | 0]
  blocks: blocks.map((b) => [flat(b.poly), b.rects.map((r) => r.map(q)), b.park || 0, b.parkName || '', b.rect ? 1 : 0,
    b.frames ? b.frames.map(([th, px, pz, rs]) => [Math.round(th * 1e4) / 1e4, q(px), q(pz), rs.map((r) => r.map(q))]) : 0]),
  parks: parks.map((p) => ({ name: p.name, cat: p.cat, acres: p.acres, rings: p.rings.map(flat) })),
  landmarks,
  stations,
  entrances
};
for (const [k, v] of Object.entries(GEO)) {
  const s = JSON.stringify(v);
  if (/NaN|null/.test(s) && k !== 'frame') throw new Error(`GEO.${k} contains NaN / null`);
}
const header = `// js/mumbai-geodata.js — GENERATED by tools/build-mumbai-geodata.mjs, do not edit by hand.
// South Mumbai (Colaba, Fort, Churchgate, Marine Drive, Nariman Point) in the simulation's world frame: 1 unit = 1 m,
// x = east, z = south, origin at Churchgate / Oval Maidan (${ORIGIN.join(', ')}), true north up (bearing 0).
// Polygons & polylines are flat [x0, z0, x1, z1, ...] arrays. Data © OpenStreetMap contributors (ODbL 1.0).
`;
fs.writeFileSync(OUT, `${header}export const GEO = ${JSON.stringify(GEO)};\n`);
log(`wrote ${OUT} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
for (const [k, v] of Object.entries(GEO)) log(`  ${k}: ${(JSON.stringify(v).length / 1024).toFixed(0)} KB`);

// Station entrances for js/subway-entrances.js (the kiosks are styled after Mumbai Metro Line 3 in street-props.js)
const SUBWAY_OUT = OUT.replace(/mumbai-geodata\.js$/, 'subway-geodata.js');
if (SUBWAY_OUT !== OUT) {
  fs.writeFileSync(SUBWAY_OUT, `// Generated by tools/build-mumbai-geodata.mjs; do not edit.
// Rail & metro station entrances in the detailed map: Western Railway (Churchgate, Marine Lines, Charni Road), Central
// Railway (CSMT) and Mumbai Metro Line 3 (Aqua Line), from OpenStreetMap entrance & station nodes (© OpenStreetMap
// contributors, ODbL), with surveyed fallbacks for stations the input lacks.
// Stations: [name, line]. Entrances: [x, z, stationIndex], metres in the city frame.
export const SUBWAY_STATIONS = ${JSON.stringify(stations)};
export const SUBWAY_ENTRANCES = ${JSON.stringify(entrances)};
`);
  log(`wrote ${SUBWAY_OUT}: ${stations.length} stations, ${entrances.length} entrances`);
}
