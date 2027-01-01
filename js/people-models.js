import { PI, clamp, lerp, ease, curve, melt, stick } from './modelling.js';
import { MAN, WOMAN, KNOT_COLUMNS, KNOT_ROWS } from './people-heads.js';

// Sculpts the pedestrians: heads out of distance fields, bodies & clothes out of rings around the bones, all in the bind
// pose of pedestrians.js (metres, standing at the origin facing +Z, +X on their left). Heads & outfits are models of
// their own, so that any head goes on any outfit made for its sex.

// What a vertex is made of: which of a person's dyes its colour is multiplied by. HAIR's picture has gaps
const KIND = { SKIN: 0, HAIR: 1, TOP: 2, LEGS: 3, SHOE: 4, INNER: 5, BAG: 6, PLAIN: 7, PHONE: 8, CUP: 9 };
const BONE = { PELVIS: 0, CHEST: 1, HEAD: 2, UPPER_ARM: 3, FOREARM: 4, THIGH: 7, SHIN: 8, FOOT: 9, TOE: 10, HAND: 15 };
const OTHER_SIDE = [0, 1, 2, 5, 6, 3, 4, 11, 12, 13, 14, 7, 8, 9, 10, 16, 15];
const bell = (x, at, width) => Math.exp(-(((x - at) / width) ** 2));
const rows = (table, k) => curve(table.map((row) => [row[0], row[k]]));

// Everything goes into the same buffers; each level of detail has indices of its own, over some of the vertices
const mesh = { position: [], normal: [], uv: [], skin: [], index: [[], [], []] };
const tiles = new Map(); // the parts of the picture: name -> { name, w, h, nu, nv, points, f } (points: the surface it goes on, f: whose face it is)
let model = 0;

/**
 * A surface of nu x nv points: at(u, v, i, j) gives one, v running down (or out along a limb) and u from the back round
 * by the person's right, front and left. bones(x, y, z, u, v) gives [bone, second bone, its share]. `tile`: [name, width,
 * height] in the picture. `lods`: per level how many cells across & down are kept of it, or lists of the columns & rows.
 * `mirror` adds the same on the other side. `half`: only columns up to the middle are made, the rest
 * mirrored. `lined`: it can be seen from behind too, or its first rows up to that one. hidden([left, right column], [upper,
 * lower row]) says which cells never show
 */
function sheet({ nu, nv, at, bones, kind, tile, lods, mirror = false, half = false, flip = false, closed = true, lined = false, soft = false, hidden, face, on }) {
  const P = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const k = nu - 1 - i;
    if (half && k < i) {
      const o = (j * nu + k) * 3;
      P.push(-P[o], P[o + 1], P[o + 2]);
    } else P.push(...at(i / (nu - 1), j / (nv - 1), i, j));
  }
  if (closed) for (let o = 0; o < P.length; o += nu * 3) for (let c = o; c < o + 3; c++) P[c] = P[c + (nu - 1) * 3] = (P[c] + P[c + (nu - 1) * 3]) / 2; // (no gap where it meets itself)
  const N = normals(P, nu, nv, flip, closed);
  if (soft) soften(N, nu, nv);
  face?.(N, P);
  const [name, w, h, f] = tile;
  if (!tiles.has(name)) tiles.set(name, { name, w, h, nu, nv, points: P, f });
  const t = tiles.get(name);
  for (const side of mirror ? [1, -1] : [1]) {
    const first = mesh.skin.length / 4;
    for (let o = 0; o < P.length; o += 3) {
      const c = o / 3, u = (c % nu) / (nu - 1), v = Math.floor(c / nu) / (nv - 1);
      const [a, b, share] = bones(P[o], P[o + 1], P[o + 2], u, v);
      mesh.position.push(P[o] * side, P[o + 1], P[o + 2], kind);
      mesh.normal.push(N[o] * side, N[o + 1], N[o + 2]);
      mesh.uv.push(t, ...(on ? on(c, side) : [u, v]));
      mesh.skin.push(side < 0 ? OTHER_SIDE[a] : a, side < 0 ? OTHER_SIDE[b] : b, Math.round(share * 255), model);
    }
    lods.forEach((lod, level) => {
      if (!lod) return;
      const some = (n, m) => (Array.isArray(n) ? n : Array.from({ length: n + 1 }, (_, i) => Math.round((i / n) * (m - 1))));
      const us = some(lod[0], nu), vs = some(lod[1], nv), index = mesh.index[level];
      const same = (a, b) => Math.abs(P[a * 3] - P[b * 3]) + Math.abs(P[a * 3 + 1] - P[b * 3 + 1]) + Math.abs(P[a * 3 + 2] - P[b * 3 + 2]) < 1e-6;
      const tri = (a, b, c) => {
        if (same(a, b) || same(b, c) || same(a, c)) return;
        if (flip !== side < 0) index.push(first + a, first + c, first + b);
        else index.push(first + a, first + b, first + c);
      };
      for (let j = 1; j < vs.length; j++) for (let i = 1; i < us.length; i++) {
        if (hidden?.([us[i - 1], us[i]], [vs[j - 1], vs[j]])) continue;
        const a = vs[j - 1] * nu + us[i - 1], b = vs[j - 1] * nu + us[i], c = vs[j] * nu + us[i - 1], d = vs[j] * nu + us[i];
        tri(a, c, b);
        tri(b, c, d);
        if (lined === true || (level < 2 && vs[j] <= lined)) { tri(a, b, c); tri(b, d, c); }
      }
    });
  }
  return { P, N };
}

// Light goes on under skin, so that its shape shows less in shades than that of other things does: evens out how it faces,
// & turns what faces down a bit outwards
function soften(N, nu, nv) {
  for (let pass = 0; pass < 2; pass++) {
    const O = N.slice();
    for (let j = 1; j < nv - 1; j++) for (let i = 0; i < nu; i++) {
      const o = (j * nu + i) * 3, l = (j * nu + (i ? i - 1 : nu - 2)) * 3, r = (j * nu + (i < nu - 1 ? i + 1 : 1)) * 3, v = [0, 1, 2].map((c) => O[o + c] * 1.2 + O[l + c] + O[r + c] + O[o - nu * 3 + c] + O[o + nu * 3 + c]);
      if (pass && v[1] < 0) v[1] *= 0.6;
      const n = Math.hypot(...v);
      for (let c = 0; c < 3; c++) N[o + c] = v[c] / n;
    }
  }
}

function normals(P, nu, nv, flip, closed) {
  const N = new Float32Array(P.length);
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const at = (a, b) => (b * nu + a) * 3;
    const l = i ? at(i - 1, j) : closed ? at(nu - 2, j) : at(0, j), r = i < nu - 1 ? at(i + 1, j) : closed ? at(1, j) : at(i, j);
    const t = at(i, Math.max(0, j - 1)), b = at(i, Math.min(nv - 1, j + 1)), o = at(i, j);
    const ux = P[r] - P[l], uy = P[r + 1] - P[l + 1], uz = P[r + 2] - P[l + 2];
    const vx = P[b] - P[t], vy = P[b + 1] - P[t + 1], vz = P[b + 2] - P[t + 2];
    const x = vy * uz - vz * uy, y = vz * ux - vx * uz, z = vx * uy - vy * ux, n = (Math.sqrt(x * x + y * y + z * z) || 1) * (flip ? -1 : 1);
    N[o] = x / n; N[o + 1] = y / n; N[o + 2] = z / n;
  }
  for (let o = 0; o < nu * 3; o += 3) if (Math.hypot(N[o], N[o + 1], N[o + 2]) < 0.5) for (let c = o; c < o + 3; c++) N[c] = N[c + nu * 3]; // (where a parting ends)
  for (const j of [0, nv - 1]) { // a pole faces the way its ring does on average
    const o = j * nu * 3, q = o + 3 * (nu >> 1);
    if (Math.abs(P[o] - P[q]) + Math.abs(P[o + 1] - P[q + 1]) + Math.abs(P[o + 2] - P[q + 2]) > 1e-6) continue;
    const next = (j ? j - 1 : 1) * nu * 3, sum = [0, 0, 0];
    for (let i = 0; i < nu * 3; i++) sum[i % 3] += N[next + i];
    const n = Math.hypot(...sum) || 1;
    for (let i = 0; i < nu * 3; i++) N[o + i] = sum[i % 3] / n;
  }
  return N;
}

// ============================================================================
// HEADS
// ============================================================================
const EYE_Y = 1.6752, EYE_X = 0.0323, NOSE_Y = 1.6392, MOUTH_Y = 1.6082, MOUTH_X = 0.0262, CHIN_Y = 1.5624;
const LEAN = 0.022, lean = (y) => LEAN * ease(1.49, 1.62, y); // how far in front of the shoulders a head is, & a neck on the way there
const NARROW = 0.93; // how wide a woman's features are of a man's

// Where what makes faces differ is: [height, degrees round from the front, how high & how wide it is]
const TRAITS = [
  [1.689, 0, 0.007, 32], [1.664, 0, 0.012, 5], [1.64, 0, 0.007, 5], [1.6365, 9, 0.006, 4], // brow, nose: bridge, tip, wings
  [1.608, 0, 0.011, 16], [1.6215, 3, 0.009, 14], [1.576, 0, 0.011, 16], [1.585, 52, 0.018, 16], // lips, over them, chin, jaw
  [1.627, 45, 0.016, 14], [1.655, 45, 0.016, 16], [1.62, 80, 0.03, 20], [1.7, 75, 0.03, 20], [1.735, 0, 0.03, 45] // cheeks, cheekbones, sides, temples, forehead
];

// How much a face differs from the average one of its sex, in 0.1 mm or thousandths. [brows higher, eyes wider, more open,
// outer corners higher, nose higher, wider, mouth higher, wider, upper lip fuller, lower lip fuller, chin higher, jaw wider,
// chin wider, face wider, mouth's corners higher]
const OWN = ['brow', 'eyeWide', 'eyeOpen', 'eyeTilt', 'noseUp', 'noseWide', 'mouthUp', 'mouthWide', 'upperLip', 'lowerLip', 'chinUp', 'jawWide', 'chinWide', 'faceWide', 'corner'];
const LIKE_PHOTOS = [[0, 125, 110, 0, 20, 10, 0, 30, 0, 0, -60, 0, 25, 0, 6], [9, 185, 110, 2, 25, -45, -20, 40, 40, 20, -90, 15, 50, -50, 11]]; // from the scans to the photos, & to a friendlier look

const APART = [1.9, 1.4, 1, 1.4, 1.7, 1.5, 1.4, 1.3, 1, 1, 1.5, 1.5, 1.4, 1.6, 1.1]; // how much further apart people are than the scans
const SOFTER = [[-6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [-19, -5, -5, -6, 8, 4, 0, -8, 12, 8, 0, 0, 0]]; // & how far out, as TRAITS

/** How many times wider a face is than the average man's at the height y, as a function of x on that one */
function widening(f, y) {
  const nose = f.noseWide * 1e-3 * bell(y, NOSE_Y - 0.002, 0.016), mouth = f.mouthWide * 1e-3 * bell(y, MOUTH_Y, 0.013);
  const face = f.faceWide * 1e-3 * ease(1.6, 1.655, y), jaw = f.jawWide * 1e-3 * ease(1.65, 1.6, y), chin = f.chinWide * 1e-3 * ease(1.6, 1.575, y);
  return (x) => 1 + nose * ease(0.034, 0.016, x) + mouth * ease(0.046, 0.022, x) + face * ease(0.03, 0.065, x) + jaw * ease(0.02, 0.05, x) + (chin && chin * bell(x, 0.03, 0.02));
}
/** Where on the average man's face what is `x` metres from the middle of this one is */
function sameOnAverage(f, x, y) {
  const wide = x / (f.woman ? NARROW : 1), widen = widening(f, y);
  let at = wide;
  for (let k = 0; k < 3; k++) at = wide / widen(at);
  return at;
}

// An ear of 62 mm as seen from its side, x backwards & y up from its middle, both mm: its outline, from the top backwards round
const EAR_X = curve([[0, 1], [0.07, 9], [0.14, 15], [0.21, 18], [0.29, 18.5], [0.37, 16], [0.45, 11.5], [0.52, 8], [0.58, 4.5], [0.64, -1.5], [0.7, -8], [0.77, -12.5], [0.84, -14], [0.9, -12.5], [0.95, -7.5], [1, 1]]);
const EAR_Y = curve([[0, 31], [0.07, 29.5], [0.14, 24.5], [0.21, 17], [0.29, 7], [0.37, -4], [0.45, -14], [0.52, -21.5], [0.58, -27], [0.64, -30.5], [0.7, -28.5], [0.77, -19.5], [0.84, -5], [0.9, 12], [0.95, 25], [1, 31]]);
const EAR_RINGS = [0, 0.28, 0.5, 0.67, 0.8, 0.9, 0.965, 1, 1.1];
const earPoint = (u, r) => [lerp(-1, EAR_X(u), r), lerp(-1, EAR_Y(u), r)];
const along = (x, y, ax, ay, bx, by, w) => { // (a ridge w wide from a to b)
  const dx = bx - ax, dy = by - ay, t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
  return bell(Math.hypot(x - ax - dx * t, y - ay - dy * t), 0, w);
};
const EAR_EDGE = Array.from({ length: 36 }, (_, k) => { const [ax, ay] = earPoint(k / 36, 1), [bx, by] = earPoint((k + 1) / 36, 1); return [ax, ay, bx - ax, by - ay, (bx - ax) ** 2 + (by - ay) ** 2]; });
/** How high an ear's folds are at (x, y), mm */
function earHeight(x, y) {
  let edge = 9999;
  for (let k = 0; k < 36; k++) {
    const [ax, ay, dx, dy, l] = EAR_EDGE[k], t = clamp(((x - ax) * dx + (y - ay) * dy) / l, 0, 1);
    edge = Math.min(edge, (x - ax - dx * t) ** 2 + (y - ay - dy * t) ** 2);
  }
  edge = Math.sqrt(edge);
  const rim = Math.max(ease(6, 13, y), ease(-4, 4, x)) * ease(-24, -13, y), bowl = ease(1.25, 0.3, Math.hypot((x + 2) / 10, (y + 2) / 14));
  return ease(-13.5, -9, x) * (rim * (2.4 * bell(edge, 1.8, 2.6) - 1.1 * bell(edge, 6.5, 3)) + 1.3 * along(x, y, 9, 6, 4, -13, 4) - 5 * bowl + 3.5 * bell(Math.hypot((x + 9) / 3.4, (y + 4.5) / 5.5), 0, 1));
}

// The opening between the eyelids `ex` metres out from the middle of an eye: how far up & down it goes
const LID_UP = curve([[-1, -0.0027], [-0.86, -0.0011], [-0.56, 0.0016], [-0.18, 0.0036], [0.21, 0.0039], [0.56, 0.0029], [0.79, 0.0012], [0.91, -0.0002], [1, -0.0016]]);
const LID_DOWN = curve([[-1, -0.0027], [-0.88, -0.0032], [-0.65, -0.0035], [-0.3, -0.0041], [0.07, -0.0046], [0.43, -0.0046], [0.67, -0.0039], [0.84, -0.003], [1, -0.0016]]);
const EYE_WIDE = 0.0137;
const eyeOpening = (ex, f) => {
  const e = clamp(ex / (EYE_WIDE * (1 + f.eyeWide * 1e-3)), -1, 1), tilt = f.eyeTilt * 0.5e-4 * e, middle = -0.0021 + 0.0006 * e, k = 1 + f.eyeOpen * 0.7e-3;
  return [middle + (LID_UP(e) - middle) * k + tilt, middle + (LID_DOWN(e) - middle) * k + tilt];
};
// The lips `x` metres from the middle of the average mouth: how far up & down from the line between them they go, & where that is
const LIP_UP = curve([[0, 0.0067], [0.12, 0.0074], [0.27, 0.0081], [0.4, 0.0074], [0.56, 0.0058], [0.75, 0.0033], [0.9, 0.0013], [1, 0]]);
const LIP_DOWN = curve([[0, 0.0097], [0.29, 0.0091], [0.55, 0.0071], [0.75, 0.0044], [0.9, 0.0021], [1, 0]]);
const lipEdges = (x, f) => {
  const c = Math.min(1, x / MOUTH_X);
  return [LIP_UP(c) * (1 + f.upperLip * 1e-3), -LIP_DOWN(c) * (1 + f.lowerLip * 1e-3), 0.0003 * bell(x, 0, 0.004) - 0.0004 * bell(x, 0.009, 0.006) + f.corner * 1e-4 * c * c];
};

/** What the lids & lips of a face add to it, metres: at (x, y) on the average man's face */
function faceRelief(x, y, f) {
  let h = 0;
  const ex = x - EYE_X, ey = y - EYE_Y;
  if (Math.abs(ex) < 0.024 && Math.abs(ey) < 0.02) {
    const [up, down] = eyeOpening(ex, f), side = ease(0.021, 0.011, Math.abs(ex));
    h += side * (0.0011 * ease(0.017, 0.006, Math.abs(ey)) + 0.0007 * bell(ey, up + 0.001, 0.0014) - 0.0006 * bell(ey, up + 0.0042, 0.0013) + 0.0004 * bell(ey, down - 0.0012, 0.0014));
    h -= 0.0013 * ease(-0.0003, 0.0009, Math.min(up - ey, ey - down));
  }
  if (x < 0.03 && Math.abs(y - NOSE_Y) < 0.02) { // (the nose's wings, round, in a crease; & the ball of its tip)
    const wing = Math.hypot((x - 0.0128) / 0.0062, (y - NOSE_Y + 0.0012) / 0.0062), behind = ease(-0.6, 0.3, (x - 0.0128) / 0.0062 + 0.35 * (y - NOSE_Y) / 0.0062);
    h += 0.0013 * ease(1.05, 0.35, wing) - 0.0007 * bell(wing, 1.2, 0.24) * behind * ease(-0.0075, -0.003, y - NOSE_Y) + 0.0009 * bell(Math.hypot(x, y - NOSE_Y - 0.001), 0, 0.0065);
  }
  const my = y - MOUTH_Y;
  if (x < MOUTH_X + 0.014 && Math.abs(my) < 0.03) {
    const [up, down, line] = lipEdges(x, f), c = Math.min(1, x / MOUTH_X), full = (1 - c * c) ** 0.8, at = my - line;
    if (at > 0) h += (0.0011 + f.upperLip * 1e-6) * full * bell(at, up * 0.5, up * 0.55 + 0.0004);
    else h += (0.0016 + f.lowerLip * 1e-6) * full * bell(at, down * 0.48, 0.0004 - down * 0.5);
    h -= 0.0011 * ease(1.1, 0.7, x / MOUTH_X) * bell(at, 0, 0.0013) + 0.0003 * bell(x, MOUTH_X, 0.005) * bell(at, -0.0005, 0.005);
    h += ease(up, up + 0.003, at) * ease(0.026, 0.019, at) * (0.0004 * bell(x, 0.0048, 0.0021) - 0.0006 * bell(x, 0, 0.003)); // (the groove under the nose)
  }
  return h;
}

// Where a ray from outside towards the axis of the head at height y0, `up` radians above it & `a` round from the front,
// meets a shape
function onto(field, a, y0, up, reach = 0.2) {
  const sx = Math.sin(a) * Math.cos(up), sy = Math.sin(up), sz = Math.cos(a) * Math.cos(up);
  let t = reach;
  for (let k = 0; k < 24; k++) {
    const d = field(sx * t, y0 + sy * t, sz * t - 0.004);
    if (d < 1e-4 || t < 0.01) break;
    t -= d * 0.92;
  }
  return [sx * t, y0 + sy * t, sz * t - 0.004];
}

// The columns of a face, degrees from the front, & its rows: degrees up from inside the skull, then heights on a man
const COLUMNS = [180, 155, 130, 110, 94, 80, 67, 56, 47, 40, 34.5, 30, 26, 22.5, 19.5, 16.5, 13.5, 11, 8.8, 6.8, 5, 3.3, 1.6, 0];
const SKULL_ROWS = [90, 74, 59, 46, 36, 27, 19, 12, 6];
const FACE_ROWS = [1.701, 1.695, 1.69, 1.6865, 1.683, 1.68, 1.677, 1.674, 1.671, 1.6675, 1.663, 1.658, 1.653, 1.6485, 1.645, 1.642, 1.639, 1.636, 1.633,
  1.63, 1.627, 1.624, 1.6215, 1.619, 1.6165, 1.614, 1.6115, 1.609, 1.6065, 1.604, 1.601, 1.5975, 1.593, 1.588, 1.582, 1.576, 1.57, 1.563, 1.555, 1.545, 1.53];
const NECK = [0.054, 0.0465]; // how thick a man's & a woman's is
const NECK_ROWS = [1.517, 1.503, 1.462]; // (they lie on the shoulders)
const HEAD_NV = SKULL_ROWS.length + FACE_ROWS.length + NECK_ROWS.length, HEAD_NU = COLUMNS.length * 2 - 1;
const bothSides = (columns) => [...columns, ...columns.map((c) => HEAD_NU - 1 - c).reverse()].filter((c, i, all) => c !== all[i - 1]);
const HEAD_LODS = [
  [bothSides([0, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 23]),
    [0, 2, 4, 6, 9, 11, 12, 13, 14, 15, 16, 17, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32, 33, 34, 35, 36, 37, 38, 40, 42, 44, 45, 47, 49, 50, 51, 52]],
  [bothSides([0, 2, 4, 6, 8, 11, 14, 17, 19, 21, 23]), [0, 4, 6, 9, 11, 13, 15, 17, 20, 23, 25, 27, 30, 32, 34, 36, 39, 42, 45, 48, 49, 51, 52]],
  [bothSides([0, 2, 5, 8, 14, 23]), [0, 4, 6, 11, 20, 25, 28, 36, 40, 45, 51, 52]]
];
// (nobody sees the skull: every head has hair or a hat on)
const UNDER_HAIR = (us, vs) => vs[1] <= 2 || (Math.abs(us[0] - us[1]) < 9 && Math.min(COLUMNS[Math.min(us[1], HEAD_NU - 1 - us[1])], COLUMNS[Math.min(us[0], HEAD_NU - 1 - us[0])]) >= 130 && vs[1] < 19);
const neckBones = (x, y) => [BONE.HEAD, BONE.CHEST, ease(1.57, 1.49, y)];

// A surface through sections, smooth between their knots: how far from inside the skull each point of a face is, metres
function smooth(sections) {
  const weights = (knots, n, mirrored) => Array.from({ length: n }, (_, at) => {
    let k = 0;
    while (k < knots.length - 2 && knots[k + 1] <= at) k++;
    const t = (at - knots[k]) / (knots[k + 1] - knots[k]), last = knots.length - 1;
    return [(1 - t) ** 3, 3 * t ** 3 - 6 * t * t + 4, 1 + 3 * t + 3 * t * t - 3 * t ** 3, t ** 3].map((w, q) => {
      const to = k - 1 + q;
      return [mirrored ? last - Math.abs(last - Math.abs(to)) : clamp(to, 0, last), w / 6];
    });
  });
  const across = weights(KNOT_COLUMNS, COLUMNS.length, true), down = weights(KNOT_ROWS, SKULL_ROWS.length + FACE_ROWS.length);
  return down.map((rows) => across.map((columns) => rows.reduce((sum, [j, w]) => sum + w * columns.reduce((s, [i, v]) => s + v * sections[j][i], 0), 0) / 1e4));
}
const AVERAGE_HEADS = [MAN, WOMAN].map(smooth);
// Where the neck, mouth, tip of the nose, eyes & brow are on an average man & woman
const LANDMARKS = [[1.53, CHIN_Y, MOUTH_Y, NOSE_Y, EYE_Y, 1.701], [1.53, 1.5682, 1.6063, 1.6323, 1.6663, 1.696]];

/** A head's own shape: at(i, j) is its point i columns & j rows into the picture of its face, on the left half of it */
function headShape(f) {
  const { woman, shape, neck = 0 } = f, average = AVERAGE_HEADS[woman], marks = LANDMARKS[woman].map((y, k) => y + [0, f.chinUp, f.mouthUp, f.noseUp, 0, 0][k] / 1e4);
  const own = curveThrough(LANDMARKS[0], marks), usual = curveThrough(LANDMARKS[0], LANDMARKS[woman]), n = SKULL_ROWS.length, r = NECK[woman] + neck;
  // the neck, with the muscles from behind the ears to the notch between the collarbones
  const column = (x, y, z) => {
    const d = stick(x, y, z, 0, 1.44, -0.03, 0, 1.63, woman ? -0.004 : 0, r, r * 0.97), to = Math.abs(x), chin = LANDMARKS[woman][1] - CHIN_Y;
    const muscles = melt(d, stick(to, y, z, 0.012, 1.485, 0.028, woman ? 0.0435 : 0.052, 1.63, -0.012, 0.0085, 0.011), 0.02);
    return melt(muscles, stick(to, y, z, 0.002, 1.578 + chin, 0.084, 0.018, 1.588 + chin + 0.6 * Math.min(0, f.chinUp / 1e4 + 0.004), 0.034, 0.013, 0.016), 0.02); // (the floor of the mouth)
  };
  const point = (i, j) => {
    const a = -(COLUMNS[i] * PI) / 180, skull = j < n, under = j - n - FACE_ROWS.length;
    if (under === 2) return trunk(woman, NECK_ROWS[2], a, -0.006);
    if (under >= 0) return aroundNeck(woman, a, NECK_ROWS[under], 0, under ? -0.014 : -0.003).map((q, k) => (k > 1 ? q - lean(NECK_ROWS[under]) : q)); // (which it gets at the end)
    const row = skull ? 1.7 + 0.1 * Math.sin((SKULL_ROWS[j] * PI) / 180) : FACE_ROWS[j - n], y = skull ? 0 : usual(row), from = skull ? 1.7 : Math.max(y, 1.634); // (the jaw & what is under it are seen from inside the mouth)
    const up = skull ? (SKULL_ROWS[j] * PI) / 180 : Math.atan2(y - from, 0.095) - 0.33 * ease(1.56, 1.53, row) * ease(85, 40, COLUMNS[i]); // (the last ones down the throat)
    let t = average[j][i];
    TRAITS.forEach(([ty, ta, high, wide], k) => { t += ((shape[k] * 1.25 + SOFTER[woman][k]) / 1e4) * bell(row, ty, high) * bell(COLUMNS[i], ta, wide); });
    if (row < 1.64) {
      const p = onto(column, a, from, up, 0.16), out = Math.hypot(p[0], p[1] - from, p[2] + 0.004);
      t = -melt(-t, -out, lerp(0.018, 0.004, ease(60, 20, COLUMNS[i])));
      if (row < 1.55) t = lerp(out, t, ease(1.53, 1.55, row));
    }
    const x = Math.sin(a) * Math.cos(up) * t, wide = skull ? 1 + f.faceWide * 1e-3 : widening(f, row)(Math.abs(x) / (woman ? NARROW : 1));
    const front = skull ? 1 : ease(1.53, 1.56, row) * ease(112, 62, COLUMNS[i]); // (the neck stays as it is)
    return [x * lerp(1, wide, front), from + Math.sin(up) * t + (skull ? 0 : (own(row) - y) * lerp(front, 1, ease(1.6, 1.65, row)) + 0.0021 * bell(row, 1.633, 0.0062) * ease(3, 8, COLUMNS[i]) * ease(17, 11, COLUMNS[i])), Math.cos(a) * Math.cos(up) * t - 0.004];
  };
  const points = COLUMNS.map((_, i) => Array.from({ length: HEAD_NV }, (_, j) => point(i, j)));
  // cheeks & jaws are smooth from top to bottom: a line through each point & those above & below it
  const evened = points.map((column, i) => {
    const wide = 0.0095 * ease(9, 27, COLUMNS[i]);
    return column.map((p, j) => {
      if (j < n || j >= n + FACE_ROWS.length - 1 || wide < 0.001) return p;
      let s0 = 0, s1 = 0, s2 = 0;
      const sum = [0, 0, 0], tilted = [0, 0, 0];
      for (let k = n; k < n + FACE_ROWS.length; k++) {
        const d = FACE_ROWS[k - n] - FACE_ROWS[j - n], w = bell(d, 0, wide) * (k > n ? FACE_ROWS[k - n - 1] - FACE_ROWS[k - n] : 0.006);
        s0 += w; s1 += w * d; s2 += w * d * d;
        for (let c = 0; c < 3; c++) { sum[c] += w * column[k][c]; tilted[c] += w * d * column[k][c]; }
      }
      return sum.map((v, c) => (v * s2 - tilted[c] * s1) / (s0 * s2 - s1 * s1));
    });
  });
  return (i, j) => evened[i][j].slice();
}
const curveThrough = (from, to) => curve(from.map((x, k) => [x, to[k]]));

function head(f) {
  const at = headShape(f), { woman } = f;
  // The head as hair & hats see it: how far its skin is from (0, 1.7) `a` round from the front & `up` from level
  const sides = COLUMNS.map((_, i) => Array.from({ length: HEAD_NV - NECK_ROWS.length }, (_, j) => {
    const p = at(i, j), out = Math.hypot(p[0], p[2] + 0.004);
    return [Math.atan2(p[1] - 1.7, out), Math.hypot(out, p[1] - 1.7)];
  }));
  f.skull = (a, up) => {
    const degrees = deg(a), along = (side) => {
      let j = 1;
      while (j < side.length - 1 && side[j][0] > up) j++;
      return lerp(side[j - 1][1], side[j][1], clamp((side[j - 1][0] - up) / (side[j - 1][0] - side[j][0]), 0, 1));
    };
    let i = 0;
    while (i < COLUMNS.length - 2 && COLUMNS[i + 1] > degrees) i++;
    return lerp(along(sides[i]), along(sides[i + 1]), clamp((COLUMNS[i] - degrees) / (COLUMNS[i] - COLUMNS[i + 1]), 0, 1));
  };
  const skin = sheet({
    nu: HEAD_NU, nv: HEAD_NV, half: true, soft: true, kind: KIND.SKIN, tile: [`face${model}`, 512, 512, f], lods: HEAD_LODS, hidden: UNDER_HAIR, bones: (x, y, z, u, v) => (v * (HEAD_NV - 1) > HEAD_NV - 3.5 ? [BONE.CHEST, BONE.CHEST, 0] : neckBones(x, y)),
    at: (u, v, i, j) => {
      const p = at(i, j), y = FACE_ROWS[j - SKULL_ROWS.length];
      if (p[2] > 0.045 && y > 1.57) {
        const h = faceRelief(sameOnAverage(f, Math.abs(p[0]), y), y, f), l = Math.hypot(p[0], p[2]);
        p[0] += (h * p[0]) / l; p[2] += (h * p[2]) / l;
      }
      return p;
    }
  });
  // The skin of the head's side `y` up & `z` forwards: [how far out it is, its place in the face's picture, which way it faces]
  const [across, down] = HEAD_LODS[0], corners = [];
  for (let b = 1; b < down.length; b++) for (let a = 1; a < across.length && across[a] < HEAD_NU / 2; a++) {
    const quad = [[a - 1, b - 1], [a - 1, b], [a, b - 1], [a, b]].map(([i, j]) => down[j] * HEAD_NU + across[i]), near = quad.some((o) => Math.abs(skin.P[o * 3 + 1] - 1.655) < 0.045 && Math.abs(skin.P[o * 3 + 2]) < 0.04);
    if (near) corners.push([quad[0], quad[1], quad[2]], [quad[2], quad[1], quad[3]]);
  }
  const beside = (y, z) => {
    let best = null, off = 1;
    for (const [p, q, t] of corners) {
      const py = skin.P[p * 3 + 1], pz = skin.P[p * 3 + 2], ay = skin.P[q * 3 + 1] - py, az = skin.P[q * 3 + 2] - pz, by = skin.P[t * 3 + 1] - py, bz = skin.P[t * 3 + 2] - pz, l = ay * bz - az * by;
      if (Math.abs(l) < 1e-12) continue;
      const v = ((y - py) * bz - (z - pz) * by) / l, w = (ay * (z - pz) - az * (y - py)) / l, out = Math.max(0, -v, -w, v + w - 1);
      if (out >= off) continue;
      off = out;
      best = [[p, 1 - v - w], [q, v], [t, w]];
      if (!out) break;
    }
    const sum = (of) => best.reduce((n, [o, share]) => n + of(o) * share, 0);
    return [-sum((o) => skin.P[o * 3]), sum((o) => o % HEAD_NU) / (HEAD_NU - 1), sum((o) => Math.floor(o / HEAD_NU)) / (HEAD_NV - 1), [-1, 1, 1].map((k, c) => k * sum((o) => skin.N[o * 3 + c]))];
  };
  // Ears: they grow out of the cheek at the front & stand off the head at the back
  const size = (woman ? 0.92 : 1) * (f.ears ?? 1) * 1e-3, middle = woman ? 1.65 : 1.655, x0 = beside(middle, 0.012)[0], EAR = 25, places = [];
  const ear = (i, j) => {
    const u = i / (EAR - 1), r = EAR_RINGS[j], [ex, ey] = earPoint(u, Math.min(1, r)), cheek = ease(-5, -11.5, ex), put = (x, y) => [middle + y * size, -(x + y * 0.13) * size];
    if (r > 1) { // (behind its edge, back to the head; at the front, on under the cheek)
      const [y, z] = put(earPoint(u, lerp(0.72, 1.2, cheek))[0], earPoint(u, lerp(0.72, 0.97, cheek))[1]);
      return [(places[j * EAR + i] = beside(y, z))[0] - lerp(0.003, 0.0012, cheek), y, z];
    }
    const [y, z] = put(ex, ey), here = (places[j * EAR + i] = beside(y, z))[0], high = earHeight(ex, ey) * size;
    return [lerp(Math.max(x0 - 0.001 + (ex + 12) * 0.3 * size + high, here + 0.001), here + 0.0002 + Math.max(0, high), cheek), y, z];
  };
  const FLAP = [18, 23, 3], RIM = 6; // (the columns & the first ring of the part in front, which is skin of the face, in its picture too)
  const whole = sheet({
    nu: EAR, nv: 9, mirror: true, flip: true, kind: KIND.SKIN, tile: ['ear', 192, 128], bones: neckBones, at: (u, v, i, j) => ear(i, j),
    lods: [[[0, 1, 2, 3, 4, 6, 8, 10, 13, 14, 15, 16, 17, 18, 20, 21, 22, 23, 24], [0, 2, 3, 6, 7, 8]], [[0, 2, 5, 7, 10, 12, 15, 18, 20, 23, 24], [0, 3, 5, 6, 8]], null],
    hidden: ([a, b], [c]) => a >= FLAP[0] && b <= FLAP[1] && c >= (b < FLAP[1] ? FLAP[2] : RIM)
  });
  const of = (c) => (FLAP[2] + Math.floor(c / 6)) * EAR + FLAP[0] + (c % 6);
  sheet({
    nu: 6, nv: 6, mirror: true, flip: true, closed: false, kind: KIND.SKIN, tile: [`face${model}`], bones: neckBones, at: (u, v, i, j) => ear(FLAP[0] + i, FLAP[2] + j),
    lods: [[[0, 2, 3, 4, 5], [0, 3, 4, 5]], [[0, 2, 5], [0, 2, 3, 5]], null],
    hidden: ([, b], [c]) => b === FLAP[1] - FLAP[0] && c < RIM - FLAP[2], // (the top of the ear's bowl is the ear's)
    face: (N) => { // (at its edge it faces the way the cheek does)
      for (let c = 0; c < 36; c++) {
        const k = ease(0, 4, Math.floor(c / 6)) * ease(5.6, 3, c % 6), n = [0, 1, 2].map((d) => lerp(whole.N[of(c) * 3 + d], places[of(c)][3][d], k)), l = Math.hypot(...n);
        for (let d = 0; d < 3; d++) N[c * 3 + d] = n[d] / l;
      }
    },
    on: (c, side) => { const [, u, v] = places[of(c)]; return [side > 0 ? 1 - u : u, v]; }
  });
}

// ---- Hair ----
// Where hair ends, degrees up from inside the skull, by degrees round from the front
const HAIRLINE = curve([[0, 27], [12, 28], [27, 31], [37, 28.5], [46, 21], [54, 16.5], [60, 13], [64.5, 5], [67.5, -8], [71, -20], [77, -21], [82, -12], [88, -4], [98, -3], [108, -10], [117, -26], [135, -42], [180, -48]]);
const SOFT_HAIRLINE = curve([[0, 28], [22, 28.5], [36, 25], [47, 19], [57, 13], [63, 6], [68, -4], [73, -13], [78, -13], [84, -6], [90, -3], [98, -3], [108, -10], [117, -26], [135, -42], [180, -48]]);
const TIED_HAIRLINE = curve([[0, 28], [22, 28.5], [36, 25], [47, 19], [57, 12], [65, 5], [73, -1], [82, -4], [92, -5.5], [100, -8], [108, -13], [117, -26], [135, -42], [180, -48]]);
const LOW_HAIRLINE = curve([[0, 21], [20, 22], [38, 19], [50, 13], [59, 7], [65, -4], [70, -18], [77, -22], [84, -16], [92, -10], [106, -16], [118, -32], [140, -46], [180, -50]]);
const HIGH_HAIRLINE = curve([[0, 41], [10, 42], [22, 47], [34, 44], [45, 30], [54, 19], [60, 13], [64.5, 5], [67.5, -8], [71, -20], [77, -21], [82, -12], [88, -4], [98, -3], [108, -10], [117, -26], [135, -42], [180, -48]]);
const FRINGE = curve([[0, 5], [20, 4], [38, 0], [50, -4], [62, 4], [78, 32], [180, 50]]);
const deg = (a) => Math.abs((a * 180) / PI);
/** A point `over` the skin of a head, `a` round from the front & `up` from level */
const overSkull = (f, a, up, over) => {
  const r = f.skull(a, up) + over;
  return [Math.sin(a) * Math.cos(up) * r, 1.7 + Math.sin(up) * r, Math.cos(a) * Math.cos(up) * r - 0.004];
};

// (closer together over the temples & ears)
const STRANDS = [0, 2, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 26, 28, 30, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 44, 46, 48];
/**
 * A layer of hair over the scalp down to its hairline, thickness(a, e, y) thick (a: degrees round from the front, + on the
 * left; e: degrees up). It runs out from a crown `tilt` degrees back from the top of the head
 */
function scalpHair(f, { tile, thick, line = HAIRLINE, kind = KIND.HAIR, layers = 1, rim = 0.12, round = false, tilt = 28, lods = [[STRANDS, 9], [16, 7], [8, 4]] }) {
  const ct = Math.cos((tilt * PI) / 180), st = Math.sin((tilt * PI) / 180);
  // the way that is `a` round from the front of the crown & `down` from it: [degrees round, degrees up] as seen from the front
  const way = (a, down) => {
    const x = Math.sin(down) * Math.sin(a), y0 = Math.cos(down), z0 = Math.sin(down) * Math.cos(a), y = y0 * ct + z0 * st, z = z0 * ct - y0 * st;
    return [Math.atan2(x, z), Math.asin(clamp(y, -1, 1))];
  };
  for (let layer = 0; layer < layers; layer++) {
    const ends = new Map(); // how far down each strand goes
    sheet({
      nu: 49, nv: layer ? 3 : 15, kind, tile: layer ? ['hairFade', 1024, 64] : [tile, 1024, 256], bones: neckBones,
      lods: layer ? [[STRANDS, 2], [16, 2], null] : lods,
      at: (u, v) => {
        const a = -PI + u * 2 * PI;
        if (layer) return overSkull(f, a, ((line(deg(a)) + lerp(15, -5, v)) * PI) / 180, 0.0012 - 0.0004 * v); // (the roots, along its line)
        if (!ends.has(u)) {
          let low = 0.2, high = PI;
          for (let k = 0; k < 24; k++) {
            const mid = (low + high) / 2, [b, up] = way(a, mid);
            if ((up * 180) / PI > line(deg(b)) - 2) low = mid; else high = mid;
          }
          ends.set(u, low);
        }
        const [b, up] = way(v ? a : 0, ends.get(u) * v ** 0.95), s = (b * 180) / PI, e = (up * 180) / PI;
        const over = Math.max(0.0008, thick(s, e, 0) * lerp(1, rim, round ? 1 - Math.sqrt(1 - clamp(v * 1.9 - 0.9, 0, 1) ** 2) : ease(kind === KIND.HAIR ? 0.55 : 0.62, 1, v)));
        return overSkull(f, b, up, over);
      }
    });
  }
}

/**
 * Long hair in one piece from a parting, `side` metres to the left, over the temples & down to the ends: rings
 * [y, half width, front, back] below the ears, thick(share down) over the scalp, open at the face by `open` degrees
 */
const mirrored = (half) => [...half, ...half.slice(0, -1).reverse().map((i) => 32 - i)];
const BOTH_SIDES = mirrored([0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 15, 16]), FEWER = mirrored([0, 1, 3, 5, 8, 11, 14, 16]); // (so that they meet at the parting)
function longHair(f, { table, tile, thick = 0.013, open = 52, front = 29, wave = 0, wide = 0, part = 0, turn = 0.16 }) {
  const [rx, rf, rb] = [1, 2, 3].map((k) => rows(table, k)), low = table.at(-1)[0], split = 0.5;
  for (let layer = 0; layer < 2; layer++) {
    sheet({
      nu: 33, nv: 17, kind: KIND.HAIR, tile: [tile + (layer ? 'Wisps' : ''), layer ? 512 : 1024, 256], closed: false, lined: !layer,
      lods: [layer ? [FEWER, 7] : [BOTH_SIDES, [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 14, 16]], layer ? null : [FEWER, [0, 1, 3, 5, 7, 8, 11, 16]], layer ? null : [8, 5]],
      bones: (x, y) => [BONE.HEAD, BONE.CHEST, 0.85 * ease(1.56, 1.42, y)],
      at: (u, v) => {
        // (starts at the face's left & ends at its right, round the back)
        const t = u * 2 - 1, half = 1 - Math.abs(t), sign = t < 0 ? 1 : -1, back = half ** 0.8;
        const e0 = lerp(front, 180 - 42, half) * (PI / 180); // along the parting, over the top to the back
        const a1 = lerp(open, 180, back) * (PI / 180) * sign, lead = part * (1 - half) ** 0.7;
        const from = [lead * 0.7, Math.sin(e0), Math.cos(e0)], to = [Math.sin(a1), 0.02, Math.cos(a1)];
        const w = Math.min(1, v / split), sideways = 1 - (1 - w) ** 2.5; // (round the head first, then down)
        const d = [0, 1, 2].map((k) => lerp(from[k], to[k], k === 1 ? w : sideways)), l = Math.hypot(...d) || 1;
        const edge = lerp(0.3, 1, ease(0, 0.16, half)), over = (thick * (0.3 + 0.7 * ease(0, 0.6, w)) * edge + layer * 0.003) * (1 + wide * w);
        const round = Math.atan2(d[0], d[2]), up = Math.asin(d[1] / l), p = overSkull(f, round, up, over);
        if (v <= split) return p;
        const k = (v - split) / (1 - split), a2 = a1 + sign * turn * Math.sin(k * 4.6 + 0.3) * k * (1 - 0.7 * half), y = lerp(p[1], low + layer * 0.025 + 0.014 * Math.sin(u * 23 + layer) * k, k), s = Math.sin(a2), c = Math.cos(a2);
        const swell = 1 + layer * 0.03 + wave * Math.sin(k * 11 + u * 7) * k, hang = ease(0, 0.4, k);
        return [lerp(p[0], s * rx(y) * swell, hang), y, lerp(p[2], c * (c > 0 ? rf(y) : rb(y)) * swell - 0.018, hang) - 0.03 * k * (1 - k) ** 3 * Math.abs(s)];
      }
    });
  }
}

/** A knot or tail of hair: rings [y, half width, half depth, z], as if the head's back were at 0 where it is tied on, `tied` degrees up */
function tuft(f, tied, table, tile) {
  const [rx, rz, z] = [1, 2, 3].map((k) => rows(table, k)), [, height, depth] = overSkull(f, PI, (tied * PI) / 180, 0.004);
  sheet({
    nu: 13, nv: 9, kind: KIND.HAIR, tile: [tile, 512, 256], lods: [[12, 8], [6, 5], [4, 3]],
    bones: (x, y) => [BONE.HEAD, BONE.CHEST, 0.6 * ease(1.58, 1.45, y)],
    at: (u, v) => {
      const a = -PI + u * 2 * PI, y = lerp(table[0][0], table.at(-1)[0], v);
      return [Math.sin(a) * rx(y), height + y, depth + z(y) + Math.cos(a) * rz(y)];
    }
  });
}

const crop = (top, sides, wild = 0) => (a, e) => lerp(sides, top, ease(12, 50, e)) * (1 + wild * Math.sin(a * 0.13 + e * 0.07) * Math.sin(e * 0.11 + a * 0.05));
const ROOTS = { thin: HIGH_HAIRLINE, mop: LOW_HAIRLINE, curls: SOFT_HAIRLINE, afro: SOFT_HAIRLINE, tail: TIED_HAIRLINE, bun: TIED_HAIRLINE }; // (HAIRLINE otherwise)
const BOB = [[1.72, 0.09, 0.07, 0.1], [1.65, 0.096, 0.08, 0.103], [1.61, 0.098, 0.086, 0.103], [1.58, 0.095, 0.085, 0.097], [1.555, 0.086, 0.079, 0.088]];
const FRONT = (step) => [Array.from({ length: 16 / step + 1 }, (_, i) => 16 + i * step), step > 2 ? [0, 7, 14] : step > 1 ? [0, 5, 10, 14] : [0, 3, 6, 9, 12, 14]]; // (only the third that shows)
const HAIR = {
  buzz: (f) => scalpHair(f, { layers: 2, tile: 'hairBuzz', thick: () => 0.0058, rim: 0.7 }),
  short: (f) => scalpHair(f, { tile: 'hairShort', thick: crop(0.015, 0.004, 0.15), layers: 2 }),
  thin: (f) => scalpHair(f, { tile: 'hairShort', line: HIGH_HAIRLINE, thick: crop(0.008, 0.0045, 0.1), layers: 2 }),
  quiff: (f) => scalpHair(f, { tile: 'hairShort', thick: (a, e) => lerp(0.0035, 0.016 + 0.018 * bell(a, 0, 55) * bell(e, 48, 28), ease(14, 44, e)), layers: 2, rim: 0.4 }),
  side: (f) => scalpHair(f, { tile: 'hairShort', thick: (a, e) => lerp(0.004, 0.02 + 0.007 * Math.sin((a + 40) / 57), ease(12, 50, e)), layers: 2, rim: 0.3 }),
  mop: (f) => scalpHair(f, { tile: 'hairWavy', thick: crop(0.024, 0.014, 0.3), line: LOW_HAIRLINE, layers: 2, rim: 0.35 }),
  curls: (f) => scalpHair(f, { tile: 'hairCurly', thick: crop(0.02, 0.006, 0.12), line: SOFT_HAIRLINE, layers: 2, rim: 0.15 }),
  afro: (f) => scalpHair(f, { layers: 2, tile: 'hairAfro', line: SOFT_HAIRLINE, thick: (a, e) => (0.042 + 0.008 * ease(40, 85, e) - 0.012 * bell(a, 0, 30) * ease(60, 30, e) + 0.002 * Math.sin(a * 0.09 + 1) * Math.sin(e * 0.12)) * lerp(0.4, 1, ease(-50, 0, e)), rim: 0.05, round: true }),
  long: (f) => longHair(f, { tile: 'hairLong', wave: 0.02, table: [[1.72, 0.085, 0.066, 0.1], [1.64, 0.087, 0.074, 0.105], [1.58, 0.089, 0.08, 0.1], [1.52, 0.099, 0.083, 0.096], [1.46, 0.111, 0.09, 0.11], [1.37, 0.1, 0.1, 0.12]] }),
  wavy: (f) => longHair(f, { tile: 'hairWaves', part: 0.35, thick: 0.017, wide: 0.4, wave: 0.045, table: [[1.72, 0.094, 0.068, 0.112], [1.64, 0.101, 0.078, 0.116], [1.58, 0.104, 0.084, 0.11], [1.52, 0.11, 0.086, 0.102], [1.45, 0.112, 0.09, 0.11]] }),
  bob: (f) => longHair(f, { tile: 'hairLong', part: 0.45, turn: 0.03, thick: 0.017, wide: 0.15, table: BOB }),
  fringe: (f) => {
    longHair(f, { tile: 'hairLong', turn: 0.03, thick: 0.015, table: BOB });
    scalpHair(f, { tile: 'hairFringe', line: FRINGE, tilt: 12, thick: (a, e) => lerp(0.019, 0.004, Math.max(ease(30, 72, Math.abs(a)), 0.3 * ease(50, 15, e), 0.7 * ease(62, 88, e))), rim: 0.4, lods: [FRONT(1), FRONT(2), FRONT(4)] });
  },
  tail: (f) => {
    scalpHair(f, { tile: 'hairBack', thick: crop(0.009, 0.005), line: TIED_HAIRLINE, tilt: 88, layers: 2, rim: 0.4 });
    tuft(f, 24, [[0.014, 0.008, 0.006, 0.012], [0.006, 0.014, 0.011, 0.002], [-0.012, 0.015, 0.013, -0.01], [-0.034, 0.026, 0.021, -0.024], [-0.08, 0.031, 0.024, -0.031], [-0.14, 0.027, 0.02, -0.024], [-0.2, 0.018, 0.014, -0.013], [-0.25, 0.005, 0.005, -0.008]], 'hairLocks');
  },
  bun: (f) => {
    scalpHair(f, { tile: 'hairBack', thick: crop(0.009, 0.006), line: TIED_HAIRLINE, tilt: 64, layers: 2, rim: 0.4 });
    tuft(f, 38, [[0.036, 0.004, 0.004, -0.006], [0.028, 0.022, 0.021, -0.01], [0.004, 0.035, 0.032, -0.014], [-0.02, 0.03, 0.027, -0.012], [-0.034, 0.01, 0.01, -0.004]], 'hairKnot');
  },
  beanie: (f) => {
    scalpHair(f, { layers: 2, tile: 'hairBuzz', thick: () => 0.0055 });
    scalpHair(f, { tile: 'knitHat', tilt: 0, kind: KIND.BAG, thick: (a, e) => 0.0105 + 0.006 * ease(35, 75, e) + 0.002 * bell(e, 24, 4), line: curve([[0, 19], [50, 15], [90, 6], [180, -8]]), rim: 0.95 });
  },
  cap: (f) => {
    scalpHair(f, { layers: 2, tile: 'hairBuzz', thick: () => 0.0055 });
    scalpHair(f, { tile: 'cap', tilt: 0, kind: KIND.BAG, thick: (a, e) => 0.009 + 0.012 * bell(e, 45, 28), line: curve([[0, 21], [50, 20], [90, 16], [180, 2]]), rim: 0.85 });
    // its peak
    sheet({
      nu: 13, nv: 5, kind: KIND.BAG, tile: ['peak', 64, 32], closed: false, bones: neckBones, lods: [[12, 4], [6, 2], [4, 1]],
      at: (u, v) => {
        const s = u * 2 - 1, out = [0, 0.6, 1, 1, 0][Math.round(v * 4)], low = [0, 0, 0, 0.004, 0.006][Math.round(v * 4)];
        const [x, y, z] = overSkull(f, s * 0.95, lerp(22, 20, s * s) * (PI / 180), 0.008);
        return [x * (1 + out * 0.04), y - out * 0.016 - low, z + out * 0.07 * Math.sqrt(1 - (s * 0.96) ** 2)];
      }
    });
  }
};

// ============================================================================
// BODIES & CLOTHES
// ============================================================================
// Trunks as rings [y, half width, front, back, middle]: men's & women's
const TRUNK = [[
  [1.56, 0.056, 0.05, 0.058, -0.002], [1.54, 0.066, 0.053, 0.064, -0.004], [1.515, 0.098, 0.06, 0.072, -0.008], [1.49, 0.148, 0.076, 0.082, -0.006],
  [1.465, 0.164, 0.086, 0.093, -0.006], [1.43, 0.16, 0.1, 0.108, -0.006], [1.4, 0.157, 0.108, 0.113, -0.005], [1.35, 0.156, 0.121, 0.116, -0.002], [1.27, 0.152, 0.124, 0.108, 0.002],
  [1.2, 0.148, 0.12, 0.101, 0.004], [1.13, 0.15, 0.116, 0.095, 0.006], [1.06, 0.156, 0.116, 0.096, 0.008], [0.99, 0.163, 0.112, 0.103, 0.005],
  [0.935, 0.167, 0.102, 0.11, 0.003], [0.885, 0.158, 0.086, 0.103, 0.002], [0.845, 0.12, 0.06, 0.077, 0]
], [
  [1.555, 0.048, 0.045, 0.052, -0.002], [1.535, 0.059, 0.046, 0.058, -0.006], [1.51, 0.092, 0.049, 0.068, -0.01], [1.485, 0.13, 0.06, 0.08, -0.012],
  [1.46, 0.143, 0.073, 0.089, -0.012], [1.42, 0.138, 0.087, 0.09, -0.008], [1.39, 0.136, 0.096, 0.092, -0.006], [1.35, 0.129, 0.104, 0.092, -0.003], [1.27, 0.118, 0.1, 0.088, -0.002],
  [1.2, 0.109, 0.093, 0.082, 0], [1.13, 0.112, 0.092, 0.081, 0], [1.06, 0.135, 0.095, 0.097, 0], [0.99, 0.16, 0.098, 0.119, -0.002],
  [0.935, 0.171, 0.096, 0.132, -0.003], [0.885, 0.165, 0.086, 0.124, -0.002], [0.845, 0.125, 0.061, 0.092, 0]
]].map((t) => [1, 2, 3, 4].map((k) => rows(t, k)));

// Limbs along their bones: arms [distance from the shoulder, half thickness, half width, in towards the body], legs
// [y, half width, front, back, forward]
const ARM = [[[-0.05, 0.012, 0.02, -0.036], [-0.04, 0.029, 0.034, -0.035], [-0.03, 0.038, 0.042, -0.032], [-0.02, 0.041, 0.046, -0.03], [0, 0.044, 0.052, -0.028], [0.035, 0.045, 0.052, -0.026], [0.1, 0.043, 0.053, -0.021],
  [0.17, 0.043, 0.051, -0.018], [0.235, 0.042, 0.046, -0.014], [0.3, 0.04, 0.043, -0.012], [0.36, 0.04, 0.042, -0.009], [0.42, 0.036, 0.038, -0.007], [0.5, 0.029, 0.031, -0.003], [0.555, 0.0245, 0.029, 0]],
[[-0.05, 0.011, 0.018, -0.034], [-0.04, 0.025, 0.03, -0.031], [-0.03, 0.032, 0.037, -0.028], [-0.02, 0.034, 0.04, -0.027], [0, 0.036, 0.043, -0.025], [0.035, 0.037, 0.044, -0.021], [0.1, 0.034, 0.043, -0.015],
  [0.17, 0.034, 0.041, -0.013], [0.235, 0.032, 0.037, -0.01], [0.3, 0.031, 0.034, -0.009], [0.36, 0.031, 0.034, -0.007], [0.42, 0.028, 0.031, -0.005], [0.5, 0.023, 0.026, -0.002], [0.555, 0.02, 0.0245, 0]]]
  .map((t) => [1, 2, 3].map((k) => rows(t, k)));
const LEG = [[[0.975, 0.054, 0.054, 0.06, 0], [0.925, 0.066, 0.074, 0.085, 0], [0.865, 0.082, 0.088, 0.095, 0.002], [0.77, 0.079, 0.084, 0.084, 0.003], [0.67, 0.072, 0.076, 0.072, 0.001],
  [0.59, 0.063, 0.067, 0.062, -0.003], [0.535, 0.057, 0.061, 0.054, -0.0054], [0.5, 0.055, 0.061, 0.052, -0.007], [0.465, 0.053, 0.055, 0.053, -0.011], [0.415, 0.054, 0.052, 0.062, -0.015],
  [0.335, 0.056, 0.05, 0.066, -0.016], [0.245, 0.047, 0.045, 0.052, -0.015], [0.17, 0.038, 0.039, 0.04, -0.01], [0.11, 0.036, 0.038, 0.038, -0.008], [0.06, 0.037, 0.04, 0.038, -0.004]],
[[0.975, 0.056, 0.056, 0.064, 0], [0.925, 0.07, 0.076, 0.092, 0], [0.865, 0.087, 0.087, 0.098, 0.003], [0.77, 0.08, 0.081, 0.083, 0.003], [0.67, 0.071, 0.071, 0.069, 0.001],
  [0.59, 0.06, 0.061, 0.058, -0.003], [0.535, 0.053, 0.056, 0.05, -0.0054], [0.5, 0.05, 0.055, 0.048, -0.007], [0.465, 0.048, 0.05, 0.049, -0.011], [0.415, 0.049, 0.047, 0.057, -0.015],
  [0.335, 0.05, 0.045, 0.06, -0.016], [0.245, 0.041, 0.04, 0.046, -0.015], [0.17, 0.033, 0.035, 0.035, -0.01], [0.11, 0.031, 0.033, 0.033, -0.008], [0.06, 0.032, 0.035, 0.034, -0.004]]]
  .map((t) => [1, 2, 3, 4].map((k) => rows(t, k)));

const SHOULDER = [[0.2, 1.43, -0.015], [0.18, 1.415, -0.015]];
const [ARM_X, ARM_Y] = [Math.sin(0.14), -Math.cos(0.14)]; // the way an arm hangs
const pow = (x, k) => Math.sign(x) * Math.abs(x) ** k;
const thighShare = (x, y) => ease(0.97, 0.76, y) * lerp(ease(-0.01, 0.07, Math.abs(x)), 1, ease(0.85, 0.74, y));

/** Where a trunk of this sex, `ease` metres out, is at height y, `a` round from the front */
function trunk(female, y, a, out = 0) {
  const [rx, rf, rb, cz] = TRUNK[female], s = Math.sin(a), c = Math.cos(a);
  let x = rx(y) * pow(s, 0.86), z = (c > 0 ? rf(y) : rb(y)) * pow(c, 0.9);
  if (c > 0) z += female ? 0.034 * bell(y, 1.302, 0.05) * (bell(a, 0.52, 0.34) + bell(a, -0.52, 0.34)) : 0.007 * bell(y, 1.36, 0.05) * (bell(a, 0.55, 0.4) + bell(a, -0.55, 0.4));
  else z -= 0.016 * bell(y, 0.925, 0.055) * (bell(Math.abs(a), 2.6, 0.35)) - 0.008 * bell(Math.abs(a), PI, 0.14) * ease(0.98, 1.2, y) * ease(1.45, 1.38, y);
  const k = 1 + out / Math.max(0.03, Math.sqrt(x * x + z * z));
  return [x * k, y, cz(y) + z * k];
}

// How much a surface swells `d` metres from another that it meets, so that they melt into one
const fillet = (d) => 0.019 * Math.max(0, 1 - Math.abs(d) / 0.075) ** 2;

// Creases of cloth: ridges that run along `v` waves down & `u` round, `k` picks others
function creases(u, v, k = 0) {
  const w = v + 0.35 * Math.sin(u * 1.7 + k) + 0.2 * Math.sin(v * 2.3 - u * 2.9 + k * 2.1);
  return (1 - Math.abs(Math.sin(w * 3.1 + k * 1.3))) ** 2 * (0.55 + 0.45 * Math.sin(u * 1.3 - v * 0.9 + k * 4.1));
}

const trunkBones = (x, y) => {
  const ax = Math.abs(x);
  if (y < 1) return [BONE.PELVIS, x < 0 ? OTHER_SIDE[BONE.THIGH] : BONE.THIGH, 0.85 * thighShare(x, y)];
  if (y < 1.2) return [BONE.PELVIS, BONE.CHEST, ease(1, 1.17, y)];
  return [BONE.CHEST, x < 0 ? OTHER_SIDE[BONE.UPPER_ARM] : BONE.UPPER_ARM, 0.4 * ease(0.125, 0.2, ax) * ease(1.26, 1.38, y)];
};

// The height of a neckline by the cosine of the angle from the front
const TOP = [1.487, 1.528], TAILORED = [1.503, 1.534];
const neckline = (top) => (c) => lerp(top[1], top[0], top[2] ? clamp((c - 0.25) / 0.75, 0, 1) ** 1.6 : ease(0.3, 0.98, c)); // (or `round`)

/**
 * What covers the trunk. top: [y at the front, at the back] of the neckline; hem: y of its lower edge, or with `skirt` of
 * a coat's or a dress's; fit: how far it stands off the body; loose: how straight it hangs from the chest; opening(y):
 * half the width of what is seen of the clothes underneath, `sunk` metres in; hang: how much wider the hem is
 */
function trunkCloth(o, female) {
  const { top = TOP, hem = 0.93, fit = 0.012, loose = 0.5, opening, sunk = 0.008, flare = 0, folds = 1, puffs = 0, kind = KIND.TOP, tile, lining = false } = o;
  const nv = 29, neck = neckline(top);
  sheet({
    lined: lining ? 3 : false,
    nu: 41, nv, kind, tile, bones: trunkBones,
    lods: [[[0, 3, 6, 9, 11, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 27, 29, 31, 34, 37, 40], [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 27, 28]], [[0, 4, 8, 12, 15, 17, 19, 20, 21, 23, 25, 28, 32, 36, 40], [0, 2, 3, 4, 6, 9, 12, 16, 20, 24, 26, 28]], [8, [0, 2, 5, 10, 17, 27]]],
    at: (u, v, i, j) => {
      const t = u * 2 - 1, a = (0.72 * t + 0.28 * t * t * t) * PI, c = Math.cos(a); // (closer together at the front)
      const last = j === nv - 1, k = last ? 1 : v * 1.0357;
      const from = neck(c), y = lerp(from, hem, Math.min(1, k));
      const p = j && (y < 1.488 || top !== TAILORED) ? trunk(female, Math.max(y, 0.93), a, fit * ease(1.53, 1.45, y)) : aroundNeck(female, a, y, fit, (0.0025 + 0.7 * Math.max(0, fit - 0.016)) * (j ? ease(1.488, 1.53, y) : 1));
      // hangs from the chest (& the seat) rather than following the waist, and straight down below the hips
      const chest = trunk(female, c > 0 ? (female ? 1.3 : 1.34) : 1.38, a, fit), seat = trunk(female, 0.935, a, fit), across = ease(1.32, 1.2, y) * loose;
      const wide = lerp(chest[0], seat[0], ease(1.3, 0.94, y)), deep = lerp(chest[2], seat[2], ease(1.3, 0.94, y));
      if (Math.abs(wide) > Math.abs(p[0])) p[0] = lerp(p[0], wide, across);
      if (Math.abs(deep) > Math.abs(p[2])) p[2] = lerp(p[2], deep, across);
      let out = ease(1.12, Math.min(hem, 1), y) * flare + (hem < 0.97 ? 0.01 * ease(1.08, 1, y) : 0); // (clear of what is under it)
      if (folds) {
        out += 0.006 * folds * (creases(a * 1.2, y * 9, tile[0].length) - 0.3) * ease(1.42, 1.25, y) * (0.5 + 0.5 * ease(1.2, 1.05, y));
        out += 0.012 * folds * ease(1.06, Math.min(hem, 0.98) - 0.05, y) * Math.sin(a * 7 + 1) * Math.min(1, flare * 20);
      }
      if (puffs) out += puffs * (Math.abs(Math.sin((y - 0.93) * PI / 0.075)) ** 0.7 - 0.4) * ease(1.5, 1.45, y);
      // smooth over the shoulder, where the sleeve goes on
      const s = SHOULDER[female], away = s[1] - y;
      if (away < 0.16) {
        const d = Math.max(0, away), dx = (Math.abs(p[0]) - s[0] - ARM_X * d - ARM[female][2](d)) / ARM[female][0](d), dz = (p[2] - s[2]) / ARM[female][1](d);
        out += fillet((Math.hypot(dx, dz, Math.max(0, -away) / 0.03) - 1) * 0.05 - fit) * ease(0.16, 0.09, away);
      }
      if (opening && c > 0) out -= sunk * ease(0.004, -0.004, Math.abs(p[0]) - opening(y));
      if (last) out -= 0.012; // (turned in at the hem)
      const l = Math.hypot(p[0], p[2]) || 1;
      return [p[0] * (1 + out / l), last ? y + 0.004 : y, p[2] * (1 + out / l)];
    }
  });
}

/** Bare skin of the chest & shoulders, seen in an open neckline or with no sleeves */
function chestSkin(female) {
  sheet({
    nu: 17, nv: 7, kind: KIND.SKIN, tile: ['skin', 64, 64], bones: trunkBones, lods: [[16, 5], [8, 2], null],
    at: (u, v) => { const a = -PI + u * 2 * PI, y = lerp(1.494, 1.36, v); return trunk(female, y, a, -0.002 - 0.012 * ease(0.35, 0, Math.cos(a)) * lerp(0.5, 1, ease(1.494, 1.48, y))); }
  });
}

/** Along the left arm: at distance d, a round from the front */
const alongArm = (female, d, a, rx, rz, inward = 0, forward = 0) => {
  const s = SHOULDER[female], c = Math.sin(a) * rx + inward;
  return [s[0] + ARM_X * d - ARM_Y * c, s[1] + ARM_Y * d + ARM_X * c, s[2] + Math.cos(a) * rz + forward];
};
const armBones = (d) => (d < 0.2 ? [BONE.CHEST, BONE.UPPER_ARM, ease(-0.07, 0.06, d)] : d < 0.45 ? [BONE.UPPER_ARM, BONE.FOREARM, ease(0.255, 0.345, d)] : [BONE.FOREARM, BONE.HAND, ease(0.52, 0.58, d)]);

/** A sleeve (or a bare arm) from the shoulder or `from` to `to` metres along it, `fit` metres off the skin, `cuff` wide */
function sleeve({ from = -0.05, to = 0.545, fit = 0.008, cuff = 0, kind = KIND.TOP, folds = 1, puffs = 0, tile }, female) {
  const [rx, rz, inward] = ARM[female], nv = 19, long = to > 0.4;
  sheet({
    nu: 15, nv, kind, tile, mirror: true, bones: (x, y, z, u, v) => armBones(lerp(from, to, v)),
    lods: [[10, [0, 1, 2, 3, 6, 8, 9, 10, 11, 13, 15, 16, 17, 18]], [6, [0, 1, 3, 6, 9, 12, 15, 17, 18]], [4, [0, 2, 6, 10, kind === KIND.SKIN ? 18 : 17]]],
    at: (u, v, i, j) => {
      const last = j === nv - 1 && kind !== KIND.SKIN, d = lerp(from, to, last ? 1 : v * (kind === KIND.SKIN ? 1 : 1.058)), a = -PI + u * 2 * PI;
      const on = ease(-0.03, 0.02, d);
      let out = fit * on * (d < 0.1 ? 1 : 1 + 0.5 * ease(0.2, 0.45, d)) + cuff * ease(to - 0.12, to, d);
      if (folds) {
        // gathered at the elbow, pulled long above it, piled up over the cuff
        out += 0.007 * folds * creases(a * 1.1, d * 26, 1) * (bell(d, 0.3, 0.07) + (long ? 0.8 * bell(d, to - 0.05, 0.05) : 0));
        out += 0.0035 * folds * (creases(a * 2 + d * 14, d * 6, 2) - 0.3) * on;
      }
      if (puffs) out += puffs * (Math.abs(Math.sin((d * PI) / 0.075)) ** 0.7 - 0.4) * on;
      if (last) out -= 0.009;
      if (d < 0.16) { // melts into the trunk
        const p = alongArm(female, d, a, rx(d) + out, rz(d) + out, inward(d)), q = trunk(female, p[1], Math.atan2(p[0], p[2] + 0.012), 0);
        out += fillet(Math.hypot(p[0], p[2] + 0.012) - Math.hypot(q[0], q[2] + 0.012) - fit) * ease(0.16, 0.09, d);
      }
      return alongArm(female, d, a, rx(d) + out, rz(d) + out, inward(d), 0.004 * bell(d, 0.17, 0.08));
    }
  });
}

/** Hands, relaxed: a palm with four fingers & a thumb on it, or a mitten from further away. or, for who rides a bicycle, a
 * `fist` round a bar in gloves without fingers */
function hand(female, fist = false) {
  const k = female ? 0.88 : 1, wrist = 0.545;
  const palm = curve([[0, 0.023], [0.03, 0.018], [0.06, 0.0155], [0.085, 0.0118], [0.1, 0.0095], [0.13, 0.0105], [0.165, 0.008], [0.178, 0.002]]);
  const width = curve([[0, 0.0275], [0.03, 0.0335], [0.06, 0.0395], [0.085, 0.0395], [0.1, 0.0365], [0.13, 0.035], [0.165, 0.024], [0.178, 0.006]]);
  // (fingers curl in: from the arm's line towards the thigh)
  const curl = (d) => -0.55 * Math.max(0, d - 0.075) ** 1.5 * 6;
  const turn = 0.45, c = Math.cos(turn), s = Math.sin(turn);
  // across the palm (+ forward, where the thumb is), out from it (+ the back of the hand)
  const place = (d, across, out) => alongArm(female, wrist + d * k, 0, 0, 0, (out * c + across * s) * k, (across * c - out * s) * k + 0.002);
  const bones = (x, y, z, u, v) => [BONE.HAND, BONE.FOREARM, 0.4 * ease(0.1, 0, v)];
  const part = (nu, nv, at, lods, share = false) => sheet({ nu, nv, mirror: true, soft: !share, kind: share || !fist ? KIND.SKIN : KIND.BAG, tile: share ? ['finger', 32, 64] : ['hand', 64, 96], bones: share ? () => [BONE.HAND, BONE.HAND, 0] : bones, lods, at });
  // (round at the knuckles, where the fingers come out)
  const rings = [[-0.014, 0.72, 0.72], [0.022, 0.95, 0.97], [0.044, 1, 1], [0.067, 1, 1], [0.087, 1, 1], [0.098, 0.95, 0.8], [0.102, 0.78, 0.3]];
  part(13, 7, (u, v, i, j) => {
    const a = -PI + u * 2 * PI, [d, narrow, flat] = rings[j], w = fist && !j ? 1 : narrow, h = fist && !j ? 1 : flat;
    const off = fist ? [0.009, 0.004][j] ?? 0.0015 : 0;
    return place(d, pow(Math.cos(a), 0.85) * (width(d) * w + off), Math.sin(a) * (palm(d) * h + off) + curl(d));
  }, [[10, 6], null, null]);
  part(9, 7, (u, v) => {
    const a = -PI + u * 2 * PI, d = v * 0.178;
    return place(d, Math.cos(a) * width(d), Math.sin(a) * palm(d) + curl(d));
  }, [null, [6, [0, 2, 3, 5, 6]], [4, 2]]);
  const finger = (root, dir, length, r, bend) => part(7, 6, (u, v, i, j) => {
    const a = -PI + u * 2 * PI, t = [0, 0.25, 0.5, 0.75, 0.93, 1][j], radius = r * [1, 0.97, 0.98, 0.88, 0.68, 0.05][j], b = bend * t * t;
    if (fist) { // (round a bar)
      const turned = t * length / 0.0235, out = 0.0235 + Math.sin(a) * radius;
      return place(0.088 + Math.sin(turned) * out, root[1] * 0.94 + Math.cos(a) * radius, -0.0235 + Math.cos(turned) * out);
    }
    const d = root[0] + length * t * dir[0], across = root[1] + length * t * dir[1], out = root[2] + length * (t * dir[2] - b);
    return place(d + Math.sin(a) * radius * bend * t, across + Math.cos(a) * radius, out + Math.sin(a) * radius);
  }, [[5, 4], null, null], true);
  [[0.029, 0.074, 0.0088, 0.3], [0.0098, 0.081, 0.009, 0.4], [-0.0098, 0.075, 0.0086, 0.48], [-0.0275, 0.06, 0.0076, 0.52]].forEach(([across, length, r, bend]) =>
    finger([0.084, across, curl(0.09) + 0.0012], [0.95, across * 0.8, -0.18], length, r, bend));
  if (fist) { // the thumb comes round from below to meet them
    part(7, 6, (u, v, i, j) => {
      const a = -PI + u * 2 * PI, t = [0, 0.25, 0.5, 0.75, 0.93, 1][j], r = 0.0115 * [1, 1, 0.98, 0.9, 0.68, 0.05][j], turned = -0.5 - t * 1.9, out = 0.026 + Math.sin(a) * r;
      return place(0.088 + Math.sin(turned) * out, lerp(0.03, 0.047, Math.min(1, t * 2)) + Math.cos(a) * r, -0.0235 + Math.cos(turned) * out);
    }, [[5, 4], null, null], true);
    return;
  }
  finger([0.018, 0.02, -0.003], [0.84, 0.44, -0.24], 0.078, 0.0118, 0.16);
}

// Thighs & hips are lit as one where they meet, & the crotch as if it didn't face the ground
const asHips = (N, P) => {
  for (let o = 0; o < N.length; o += 3) {
    const k = 0.85 * ease(0.8, 0.9, P[o + 1]) * ease(1, 0.95, P[o + 1]), l = Math.hypot(P[o] * 0.5, P[o + 2]) || 1;
    const n = [lerp(N[o], (P[o] * 0.5) / l, k), Math.max(-0.12, N[o + 1] * (1 - k)), lerp(N[o + 2], P[o + 2] / l, k)], long = Math.hypot(...n) || 1;
    for (let c = 0; c < 3; c++) N[o + c] = n[c] / long;
  }
};
/** What covers the hips under a top, from the waist to the crotch */
function hips(o, female) {
  const { fit = 0.006, waist = 1.06, kind = KIND.LEGS, tile } = o;
  sheet({
    nu: 25, nv: 9, kind, tile, soft: true, face: asHips, lods: [[16, 5], [10, 3], [8, 2]],
    bones: (x, y) => (y > 1 ? [BONE.PELVIS, BONE.CHEST, ease(1, 1.17, y)] : [BONE.PELVIS, x < 0 ? OTHER_SIDE[BONE.THIGH] : BONE.THIGH, thighShare(x, y)]),
    at: (u, v) => {
      const a = -PI + u * 2 * PI, y = lerp(waist, 0.825, v), under = ease(0.86, 0.825, y);
      const p = trunk(female, Math.max(y, 0.88), a, fit);
      return [p[0] * (1 - 0.25 * under), y, p[2] * (1 - (p[2] > 0 ? 0.55 : 0.8) * under)];
    }
  });
}

/**
 * Trouser legs, stockings or bare legs from y `from` to `to`, `fit` metres off the skin at the top; `wide`: the least half
 * width below the knee (so 0 is tight); stack: how much cloth piles up over the shoes;
 * `rows`: which of its 25 rings are kept, if not the usual ones
 */
function legs({ from = 0.92, to = 0.055, fit = 0.007, wide = 0.06, kind = KIND.LEGS, folds = 1, stack = 1, rows, tile }, female) {
  const [rx, rf, rb, fz] = LEG[female], nv = 25;
  sheet({
    nu: 17, nv, kind, tile, mirror: true, face: from > 0.8 ? asHips : undefined, lods: rows ? [[10, rows], [7, rows], [5, rows]] : [[10, [0, 2, 4, 6, 8, 10, 11, 12, 13, 15, 18, 20, 22, 23, 24]], [7, [0, 3, 6, 9, 11, 13, 16, 20, 23, 24]], [5, [0, 4, 8, 12, 17, kind === KIND.SKIN ? 24 : 23]]],
    bones: (x, y) => (y > 0.7 ? [BONE.PELVIS, BONE.THIGH, thighShare(x, y)] : y > 0.3 ? [BONE.THIGH, BONE.SHIN, ease(0.56, 0.44, y)] : [BONE.SHIN, BONE.FOOT, 0.55 * ease(0.15, 0.07, y)]),
    at: (u, v, i, j) => {
      const a = -PI + u * 2 * PI, last = j === nv - 1 && kind !== KIND.SKIN, y = lerp(from, to, last ? 1 : Math.min(1, v * (kind === KIND.SKIN ? 1 : 1.043))), s = Math.sin(a), c = Math.cos(a);
      let x = rx(y) + fit, z = (c > 0 ? rf(y) : rb(y)) + fit, forward = fz(y);
      // cloth falls straight from the knee & the calf
      const hang = ease(0.62, 0.42, y);
      x = lerp(x, Math.max(x, wide), hang);
      z = lerp(z, Math.max(z, wide * 1.12), hang);
      let out = 0;
      if (folds) {
        out += 0.006 * folds * creases(a, y * 30, 3) * (c < 0 ? 1 : 0.5) * bell(y, 0.5, 0.07);
        out += 0.008 * folds * stack * creases(a, y * 34, 4) * ease(0.22, 0.09, y);
        out += ease(0.88, 0.78, y) * folds * (0.004 * (creases(a + y * 5, y * 7, 5) - 0.3) + 0.005 * bell(y, 0.8, 0.05) * creases(a * 0.8, y * 24 + a * 2, 6));
        out += 0.004 * bell(Math.abs(a), 0, 0.3) * hang * folds;
      }
      if (last) out -= 0.01;
      // (the seat; under the hips where they are)
      let px = 0.09 + s * (x + out) * (s < 0 ? lerp(1, 0.86, ease(0.8, 0.9, y)) : 1), pz = forward + c * (z + out);
      if (y > 0.81) {
        const [hx, , hz] = trunk(female, Math.max(y, 0.88), Math.atan2(px, pz), fit - lerp(0.0015, 0.012, ease(0.875, 0.91, y))), k = lerp(1, Math.min(1, Math.hypot(hx, hz) / (Math.hypot(px, pz) || 1)), ease(0.81, 0.87, y));
        px *= k; pz *= k;
      }
      return [px, y + (kind === KIND.SKIN ? 0 : (wide > 0.055 ? 0.024 : 0.014) * Math.max(0, c) * ease(0.14, 0.05, y)), pz]; // (over the instep)
    }
  });
}

// The left foot's outline on the ground, from the heel round its outer side to the toes: half its width & how far from the
// heel each eighth of the way is
const FOOT_WIDE = [0, 0.021, 0.0315, 0.0335, 0.0375, 0.0455, 0.0455, 0.0305, 0], FOOT_LONG = [0, 0.038, 0.146, 0.309, 0.5, 0.69, 0.854, 0.962, 1];
// A shoe's rings: how far from that outline to its opening they are, & how high between the sole & the opening beside the
// heel & over the toes. Before them come the middle of the sole & its lower & upper edge, after them the inside
const UPPERS = [[0, 0, 0], [0.08, 0.34, 0.33], [0.3, 0.64, 0.5], [0.68, 0.86, 0.72], [1, 1, 1]];
/**
 * A shoe round the left foot: the sole's thickness, & how much more there is under the heel; `point`: how much longer &
 * narrower its toes are; `opening`: [how high, half its width, half its length, its middle]; boots go up to `shaft`
 */
function shoe({ kind = KIND.SHOE, tile, sole = 0.012, heel = 0, point = 0, slim = 1, short = 0, opening = [0.08, 0.04, 0.046, -0.006], shaft = 0, lods = [[16, 8], [8, [1, 2, 4, 6, 7]], [4, [1, 2, 5, 7]]] }, female) {
  const k = female ? 0.9 : 1, [high, wide, long, middle] = opening;
  sheet({
    nu: 17, nv: 9, kind, tile, mirror: true, lods,
    bones: (x, y, z) => (z > 0.07 ? [BONE.FOOT, BONE.TOE, ease(0.075, 0.155, z)] : [BONE.FOOT, BONE.SHIN, 0.6 * ease(0.065, 0.105, y)]),
    at: (u, v, i, j) => {
      const e = Math.min(i, 16 - i), side = i < 8 ? 1 : -1, t = FOOT_LONG[e], front = ease(0.3, 0.85, t), turn = (e * PI) / 8;
      const out = j === 1 ? 0.0005 : j === 2 ? 0.0025 : 0, z0 = lerp(short - 0.068 - out, 0.2 + out + point * 0.02, t), x0 = side * (FOOT_WIDE[e] * slim * (1 - 0.3 * point * ease(0.7, 0.96, t)) + (e % 8 ? out : 0)) - 0.005 * ease(0.6, 1, t) + 0.003 * bell(t, 0.6, 0.3);
      const floor = 0.006 * ease(0.72, 1, t), under = sole + heel * ease(0.42, 0.3, t);
      const place = (x, y, z) => [0.09 + x * k, y, z * k];
      if (!j) return place(0, floor + 0.002, z0);
      if (j < 3) return place(x0, floor + (j > 1 ? under : 0), z0);
      const [across, beside, over] = UPPERS[Math.min(j - 3, 4)], inside = j === 8 ? 0.8 : 1;
      const cx = side * Math.sin(turn) * wide * inside, cz = middle - Math.cos(turn) * long * inside, top = high + 0.006 * Math.cos(turn) ** 2 - (j === 8 ? 0.014 : 0);
      const bulge = 0.0035 * Math.sin(across * PI) * (1 - front);
      return place(lerp(x0 * 0.97, cx, across) + side * bulge * (e % 8 ? 1 : 0), lerp(floor + under, top, lerp(beside, over, front)), lerp(z0 - 0.002 * Math.sign(z0), cz, across) - (e ? 0 : bulge));
    }
  });
  if (shaft) legs({ from: shaft, to: 0.088, fit: 0.007, wide: 0.046, kind, folds: 0.6, stack: 0.6, tile: ['shaft', 96, 96] }, female);
}

/** The skin (or `fit` off it) round the bottom of a neck: a point `a` round from the front at height y, `off` it */
function aroundNeck(female, a, y, fit, off, neck = Math.max(ease(1.5, 1.532, y), ease(1.49, 1.508, y) * ease(0.85, 0.3, Math.cos(a)))) {
  const [x, , z] = trunk(female, Math.min(y, 1.53), a, fit * ease(1.53, 1.45, y)), r = NECK[female] + 0.0015 + (off > 0 ? 0.0055 * bell(Math.abs(Math.atan2(Math.sin(a), Math.cos(a))), 1.35, 0.6) * ease(1.5, 1.54, y) : 0), front = lean(y) - 0.017;
  const px = lerp(x, Math.sin(a) * r, neck), pz = lerp(z, front + Math.cos(a) * r, neck), l = Math.hypot(px, pz - front) || 1;
  return [px * (1 + off / l), y, pz + ((pz - front) * off) / l];
}

/**
 * A collar: rings [height at the back, at the front, off the neck] from inside over the edge & down its outside, the last
 * on the garment (`fit` off the skin, its neckline is `top`), `low` further down at the back. `open` radians of it are
 * missing on either side of the front, where its points are `points` longer. `hang`: how much wider it is at the back
 */
function neckband({ rings, points = 0, hang = 0, loose = false }, { kind = KIND.TOP, tile, open = 0, top = TOP, fit = 0.012, low = 0 }, female) {
  const neck = neckline(top), last = rings.length - 1;
  sheet({
    nu: 21, nv: rings.length, kind, tile, closed: false, lods: [[16, last], [10, Math.min(last, 3)], null], bones: (x, y) => [BONE.CHEST, BONE.HEAD, 0.35 * ease(1.49, 1.55, y)],
    at: (u, v, i, j) => {
      const off = rings[j][2] * (kind === KIND.INNER && !loose ? 0.85 : 1), gap = open < 0.2 ? open * (j > 1 ? 2.2 : 0.7) : open, a = open ? lerp(gap, 2 * PI - gap, u) : lerp(-PI, PI, u), c = Math.cos(a);
      const high = (k) => lerp(rings[k][0], rings[k][1], ease(-0.15, 1, c)), inside = 0.95 * ease(0.99, 0.7, c); // (of a jacket: close to the neck but in its opening)
      if (j === last && kind === KIND.INNER && !loose) return aroundNeck(female, a, high(j - 1) - 0.026, fit, 0.003, inside); // (tucked in)
      if (j === last && !loose) return trunk(female, Math.min(neck(c) - 0.014, high(j - 1) - 0.01) - low * Math.max(0, -c), a, fit * 0.8 + 0.006);
      const point = j === last ? points * (kind === KIND.INNER ? 0.4 : 1) * ease(0.18, 0, Math.min(u, 1 - u)) : 0;
      return aroundNeck(female, a, high(j) - point, fit, off * (1 + hang * Math.max(0, -c)), j === 0 ? 1 : kind === KIND.INNER ? inside : undefined);
    }
  });
}
const COLLARS = {
  shirt: { loose: true, points: 0.022, rings: [[1.506, 1.494, 0.001], [1.55, 1.524, 0.0025], [1.553, 1.527, 0.0075], [1.525, 1.495, 0.0165]] },
  stand: { rings: [[1.506, 1.496, 0.006], [1.572, 1.556, 0.009], [1.578, 1.562, 0.018], [1.54, 1.522, 0.02], [1.49, 1.48, 0]] },
  lapel: { loose: true, rings: [[1.5, 1.478, 0.011], [1.537, 1.497, 0.0125], [1.539, 1.498, 0.0185], [1.503, 1.462, 0.016]] },
  crew: { rings: [[1.51, 1.496, 0.001], [1.532, 1.512, 0.0025], [1.53, 1.509, 0.009], [1.5, 1.486, 0]] },
  roll: { rings: [[1.506, 1.496, 0.001], [1.571, 1.555, 0.003], [1.576, 1.56, 0.0075], [1.55, 1.534, 0.0105], [1.524, 1.508, 0.0095], [1.498, 1.486, 0]] },
  hood: { hang: 1.8, rings: [[1.506, 1.488, 0.003], [1.545, 1.508, 0.009], [1.556, 1.513, 0.018], [1.534, 1.498, 0.026], [1.49, 1.474, 0.021], [1.448, 1.45, 0]] }
};

/** A skirt or the lower part of a dress, from the waist */
function skirt({ from = 1.07, hem = 0.55, flare = 0.03, folds = 0.4, kind = KIND.LEGS, tile }, female) {
  sheet({
    nu: 33, nv: 14, kind, tile, lods: [[32, 13], [16, 6], [8, [0, 4, 8, 12]]], bones: (x, y) => { const b = trunkBones(x, y); b[2] *= y < 1 ? ease(-0.03, 0.1, Math.abs(x)) : 1; return b; }, // (spread out between the legs)
    at: (u, v, i, j) => {
      const a = -PI + u * 2 * PI, last = j === 13, y = lerp(from, hem, last ? 1 : Math.min(1, v * 1.08)), p = trunk(female, Math.max(y, 0.935), a, 0.012);
      const down = ease(0.96, hem - 0.05, y), out = (last ? -0.012 : 0) + flare * down + folds * 0.03 * down * Math.sin(a * 9 + 0.6 * Math.sin(a * 2)), l = Math.hypot(p[0], p[2]);
      // (deep enough for a step)
      return [p[0] * (1 + out / l), y, p[2] * (1 + out / l) * (1 + 0.12 * down)];
    }
  });
}

// ---- Wardrobe ----
// How much of the front is open at height y: a V down to a jacket's button, or an open jacket
const vNeck = (low, wide = 0.075) => (y) => (y < low ? -1 : lerp(0, wide, ((y - low) / (1.5 - low)) ** 0.9));
const openFront = (wide) => (y) => wide + 0.02 * ease(1.0, 1.4, y) + 0.012 * Math.sin(y * 9) - 0.045 * ease(1.46, 1.495, y); // (narrower beside the neck)

const TROUSERS = {
  suit: (f) => { hips({ tile: ['trousersHips', 256, 128] }, f); legs({ wide: 0.072, tile: ['trousers', 256, 384], folds: 0.8 }, f); },
  jeans: (f) => { hips({ tile: ['jeansHips', 256, 128] }, f); legs({ wide: f ? 0.05 : 0.064, fit: f ? 0.003 : 0.007, tile: ['jeans', 256, 384], stack: 1.4 }, f); },
  chinos: (f) => { hips({ tile: ['chinosHips', 256, 128] }, f); legs({ wide: 0.064, tile: ['chinos', 256, 384] }, f); },
  leggings: (f) => { hips({ fit: 0.002, tile: ['leggingsHips', 128, 64] }, f); legs({ wide: 0, fit: 0.0015, folds: 0.15, tile: ['leggings', 128, 256] }, f); },
  joggers: (f) => { hips({ fit: 0.012, tile: ['joggersHips', 128, 128] }, f); legs({ wide: 0.06, fit: 0.014, to: 0.085, stack: 1.6, tile: ['joggers', 192, 256] }, f); },
  shorts: (f) => {
    hips({ fit: 0.01, tile: ['chinosHips', 256, 128] }, f);
    legs({ to: 0.51, fit: 0.02, wide: 0.08, folds: 0.6, stack: 0, tile: ['shorts', 192, 192] }, f);
    bareLegs(f);
  },
  rolled: (f) => { // (narrow jeans, turned up below the calf to stay out of a chain)
    hips({ tile: ['jeansHips', 256, 128] }, f);
    legs({ to: 0.25, wide: 0.05, fit: 0.006, tile: ['jeans', 256, 384], stack: 0 }, f);
    legs({ from: 0.292, to: 0.244, wide: 0.054, fit: 0.012, folds: 0, rows: [0, 12, 23, 24], tile: ['jeans', 256, 384] }, f);
    bareLegs(f, 0.34, [0, 6, 12, 18, 24]);
  }
};
const bareLegs = (f, from = 0.62, rows) => legs({ from, rows, to: 0.07, fit: 0, wide: 0, folds: 0, kind: KIND.SKIN, tile: ['bareLeg', 128, 192] }, f);
const SHOES = {
  dress: (f) => shoe({ tile: ['dressShoe', 128, 128], sole: 0.009, heel: 0.014, point: 0.7, slim: 0.94 }, f),
  sneaker: (f) => shoe({ tile: ['sneaker', 128, 128], sole: 0.024, heel: 0.006 }, f),
  boot: (f) => shoe({ tile: ['bootFoot', 128, 128], sole: 0.017, heel: 0.012, opening: [0.104, 0.0455, 0.051, -0.008], shaft: 0.25 }, f),
  ankleBoot: (f) => shoe({ tile: ['bootFoot', 128, 128], sole: 0.017, heel: 0.012, opening: [0.104, 0.0455, 0.051, -0.008] }, f), // (under trousers)
  tallBoot: (f) => shoe({ tile: ['bootFoot', 128, 128], sole: 0.011, heel: 0.022, point: 0.6, slim: 0.92, opening: [0.104, 0.0455, 0.051, -0.008], shaft: 0.46 }, f),
  flat: (f) => {
    shoe({ tile: ['flat', 128, 128], sole: 0.006, heel: 0.005, point: 0.5, slim: 0.94, opening: [0.042, 0.034, 0.088, 0.03], lods: [[16, [0, 1, 2, 3, 4, 7]], [8, [1, 2, 4, 7]], [4, [1, 2, 7]]] }, f);
    shoe({ kind: KIND.SKIN, tile: ['foot', 64, 64], sole: 0.008, slim: 0.84, short: 0.014, opening: [0.094, 0.0275, 0.031, -0.005], lods: [[8, [4, 5, 7]], [8, [5, 7]], null] }, f);
  }
};
const top = (name, body, arms, f) => {
  trunkCloth({ tile: [name, body.opening ? 640 : 384, 384], ...body }, f);
  if (arms) sleeve({ tile: [`${name}Sleeve`, 160, 256], ...arms }, f);
};
const bareArms = (f, from) => sleeve({ from, to: 0.56, fit: 0, folds: 0, kind: KIND.SKIN, tile: ['bareArm', 96, 160] }, f);
const TOPS = {
  suit: (f) => {
    top(f ? 'blazer' : 'suit', { hem: f ? 0.9 : 0.86, fit: 0.02, loose: f ? 0.35 : 0.55, folds: 0.6, flare: 0.008, top: TAILORED, opening: vNeck(1.17), sunk: 0.012 }, { fit: 0.011, cuff: 0.002, to: 0.53, folds: 0.7 }, f);
    neckband(COLLARS.shirt, { kind: KIND.INNER, fit: 0.002, tile: ['shirtCollar', 128, 64], open: 0.1 }, f);
    neckband(COLLARS.lapel, { top: TAILORED, fit: 0.02, tile: ['lapel', 128, 64], open: 0.62 }, f);
    sleeve({ from: 0.5, to: 0.55, fit: 0.006, folds: 0, kind: KIND.INNER, tile: ['cuff', 32, 32] }, f);
  },
  shirt: (f) => { // (tucked in)
    top('shirt', { hem: 0.99, fit: 0.013, loose: 0.55, top: [1.494, 1.528] }, { fit: 0.01, folds: 1.1 }, f);
    neckband(COLLARS.shirt, { top: [1.494, 1.528], fit: 0.013, tile: ['ownCollar', 128, 64], open: 0.1 }, f);
  },
  blouse: (f) => {
    top('blouse', { lining: true, hem: 1.0, fit: 0.009, loose: 0.3, top: [1.45, 1.528], opening: vNeck(1.36, 0.05), sunk: 0.004 }, { fit: 0.01, folds: 1.2, cuff: 0.004 }, f);
    neckband(COLLARS.shirt, { top: [1.45, 1.528], fit: 0.009, tile: ['ownCollar', 128, 64], open: 0.5 }, f);
    chestSkin(f);
  },
  tee: (f) => {
    top('tee', { lining: true, hem: f ? 0.95 : 0.9, fit: f ? 0.007 : 0.013, loose: f ? 0.3 : 0.7, top: [f ? 1.472 : 1.494, f ? 1.526 : 1.531, true] }, { to: f ? 0.15 : 0.2, fit: 0.01, cuff: 0.008, folds: 0.6 }, f);
    bareArms(f, 0.08);
    chestSkin(f);
  },
  striped: (f) => { // (long sleeves)
    top('striped', { lining: true, hem: f ? 0.94 : 0.9, fit: f ? 0.008 : 0.013, loose: f ? 0.35 : 0.65, top: [f ? 1.472 : 1.494, f ? 1.526 : 1.531, true] }, { fit: 0.009, folds: 1.1 }, f);
    chestSkin(f);
  },
  flannel: (f) => { // (worn over the trousers)
    top('flannel', { hem: 0.88, fit: 0.016, loose: 0.7, folds: 1.1, top: [1.494, 1.528] }, { fit: 0.012, folds: 1.2 }, f);
    neckband(COLLARS.shirt, { top: [1.494, 1.528], fit: 0.016, tile: ['flannelCollar', 128, 64], open: 0.1 }, f);
  },
  hoodie: (f) => {
    top('hoodie', { hem: 0.9, fit: 0.024, loose: 0.75, folds: 1.3 }, { fit: 0.017, folds: 1.4, to: 0.55 }, f);
    neckband(COLLARS.hood, { fit: 0.024, low: 0.09, tile: ['hood', 192, 96] }, f);
  },
  puffer: (f) => {
    top('puffer', { hem: 0.9, fit: 0.036, loose: 0.7, puffs: 0.012, folds: 0.4 }, { fit: 0.026, puffs: 0.009, folds: 0.4 }, f);
    neckband(COLLARS.stand, { fit: 0.036, tile: ['standCollar', 128, 64] }, f);
  },
  knit: (f) => {
    top('knit', { hem: 0.92, fit: 0.016, loose: 0.6, top: [1.492, 1.528] }, { fit: 0.013, folds: 1.1 }, f);
    neckband(f ? COLLARS.roll : COLLARS.crew, { top: [1.492, 1.528], fit: 0.016, tile: ['ribbing', 128, 64] }, f);
  },
  jacket: (f) => { // (open, over a tee)
    top('jacket', { lining: true, hem: f ? 0.96 : 0.92, fit: 0.024, loose: 0.65, opening: openFront(f ? 0.05 : 0.062), sunk: 0.018, flare: 0.006 }, { fit: 0.014, folds: 1.3 }, f);
    neckband(COLLARS.shirt, { fit: 0.024, tile: ['ownCollar', 128, 64], open: 0.75 }, f);
    chestSkin(f);
  },
  coat: (f) => {
    top('coat', { hem: 0.55, fit: 0.027, loose: f ? 0.45 : 0.7, folds: 0.7, flare: 0.035, top: TAILORED, opening: vNeck(1.26, 0.07), sunk: 0.012 }, { fit: 0.017, folds: 0.8 }, f);
    neckband(COLLARS.lapel, { top: TAILORED, fit: 0.027, tile: ['lapel', 128, 64], open: 0.62 }, f);
    neckband(f ? COLLARS.roll : COLLARS.crew, { kind: KIND.INNER, fit: 0.002, tile: ['ribbing', 128, 64] }, f);
  },
  dress: (f) => {
    top('dress', { lining: true, hem: 1.05, fit: 0.006, loose: 0.1, top: [1.42, 1.505], folds: 0.5 }, { to: 0.09, fit: 0.007, cuff: 0.008, folds: 0.4 }, f);
    skirt({ kind: KIND.TOP, tile: ['dressSkirt', 384, 192], flare: 0.07, folds: 0.7 }, f);
    bareArms(f, 0.02);
    chestSkin(f);
  }
};
const SKIRT = (f) => { skirt({ tile: ['skirt', 384, 192], hem: 0.52, flare: 0.012, folds: 0.12 }, f); bareLegs(f, 0.72); };
const DRESSED = (f) => bareLegs(f, 0.72);

// name, top, bottom, shoes & { own: nobody else wears it, fist }
const OUTFITS = [[
  ['suit', TOPS.suit, TROUSERS.suit, SHOES.dress],
  ['tee', TOPS.tee, TROUSERS.jeans, SHOES.sneaker],
  ['shirt', TOPS.shirt, TROUSERS.chinos, SHOES.dress],
  ['hoodie', TOPS.hoodie, TROUSERS.jeans, SHOES.sneaker],
  ['puffer', TOPS.puffer, TROUSERS.jeans, SHOES.ankleBoot],
  ['knit', TOPS.knit, TROUSERS.chinos, SHOES.dress],
  ['jacket', TOPS.jacket, TROUSERS.jeans, SHOES.sneaker],
  ['coat', TOPS.coat, TROUSERS.suit, SHOES.dress],
  ['shorts', TOPS.tee, TROUSERS.shorts, SHOES.sneaker],
  ['striped', TOPS.striped, TROUSERS.chinos, SHOES.sneaker],
  ['flannel', TOPS.flannel, TROUSERS.jeans, SHOES.ankleBoot],
  ['courier', TOPS.tee, TROUSERS.rolled, SHOES.sneaker, { own: true, fist: true }]
], [
  ['suit', TOPS.suit, TROUSERS.suit, SHOES.dress],
  ['tee', TOPS.tee, TROUSERS.jeans, SHOES.sneaker],
  ['blouse', TOPS.blouse, SKIRT, SHOES.flat],
  ['hoodie', TOPS.hoodie, TROUSERS.leggings, SHOES.sneaker],
  ['puffer', TOPS.puffer, TROUSERS.jeans, SHOES.ankleBoot],
  ['knit', TOPS.knit, TROUSERS.leggings, SHOES.tallBoot],
  ['jacket', TOPS.jacket, TROUSERS.jeans, SHOES.ankleBoot],
  ['coat', TOPS.coat, TROUSERS.leggings, SHOES.tallBoot],
  ['dress', TOPS.dress, DRESSED, SHOES.flat],
  ['striped', TOPS.striped, TROUSERS.jeans, SHOES.flat],
  ['flannel', TOPS.flannel, TROUSERS.leggings, SHOES.boot]
]];

// How faces are painted, 0 to 1 of each
const FACES = { plain: {}, stubble: { stubble: 0.6 }, beard: { beard: 1 }, old: { age: 1, stubble: 0.25 }, made: { made: 1 } };
const BLUE = [0.085, 0.115, 0.145], HAZEL = [0.1, 0.062, 0.022], GREEN = [0.075, 0.105, 0.06]; // (brown eyes otherwise)
// [hair, face, the lightest & darkest skin it has (pedestrians.js), what is different about it: `own` as in OWN & `shape` how
// far each of TRAITS stands out, 0.1 mm]
const HEADS = [[
  ['short', 'plain', [0, 2], { brows: 0.85, iris: BLUE, own: [6, -54, -55, -10, -1, 63, -10, 116, -332, -289, 7, -69, -77, -48, 14], shape: [1, 3, 19, 9, 14, 15, -5, 20, -17, -6, 0, 20, 16] }],
  ['side', 'stubble', [0, 3], { brows: 1.15, iris: HAZEL, stubble: 0.35, own: [-4, -47, -76, -1, 56, 15, 40, 24, 133, 191, 14, -31, -44, -37, -3], shape: [-25, 12, -6, -22, -10, -4, -17, 13, -17, -14, -15, 17, 14] }],
  ['curls', 'stubble', [5, 7], { brows: 1.1, stubble: 0.4, own: [-14, 50, 165, 17, -53, 114, -51, -66, 362, 337, -91, 76, 79, 73, -14], shape: [-43, -34, -3, 32, 71, 49, -2, 30, 24, 18, 20, 20, 28] }],
  ['buzz', 'beard', [4, 7], { own: [4, -17, -130, 0, 7, 63, 13, -6, 349, 325, 13, -32, -21, -2, 19], shape: [12, -2, 6, 55, 92, 74, 69, 21, 19, 9, -20, 0, 57] }],
  ['mop', 'plain', [0, 1], { brows: 0.75, iris: GREEN, freckles: 0.6, own: [7, 17, -42, -3, -17, -35, 13, -29, -152, -103, 41, 28, 9, -7, -8], shape: [-1, -18, 7, -19, -17, -23, 20, 30, 6, -7, 6, 16, -7] }],
  ['thin', 'old', [0, 3], { brows: 0.9, iris: BLUE, neck: 0.003, own: [-30, 0, -190, -2, -6, 16, -8, 35, -21, -128, -3, -3, 56, -21, 10], shape: [13, 27, 16, 1, -7, 2, 28, 30, 24, 18, 17, 20, 10] }],
  ['cap', 'stubble', [0, 6], { brows: 1.2, neck: 0.002, own: [10, 50, 234, -2, 18, -85, 16, -133, 27, -90, 35, -27, -44, -8, -23], shape: [5, 13, 2, -25, -34, -5, -53, -11, -5, -7, -20, 0, 30] }],
  ['beanie', 'beard', [0, 4], { brows: 1.25, iris: HAZEL, own: [33, -59, -47, -3, 14, 2, -10, 25, -196, -207, -22, 22, 39, 5, 12], shape: [7, -28, -22, -15, -28, -31, -55, 30, 14, -9, 7, -20, -16] }],
  ['quiff', 'plain', [1, 2], { brows: 0.95, own: [4, 61, 207, 4, -18, 27, -3, 35, -50, -34, 6, 35, 4, 45, -7], shape: [-36, -45, -42, -36, -51, -45, -27, -3, -21, 11, 9, 14, -16] }]
], [
  ['long', 'plain', [0, 2], { iris: HAZEL, own: [30, 68, 216, 10, 14, 5, 8, -16, 199, 180, -6, -17, 5, -9, -17], shape: [1, -13, -9, -15, -22, -16, -50, 30, -9, 17, 0, 0, 43] }],
  ['tail', 'plain', [1, 4], { brows: 0.9, own: [8, 36, 104, 6, 39, -119, 58, -89, -42, 95, 88, -80, -88, -60, -5], shape: [21, 33, 33, 16, 13, -2, 18, 28, -14, -18, 0, 0, -4] }],
  ['wavy', 'made', [0, 3], { brows: 1.15, iris: BLUE, own: [-10, -19, 36, 3, 47, 52, 27, 103, 93, 71, 41, -50, -26, -40, 23], shape: [1, -39, 1, 9, -20, -3, -26, 30, 24, -7, 0, 0, -19] }],
  ['fringe', 'plain', [0, 1], { brows: 0.8, own: [12, 49, 113, -5, -8, -2, -8, 26, -94, -66, -10, 42, -19, 61, -6], shape: [-16, -30, -30, -26, -48, -48, -87, -13, -24, -17, 0, 0, 3] }],
  ['bun', 'made', [1, 5], { brows: 1.2, iris: HAZEL, own: [0, 17, -21, 3, -26, 43, -70, 1, -165, -203, -100, 75, 115, 18, 23], shape: [-1, 16, 1, 31, 47, 40, 21, -26, -24, -18, 0, 0, 61] }],
  ['afro', 'made', [5, 7], { own: [17, -35, -34, 2, -4, 111, 13, 35, 296, 297, -4, 25, 14, 33, -16], shape: [-36, 24, 21, 45, 74, 72, 44, 0, -24, -18, 0, 0, -3] }],
  ['bob', 'old', [0, 3], { brows: 0.75, iris: BLUE, own: [-14, -76, -170, -6, -7, -10, 30, 36, -94, -178, 33, -53, -58, -43, 2], shape: [33, 27, 29, 11, 10, 6, 41, 30, 5, -6, 0, 0, 17] }],
  ['curls', 'plain', [3, 6], { brows: 1.1, freckles: 0.5, own: [-24, -40, -92, -13, -55, 59, -58, -96, 7, 5, -43, 57, 56, 40, -4], shape: [-24, -28, -7, 23, 32, 29, 1, 30, -3, 9, 0, 0, -48] }]
]];

/**
 * All the models: `models`, each { type: 'head' | 'outfit', name, female, ranges: [first index, count] per level };
 * the buffers they share (metres; `uv` is the tile & where in it); the `tiles` to be painted
 */
function sculptPeople() {
  const models = [];
  const add = (info, make) => {
    const from = mesh.index.map((l) => l.length);
    make();
    models.push({ ...info, ranges: mesh.index.map((l, i) => [from[i], l.length - from[i]]) });
    model++;
  };
  for (const female of [0, 1]) {
    for (const [hair, face, skin, traits] of HEADS[female]) {
      const f = { ...FACES[face], ...traits, ...Object.fromEntries(OWN.map((name, k) => [name, traits.own[k] * APART[k] + LIKE_PHOTOS[female][k]])), woman: female, deep: +(skin[0] > 3), roots: ROOTS[hair] ?? HAIRLINE };
      f.chinUp = Math.max(f.chinUp, -140);
      add({ type: 'head', name: hair, female, skin, grey: face === 'old' }, () => {
        const first = mesh.position.length;
        head(f);
        HAIR[hair](f);
        for (let i = first; i < mesh.position.length; i += 4) { // (a little bigger, & forward of the shoulders, from the neck up)
          const k = 1 + 0.045 * ease(1.5, 1.6, mesh.position[i + 1]);
          mesh.position[i + 2] += lean(mesh.position[i + 1]) / k;
          mesh.position[i] *= k; mesh.position[i + 1] = 1.55 + (mesh.position[i + 1] - 1.55) * k; mesh.position[i + 2] *= k;
        }
      });
    }
    for (const [name, over, under, shoes, { own = false, fist } = {}] of OUTFITS[female]) {
      add({ type: 'outfit', name, female, own }, () => {
        over(female);
        under(female);
        shoes(female);
        hand(female, fist);
      });
    }
  }
  return { ...mesh, models, tiles: [...tiles.values()] };
}

// The height on the average man's face that is `v` down the picture of one, for whoever paints it
const faceHeight = (() => {
  const all = [...SKULL_ROWS.map((up) => 1.7 + 0.1 * Math.sin((up * PI) / 180)), ...FACE_ROWS, ...NECK_ROWS];
  return (v) => {
    const at = v * (HEAD_NV - 1), i = Math.min(HEAD_NV - 2, Math.floor(at));
    return lerp(all[i], all[i + 1], at - i);
  };
})();

export { EAR_RINGS, earPoint, earHeight, KIND, EYE_X, EYE_Y, NOSE_Y, MOUTH_Y, MOUTH_X, LEAN, HEAD_NU, HEAD_NV, faceRelief, eyeOpening, EYE_WIDE, lipEdges, sameOnAverage, vNeck, openFront, faceHeight, trunk, sculptPeople };
