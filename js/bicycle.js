import * as THREE from 'three/webgpu';
import { GLOW, Builder, stuff } from './modelling.js';
import { pack, createCarMaterial } from './cars.js';

// The player's bicycle: one of the city's shared ones, blue, with a low frame, fenders, a chain guard, thick tyres & a rack in
// front. One mesh per part that moves: the frame, the fork & bars, each wheel, the two cranks and the pedals.

const { PI, cos, sin } = Math;
const PAINT = stuff(0xffffff, 0.14, { paint: 1, metal: 0.004 }), SILVER = stuff(0xb9bdc1, 0.26, { metal: 1 }), DARK = stuff(0x1b1c1e, 0.5);
const RUBBER = stuff(0x101011, 0.8), GRIP = stuff(0x18191a, 0.9), SKIRT = stuff(0x2a2c2f, 0.55);
const TAIL = stuff(0x8a0c14, 0.1, { glow: GLOW.TAIL, power: 1 }), HEAD = stuff(0xe8edf2, 0.1, { glow: GLOW.RUN }), REFLECTOR = stuff(0xc8842a, 0.2);
const WHEEL = { radius: 0.32, tyre: 0.024, rim: 0.292, spokes: 28 };
const AXLE_Y = 0.344;
const AXLE_Z = 0.58;
const HEAD_TOP = [0, 0.844, 0.415], HEAD_BOTTOM = [0, 0.704, 0.455];
// What the front turns about
const STEERING = { point: new THREE.Vector3(...HEAD_TOP), axis: new THREE.Vector3(...HEAD_TOP).sub(new THREE.Vector3(...HEAD_BOTTOM)).normalize() };

/** Points along a smooth curve that starts at a, bends towards b and ends at c */
const bend = (a, b, c, n = 10) => Array.from({ length: n + 1 }, (_, i) => {
  const t = i / n, s = 1 - t;
  return [0, 1, 2].map((k) => a[k] * s * s + 2 * b[k] * s * t + c[k] * t * t);
});

const geometryOf = (b) => pack([[b]]);
const UP = [0, 0, 1], ACROSS = [1, 0, 0];

/** A fender round the wheel at z from angle a0 to a1 (0: forward, a quarter turn: up), rounded across, both sides */
function fender(b, z, a0, a1) {
  const R = 0.362, half = 0.034, rows = [];
  for (let i = 0; i <= 22; i++) {
    const a = a0 + ((a1 - a0) * i) / 22;
    rows.push(Array.from({ length: 7 }, (_, j) => { const u = j / 3 - 1, r = R - 0.013 * u * u; return [u * half, AXLE_Y + sin(a) * r, z + cos(a) * r]; }));
  }
  b.grid(rows, PAINT);
  b.grid(rows, DARK, { flip: true });
}

/** A flat plate at x with the outline [[z, y], ...] */
function plate(b, x, half, outline, m) {
  const middle = outline.reduce((s, p) => [s[0] + p[0] / outline.length, s[1] + p[1] / outline.length], [0, 0]);
  for (const e of [1, -1]) {
    const c = b.vertex(x + e * half, middle[1], middle[0], e, 0, 0, m), ids = outline.map(([z, y]) => b.vertex(x + e * half, y, z, e, 0, 0, m));
    ids.forEach((id, i) => { const next = ids[(i + 1) % ids.length]; b.index.push(c, ...(e > 0 ? [next, id] : [id, next])); });
  }
  b.grid([-1, 1].map((e) => outline.map(([z, y]) => [x + e * half, y, z])), m, { closeU: true });
}

/** Everything that doesn't turn. `frame` = { seat, bracket }: where the rider sits and pedals. */
function buildBicycleFrameGeometry({ seat, bracket }) {
  const b = new Builder();
  const hub = [0, bracket.y, bracket.z], seatTop = [0, 0.7, -0.225];
  // The fat main tube sweeps down from the head to the cranks & on to the seat tube
  b.tube(bend([0, 0.775, 0.432], [0, 0.46, 0.2], [0, bracket.y + 0.045, bracket.z + 0.03], 16), (t) => [0.026 + 0.006 * sin(t * PI), 0.036 + 0.012 * sin(t * PI)], 14, PAINT, { up: UP });
  b.tube([hub, seatTop], 0.021, 12, PAINT, { up: UP });
  b.tube([HEAD_BOTTOM, HEAD_TOP], 0.025, 14, PAINT, { up: UP });
  b.box([0, bracket.y, bracket.z], [0.036, 0.034, 0.045], PAINT, 0.03, 3);
  for (const side of [-1, 1]) {
    const axle = [side * 0.062, AXLE_Y, -AXLE_Z];
    b.tube(bend([side * 0.022, bracket.y + 0.005, bracket.z - 0.02], [side * 0.05, bracket.y, -0.35], axle, 6), 0.0115, 8, PAINT, { up: [0, 1, 0] });
    b.tube([[side * 0.016, 0.66, -0.22], [side * 0.05, 0.52, -0.4], axle], 0.01, 8, PAINT, { up: UP });
    b.lathe([[0, 0.016], [0.012, 0.016], [0.014, 0]], 10, SILVER, { at: [side * 0.066, AXLE_Y, -AXLE_Z], flip: false });
    // The skirt over the rear wheel that carries its number
for (const e of [1, -1]) {
      b.grid([0.2, 0.355].map((r) => Array.from({ length: 15 }, (_, i) => { const a = 1.15 + (i / 14) * 1.75; return [side * 0.043 + e * 0.002, AXLE_Y + sin(a) * r, -AXLE_Z + cos(a) * r]; })), SKIRT, { flip: e < 0 });
    }
  }
  // Seat post with its clamp, & the saddle on its rails
  b.tube([seatTop, [0, seat.y - 0.055, seat.z]], 0.0145, 12, SILVER, { up: UP });
  b.tube([[0, 0.67, -0.218], [0, 0.715, -0.229]], 0.026, 12, DARK, { up: UP });
  const saddle = [[-0.152, 0.001], [-0.15, 0.03], [-0.13, 0.075], [-0.06, 0.088], [0.02, 0.05], [0.1, 0.026], [0.15, 0.02], [0.165, 0.008]];
  b.grid(saddle.map(([z, w]) => Array.from({ length: 13 }, (_, i) => {
    const a = PI - (i / 12) * PI, dip = z < -0.05 ? 0.008 : 0;
    return [cos(a) * w, seat.y - 0.05 + sin(a) ** 0.6 * (0.032 + dip), seat.z + z];
  })), RUBBER, { flip: true });
  b.grid([-1, 1].map((e) => saddle.map(([z, w]) => [e * w, seat.y - 0.05, seat.z + z])), RUBBER);
  // The chain guard over the chainring, on the right (-x), & the chain's lower run
  const zb = bracket.z, yb = bracket.y, round = (cz, cy, r, a0, a1, n) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + ((a1 - a0) * i) / n; return [cz + cos(a) * r, cy + sin(a) * r]; });
  plate(b, -0.056, 0.006, [...round(zb, yb, 0.092, -1.7, 1.75, 16), ...round(-AXLE_Z, AXLE_Y, 0.045, 1.6, 4.6, 10)], DARK);
  // Rear lamp & its fender's reflector
  fender(b, -AXLE_Z, 0.95, 3.35);
  b.box([0, 0.56, -AXLE_Z - 0.315], [0.022, 0.016, 0.01], TAIL, 0.006, 2);
  // The kickstand, up
  b.tube([[0.05, 0.27, -0.2], [0.07, 0.25, -0.46]], 0.008, 6, DARK);
  return geometryOf(b);
}

/** What turns with the bars, except for the wheel. `frame` = { bars, gripHalf }: where the rider holds on. */
function buildBicycleFrontGeometry({ bars, gripHalf }) {
  const b = new Builder();
  const { y, z } = bars;
  // The stem & bars, swept back to the grips
  b.tube([HEAD_TOP, [0, y - 0.03, z + 0.002], [0, y, z + 0.02]], 0.0165, 12, DARK, { up: UP });
  b.box([0, y, z + 0.025], [0.032, 0.022, 0.026], DARK, 0.016, 3);
  b.box([0, y + 0.028, z + 0.02], [0.028, 0.01, 0.022], DARK, 0.008, 2);
  for (const side of [-1, 1]) {
    const g = side * gripHalf;
    b.tube([...bend([side * 0.02, y, z + 0.03], [side * 0.12, y, z + 0.032], [g - side * 0.05, y + 0.004, z], 6)], 0.0115, 10, SILVER);
    b.tube([[g - side * 0.05, y + 0.004, z], [g + side * 0.06, y, z - 0.035]], 0.0165, 12, GRIP);
    b.tube([[g + side * 0.06, y, z - 0.035], [g + side * 0.064, y, z - 0.0365]], 0.019, 12, GRIP);
    // Brake lever & cable
    b.tube(bend([g - side * 0.055, y - 0.008, z + 0.012], [g - side * 0.03, y - 0.016, z + 0.05], [g + side * 0.045, y - 0.02, z + 0.02], 6), [0.005, 0.004], 6, SILVER);
    b.tube(bend([g - side * 0.06, y - 0.006, z + 0.014], [side * 0.03, y - 0.02, z + 0.16], [side * 0.022, HEAD_BOTTOM[1], z + 0.075], 8), 0.0028, 4, DARK);
    // Fork blades from the crown, raked forward
    const axle = [side * 0.062, AXLE_Y, AXLE_Z];
    b.tube([[side * 0.012, 0.708, 0.456], [side * 0.05, 0.69, 0.462], ...bend([side * 0.054, 0.64, 0.476], [side * 0.062, 0.45, 0.53], axle, 6)], (t) => 0.0145 - 0.0045 * t, 9, PAINT, { up: UP });
    b.lathe([[0, 0.016], [0.012, 0.016], [0.014, 0]], 10, SILVER, { at: [side * 0.066, AXLE_Y, AXLE_Z] });
    // The rack's rails, over the wheel & up in front
    b.tube([[side * 0.05, 0.74, 0.47], [side * 0.11, 0.765, 0.56], [side * 0.125, 0.77, 0.66], [side * 0.14, 0.87, 0.72]], 0.0075, 7, DARK);
    b.tube([[side * 0.045, 0.6, 0.49], [side * 0.11, 0.765, 0.6]], 0.006, 6, DARK);
  }
  for (const [ry, rz, w] of [[0.765, 0.56, 0.11], [0.769, 0.61, 0.118], [0.77, 0.66, 0.125], [0.87, 0.72, 0.14]]) b.tube([[-w, ry, rz], [w, ry, rz]], 0.0075, 7, DARK);
  plate(b, 0, 0.09, [[0.66, 0.775], [0.7, 0.84], [0.705, 0.838], [0.665, 0.772]], PAINT);
  // The lamp, under the rack
  b.lathe([[0, 0.02], [0.018, 0.017], [0.024, 0.008]], 14, HEAD, { at: [0, 0.824, 0.47], axis: 'z' });
  b.lathe([[0.024, 0.008], [0.027, 0.012], [0.029, 0.004], [0.026, -0.022], [0, -0.03]], 14, DARK, { at: [0, 0.824, 0.47], axis: 'z' });
  fender(b, AXLE_Z, 0.35, 2.6);
  return geometryOf(b);
}

/** A wheel centred on the origin, turning about x: tyre, rim, hub & spokes, which cross on their way from flange to rim */
function buildBicycleWheelGeometry() {
  const b = new Builder();
  const ring = (r, n, section, m) => b.grid(section.map(([dr, x]) => Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [x, sin(a) * (r + dr), cos(a) * (r + dr)]; })), m, { closeU: true, closeV: true, flip: true });
  ring(WHEEL.radius, 56, Array.from({ length: 10 }, (_, i) => { const a = (-i / 10) * PI * 2; return [sin(a) * WHEEL.tyre, cos(a) * WHEEL.tyre]; }), RUBBER);
  ring(WHEEL.rim, 56, [[0.008, 0.016], [0.008, -0.016], [-0.006, -0.013], [-0.013, 0], [-0.006, 0.013]], SILVER);
  b.lathe([[0, 0.052], [0.012, 0.052], [0.014, 0.036], [0.034, 0.034], [0.034, 0.028], [0.024, 0.024], [0.024, -0.024], [0.034, -0.028], [0.034, -0.034], [0.014, -0.036], [0.012, -0.052], [0, -0.052]], 14, SILVER);
  for (let i = 0; i < WHEEL.spokes; i++) {
    const side = i % 2 ? 1 : -1, rim = (i / WHEEL.spokes) * PI * 2, hub = rim + (i % 4 < 2 ? 1 : -1) * 1.1;
    b.tube([[side * 0.031, sin(hub) * 0.031, cos(hub) * 0.031], [side * 0.004, sin(rim) * (WHEEL.rim - 0.01), cos(rim) * (WHEEL.rim - 0.01)]], 0.0012, 3, SILVER, { up: ACROSS, caps: false });
  }
  for (const a of [0.4, 3.54]) b.box([0, sin(a) * 0.2, cos(a) * 0.2], [0.009, 0.02, 0.02], REFLECTOR, 0.006, 1);
  return geometryOf(b);
}

/** Both cranks & the chainring, turning about the bottom bracket at the origin */
function buildBicycleCrankGeometry(length) {
  const b = new Builder();
  for (const side of [1, -1]) {
    b.tube([[side * 0.056, side * 0.012, 0], [side * 0.066, -side * length, 0]], (t) => [0.0075, 0.014 - 0.004 * t], 8, SILVER, { up: [0, 0, 1] });
    b.tube([[side * 0.06, -side * length, 0], [side * 0.14, -side * length, 0]], 0.006, 6, SILVER);
  }
  b.lathe([[0, 0.066], [0.016, 0.066], [0.02, 0.06], [0.02, -0.066], [0, -0.066]], 12, SILVER);
  return geometryOf(b);
}

function buildBicyclePedalGeometry() {
  const b = new Builder();
  b.box([0, 0, 0], [0.012, 0.011, 0.038], DARK, 0.006, 1);
  for (const e of [-1, 1]) { b.box([e * 0.034, 0, 0], [0.01, 0.0125, 0.042], RUBBER, 0.006, 1); b.box([0, 0, e * 0.044], [0.04, 0.009, 0.004], REFLECTOR, 0.002); }
  return geometryOf(b);
}

const createBicycleMaterial = (paint = 0x0a4fb8) => createCarMaterial({ player: { name: 'bicycle', paint } });

export {
  buildBicycleFrameGeometry,
  buildBicycleFrontGeometry,
  buildBicycleWheelGeometry,
  buildBicycleCrankGeometry,
  buildBicyclePedalGeometry,
  createBicycleMaterial,
  STEERING
};
