import * as THREE from 'three/webgpu';
import { PARK, PASSAGE_MARGIN, WAY } from './park-geodata.js';
import { PARK_TERRAIN_BOUNDS } from './park-ground.js';
import { polygonBounds } from './polygon.js';

// What covers Central Park's ground, as two textures of signed distances to the edge of each cover (m, > 0 inside): one
// material can then draw every lawn, path & rock on the terrain itself, with edges that stay sharp up close. The roofs
// of the arches, which lie over other ground, have tiles of their own to the east of the park's.

const TEXEL = 1.5; // m
const RANGE = 3; // distances are clamped to this
const MARGIN = 4; // texels around the park and each tile
const TILES = 128; // width of the tiles' columns, texels

// [texture, channel] of each cover
const COVERS = {
  road: [0, 0], path: [0, 1], dirt: [0, 2], rock: [0, 3],
  plaza: [1, 0], meadow: [1, 1], wood: [1, 2], court: [1, 3]
};
const COVER_OF_WAY = { [WAY.road]: 'road', [WAY.path]: 'path', [WAY.dirt]: 'dirt', [WAY.steps]: 'plaza', 4: 'plaza' };

const x0 = PARK_TERRAIN_BOUNDS.minX - MARGIN * TEXEL, z0 = PARK_TERRAIN_BOUNDS.minZ - MARGIN * TEXEL;
const parkWidth = Math.ceil((PARK_TERRAIN_BOUNDS.maxX - x0) / TEXEL) + MARGIN;
const width = parkWidth + TILES;
const height = Math.ceil((PARK_TERRAIN_BOUNDS.maxZ - z0) / TEXEL) + MARGIN;
const layers = [new Uint8Array(width * height * 4), new Uint8Array(width * height * 4)];
const encode = (d) => Math.max(0, Math.min(255, Math.round((d / RANGE * 0.5 + 0.5) * 255)));

// A window of the textures onto the world: texel (i, j) lies at (x, z) + (i + 0.5, j + 0.5) * TEXEL
const park = { x: x0, z: z0, i0: 0, i1: parkWidth, j0: 0, j1: height, di: 0, dj: 0 };

function raise(data, channel, view, i, j, d) {
  const o = ((j + view.dj) * width + i + view.di) * 4 + channel, v = encode(d);
  if (v > data[o]) data[o] = v;
}
const range = (min, max, origin, lo, hi) => [Math.max(lo, Math.floor((min - origin) / TEXEL - 0.5)), Math.min(hi - 1, Math.ceil((max - origin) / TEXEL - 0.5))];

/** A line w metres wide */
function stroke(cover, pts, w, view = park) {
  const reach = w / 2 + RANGE, [layer, channel] = COVERS[cover], data = layers[layer];
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1], b = pts[k], dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz || 1;
    const [i0, i1] = range(Math.min(a.x, b.x) - reach, Math.max(a.x, b.x) + reach, view.x, view.i0, view.i1);
    const [j0, j1] = range(Math.min(a.z, b.z) - reach, Math.max(a.z, b.z) + reach, view.z, view.j0, view.j1);
    for (let j = j0; j <= j1; j++) {
      const z = view.z + (j + 0.5) * TEXEL - a.z;
      for (let i = i0; i <= i1; i++) {
        const x = view.x + (i + 0.5) * TEXEL - a.x;
        const t = Math.max(0, Math.min(1, (x * dx + z * dz) / l2));
        const ex = x - dx * t, ez = z - dz * t, d2 = ex * ex + ez * ez;
        if (d2 < reach * reach) raise(data, channel, view, i, j, w / 2 - Math.sqrt(d2));
      }
    }
  }
}

const cuts = [];
/** The inside of a ring */
function fill(cover, pts) {
  const b = polygonBounds(pts);
  const [i0, i1] = range(b.minX - RANGE, b.maxX + RANGE, park.x, park.i0, park.i1);
  const [j0, j1] = range(b.minZ - RANGE, b.maxZ + RANGE, park.z, park.j0, park.j1);
  const w = i1 - i0 + 1, h = j1 - j0 + 1;
  if (w <= 0 || h <= 0) return;
  const [layer, channel] = COVERS[cover], data = layers[layer];
  const distance = new Float32Array(w * h).fill(RANGE * RANGE); // squared
  for (let k = 0, m = pts.length - 1; k < pts.length; m = k++) {
    const p = pts[m], q = pts[k], dx = q.x - p.x, dz = q.z - p.z, l2 = dx * dx + dz * dz || 1;
    const [a0, a1] = range(Math.min(p.x, q.x) - RANGE, Math.max(p.x, q.x) + RANGE, park.x, i0, i1 + 1);
    const [c0, c1] = range(Math.min(p.z, q.z) - RANGE, Math.max(p.z, q.z) + RANGE, park.z, j0, j1 + 1);
    for (let j = c0; j <= c1; j++) {
      const z = park.z + (j + 0.5) * TEXEL - p.z;
      for (let i = a0; i <= a1; i++) {
        const x = park.x + (i + 0.5) * TEXEL - p.x;
        const t = Math.max(0, Math.min(1, (x * dx + z * dz) / l2));
        const ex = x - dx * t, ez = z - dz * t, d = ex * ex + ez * ez, o = (j - j0) * w + i - i0;
        if (d < distance[o]) distance[o] = d;
      }
    }
  }
  for (let j = j0; j <= j1; j++) {
    const z = park.z + (j + 0.5) * TEXEL;
    cuts.length = 0;
    for (let k = 0, m = pts.length - 1; k < pts.length; m = k++) {
      const p = pts[m], q = pts[k];
      if ((p.z > z) !== (q.z > z)) cuts.push(p.x + (q.x - p.x) * (z - p.z) / (q.z - p.z));
    }
    cuts.sort((p, q) => p - q);
    for (let i = i0, c = 0; i <= i1; i++) {
      const x = park.x + (i + 0.5) * TEXEL;
      while (c < cuts.length && cuts[c] < x) c++;
      const d2 = distance[(j - j0) * w + i - i0];
      if (c % 2) raise(data, channel, park, i, j, Math.sqrt(d2));
      else if (d2 < RANGE * RANGE) raise(data, channel, park, i, j, -Math.sqrt(d2));
    }
  }
}

for (const way of PARK.ways) stroke(COVER_OF_WAY[way.kind], way.pts, way.w);
for (const [cover, rings] of [['dirt', PARK.sand], ['rock', PARK.rock], ['plaza', PARK.plaza], ['meadow', PARK.meadow],
  ['wood', PARK.wood], ['wood', PARK.shrubs], ['wood', PARK.flowers], ['court', PARK.play], ['court', PARK.court]]) {
  for (const ring of rings) fill(cover, ring);
}

// The roofs' tiles, packed in rows
const toU = (view, x) => ((x - view.x) / TEXEL + view.di) / width;
const toV = (view, z) => ((z - view.z) / TEXEL + view.dj) / height;
const roofs = new Map();
{
  let left = 0, top = 0, tallest = 0;
  for (const p of PARK.passages) {
    const reach = p.w / 2 + PASSAGE_MARGIN;
    const b = polygonBounds(p.rows.flatMap(([x, z, nx, nz]) => [{ x: x - nx * reach, z: z - nz * reach }, { x: x + nx * reach, z: z + nz * reach }]));
    const view = { x: b.minX - MARGIN * TEXEL, z: b.minZ - MARGIN * TEXEL, i0: 0, j0: 0 };
    view.i1 = Math.ceil((b.maxX - view.x) / TEXEL) + MARGIN;
    view.j1 = Math.ceil((b.maxZ - view.z) / TEXEL) + MARGIN;
    if (left + view.i1 > TILES) {
      left = 0;
      top += tallest;
      tallest = 0;
    }
    if (view.i1 > TILES || top + view.j1 > height) throw new Error('The park has no room for the ground over ' + p.name);
    view.di = parkWidth + left;
    view.dj = top;
    left += view.i1;
    tallest = Math.max(tallest, view.j1);
    for (const way of p.over) stroke(COVER_OF_WAY[way.kind], way.pts, way.w, view);
    roofs.set(p, (x, z) => [toU(view, x), toV(view, z)]);
  }
}

/** Texture coordinates of the ground at (x, z), or of the roof of a passage there */
const parkGroundUV = (x, z) => [toU(park, x), toV(park, z)];
const parkRoofUV = (passage) => roofs.get(passage);

/** Metres from (x, z) to the nearest edge of a cover, > 0 inside it, clamped to ±3 */
function coverDistance(cover, x, z) {
  const i = Math.floor((x - x0) / TEXEL), j = Math.floor((z - z0) / TEXEL);
  if (i < 0 || j < 0 || i >= parkWidth || j >= height) return -RANGE;
  const [layer, channel] = COVERS[cover];
  return (layers[layer][(j * width + i) * 4 + channel] / 255 - 0.5) * 2 * RANGE;
}

const createParkGroundMaps = () => layers.map((data) => {
  const map = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 4;
  map.needsUpdate = true;
  return map;
});

export { createParkGroundMaps, parkGroundUV, parkRoofUV, coverDistance, RANGE as COVER_RANGE };
