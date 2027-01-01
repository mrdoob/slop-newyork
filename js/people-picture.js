import { PI, clamp, lerp, ease, curve } from './modelling.js';
import {
  EYE_X, EYE_Y, NOSE_Y, MOUTH_Y, MOUTH_X, EYE_WIDE, sameOnAverage, vNeck, openFront, faceHeight, faceRelief, eyeOpening, lipEdges, EAR_RINGS, earPoint, earHeight
} from './people-models.js';
import { TONES } from './people-tones.js';

// Paints the picture everybody wears: skin, hair, cloth & leather, pixel by pixel out of noise and curves. Each part is
// painted on the surface it goes on, so that sizes are metres. Colours are what a person's dye is multiplied by (alpha 1)
// or as they are (alpha 0); hair's alpha is where there is any. Relief is baked in as shading.

const WIDTH = 2048, GUTTER = 4;
const DYE_RANGE = 1.6; // a texel of this fraction of white leaves the dye as it is, brighter ones lighten it

const _table = Float32Array.from({ length: 65536 }, (_, i) => {
  const s = Math.sin((i & 255) * 127.1 + (i >> 8) * 311.7) * 43758.5453;
  return s - Math.floor(s);
});
const grain = (i, j) => _table[(i & 255) | ((j & 255) << 8)];
function noise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j, s = u * u * (3 - 2 * u), t = v * v * (3 - 2 * v);
  const a = grain(i, j), b = grain(i + 1, j), c = grain(i, j + 1), d = grain(i + 1, j + 1);
  return a + (b - a) * s + (c - a + (a - b - c + d) * s) * t;
}
const fbm = (x, y) => 0.55 * noise(x, y) + 0.3 * noise(x * 2.1 + 7, y * 2.1 + 3) + 0.15 * noise(x * 4.3 + 1, y * 4.3 + 9);
const hypot = (x, y) => Math.sqrt(x * x + y * y); // (many times faster than Math.hypot)
const bell = (x, at, w) => { const t = (x - at) / w; return t > 3 || t < -3 ? 0 : Math.exp(-t * t); };
// How much of a pixel is within w of a line that is d away
const ink = (d, w) => ease(w + 0.0009, w - 0.0004, Math.abs(d));
const box = (x, y, x0, x1, y0, y1) => ease(-0.0008, 0.0008, Math.min(x - x0, x1 - x, y - y0, y1 - y));
const folds = (x, y, k = 0) => Math.exp(-60 * (fbm(x + 2.4 * noise(y * 0.7, x * 0.4 + k), y + k) - 0.5) ** 2);

// q: what is painted: r, g, b, m (dyed or not; hair: there or not), h (relief, metres)
const tint = (q, k, r, g, b) => { q.r *= lerp(1, r, k); q.g *= lerp(1, g, k); q.b *= lerp(1, b, k); };
const dark = (q, k) => { q.r *= k; q.g *= k; q.b *= k; };
const cover = (q, k, r, g, b, m = 0) => { q.r = lerp(q.r, r, k); q.g = lerp(q.g, g, k); q.b = lerp(q.b, b, k); q.m = lerp(q.m, m, k); };

// ---- Skin ----
// The tones of the average face, men's & women's, summed up into maps: half a millimetre a cell, from the middle outwards & from
// the forehead down
const MAP_W = 161, MAP_H = 470, MAP_TOP = 1.766, _maps = { skin: [], lip: [], brow: [] };
function toneMap(name, woman) {
  if (_maps[name][woman]) return _maps[name][woman];
  const map = _maps[name][woman] = new Float32Array(MAP_W * MAP_H * 3), spots = TONES[name][woman].split(' ').map(Number);
  for (let k = 0; k < spots.length; k += 8) {
    const [x, y, long, wide, slope, r, g, b] = spots.slice(k, k + 8), c = Math.cos((slope * PI) / 180), s = Math.sin((slope * PI) / 180);
    const w = 3 * hypot(long * c, wide * s), h = 3 * hypot(long * s, wide * c), top = (MAP_TOP - EYE_Y) * 1e4;
    for (let j = Math.max(0, Math.ceil((top - y - h) / 5)); j < MAP_H && j * 5 < top - y + h; j++) for (let i = Math.max(0, Math.ceil((x - w) / 5)); i < MAP_W && i * 5 < x + w; i++) {
      const dx = i * 5 - x, dy = top - j * 5 - y, m = Math.exp(-0.5 * (((c * dx + s * dy) / long) ** 2 + ((c * dy - s * dx) / wide) ** 2)) / 100, n = (j * MAP_W + i) * 3;
      map[n] += m * r; map[n + 1] += m * g; map[n + 2] += m * b;
    }
  }
  return map;
}
// Paints with them: `k` how strongly, `grey` how much of the colour is left out
function tone(q, k, name, woman, x, y, grey = 0) {
  const map = toneMap(name, woman), u = Math.min(MAP_W - 1.01, x * 2000), v = clamp((MAP_TOP - y) * 2000, 0, MAP_H - 1.01), i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j, n = (j * MAP_W + i) * 3;
  const at = (c) => lerp(lerp(map[n + c], map[n + 3 + c], s), lerp(map[n + MAP_W * 3 + c], map[n + MAP_W * 3 + 3 + c], s), t);
  const r = at(0), g = at(1), b = at(2), mean = (r + g + b) / 3;
  q.r *= Math.exp(k * lerp(r, mean, grey)); q.g *= Math.exp(k * lerp(g, mean, grey)); q.b *= Math.exp(k * lerp(b, mean, grey));
}

function face(q, s) {
  const { f } = s, { beard = 0, stubble = 0, age = 0, made = 0, woman = 0, freckles = 0, deep = 0, brows = 1, iris: hue = [0.05, 0.025, 0.012] } = f;
  const y = faceHeight(s.v), x = sameOnAverage(f, Math.abs(s.x), y), a = Math.abs(s.u - 0.5) * 2; // (a: 0 at the front, 1 at the back)
  const front = ease(0.03, 0.055, s.z), round = Math.atan2(s.x, s.z + 0.004), w = round * 0.085; // (w: metres along the skin)
  if (y > 1.782 || (s.z < -0.05 && y > 1.65)) { dark(q, 0.4); return; } // (hair is on it)
  const own = (k) => (grain(f.own[0] + 60, k + 50) - 0.5) * (s.x < 0 ? -1 : 1); // (no face is the same on both sides)
  const ex = x - EYE_X, ey = y - EYE_Y, my = y - MOUTH_Y - own(1) * 0.0016 * ease(0, 0.026, x);
  // blotches & pores
  dark(q, 0.95 + 0.1 * (1 - 0.5 * made) * fbm(w * 70 + 5, y * 70) + 0.1 * (1 - 0.6 * made) * (noise(w * 900, y * 900) - 0.5) + 0.07 * (noise(w * 330 + 9, y * 330) - 0.5) + 0.05 * (grain(s.i, s.j) - 0.5));
  tint(q, 0.5 * fbm(w * 38, y * 38 + 9), 1.03, 0.88, 0.86);
  // what blood, bone & shade do to its tones
  if (front > 0) {
    const shaven = woman ? 0 : ease(1.634, 1.624, y);
    tone(q, front * (1 - (0.4 + 0.15 * woman) * bell(y, 1.634, 0.009) * ease(0.03, 0.02, x) - (0.2 + 0.2 * woman) * bell(x, 0.018, 0.009) * bell(y, 1.681, 0.01) - (0.2 + 0.45 * deep) * shaven), 'skin', woman, x, y, 0.35 * shaven);
  }
  tint(q, ease(0.05, 0.07, x) * ease(1.58, 1.62, y), 0.84, 0.82, 0.8);
  tint(q, ease(0.028, 0.05, x + (1.6 - y) * 0.5) * ease(1.618, 1.59, y), 0.78, 0.76, 0.72);
  const under = ease(1.574, 1.56, y) * ease(1.5, 1.54, y); // (the chin's shade on the neck)
  tint(q, under * ease(0.95, 0.4, a), 0.62, 0.55, 0.52);
  if (!woman) tint(q, 0.45 * ease(1.63, 1.612, y) * ease(1.55, 1.565, y) * ease(0.6, 0.4, a), 0.88, 0.93, 0.95);
  if (freckles && front > 0) tint(q, freckles * front * spots(s.x * 330, y * 330) * bell(y, 1.652, 0.02) * ease(0.065, 0.045, x), 0.74, 0.58, 0.46);
  if (front > 0) {
    q.h += 0.4 * faceRelief(x, y, f);
    tint(q, front * (0.1 + 0.3 * age) * bell(x - 0.0185 - 0.5 * (NOSE_Y - 0.002 - y), 0, 0.003) * ease(NOSE_Y - 0.001, NOSE_Y - 0.01, y) * ease(MOUTH_Y - 0.002, MOUTH_Y + 0.006, y), 0.6, 0.48, 0.48);
    if (age) {
      for (const [at, k] of [[1.7185, 0.8], [1.727, 1], [1.7345, 0.7]]) {
        const line = y - at - 0.0018 * Math.sin(s.x * 130 + at * 900) + 1.2 * x * x;
        q.h -= 0.0004 * k * age * bell(line, 0, 0.0011) * ease(0.042, 0.02, x) * (0.4 + 0.8 * noise(s.x * 90, at * 1000));
      }
      for (const k of [-1, 0, 1]) q.h -= 0.0003 * age * bell(ey - k * 0.0052 - (x - 0.047) * k * 0.45, 0, 0.0008) * ease(0.047, 0.05, x) * ease(0.061, 0.054, x);
      q.h -= 0.0004 * age * bell(ex, 0, 0.013) * bell(ey + 0.0105 - ex * ex * 14, 0, 0.001);
      dark(q, 1 - 0.12 * age * noise(s.x * 260, y * 260));
      tint(q, 0.4 * age * ease(0.8, 0.92, noise(w * 210 + 40, y * 210)), 0.86, 0.75, 0.68);
    }
    tint(q, front * (1 - 0.45 * deep) * bell(y, 1.6335, 0.0042) * ease(0.0185, 0.012, x), 1.25, 1.12, 1.1); // (light comes through the nose)
    for (let k = 0; k < 3; k++) { // moles
      const at = hypot(s.x - 0.1 * (grain(f.own[1] + 80, k) - 0.5), y - 1.6 - 0.1 * grain(f.own[2] + 330, k + 9)), size = 0.0009 * grain(f.own[3] + 30, k);
      if (size > 0.0004) tint(q, 0.7 * front * ease(size + 0.0006, size - 0.0002, at), 0.5, 0.34, 0.28);
    }
    // nostrils
    if (x < 0.026 && Math.abs(y - 1.637) < 0.014) {
      const wx = (x - 0.0125) / 0.0068, wy = (y - 1.6378) / 0.0066;
      tint(q, 0.35 * front * bell(hypot(wx, wy), 1, 0.16) * ease(-0.45, 0.35, wx) * ease(-1.05, -0.6, wy) * ease(1.1, 0.7, wy), 0.6, 0.42, 0.4);
      tint(q, (0.75 - 0.25 * woman) * front * ease(1.3, 0.5, hypot((x - 0.0076) / (0.0041 - 0.0006 * woman), (y - 1.6312 - 0.12 * (x - 0.0076)) / 0.0015)), 0.36, 0.22, 0.2);
    }
    // lips, soft at their edges, & the dark between them
    const mouth = x < 0.05 && Math.abs(my) < 0.025, [up, down, line] = mouth ? lipEdges(x, f) : [0, 0, 0], c = x / MOUTH_X, at = my - line;
    let lips = 0;
    if (mouth) {
      const crisp = made ? 0.0005 : 0.0007;
      lips = ease(1.03, 0.86, c) * ease(down - 1.2 * crisp, down + 1.2 * crisp, at) * ease(up + crisp, up - crisp, at);
      const wet = 1 + 0.14 * bell(at, 0.5 * down, 0.0018) * bell(x, 0.004, 0.009) - 0.13 * noise(s.x * 1300, y * 90);
      tone(q, lerp(0.4 * (1 - 0.8 * deep), 1.1 * (1 - 0.35 * deep), lips), 'lip', woman, x, MOUTH_Y + line + at / (1 + (at > 0 ? f.upperLip : f.lowerLip) * 1e-3), 0.4 * deep);
      dark(q, lerp(1, wet, lips));
      if (deep) tint(q, lips, 1.12, 0.93, 0.95), tint(q, lips * ease(0.0005, -0.002, at), 1.2, 1.02, 1.04); // (dark skin's lower lips are lighter)
      if (made) tint(q, lips, 0.92, 0.62, 0.68);
      tint(q, 0.5 * bell(at, 0, 0.0012) * ease(1.14, 0.95, c), 0.5, 0.33, 0.32);
      tint(q, 0.85 * bell(at, -0.0001, 0.00055) * ease(1.06, 0.92, c), 0.36, 0.24, 0.24);
    }
    // eyebrows: a soft shade, & hairs over it
    const by = y - f.brow * 1e-4 - own(2) * 0.0026 * ease(0.01, 0.03, x);
    if (by > EYE_Y + 0.004 && by < EYE_Y + 0.034) {
      const out = clamp((x - 0.0135) / 0.039, 0, 1), strand = noise((x - (by - EYE_Y) / lerp(0.7, 5, out)) * 1900, y * 150 + x * 110);
      tone(q, front * brows * (0.9 + 1.15 * strand) * (age ? 0.5 : 1 - 0.18 * woman), 'brow', woman, x, by, age ? 0.8 : 0);
    }
    // eyes: white, iris, pupil & a glint, under the shade of the upper lid; lashes
    const near = Math.abs(ex) < 0.018 && Math.abs(ey) < 0.014, [lidUp, lidDown] = near ? eyeOpening(ex, f) : [0, 0], e = near ? ex / (EYE_WIDE * (1 + f.eyeWide * 1e-3)) : 9;
    if (made) tint(q, 0.5 * bell(ex, 0.002, 0.014) * bell(ey, 0.0075, 0.0035), 0.6, 0.42, 0.45);
    if (Math.abs(e) < 1) {
      const eye = ease(-0.0004, 0.0004, Math.min(lidUp - ey, ey - lidDown)), r = hypot(ex, ey - 0.0003), iris = ease(0.0062, 0.0052, r);
      const white = 0.36 - 0.27 * ease(0.0042, 0, lidUp - ey) - 0.24 * e * e, fibre = (0.6 + 0.6 * noise(Math.atan2(ey, ex) * 9, r * 300)) * (1 - 0.7 * ease(0.0044, 0.006, r)) * (1 + 0.5 * ease(0.001, -0.004, ey));
      cover(q, eye, lerp(white, hue[0] * fibre, iris), lerp(white * 0.86, hue[1] * fibre, iris), lerp(white * 0.8, hue[2] * fibre, iris));
      cover(q, eye * ease(0.0028, 0.002, r), 0.004, 0.004, 0.004);
      tint(q, eye * iris * ease(0.0036, 0.0006, lidUp - ey), 0.35, 0.35, 0.35);
      cover(q, eye * ease(0.0011, 0.0004, hypot(s.x < 0 ? ex + 0.0017 : ex - 0.0017, ey - 0.0018)), 0.7, 0.72, 0.75);
      tint(q, eye * bell(ex, -0.0135, 0.0022), 0.95, 0.55, 0.5);
      q.h *= 1 - eye;
    }
    if (Math.abs(e) < 1.14) {
      const wing = lidUp + (e > 0.8 ? (e - 0.8) * 0.003 * (woman + made) : 0);
      tint(q, 0.85 * ease(0.0016 + 0.0004 * woman + 0.0005 * made, 0, Math.abs(ey - wing - 0.0003)) * ease(-0.92, -0.1, e) * (woman ? 1 : 0.75), 0.14, 0.1, 0.09);
      tint(q, 0.6 * bell(ey, lidDown - 0.0003, 0.001 + 0.0003 * made), 0.45, 0.32, 0.31);
      tint(q, 0.45 * bell(ey, lidUp + 0.0038, 0.001) * ease(1.1, 0.8, Math.abs(e)), 0.6, 0.48, 0.46); // (the lid's crease)
    }
    // Beards: denser on the chin & under the nose, thin on the cheeks, none beside the lower lip
    const hair = Math.max(beard, stubble);
    if (hair && y < 1.665) {
      const uneven = 0.004 * (noise(s.x * 70, y * 70) - 0.5), cheek = 1.597 + 0.052 * ease(0.03, 0.072, x) + uneven;
      const jaw = ease(cheek + 0.013, cheek - 0.009, y) * ease(1.53, 1.556, y) * ease(0.56, 0.44, a);
      const tash = ease(up - 0.001, up + 0.002, at) * ease(0.0215, 0.0125, at + 0.22 * x + uneven) * ease(0.04, 0.026, x) * (1 - 0.35 * bell(x, 0, 0.002)) * (beard ? 1 : 0.5);
      const beside = bell(x, 0.031, 0.0065) * ease(1.622, 1.608, y) * ease(1.585, 1.597, y);
      const bare = Math.max(lips, 0.55 * bell(x, 0.013, 0.005) * bell(at, down - 0.0045, 0.0032)), there = Math.max(jaw, tash, 0.85 * beside) * (1 - bare);
      const hairs = 0.6 * noise(s.x * 1300 + y * 500, y * 340) + 0.4 * noise(s.x * 2100 - y * 600, y * 500 + 9);
      const full = beard ? clamp(there * 1.35 - 0.4 * hairs * (1.25 - there), 0, 1) * 0.84 : there * stubble * (1 - 0.6 * deep) * (0.4 + 0.7 * noise(s.x * 1600, y * 1600));
      const [r, g, b] = age ? [0.6, 0.6, 0.62] : beard ? [0.15, 0.115, 0.1] : [0.34, 0.32, 0.31];
      tint(q, full, r, g, b);
      if (beard) dark(q, 1 + 0.5 * full * (hairs - 0.45));
    }
  }
  // the roots of the hair: single hairs beyond its line, shadow behind it
  const up = Math.atan2(s.y - 1.7, hypot(s.x, s.z + 0.004)), beyond = f.roots(Math.abs((round * 180) / PI)) - (up * 180) / PI;
  if (beyond < 9) {
    const hairs = 0.7 * noise(round * 160 + 0.15 * beyond, up * 14) + 0.3 * noise(round * 330, up * 30);
    tint(q, 0.6 * clamp(ease(6.5, 0, beyond) * (0.7 + 0.9 * hairs) - 0.4 * ease(0, 6, beyond), 0, 1), ...(age ? [0.62, 0.62, 0.64] : [0.15, 0.115, 0.1]));
  }
}
const skin = (q, s) => dark(q, 0.93 + 0.1 * fbm(s.x * 60, s.y * 60) + 0.05 * (grain(s.i, s.j) - 0.5));

// Freckles: one in every other square, each somewhere else in it, larger & darker or less
const spots = (x, y) => { const i = Math.floor(x), j = Math.floor(y), r = grain(i + 31, j + 400); return r < 0.5 ? 0 : 1.6 * (r - 0.3) * ease(0.1 + 0.28 * r, 0.1, hypot(x - i - 0.35 - 0.3 * grain(j, i + 9), y - j - 0.35 - 0.3 * grain(i, j + 77))); };

// ---- Hair ----
// Locks `n` round the head: how close to the middle of one u is (0 to 1), & a number of its own
const lock = (u, n, seed) => { const at = u * n, i = Math.floor(at); return [1 - Math.abs(2 * (at - i) - 1), grain(i, seed)]; };
// How each kind runs: wave (sideways), gaps (how much is missing all over), curl, ragged (how uneven it ends), short (how
// many locks follow each other from the crown to the ends)
const strands = ({ wave = 0, gaps = 0, curl = 0, ragged = 0.1, short = 0, many = 150, edge = 0 }) => (q, s) => {
  const bend = (wave * (2.4 * noise(s.u * 13, s.v * 2.2) + 0.4 * noise(s.u * 40, s.v * 5)) + short * 0.5 * noise(s.u * 40, s.v * 6)) / many, u = s.u + bend, v = s.v * (1 + short * 2.5);
  let there;
  if (curl) {
    const c = fbm(s.u * 95, s.v * 42), d = noise(s.u * 260, s.v * 120);
    dark(q, (0.32 + 1.3 * c * (0.4 + d)) * lerp(1, 0.72, ease(0.7, 1, s.v)));
    there = c * 0.6 + d * 0.4;
    q.h = 0.003 * c;
  } else {
    // single hairs, in locks of two sizes that come together & part, with a band of light over the crown's curve
    const fine = noise(u * many * 2.9, v * 1.6), hairs = noise(u * many * 1.25 + 0.6 * noise(s.u * many * 0.3, v * 2), v * 1.1 + 40);
    const broad = noise(u * many * 0.2 + 1.5 * noise(s.u * 19, v * 1.3), v * 0.9 + 9), locks = noise(u * many * 0.55 + 0.8 * noise(s.u * 40, v * 1.8), v * 1.3 + 21);
    const at = s.v + 0.09 * (broad - 0.5) + 0.06 * (hairs - 0.5), light = short ? bell(at, 0.4, 0.17) : bell(at, 0.27, 0.1) + 0.35 * bell(at, 0.72, 0.13);
    dark(q, 0.78 * (1 + 0.42 * (fine - 0.5) + 0.28 * (hairs - 0.5) + 0.34 * (locks - 0.5) + 0.42 * (broad - 0.5)) * (1 + 0.85 * light * (0.2 + 0.5 * hairs + 0.4 * fine + 0.5 * broad)) * lerp(short ? 0.8 : 0.66, 1, ease(0, 0.12, s.v)) * lerp(1, 0.78, ease(0.75, 1, s.v)));
    there = 0.55 * noise(u * many * 2.9, v * 0.8) + 0.37 * hairs + 0.08 * locks;
    q.h = 0.0011 * broad + 0.0004 * locks;
  }
  // locks end in points, some sooner than others
  const fine = short && !gaps ? 2.6 : short ? 1.8 : 1, [m1, o1] = lock(u, many * 0.55 * fine, 3), [m2, o2] = lock(u + 0.31 / many, many * 1.1 * fine, 4);
  const ends = curl ? 1 - ragged * noise(s.u * 460, 3) : 1 - ragged * Math.min(o1 + 1.1 * (1 - m1), 0.35 + o2 + 0.8 * (1 - m2));
  const thinner = edge * ease(0.035, 0, Math.min(s.u, 1 - s.u)) * ease(0.12, 0.3, s.v); // (single hairs beside the face)
  q.m = clamp(0.5 + Math.min((there + 0.12 - 0.62 * thinner - gaps * (short ? ease(0.5, 0.8, s.v) : ease(0.1, 0.45, s.v)) * 0.86) * 5, (ends - s.v) * 26 + 1.2 * (Math.max(there, 0.25) - 0.4)), 0, 1);
};

// ---- Cloth ----
const weave = (q, s, k = 0.1) => dark(q, 1 - k / 2 + k * grain(s.i, s.j));
// Soft creases all over: how deep (metres), how wide apart
const crumple = (q, s, depth, scale = 14) => { q.h += depth * folds(s.x * scale + 3, s.y * scale * 0.8 + s.z * scale * 0.6); };
const seam = (q, d, k = 0.55) => { const l = ink(d, 0.0007); dark(q, 1 - k * l); q.h -= 0.0012 * l; };
const stitches = (q, d, along, r, g, b) => cover(q, ink(d, 0.0006) * (Math.sin(along * 1300) > -0.3 ? 0.75 : 0), r, g, b, 0);
const button = (q, x, y, r, tone) => {
  const d = hypot(x, y);
  if (d < r * 1.6) { cover(q, ease(r + 0.0014, r - 0.0012, d), tone, tone, tone, 0); q.h += 0.0007 * ease(r, r * 0.8, d); dark(q, 1 - 0.4 * ink(d - r, 0.0007)); }
};
// Stripes (across what `y` runs along) & checks, in lighter or darker shades of the dye
const stripes = (q, y, wide, k) => cover(q, k * ease(-0.12, 0.12, Math.sin((y * 2 * PI) / wide) - 0.35), 0.6, 0.6, 0.57);
const checks = (q, x, y) => {
  const band = (t) => { const f = Math.abs((t / 0.066 - Math.floor(t / 0.066)) - 0.5) * 0.066; return [ease(0.0165, 0.0155, f), ink(f - 0.026, 0.0011)]; };
  const [a, la] = band(x), [b, lb] = band(y), twill = 0.94 + 0.12 * (Math.sin((x + y) * 2400) > 0 ? 1 : 0);
  dark(q, (1 - 0.55 * a) * (1 - 0.55 * b) * 1.25 * twill);
  cover(q, 0.5 * Math.max(la, lb), 0.55, 0.5, 0.42);
};
const arm = (s) => ({ d: 1.44 - s.y, a: (s.u - 0.5) * 2 * PI }); // how far down a sleeve, and round it
const sleeveOf = (cuff, style = () => {}) => (q, s) => {
  style(q, s, arm(s));
  if (cuff) seam(q, (1 - s.v) * 0.58 - cuff);
};

const WHITE = 0.74;
const suitFront = vNeck(1.17), coatFront = vNeck(1.26, 0.07), jacketFront = openFront(0.062);

// The front of a tailored jacket: a shirt & tie in its V, lapels, buttons, pockets
function tailored(q, s, { v, low, long = false, tied = true }) {
  const { x, y, z } = s, ax = Math.abs(x), at = v(y);
  weave(q, s, 0.09);
  dark(q, 0.97 + 0.06 * noise(x * 700, y * 40));
  crumple(q, s, 0.0045, 9);
  if (z > 0) {
    const under = ease(0.0022, -0.0022, ax - at) * ease(low - 0.002, low + 0.002, y), depth = Math.min(0.02, at - ax);
    const inside = () => {
      const shade = 0.55 + 0.45 * ease(0, 0.014, depth);
      if (long) cover(q, under, 0.42 * shade, 0.4 * shade, 0.38 * shade); // (a scarf)
      else cover(q, under, WHITE * shade, WHITE * shade, WHITE * shade);
      if (tied && !long) {
        const tie = 0.009 + 0.026 * ease(1.47, 1.2, y) + 0.006 * ease(1.462, 1.485, y), line = ease(0.001, -0.001, ax - tie);
        const stripe = ease(-0.3, 0.3, Math.sin((x + y) * 420));
        cover(q, line * under, lerp(0.02, 0.09, stripe) * shade, lerp(0.025, 0.03, stripe) * shade, lerp(0.07, 0.05, stripe) * shade);
        dark(q, 1 - 0.5 * ink(ax - tie, 0.0012) * under - 0.5 * ink(y - 1.462, 0.0012) * line);
      }
      dark(q, 1 - 0.4 * bell(ax - at, 0.0005, 0.0035)); // (the shade of the edge)
    };
    if (under < 1) {
      // lapels, notched
      const wide = 0.062 * ease(low, low + 0.09, y) * ease(1.5, 1.44, y) + 0.016 * ease(low, low + 0.05, y), notch = 1.405 + (ax - at) * 0.35;
      const edge = at + wide * (Math.abs(y - notch) < 0.006 ? 0.55 : 1);
      if (y > low) {
        q.h += 0.0035 * ease(0.001, -0.002, ax - edge);
        dark(q, 1 - 0.5 * ink(ax - edge - 0.001, 0.0016) - 0.35 * ink(y - notch, 0.001) * (ax < edge ? 1 : 0));
      } else seam(q, x - 0.018 - (long ? 0.03 : 0.05 * ease(1.02, 0.86, y) ** 2), 0.75);
      for (const by of long ? [1.22, 1.08, 0.94] : [1.15, 1.04]) for (const bx of long ? [-0.03, 0.06] : [0.006]) button(q, x - bx, y - by, 0.0085, 0.03);
    }
    if (under > 0) inside();
    const slant = y - (long ? 0.98 : 1.0) - 0.12 * (ax - 0.11);
    if (ax > 0.075 && ax < 0.148) { q.h += 0.002 * box(ax, slant, 0.075, 0.148, -0.045, 0); dark(q, 1 - 0.6 * ink(slant, 0.0016)); }
    if (!long) dark(q, 1 - 0.6 * ink(y - 1.345 - 0.1 * (x - 0.1), 0.0014) * box(x, 0, 0.07, 0.135, -1, 1));
  } else seam(q, x);
  seam(q, Math.abs(z + 0.03) + (ax > 0.1 ? 0 : 1), 0.3);
}
function denim(q, s, fade = 1) {
  weave(q, s, 0.22);
  dark(q, 0.86 + 0.26 * noise(s.x * 900 + s.y * 900, s.y * 220) * 0.6 + 0.14 * fbm(s.x * 30, s.y * 14));
  const pale = fade * (0.55 * ease(0.01, 0.05, s.z) * (0.4 + 0.6 * fbm(s.x * 40, s.y * 9)));
  cover(q, 0.3 * pale, 1.5, 1.5, 1.45, 1);
}
const collar = (q, s) => { weave(q, s, 0.08); dark(q, 1 - 0.25 * ease(0.35, 0.1, s.v)); };
const ribs = (q, across, k = 0.0012) => { q.h += k * Math.abs(Math.sin(across)); };
const knitted = (q, s, across) => {
  const cable = Math.abs(((across * 9 + 40.5) % 1) - 0.5);
  dark(q, 0.9 + 0.16 * noise(across * 160, s.y * 210) + 0.05 * grain(s.i, s.j));
  q.h += 0.0008 * Math.abs(Math.sin(across * 260 + Math.sin(s.y * 420) * 0.9)) + 0.0016 * ease(0.5, 0.2, cable) * (0.6 + 0.4 * Math.sin(s.y * 160 + (across > 0 ? 2 : 0)));
};

const leather = (q, s, shine = 1) => { dark(q, 0.85 + 0.2 * fbm(s.x * 120, s.z * 60 + s.y * 80) + 0.25 * shine * bell(s.z, 0.17, 0.04) * ease(0.03, 0.05, s.y)); };
// (the rings of a shoe: its sole up to 2/8, then a seam, its upper up to 7/8 & the inside)
const soleOf = (r, g = r, b = r) => (q, s) => { const on = ease(0.262, 0.245, s.v); cover(q, on, r, g, b); dark(q, (1 - 0.6 * ink(s.v - 0.262, 0.014)) * (1 - 0.35 * ease(0.16, 0.12, s.v)) * (1 - 0.6 * ease(0.88, 0.93, s.v))); return on > 0.5; };
const laces = (q, s, tone, from = 0.045, to = 0.112) => { // (& the tongue under them)
  const x = Math.abs(s.x - 0.088), on = box(s.z, 0, from, to, -1, 1) * ease(0.3, 0.45, s.v) * ease(0.9, 0.87, s.v);
  dark(q, 1 - 0.35 * on * ink(x - 0.0165, 0.0016));
  const k = on * ease(0.0165, 0.0145, x), bar = ease(-0.1, 0.35, Math.sin(s.z * 620));
  dark(q, 1 - 0.3 * k * (1 - bar));
  cover(q, k * bar, tone, tone, tone);
};

// How far round a trunk from the middle of its front (so that patterns go on round its sides): 13 checks for all of it
const round = (s, r = (0.066 * 13) / (2 * PI)) => Math.atan2(s.x, s.z * 1.35) * r;

// What wearing it does to cloth: broad creases lit from above, & shade where the body is close to itself
const ridges = (along, across) => fbm(along, across + 0.16) - fbm(along, across);
const WORN = {
  arm: (q, s) => {
    const a = (s.u - 0.5) * 2 * PI, elbow = bell(s.v, 0.52, 0.16) + 0.6 * bell(s.v, 0.93, 0.08);
    dark(q, 1 + (0.5 + 1.3 * elbow) * ridges(s.u * 5 + s.v * 4, s.v * 17 - s.u * 3));
    dark(q, (1 - 0.34 * bell(a, -PI / 2, 1) * ease(1.05, 0.3, s.v)) * (1 - 0.12 * bell(Math.abs(a), PI, 0.8)));
  },
  trunk: (q, s) => {
    const x = Math.abs(s.x), side = s.x < 0 ? 7 : 0, waist = 0.5 + bell(s.y, 1.06, 0.1) + 0.5 * ease(0.08, 0.16, x);
    dark(q, 1 + 0.75 * waist * ridges((x * 0.5 + s.y) * 6 + side, (s.y * 0.75 - x) * 15 + side));
    dark(q, 1 - 0.4 * bell(Math.abs(Math.atan2(s.x, s.z)), PI / 2, 0.42) * ease(1.45, 1.36, s.y) * ease(0.85, 1.25, s.y));
    dark(q, 1 - 0.12 * bell(s.y, 1.2, 0.09) * ease(0, 0.06, s.z) + 0.06 * bell(s.y, 1.38, 0.06) - 0.4 * ease(1.492, 1.52, s.y)); // (under the collar)
  },
  legs: (q, s) => {
    const x = Math.abs(s.x) - 0.09, near = bell(s.y, 0.86, 0.07) + 0.7 * bell(s.y, 0.5, 0.07) + 1.1 * ease(0.24, 0.1, s.y);
    dark(q, 1 + (0.35 + 1.1 * near) * ridges(x * 9 + s.y * 5 + 3, s.y * 16 - Math.abs(x) * 14));
    dark(q, (1 - 0.4 * ease(-0.01, -0.06, x) * ease(0.3, 0.65, s.y) * ease(0.85, 0.74, s.y)) * (1 - 0.14 * ease(0, -0.05, s.z)));
  }
};
const wornAs = (name) => (/^bare|^cuff/.test(name) ? null : /Sleeve$/.test(name) ? WORN.arm : /^(suit|blazer|coat|shirt|striped|flannel|blouse|tee|hoodie|knit|jacket|dress)$/.test(name) ? WORN.trunk : /^(trousers|chinos|jeans|joggers|leggings|shorts)(Hips)?$/.test(name) ? WORN.legs : null);

const LOCKS = strands({ wave: 1.1, ragged: 0.16 });
const PAINT = {
  face,
  skin,
  bareArm: skin,
  bareLeg: (q, s) => { skin(q, s); tint(q, 0.3 * bell(s.y, 0.5, 0.03) * ease(0, 0.04, s.z), 0.85, 0.7, 0.68); },
  hand: (q, s) => { skin(q, s); tint(q, 0.35 * ease(0.6, 1, s.v), 0.95, 0.75, 0.72); },
  finger: (q, s) => { // (knuckles, a nail, redder tips)
    skin(q, s);
    const back = bell(s.u, 0.75, 0.2);
    tint(q, 0.45 * ease(0.65, 1, s.v) + 0.3 * back * (bell(s.v, 0.5, 0.07) + bell(s.v, 0.06, 0.09)), 0.95, 0.72, 0.68);
    dark(q, 1 - 0.28 * back * (bell(s.v, 0.47, 0.018) + bell(s.v, 0.53, 0.018)) - 0.2 * bell(s.u, 0.25, 0.2) * (bell(s.v, 0.5, 0.025) + bell(s.v, 0.25, 0.025)));
    const nail = hypot((s.u - 0.75) / 0.13, (s.v - 0.88) / 0.085);
    tint(q, 0.5 * bell(nail, 1.05, 0.14), 0.7, 0.5, 0.47); tint(q, ease(1, 0.85, nail), 1.16, 1.06, 1.05); tint(q, ease(1, 0.85, nail) * ease(0.93, 0.95, s.v), 1.1, 1.2, 1.2);
  },
  ear: (q, s) => {
    skin(q, s);
    const k = Math.min(7, Math.floor(s.v * 8)), r = lerp(EAR_RINGS[k], EAR_RINGS[k + 1], s.v * 8 - k), [x, y] = earPoint(s.u, Math.min(r, 1)), on = ease(-12.5, -7, x);
    tint(q, 1, 0.84, 0.82, 0.8); // (as the side of the face)
    if (r > 1) return dark(q, lerp(1, 0.75, on));
    const h = earHeight(x, y), near = (earHeight(x - 2, y) + earHeight(x + 2, y) + earHeight(x, y - 2) + earHeight(x, y + 2)) / 4;
    dark(q, clamp(1 + 0.3 * (earHeight(x, y - 0.7) - earHeight(x, y + 0.7)) + 0.16 * (h - near), 0.55, 1.2));
    const deep = ease(0, -6, h);
    tint(q, on * 0.75, 1.02, 0.84, 0.8); // (thin & full of blood)
    tint(q, 0.8 * deep, 0.56, 0.4, 0.37);
    tint(q, 0.55 * bell(hypot((x + 5.5) / 3, (y + 4) / 4), 0, 1), 0.3, 0.19, 0.17); // (the way in)
    tint(q, 0.4 * on * ease(-16, -26, y), 1.06, 0.9, 0.88);
  },
  // where hair gets shorter & thinner into the skin
  hairFade: (q, s) => { const hairs = 0.62 * noise(s.u * 560 + 1.2 * noise(s.u * 60, s.v * 4), s.v * 5) + 0.38 * grain(s.i, s.j >> 1); dark(q, 0.52 + 0.3 * noise(s.u * 300, s.v * 3)); q.m = clamp(0.5 + (hairs - lerp(0, 0.86, ease(0.55, 1, s.v))) * 5, 0, 1); },
  hairBuzz: (q, s) => { const k = noise(s.u * 330, s.v * 150); dark(q, 0.55 + 0.5 * k); q.m = clamp(0.5 + (0.35 * k + 0.65 * grain(s.i, s.j) - 0.9 * ease(0.92, 1, s.v)) * 4, 0, 1); },
  hairShort: strands({ wave: 0.8, short: 1, ragged: 0.035, many: 240 }),
  hairLong: strands({ wave: 0.5, many: 260, edge: 1 }), hairLongWisps: strands({ wave: 0.5, gaps: 0.42, ragged: 0.2, many: 260 }),
  hairWaves: strands({ wave: 3, many: 260, edge: 1 }), hairWavesWisps: strands({ wave: 2.6, gaps: 0.42, ragged: 0.2, many: 260 }),
  hairWavy: strands({ wave: 1.9, ragged: 0.06, short: 0.7 }),
  hairCurly: strands({ curl: 1, ragged: 0.05 }),
  hairAfro: strands({ curl: 1, ragged: 0.012 }), hairFringe: strands({ wave: 0.5, short: 0.4, ragged: 0.07, many: 260 }),
  hairBack: strands({ wave: 0.4, ragged: 0.02, many: 210 }), hairKnot: strands({ wave: 1 }), hairLocks: (q, s) => { LOCKS(q, s); cover(q, ease(0.17, 0.155, s.v) * ease(0.085, 0.1, s.v), 0.16, 0.16, 0.18, 1); },
  knitHat: (q, s) => { dark(q, 0.92 + 0.12 * grain(s.i, s.j)); ribs(q, s.u * 210); seam(q, s.v - 0.72, 0.4); q.h += 0.004 * ease(0.71, 0.74, s.v); },
  cap: (q, s) => {
    weave(q, s);
    for (let k = 0; k < 3; k++) seam(q, (((s.u * 6 + 0.5) % 1) - 0.5) * 0.06, 0.12);
    cover(q, ease(0.017, 0.015, hypot(s.x, s.y - 1.768)) * ease(0.012, 0.011, hypot(s.x, s.y - 1.768)) * (s.z > 0 ? 1 : 0), 0.7, 0.68, 0.62);
  },
  peak: (q, s) => { weave(q, s); q.h += 0.0008 * Math.sin(s.v * 40); },

  suit: (q, s) => tailored(q, s, { v: suitFront, low: 1.17 }),
  blazer: (q, s) => tailored(q, s, { v: suitFront, low: 1.17, tied: false }),
  suitSleeve: sleeveOf(0, (q, s) => { weave(q, s, 0.09); crumple(q, s, 0.005, 12); for (let k = 0; k < 3; k++) if (s.z < 0 && s.x > 0.27) button(q, s.z + 0.04, s.v - 0.83 - k * 0.035, 0.006, 0.03); }),
  blazerSleeve: sleeveOf(0, (q, s) => { weave(q, s, 0.09); crumple(q, s, 0.005, 12); }),
  coat: (q, s) => { tailored(q, s, { v: coatFront, low: 1.26, long: true }); dark(q, 0.94 + 0.12 * noise(s.x * 260, s.y * 260)); },
  coatSleeve: sleeveOf(0.06, (q, s) => { weave(q, s, 0.09); dark(q, 0.94 + 0.12 * noise(s.x * 260, s.y * 260)); crumple(q, s, 0.005, 10); }),
  shirt: (q, s) => {
    weave(q, s, 0.05); crumple(q, s, 0.006, 11);
    if (s.z > 0) {
      seam(q, Math.abs(s.x) - 0.016, 0.3);
      for (let y = 1.44; y > 1; y -= 0.085) button(q, s.x, s.y - y, 0.0052, 0.6);
      q.h += 0.0016 * box(s.x, s.y, 0.055, 0.135, 1.24, 1.35);
      dark(q, 1 - 0.35 * ink(Math.max(Math.abs(s.x - 0.095) - 0.04, Math.abs(s.y - 1.295) - 0.055), 0.0009));
    } else seam(q, s.y - 1.4, 0.35);
  },
  shirtSleeve: sleeveOf(0.06, (q, s) => { weave(q, s, 0.05); crumple(q, s, 0.007, 12); }),
  blouse: (q, s) => { weave(q, s, 0.04); crumple(q, s, 0.008, 9); if (s.z > 0) { if (Math.abs(s.x) < vNeck(1.36, 0.05)(s.y)) dark(q, 0.55); else { seam(q, Math.abs(s.x) - 0.012, 0.25); for (let y = 1.35; y > 1; y -= 0.07) button(q, s.x, s.y - y, 0.0045, 0.7); } } },
  blouseSleeve: sleeveOf(0.05, (q, s) => { weave(q, s, 0.04); crumple(q, s, 0.008, 10); }),
  tee: (q, s) => {
    weave(q, s, 0.05); crumple(q, s, 0.006, 8);
    seam(q, s.v - 0.035, 0.35); seam(q, (0.955 - s.v) * 0.6, 0.25);
    const x = s.x, y = s.y - 1.29;
    if (s.z > 0 && Math.abs(x) < 0.085 && Math.abs(y) < 0.075) { // a print: a skyline in a ring
      const r = hypot(x, y), wear = 0.75 + 0.25 * noise(x * 900, y * 900), roof = -0.02 + 0.055 * grain(Math.floor(x * 95) + 40, 3) * (1 - r * 9);
      const on = Math.max(ink(r - 0.066, 0.0022), r < 0.062 && y < roof && y > -0.034 && Math.abs(((x * 95 + 40) % 1) - 0.5) < 0.44 ? 1 : 0);
      cover(q, on * wear * 0.9, 0.62, 0.6, 0.55);
    }
  },
  striped: (q, s) => { stripes(q, s.y, 0.034, 0.92 * ease(1.47, 1.46, s.y)); weave(q, s, 0.06); crumple(q, s, 0.006, 8); seam(q, s.v - 0.035, 0.35); seam(q, (0.955 - s.v) * 0.6, 0.25); },
  stripedSleeve: sleeveOf(0.012, (q, s, { d }) => { stripes(q, d, 0.034, 0.92); weave(q, s, 0.06); crumple(q, s, 0.006, 12); }),
  flannel: (q, s) => {
    checks(q, round(s), s.y); crumple(q, s, 0.006, 10);
    if (s.z > 0) { seam(q, Math.abs(s.x) - 0.017, 0.35); for (let y = 1.44; y > 0.92; y -= 0.09) button(q, s.x, s.y - y, 0.0055, 0.5); for (const k of [-1, 1]) dark(q, 1 - 0.35 * ink(Math.max(Math.abs(s.x - k * 0.095) - 0.042, Math.abs(s.y - 1.295) - 0.055), 0.001)); }
  },
  flannelSleeve: sleeveOf(0.06, (q, s, { a, d }) => { checks(q, a * 0.044, d); crumple(q, s, 0.007, 12); }),
  teeSleeve: sleeveOf(0, (q, s) => { weave(q, s, 0.05); crumple(q, s, 0.004, 14); seam(q, (0.9 - s.v) * 0.2, 0.25); }),
  hoodie: (q, s) => {
    weave(q, s, 0.13); crumple(q, s, 0.008, 8);
    if (s.v > 0.93) ribs(q, s.u * 420); else seam(q, (s.v - 0.925) * 0.6);
    if (s.z > 0) {
      const ax = Math.abs(s.x), pocket = Math.max(ax - 0.125 + 0.55 * Math.max(0, s.y - 1.03), s.y - 1.11, 0.96 - s.y);
      q.h += 0.004 * ease(0.002, -0.002, pocket); dark(q, 1 - 0.55 * ink(pocket, 0.0015));
      cover(q, ink(ax - 0.035 - 0.004 * Math.sin(s.y * 40), 0.0028) * box(0, s.y, -1, 1, 1.29, 1.49), 0.62, 0.62, 0.6);
    }
  },
  hoodieSleeve: sleeveOf(0.05, (q, s) => { weave(q, s, 0.13); crumple(q, s, 0.008, 10); if (s.v > 0.92) ribs(q, s.u * 170); }),
  puffer: (q, s) => {
    dark(q, 0.96 + 0.05 * grain(s.i, s.j) + 0.05 * noise(s.x * 60, s.y * 60));
    const t = (s.y - 0.93) / 0.075, l = Math.abs(t - Math.round(t)) * 0.075;
    q.h += 0.0035 * (1 - ease(0, 0.016, l)) * -1 + 0.0035 * folds(s.x * 34, s.y * 11) * ease(0.03, 0.004, l);
    dark(q, 1 - 0.55 * ink(l, 0.0009));
    if (s.z > 0) { cover(q, ink(s.x, 0.0035), 0.03, 0.03, 0.032); cover(q, ink(s.x, 0.001) * 0.7, 0.3, 0.3, 0.3); dark(q, 1 - 0.4 * ink(Math.abs(s.x) - 0.011, 0.001)); }
  },
  pufferSleeve: sleeveOf(0.02, (q, s, { d }) => {
    dark(q, 0.96 + 0.05 * grain(s.i, s.j));
    const t = (s.v * 0.608 - 0.03) / 0.075, l = Math.abs(t - Math.round(t)) * 0.075;
    q.h += -0.0035 * (1 - ease(0, 0.016, l)) + 0.0035 * folds(s.u * 12, d * 11) * ease(0.03, 0.004, l);
    dark(q, 1 - 0.55 * ink(l, 0.0009));
  }),
  knit: (q, s) => { if (s.v > 0.92) { weave(q, s); ribs(q, s.u * 420); } else knitted(q, s, s.z > 0 ? s.x : s.x + 3); crumple(q, s, 0.004, 7); },
  knitSleeve: sleeveOf(0, (q, s, { a }) => { if (s.v > 0.9) { weave(q, s); ribs(q, s.u * 170); } else knitted(q, s, a * 0.05); crumple(q, s, 0.005, 10); }),
  jacket: (q, s) => { // denim, open over a white tee
    const ax = Math.abs(s.x), at = jacketFront(s.y);
    const under = s.z > 0 ? ease(0.0022, -0.0022, ax - at) : 0, shirt = () => {
      const shade = 0.42 + 0.58 * ease(0, 0.03, at - ax);
      cover(q, under, WHITE * shade, WHITE * shade * 0.99, WHITE * shade * 0.97);
      dark(q, 1 - 0.35 * bell(ax - at, 0.0005, 0.0035));
    };
    if (under === 1) { crumple(q, s, 0.005, 9); shirt(); return; }
    denim(q, s, 0.8); crumple(q, s, 0.006, 12);
    const line = (d) => { seam(q, d, 0.4); stitches(q, d - 0.003, s.x + s.y, 0.42, 0.26, 0.1); };
    line(s.y - (s.z > 0 ? 1.36 : 1.38)); line((s.v - 0.93) * 0.55);
    if (s.z > 0) {
      if (s.y < 1.465) line(ax - at - 0.022); if (s.y < 1.36) line(ax - 0.12 + 0.18 * (1.36 - s.y));
      const f = Math.max(Math.abs(ax - 0.118) - 0.034, s.y - 1.36, 1.325 - s.y - 0.2 * (0.034 - Math.abs(ax - 0.118)));
      q.h += 0.002 * ease(0.001, -0.001, f); dark(q, 1 - 0.4 * ink(f, 0.001));
      for (let y = 1.42; y > 0.95; y -= 0.09) button(q, ax - at - 0.011, s.y - y, 0.0065, 0.35);
      button(q, ax - 0.118, s.y - 1.332, 0.005, 0.35);
    }
    if (under) shirt();
  },
  jacketSleeve: sleeveOf(0.05, (q, s) => { denim(q, s, 0.6); crumple(q, s, 0.007, 12); stitches(q, (1 - s.v) * 0.58 - 0.054, s.u * 0.3, 0.42, 0.26, 0.1); }),
  dress: (q, s) => { flowers(q, round(s, 0.12), s.y); crumple(q, s, 0.004, 9); seam(q, s.v - 0.02, 0.3); },
  dressSleeve: (q, s) => { flowers(q, s.z, s.y + 0.4); seam(q, (0.92 - s.v) * 0.1, 0.3); },
  dressSkirt: (q, s) => { flowers(q, round(s, 0.16), s.y); q.h += 0.007 * folds(s.u * 26, s.v * 1.1); },
  skirt: (q, s) => { weave(q, s, 0.08); q.h += 0.004 * folds(s.u * 9, s.v * 2.2); seam(q, (0.93 - s.v) * 0.5, 0.25); if (s.z < 0) seam(q, s.x); },
  flannelCollar: (q, s) => { checks(q, s.u * 0.42, s.v * 0.07 + 0.01); collar(q, s); },
  shirtCollar: collar, ownCollar: collar, cuff: collar, standCollar: collar,
  lapel: (q, s) => { weave(q, s, 0.09); dark(q, 1 - 0.3 * ease(0.35, 0.1, s.v)); },
  hood: (q, s) => { weave(q, s, 0.13); dark(q, 1 - 0.5 * ease(0.4, 0.05, s.v)); q.h += 0.004 * folds(s.u * 9, s.v * 2); seam(q, (s.v - 0.55) * 0.1, 0.3); },
  ribbing: (q, s) => { weave(q, s); ribs(q, s.u * 230); },

  trousersHips: (q, s) => waistband(q, s, () => { weave(q, s, 0.08); crumple(q, s, 0.004, 9); }, 0.03),
  trousers: (q, s) => { weave(q, s, 0.08); crumple(q, s, 0.0045, 8); const c = ink(s.x - 0.09, 0.0016); if (s.z > 0) { q.h += 0.003 * c; dark(q, 1 + 0.12 * c); } seam(q, s.z + (s.x > 0.12 ? 0 : 1), 0.4); },
  chinosHips: (q, s) => waistband(q, s, () => { weave(q, s, 0.1); crumple(q, s, 0.005, 10); }, 0.09),
  chinos: (q, s) => { weave(q, s, 0.1); crumple(q, s, 0.006, 9); seam(q, s.z + (s.x > 0.12 ? 0 : 1), 0.45); },
  shorts: (q, s) => { weave(q, s, 0.1); crumple(q, s, 0.006, 8); seam(q, s.z + (s.x > 0.12 ? 0 : 1), 0.45); seam(q, (0.93 - s.v) * 0.4, 0.35); },
  jeansHips: (q, s) => waistband(q, s, () => { denim(q, s, 0.7); crumple(q, s, 0.005, 12); }, 0.05, true),
  jeans: (q, s) => {
    denim(q, s); crumple(q, s, 0.007, 10);
    if (s.z < 0.01) q.h += 0.005 * folds(s.x * 8, s.y * 42) * bell(s.y, 0.49, 0.05); // (behind the knee)
    cover(q, 0.35 * bell(s.y, 0.52, 0.07) * bell(s.x, 0.09, 0.035) * ease(0.02, 0.05, s.z) * (0.5 + 0.5 * noise(s.x * 200, s.y * 60)), 1.45, 1.45, 1.4, 1);
    const side = s.z + (s.x > 0.1 ? 0.004 : 0);
    seam(q, side, 0.5); if (s.x < 0.09) stitches(q, side - 0.0035, s.y, 0.4, 0.25, 0.1);
    stitches(q, (0.945 - s.v) * 0.9, s.u * 0.4, 0.4, 0.25, 0.1);
  },
  leggings: (q, s) => { weave(q, s, 0.06); dark(q, 0.95 + 0.1 * ease(0, 0.05, s.z)); crumple(q, s, 0.002, 16); },
  leggingsHips: (q, s) => { weave(q, s, 0.06); crumple(q, s, 0.002, 16); },
  joggers: (q, s) => { weave(q, s, 0.12); crumple(q, s, 0.008, 9); if (s.v > 0.93) ribs(q, s.u * 120); },
  joggersHips: (q, s) => { weave(q, s, 0.12); crumple(q, s, 0.006, 9); },

  dressShoe: (q, s) => { leather(q, s); if (!soleOf(0.03)(q, s)) { seam(q, s.z - 0.142 + 3 * (s.x - 0.088) ** 2, 0.5); laces(q, s, 0.03, 0.05, 0.1); } },
  sneaker: (q, s) => {
    dark(q, 0.92 + 0.12 * noise(s.x * 400, s.z * 400));
    if (soleOf(0.66, 0.65, 0.62)(q, s)) return dark(q, 1 - 0.25 * ink(s.v - 0.2, 0.008));
    const toe = s.z - 0.15 + 8 * (s.x - 0.088) ** 2, back = s.z + 0.035 - (s.y - 0.05) * 0.4;
    dark(q, 1 + 0.1 * ease(0, 0.003, toe) - 0.12 * ease(0, -0.003, back)); seam(q, toe, 0.45); seam(q, back, 0.45);
    laces(q, s, 0.7);
    cover(q, 0.9 * ease(0.0045, 0.003, Math.abs(s.y - 0.052 + 0.32 * (s.z - 0.02))) * ease(0, 0.003, s.z + 0.022) * ease(0.062, 0.059, s.z) * ease(0.9, 0.87, s.v), 0.7, 0.7, 0.68);
  },
  bootFoot: (q, s) => { leather(q, s, 0.6); if (!soleOf(0.035, 0.03, 0.027)(q, s)) { seam(q, s.z - 0.14 + 4 * (s.x - 0.088) ** 2, 0.4); laces(q, s, 0.1, 0.045, 0.11); } },
  shaft: (q, s) => { leather(q, s, 0); q.h += 0.004 * folds(s.x * 16, s.y * 22); seam(q, s.z + 0.01, 0.4); seam(q, (s.v - 0.04) * 0.3, 0.4); },
  flat: (q, s) => { leather(q, s); soleOf(0.03)(q, s); },
  foot: (q, s) => { skin(q, s); tint(q, 0.3, 0.95, 0.8, 0.78); }
};
// Waistband, belt, fly & pockets
function waistband(q, s, cloth, belt, rivets) {
  cloth();
  const y = s.y - 1.005;
  if (s.z > 0) {
    if (y < 0) { seam(q, s.x - 0.012 - 0.03 * ease(-0.09, -0.13, y), 0.5); if (rivets) cover(q, 0.3 * ink(s.x - 0.03 + 0.25 * Math.max(0, -y - 0.09), 0.0016), 0.4, 0.25, 0.1); }
    const pocket = Math.abs(s.x) - 0.1 + (rivets ? 0.012 / Math.max(0.02, 0.09 + y) - 0.15 : 0.35 * y);
    if (y < 0) { seam(q, pocket, 0.6); if (rivets) cover(q, 0.3 * ink(pocket + 0.004, 0.0016), 0.4, 0.25, 0.1); }
  } else {
    seam(q, s.x, 0.5);
    const px = Math.abs(s.x) - 0.082, pocket = Math.max(Math.abs(px) - 0.055, y + 0.055, -0.19 - y + Math.abs(px) * 0.25);
    dark(q, 1 - 0.5 * ink(pocket, 0.0012)); q.h += 0.0015 * ease(0.001, -0.001, pocket);
  }
  const on = box(0, y, -1, 1, -0.002, 0.036); // the belt
  if (on > 0) {
    const k = 0.35 + 0.9 * noise(s.x * 90, y * 300);
    cover(q, on, belt * 0.5 * k, belt * 0.32 * k, belt * 0.2 * k);
    q.h += 0.003 * on;
    if (s.z > 0) cover(q, on * ink(Math.max(Math.abs(s.x) - 0.022, Math.abs(y - 0.017) - 0.015), 0.0024), 0.5, 0.45, 0.35);
  }
}
function flowers(q, x, y) {
  dark(q, 0.95 + 0.05 * noise(x * 500, y * 500));
  const i = Math.floor(x * 30), j = Math.floor(y * 30);
  for (let b = j - 1; b <= j + 1; b++) for (let a = i - 1; a <= i + 1; a++) {
    const r = grain(a + 7, b + 90);
    if (r < 0.35) continue;
    const dx = x * 30 - a - 0.2 - 0.6 * grain(a, b), dy = y * 30 - b - 0.2 - 0.6 * grain(b + 50, a), d = hypot(dx, dy), petal = 0.17 + 0.2 * r * Math.abs(Math.cos(Math.atan2(dy, dx) * 2.5 + r * 9));
    if (d > 0.45) continue;
    cover(q, ease(petal + 0.03, petal - 0.03, d), 0.72, 0.6 - 0.25 * r, 0.55 - 0.2 * r);
    cover(q, ease(0.09, 0.06, d), 0.55, 0.33, 0.05);
  }
}

/** Lays the tiles out in rows, giving each its x & y; returns the picture's height */
function layOut(tiles) {
  let x = 0, y = 0, tall = 0;
  for (const t of [...tiles].sort((a, b) => b.h - a.h || b.w - a.w)) {
    if (x + t.w > WIDTH) { x = 0; y += tall; tall = 0; }
    t.x = x; t.y = y;
    x += t.w;
    tall = Math.max(tall, t.h);
  }
  return Math.ceil((y + tall) / 64) * 64;
}

const ENCODE = Uint8Array.from({ length: 4097 }, (_, i) => {
  const c = i / 4096;
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
});

/** Paints a tile as sRGB bytes, with a border that keeps its neighbours out of its smaller copies */
function paintTile(t) {
  const data = new Uint8Array(t.w * t.h * 4), paint = PAINT[t.f ? 'face' : t.name], worn = wornAs(t.name), w = t.w - 2 * GUTTER, h = t.h - 2 * GUTTER, { nu, nv, points: P } = t;
  const color = new Float32Array(w * h * 4), relief = new Float32Array(w * h);
  const q = { r: 1, g: 1, b: 1, m: 1, h: 0 }, s = { x: 0, y: 0, z: 0, u: 0, v: 0, i: 0, j: 0, t, f: t.f };
  for (let j = 0; j < h; j++) {
    const v = j / (h - 1), b = Math.min(nv - 2, Math.floor(v * (nv - 1))), fv = v * (nv - 1) - b;
    for (let i = 0; i < w; i++) {
      const u = i / (w - 1), a = Math.min(nu - 2, Math.floor(u * (nu - 1))), fu = u * (nu - 1) - a, o = (b * nu + a) * 3, p = o + nu * 3;
      const k0 = (1 - fu) * (1 - fv), k1 = fu * (1 - fv), k2 = (1 - fu) * fv, k3 = fu * fv;
      s.x = P[o] * k0 + P[o + 3] * k1 + P[p] * k2 + P[p + 3] * k3;
      s.y = P[o + 1] * k0 + P[o + 4] * k1 + P[p + 1] * k2 + P[p + 4] * k3;
      s.z = P[o + 2] * k0 + P[o + 5] * k1 + P[p + 2] * k2 + P[p + 5] * k3;
      s.u = u; s.v = v; s.i = i; s.j = j;
      q.r = q.g = q.b = q.m = 1; q.h = 0;
      paint(q, s);
      worn?.(q, s);
      const c = (j * w + i) * 4;
      color[c] = q.r; color[c + 1] = q.g; color[c + 2] = q.b; color[c + 3] = q.m;
      relief[j * w + i] = q.h;
    }
  }
  // Light from above on the relief, & less of it in the hollows. A pixel is this tall (m):
  const c = (nv >> 1) * nu + (nu >> 1), e = c + nu, tall = (Math.hypot(P[e * 3] - P[c * 3], P[e * 3 + 1] - P[c * 3 + 1], P[e * 3 + 2] - P[c * 3 + 2]) * (nv - 1)) / h || 0.002;
  const hair = t.name.startsWith('hair');
  for (let j = 0; j < t.h; j++) for (let i = 0; i < t.w; i++) {
    const x = clamp(i - GUTTER, 0, w - 1), y = clamp(j - GUTTER, 0, h - 1), at = y * w + x, o = (j * t.w + i) * 4;
    const up = relief[Math.max(0, y - 1) * w + x], down = relief[Math.min(h - 1, y + 1) * w + x], left = relief[y * w + Math.max(0, x - 1)], right = relief[y * w + Math.min(w - 1, x + 1)];
    const slope = (down - up) / (2 * tall), side = (right - left) / (2 * tall);
    const far = (relief[Math.max(0, y - 5) * w + x] + relief[Math.min(h - 1, y + 5) * w + x] + relief[y * w + Math.max(0, x - 5)] + relief[y * w + Math.min(w - 1, x + 5)]) / 4;
    const light = clamp((1 + 0.75 * slope - 0.25 * Math.abs(side) + 45 * (relief[at] - far)), 0.35, 1.6);
    const m = color[at * 4 + 3], k = light / (hair ? DYE_RANGE : lerp(1, DYE_RANGE, m));
    for (let n = 0; n < 3; n++) data[o + n] = ENCODE[clamp(color[at * 4 + n] * k, 0, 1) * 4096 + 0.5 | 0];
    data[o + 3] = Math.round(clamp(m, 0, 1) * 255);
  }
  return data;
}

/** Where in a picture this tall the point (u, v) of a tile is */
const place = (t, u, v, height) => [(t.x + GUTTER + 0.5 + u * (t.w - 2 * GUTTER - 1)) / WIDTH, (t.y + GUTTER + 0.5 + v * (t.h - 2 * GUTTER - 1)) / height];

/** Shares the tiles out among `count` painters, so that they finish together (faces take three times as long as the rest) */
function shareOut(tiles, count) {
  const work = Array.from({ length: count }, () => ({ tiles: [], time: 0 })), time = (t) => t.w * t.h * (t.f ? 3 : 1);
  for (const t of [...tiles].sort((a, b) => time(b) - time(a))) {
    const least = work.reduce((a, b) => (b.time < a.time ? b : a));
    least.tiles.push(t);
    least.time += time(t);
  }
  return work.map((w) => w.tiles);
}

/** Turns what sculptPeople() made into the arrays a crowd draws, without the points that no level of detail uses */
function packPeople({ position, normal, uv, skin, index: all, models, tiles }) {
  const height = layOut(tiles), used = [], at = new Int32Array(skin.length / 4).fill(-1);
  const index = all.map((level) => level.map((i) => (at[i] < 0 ? (at[i] = used.push(i) - 1) : at[i]))), n = used.length;
  const out = { position: new Int16Array(n * 4), normal: new Int8Array(n * 4), uv: new Uint16Array(n * 2), skin: new Uint8Array(n * 4) };
  used.forEach((from, i) => {
    for (let k = 0; k < 4; k++) out.skin[i * 4 + k] = skin[from * 4 + k];
    for (let k = 0; k < 3; k++) {
      out.position[i * 4 + k] = Math.round((position[from * 4 + k] / 2) * 32767);
      out.normal[i * 4 + k] = Math.round(normal[from * 3 + k] * 127);
    }
    out.position[i * 4 + 3] = position[from * 4 + 3];
    const [s, t] = place(uv[from * 3], uv[from * 3 + 1], uv[from * 3 + 2], height);
    out.uv[i * 2] = Math.round(s * 65535);
    out.uv[i * 2 + 1] = Math.round(t * 65535);
  });
  return { ...out, index, models, tiles, height };
}

export { WIDTH, packPeople, DYE_RANGE, layOut, place, paintTile, shareOut };
