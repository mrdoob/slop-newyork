import { PI, clamp, lerp, ease, curve } from './modelling.js';
import {
  EYE_X, EYE_Y, NOSE_Y, MOUTH_Y, MOUTH_X, NARROW, vNeck, openFront, faceHeight, faceRelief, eyeOpening, lipEdges
} from './people-models.js';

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
const bell = (x, at, w) => { const t = (x - at) / w; return t > 3 || t < -3 ? 0 : Math.exp(-t * t); };
// How much of a pixel is within w of a line that is d away
const ink = (d, w) => ease(w + 0.0009, w - 0.0004, Math.abs(d));
const box = (x, y, x0, x1, y0, y1) => ease(-0.0008, 0.0008, Math.min(x - x0, x1 - x, y - y0, y1 - y));
const folds = (x, y, k = 0) => (1 - Math.abs(2 * fbm(x + 2.4 * noise(y * 0.7, x * 0.4 + k), y + k) - 1)) ** 3;

// q: what is painted: r, g, b, m (dyed or not; hair: there or not), h (relief, metres)
const tint = (q, k, r, g, b) => { q.r *= lerp(1, r, k); q.g *= lerp(1, g, k); q.b *= lerp(1, b, k); };
const dark = (q, k) => { q.r *= k; q.g *= k; q.b *= k; };
const cover = (q, k, r, g, b, m = 0) => { q.r = lerp(q.r, r, k); q.g = lerp(q.g, g, k); q.b = lerp(q.b, b, k); q.m = lerp(q.m, m, k); };

// ---- Skin ----
// How the tones of a face differ from its cheeks', on average: [x, y, how wide & high, men's red, green, blue, women's]
const TONES = [
  [0.0225, 1.6797, 0.0085, 0.005, 0.42, 0.34, 0.3, 0.6, 0.52, 0.5], [0.034, 1.6815, 0.016, 0.0042, 0.62, 0.57, 0.54, 0.6, 0.52, 0.5], // the eyes' sockets, lids
  [0.0155, 1.672, 0.0055, 0.009, 0.62, 0.55, 0.5, 0.76, 0.7, 0.67], [0.031, 1.6675, 0.015, 0.0042, 0.62, 0.52, 0.52, 0.66, 0.55, 0.56], // beside the nose, under the eyes
  [0.0135, 1.652, 0.0048, 0.014, 0.78, 0.69, 0.65, 0.88, 0.82, 0.81], [0.0182, 1.6375, 0.003, 0.006, 0.8, 0.7, 0.69, 0.88, 0.8, 0.79], // the nose's sides & wings
  [0, 1.6312, 0.0145, 0.0035, 0.7, 0.6, 0.6, 0.78, 0.68, 0.68], [0, 1.643, 0.007, 0.008, 1.09, 1.05, 1.06, 1.07, 1.03, 1.03], // under its tip & on it
  [0, 1.62, 0.013, 0.007, 0.9, 0.87, 0.87, 0.95, 0.91, 0.89], [0, 1.5945, 0.016, 0.0045, 0.64, 0.52, 0.49, 0.8, 0.68, 0.66], // over & under the lips
  [0.0275, 1.6065, 0.004, 0.0035, 0.72, 0.62, 0.58, 0.8, 0.74, 0.7], [0.043, 1.648, 0.02, 0.016, 1.02, 0.98, 0.98, 1.03, 0.95, 0.94] // the mouth's corners, cheeks
];
const LIPS = [[[0.62, 0.4, 0.43], [0.86, 0.64, 0.8]], [[0.7, 0.38, 0.47], [0.9, 0.56, 0.74]]]; // men's upper & lower, women's

function face(q, s) {
  const { f } = s, { beard = 0, stubble = 0, age = 0, made = 0, woman = 0, freckles = 0, iris: hue = [0.05, 0.025, 0.012] } = f;
  const x = Math.abs(s.x) / (woman ? NARROW : 1), y = faceHeight(s.v), a = Math.abs(s.u - 0.5) * 2; // (a: 0 at the front, 1 at the back)
  const front = ease(0.03, 0.055, s.z), round = Math.atan2(s.x, s.z + 0.004), w = round * 0.085; // (w: metres along the skin)
  if (y > 1.782 || (s.z < -0.05 && y > 1.65)) { dark(q, 0.4); return; } // (hair is on it)
  const ex = x - EYE_X - f.eyes, ey = y - EYE_Y - ex * f.slant, my = y - MOUTH_Y;
  // blotches & pores
  dark(q, 0.95 + 0.1 * (1 - 0.5 * made) * fbm(w * 70 + 5, y * 70) + 0.08 * (1 - 0.6 * made) * (noise(w * 900, y * 900) - 0.5) + 0.05 * (grain(s.i, s.j) - 0.5));
  tint(q, 0.5 * fbm(w * 38, y * 38 + 9), 1.03, 0.88, 0.86);
  // what blood, bone & shade do to its tones
  const redder = 1 + 0.3 * made;
  if (front > 0) for (const t of TONES) {
    const k = front * bell(x, t[0], t[2]) * bell(y, t[1], t[3]);
    if (k > 0.01) tint(q, k, t[4 + 3 * woman], t[5 + 3 * woman], t[6 + 3 * woman] ** redder);
  }
  tint(q, 0.6 * front * ease(1.7, 1.725, y), 1.03, 1.06, 1.1);
  tint(q, ease(0.05, 0.07, x) * ease(1.58, 1.62, y), 0.84, 0.82, 0.8);
  tint(q, ease(0.028, 0.05, x + (1.6 - y) * 0.5) * ease(1.618, 1.59, y), 0.78, 0.76, 0.72);
  const under = ease(1.574, 1.56, y) * ease(1.5, 1.54, y); // (the chin's shade on the neck)
  tint(q, under * ease(0.95, 0.4, a), 0.62, 0.55, 0.52);
  if (!woman) tint(q, 0.45 * ease(1.63, 1.612, y) * ease(1.55, 1.565, y) * ease(0.6, 0.4, a), 0.88, 0.93, 0.95);
  if (freckles && front > 0) tint(q, freckles * front * ease(0.7, 0.78, noise(s.x * 620, y * 620)) * bell(y, 1.652, 0.02) * ease(0.065, 0.045, x), 0.74, 0.58, 0.46);
  if (front > 0) {
    q.h += 0.4 * faceRelief(x, y, f, woman);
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
    // nostrils
    if (x < 0.022) tint(q, front * bell(x, 0.0082 + f.wings * 0.6, 0.0042 + f.wings * 0.3) * bell(y, 1.6325, 0.002), 0.4, 0.27, 0.25);
    // lips, soft at their edges, & the dark between them
    const mouthX = MOUTH_X + f.mouth, mouth = x < 0.05 && Math.abs(my) < 0.025, [up, down, line] = mouth ? lipEdges(x, f.lips, mouthX) : [0, 0, 0], c = x / mouthX, at = my - line;
    let lips = 0;
    if (mouth) {
      const crisp = made ? 0.0007 : 0.001, [upper, lower] = LIPS[woman];
      lips = ease(1.03, 0.86, c) * ease(down - 1.2 * crisp, down + 1.2 * crisp, at) * ease(up + crisp, up - crisp, at);
      const low = ease(0.0006, -0.0022, at), wet = 1 + 0.14 * bell(at, 0.5 * down, 0.0018) * bell(x, 0.004, 0.009) - 0.13 * noise(s.x * 1300, y * 90);
      const lipTone = (n) => lerp(upper[n], lower[n], low) * wet * (made ? [0.92, 0.62, 0.68][n] : 1);
      tint(q, lips * (woman ? 0.95 : 0.85), lipTone(0), lipTone(1), lipTone(2));
      tint(q, bell(at, 0, 0.0012) * ease(1.14, 0.95, c), 0.5, 0.33, 0.32);
      tint(q, 0.85 * bell(at, -0.0001, 0.00055) * ease(1.06, 0.92, c), 0.36, 0.24, 0.24);
    }
    // eyebrows: a soft shade, & hairs over it
    if (ey > 0.004 && ey < 0.032) {
      const t = (x - 0.0135) / 0.039, k = clamp(t, 0, 1), by = y - 1.6893 - 0.0012 * woman - (0.0036 + 0.0008 * woman) * Math.sin(k ** 0.9 * 2.6) + 0.0032 * k * k;
      const thick = (0.0036 - 0.0011 * woman) * ease(-0.05, 0.22, t) * ease(1.06, 0.4, t) ** 0.7, lean = lerp(0.4, 3, k);
      const strand = noise((x - by / lean) * 1500, y * 130 + x * 90), there = t > -0.05 && t < 1.06 ? ease(thick + 0.0021, thick - 0.0019, Math.abs(by)) : 0;
      const [r, g, b] = age ? [0.5, 0.5, 0.52] : [0.17, 0.125, 0.1];
      tint(q, front * there * clamp(0.42 - 0.08 * woman + 0.6 * strand, 0, 0.95), r, g, b);
    }
    // eyes: white, iris, pupil & a glint, under the shade of the upper lid; lashes
    const near = Math.abs(ex) < 0.018 && Math.abs(ey) < 0.014, [lidUp, lidDown] = near ? eyeOpening(ex, woman) : [0, 0], e = near ? ex / 0.0145 : 9;
    if (made) tint(q, 0.5 * bell(ex, 0.002, 0.014) * bell(ey, 0.0075, 0.0035), 0.6, 0.42, 0.45);
    if (Math.abs(e) < 1) {
      const eye = ease(-0.0004, 0.0004, Math.min(lidUp - ey, ey - lidDown)), r = Math.hypot(ex, ey - 0.0003), iris = ease(0.0062, 0.0052, r);
      const white = 0.4 - 0.27 * ease(0.0042, 0, lidUp - ey) - 0.24 * e * e, fibre = (0.6 + 0.6 * noise(Math.atan2(ey, ex) * 9, r * 300)) * (1 - 0.7 * ease(0.0044, 0.006, r)) * (1 + 0.5 * ease(0.001, -0.004, ey));
      cover(q, eye, lerp(white, hue[0] * fibre, iris), lerp(white * 0.86, hue[1] * fibre, iris), lerp(white * 0.8, hue[2] * fibre, iris));
      cover(q, eye * ease(0.0028, 0.002, r), 0.004, 0.004, 0.004);
      tint(q, eye * iris * ease(0.0036, 0.0006, lidUp - ey), 0.35, 0.35, 0.35);
      cover(q, eye * ease(0.0011, 0.0004, Math.hypot(s.x < 0 ? ex + 0.0017 : ex - 0.0017, ey - 0.0018)), 0.7, 0.72, 0.75);
      tint(q, eye * bell(ex, -0.0135, 0.0022), 0.95, 0.55, 0.5);
      q.h *= 1 - eye;
    }
    if (Math.abs(e) < 1.14) {
      const wing = lidUp + (e > 0.8 ? (e - 0.8) * 0.003 * (woman + made) : 0);
      tint(q, 0.85 * ease(0.0016 + 0.0004 * woman + 0.0005 * made, 0, Math.abs(ey - wing - 0.0003)) * ease(-1.1, -0.6, e), 0.14, 0.1, 0.09);
      tint(q, 0.6 * bell(ey, lidDown - 0.0003, 0.001 + 0.0003 * made), 0.45, 0.32, 0.31);
      tint(q, 0.45 * bell(ey, lidUp + 0.0038, 0.001) * ease(1.1, 0.8, Math.abs(e)), 0.6, 0.48, 0.46); // (the lid's crease)
    }
    // Beards: denser on the chin & under the nose, thin on the cheeks, none beside the lower lip
    const hair = Math.max(beard, stubble);
    if (hair && y < 1.665) {
      const uneven = 0.006 * (noise(s.x * 160, y * 160) - 0.5), cheek = 1.597 + 0.052 * ease(0.03, 0.072, x) + uneven;
      const jaw = ease(cheek + 0.013, cheek - 0.009, y) * ease(1.53, 1.556, y) * ease(0.56, 0.44, a);
      const tash = ease(up - 0.0006, up + 0.003, at) * ease(0.0205, 0.0125, at + 0.22 * x + uneven) * ease(0.04, 0.026, x) * (1 - 0.35 * bell(x, 0, 0.002)) * (beard ? 1 : 0.5);
      const beside = bell(x, 0.031, 0.0065) * ease(1.622, 1.608, y) * ease(1.585, 1.597, y);
      const bare = Math.max(lips, 0.55 * bell(x, 0.013, 0.005) * bell(at, down - 0.0045, 0.0032)), there = Math.max(jaw, tash, 0.85 * beside) * (1 - bare);
      const hairs = 0.6 * noise(s.x * 1300 + y * 500, y * 340) + 0.4 * noise(s.x * 2100 - y * 600, y * 500 + 9);
      const full = beard ? clamp(there * 1.4 - 0.9 * hairs * (1.25 - there), 0, 1) * 0.86 : there * stubble * (0.4 + 0.7 * noise(s.x * 1600, y * 1600));
      const [r, g, b] = age ? [0.6, 0.6, 0.62] : beard ? [0.15, 0.115, 0.1] : [0.34, 0.32, 0.31];
      tint(q, full, r, g, b);
      if (beard) dark(q, 1 + 0.5 * full * (hairs - 0.45));
    }
  }
  // the roots of the hair: single hairs beyond its line, shadow behind it
  const up = Math.atan2(s.y - 1.7, Math.hypot(s.x, s.z + 0.004)), beyond = f.roots(Math.abs((round * 180) / PI)) - (up * 180) / PI;
  if (beyond < 9) {
    const hairs = 0.7 * noise(round * 160 + 0.15 * beyond, up * 14) + 0.3 * noise(round * 330, up * 30);
    tint(q, 0.93 * clamp(ease(7, -3, beyond) * (0.6 + 1.1 * hairs) - 0.45 * ease(-4, 5, beyond), 0, 1), ...(age ? [0.62, 0.62, 0.64] : [0.2, 0.15, 0.125]));
  }
}
const skin = (q, s) => dark(q, 0.93 + 0.1 * fbm(s.x * 60, s.y * 60) + 0.05 * (grain(s.i, s.j) - 0.5));

// ---- Hair ----
// Locks `n` round the head: how close to the middle of one u is (0 to 1), & a number of its own
const lock = (u, n, seed) => { const at = u * n, i = Math.floor(at); return [1 - Math.abs(2 * (at - i) - 1), grain(i, seed)]; };
// How each kind runs: wave (sideways), gaps (how much is missing all over), curl, ragged (how uneven it ends), short (how
// many locks follow each other from the crown to the ends)
const strands = ({ wave = 0, gaps = 0, curl = 0, ragged = 0.1, short = 0, many = 150 }) => (q, s) => {
  const bend = (wave * (2.4 * noise(s.u * 17, s.v * 3.1) + 0.5 * noise(s.u * 52, s.v * 8)) + short * 0.7 * noise(s.u * 60, s.v * 12)) / many, u = s.u + bend, v = s.v * (5 + short * 4);
  let shine, there;
  if (curl) {
    const c = fbm(s.u * 95, s.v * 42), d = noise(s.u * 260, s.v * 120);
    shine = 0.32 + 1.3 * c * (0.4 + d);
    there = c * 0.6 + d * 0.4;
    q.h = 0.003 * c;
  } else {
    const fine = noise(u * many * 3.4, v * 0.9), hairs = noise(u * many * 1.3, v * 0.7), [mid, own] = lock(u + 0.004 * noise(s.u * 40, v), many * 0.42, 5 + Math.floor(short * s.v * 3 + grain(Math.floor(u * many * 0.42), 9)));
    shine = (0.34 + 0.5 * fine + 0.34 * hairs + 0.22 * own) * (0.8 + 0.2 * ease(0, 0.5, mid)) + 0.2 * bell(s.v, 0.42, 0.16);
    there = 0.55 * noise(u * many * 2.9, v * 0.5) + 0.37 * hairs + 0.08 * own;
    q.h = 0.0004 * mid + 0.0004 * hairs;
  }
  dark(q, shine * lerp(1, 0.72, ease(0.7, 1, s.v)));
  // locks end in points, some sooner than others
  const [m1, o1] = lock(u, many * 0.55, 3), [m2, o2] = lock(u + 0.31 / many, many * 1.1, 4);
  const ends = curl ? 1 - ragged * noise(s.u * 210, 3) : 1 - ragged * Math.min(o1 + 1.1 * (1 - m1), 0.35 + o2 + 0.8 * (1 - m2));
  q.m = clamp(0.5 + Math.min((there - gaps * ease(0.1, 0.45, s.v) * 0.86) * 5, (ends - s.v) * 26 + 1.2 * (there - 0.4)), 0, 1);
};

// ---- Cloth ----
const weave = (q, s, k = 0.1) => dark(q, 1 - k / 2 + k * grain(s.i, s.j));
// Soft creases all over: how deep (metres), how wide apart
const crumple = (q, s, depth, scale = 14) => { q.h += depth * folds(s.x * scale + 3, s.y * scale * 0.8 + s.z * scale * 0.6); };
const seam = (q, d, k = 0.55) => { const l = ink(d, 0.0007); dark(q, 1 - k * l); q.h -= 0.0012 * l; };
const stitches = (q, d, along, r, g, b) => cover(q, ink(d, 0.0006) * (Math.sin(along * 1300) > -0.3 ? 0.75 : 0), r, g, b, 0);
const button = (q, x, y, r, tone) => {
  const d = Math.hypot(x, y);
  if (d < r * 1.6) { cover(q, ease(r + 0.0006, r - 0.0006, d), tone, tone, tone, 0); q.h += 0.0007 * ease(r, r * 0.8, d); dark(q, 1 - 0.4 * ink(d - r, 0.0007)); }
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
    const under = ease(0.001, -0.001, ax - at), depth = Math.min(0.02, at - ax);
    if (under > 0 && y > low) {
      const shade = 0.55 + 0.45 * ease(0, 0.014, depth);
      if (long) cover(q, under, 0.42 * shade, 0.4 * shade, 0.38 * shade); // (a scarf)
      else cover(q, under, WHITE * shade, WHITE * shade, WHITE * shade);
      if (tied && !long) {
        const tie = 0.009 + 0.026 * ease(1.47, 1.2, y) + 0.006 * ease(1.462, 1.485, y), line = ease(0.001, -0.001, ax - tie);
        const stripe = ease(-0.3, 0.3, Math.sin((x + y) * 420));
        cover(q, line * under, lerp(0.02, 0.09, stripe) * shade, lerp(0.025, 0.03, stripe) * shade, lerp(0.07, 0.05, stripe) * shade);
        dark(q, 1 - 0.5 * ink(ax - tie, 0.0012) * under - 0.5 * ink(y - 1.462, 0.0012) * line);
      }
    } else {
      // lapels, notched
      const wide = 0.062 * ease(low, low + 0.09, y) * ease(1.5, 1.44, y) + 0.016 * ease(low, low + 0.05, y), notch = 1.405 + (ax - at) * 0.35;
      const edge = at + wide * (Math.abs(y - notch) < 0.006 ? 0.55 : 1);
      if (y > low) {
        q.h += 0.0035 * ease(0.001, -0.002, ax - edge);
        dark(q, 1 - 0.5 * ink(ax - edge - 0.001, 0.0016) - 0.35 * ink(y - notch, 0.001) * (ax < edge ? 1 : 0));
      } else seam(q, x - 0.018 - (long ? 0.03 : 0.05 * ease(1.02, 0.86, y) ** 2), 0.75);
      for (const by of long ? [1.22, 1.08, 0.94] : [1.15, 1.04]) for (const bx of long ? [-0.03, 0.06] : [0.006]) button(q, x - bx, y - by, 0.0085, 0.03);
    }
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
const soleOf = (high, r, g = r, b = r) => (q, s, wavy = 0) => { const on = ease(high + 0.001, high - 0.001, s.y - wavy); cover(q, on, r, g, b); dark(q, 1 - 0.55 * ink(s.y - high - wavy, 0.0012)); return on; };
const laces = (q, s, tone) => {
  if (s.z > 0.015 && s.z < 0.095 && s.y > 0.05) {
    const x = s.x - 0.09, k = ease(0.024, 0.021, Math.abs(x));
    dark(q, 1 - 0.3 * k);
    cover(q, k * ease(0.2, 0.6, Math.sin(s.z * 480)), tone, tone, tone);
    q.h += 0.0015 * k * Math.max(0, Math.sin(s.z * 480));
  }
};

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
    dark(q, (1 - 0.4 * ease(-0.01, -0.06, x) * ease(0.3, 0.65, s.y) * ease(0.9, 0.76, s.y)) * (1 - 0.14 * ease(0, -0.05, s.z)));
  }
};
const wornAs = (name) => (/^bare|^cuff/.test(name) ? null : /Sleeve$/.test(name) ? WORN.arm : /^(suit|blazer|coat|shirt|blouse|tee|hoodie|knit|jacket|dress)$/.test(name) ? WORN.trunk : /^(trousers|chinos|jeans|joggers|leggings|shorts)(Hips)?$/.test(name) ? WORN.legs : null);

const PAINT = {
  face,
  skin,
  bareArm: skin,
  bareLeg: (q, s) => { skin(q, s); tint(q, 0.3 * bell(s.y, 0.5, 0.03) * ease(0, 0.04, s.z), 0.85, 0.7, 0.68); },
  hand: (q, s) => { skin(q, s); tint(q, 0.35 * ease(0.6, 1, s.v), 0.95, 0.75, 0.72); },
  finger: (q, s) => { skin(q, s); dark(q, 1 - 0.2 * bell(s.v, 0.5, 0.05) - 0.15 * bell(s.v, 0.25, 0.04)); cover(q, box(s.u, s.v, 0.6, 0.9, 0.8, 0.96) * 0.5, 1.25, 1.1, 1.08, 1); },
  ear: (q, s) => {
    skin(q, s);
    // the rim, the ridge inside it that forks at the top, the bowl & the way in
    const a = s.u * 2 * PI, up = Math.cos(a), back = Math.sin(a), r = s.v, fold = 0.5 + 0.07 * Math.sin(a * 2);
    tint(q, 0.7 * bell(r, 0.63 + 0.03 * up, 0.075) * ease(-0.95, -0.4, up) * ease(-0.7, -0.1, back + 0.5 * up), 0.6, 0.4, 0.38);
    tint(q, 0.75 * ease(fold, 0.2, r), 0.5, 0.32, 0.3);
    tint(q, 0.8 * ease(0.26, 0.1, Math.hypot(r * back + 0.17, r * up + 0.1)), 0.25, 0.14, 0.13);
    tint(q, 0.6, 0.95, 0.72, 0.66);
    dark(q, 1 + 0.12 * bell(r, 0.5, 0.05) - 0.25 * ease(0.93, 1, r));
  },
  hairBuzz: (q, s) => { const k = noise(s.u * 330, s.v * 150); dark(q, 0.55 + 0.5 * k); q.m = clamp(0.5 + (0.35 * k + 0.65 * grain(s.i, s.j) - 0.9 * ease(0.86, 1, s.v)) * 4, 0, 1); },
  hairShort: strands({ wave: 0.8, short: 1, ragged: 0.13, many: 190 }), hairShortWisps: strands({ wave: 1.1, gaps: 0.45, ragged: 0.24, short: 1, many: 190 }),
  hairLong: strands({ wave: 0.3, many: 260 }), hairLongWisps: strands({ wave: 0.5, gaps: 0.42, ragged: 0.2, many: 260 }),
  hairWaves: strands({ wave: 2.2, many: 260 }), hairWavesWisps: strands({ wave: 2.6, gaps: 0.42, ragged: 0.2, many: 260 }),
  hairWavy: strands({ wave: 1.9, ragged: 0.2, short: 0.7 }), hairWavyWisps: strands({ wave: 2.3, gaps: 0.42, ragged: 0.32, short: 0.7 }),
  hairCurly: strands({ curl: 1, ragged: 0.08 }), hairCurlyWisps: strands({ curl: 1, gaps: 0.5, ragged: 0.2 }),
  hairBack: strands({ wave: 0.4, ragged: 0.05, many: 210 }), hairKnot: strands({ wave: 1 }), hairLocks: strands({ wave: 1.1, gaps: 0.05, ragged: 0.3 }),
  knitHat: (q, s) => { dark(q, 0.92 + 0.12 * grain(s.i, s.j)); ribs(q, s.u * 210); seam(q, s.v - 0.72, 0.4); q.h += 0.004 * ease(0.71, 0.74, s.v); },
  cap: (q, s) => {
    weave(q, s);
    for (let k = 0; k < 3; k++) seam(q, (((s.u * 6 + 0.5) % 1) - 0.5) * 0.06, 0.12);
    cover(q, ease(0.017, 0.015, Math.hypot(s.x, s.y - 1.768)) * ease(0.012, 0.011, Math.hypot(s.x, s.y - 1.768)) * (s.z > 0 ? 1 : 0), 0.7, 0.68, 0.62);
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
      const r = Math.hypot(x, y), wear = 0.75 + 0.25 * noise(x * 900, y * 900), roof = -0.02 + 0.055 * grain(Math.floor(x * 95) + 40, 3) * (1 - r * 9);
      const on = Math.max(ink(r - 0.066, 0.0022), r < 0.062 && y < roof && y > -0.034 && Math.abs(((x * 95 + 40) % 1) - 0.5) < 0.44 ? 1 : 0);
      cover(q, on * wear * 0.9, 0.62, 0.6, 0.55);
    }
  },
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
    if (s.z > 0 && ax < at) {
      const shade = 0.42 + 0.58 * ease(0, 0.03, at - ax);
      crumple(q, s, 0.005, 9);
      cover(q, 1, WHITE * shade, WHITE * shade * 0.99, WHITE * shade * 0.97);
      return;
    }
    denim(q, s, 0.8); crumple(q, s, 0.006, 12);
    const line = (d) => { seam(q, d, 0.4); stitches(q, d - 0.003, s.x + s.y, 0.42, 0.26, 0.1); };
    line(s.y - (s.z > 0 ? 1.36 : 1.38)); line((s.v - 0.93) * 0.55);
    if (s.z > 0) {
      line(ax - at - 0.022); line(ax - 0.12 + 0.18 * (1.36 - s.y));
      const f = Math.max(Math.abs(ax - 0.118) - 0.034, s.y - 1.36, 1.325 - s.y - 0.2 * (0.034 - Math.abs(ax - 0.118)));
      q.h += 0.002 * ease(0.001, -0.001, f); dark(q, 1 - 0.4 * ink(f, 0.001));
      for (let y = 1.42; y > 0.95; y -= 0.09) button(q, ax - at - 0.011, s.y - y, 0.0065, 0.35);
      button(q, ax - 0.118, s.y - 1.332, 0.005, 0.35);
    }
  },
  jacketSleeve: sleeveOf(0.05, (q, s) => { denim(q, s, 0.6); crumple(q, s, 0.007, 12); stitches(q, (1 - s.v) * 0.58 - 0.054, s.u * 0.3, 0.42, 0.26, 0.1); }),
  dress: (q, s) => { flowers(q, s.x, s.y + s.z * 0.5); crumple(q, s, 0.004, 9); seam(q, s.v - 0.02, 0.3); },
  dressSleeve: (q, s) => { flowers(q, s.z, s.y + 0.4); seam(q, (0.92 - s.v) * 0.1, 0.3); },
  dressSkirt: (q, s) => { flowers(q, s.z > 0 ? s.x : s.x + 0.5, s.y); q.h += 0.007 * folds(s.u * 26, s.v * 1.1); },
  skirt: (q, s) => { weave(q, s, 0.08); q.h += 0.004 * folds(s.u * 9, s.v * 2.2); seam(q, (0.93 - s.v) * 0.5, 0.25); if (s.z < 0) seam(q, s.x); },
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

  dressShoe: (q, s) => { leather(q, s); if (!soleOf(0.012, 0.02)(q, s, 0.012 * ease(0.03, -0.01, s.z))) { seam(q, s.z - 0.135, 0.5); laces(q, s, 0.03); } },
  sneaker: (q, s) => {
    dark(q, 0.92 + 0.12 * noise(s.x * 400, s.z * 400));
    if (soleOf(0.027, 0.66, 0.65, 0.62)(q, s, 0.008 * ease(0.03, -0.06, s.z)) < 1) {
      seam(q, s.z - 0.145 - (s.y - 0.03), 0.45); seam(q, s.z + 0.045 - (s.y - 0.05) * 0.4, 0.35); laces(q, s, 0.7);
      cover(q, ink(s.y - 0.05 - 0.35 * (s.z - 0.01), 0.005) * box(s.z, 0, -0.025, 0.05, -1, 1), 0.7, 0.7, 0.68);
    } else dark(q, 1 - 0.3 * ink(s.y - 0.012, 0.001));
  },
  bootFoot: (q, s) => { leather(q, s, 0.6); if (!soleOf(0.02, 0.018)(q, s, 0.01 * ease(0.03, -0.01, s.z))) { seam(q, s.z - 0.12, 0.4); laces(q, s, 0.12); } },
  shaft: (q, s) => { leather(q, s, 0); q.h += 0.004 * folds(s.x * 16, s.y * 22); seam(q, s.z + 0.01, 0.4); seam(q, (s.v - 0.04) * 0.3, 0.4); },
  flat: (q, s) => { leather(q, s); soleOf(0.007, 0.02)(q, s); if (s.y > 0.05 && s.z < 0.1) dark(q, 0.7); }
};
// Waistband, belt, fly & pockets
function waistband(q, s, cloth, belt, rivets) {
  cloth();
  const y = s.y - 1.005;
  if (s.z > 0) {
    if (y < 0) { seam(q, s.x - 0.012 - 0.03 * ease(-0.09, -0.13, y), 0.5); if (rivets) stitches(q, s.x - 0.03 + 0.25 * Math.max(0, -y - 0.09), y, 0.4, 0.25, 0.1); }
    const pocket = Math.abs(s.x) - 0.1 + (rivets ? 0.012 / Math.max(0.02, 0.09 + y) - 0.15 : 0.35 * y);
    if (y < 0) { seam(q, pocket, 0.6); if (rivets) stitches(q, pocket + 0.004, y, 0.4, 0.25, 0.1); }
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
    const dx = x * 30 - a - 0.2 - 0.6 * grain(a, b), dy = y * 30 - b - 0.2 - 0.6 * grain(b + 50, a), d = Math.hypot(dx, dy), petal = 0.17 + 0.2 * r * Math.abs(Math.cos(Math.atan2(dy, dx) * 2.5 + r * 9));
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
    for (let n = 0; n < 3; n++) data[o + n] = ENCODE[Math.round(clamp(color[at * 4 + n] * k, 0, 1) * 4096)];
    data[o + 3] = Math.round(clamp(m, 0, 1) * 255);
  }
  return data;
}

/** Where in a picture this tall the point (u, v) of a tile is */
const place = (t, u, v, height) => [(t.x + GUTTER + 0.5 + u * (t.w - 2 * GUTTER - 1)) / WIDTH, (t.y + GUTTER + 0.5 + v * (t.h - 2 * GUTTER - 1)) / height];

/** Turns what sculptPeople() made into the arrays a crowd draws */
function packPeople({ position, normal, uv, skin, index, models, tiles }) {
  const height = layOut(tiles), n = skin.length / 4;
  const out = { position: new Int16Array(n * 4), normal: new Int8Array(n * 4), uv: new Uint16Array(n * 2), skin: Uint8Array.from(skin) };
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      out.position[i * 4 + k] = Math.round((position[i * 4 + k] / 2) * 32767);
      out.normal[i * 4 + k] = Math.round(normal[i * 3 + k] * 127);
    }
    out.position[i * 4 + 3] = position[i * 4 + 3];
    const [s, t] = place(uv[i * 3], uv[i * 3 + 1], uv[i * 3 + 2], height);
    out.uv[i * 2] = Math.round(s * 65535);
    out.uv[i * 2 + 1] = Math.round(t * 65535);
  }
  return { ...out, index, models, tiles, height };
}

export { WIDTH, packPeople, DYE_RANGE, layOut, place, paintTile };
