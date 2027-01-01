import * as THREE from 'three/webgpu';
import { mulberry32 } from './random.js';

// What the streets are made of up close, computed once on the CPU as tiles for the ground materials (tsl-materials.js):
// the stones & binder of asphalt, the sand, stones & air holes of concrete, and the crack patterns both break into. As
// mipmapped textures they are filtered by the texture unit down the whole street for a single fetch each.
//
// The surface tiles hold, linearly: R, G = the slope of the relief along u & v, B = the tone, A = the squared slope. The
// mipmaps average all of them, so A minus the squared mean slope is the variance of the slopes a pixel can't resolve,
// which the materials add to the roughness (LEAN mapping).

const SIZE = 1024;
const ASPHALT_TILE = 1.5; // metres
const CONCRETE_TILE = 1.5;
const CRACK_TILE = 3.0;
const CRACK_RANGE = 0.03; // metres from a crack at which its distance saturates
const SLOPE_RANGE = 1.5; // slopes are stored over ±this; the squared slope up to its square

const wrap = (i) => i & (SIZE - 1);

// Tileable value noise with `cells` across the tile, added to `out` times `gain`
function addNoise(out, size, cellsX, cellsY, gain, rand) {
  const lattice = Float32Array.from({ length: cellsX * cellsY }, () => rand() - 0.5);
  const columns = new Int32Array(size), weights = new Float32Array(size);
  for (let x = 0; x < size; x++) {
    const u = x * cellsX / size, f = u - Math.floor(u);
    columns[x] = Math.floor(u);
    weights[x] = f * f * (3 - 2 * f);
  }
  for (let y = 0; y < size; y++) {
    const v = y * cellsY / size, j = Math.floor(v), f = v - j, t = f * f * (3 - 2 * f);
    const r0 = j * cellsX, r1 = ((j + 1) % cellsY) * cellsX;
    for (let x = 0; x < size; x++) {
      const i = columns[x], n = i + 1 === cellsX ? 0 : i + 1, s = weights[x];
      const a = lattice[r0 + i] + (lattice[r0 + n] - lattice[r0 + i]) * s;
      const b = lattice[r1 + i] + (lattice[r1 + n] - lattice[r1 + i]) * s;
      out[y * size + x] += (a + (b - a) * t) * gain;
    }
  }
}

/**
 * Presses `count` crushed stones into `height` (m) & paints their `tone`: irregular polygons with chamfered edges, a
 * slightly tilted worn top and a shade of their own. `radius()` in metres, `texel` metres a texel.
 */
function pressStones(height, tone, texel, count, radius, rise, shade, rand) {
  const SIDES = 6;
  const nx = new Float32Array(SIDES), ny = new Float32Array(SIDES), reach = new Float32Array(SIDES);
  for (let k = 0; k < count; k++) {
    const cx = rand() * SIZE, cy = rand() * SIZE;
    const r = radius() / texel;
    const turn = rand() * Math.PI * 2;
    const squash = 0.65 + rand() * 0.35;
    for (let s = 0; s < SIDES; s++) {
      const a = turn + (s + (rand() - 0.5) * 0.7) * Math.PI * 2 / SIDES;
      nx[s] = Math.cos(a);
      ny[s] = Math.sin(a);
      reach[s] = r * (0.7 + rand() * 0.3) * (s % 3 === 0 ? squash : 1);
    }
    const top = rise * (0.55 + rand() * 0.45);
    const tiltX = (rand() - 0.5) * 0.16 * texel, tiltY = (rand() - 0.5) * 0.16 * texel;
    const own = shade();
    const x1 = Math.ceil(cx + r), y1 = Math.ceil(cy + r);
    for (let y = Math.floor(cy - r); y <= y1; y++) {
      for (let x = Math.floor(cx - r); x <= x1; x++) {
        const dx = x - cx, dy = y - cy;
        let inside = Infinity;
        for (let s = 0; s < SIDES; s++) inside = Math.min(inside, reach[s] - dx * nx[s] - dy * ny[s]);
        if (inside <= 0) continue;
        // Steep at the rim, then flat
        const h = Math.min(inside * texel * 1.1, top) + dx * tiltX + dy * tiltY;
        const i = wrap(y) * SIZE + wrap(x);
        if (h <= height[i]) continue;
        height[i] = h;
        tone[i] = own * Math.min(1, 0.55 + inside * 0.45);
      }
    }
  }
}

// Subtracts most of the average over ±reach texels, so that no blotch gives the tile's repeats away
function evenOut(field, reach, amount) {
  const mean = new Float32Array(field.length), sums = new Float32Array(field.length);
  const pass = (from, to, step, stride) => {
    for (let line = 0; line < SIZE; line++) {
      let sum = 0;
      for (let k = -reach; k <= reach; k++) sum += from[line * stride + wrap(k) * step];
      for (let i = 0; i < SIZE; i++) {
        to[line * stride + i * step] = sum / (reach * 2 + 1);
        sum += from[line * stride + wrap(i + reach + 1) * step] - from[line * stride + wrap(i - reach) * step];
      }
    }
  };
  pass(field, sums, 1, SIZE);
  pass(sums, mean, SIZE, 1);
  let average = 0;
  for (const v of field) average += v / field.length;
  for (let i = 0; i < field.length; i++) field[i] -= (mean[i] - average) * amount;
}

function tile(data, size, { mipmaps = true } = {}) {
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  texture.generateMipmaps = mipmaps;
  texture.anisotropy = mipmaps ? 8 : 1;
  texture.needsUpdate = true;
  return texture;
}

function surfaceTile(height, tone, texel) {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const scale = 1 / (2 * texel);
  for (let y = 0; y < SIZE; y++) {
    const up = wrap(y - 1) * SIZE, down = wrap(y + 1) * SIZE, row = y * SIZE;
    for (let x = 0; x < SIZE; x++) {
      const limit = SLOPE_RANGE;
      const sx = Math.max(-limit, Math.min(limit, (height[row + wrap(x + 1)] - height[row + wrap(x - 1)]) * scale));
      const sy = Math.max(-limit, Math.min(limit, (height[down + x] - height[up + x]) * scale));
      const o = (row + x) * 4;
      data[o] = 127.5 + sx / limit * 127 + 0.5;
      data[o + 1] = 127.5 + sy / limit * 127 + 0.5;
      data[o + 2] = Math.max(0, Math.min(255, tone[row + x] * 255 + 0.5));
      data[o + 3] = Math.min(255, (sx * sx + sy * sy) / (limit * limit) * 255 + 0.5);
    }
  }
  return tile(data, SIZE);
}

// Worn asphalt: crushed trap rock & granite 4 to 13 mm across standing out of a dark binder, their tops worn bare
let _asphalt = null;
function getAsphaltTexture() {
  if (_asphalt) return _asphalt;
  const rand = mulberry32(0x51f0a7);
  const texel = ASPHALT_TILE / SIZE;
  const height = new Float32Array(SIZE * SIZE), tone = new Float32Array(SIZE * SIZE);
  addNoise(height, SIZE, 512, 512, 0.0009, rand);
  addNoise(tone, SIZE, 512, 512, 0.12, rand);
  for (let i = 0; i < tone.length; i++) tone[i] += 0.2;
  // Mostly mid greys, a few pale ones (granite) and a few nearly black
  const shade = () => {
    const r = rand();
    return r < 0.08 ? 0.78 + rand() * 0.22 : r < 0.3 ? 0.24 + rand() * 0.12 : 0.36 + rand() * 0.26;
  };
  pressStones(height, tone, texel, 42000, () => 0.002 + rand() * 0.0015, 0.0012, shade, rand);
  pressStones(height, tone, texel, 26000, () => 0.0028 + rand() * rand() * 0.0042, 0.0019, shade, rand);
  evenOut(tone, 24, 0.8);
  return (_asphalt = surfaceTile(height, tone, texel));
}

// Weathered concrete: cement worn down to its sand, with fine stones showing through, air holes and faint strokes of the
// finishing broom along v
let _concrete = null;
function getConcreteTexture() {
  if (_concrete) return _concrete;
  const rand = mulberry32(0x2c9e13);
  const texel = CONCRETE_TILE / SIZE;
  const height = new Float32Array(SIZE * SIZE), tone = new Float32Array(SIZE * SIZE);
  addNoise(height, SIZE, 512, 512, 0.00065, rand);
  addNoise(height, SIZE, 128, 128, 0.0005, rand);
  addNoise(height, SIZE, 340, 12, 0.0007, rand); // the broom
  addNoise(tone, SIZE, 1024, 1024, 0.2, rand);
  addNoise(tone, SIZE, 512, 512, 0.14, rand);
  addNoise(tone, SIZE, 170, 170, 0.07, rand);
  addNoise(tone, SIZE, 340, 12, 0.05, rand);
  const spots = (count, radius, depth, paint) => {
    for (let k = 0; k < count; k++) {
      const cx = rand() * SIZE, cy = rand() * SIZE, r = radius(), own = paint();
      const stretch = 0.7 + rand() * 0.6;
      for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) {
        for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
          const cover = Math.min(1, r + 0.5 - Math.hypot((x - cx) * stretch, (y - cy) / stretch));
          if (cover <= 0) continue;
          const i = wrap(y) * SIZE + wrap(x);
          tone[i] += (own - tone[i]) * cover;
          height[i] += depth * cover;
        }
      }
    }
  };
  // Stones showing: grey, brown-black & white; then the air holes, dark with dirt
  spots(26000, () => 0.5 + rand() * 1.1, 0.0002, () => (rand() < 0.6 ? -0.3 + rand() * 0.22 : 0.1 + rand() * 0.25));
  spots(1500, () => 0.5 + rand() * rand() * 2, -0.0016, () => -0.42);
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 + tone[i] * 0.8;
  evenOut(tone, 30, 0.8);
  return (_concrete = surfaceTile(height, tone, texel));
}

/**
 * Crack patterns, as the distance to the nearest crack over CRACK_RANGE: R = fatigue ("alligator") cracking, chunks a
 * hand or two across, G = the long wandering cracks of a slab, B = a shade for each chunk of R, A = slow noise to break
 * them up with. The patterns are the edges of jittered cells seen through a warp, which makes them ragged.
 */
let _cracks = null;
function getCrackTexture() {
  if (_cracks) return _cracks;
  const N = 512;
  const rand = mulberry32(0x7a31c5);
  const warpX = new Float32Array(N * N), warpY = new Float32Array(N * N), breakup = new Float32Array(N * N);
  for (const [cells, gain] of [[7, 0.11], [19, 0.05], [53, 0.022], [128, 0.011]]) {
    addNoise(warpX, N, cells, cells, gain, rand);
    addNoise(warpY, N, cells, cells, gain, rand);
  }
  addNoise(breakup, N, 5, 5, 1.0, rand);
  addNoise(breakup, N, 17, 17, 0.5, rand);
  const data = new Uint8Array(N * N * 4);
  const nearX = new Float64Array(9), nearY = new Float64Array(9);
  const pattern = (cells, channel, warp, shadeChannel) => {
    const px = new Float32Array(cells * cells), py = new Float32Array(cells * cells), shade = new Float32Array(cells * cells);
    for (let i = 0; i < px.length; i++) {
      px[i] = rand();
      py[i] = rand();
      shade[i] = rand();
    }
    const size = CRACK_TILE / cells;
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const i = y * N + x;
        const u = (x / N * CRACK_TILE + warpX[i] * warp) / size, v = (y / N * CRACK_TILE + warpY[i] * warp) / size;
        const iu = Math.floor(u), iv = Math.floor(v);
        let nearest = 0, closest = Infinity, id = 0, n = 0;
        for (let q = iv - 1; q <= iv + 1; q++) {
          for (let p = iu - 1; p <= iu + 1; p++, n++) {
            const c = ((q + cells) % cells) * cells + ((p + cells) % cells);
            const dx = nearX[n] = p + px[c] - u, dy = nearY[n] = q + py[c] - v, d = dx * dx + dy * dy;
            if (d <= closest) {
              closest = d;
              nearest = n;
              id = c;
            }
          }
        }
        // To the closest of the lines halfway between the nearest point and the others
        const ax = nearX[nearest], ay = nearY[nearest];
        let edge = Infinity;
        for (n = 0; n < 9; n++) {
          if (n === nearest) continue;
          const dx = nearX[n] - ax, dy = nearY[n] - ay;
          edge = Math.min(edge, ((nearX[n] + ax) * dx + (nearY[n] + ay) * dy) / (2 * Math.sqrt(dx * dx + dy * dy)));
        }
        edge *= size;
        data[i * 4 + channel] = Math.max(0, Math.min(255, edge / CRACK_RANGE * 255));
        if (shadeChannel !== undefined) data[i * 4 + shadeChannel] = shade[id] * 255;
      }
    }
  };
  pattern(25, 0, 0.55, 2);
  pattern(3, 1, 1.6);
  for (let i = 0; i < N * N; i++) data[i * 4 + 3] = Math.max(0, Math.min(255, (breakup[i] + 0.5) * 255));
  return (_cracks = tile(data, N));
}

export { getAsphaltTexture, getConcreteTexture, getCrackTexture, ASPHALT_TILE, CONCRETE_TILE, CRACK_TILE, CRACK_RANGE, SLOPE_RANGE };
