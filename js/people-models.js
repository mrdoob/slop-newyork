import { PI, clamp, lerp, ease, curve, melt, carve, ellipsoid, stick } from './modelling.js';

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
 * mirrored. `lined`: it can be seen from behind too. hidden([left, right column], [upper,
 * lower row]) says which cells never show
 */
function sheet({ nu, nv, at, bones, kind, tile, lods, mirror = false, half = false, flip = false, closed = true, lined = false, hidden }) {
  const P = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const k = nu - 1 - i;
    if (half && k < i) {
      const o = (j * nu + k) * 3;
      P.push(-P[o], P[o + 1], P[o + 2]);
    } else P.push(...at(i / (nu - 1), j / (nv - 1), i, j));
  }
  const N = normals(P, nu, nv, flip, closed);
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
      mesh.uv.push(t, u, v);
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
        if (lined) { tri(a, b, c); tri(b, d, c); }
      }
    });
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
const EYE_Y = 1.6795, EYE_X = 0.0315, NOSE_Y = 1.6455, MOUTH_Y = 1.6125, MOUTH_X = 0.0248;

/**
 * Distance to a head & neck, without what is too fine for it (faceRelief). The measures of `f` are metres more or less
 * than the average face: long (a share), wide (a share), jaw, chin, cheek, brow, nose (length), bridge, tip, wings, lips
 * (a share), mouth, eyes (apart), slant, fat, neck
 */
function headField(f) {
  const Y = (y) => EYE_Y + (y - EYE_Y) * (1 + f.long);
  const w = 1 + f.wide, eyeX = EYE_X + f.eyes, eyeY = EYE_Y;
  const jawX = 0.04 * w + f.jaw + f.fat * 0.008, chinX = 0.011 + f.jaw * 0.7;
  const jawY = Y(1.608), chinY = Y(1.5805), noseY = Y(NOSE_Y - f.nose), mouthY = Y(MOUTH_Y), noseZ = 0.1115 + f.tip;
  return (x, y, z) => {
    x = Math.abs(x);
    let d = ellipsoid(x, y - 1.7125, z + 0.004, 0.0755 * w, 0.0885, 0.096);
    d = melt(d, ellipsoid(x, y - Y(1.647), z - 0.033, 0.0585 * w + f.fat * 0.005, 0.077 * (1 + f.long), 0.0585), 0.028);
    // cheekbones, jaw, chin & cheeks
    d = melt(d, ellipsoid(x - 0.0465 * w, y - Y(1.6595), z - 0.0605, 0.0195 + f.cheek, 0.0135, 0.02), 0.024);
    d = melt(d, stick(x, y, z, jawX, jawY, 0.012, chinX, chinY + 0.003, 0.0795, 0.0145 + f.fat * 0.005, 0.0145), 0.03);
    d = melt(d, ellipsoid(x, y - chinY, z - 0.084 - f.chin, 0.0155 + f.jaw * 0.6, 0.0125, 0.0145), 0.018);
    d = melt(d, ellipsoid(x - 0.036 * w, y - Y(1.6235), z - 0.0535, 0.019 + f.fat * 0.007, 0.026, 0.0225 + f.fat * 0.006), 0.034);
    if (z > 0.04) {
      // brow, eye sockets, eyes under their lids
      d = melt(d, stick(x, y, z, 0.009, eyeY + 0.0145, 0.0865 + f.brow, 0.044, eyeY + 0.0175, 0.068 + f.brow * 0.5, 0.0085, 0.0085), 0.018);
      d = carve(d, ellipsoid(x - eyeX + 0.001, y - eyeY - 0.001, z - 0.0985, 0.0195, 0.0135, 0.0135), 0.014);
      const ex = x - eyeX, ey = y - eyeY - ex * f.slant, ez = z - 0.0752;
      d = melt(d, Math.sqrt(ex * ex * 0.92 + ey * ey + ez * ez) - 0.0136, 0.006);
      // nose: bridge, tip, wings, what is between the nostrils, & those
      d = melt(d, stick(x, y, z, 0, eyeY + 0.007, 0.0875 + f.bridge, 0, noseY + 0.004, noseZ - 0.0052, 0.0068, 0.0082 + f.wings * 0.4), 0.014);
      d = melt(d, ellipsoid(x, y - noseY, z - noseZ, 0.0094 + f.wings * 0.5, 0.0082, 0.0088), 0.008);
      d = melt(d, ellipsoid(x - 0.0108 - f.wings, y - noseY + 0.0042, z - 0.0995, 0.006, 0.0064, 0.0092), 0.0065);
      d = melt(d, stick(x, y, z, 0, noseY - 0.006, noseZ - 0.004, 0, noseY - 0.0112, 0.0985, 0.0034, 0.0045), 0.006);
      d = carve(d, ellipsoid(x - 0.0068 - f.wings * 0.6, y - noseY + 0.0105, z - 0.1045, 0.0034 + f.wings * 0.3, 0.004, 0.0058), 0.002);
      // round over the teeth, & a hollow above the chin
      d = melt(d, ellipsoid(x, y - mouthY, z - 0.0785, 0.031 + f.mouth, 0.026, 0.0205), 0.022);
      d = carve(d, ellipsoid(x, y - mouthY + 0.0165, z - 0.1085, 0.02, 0.0065, 0.0085), 0.012);
    }
    // neck, with the muscles from behind the ears to the notch between the collarbones
    const r = 0.052 + f.neck;
    d = melt(d, stick(x, y, z, 0, 1.44, -0.022, 0, 1.625, -0.018, r * 0.94, r * 0.97), 0.018);
    d = melt(d, stick(x, y, z, 0.012, 1.475, 0.026, 0.05, 1.635, -0.02, 0.0085, 0.011), 0.02);
    return f.neck > 0 ? melt(d, ellipsoid(x, y - 1.533, z - 0.036, 0.008, 0.012, 0.0085), 0.012) : d;
  };
}

// The opening between the eyelids `ex` metres out from the middle of an eye: how far up & down it goes
const eyeOpening = (ex, woman) => {
  const e = ex / 0.0152, open = Math.max(0, 1 - e * e);
  return [(0.0053 + 0.0011 * woman) * open ** (e < 0 ? 0.62 : 0.8) + 0.0012 * e * Math.min(1, open * 4), -(0.0044 + 0.0004 * woman) * open ** (e < 0 ? 0.85 : 0.65) + 0.0012 * e * Math.min(1, open * 4)];
};
// The lips `x` metres from the middle of the mouth: how far up & down from the line between them they go
const lipEdges = (x, lips, mouthX = MOUTH_X) => {
  const c = Math.min(1, x / mouthX), k = 1 + lips;
  return [0.0078 * k * (1 - c ** 2.2) ** 0.9 * (1 - 0.2 * bell(x, 0, 0.0036)), -0.0092 * k * (1 - c ** 2.6) ** 0.8, 0.0007 * bell(x, 0, 0.006) + 0.0006 * c * c]; // (& where that line is)
};

/** What the lids, lips & folds of a face add to it, metres: `x` from the middle, `y` on the average face */
function faceRelief(x, y, { lips = 0, mouth = 0, eyes = 0, slant = 0, fat = 0 }, woman = 0) {
  let h = 0;
  const ex = x - EYE_X - eyes, ey = y - EYE_Y - ex * slant;
  if (Math.abs(ex) < 0.024 && Math.abs(ey) < 0.02) {
    const [up, down] = eyeOpening(ex, woman), side = ease(0.021, 0.011, Math.abs(ex));
    h -= 0.0015 * ease(-0.0002, 0.0007, Math.min(up - ey, ey - down));
    h += side * (0.0005 * bell(ey, up + 0.0012, 0.0012) - 0.001 * bell(ey, up + 0.0038, 0.0011) + 0.0009 * bell(ey, up + 0.0068, 0.0028) - 0.0005 * bell(ey, down - 0.0062, 0.002));
  }
  const mouthX = MOUTH_X + mouth, my = y - MOUTH_Y;
  if (x < mouthX + 0.014 && Math.abs(my) < 0.03) {
    const [up, down, line] = lipEdges(x, lips, mouthX), c = Math.min(1, x / mouthX), full = (1 - c * c) ** 0.85, at = my - line;
    if (at > 0 && up > 1e-4) h += 0.0019 * (1 + 0.5 * lips) * full * Math.sin(PI * Math.min(1, 0.1 + 0.9 * at / up)) ** 0.7 * ease(1.02, 0.85, at / up);
    if (at < 0 && down < -1e-4) h += 0.0029 * (1 + 0.5 * lips) * full * Math.sin(PI * Math.min(1, 0.1 + 0.9 * at / down)) ** 0.7 * ease(1.04, 0.8, at / down);
    h += 0.0002 * full * bell(at, up + 0.0004, 0.0009); // (the edge of the upper lip catches light)
    h -= (0.0017 * ease(1.05, 0.8, x / mouthX)) * bell(at, 0, 0.0011) + 0.0011 * bell(x, mouthX + 0.002, 0.0035) * bell(at, -0.0005, 0.004);
    // the groove under the nose
    h += ease(up, up + 0.003, at) * ease(0.026, 0.019, at) * (0.0006 * bell(x, 0.0048, 0.0019) - 0.0008 * bell(x, 0, 0.0027));
  }
  // from the nose's wings to beside the mouth
  const fold = x - (0.0185 + 0.5 * (NOSE_Y - 0.002 - y));
  return h - (0.0007 + 0.001 * fat) * bell(fold, 0, 0.0028) * ease(NOSE_Y + 0.003, NOSE_Y - 0.006, y) * ease(MOUTH_Y - 0.004, MOUTH_Y + 0.008, y);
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

// The columns of a face, degrees from the front, & its rows: heights at the front, or degrees up from inside the skull
const COLUMNS = [180, 155, 130, 110, 94, 80, 67, 56, 47, 40, 34.5, 30, 26, 22.5, 19.5, 16.5, 13.5, 11, 8.8, 6.8, 5, 3.3, 1.6, 0];
const SKULL_ROWS = [90, 74, 59, 46, 36, 27, 19, 12, 6];
const FACE_ROWS = [1.701, 1.6955, 1.6905, 1.6875, 1.685, 1.6825, 1.6795, 1.677, 1.6745, 1.671, 1.666, 1.66, 1.654, 1.6495, 1.646, 1.643, 1.64, 1.6375, 1.635,
  1.6325, 1.629, 1.6255, 1.6225, 1.62, 1.6175, 1.6152, 1.6135, 1.612, 1.6095, 1.6065, 1.603, 1.5985, 1.592, 1.585, 1.578, 1.5705, 1.561, 1.548, 1.53];
const NECK_ROWS = [1.527, 1.512, 1.5, 1.475]; // (the last two lie on the shoulders)
const HEAD_NV = SKULL_ROWS.length + FACE_ROWS.length + NECK_ROWS.length, HEAD_NU = COLUMNS.length * 2 - 1;
const near = (list, first = 0) => list.map((x) => x + first);
const bothSides = (columns) => [...columns, ...columns.map((c) => HEAD_NU - 1 - c).reverse()].filter((c, i, all) => c !== all[i - 1]);
const HEAD_LODS = [
  [bothSides([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14, 15, 16, 17, 18, 19, 21, 23]),
    [0, 2, 4, 6, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 44, 46, 47, 49, 50, 51]],
  [bothSides([0, 2, 4, 6, 8, 11, 14, 17, 19, 21, 23]), [0, 3, 4, 6, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 32, 34, 36, 38, 40, 42, 44, 46, 47, 50, 51]],
  [bothSides([0, 2, 5, 8, 14, 23]), [0, 4, 6, 10, 15, 19, 24, 30, 36, 41, 47, 51]]
];
// (nobody sees the skull: every head has hair or a hat on)
const UNDER_HAIR = (us, vs) => vs[1] <= 2 || (Math.abs(us[0] - us[1]) < 9 && Math.min(COLUMNS[Math.min(us[1], HEAD_NU - 1 - us[1])], COLUMNS[Math.min(us[0], HEAD_NU - 1 - us[0])]) >= 130 && vs[1] < 19);
const neckBones = (x, y) => [BONE.HEAD, BONE.CHEST, ease(1.57, 1.49, y)];

/** Where the point i columns & j rows (or parts of one) into the picture of a face is, on the head with that field */
function faceAt(field, { long, woman }, i, j) {
  const part = (list, k) => { const n = Math.min(list.length - 2, Math.max(0, Math.floor(k))); return lerp(list[n], list[n + 1], k - n); };
  const a = -(part(COLUMNS, i) * PI) / 180, n = SKULL_ROWS.length;
  if (j <= n - 1) return onto(field, j ? a : 0, 1.7, (part(SKULL_ROWS, j) * PI) / 180);
  j -= n;
  if (j < 0) return onto(field, a, 1.7, (SKULL_ROWS[n - 1] * -j * PI) / 180);
  const under = j - FACE_ROWS.length - NECK_ROWS.length + 2;
  if (under >= -0.5) return under < 0 ? trunk(woman, 1.52, a, 0.0015) : trunk(woman, lerp(1.52, 1.465, under), a, lerp(0.0015, -0.005, under));
  if (j >= FACE_ROWS.length - 1) return onto(field, a, part([FACE_ROWS.at(-1), ...NECK_ROWS], j - FACE_ROWS.length + 1), 0, 0.16);
  const row = part(FACE_ROWS, j), y = row < EYE_Y ? EYE_Y + (row - EYE_Y) * (1 + long) : row, from = Math.max(y, 1.634); // (the jaw & what is under it are seen from inside the mouth)
  return onto(field, a, from, Math.atan2(y - from, 0.095));
}

function head(f) {
  const field = headField(f), woman = f.woman;
  sheet({
    nu: HEAD_NU, nv: HEAD_NV, half: true, kind: KIND.SKIN, tile: [`face${model}`, 512, 512, f], lods: HEAD_LODS, hidden: UNDER_HAIR, bones: (x, y, z, u, v) => (v * (HEAD_NV - 1) > HEAD_NV - 2.5 ? [BONE.CHEST, BONE.CHEST, 0] : neckBones(x, y)),
    at: (u, v, i, j) => {
      const p = faceAt(field, f, i, j), y = FACE_ROWS[j - SKULL_ROWS.length];
      if (p[2] > 0.045 && y > 1.58) {
        const h = faceRelief(Math.abs(p[0]), y, f, woman), l = Math.hypot(p[0], p[2]);
        p[0] += (h * p[0]) / l; p[2] += (h * p[2]) / l;
      }
      return p;
    }
  });
  // Ears: a rim round a hollow, a lobe below, standing off the head at the back
  const side = (y, z) => { let x = 0.1; for (let k = 0; k < 12; k++) x -= field(x, y, z); return x; }, x0 = side(1.664, 0.006) - 0.004;
  sheet({
    nu: 25, nv: 8, mirror: true, flip: true, kind: KIND.SKIN, tile: ['ear', 96, 96], lods: [[14, 7], [8, 4], null], bones: neckBones,
    at: (u, v) => {
      const ring = Math.round(v * 7), a = -u * 2 * PI, up = Math.cos(a), back = -Math.sin(a); // (from the top, backwards)
      const r = [0, 0.3, 0.52, 0.7, 0.84, 0.95, 1, 0.8][ring], lobe = ease(-0.45, -0.95, up);
      const deep = [-0.0035, -0.002, 0.0045, 0.0018, 0.0062, 0.0072, 0.0035, -0.012][ring];
      const high = r * up * (up > 0 ? 0.031 : 0.0315), wide = r * back * (back > 0 ? 0.0185 - 0.0065 * ease(0.2, -1, up) : 0.0125);
      const flat = lobe * r * 0.0035 * (ring > 1 && ring < 6 ? 1 : 0);
      const off = 0.0035 + (wide + 0.0125) * 0.42 + Math.max(0, high) * 0.1, y = 1.6635 + high + wide * 0.1, z = -0.006 - wide - high * 0.2;
      const out = x0 + (ring === 7 ? -0.004 : (deep - flat) * lerp(0.25, 1, ease(-0.9, 0.1, back)) + off), head = side(y, z);
      return [ring === 7 ? Math.min(out, head - 0.002) : Math.max(out, head + 0.0008 + 0.0022 * ease(0.6, 0.95, r) + Math.max(0, deep) * 0.3), y, z];
    }
  });
}

// ---- Hair ----
// Where hair ends, degrees up from inside the skull, by degrees round from the front
const HAIRLINE = curve([[0, 27], [12, 28.5], [27, 32], [38, 30], [47, 22], [56, 12], [64, 4], [70, -12], [80, -16], [87, -4], [97, -1], [108, -7], [117, -26], [135, -42], [180, -48]]);
const SOFT_HAIRLINE = curve([[0, 28], [22, 29], [38, 25], [50, 15], [60, 4], [68, -12], [78, -18], [86, -5], [97, -1], [108, -7], [117, -26], [135, -42], [180, -48]]);
const LOW_HAIRLINE = curve([[0, 21], [20, 22], [38, 20], [52, 9], [64, -4], [72, -16], [82, -18], [92, -10], [106, -16], [118, -32], [140, -46], [180, -50]]);
const deg = (a) => Math.abs(((a * 180) / PI));
/** The skull that hair grows on: distance to it */
const scalp = (f) => (x, y, z) => melt(ellipsoid(x, y - 1.7125, z + 0.004, 0.0755 * (1 + f.wide), 0.0885, 0.096), stick(x, y, z, 0, 1.5, -0.02, 0, 1.625, -0.016, 0.054 + f.neck, 0.052 + f.neck), 0.03);

/**
 * A layer of hair over the scalp down to its hairline, thickness(a, e, y) thick (a: degrees round from the front, + on the
 * left; e: degrees up). It runs out from a crown `tilt` degrees back from the top of the head
 */
function scalpHair(f, { tile, thick, line = HAIRLINE, kind = KIND.HAIR, layers = 1, lift = 0.0025, rim = 0.12, levels = 3, tilt = 28 }) {
  const skull = scalp(f), ct = Math.cos((tilt * PI) / 180), st = Math.sin((tilt * PI) / 180);
  // the way that is `a` round from the front of the crown & `down` from it: [degrees round, degrees up] as seen from the front
  const way = (a, down) => {
    const x = Math.sin(down) * Math.sin(a), y0 = Math.cos(down), z0 = Math.sin(down) * Math.cos(a), y = y0 * ct + z0 * st, z = z0 * ct - y0 * st;
    return [Math.atan2(x, z), Math.asin(clamp(y, -1, 1))];
  };
  for (let layer = 0; layer < layers; layer++) {
    const ends = new Map(); // how far down each strand goes
    sheet({
      nu: 37, nv: 15, kind, tile: [tile + (layer ? 'Wisps' : ''), 512, 256], bones: neckBones,
      lods: [layer ? [18, 7] : [24, 10], layer ? null : [16, 7], layer || levels < 3 ? null : [8, 4]],
      at: (u, v) => {
        const a = -PI + u * 2 * PI;
        if (!ends.has(u)) {
          let low = 0.2, high = PI;
          for (let k = 0; k < 24; k++) {
            const mid = (low + high) / 2, [b, up] = way(a, mid);
            if ((up * 180) / PI > line(deg(b)) - layer * 2) low = mid; else high = mid;
          }
          ends.set(u, low);
        }
        const [b, up] = way(v ? a : 0, ends.get(u) * v ** 0.95), s = (b * 180) / PI, e = (up * 180) / PI;
        const over = Math.max(0.0008, (thick(s, e, 0) + layer * lift) * lerp(1, rim, ease(kind === KIND.HAIR ? 0.55 : 0.62, 1, v)));
        return onto((x, y, z) => skull(x, y, z) - over, b, 1.7, up, 0.3);
      }
    });
  }
}

/**
 * Long hair in one piece from a parting, `side` metres to the left, over the temples & down to the ends: rings
 * [y, half width, front, back] below the ears, thick(share down) over the scalp, open at the face by `open` degrees
 */
function longHair(f, { table, tile, thick = 0.013, open = 52, front = 29, wave = 0, wide = 0, part = 0 }) {
  const skull = scalp(f), [rx, rf, rb] = [1, 2, 3].map((k) => rows(table, k)), low = table.at(-1)[0], split = 0.5, FALL = 1.7;
  for (let layer = 0; layer < 2; layer++) {
    sheet({
      nu: 33, nv: 17, kind: KIND.HAIR, tile: [tile + (layer ? 'Wisps' : ''), 512, 256], closed: false, lined: !layer,
      lods: [layer ? [14, 7] : [22, [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16]], layer ? null : [14, [0, 1, 3, 5, 7, 8, 11, 16]], layer ? null : [8, 5]],
      bones: (x, y) => [BONE.HEAD, BONE.CHEST, 0.85 * ease(1.56, 1.42, y)],
      at: (u, v) => {
        // (starts at the face's left & ends at its right, round the back)
        const t = u * 2 - 1, half = 1 - Math.abs(t), sign = t < 0 ? 1 : -1, back = half ** 0.8;
        const e0 = lerp(front, 180 - 42, half) * (PI / 180); // along the parting, over the top to the back
        const a1 = lerp(open, 180, back) * (PI / 180) * sign, lead = part * (1 - half) ** 0.7;
        const from = [lead * 0.7, Math.sin(e0), Math.cos(e0)], to = [Math.sin(a1), 0.02, Math.cos(a1)];
        const w = Math.min(1, v / split), swing = ease(0, 1, w) * 0.35 + w * 0.65;
        const d = [0, 1, 2].map((k) => lerp(from[k], to[k], swing)), l = Math.hypot(...d) || 1;
        const edge = lerp(0.14, 1, ease(0, 0.16, half)), over = (thick * (0.3 + 0.7 * ease(0, 0.6, w)) * edge + layer * 0.003) * (1 + wide * w);
        const round = Math.atan2(d[0], d[2]), up = Math.asin(d[1] / l), p = onto((x, y, z) => skull(x, y, z) - over, round, FALL, up, 0.3);
        if (v <= split) return p;
        const k = (v - split) / (1 - split), y = lerp(p[1], low + layer * 0.025 + 0.014 * Math.sin(u * 23 + layer) * k, k), s = Math.sin(a1), c = Math.cos(a1);
        const swell = 1 + layer * 0.03 + wave * Math.sin(k * 11 + u * 7) * k, hang = ease(0, 0.4, k);
        return [lerp(p[0], s * rx(y) * swell, hang), y, lerp(p[2], c * (c > 0 ? rf(y) : rb(y)) * swell - 0.018, hang)];
      }
    });
  }
}

/** A knot or tail of hair: rings [y, half width, half depth, z] */
function tuft(table, tile) {
  const [rx, rz, z] = [1, 2, 3].map((k) => rows(table, k));
  sheet({
    nu: 13, nv: 9, kind: KIND.HAIR, tile: [tile, 512, 256], lods: [[12, 8], [6, 5], [4, 3]],
    bones: (x, y) => [BONE.HEAD, BONE.CHEST, 0.6 * ease(1.58, 1.45, y)],
    at: (u, v) => {
      const a = -PI + u * 2 * PI, y = lerp(table[0][0], table.at(-1)[0], v);
      return [Math.sin(a) * rx(y), y, z(y) + Math.cos(a) * rz(y)];
    }
  });
}

const crop = (top, sides, wild = 0) => (a, e) => lerp(sides, top, ease(12, 50, e)) * (1 + wild * Math.sin(a * 0.13 + e * 0.07) * Math.sin(e * 0.11 + a * 0.05));
const HAIR = {
  buzz: (f) => scalpHair(f, { tile: 'hairBuzz', thick: () => 0.0042, rim: 0.55 }),
  short: (f) => scalpHair(f, { tile: 'hairShort', thick: crop(0.015, 0.004, 0.15), layers: 2 }),
  side: (f) => scalpHair(f, { tile: 'hairShort', thick: (a, e) => lerp(0.004, 0.02 + 0.007 * Math.sin((a + 40) / 57), ease(12, 50, e)), layers: 2, rim: 0.3 }),
  mop: (f) => scalpHair(f, { tile: 'hairWavy', thick: crop(0.024, 0.014, 0.3), line: LOW_HAIRLINE, layers: 2, rim: 0.35 }),
  curls: (f) => scalpHair(f, { tile: 'hairCurly', thick: crop(0.02, 0.006, 0.12), line: SOFT_HAIRLINE, layers: 2, rim: 0.15 }),
  afro: (f) => scalpHair(f, { tile: 'hairCurly', line: SOFT_HAIRLINE, thick: (a, e) => 0.046 + 0.014 * ease(0, 50, e) - 0.02 * bell(a, 0, 40) * ease(60, 30, e), layers: 2, rim: 0.08, lift: 0.006 }),
  long: (f) => longHair(f, { tile: 'hairLong', table: [[1.72, 0.085, 0.066, 0.1], [1.64, 0.087, 0.074, 0.105], [1.58, 0.084, 0.078, 0.098], [1.52, 0.092, 0.08, 0.092], [1.46, 0.108, 0.088, 0.108], [1.37, 0.108, 0.1, 0.122]] }),
  wavy: (f) => longHair(f, { tile: 'hairWaves', part: 0.35, thick: 0.017, wide: 0.4, wave: 0.045, table: [[1.72, 0.094, 0.068, 0.112], [1.64, 0.101, 0.078, 0.116], [1.58, 0.104, 0.084, 0.11], [1.52, 0.11, 0.086, 0.102], [1.45, 0.112, 0.09, 0.11]] }),
  bob: (f) => longHair(f, { tile: 'hairLong', part: 0.45, thick: 0.015, table: [[1.72, 0.088, 0.07, 0.105], [1.64, 0.094, 0.08, 0.108], [1.59, 0.093, 0.084, 0.1], [1.565, 0.086, 0.08, 0.092]] }),
  tail: (f) => {
    scalpHair(f, { tile: 'hairBack', thick: crop(0.009, 0.005), line: SOFT_HAIRLINE, tilt: 88, rim: 0.2 });
    tuft([[1.752, 0.006, 0.006, -0.094], [1.745, 0.018, 0.016, -0.106], [1.72, 0.027, 0.022, -0.122], [1.67, 0.03, 0.024, -0.132], [1.6, 0.026, 0.02, -0.13], [1.53, 0.018, 0.014, -0.124], [1.49, 0.004, 0.004, -0.12]], 'hairLocks');
  },
  bun: (f) => {
    scalpHair(f, { tile: 'hairBack', thick: crop(0.009, 0.006), line: SOFT_HAIRLINE, tilt: 64, rim: 0.2 });
    tuft([[1.795, 0.004, 0.004, -0.084], [1.785, 0.024, 0.022, -0.088], [1.762, 0.035, 0.032, -0.094], [1.738, 0.028, 0.026, -0.098], [1.724, 0.01, 0.01, -0.094]], 'hairKnot');
  },
  beanie: (f) => {
    scalpHair(f, { tile: 'hairBuzz', thick: () => 0.003 });
    scalpHair(f, { tile: 'knitHat', tilt: 0, kind: KIND.BAG, thick: (a, e) => 0.0085 + 0.007 * ease(40, 75, e) + 0.002 * bell(e, 24, 4), line: curve([[0, 19], [50, 15], [90, 6], [180, -8]]), rim: 0.95 });
  },
  cap: (f) => {
    scalpHair(f, { tile: 'hairBuzz', thick: () => 0.004 });
    scalpHair(f, { tile: 'cap', tilt: 0, kind: KIND.BAG, thick: (a, e) => 0.009 + 0.012 * bell(e, 45, 28), line: curve([[0, 21], [50, 20], [90, 16], [180, 2]]), rim: 0.85 });
    // its peak
    sheet({
      nu: 13, nv: 5, kind: KIND.BAG, tile: ['peak', 64, 32], closed: false, bones: neckBones, lods: [[12, 4], [6, 2], [4, 1]],
      at: (u, v) => {
        const s = u * 2 - 1, out = [0, 0.6, 1, 1, 0][Math.round(v * 4)], low = [0, 0, 0, 0.004, 0.006][Math.round(v * 4)];
        const a = s * 0.95;
        return [Math.sin(a) * (0.085 + out * 0.004), 1.735 - out * 0.016 - s * s * 0.012 - low, Math.cos(a) * 0.098 + out * 0.07 * Math.sqrt(1 - (s * 0.96) ** 2) - 0.004];
      }
    });
  }
};

// ============================================================================
// BODIES & CLOTHES
// ============================================================================
// Trunks as rings [y, half width, front, back, middle]: men's & women's
const TRUNK = [[
  [1.56, 0.054, 0.05, 0.057, -0.014], [1.54, 0.062, 0.052, 0.064, -0.018], [1.515, 0.092, 0.058, 0.078, -0.022], [1.49, 0.132, 0.072, 0.088, -0.022],
  [1.465, 0.172, 0.087, 0.095, -0.019], [1.43, 0.192, 0.104, 0.1, -0.015], [1.4, 0.183, 0.112, 0.102, -0.013], [1.35, 0.178, 0.12, 0.104, -0.01], [1.27, 0.166, 0.12, 0.1, -0.006],
  [1.2, 0.158, 0.114, 0.093, -0.002], [1.13, 0.154, 0.111, 0.088, 0], [1.06, 0.157, 0.108, 0.09, 0], [0.99, 0.163, 0.102, 0.103, 0],
  [0.935, 0.167, 0.096, 0.115, 0], [0.885, 0.158, 0.084, 0.11, 0], [0.845, 0.12, 0.06, 0.08, 0]
], [
  [1.555, 0.046, 0.045, 0.051, -0.013], [1.535, 0.053, 0.047, 0.056, -0.016], [1.51, 0.08, 0.052, 0.068, -0.02], [1.485, 0.116, 0.064, 0.077, -0.02],
  [1.46, 0.153, 0.077, 0.083, -0.017], [1.42, 0.171, 0.091, 0.088, -0.013], [1.39, 0.162, 0.098, 0.088, -0.01], [1.35, 0.156, 0.103, 0.088, -0.006], [1.27, 0.143, 0.1, 0.084, -0.002],
  [1.2, 0.131, 0.093, 0.079, 0], [1.13, 0.125, 0.089, 0.077, 0], [1.06, 0.142, 0.095, 0.088, 0], [0.99, 0.166, 0.099, 0.108, 0],
  [0.935, 0.177, 0.096, 0.122, 0], [0.885, 0.168, 0.085, 0.117, 0], [0.845, 0.125, 0.06, 0.085, 0]
]].map((t) => [1, 2, 3, 4].map((k) => rows(t, k)));

// Limbs along their bones: arms [distance from the shoulder, half thickness, half width, in towards the body], legs
// [y, half width, front, back, forward]
const ARM = [[[-0.03, 0.014, 0.026, -0.072], [-0.02, 0.031, 0.036, -0.058], [0, 0.043, 0.046, -0.038], [0.035, 0.048, 0.052, -0.022], [0.1, 0.047, 0.053, -0.01],
  [0.17, 0.044, 0.051, -0.001], [0.235, 0.043, 0.045, 0], [0.3, 0.04, 0.043, 0], [0.36, 0.041, 0.043, 0], [0.42, 0.037, 0.038, 0], [0.5, 0.029, 0.031, 0], [0.555, 0.0245, 0.029, 0]],
[[-0.03, 0.012, 0.022, -0.064], [-0.02, 0.027, 0.031, -0.052], [0, 0.036, 0.039, -0.034], [0.035, 0.04, 0.045, -0.02], [0.1, 0.039, 0.045, -0.008],
  [0.17, 0.038, 0.042, 0], [0.235, 0.034, 0.037, 0], [0.3, 0.032, 0.035, 0], [0.36, 0.033, 0.035, 0], [0.42, 0.029, 0.031, 0], [0.5, 0.023, 0.026, 0], [0.555, 0.02, 0.0245, 0]]]
  .map((t) => [1, 2, 3].map((k) => rows(t, k)));
const LEG = [[[0.975, 0.054, 0.054, 0.06, 0], [0.925, 0.066, 0.074, 0.085, 0], [0.865, 0.082, 0.088, 0.095, 0.002], [0.77, 0.079, 0.084, 0.084, 0.006], [0.67, 0.07, 0.076, 0.072, 0.008],
  [0.59, 0.061, 0.067, 0.062, 0.008], [0.535, 0.055, 0.061, 0.054, 0.008], [0.5, 0.053, 0.061, 0.052, 0.008], [0.465, 0.051, 0.055, 0.053, 0.004], [0.415, 0.052, 0.052, 0.062, 0],
  [0.335, 0.054, 0.05, 0.066, -0.004], [0.245, 0.045, 0.045, 0.052, -0.003], [0.17, 0.036, 0.039, 0.04, 0], [0.11, 0.034, 0.038, 0.038, 0], [0.06, 0.035, 0.04, 0.038, 0]],
[[0.975, 0.056, 0.056, 0.064, 0], [0.925, 0.07, 0.076, 0.092, 0], [0.865, 0.087, 0.087, 0.098, 0.003], [0.77, 0.08, 0.081, 0.083, 0.006], [0.67, 0.069, 0.071, 0.069, 0.008],
  [0.59, 0.058, 0.061, 0.058, 0.008], [0.535, 0.051, 0.056, 0.05, 0.008], [0.5, 0.048, 0.055, 0.048, 0.008], [0.465, 0.046, 0.05, 0.049, 0.004], [0.415, 0.047, 0.047, 0.057, 0],
  [0.335, 0.048, 0.045, 0.06, -0.004], [0.245, 0.039, 0.04, 0.046, -0.003], [0.17, 0.031, 0.035, 0.035, 0], [0.11, 0.029, 0.033, 0.033, 0], [0.06, 0.03, 0.035, 0.034, 0]]]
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
const neckline = (top) => (c) => lerp(top[1], top[0], ease(0.1, 1, c));

/**
 * What covers the trunk. top: [y at the front, at the back] of the neckline; hem: y of its lower edge, or with `skirt` of
 * a coat's or a dress's; fit: how far it stands off the body; loose: how straight it hangs from the chest; opening(y):
 * half the width of what is seen of the clothes underneath, `sunk` metres in; hang: how much wider the hem is
 */
function trunkCloth(o, female) {
  const { top = [1.482, 1.545], hem = 0.93, fit = 0.012, loose = 0.5, opening, sunk = 0.008, flare = 0, folds = 1, puffs = 0, kind = KIND.TOP, tile } = o;
  const nv = 29, neck = neckline(top);
  sheet({
    nu: 41, nv, kind, tile, bones: trunkBones,
    lods: [[[0, 3, 6, 9, 11, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 27, 29, 31, 34, 37, 40], [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 27, 28]], [[0, 4, 8, 12, 15, 17, 19, 20, 21, 23, 25, 28, 32, 36, 40], [0, 2, 3, 4, 6, 9, 12, 15, 18, 21, 24, 26, 28]], [8, 6]],
    at: (u, v, i, j) => {
      const t = u * 2 - 1, a = (0.72 * t + 0.28 * t * t * t) * PI, c = Math.cos(a); // (closer together at the front)
      const last = j === nv - 1, k = last ? 1 : v * 1.0357;
      const from = neck(c), y = lerp(from, hem, Math.min(1, k));
      const p = trunk(female, Math.max(y, 0.93), a, fit * ease(1.55, 1.46, y));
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
    at: (u, v) => trunk(female, lerp(1.508, 1.36, v), -PI + u * 2 * PI, -0.002)
  });
}

/** Along the left arm: at distance d, a round from the front */
const alongArm = (female, d, a, rx, rz, inward = 0, forward = 0) => {
  const s = SHOULDER[female], c = Math.sin(a) * rx + inward;
  return [s[0] + ARM_X * d - ARM_Y * c, s[1] + ARM_Y * d + ARM_X * c, s[2] + Math.cos(a) * rz + forward];
};
const armBones = (d) => (d < 0.2 ? [BONE.CHEST, BONE.UPPER_ARM, ease(-0.07, 0.06, d)] : d < 0.45 ? [BONE.UPPER_ARM, BONE.FOREARM, ease(0.255, 0.345, d)] : [BONE.FOREARM, BONE.HAND, ease(0.52, 0.58, d)]);

/** A sleeve (or a bare arm) from the shoulder or `from` to `to` metres along it, `fit` metres off the skin, `cuff` wide */
function sleeve({ from = -0.03, to = 0.545, fit = 0.008, cuff = 0, kind = KIND.TOP, folds = 1, puffs = 0, tile }, female) {
  const [rx, rz, inward] = ARM[female], nv = 19, long = to > 0.4;
  sheet({
    nu: 15, nv, kind, tile, mirror: true, bones: (x, y, z, u, v) => armBones(lerp(from, to, v)),
    lods: [[10, [0, 1, 2, 3, 6, 8, 9, 10, 11, 13, 15, 16, 17, 18]], [6, [0, 1, 3, 6, 8, 10, 12, 15, 17, 18]], [4, [0, 2, 6, 10, 18]]],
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

/** Hands, relaxed: a palm with four fingers & a thumb on it, or a mitten from further away */
function hand(female) {
  const k = female ? 0.88 : 1, wrist = 0.545;
  const palm = curve([[0, 0.0235], [0.03, 0.0165], [0.06, 0.0155], [0.095, 0.0125], [0.13, 0.0105], [0.165, 0.008], [0.178, 0.002]]);
  const width = curve([[0, 0.026], [0.03, 0.034], [0.06, 0.0405], [0.095, 0.0405], [0.13, 0.035], [0.165, 0.024], [0.178, 0.006]]);
  // (fingers curl in: from the arm's line towards the thigh)
  const curl = (d) => -0.55 * Math.max(0, d - 0.075) ** 1.5 * 6;
  const turn = 0.45, c = Math.cos(turn), s = Math.sin(turn);
  // across the palm (+ forward, where the thumb is), out from it (+ the back of the hand)
  const place = (d, across, out) => alongArm(female, wrist + d * k, 0, 0, 0, (out * c + across * s) * k, (across * c - out * s) * k + 0.002);
  const bones = (x, y, z, u, v) => [BONE.HAND, BONE.FOREARM, 0.4 * ease(0.1, 0, v)];
  const part = (nu, nv, at, lods, share = false) => sheet({ nu, nv, mirror: true, kind: KIND.SKIN, tile: share ? ['finger', 32, 64] : ['hand', 64, 96], bones: share ? () => [BONE.HAND, BONE.HAND, 0] : bones, lods, at });
  const end = 0.092;
  part(11, 8, (u, v, i, j) => {
    const a = -PI + u * 2 * PI, last = j === 7, d = last ? end : (v * end * 7) / 6;
    return place(Math.min(d, end), Math.cos(a) * width(d) * (last ? 0.3 : 1), Math.sin(a) * palm(d) * (last ? 0.3 : 1) + curl(d));
  }, [[8, 7], null, null]);
  part(9, 7, (u, v) => {
    const a = -PI + u * 2 * PI, d = v * 0.178;
    return place(d, Math.cos(a) * width(d), Math.sin(a) * palm(d) + curl(d));
  }, [null, [6, [0, 2, 3, 5, 6]], [4, 2]]);
  const finger = (root, dir, length, r, bend) => part(7, 6, (u, v, i, j) => {
    const a = -PI + u * 2 * PI, t = [0, 0.25, 0.5, 0.75, 0.93, 1][j], radius = r * [1, 0.97, 0.98, 0.88, 0.68, 0.05][j], b = bend * t * t;
    const d = root[0] + length * t * dir[0], across = root[1] + length * t * dir[1], out = root[2] + length * (t * dir[2] - b);
    return place(d + Math.sin(a) * radius * bend * t, across + Math.cos(a) * radius, out + Math.sin(a) * radius);
  }, [[5, 4], null, null], true);
  [[0.029, 0.074, 0.0088, 0.3], [0.0098, 0.081, 0.009, 0.4], [-0.0098, 0.075, 0.0086, 0.48], [-0.0275, 0.06, 0.0076, 0.52]].forEach(([across, length, r, bend]) =>
    finger([0.082, across, curl(0.09)], [0.95, across * 0.8, -0.18], length, r, bend));
  const thumb = finger;
  thumb([0.022, 0.026, -0.004], [0.8, 0.42, -0.3], 0.072, 0.0105, 0.1);
}

/** What covers the hips under a top, from the waist to the crotch */
function hips(o, female) {
  const { fit = 0.006, waist = 1.06, kind = KIND.LEGS, tile } = o;
  sheet({
    nu: 25, nv: 9, kind, tile, lods: [[16, 5], [10, 3], [8, 2]],
    bones: (x, y) => (y > 1 ? [BONE.PELVIS, BONE.CHEST, ease(1, 1.17, y)] : [BONE.PELVIS, x < 0 ? OTHER_SIDE[BONE.THIGH] : BONE.THIGH, thighShare(x, y)]),
    at: (u, v) => {
      const a = -PI + u * 2 * PI, y = lerp(waist, 0.835, v), under = ease(0.875, 0.835, y);
      const p = trunk(female, Math.max(y, 0.88), a, fit);
      return [p[0] * (1 - 0.25 * under), y, p[2] * (1 - 0.8 * under)];
    }
  });
}

/**
 * Trouser legs, stockings or bare legs from y `from` to `to`, `fit` metres off the skin at the top; `wide`: the least half
 * width below the knee (so 0 is tight); stack: how much cloth piles up over the shoes
 */
function legs({ from = 0.92, to = 0.055, fit = 0.007, wide = 0.06, kind = KIND.LEGS, folds = 1, stack = 1, tile }, female) {
  const [rx, rf, rb, fz] = LEG[female], nv = 25;
  sheet({
    nu: 17, nv, kind, tile, mirror: true, lods: [[10, [0, 2, 4, 6, 8, 10, 11, 12, 13, 15, 18, 20, 22, 23, 24]], [7, [0, 3, 6, 9, 11, 13, 16, 20, 23, 24]], [5, [0, 4, 8, 12, 17, 24]]],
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
        out += 0.004 * folds * (creases(a + y * 5, y * 7, 5) - 0.3) + 0.005 * folds * bell(y, 0.86, 0.05) * creases(a * 0.8, y * 24 + a * 2, 6);
        out += 0.004 * bell(Math.abs(a), 0, 0.3) * hang * folds;
      }
      if (last) out -= 0.01;
      // the seat & the hem over the instep
      return [0.09 + s * (x + out) * (s < 0 ? lerp(1, 0.86, ease(0.8, 0.9, y)) : 1), y + (kind === KIND.SKIN ? 0 : 0.012 * Math.max(0, c) * ease(0.12, 0.05, y)), forward + c * (z + out)];
    }
  });
}

/** A shoe round the left foot; heel & toe: how high & how long; boots go up to `shaft` */
function shoe({ kind = KIND.SHOE, tile, sole = 0.008, toe = 0, slim = 1, heel = 0, shaft = 0, low = 0 }, female) {
  const k = female ? 0.9 : 1;
  const S = [[-0.09, 0.012, -0.03, -0.068], [-0.082, 0.032, 0.004, -0.078], [-0.055, 0.0395, 0.03, -0.08], [-0.012, 0.0425, 0.026, -0.08], [0.035, 0.045, 0.004, -0.08], [0.085, 0.049, -0.021, -0.08],
    [0.13, 0.05, -0.033, -0.08], [0.165, 0.045, -0.041, -0.079], [0.192, 0.033, -0.048, -0.076], [0.206, 0.012, -0.058, -0.07]];
  const [hw, top, bottom] = [1, 2, 3].map((c) => rows(S, c));
  sheet({
    nu: 15, nv: 15, kind, tile, mirror: true, lods: [[12, 9], [6, 5], [4, 3]], flip: true,
    bones: (x, y, z) => [BONE.FOOT, BONE.TOE, ease(0.075, 0.155, z)],
    at: (u, v) => {
      const t = 0.5 - 0.5 * Math.cos(v * PI), z = lerp(-0.09, 0.206, t), a = -PI + u * 2 * PI, s = Math.sin(a), c = Math.cos(a);
      const high = top(z) - low * ease(0.02, 0.06, z) * ease(0.12, 0.07, z) - low * 0.5, down = bottom(z), mid = lerp(down, high, 0.36);
      const pointed = 1 - toe * 6 * ease(0.1, 0.2, z), wide = (hw(z) * k * slim + sole * 0.4 * (c < 0 ? 1 : ease(0.5, 0, c))) * pointed;
      const arch = heel * ease(0.09, -0.04, z);
      return [0.09 + pow(s, 0.62) * wide + 0.006 * ease(0.05, 0.15, z), 0.08 + (c > 0 ? lerp(mid, high, c ** 0.85) : lerp(mid, down, Math.abs(c) ** 0.4)) + arch * 0, z * k + toe * ease(0.1, 0.2, z)];
    }
  });
  if (shaft) legs({ from: shaft, to: 0.06, fit: 0.007, wide: 0.046, kind, folds: 0.6, stack: 0.6, tile: ['shaft', 96, 96] }, female);
}

/**
 * A band of cloth round the neck: rings [y, half width, front, back, higher at the back, lower at the front], the last of
 * which lies on the cloth below its neckline (top: as in trunkCloth, fit: how far that is off the body, low: how much
 * further down at the back). `open`: how far round it is open at the front, radians to each side
 */
function neckband(table, { kind = KIND.TOP, tile, open = 0, top = [1.482, 1.545], fit = 0.012, low = 0 }, female) {
  const neck = neckline(top);
  const k = female ? 0.92 : 1, snug = kind === KIND.INNER ? 0.069 : 1; // (what is worn underneath lies close)
  sheet({
    nu: 21, nv: table.length, kind, tile, closed: false, lods: [[16, table.length - 1], [10, Math.min(table.length - 1, 3)], null], bones: (x, y) => [BONE.CHEST, BONE.HEAD, 0.35 * ease(1.49, 1.55, y)],
    at: (u, v, i, j) => {
      const [y, rx, rf, rb, up, down] = table[j], gap = open < 0.2 ? open * (j ? 2.4 : 0.6) : open, a = open ? lerp(gap, 2 * PI - gap, u) : lerp(-PI, PI, u), c = Math.cos(a), s = Math.sin(a), edge = neck(c);
      if (j === table.length - 1) {
        const p = trunk(female, edge - 0.014 - low * Math.max(0, -c), a, fit * 0.8 + 0.006);
        return [clamp(p[0], -snug, snug), p[1], p[2]];
      }
      let high = y + (c < 0 ? -c * up : -c * c * down);
      if (j === table.length - 2 && !low) high = Math.max(high, edge + 0.004);
      return [s * Math.min(rx, snug) * k, high, -0.015 + c * Math.min(c > 0 ? rf : rb, snug + 0.003) * k];
    }
  });
}
const COLLARS = {
  shirt: [[1.508, 0.058, 0.052, 0.06, 0, 0.012], [1.55, 0.059, 0.06, 0.062, 0.008, 0.024], [1.553, 0.063, 0.065, 0.066, 0.008, 0.024], [1.533, 0.074, 0.068, 0.076, 0.002, 0.036], [1.518, 0.082, 0.074, 0.083, 0.002, 0.044]],
  stand: [[1.508, 0.06, 0.054, 0.062, 0, 0.004], [1.568, 0.063, 0.071, 0.068, 0.008, 0.016], [1.573, 0.07, 0.079, 0.075, 0.008, 0.016], [1.538, 0.082, 0.083, 0.083, 0, 0.006], [1.488, 0.12, 0.082, 0.098, 0, 0]],
  lapel: [[1.508, 0.064, 0.05, 0.066, 0, 0.02], [1.54, 0.067, 0.056, 0.071, 0.006, 0.03], [1.542, 0.073, 0.063, 0.077, 0.006, 0.03], [1.516, 0.088, 0.076, 0.094, 0.002, 0.03], [1.496, 0.112, 0.088, 0.106, 0, 0.03]],
  crew: [[1.51, 0.062, 0.05, 0.064, 0.012, 0.018], [1.521, 0.064, 0.06, 0.067, 0.012, 0.022], [1.518, 0.071, 0.068, 0.074, 0.012, 0.024], [1.5, 0.084, 0.072, 0.084, 0.012, 0.018]],
  roll: [[1.508, 0.056, 0.05, 0.058, 0, 0], [1.57, 0.059, 0.068, 0.062, 0.006, 0.014], [1.575, 0.064, 0.074, 0.068, 0.006, 0.014], [1.558, 0.069, 0.077, 0.073, 0.004, 0.012], [1.523, 0.072, 0.074, 0.077, 0, 0.004], [1.498, 0.092, 0.074, 0.09, 0, 0]],
  hood: [[1.506, 0.062, 0.05, 0.06, 0, 0.01], [1.544, 0.074, 0.062, 0.1, 0.014, 0.03], [1.552, 0.09, 0.074, 0.13, 0.018, 0.034], [1.53, 0.114, 0.086, 0.15, 0.004, 0.03], [1.488, 0.124, 0.092, 0.142, -0.02, 0.02], [1.448, 0.12, 0.094, 0.11, -0.03, 0]]
};

/** A skirt or the lower part of a dress, from the waist */
function skirt({ from = 1.07, hem = 0.55, flare = 0.03, folds = 0.4, kind = KIND.LEGS, tile }, female) {
  sheet({
    nu: 33, nv: 14, kind, tile, lods: [[32, 13], [16, 6], [8, 3]], bones: (x, y) => trunkBones(x, y),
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
const openFront = (wide) => (y) => wide + 0.02 * ease(1.0, 1.4, y) + 0.012 * Math.sin(y * 9);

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
  }
};
const bareLegs = (f, from = 0.62) => legs({ from, to: 0.055, fit: 0, wide: 0, folds: 0, kind: KIND.SKIN, tile: ['bareLeg', 128, 192] }, f);
const SHOES = {
  dress: (f) => shoe({ tile: ['dressShoe', 128, 128], toe: 0.012, slim: 0.94, sole: 0.004 }, f),
  sneaker: (f) => shoe({ tile: ['sneaker', 128, 128], sole: 0.012 }, f),
  boot: (f) => shoe({ tile: ['bootFoot', 128, 128], sole: 0.01, shaft: 0.25 }, f),
  tallBoot: (f) => shoe({ tile: ['bootFoot', 128, 128], toe: 0.01, slim: 0.92, shaft: 0.46 }, f),
  flat: (f) => shoe({ tile: ['flat', 128, 128], toe: 0.008, slim: 0.92, low: 0.03 }, f)
};
const top = (name, body, arms, f) => {
  trunkCloth({ tile: [name, 384, 384], ...body }, f);
  if (arms) sleeve({ tile: [`${name}Sleeve`, 160, 256], ...arms }, f);
};
const bareArms = (f, from) => sleeve({ from, to: 0.56, fit: 0, folds: 0, kind: KIND.SKIN, tile: ['bareArm', 96, 160] }, f);
const TOPS = {
  suit: (f) => {
    top(f ? 'blazer' : 'suit', { hem: f ? 0.9 : 0.86, fit: 0.02, loose: f ? 0.35 : 0.55, folds: 0.6, flare: 0.008, opening: vNeck(1.17), sunk: 0.012 }, { fit: 0.011, cuff: 0.002, to: 0.53, folds: 0.7 }, f);
    neckband(COLLARS.shirt, { kind: KIND.INNER, fit: 0.002, tile: ['shirtCollar', 128, 64], open: 0.1 }, f);
    neckband(COLLARS.lapel, { fit: 0.02, tile: ['lapel', 128, 64], open: 0.62 }, f);
    sleeve({ from: 0.5, to: 0.55, fit: 0.006, folds: 0, kind: KIND.INNER, tile: ['cuff', 32, 32] }, f);
  },
  shirt: (f) => { // (tucked in)
    top('shirt', { hem: 0.99, fit: 0.013, loose: 0.55, top: [1.492, 1.548] }, { fit: 0.01, folds: 1.1 }, f);
    neckband(COLLARS.shirt, { top: [1.492, 1.548], fit: 0.013, tile: ['ownCollar', 128, 64], open: 0.1 }, f);
  },
  blouse: (f) => {
    top('blouse', { hem: 1.0, fit: 0.009, loose: 0.3, top: [1.45, 1.545], opening: vNeck(1.36, 0.05), sunk: 0.004 }, { fit: 0.01, folds: 1.2, cuff: 0.004 }, f);
    neckband(COLLARS.shirt, { top: [1.45, 1.545], fit: 0.009, tile: ['ownCollar', 128, 64], open: 0.5 }, f);
    chestSkin(f);
  },
  tee: (f) => {
    top('tee', { hem: f ? 0.95 : 0.9, fit: f ? 0.007 : 0.013, loose: f ? 0.3 : 0.7, top: [f ? 1.468 : 1.485, f ? 1.522 : 1.54] }, { to: f ? 0.15 : 0.2, fit: 0.01, cuff: 0.008, folds: 0.6 }, f);
    bareArms(f, 0.08);
    chestSkin(f);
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
    top('knit', { hem: 0.92, fit: 0.016, loose: 0.6, top: [1.488, 1.545] }, { fit: 0.013, folds: 1.1 }, f);
    neckband(f ? COLLARS.roll : COLLARS.crew, { top: [1.488, 1.545], fit: 0.016, tile: ['ribbing', 128, 64] }, f);
  },
  jacket: (f) => { // (open, over a tee)
    top('jacket', { hem: f ? 0.96 : 0.92, fit: 0.024, loose: 0.65, opening: openFront(f ? 0.05 : 0.062), sunk: 0.018, flare: 0.006 }, { fit: 0.014, folds: 1.3 }, f);
    neckband(COLLARS.shirt, { fit: 0.024, tile: ['ownCollar', 128, 64], open: 0.75 }, f);
    chestSkin(f);
  },
  coat: (f) => {
    top('coat', { hem: 0.55, fit: 0.027, loose: f ? 0.45 : 0.7, folds: 0.7, flare: 0.035, opening: vNeck(1.26, 0.07), sunk: 0.012 }, { fit: 0.017, folds: 0.8 }, f);
    neckband(COLLARS.lapel, { fit: 0.027, tile: ['lapel', 128, 64], open: 0.62 }, f);
    neckband(f ? COLLARS.roll : COLLARS.crew, { kind: KIND.INNER, fit: 0.002, tile: ['ribbing', 128, 64] }, f);
  },
  dress: (f) => {
    top('dress', { hem: 1.05, fit: 0.006, loose: 0.1, top: [1.42, 1.505], folds: 0.5 }, { to: 0.09, fit: 0.007, cuff: 0.008, folds: 0.4 }, f);
    skirt({ kind: KIND.TOP, tile: ['dressSkirt', 384, 192], flare: 0.07, folds: 0.7 }, f);
    bareArms(f, 0.02);
    chestSkin(f);
  }
};
const SKIRT = (f) => { skirt({ tile: ['skirt', 384, 192], hem: 0.52, flare: 0.012, folds: 0.12 }, f); bareLegs(f, 0.72); };
const DRESSED = (f) => bareLegs(f, 0.72);

// name, top, bottom, shoes
const OUTFITS = [[
  ['suit', TOPS.suit, TROUSERS.suit, SHOES.dress],
  ['tee', TOPS.tee, TROUSERS.jeans, SHOES.sneaker],
  ['shirt', TOPS.shirt, TROUSERS.chinos, SHOES.dress],
  ['hoodie', TOPS.hoodie, TROUSERS.jeans, SHOES.sneaker],
  ['puffer', TOPS.puffer, TROUSERS.jeans, SHOES.boot],
  ['knit', TOPS.knit, TROUSERS.chinos, SHOES.dress],
  ['jacket', TOPS.jacket, TROUSERS.jeans, SHOES.sneaker],
  ['coat', TOPS.coat, TROUSERS.suit, SHOES.dress],
  ['shorts', TOPS.tee, TROUSERS.shorts, SHOES.sneaker]
], [
  ['suit', TOPS.suit, TROUSERS.suit, SHOES.flat],
  ['tee', TOPS.tee, TROUSERS.jeans, SHOES.sneaker],
  ['blouse', TOPS.blouse, SKIRT, SHOES.flat],
  ['hoodie', TOPS.hoodie, TROUSERS.leggings, SHOES.sneaker],
  ['puffer', TOPS.puffer, TROUSERS.jeans, SHOES.boot],
  ['knit', TOPS.knit, TROUSERS.leggings, SHOES.tallBoot],
  ['jacket', TOPS.jacket, TROUSERS.jeans, SHOES.boot],
  ['coat', TOPS.coat, TROUSERS.leggings, SHOES.tallBoot],
  ['dress', TOPS.dress, DRESSED, SHOES.flat]
]];

const AVERAGE = { long: 0, wide: 0, jaw: 0, chin: 0, cheek: 0, brow: 0, nose: 0, bridge: 0, tip: 0, wings: 0, lips: 0.1, mouth: 0, eyes: 0, slant: 0, fat: 0, neck: 0.001 };
const WOMAN = { long: -0.025, wide: -0.05, jaw: -0.0085, chin: -0.003, brow: -0.0045, nose: -0.0025, bridge: -0.003, tip: -0.0045, wings: -0.0024, lips: 0.05, mouth: -0.0015, cheek: 0.001, fat: 0.25, neck: -0.0045 };
// How faces are painted, 0 to 1 of each
const FACES = { plain: {}, stubble: { stubble: 0.6 }, beard: { beard: 1 }, old: { age: 1, stubble: 0.25 }, made: { made: 1 } };
const BLUE = [0.085, 0.115, 0.145], HAZEL = [0.1, 0.062, 0.022], GREEN = [0.075, 0.105, 0.06]; // (brown eyes otherwise)
// [hair, face, the lightest & darkest skin it has (pedestrians.js), what is different about it]
const HEADS = [[
  ['short', 'plain', [0, 2], { iris: BLUE, chin: 0.001 }],
  ['side', 'stubble', [0, 3], { iris: HAZEL, jaw: 0.003, chin: 0.003, brow: 0.0025, long: 0.045, nose: 0.001, eyes: -0.0008, stubble: -0.25 }],
  ['curls', 'stubble', [5, 7], { wings: 0.0035, lips: 0.35, tip: -0.001, bridge: -0.004, mouth: 0.003, wide: 0.02, stubble: -0.2 }],
  ['buzz', 'beard', [4, 7], { wings: 0.003, lips: 0.3, jaw: 0.003, wide: 0.05, bridge: -0.002, fat: 0.35, mouth: 0.002 }],
  ['mop', 'plain', [0, 1], { iris: GREEN, long: 0.05, wide: -0.04, jaw: -0.004, tip: 0.004, nose: 0.003, bridge: 0.002, freckles: 0.6, lips: -0.1 }],
  ['short', 'old', [0, 3], { iris: BLUE, fat: 0.8, wide: 0.05, tip: 0.004, nose: 0.004, wings: 0.002, jaw: 0.002, lips: -0.25 }],
  ['cap', 'stubble', [0, 6], { fat: 0.5, long: -0.02, wide: 0.03, tip: 0.002, chin: -0.002 }],
  ['beanie', 'beard', [0, 4], { iris: HAZEL, long: 0.03, bridge: 0.003, tip: 0.002, wide: -0.02 }],
  ['short', 'plain', [1, 2], { slant: 0.13, bridge: -0.005, tip: -0.003, wide: 0.06, brow: -0.003, cheek: 0.003, eyes: 0.0015, fat: 0.2 }]
], [
  ['long', 'plain', [0, 2], { iris: HAZEL }],
  ['tail', 'plain', [1, 4], { long: 0.035, tip: 0.002, bridge: 0.002, wide: -0.02, fat: -0.2 }],
  ['wavy', 'made', [0, 3], { iris: BLUE, lips: 0.15, cheek: 0.002 }],
  ['bob', 'plain', [0, 1], { slant: 0.14, bridge: -0.004, tip: -0.001, wide: 0.035, cheek: 0.003, eyes: 0.001 }],
  ['bun', 'made', [1, 5], { iris: HAZEL, long: 0.03, chin: 0.002, bridge: 0.004, nose: 0.001, tip: 0.001, fat: -0.2 }],
  ['afro', 'made', [5, 7], { wings: 0.0035, lips: 0.4, bridge: -0.003, mouth: 0.003, fat: 0.1 }],
  ['bob', 'old', [0, 3], { iris: BLUE, fat: 0.6, tip: 0.003, nose: 0.003, lips: -0.2 }],
  ['curls', 'plain', [3, 6], { wings: 0.002, lips: 0.28, bridge: -0.002, wide: 0.02, freckles: 0.5, jaw: 0.002 }]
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
      const f = { ...AVERAGE, ...(female ? WOMAN : null), ...FACES[face], woman: female };
      for (const [k, v] of Object.entries(traits)) f[k] = k === 'iris' ? v : (f[k] ?? 0) + v;
      add({ type: 'head', name: hair, female, skin, grey: face === 'old' }, () => {
        const first = mesh.position.length;
        head(f);
        HAIR[hair](f);
        for (let i = first; i < mesh.position.length; i += 4) { // (a little bigger, from the neck up)
          const k = 1 + 0.045 * ease(1.5, 1.6, mesh.position[i + 1]);
          mesh.position[i] *= k; mesh.position[i + 1] = 1.55 + (mesh.position[i + 1] - 1.55) * k; mesh.position[i + 2] *= k;
        }
      });
    }
    for (const [name, over, under, shoes] of OUTFITS[female]) {
      add({ type: 'outfit', name, female }, () => {
        over(female);
        under(female);
        shoes(female);
        hand(female);
      });
    }
  }
  return { ...mesh, models, tiles: [...tiles.values()] };
}

// The height on an average face that is `v` down the picture of one, for whoever paints it
const faceHeight = (() => {
  const all = [...SKULL_ROWS.map((up) => 1.7 + 0.1 * Math.sin((up * PI) / 180)), ...FACE_ROWS, ...NECK_ROWS];
  return (v) => {
    const at = v * (HEAD_NV - 1), i = Math.min(HEAD_NV - 2, Math.floor(at));
    return lerp(all[i], all[i + 1], at - i);
  };
})();

export { KIND, EYE_X, EYE_Y, NOSE_Y, MOUTH_Y, MOUTH_X, HEAD_NU, HEAD_NV, headField, faceAt, faceRelief, eyeOpening, lipEdges, vNeck, openFront, faceHeight, sculptPeople };
