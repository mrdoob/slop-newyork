import { mulberry32 } from './random.js';

// What the streets are made of up close, computed by the workers (worker-tasks.js) as tiles for the
// ground materials (ground-textures.js):
// the stones & binder of asphalt, the sand, stones & air holes of concrete, and the crack patterns both break into. As
// mipmapped textures they are filtered by the texture unit down the whole street for a single fetch each.
//
// The surface tiles hold, linearly: R, G = the slope of the relief along u & v, B = the tone, A = the squared slope. The
// mipmaps average all of them, so A minus the squared mean slope is the variance of the slopes a pixel can't resolve,
// which the materials add to the roughness (LEAN mapping).

//
// Each tile is the list of its mipmaps, { data, width, height }, or only the first, for the GPU to make the rest.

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
  return [{ data, width: SIZE, height: SIZE }];
}

// Worn asphalt: crushed trap rock & granite 4 to 13 mm across standing out of a dark binder, their tops worn bare
function asphaltTile() {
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
  return surfaceTile(height, tone, texel);
}

// Weathered concrete: cement worn down to its sand, with fine stones showing through, air holes and faint strokes of the
// finishing broom along v
function concreteTile() {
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
  return surfaceTile(height, tone, texel);
}

/**
 * Crack patterns, as the distance to the nearest crack over CRACK_RANGE: R = fatigue ("alligator") cracking, chunks a
 * hand or two across, G = the long wandering cracks of a slab, B = a shade for each chunk of R, A = slow noise to break
 * them up with. The patterns are the edges of jittered cells seen through a warp, which makes them ragged.
 */
function crackTile() {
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
        let nearest = 0, id = 0, n = 0;
        for (let q = iv - 1; q <= iv + 1; q++) {
          for (let p = iu - 1; p <= iu + 1; p++, n++) {
            const c = ((q + cells) % cells) * cells + ((p + cells) % cells);
            nearX[n] = p + px[c] - u;
            nearY[n] = q + py[c] - v;
            if (nearX[n] ** 2 + nearY[n] ** 2 <= nearX[nearest] ** 2 + nearY[nearest] ** 2) {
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
          edge = Math.min(edge, ((nearX[n] + ax) * dx + (nearY[n] + ay) * dy) / (2 * Math.hypot(dx, dy)));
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
  return [{ data, width: N, height: N }];
}

/** The bits of a number as a half float, as THREE.DataUtils.toHalfFloat() gives them */
const float = new Float32Array(1), bits = new Uint32Array(float.buffer);
function toHalf(value) {
  float[0] = Math.max(-65504, Math.min(65504, value));
  const sign = (bits[0] >>> 16) & 0x8000, e = ((bits[0] >>> 23) & 0xff) - 127, mantissa = bits[0] & 0x7fffff;
  if (e < -27) return sign;
  if (e < -14) return sign | ((0x400 >> (-e - 14)) + (mantissa >> (-e - 1)));
  return sign | (((e + 15) << 10) + (mantissa >> 13));
}

// In-place 2D inverse FFT (unnormalised, n = power of two) on separate real / imaginary arrays
function fft2DInverse(re, im, n) {
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const fft1D = () => {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = ar[i]; ar[i] = ar[j]; ar[j] = t;
        t = ai[i]; ai[i] = ai[j]; ai[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const wr = Math.cos((2 * Math.PI) / len);
      const wi = Math.sin((2 * Math.PI) / len);
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k;
          const b = a + half;
          const tr = ar[b] * cr - ai[b] * ci;
          const ti = ar[b] * ci + ai[b] * cr;
          ar[b] = ar[a] - tr; ai[b] = ai[a] - ti;
          ar[a] += tr; ai[a] += ti;
          const nr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = nr;
        }
      }
    }
  };
  for (let pass = 0; pass < 2; pass++) { // rows, then columns
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) { const idx = pass === 0 ? r * n + c : c * n + r; ar[c] = re[idx]; ai[c] = im[idx]; }
      fft1D();
      for (let c = 0; c < n; c++) { const idx = pass === 0 ? r * n + c : c * n + r; re[idx] = ar[c]; im[idx] = ai[c]; }
    }
  }
}

/**
 * Tileable wind-wave texture shared by every water surface, synthesised once on the CPU: a random-phase directional
 * wind-sea spectrum (k^-4 saturation range above a spectral peak, cos² spreading) inverse-FFT'd to height & slopes.
 * RGBA half-float: R,G = slope (dh/du, dh/dv in tile units, unit RMS), B = squared slope, A = height (unit RMS).
 * The box-filtered mip chain is averaged in float, so trilinear / anisotropic sampling returns the mean slope AND the
 * mean squared slope over each pixel footprint: their difference is the slope variance of waves too small to resolve,
 * which createWaterMaterial turns into GGX roughness (LEAN mapping) instead of letting them shimmer.
 */
function waveTile() {
  const N = 256;
  const size = N * N;
  const rand = mulberry32(0x2f6b9d1);
  const gRe = new Float64Array(size);
  const gIm = new Float64Array(size);
  for (let i = 0; i < size; i++) { // complex Gaussian white noise (Box-Muller)
    const r = Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-9)));
    const a = 2 * Math.PI * rand();
    gRe[i] = r * Math.cos(a);
    gIm[i] = r * Math.sin(a);
  }

  const sRe = new Float64Array(size); // slope field packed as dh/du + i dh/dv
  const sIm = new Float64Array(size);
  const hRe = new Float64Array(size); // height field
  const hIm = new Float64Array(size);
  const kPeak = 5.0; // spectral peak (cycles per tile)
  const kCut = 56.0; // soft high cut, well inside Nyquist so slopes stay resolved at mip 0
  const windU = Math.cos(0.3);
  const windV = Math.sin(0.3);
  for (let y = 0; y < N; y++) {
    const ky = y < N / 2 ? y : y - N;
    for (let x = 0; x < N; x++) {
      const kx = x < N / 2 ? x : x - N;
      const k = Math.hypot(kx, ky);
      if (k < 1 || k > N / 2 - 2) continue;
      const c = (kx * windU + ky * windV) / k;
      const spread = 0.22 + c * c; // mostly along the wind axis, with some cross-sea
      const amp = Math.sqrt(spread * Math.exp(-1.25 * (kPeak / k) ** 2 - (k / kCut) ** 2)) / (k * k);
      const i = y * N + x;
      const m = ((N - y) % N) * N + ((N - x) % N); // index of -k: H(-k) = conj(H(k)) keeps both fields real
      const aRe = (gRe[i] + gRe[m]) * amp;
      const aIm = (gIm[i] - gIm[m]) * amp;
      hRe[i] = aRe;
      hIm[i] = aIm;
      sRe[i] = -kx * aIm - ky * aRe; // FFT⁻¹(i·kx·H − ky·H) = dh/du + i·dh/dv (up to 2π, normalised below)
      sIm[i] = kx * aRe - ky * aIm;
    }
  }
  fft2DInverse(sRe, sIm, N);
  fft2DInverse(hRe, hIm, N);

  let s2 = 0;
  let h2 = 0;
  for (let i = 0; i < size; i++) {
    s2 += sRe[i] * sRe[i] + sIm[i] * sIm[i];
    h2 += hRe[i] * hRe[i];
  }
  const sNorm = 1 / Math.sqrt(s2 / size);
  const hNorm = 1 / Math.sqrt(h2 / size);

  let w = N;
  let level = new Float32Array(size * 4);
  for (let i = 0; i < size; i++) {
    const sx = sRe[i] * sNorm;
    const sy = sIm[i] * sNorm;
    level[i * 4] = sx;
    level[i * 4 + 1] = sy;
    level[i * 4 + 2] = sx * sx + sy * sy;
    level[i * 4 + 3] = hRe[i] * hNorm;
  }
  const mipmaps = [];
  for (;;) {
    const data = new Uint16Array(level.length);
    for (let i = 0; i < level.length; i++) data[i] = toHalf(level[i]);
    mipmaps.push({ data, width: w, height: w });
    if (w === 1) break;
    const h = w >> 1;
    const next = new Float32Array(h * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < h; x++) {
        for (let c = 0; c < 4; c++) {
          const a = (2 * y * w + 2 * x) * 4 + c;
          next[(y * h + x) * 4 + c] = 0.25 * (level[a] + level[a + 4] + level[a + w * 4] + level[a + w * 4 + 4]);
        }
      }
    }
    level = next;
    w = h;
  }
  return mipmaps;
}

export { asphaltTile, concreteTile, crackTile, waveTile, toHalf, ASPHALT_TILE, CONCRETE_TILE, CRACK_TILE, CRACK_RANGE, SLOPE_RANGE };
