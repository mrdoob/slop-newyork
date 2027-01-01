import { PI, clamp, lerp, gradient, stuff, GLOW } from './modelling.js';
import { DECALS } from './car-decals.js';
import {
  onEnd, sideGlass, PAINT, PLASTIC, UNDER, RUBBER, GLOSS, CHROME, SATIN, STEEL, BOWL, HEAD, FAR_HEAD, farGrille, BRAKE, RUN, AMBER, lamp
} from './car-body.js';

// What is bolted on to the cars' bodies (car-body.js), and what is inside them: wheels, mirrors, wipers, lamps' insides,
// plates, seats, dashboard, people

const { abs, cos, hypot, max, min, sin } = Math;
const LEATHER = stuff(0x1c1d20, 0.55), CLOTH = stuff(0x33353a, 0.9), GREY = stuff(0x5f6064, 0.8), TRIM = stuff(0x232428, 0.7);
const CARPET = stuff(0x101113, 1), LINING = stuff(0x5d5a55, 0.95);
const SCREEN = lamp(0x0a1420, GLOW.DASH, 0.6, 0.1);

/** Turns what was added since a mark by a about the x axis through (y, z) */
const tilt = (b, mark, a, y, z) => {
  const c = cos(a), s = sin(a);
  b.move(mark, ([px, py, pz], [nx, ny, nz]) => [[px, y + (py - y) * c - (pz - z) * s, z + (pz - z) * c + (py - y) * s], [nx, ny * c - nz * s, nz * c + ny * s]]);
};

// ---- Wheels -----------------------------------------------------------------------------------------------------------

/**
 * A left wheel about its hub, its face towards +x. style: { rim (radius), width, spokes, twin (pairs), wide, dish, finish,
 * cap: a hubcap, steel: a plain steel wheel, dark: painted black }
 */
function buildWheel(b, R, { rim, width, spokes = 5, twin = false, wide = 0.05, dish = 0.03, finish = SATIN, steel = false, cap = false, dark: black = false, out = 0 }, level) {
  if (black) finish = stuff(0x1a1b1d, 0.45);
  const n = [36, 20, 12, 8][level], h = width / 2, wall = R - rim;
  if (level === 3) {
    const h1 = max(h * 0.8 + 0.06, out); // (out of the flat arch behind it, see addFarBody)
    b.lathe([[0, h1], [rim, h1]], n, cap || steel ? finish : { ...finish, tint: finish.tint.map((v, i) => (i < 3 ? v * 0.8 : v)) });
    b.lathe([[rim, h1], [R, h1], [R, -h]], n, RUBBER);
    return;
  }
  // The tyre: bulging sidewalls, rounded shoulders, grooves round the tread
  const tyre = [[rim - 0.004, h * 0.8], [rim + 0.012, h * 0.93], [rim + wall * 0.45, h * 1.03], [R - 0.022, h * 0.95], [R - 0.006, h * 0.82]];
  if (level === 0) for (const x of [0.5, 0.17, -0.17, -0.5]) tyre.push([R, h * x + 0.012], [R - 0.008, h * x + 0.005], [R - 0.008, h * x - 0.005], [R, h * x - 0.012]);
  else tyre.push([R, h * 0.6], [R, -h * 0.6]);
  tyre.push([R - 0.006, -h * 0.82], [R - 0.022, -h * 0.95], [rim, -h * 0.9]);
  b.lathe(tyre, n, RUBBER);
  const face = h * 0.8;
  const dark = stuff(0x101113, 0.6);
  // The rim's lip & barrel, and the brake inside
  b.lathe([[rim, face], [rim - 0.008, face + 0.006], [rim - 0.018, face + 0.002], [rim - 0.024, face - 0.03], [rim - 0.034, -h * 0.5]], n, finish, { flip: true });
  if (level < 2) {
    b.lathe([[0.05, 0.0], [rim * 0.78, 0.0], [rim * 0.78, -0.02]], n, STEEL);
    b.box([-0.005, 0, -rim * 0.62], [0.035, 0.07, 0.035], stuff(0x3a3c40, 0.6, { metal: 1 }), 0.012);
  }
  b.lathe([[0, -0.03], [rim, -0.03]], n, dark);
  if (steel || cap) {
    // A pressed disc: a hubcap's fins, or a steel wheel's round holes, as dark slots
    const r = rim - 0.02;
    b.lathe([[0, face - 0.002], [0.03, face - 0.002], [0.045, face - 0.012], [0.07, face - 0.016], [r * 0.6, face - 0.004], [r * 0.8, face - 0.006], [r, face - 0.026]], n, finish);
    const m = level < 2 ? (cap ? 18 : 8) : 0;
    for (let i = 0; i < m; i++) {
      const a = (i / m) * PI * 2, w = cap ? 0.012 : 0.022;
      const p = (rr, s, x) => [x, sin(a) * rr + cos(a) * s, cos(a) * rr - sin(a) * s];
      b.quad([p(r * 0.68, -w * 0.7, face - 0.0035), p(r * 0.68, w * 0.7, face - 0.0035), p(r * 0.9, w, face - 0.0125), p(r * 0.9, -w, face - 0.0125)], dark);
    }
  } else {
    const hub = 0.062, count = twin ? spokes * 2 : spokes;
    for (let i = 0; i < count; i++) {
      const pair = twin ? (i % 2 ? 1 : -1) * 0.17 : 0;
      const a = ((twin ? Math.floor(i / 2) : i) / spokes) * PI * 2 + PI / 2, a1 = a + pair, a0 = a + pair * 0.55;
      const rows = [];
      const steps = level === 0 ? 5 : 2;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps, r = lerp(hub * 0.8, rim - 0.018, t), g = lerp(a0, a1, t);
        const w = lerp(wide * 0.62, wide * 0.5, t) * (1 + 0.5 * (2 * t - 1) ** 4), x = face - dish * (1 - t) ** 1.5 - 0.004, deep = lerp(0.03, 0.018, t);
        const p = (s, dx) => [x + dx, sin(g) * r + cos(g) * s, cos(g) * r - sin(g) * s];
        rows.push([p(w, -deep), p(w * 0.86, -0.004), p(w * 0.62, 0), p(-w * 0.62, 0), p(-w * 0.86, -0.004), p(-w, -deep)]);
      }
      b.grid(rows, finish, { flip: true });
    }
    b.lathe([[0, face - dish + 0.004], [0.028, face - dish + 0.004], [0.034, face - dish], [hub, face - dish - 0.002], [hub + 0.012, face - dish - 0.03]], max(n >> 1, 8), finish);
    if (level === 0) for (let i = 0; i < 5; i++) { const a = (i / 5) * PI * 2 + 0.3; b.lathe([[0, face - dish + 0.003], [0.008, face - dish + 0.003], [0.009, face - dish - 0.004]], 6, STEEL, { at: [0, sin(a) * 0.047, cos(a) * 0.047] }); }
  }
}

// ---- Outside ----------------------------------------------------------------------------------------------------------

/** Dark liners behind the wheel arches */
function addWells(b, s, f, level) {
  const R = f.archR + 0.012, n = [16, 12, 8, 5][level];
  for (const wz of [s.wheelZ, -s.wheelZ]) {
    const x1 = f.W(wz) - 0.012, x0 = x1 - 0.42, at = [0, s.wheelRadius, wz], foot = Math.asin(clamp((f.sill(wz) + 0.03 - s.wheelRadius) / R, -0.5, 0.5));
    b.lathe([[R, x0], [R, x1]], n, UNDER, { at, from: foot, arc: PI - 2 * foot });
    b.lathe([[0.02, x0], [R, x0]], n, UNDER, { at, from: foot, arc: PI - 2 * foot });
  }
}

/** One side of a car far away: a few rings of points on its body's surface, with patches for the lamps & wheel arches */
function addFarBody(b, s, f, glass, pane) {
  const c = s.cabin, z0 = s.zRear, z1 = s.zFront;
  // Where a level ray from inside, at [x, z] = [0, from], leaves the body towards a point
  const out = (from, x, y, z) => {
    let a = 0, e = 1;
    const l = hypot(x, z - from), dx = (x / l) * 4, dz = ((z - from) / l) * 4;
    for (let i = 0; i < 18; i++) { const t = (a + e) / 2; if (f(dx * t, y, from + dz * t) < 0) a = t; else e = t; }
    return [dx * a, y, from + dz * a];
  };
  const patch = (rows, material, hollow = false) => {
    for (let j = 0; j + 1 < rows.length; j++) {
      for (let i = 0; i + 1 < rows[j].length; i++) {
        const q = [rows[j][i], rows[j][i + 1], rows[j + 1][i + 1], rows[j + 1][i]], m = material(j, (q[0][2] + q[1][2]) / 2, i);
        const to = m ? b : glass, k = q.map((p) => { const n = gradient(f, max(p[0], 1e-3), p[1], p[2]); return to.vertex(...p, p[0] ? n[0] : 0, n[1], n[2], m ?? pane(i)); });
        to.index.push(k[0], k[2], k[1], k[0], k[3], k[2]);
        if (hollow && m && j < 2) b.quad(q, LINING); // (its inside)
      }
    }
  };
  const top = (z) => { let a = f.sill(z) + 0.2, e = 3.2; for (let i = 0; i < 16; i++) { const y = (a + e) / 2; if (f(0, y, z) < 0) a = y; else e = y; } return [0, a, z]; };
  const level = (y) => [[0, z1], [0.6, z1], [0.9, z1 - 0.12], [1, z1 - 0.5], [1, s.wheelZ - 0.6], [1, 0], [1, 0.6 - s.wheelZ], [1, z0 + 0.45], [0.9, z0 + 0.12], [0.6, z0], [0, z0]]
    .map(([x, z]) => out(clamp(z, z0 + 0.6, z1 - 0.6), x, y(z), z));
  const rim = level((z) => f.edge(z) - 0.035), sill = level((z) => f.sill(z) + 0.05);
  patch([rim.map(([, , z]) => top(clamp(z, z0 + 0.1, z1 - 0.1))).map((p) => (p[2] < c.cowl && p[2] > c.deck ? [0, f.edge(p[2]), p[2]] : p)), rim, level((z) => lerp(f.sill(z), f.edge(z), 0.45)), sill, sill.map(([, y, z]) => [0, y, z])],
    (j, z) => (j === 3 ? UNDER : !j && s.bed && z < s.bed[1] ? PLASTIC : PAINT));
  // (with a corner where the side windows end)
  const end = clamp((c.glassEnd - c.roofRear) / (c.roofFront - c.roofRear), 0.12, 0.8);
  const ring = (y, back, front) => [[0, 1], [0.87, 1], [1, 0.92], [1, (0.92 + end) / 2], [1, end], [1, min(0.1, end * 0.5)], [0.7, 0], [0, 0]].map(([x, t]) => {
    const z = lerp(back, front, t);
    return out(clamp(z, c.roofRear + 0.15, c.roofFront - 0.15), x, y(clamp(z, back, front)), z);
  });
  const roof = ring((z) => f.roofY(clamp(z, c.roofRear, c.roofFront)) - 0.1, c.roofRear, c.roofFront);
  const foot = ring((z) => f.edge(z) + 0.05, c.deck, c.cowl);
  patch([roof.map(([, , z]) => top(clamp(z, c.roofRear, c.roofFront))), roof, foot, foot.map(([x, y, z]) => [x, y - 0.12, z])], (j, _, i) => (j === 1 && (i === 0 || i === 2 || i === 3 || (i === 6 && !s.noBackGlass && !s.barnDoors)) ? null : PAINT), true);
  for (const wz of [s.wheelZ, -s.wheelZ]) {
    const x = f.side(f.shoulder(wz), wz) + 0.012, at = (r, a) => b.vertex(x, s.wheelRadius + sin(a) * r, wz + cos(a) * r, 1, 0, 0, UNDER);
    const middle = at(0, 0), arc = Array.from({ length: 7 }, (_, i) => at(f.archR, (i / 6) * (PI + 0.4) - 0.2));
    for (let i = 0; i < 6; i++) b.index.push(middle, arc[i + 1], arc[i]);
  }
  for (const [{ inner: [u0, y0, t0], outer: [u1, y1, t1] }, dir, m] of [[s.front.lamp, 1, FAR_HEAD], [s.rear.lamp, -1, BRAKE]]) {
    // (in strips, round the corner)
    const p = (x, y) => {
      let a = 0, e = dir * 4;
      for (let i = 0; i < 16; i++) { const z = (a + e) / 2; if (f(x, y, z) < 0) a = z; else e = z; }
      return [x, y, a + dir * 0.03];
    };
    const at = (t, y, out = 0.03) => { const [x, , z] = onEnd(s, f, dir, lerp(u0, u1, t), y); return [x + 0.02 * t, y, z + dir * out]; };
    for (let i = 0; i < 3; i++) {
      const [a, e] = [i / 3, (i + 1) / 3], quad = [at(a, lerp(y0, y1, a)), at(e, lerp(y0, y1, e)), at(e, lerp(t0, t1, e)), at(a, lerp(t0, t1, a))];
      b.quad(dir > 0 ? quad : quad.reverse(), m);
    }
    for (const t of dir > 0 ? s.front.lamp.projectors : []) {
      const y = lerp((y0 + t0) / 2, (y1 + t1) / 2, t), h = min((t0 - y0) * 0.36, 0.05), w = h / (u1 - u0);
      b.quad([at(t - w, y - h, 0.04), at(t + w, y - h, 0.04), at(t + w, y + h, 0.04), at(t - w, y + h, 0.04)], HEAD);
    }
    if (dir > 0) b.quad([p(0, y0 - 0.06), p(u0 - 0.08, y0 - 0.06), p(u0 - 0.05, t0), p(0, t0)], farGrille(s.front.grille));
  }
}

/** What the windows show from afar: everything below them as one dark sheet, seats & a driver, a box for each part */
function addFarCabin(b, s, f, driver) {
  const c = s.cabin, rows = s.interior.seats, w = f.W(0) - 0.09, seatY = s.seatY ?? f.edge(0) - 0.4, tall = s.seatTall ?? 0.58;
  const y = (z) => f.edge(z) - 0.03;
  b.quad([[-w, y(c.cowl), c.cowl], [w, y(c.cowl), c.cowl], [w, y(c.deck), c.deck], [-w, y(c.deck), c.deck]], CARPET);
  const fabric = s.leather ? LEATHER : CLOTH, back = (x, z, half) => b.box([x, seatY + tall / 2, z - 0.08], [half, tall / 2, 0.06], fabric);
  rows.forEach((z, i) => {
    if (i) back(0, z, w - 0.09);
    for (const x of [-0.38, 0.38]) {
      if (!i) back(x, z, 0.24);
      b.box([x, seatY + tall + 0.08, z - 0.17], [0.11, 0.07, 0.04], fabric);
    }
  });
  if (!driver) return;
  const { shirt, skin, hair } = looks(s), x = s.driverX ?? 0.38, z = rows[0] + 0.06;
  const [from] = b.mark();
  b.box([x, seatY + 0.34, z + 0.1], [0.2, 0.19, 0.1], shirt);
  b.box([x, seatY + 0.66, z + 0.03], [0.062, 0.14, 0.08], skin);
  b.box([x, seatY + 0.775, z + 0.025], [0.07, 0.045, 0.092], hair);
  b.driver = [from, b.mark()[0]];
}

/** A decal's rectangle in the atlas of car-decals.js as [u0, v0, u1, v1] on a flat quad, facing forwards (dir 1) or back (-1) */
function addPlate(b, f, y, dir, zIn, uv, sink = 0, [w, h] = [0.152, 0.076], frame = true) {
  let z = zIn;
  for (let i = 0, a = zIn, e = zIn + dir * 1.2; i < 22; i++) { z = (a + e) / 2; if (f(0, y - h * 0.5, z) < 0) a = z; else e = z; }
  z += dir * (0.012 - sink);
  if (frame) b.box([0, y, z - dir * 0.007], [w + 0.007, h + 0.007, 0.006], GLOSS, 0.004);
  const p = (x, v) => [x * w * dir, y + v * h, z];
  const [u0, v0, u1, v1] = uv;
  b.quad([p(-1, -1), p(1, -1), p(1, 1), p(-1, 1)], stuff(0xffffff, 0.45), [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
}

/** One side's mirror, door handles, lamps' insides, wiper; mirrored by the caller */
function addSide(b, s, f, level) {
  const c = s.cabin;
  // The mirror: a shell on a foot at the front corner of the window
  const [mx, my, mz] = s.mirrorScale ?? [1, 1, 1];
  const z = c.cowl - (s.mirrorBack ?? 0.42), y = f.edge(z) + 0.1 * my + (s.mirrorUp ?? 0.01), x = f.side(f.edge(z) + 0.02, z);
  if (level < 3) {
    const cx = x + 0.06 + 0.11 * mx;
    const m = b.mark();
    b.box([cx, y, z], [0.098 * mx, 0.062 * my, 0.05 * mz], s.mirrorDark ? PLASTIC : PAINT, 0.048, [4, 2, 1][level]);
    // (its back flat, for the glass)
    const flat = z - 0.018 * mz;
    if (level < 2) b.move(m, ([px, py, pz], n) => [[px, py, max(pz, flat)], pz < flat ? [0, 0, -1] : n]);
    b.move(m, ([px, py, pz], n) => [[px, y + (py - y) * (1 - 0.25 * (px - cx) / (0.1 * mx) * 0.5), pz - 0.25 * (px - cx)], n]);
    if (level < 2) {
      b.tube([[x - 0.03, y - 0.075 * my, z + 0.02], [x + 0.04, y - 0.06 * my, z + 0.015], [cx - 0.04, y - 0.045 * my, z + 0.01]], [0.03, 0.012], 8, PLASTIC);
      const m = stuff(0x9aa4ae, 0.03, { metal: 1 }), rim = Array.from({ length: 24 }, (_, i) => {
        const a = (i / 24) * PI * 2, k = (abs(cos(a)) ** 5 + abs(sin(a)) ** 5) ** -0.2;
        return [cos(a) * k * 0.084 * mx, sin(a) * k * 0.05 * my];
      });
      const at = ([u, v]) => b.vertex(cx + u, y + v * (1 - 1.25 * u / mx), flat - 0.25 * u - 0.002, -0.24, 0, -0.97, m), middle = at([0, 0]), ids = rim.map(at);
      ids.forEach((id, i) => b.index.push(middle, ids[(i + 1) % 24], id));
    }
  }
  if (level < 2) {
    for (const hz of s.handles) {
      const hy = f.edge(hz) - (s.handleDrop ?? 0.105);
      const on = (dz, out) => [f.side(hy, hz + dz) + out, hy, hz + dz];
      b.tube([on(0.1, 0.0), on(0.085, 0.026), on(0, 0.032), on(-0.085, 0.026), on(-0.1, 0.0)], [0.007, 0.014], 8, s.chrome ? CHROME : PAINT);
      const q = (dz, dy) => [f.side(hy + dy, hz + dz) + 0.0015, hy + dy, hz + dz];
      b.quad([q(0.07, -0.022), q(-0.07, -0.022), q(-0.07, 0.022), q(0.07, 0.022)], stuff(0x0c0c0d, 0.5));
    }
    // A strip along the foot of the windows
    const { bottom } = sideGlass(s, f);
    const pts = Array.from({ length: level ? 6 : 14 }, (_, i) => { const zz = lerp(c.cowl - 0.12, c.glassEnd, i / (level ? 5 : 13)), yy = bottom(zz) - 0.004; return [f.side(yy, zz) + 0.002, yy, zz]; });
    b.tube(pts, [0.007, 0.007], 5, s.chrome ? CHROME : GLOSS);
  }
  if (s.rails && level < 3) {
    const pts = Array.from({ length: 9 }, (_, i) => { const t = i / 8, zz = lerp(c.roofFront - 0.12, c.roofRear + 0.12, t); return [f.rail(zz) - 0.07, f.roofY(zz) + (i % 8 ? 0.024 : -0.03), zz]; });
    b.tube(pts, [0.014, 0.014], level < 1 ? 8 : 4, s.railDark ? GLOSS : SATIN);
  }
  if (level < 3) addLampInsides(b, s, f, level);
}

/** Projectors with their bezels behind the headlamps' lenses, and the running light */
function addLampInsides(b, s, f, level) {
  const { inner: [u0, b0, t0], outer: [u1, b1, t1], projectors = [0.4], bowls, drl } = s.front.lamp;
  const place = (u, y, sink) => { // on the car's face at u round the corner
    const [x, , z] = onEnd(s, f, 1, u, y);
    const n = gradient(f, x, y, z, [0, 0, 0]);
    return [[x - n[0] * sink, y, z - n[2] * sink], n];
  };
  for (const t of projectors) {
    const u = lerp(u0, min(u1, 1.05), t), y = lerp((b0 + t0) / 2, (b1 + t1) / 2, t), r = min((t0 - b0) * (bowls ? 0.46 : 0.36), 0.052);
    const [[x, , z]] = place(u, y, 0.045);
    const round = [18, 12, 8][level];
    b.lathe(level < 2 ? [[0, 0.012], [r * 0.5, 0.009], [r * 0.8, 0]] : [[0, 0.012], [r * 0.8, 0]], round, HEAD, { at: [x, y, z], axis: 'z' });
    b.lathe(level < 2 ? [[r * 0.8, 0.002], [r, 0.024], [r * 1.08, 0.022], [r * 1.08, -0.01]] : [[r * 0.8, 0], [r * 1.08, 0.022]], round, bowls ? BOWL : CHROME, { at: [x, y, z], axis: 'z' });
  }
  const strip = (from, to, m) => {
    const pts = [];
    const n = [10, 5, 2][level];
    for (let i = 0; i <= n; i++) { const t = i / n, [p] = place(lerp(from[0], to[0], t), lerp(from[1], to[1], t), 0.016); pts.push(p); }
    b.tube(pts, [0.004, 0.005], level ? 4 : 6, m, { caps: !level });
  };
  const lo = 0.013;
  if (drl === 'under' || drl === 'l' || drl === 'clamp') strip([u0 + 0.02, b0 + lo], [u1 - 0.02, b1 + lo], RUN);
  if (drl === 'l' || drl === 'clamp') strip([u0 + 0.018, b0 + lo], [u0 + 0.022, t0 - lo], RUN);
  if (drl === 'clamp') strip([u0 + 0.02, t0 - lo], [u1 - 0.02, t1 - lo], RUN);
  strip([lerp(u0, u1, 0.86), b1 + 0.02], [lerp(u0, u1, 0.86), t1 - 0.02], AMBER);
}

function addMiddle(b, s, f, level) {
  const c = s.cabin;
  if (level > 1) return;
  // Wipers, on the windshield's foot
  const on = (x, t) => {
    const y = lerp(f.edge(c.cowl), f.roofY(c.roofFront), t);
    let a = c.roofFront - 0.3, e = c.cowl + 0.4;
    for (let i = 0; i < 22; i++) { const m = (a + e) / 2; if (f(abs(x), y, m) < 0) a = m; else e = m; }
    return [x, y + 0.008, a + 0.012];
  };
  for (const [x0, x1] of [[-0.1, 0.52], [-0.68, -0.06]]) {
    b.tube([on(x0, 0.03), on((x0 + x1) / 2, 0.045), on(x1, 0.075)], [0.006, 0.006], 5, PLASTIC);
    b.tube([on(x0 - 0.02, 0.005), on((x0 + x1) / 2, 0.05)], [0.008, 0.005], 5, PLASTIC);
  }
  if (s.rearWiper) {
    const z = s.zRear, y = s.backGlassLow ?? f.edge(c.deck) + 0.04;
    const back = (x, v) => { let a = z + 1.6, e = z - 0.3; for (let i = 0; i < 22; i++) { const m = (a + e) / 2; if (f(abs(x), v, m) < 0) a = m; else e = m; } return [x, v, a - 0.012]; };
    b.tube([back(0, y - 0.01), back(-0.17, y + 0.045), back(-0.36, y + 0.06)], [0.007, 0.007], 5, PLASTIC);
  }
  addBack(b, s, f, level);
  for (const [x, y, r = 0.034] of [s.rear.exhaust].filter(Boolean)) {
    for (const k of s.twinPipes ? [x, -x] : [x]) b.lathe([[r - 0.004, 0.2], [r, 0.2], [r, 0], [r - 0.004, 0], [r - 0.006, 0.1], [0, 0.1]], 14, STEEL, { at: [k, y - 0.03, s.zRear + 0.05], axis: 'z' });
  }
}

const REFLECTOR = stuff(0x6a0508, 0.12, { metal: 0.004 });

/** What a car's back wears: badges, a chrome strip, handles, exhausts, a spoiler with the high brake light */
function addBack(b, s, f, level) {
  const r = s.rear, k = level ? 0 : 2;
  const on = (x, y, out = 0, from = s.zRear) => {
    let a = from + 0.7, e = from - 0.2;
    for (let i = 0; i < 20; i++) { const z = (a + e) / 2; if (f(abs(x), y, z) < 0) a = z; else e = z; }
    return [x, y, a - out];
  };
  const across = (w, y, out, radius, m, n = 12) => b.tube(Array.from({ length: n + 1 }, (_, i) => on(lerp(-w, w, i / n), y, out)), radius, level ? 4 : 8, m, { up: [0, 1, 0] });
  if (r.strip) across(r.strip[0], r.strip[1], 0.003, [0.008, 0.009], CHROME);
  if (r.trim) across(f.W(s.zRear + 0.2) - 0.2, r.trim, 0.001, [0.008, 0.011], CHROME, 18);
  if (r.emblem) {
    const at = on(0, r.emblem);
    b.lathe([[0, -0.006], [0.022, -0.005], [0.024, 0]], level ? 10 : 20, GLOSS, { at, axis: 'z', flip: true });
    b.lathe([[0.022, -0.004], [0.026, -0.01], [0.031, -0.006], [0.032, 0.004]], level ? 10 : 24, CHROME, { at, axis: 'z', flip: true });
    b.box([0, at[1], at[2] - 0.007], [0.024, 0.004, 0.002], CHROME);
  }
  if (r.badge && !level) for (let i = 0; i < 7; i++) b.box(on(-r.badge[0] - (i - 3) * 0.018, r.badge[1], 0.001), [i % 3 ? 0.0062 : 0.004, 0.0075, 0.002], CHROME);
  if (r.handle) { const [x, y, w, h = 0.016] = r.handle; b.box(on(x, y, 0.004), [w, h, 0.012], GLOSS, 0.008, k); }
  if (r.hinges) for (const y of r.hinges[1]) for (const e of [-1, 1]) b.box(on(e * r.hinges[0], y, 0.006), [0.022, 0.032, 0.014], PLASTIC, 0.006, level ? 0 : 1);
  if (r.brakeLight) b.box(on(0, r.brakeLight, 0.004, s.cabin.deck), [0.15, 0.016, 0.012], BRAKE, 0.006);
  if (r.reflector) for (const e of [-1, 1]) { const [x, y, w, h] = r.reflector; b.tube([on(e * (x - w), y), on(e * x, y), on(e * (x + w), y)], [0.004, h], 4, REFLECTOR, { up: [0, 1, 0] }); }
  if (r.tips) for (const e of [-1, 1]) {
    const [x, y, z] = on(e * r.tips[0], r.tips[1], level ? 0 : -0.012);
    b.box([x, y, z], [0.074, 0.023, 0.03], CHROME, 0.016, k);
    b.box([x, y, z - 0.003], [0.062, 0.013, 0.029], UNDER, 0.01, level ? 0 : 1);
  }
  if (r.spoiler) {
    const c = s.cabin, z = c.roofRear - 0.02, y = f.roofY(c.roofRear) - 0.018, w = r.spoiler, m = b.mark();
    b.box([0, y, z - 0.05], [w, 0.016, 0.11], PAINT, 0.015, level ? 1 : 3);
    b.move(m, ([px, py, pz], n) => [[px, py - 0.06 * (px / w) ** 2, pz + 0.05 * (px / w) ** 2], n]);
    b.box([0, y - 0.003, z - 0.158], [0.17, 0.008, 0.006], BRAKE, 0.003);
    tilt(b, m, -0.1, y, z);
  }
}

// ---- Inside -----------------------------------------------------------------------------------------------------------

function addSeat(b, x, z, y, w, level, { fabric = CLOTH, tall = 0.6, heads = [0] } = {}) {
  const k = [3, 1, 0][level] ?? 0;
  b.box([x, y - 0.07, z + 0.27], [w, 0.075, 0.27], fabric, 0.05, k);
  const m = b.mark();
  b.box([x, y + tall / 2 - 0.02, z], [w * 0.96, tall / 2, 0.065], fabric, 0.055, k);
  if (level < 1) {
    for (const e of [-1, 1]) {
      b.box([x + e * w * 0.84, y + tall * 0.42, z + 0.045], [0.04, tall * 0.36, 0.05], fabric, 0.04, 2);
      b.box([x + e * w * 0.86, y + 0.0, z + 0.27], [0.045, 0.04, 0.22], fabric, 0.035, 2);
    }
  }
  for (const h of heads) {
    b.box([x + h, y + tall + 0.095, z + 0.012], [0.115, 0.075, 0.042], fabric, 0.04, k);
    if (level < 1) for (const e of [-0.05, 0.05]) b.tube([[x + h + e, y + tall - 0.03, z], [x + h + e, y + tall + 0.06, z]], 0.006, 6, CHROME);
  }
  tilt(b, m, -0.3, y - 0.05, z);
}

function addSteeringWheel(b, x, y, z, level) {
  const m = b.mark(), n = level ? 14 : 32;
  const ring = Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [x + cos(a) * 0.185, y + sin(a) * 0.185, z]; });
  b.tube(ring, 0.0155, level ? 5 : 8, LEATHER, { up: [0, 0, 1], close: true });
  b.box([x, y - 0.01, z + 0.02], [0.075, 0.055, 0.03], LEATHER, 0.025, 2);
  for (const [dx, dy] of [[0.17, 0.0], [-0.17, 0.0], [0, -0.17]]) b.tube([[x, y - 0.01, z + 0.015], [x + dx, y + dy, z]], [0.018, 0.008], 6, LEATHER, { up: [0, 0, 1] });
  b.tube([[x, y, z + 0.03], [x, y, z + 0.3]], 0.035, 8, TRIM);
  tilt(b, m, 0.42, y, z);
}

/** The dashboard: its section [z, y] from the windshield down, drawn across the car */
function addDashboard(b, s, f, level, y0) {
  const c = s.cabin, seat = s.interior.seats[0];
  const zw = c.cowl - 0.08, yt = f.edge(c.cowl) - 0.015, zd = min(seat + 0.86, zw - 0.3);
  const section = [[zw, yt - 0.03], [lerp(zw, zd, 0.45), yt + 0.012], [zd + 0.09, yt + 0.0], [zd + 0.03, yt - 0.03], [zd + 0.02, yt - 0.08], [zd + 0.05, yt - 0.2], [zd + 0.16, yt - 0.33], [zd + 0.3, y0]];
  const half = f.W(zd) - 0.07, n = level ? 6 : 14;
  b.grid(section.map(([z, y]) => Array.from({ length: n + 1 }, (_, i) => { const u = (i / n) * 2 - 1; return [u * half, y - 0.02 * u * u, z + 0.05 * u ** 4]; })), (p, j) => (j < 4 ? LEATHER : TRIM));
  b.quad([[-half, y0, zd + 0.3], [half, y0, zd + 0.3], [half, yt, zd + 0.3], [-half, yt, zd + 0.3]].reverse(), CARPET);
  const dx = s.driverX ?? 0.38;
  // The instruments under their hood, vents, screen, radio & glovebox
  b.box([dx, yt + 0.02, zd + 0.1], [0.19, 0.045, 0.08], LEATHER, 0.03, [3, 1, 0][level]);
  const face = (x, y, w, h, m, z = zd + 0.017) => b.quad([[x + w, y - h, z], [x - w, y - h, z], [x - w, y + h, z], [x + w, y + h, z]], m);
  face(dx, yt + 0.02, 0.15, 0.032, SCREEN, zd + 0.019);
  if (level < 2) {
    b.box([0, yt - 0.075, zd + 0.04], [0.125, 0.085, 0.035], TRIM, 0.012, 1);
    face(0, yt - 0.055, 0.1, 0.05, SCREEN, zd + 0.004);
    for (const x of [-0.62, -0.2, 0.2, 0.62]) {
      if (x > half - 0.08) continue;
      b.box([x, yt - 0.055, zd + 0.028], [0.055, 0.026, 0.016], GLOSS, 0.008, 1);
      if (!level) for (let i = -1; i < 2; i++) b.box([x, yt - 0.055 + i * 0.014, zd + 0.012], [0.048, 0.0025, 0.004], SATIN);
    }
    if (!level) for (const x of [-0.05, 0, 0.05]) b.lathe([[0, 0], [0.013, 0], [0.015, 0.02]], 12, SATIN, { at: [x, yt - 0.135, zd + 0.0], axis: 'z', flip: true });
    // The console between the seats
    b.box([0, y0 + 0.13, (zd + seat) / 2 + 0.06], [0.1, 0.13, (zd - seat) / 2 + 0.06], TRIM, 0.03, 1);
    b.tube([[0, y0 + 0.24, zd - 0.16], [0, y0 + 0.34, zd - 0.19]], 0.012, 6, CHROME);
    b.box([0, y0 + 0.36, zd - 0.195], [0.022, 0.028, 0.026], LEATHER, 0.02, 2);
  }
  if (level < 2) addSteeringWheel(b, dx, yt - 0.04, zd - 0.1, level);
}

/** Someone sitting: head, neck, trunk & arms on the wheel */
function addPerson(b, x, z, y, level, { shirt, skin, hair, drives = true, wheel }) {
  const k = level ? 1 : 2, n = level ? 8 : 14;
  const m = b.mark();
  b.box([x, y + 0.27, z + 0.13], [0.2, 0.28, 0.105], shirt, 0.1, k);
  b.lathe([[0.056, 0.48], [0.046, 0.68]], n, skin, { at: [x, y, z + 0.12], axis: 'y', flip: true });
  tilt(b, m, -0.2, y, z + 0.13);
  const hy = y + 0.72, hz = z + 0.03, ball = (rx, ry, rz, cy, cz, mm, from = 0, to = PI) => b.grid(Array.from({ length: n / 2 + 1 }, (_, j) => Array.from({ length: n }, (_, i) => {
    const a = lerp(from, to, j / (n / 2)), g = (i / n) * PI * 2;
    return [x + sin(a) * cos(g) * rx, cy + cos(a) * ry, cz + sin(a) * sin(g) * rz];
  })), mm, { closeU: true, flip: false });
  ball(0.076, 0.112, 0.094, hy, hz, skin);
  ball(0.084, 0.115, 0.1, hy + 0.012, hz - 0.012, hair, 0, 1.45);
  if (drives && level < 2) for (const e of [-1, 1]) b.tube([[x + e * 0.21, y + 0.46, z + 0.07], [x + e * 0.25, y + 0.22, z + 0.24], [x + e * 0.17, wheel[0], wheel[1] - 0.02]], (t) => lerp(0.052, 0.034, t), level ? 5 : 8, shirt);
  for (const e of [-0.1, 0.1]) if (level < 2) b.tube([[x + e, y + 0.07, z + 0.16], [x + e, y + 0.1, z + 0.6]], 0.075, 7, stuff(0x20242e, 0.9));
}

const looks = (s) => (s.person === 'officer' ? { shirt: stuff(0x0c1424, 0.9), skin: stuff(0x8a5a40, 0.6), hair: stuff(0x0a0e18, 0.7) } : { shirt: stuff(0x39465c, 0.9), skin: stuff(0xa9785a, 0.6), hair: stuff(0x17120f, 0.9) });

/** Everything seen through the windows */
function addCabin(b, s, f, level, { driver = true } = {}) {
  const c = s.cabin, rows = s.interior.seats, y0 = f.sill(0) + 0.07;
  const seatY = s.seatY ?? f.edge(0) - 0.4, tall = s.seatTall ?? 0.58, fabric = s.leather ? LEATHER : CLOTH;
  const zEnd = rows[rows.length - 1] - 0.25;
  const w = f.W(0) - 0.09;
  b.quad([[-w, y0, c.cowl - 0.1], [w, y0, c.cowl - 0.1], [w, y0, zEnd], [-w, y0, zEnd]], CARPET);
  addDashboard(b, s, f, level, y0);
  rows.forEach((z, i) => {
    if (i === 0) for (const e of [-1, 1]) addSeat(b, e * 0.38, z, seatY, 0.255, level, { fabric, tall });
    else addSeat(b, 0, z, seatY + 0.02, w - 0.09, level, { fabric, tall: tall - 0.03, heads: [-0.38, 0.38] });
  });
  // The parcel shelf, or the load floor
  const last = rows[rows.length - 1];
  if (!s.liftgate) b.quad([[-w + 0.06, f.edge(last) - 0.02, last - 0.12], [w - 0.06, f.edge(last) - 0.02, last - 0.12], [w - 0.1, f.edge(c.deck) - 0.03, c.deck + 0.03], [-w + 0.1, f.edge(c.deck) - 0.03, c.deck + 0.03]], TRIM);
  else b.quad([[-w, y0 + 0.25, last - 0.1], [w, y0 + 0.25, last - 0.1], [w, y0 + 0.25, s.zRear + 0.12], [-w, y0 + 0.25, s.zRear + 0.12]], CARPET);
  if (level < 1) {
    // The mirror inside & sun visors
    const zm = c.roofFront + 0.12, ym = f.roofY(c.roofFront) - 0.15;
    b.box([0, ym, zm], [0.11, 0.032, 0.012], GLOSS, 0.012, 2);
    b.quad([[0.1, ym - 0.026, zm - 0.0125], [-0.1, ym - 0.026, zm - 0.0125], [-0.1, ym + 0.026, zm - 0.0125], [0.1, ym + 0.026, zm - 0.0125]], stuff(0x9aa4ae, 0.03, { metal: 1 }));
    b.tube([[0, ym + 0.02, zm + 0.01], [0, ym + 0.1, zm + 0.02]], 0.008, 6, GLOSS);
    for (const e of [-1, 1]) {
      const m = b.mark(), z = c.roofFront - 0.02, y = f.roofY(z) - 0.06;
      b.box([e * 0.37, y, z], [0.2, 0.01, 0.075], LINING, 0.01, 1);
      tilt(b, m, -0.12, y, z);
    }
  }
  if (driver) {
    const zd = min(rows[0] + 0.86, c.cowl - 0.38);
    const [from] = b.mark();
    addPerson(b, s.driverX ?? 0.38, rows[0] + 0.06, seatY - 0.02, level, { ...looks(s), wheel: [f.edge(c.cowl) - 0.02, zd - 0.12] });
    b.driver = [from, b.mark()[0]]; // (the vertices that a parked car hides)
  }
}

// ---- Taxis & police ---------------------------------------------------------------------------------------------------

/** Lettering laid on the car's side, from z0 (its left) to z1 & y0 up to y1 */
function addSideDecal(b, f, z0, z1, y0, y1, [u0, v0, u1, v1], nz, m, both = true) {
  // (the mirror turns lettering round: each side gets its own)
  for (const side of both ? [1, -1] : [1]) {
    const n = side > 0 ? [0, 1] : [1, 0];
    b.grid(Array.from({ length: 9 }, (_, j) => Array.from({ length: nz + 1 }, (_, i) => {
      const y = lerp(y0, y1, j / 8), z = lerp(z0, z1, i / nz);
      return [side * (f.side(y, z) + 0.0018), y, z];
    })), m, { flip: side > 0 === false, uv: (u, v) => [lerp(u0, u1, lerp(n[0], n[1], u)), lerp(v0, v1, v)] });
  }
}

/** A cab's lettering, the lamp with its number & the advertisement on its roof. One side; lettering of both */
function addTaxiSigns(b, s, f, level) {
  const top = f.roofY(-0.55), white = lamp(0xffffff, GLOW.SIGN, 1, 0.3);
  const quad = (p, uv, m = white) => { const [u0, v0, u1, v1] = uv; b.quad(p, m, [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]); };
  if (level < 3) {
    // The number, ahead
    b.box([0.06, top + 0.04, -0.05], [0.11, 0.065, 0.045], stuff(0xd8d2c0, 0.4), 0.02, level ? 0 : 2);
  }
  // The advertisement: two leaning screens in a frame along the roof
  const z0 = -1.15, z1 = -0.25, y0 = top + 0.035, y1 = top + 0.36, w0 = 0.17, w1 = 0.07;
  b.quad([[w0, y0, z1], [w0, y0, z0], [w1, y1, z0], [w1, y1, z1]], GLOSS);
  b.quad([[0, y1, z1], [w1, y1, z1], [w1, y1, z0], [0, y1, z0]].map((p) => p), GLOSS);
  b.quad([[0, y0, z1], [w0, y0, z1], [w1, y1, z1], [0, y1, z1]], GLOSS);
  b.quad([[w0, y0, z0], [0, y0, z0], [0, y1, z0], [w1, y1, z0]], GLOSS);
  if (level < 2) for (const z of [-0.45, -0.95]) b.box([0.12, top + 0.015, z], [0.03, 0.03, 0.03], PLASTIC);
  if (level < 2 && s.moulding) {
    const y = s.moulding, zs = [s.wheelZ - f.archR - 0.03, -s.wheelZ + f.archR + 0.03], n = level ? 6 : 16;
    b.tube(Array.from({ length: n + 1 }, (_, i) => { const z = lerp(zs[0], zs[1], i / n); return [f.side(y, z), y, z]; }), [0.009, 0.022], 6, PAINT);
  }
  const later = b.later ??= [];
  later.push(() => {
    const e = 0.004, at = (t) => [lerp(w0, w1, t) + e, lerp(y0, y1, t)];
    const [xa, ya] = at(0.08), [xb, yb] = at(0.94), za = z0 + 0.03, zb = z1 - 0.03;
    quad([[xa, ya, zb], [xa, ya, za], [xb, yb, za], [xb, yb, zb]], DECALS.ad);
    quad([[-xa, ya, za], [-xa, ya, zb], [-xb, yb, zb], [-xb, yb, za]], DECALS.ad);
    if (level < 3) for (const d of [1, -1]) {
      const z = -0.05 + d * 0.0455, x = 0.135 * d;
      quad([[-x, top - 0.005, z], [x, top - 0.005, z], [x, top + 0.09, z], [-x, top + 0.09, z]], DECALS.number);
    }
    if (level < 2) addSideDecal(b, f, -0.46, -1.0, 0.61, 0.82, DECALS.taxi, level ? 3 : 10, PAINT);
  });
}

/** A patrol car's light bar, push bar & lettering */
function addPoliceKit(b, s, f, level) {
  const y = f.roofY(-0.2) + 0.075, z = -0.2;
  const dark = GLOSS, red = lamp(0x5a0508, GLOW.RED), blue = lamp(0x08185a, GLOW.BLUE), white = lamp(0xc8ccd0, GLOW.WHITE, 0.4);
  b.box([0.3, y - 0.03, z], [0.31, 0.014, 0.14], dark);
  [white, blue, red, blue].forEach((m, i) => b.box([0.075 + i * 0.15, y + 0.012, z], [0.071, 0.032, 0.13 - (i === 3 ? 0.02 : 0)], m, level ? 0 : 0.02, 1));
  if (level < 2) {
    b.box([0.5, y - 0.055, z], [0.02, 0.02, 0.05], PLASTIC);
    // The push bar
    const zf = s.zFront + 0.07;
    b.tube([[0.3, 0.42, zf - 0.06], [0.3, 0.55, zf], [0.29, 0.84, zf], [0.24, 0.9, zf], [0, 0.9, zf]], 0.022, level ? 5 : 8, GLOSS, { up: [1, 0, 0.01] });
    b.box([0.15, 0.6, zf], [0.15, 0.035, 0.012], GLOSS);
    (b.later ??= []).push(() => {
      const d = s.doors;
      addSideDecal(b, f, d[0] - 0.03, d[1] + 0.02, 0.69, 0.92, DECALS.nypd, level ? 3 : 10, PAINT);
      addSideDecal(b, f, d[1] - 0.02, d[2] + 0.1, 0.69, 0.92, DECALS.courtesy, level ? 3 : 10, PAINT);
    });
  } else (b.later ??= []).push(() => addSideDecal(b, f, s.doors[0], s.doors[2], 0.69, 0.92, DECALS.nypd, 3, PAINT));
}

export { addSideDecal, addPerson, addSeat, addSteeringWheel, addTaxiSigns, addPoliceKit, buildWheel, addWells, addFarBody, addFarCabin, addPlate, addSide, addMiddle, addCabin, tilt, LINING, TRIM, GREY, LEATHER, CLOTH, CARPET };
