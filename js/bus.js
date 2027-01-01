import { GLOW, Builder, Surface, blend, clamp, lerp, shape, stuff } from './modelling.js';
import { DECALS } from './car-decals.js';
import { PAINT, GAP, SEAM, PLASTIC, UNDER, GLOSS, CHROME, SATIN, BOWL, HEAD, FAR_HEAD, RUN, AMBER, TAIL_BAR, BRAKE, REVERSE, cutter, lamp } from './car-body.js';
import { buildWheel, addWells, addPlate, addPerson, addSteeringWheel, tilt } from './car-parts.js';

// The city's bus: a 40 ft low-floor New Flyer Xcelsior in the MTA's blue & gold, made as the cars are (car-body.js). Its right
// side has the doors, so each side is cut on its own. The curb is at -x.

const { PI, abs, max, cos, sin } = Math;

const BUS_SPEC = {
  name: 'bus',
  headlight: [0.98, 0.81, 5.72],
  taillight: [1.03, 1.25, -6.16],
  zFront: 5.9,
  zRear: -6.22,
  wheelRadius: 0.5,
  wheelZ: 3.6,
  wheelX: 1.12,
  halfWidth: [[0, 1.295]],
  archFlare: 0,
  wheel: { rim: 0.29, width: 0.28, steel: true },
  window: [1.24, 2.42], // the side windows' band
  doors: [[4.4, 5.42], [-2.06, -0.98]] // front & rear, along the curb side
};

const GOLD = stuff(0xf2a900, 0.12, { metal: 0.004 }), SKY = stuff(0x4a9bd6, 0.12, { metal: 0.004 });
const lit = (hex, rough = 0.8, power = 0.6) => stuff(hex, rough, { glow: GLOW.LIT, power });
const WALL = lit(0xb9bdc0), FLOOR = lit(0x3a3d42, 0.9, 0.4), SEAT = lit(0x1f4f9c, 0.6), POLE = stuff(0xd9b03a, 0.3), TUBES = lamp(0xf4f6f8, GLOW.WHITE, 0.7, 0.5);

function busShape() {
  const s = BUS_SPEC;
  const f = (x, y, z) => {
    const up = max(0, y - 1.1);
    const side = 1.295 - 0.022 * up - 0.03 * max(0, 0.9 - y) ** 1.5;
    const front = z - (s.zFront - 0.1 * up ** 1.4 - 0.1 * x * x - 0.05 * max(0, 0.95 - y));
    const back = s.zRear + 0.03 * up + 0.03 * x * x - z;
    let d = blend(blend(x - side, front, 0.32), back, 0.2);
    d = blend(d, y - 3.0 + 0.05 * x * x, 0.2);
    return blend(d, 0.34 - y, 0.05);
  };
  return Object.assign(f, {
    archR: 0.585, W: () => 1.295, sill: () => 0.34,
    side: (y, z) => { let a = 0, b = 1.6; for (let i = 0; i < 22; i++) { const m = (a + b) / 2; if (f(m, y, z) < 0) a = m; else b = m; } return b; }
  });
}

const box = (x0, x1, y0, y1, r = 0.03) => shape([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], r);
const PANES = [[4.42, 5.36], [2.9, 4.32], [1.4, 2.8], [-0.1, 1.3], [-1.6, -0.2], [-3.1, -1.7], [-4.6, -3.2]]; // street side
const CURB_PANES = [[2.9, 4.25], [1.4, 2.8], [-0.1, 1.3], [-0.9, -0.2], [-3.5, -2.16], [-4.6, -3.6]];

/** One side's skin, cut into regions. side: 1 the street's, -1 the curb's */
function cutSide(f, side, level) {
  const s = BUS_SPEC;
  const q = [{ n: [26, 60], cut: 0.11, bend: 0.3, rounds: 2 }, { n: [18, 44], cut: 0.2, bend: 0.35, rounds: 1 }, { n: [10, 26], cut: 0.4, bend: 0.5, rounds: 1 }, { n: [8, 20], cut: 0, bend: 0.9, rounds: 1 }][level];
  const shell = new Surface(f), fan = 0.16;
  shell.sheet(...q.n, (u, v) => {
    const a = (u - 0.5) * PI, e = v < fan ? v / fan - 1 : v > 1 - fan ? (v - 1 + fan) / fan : 0, p = (e * PI) / 2;
    const co = abs(e) === 1 ? 0 : cos(p);
    return [0, 1.6, lerp(s.zRear + 1.2, s.zFront - 1.2, clamp((v - fan) / (1 - 2 * fan), 0, 1)), u === 0 || u === 1 ? 0 : cos(a) * co, sin(a) * co, sin(p)];
  }).weld();
  shell.refine(() => 9, q.rounds, { bend: q.bend, least: 0.04 });
  const skin = cutter(shell);
  const onSide = (g) => (x, y, z) => (x < 0.9 ? 1 : g(z, y)), ahead = (g) => (x, y, z) => (z < 4.9 ? 1 : g(x, y)), behind = (g) => (x, y, z) => (z > -5.7 ? 1 : g(x, y));
  const region = (g, name, from = [0], size = q.cut) => { if (size) skin.fine(g, size); skin.cut(g, name, from); };
  const [y0, y1] = s.window;

  // The black band of windows, and what is cut into it
  region(onSide(box(-5.0, side > 0 ? 5.42 : 4.33, y0 - 0.05, y1 + 0.06, 0.05)), 'band');
  region(ahead(box(-9, 1.13, 1.02, 2.9, 0.12)), 'mask');
  region(ahead(box(-9, 1.07, 1.16, 2.44, 0.1)), 'front', ['mask']);
  region(behind(box(-9, 0.95, 2.12, 2.78, 0.06)), 'mask');
  if (level < 3) (side > 0 ? PANES : CURB_PANES).forEach(([a, b]) => skin.cut(onSide(box(a, b, y0, y1, 0.05)), 'pane', ['band']));
  if (side < 0) {
    for (const [a, b] of s.doors) {
      const mid = (a + b) / 2;
      region(onSide(box(a, b, 0.4, 2.56, 0.04)), 'door', [0, 'band']);
      if (level < 3) for (const [p, r] of [[a, mid], [mid, b]]) skin.cut(onSide(box(p + 0.05, r - 0.05, 0.52, 2.42, 0.05)), 'pane', ['door']);
      if (level < 2) skin.cut(onSide((z) => abs(z - mid) - 0.006), 'slit', ['door']);
    }
  }
  for (const wz of [s.wheelZ, -s.wheelZ]) region((x, y, z) => (x < 0.6 ? 1 : Math.hypot(y - s.wheelRadius, z - wz) - f.archR), wz > 0 ? 'arch' : 'arch2');

  // Bumpers, lamps, the engine's louvres
  region((x, y, z) => max(y - 0.66, 5 - z), 'bumper');
  region((x, y, z) => max(y - 0.62, z + 5.7), 'bumper');
  const uf = (x, z) => x + max(0, s.zFront - 0.24 - z);
  const head = shape([[0.66, 0.71], [1.24, 0.75], [1.24, 0.9], [0.7, 0.86]], 0.04);
  region((x, y, z) => (z < 4.9 ? 1 : head(uf(x, z), y)), 'head', [0], q.cut * 0.6);
  if (level < 3) {
    region(behind(box(-9, 0.86, 0.72, 1.72, 0.05)), 'louvre');
    if (level < 2) {
      for (let y = 1.62; y > 0.78; y -= 0.09) { skin.cut((x, v) => v - y - 0.026, 'slat', ['louvre']); skin.cut((x, v) => v - y + 0.026, 'louvre', ['slat']); }
    }
    for (const [name, a, b] of [['brake', 1.36, 1.5], ['turn', 1.18, 1.32], ['tail', 1.0, 1.14], ['reverse', 0.82, 0.96]]) region(behind(box(0.95, 1.1, a, b, 0.03)), name, [0], q.cut * 0.5);
  }

  // The livery's gold & light blue sweep up from the front wheels, and the panels' seams
  const wave = (z) => 0.36 + 0.86 * clamp((z - 0.4) / 4.6, 0, 1) ** 1.7;
  const paint = [0];
  skin.cut((x, y, z) => (z < 0.4 || z > 5.75 ? 1 : y - wave(z)), 'gold', paint);
  skin.cut((x, y, z) => (z < 0.4 ? 1 : y - wave(z) + 0.1), 'sky', ['gold']);
  skin.cut((x, y, z) => (z < 0.4 ? 1 : y - wave(z) + 0.2), 'body', ['sky']);
  if (level < 1) {
    for (const z of [2.6, 1.3, 0, -1.3, -2.6, -4.6]) for (const from of [0, 'gold', 'sky', 'body']) {
      skin.cut((x, y, zz) => (x < 1 ? 1 : max(abs(zz - z) - 0.003, y - y0 + 0.05)), 'gap', [from]);
    }
  }
  return skin.make();
}

const REGIONS = (level) => {
  const deep = level === 0 ? 1 : 0, pane = { open: 0.05, m: GLOSS };
  return {
    0: { m: (x, y, z, n) => (n[1] < -0.6 ? UNDER : PAINT) }, body: { m: PAINT }, gold: { m: GOLD }, sky: { m: SKY }, gap: { m: SEAM }, slit: { m: GAP },
    band: level < 3 ? { m: GLOSS } : pane, mask: { m: GLOSS }, front: pane, pane, door: { m: GLOSS, sink: 0.02 * deep },
    ...Object.fromEntries(['arch', 'arch2'].map((k) => [k, level < 3 ? { open: 0.05, m: PAINT } : { m: UNDER, sink: 0.2, noWall: true }])), bumper: { m: PLASTIC },
    head: level < 3 ? { m: BOWL, sink: 0.05, wall: PLASTIC } : { m: PAINT }, louvre: { m: GAP, sink: 0.05 * deep }, slat: { m: PLASTIC, sink: 0.012 * deep },
    brake: { m: BRAKE }, tail: { m: TAIL_BAR }, turn: { m: AMBER }, reverse: { m: REVERSE }
  };
};

function modelBus(level) {
  const s = BUS_SPEC, f = busShape();
  const b = new Builder(), glass = new Builder(), wheel = new Builder();
  const regions = REGIONS(level);
  const tinted = { m: { tint: [0, 0, 0, 0.15], finish: [0.03, 0, 0, 1] }, sink: 0.008, noWall: true };
  for (const side of [1, -1]) {
    const mark = b.mark(), panes = glass.mark();
    const skin = cutSide(f, side, level);
    b.surface(skin, regions);
    if (level < 3) addWells(b, s, f, level);
    addBusSide(b, f, side, level);
    glass.surface(skin, { pane: tinted, front: tinted, ...(level < 3 ? { head: { ...tinted, sink: 0.001 } } : { band: tinted }) });
    if (level < 3) {
      // The lining: the same skin from inside (from afar without what the seats hide)
      const inner = [0, ...(level < 2 ? ['body', 'gold', 'sky'] : []), 'band', 'mask', 'door'];
      b.surface(skin, Object.fromEntries(inner.map((k) => [k, { m: WALL, sink: 0.05, noWall: true }])), { inside: true });
    }
    if (side < 0) { b.turnOver(mark); glass.turnOver(panes); }
  }
  addBusMiddle(b, f, level);
  if (level < 3) addBusCabin(b, level); else addFarBusCabin(b);
  buildWheel(wheel, s.wheelRadius, s.wheel, level);
  return { spec: s, f, body: b, glass, wheel };
}

function addBusSide(b, f, side, level) {
  if (level < 3) {
    // The mirror on its arm, ahead of the corner
    const k = level ? 1 : 3;
    b.tube([[1.05, 2.5, 5.6], [1.24, 2.52, 5.95], [1.36, 2.42, 6.02], [1.36, 2.2, 6.02]], 0.018, level ? 4 : 8, PLASTIC);
    b.box([1.36, 2.0, 6.02], [0.11, 0.2, 0.06], PLASTIC, 0.05, k);
    if (level < 2) b.quad([[1.45, 1.83, 5.957], [1.27, 1.83, 5.957], [1.27, 2.17, 5.957], [1.45, 2.17, 5.957]], stuff(0x9aa4ae, 0.03, { metal: 1 }));
  }
  // (how far the front reaches at x, y)
  const front = (x, y) => { let a = 4, e = 7; for (let i = 0; i < 20; i++) { const m = (a + e) / 2; if (f(x, y, m) < 0) a = m; else e = m; } return a; };
  if (level < 3) {
    // Headlamps: two round ones & a running light behind the lens
    for (const x of [0.8, 0.98]) {
      const z = front(x, 0.81) - 0.04;
      b.lathe([[0, 0.012], [0.035, 0.008], [0.05, 0]], [16, 12, 8][level], HEAD, { at: [x, 0.81, z], axis: 'z' });
      b.lathe([[0.05, 0.002], [0.062, 0.02], [0.066, 0.018], [0.066, -0.01]], [16, 12, 8][level], CHROME, { at: [x, 0.81, z], axis: 'z' });
    }
    b.tube([0.72, 0.9, 1.06].map((x) => [x, 0.737 + (x - 0.7) * 0.07, front(x, 0.75) - 0.02]), 0.007, level ? 4 : 6, RUN);
  } else {
    const at = (x, y, out = 0.02) => [x, y, front(x, y) + out];
    for (const x of [0.8, 0.98]) b.quad([at(x - 0.05, 0.76, 0.03), at(x + 0.05, 0.76, 0.03), at(x + 0.05, 0.86, 0.03), at(x - 0.05, 0.86, 0.03)], HEAD);
    for (const [x0, x1] of [[0.66, 0.9], [0.9, 1.12]]) b.quad([at(x0, 0.72), at(x1, 0.73), at(x1, 0.89), at(x0, 0.87)], FAR_HEAD);
  }
  if (level < 2) {
    // Side marker lamps
    for (const z of [5.1, 0.6, -5.4]) b.box([f.side(0.98, z), 0.98, z], [0.006, 0.018, 0.045], z < -3 ? TAIL_BAR : AMBER, 0.005);
  }
  if (side < 0 && level < 3) {
    // The route beside the front door
    const [u0, v0, u1, v1] = DECALS.route, y = 2.62, h = 0.09, x = f.side(y, 3.4) + 0.004;
    // (turned over with its side: the lettering runs the other way)
    b.quad([[x, y - h, 4.25], [x, y - h, 2.75], [x, y + h, 2.75], [x, y + h, 4.25]], lamp(0xffffff, GLOW.SIGN), [[u1, v0], [u0, v0], [u0, v1], [u1, v1]]);
  }
}

function addBusMiddle(b, f, level) {
  // On the roof: the batteries under their fairing & the air conditioning
  const k = [3, 1, 0][level] ?? 0;
  b.box([0, 3.09, 1.6], [0.98, 0.115, 2.7], PAINT, 0.12, k);
  b.box([0, 3.085, -3.9], [0.92, 0.11, 1.5], PAINT, 0.1, k);
  if (level < 2) {
    for (const z of [-3.3, -4.4]) b.lathe([[0, 0.0], [0.3, 0.0], [0.33, -0.03]], 20, PLASTIC, { at: [0, 3.2, z], axis: 'y' });
    for (const z of [-1.6, 4.6]) b.box([0, 3.02, z], [0.32, 0.03, 0.3], SATIN, 0.02, 1);
  }
  // The route, over the windshield & at the back
  const [u0, v0, u1, v1] = DECALS.route, sign = lamp(0xffffff, GLOW.SIGN);
  const face = (y0, y1, w, dir, z) => {
    const at = (y) => { let a = 0, e = dir * 7; for (let i = 0; i < 24; i++) { const m = (a + e) / 2; if (f(0, y, m) < 0) a = m; else e = m; } return a + dir * z; };
    const p = (x, y) => [x * w * dir, y, at(y)];
    b.quad([p(-1, y0), p(1, y0), p(1, y1), p(-1, y1)], sign, [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
  };
  face(2.52, 2.8, 0.88, 1, 0.012);
  if (level < 3) face(2.36, 2.56, 0.55, -1, 0.012);
  if (level > 2) return;
  const n = [8, 5, 4][level], y = 0.72;
  b.box([0, 1.72, 5.86], [0.012, 0.62, 0.012], GLOSS); // (the windshield's middle)
  for (const e of [1, -1]) {
    b.tube([[e * 0.5, 1.12, 5.92], [e * 0.2, 1.5, 5.89], [e * 0.12, 2.0, 5.83]], 0.011, n, PLASTIC); // wipers
    // The bicycle rack, folded up
    b.tube([[e * 0.3, y - 0.12, 5.86], [e * 0.32, y - 0.1, 6.02], [e * 0.34, y + 0.62, 6.06], [0, y + 0.64, 6.06]], 0.017, n, SATIN, { up: [1, 0, 0.01] });
    b.tube([[e * 0.16, y - 0.06, 6.03], [e * 0.16, y + 0.62, 6.06]], 0.011, n, SATIN, { up: [1, 0, 0] });
  }
  b.tube([[-0.8, y - 0.02, 6.04], [0.8, y - 0.02, 6.04]], 0.02, n, SATIN);
  b.tube([[-0.8, y + 0.2, 6.06], [0.8, y + 0.2, 6.06]], 0.014, n, SATIN);
  addPlate(b, f, 0.5, -1, -5, DECALS.plate1);
}

// Where they sit (the driver's place is his own), at [x, z]
const PEOPLE = [[0.72, 1.7, 0], [-1.06, 0.98, 1], [1.06, -0.54, 2], [-0.72, -3.58, 3], [0.72, -2.82, 4], [1.06, 0.98, 5]];
const CLOTHES = [0x3d4c66, 0x7a2f35, 0x2d3036, 0x8a8f96, 0x4b6b4f, 0xc9a26a], SKINS = [0xa9785a, 0xd2a183, 0x6a4430, 0xc08a66, 0x8c5a3f, 0xe0b498];

function addBusCabin(b, level) {
  const floor = 0.42, k = level ? 0 : 2;
  b.quad([[-1.2, floor, 5.6], [1.2, floor, 5.6], [1.2, floor, -2.3], [-1.2, floor, -2.3]], FLOOR);
  b.box([0, 0.55, -4.2], [1.2, 0.2, 1.9], FLOOR);
  for (const e of [1, -1]) {
    b.quad([[e * 0.62 + 0.09, 2.86, 5], [e * 0.62 - 0.09, 2.86, 5], [e * 0.62 - 0.09, 2.86, -5.6], [e * 0.62 + 0.09, 2.86, -5.6]].reverse(), TUBES);
    // over the wheels
    for (const z of [3.6, -3.6]) b.lathe([[0.02, e * 0.78], [0.68, e * 0.78], [0.68, e * 1.24]], level ? 8 : 16, WALL, { at: [0, 0.5, z], from: -0.1, arc: PI + 0.2, flip: e > 0 });
    b.tube([[e * 0.5, 2.15, 4.2], [e * 0.5, 2.15, -5]], 0.018, level ? 4 : 7, POLE);
    for (let z = 3.6; z > -5; z -= 1.45) b.tube([[e * 0.5, floor, z], [e * 0.5, 2.8, z]], 0.018, level ? 4 : 7, POLE);
    // Seats in pairs, none where the rear door is
    for (let z = 2.5; z > -5.3; z -= 0.76) {
      if (e < 0 && z < -0.7 && z > -2.3) continue;
      const y = z < -2.4 ? floor + 0.78 : floor + 0.42;
      for (const x of [0.72, 1.06]) {
        b.box([e * x, y, z], [0.16, 0.035, 0.2], SEAT, 0.03, k);
        const m = b.mark();
        b.box([e * x, y + 0.32, z - 0.21], [0.16, 0.3, 0.03], SEAT, 0.028, k);
        tilt(b, m, -0.12, y, z - 0.2);
      }
      if (!level) b.box([e * 0.9, y - 0.2, z], [0.03, 0.17, 0.12], SATIN);
    }
  }
  // The driver, behind the screen, & a few passengers
  const person = ([x, z, i], drives) => addPerson(b, x, z, z < -2.4 ? 1.2 : 0.84, max(level, 1), { shirt: lit(CLOTHES[i], 0.9, 0.5), skin: lit(SKINS[i], 0.6, 0.5), hair: stuff(0x17120f, 0.9), drives, wheel: [1.32, 4.95] });
  for (const p of PEOPLE.slice(1)) person(p, false);
  person([0.72, 4.42, 0], true);
  b.box([0.72, 0.95, 4.45], [0.24, 0.05, 0.24], PLASTIC, 0.04, k);
  b.box([0.72, 1.3, 4.22], [0.23, 0.36, 0.05], PLASTIC, 0.04, k);
  b.box([0.72, 1.15, 4.0], [0.46, 0.72, 0.02], GLOSS);
  b.box([0.6, 0.95, 5.45], [0.62, 0.22, 0.24], PLASTIC, 0.08, k);
  if (level < 2) addSteeringWheel(b, 0.72, 1.3, 5.02, level);
  b.box([-0.35, 0.92, 4.9], [0.09, 0.5, 0.1], lit(0x9a9ea3), 0.03, k); // the fare box
}

/** The same from afar: the ceiling & far walls, pillars, & a box for each seat & each part of someone */
function addFarBusCabin(b) {
  const floor = 0.42, z0 = -5.5, z1 = 5.4, [y0, y1] = BUS_SPEC.window, w = 1.22;
  b.quad([[-w, floor, z1], [w, floor, z1], [w, floor, z0], [-w, floor, z0]], FLOOR);
  b.quad([[-w, y1, z0], [w, y1, z0], [w, y1, z1], [-w, y1, z1]], WALL);
  b.quad([[-w, floor, z0], [w, floor, z0], [w, y1, z0], [-w, y1, z0]], WALL);
  for (const e of [1, -1]) {
    const wall = (za, zb, yb, m, x = w) => { const q = [[e * x, floor, za], [e * x, floor, zb], [e * x, yb, zb], [e * x, yb, za]]; b.quad(e > 0 ? q : q.reverse(), m); };
    wall(z0, z1, y0, WALL);
    const panes = e > 0 ? PANES : CURB_PANES;
    for (let i = 0; i + 1 < panes.length; i++) for (const d of [1, -1]) {
      const q = [[e * 1.25, y0, panes[i + 1][1]], [e * 1.25, y0, panes[i][0]], [e * 1.25, y1, panes[i][0]], [e * 1.25, y1, panes[i + 1][1]]];
      b.quad(d > 0 ? q : q.reverse(), GLOSS);
    }
    for (let z = 2.5; z > -5.3; z -= 0.76) if (e > 0 || z > -0.7 || z < -2.3) b.box([e * 0.89, (z < -2.4 ? floor + 0.78 : floor + 0.42) + 0.3, z - 0.23], [0.33, 0.32, 0.04], SEAT);
  }
  for (const [x, z, i] of [[0.72, 4.42, 0], ...PEOPLE.slice(1)]) {
    const y = z < -2.4 ? 1.2 : 0.84;
    b.box([x, y + 0.3, z + 0.1], [0.2, 0.25, 0.1], lit(CLOTHES[i], 0.9, 0.5));
    b.box([x, y + 0.68, z + 0.03], [0.062, 0.14, 0.08], lit(SKINS[i], 0.6, 0.5));
    b.box([x, y + 0.79, z + 0.025], [0.07, 0.045, 0.092], stuff(0x17120f, 0.9));
  }
  b.box([0.72, 1.15, 4.0], [0.46, 0.72, 0.02], GLOSS);
}

export { BUS_SPEC, modelBus };
