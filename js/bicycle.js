import * as THREE from 'three/webgpu';
import { GLOW, Builder, stuff } from './modelling.js';
import { pack, createCarMaterial } from './cars.js';

// The courier's bicycle: a steel track bike with one gear, no freewheel & no brakes, stripped of whatever could be stolen or
// weigh it down. Narrow flat bars, toe clips, and the card of some race between the spokes. One mesh per part that moves: the
// frame, the fork & bars, each wheel, the two cranks and the pedals. The rider is in courier.js.

const { PI, cos, sin } = Math;
const PAINT = stuff(0xffffff, 0.3, { paint: 1, metal: 0.004 }), SILVER = stuff(0xc3c6c9, 0.24, { metal: 1 }), DARK = stuff(0x1b1c1e, 0.45), STEEL = stuff(0x77797c, 0.35, { metal: 1 });
const RUBBER = stuff(0x121213, 0.8), SKINWALL = stuff(0x8f6b41, 0.75), SADDLE = stuff(0x17171a, 0.5), ACCENT = stuff(0xe8541a, 0.6), CARD = stuff(0xe9e6dc, 0.5), STRAP = stuff(0x4a2f1c, 0.7);
const TAIL = stuff(0x8a0c14, 0.1, { glow: GLOW.TAIL, power: 1 }), HEAD = stuff(0xe8edf2, 0.1, { glow: GLOW.RUN });
const WHEEL = { radius: 0.3225, tyre: 0.0125, rim: 0.303, spokes: 32 };
const AXLE_Y = WHEEL.radius + WHEEL.tyre, AXLE_Z = 0.485;
const HEAD_TOP = [0, 0.83, 0.298], HEAD_BOTTOM = [0, 0.715, 0.331];
// What the front turns about
const STEERING = { point: new THREE.Vector3(...HEAD_TOP), axis: new THREE.Vector3(...HEAD_TOP).sub(new THREE.Vector3(...HEAD_BOTTOM)).normalize() };
// Where the rider sits, holds on & pedals, and where the wheels are
const BICYCLE = {
  seat: new THREE.Vector3(0, 0.985, -0.29),
  bars: new THREE.Vector3(0, 0.885, 0.4),
  gripHalf: 0.185,
  bracket: new THREE.Vector3(0, 0.285, -0.09),
  crankLength: 0.165,
  steering: STEERING,
  axle: { y: AXLE_Y, z: AXLE_Z }
};
const CHAIN_X = -0.043; // (on the right)
const CHAINRING = 0.099, COG = 0.029;

/** Points along a smooth curve that starts at a, bends towards b and ends at c */
const bend = (a, b, c, n = 10) => Array.from({ length: n + 1 }, (_, i) => {
  const t = i / n, s = 1 - t;
  return [0, 1, 2].map((k) => a[k] * s * s + 2 * b[k] * s * t + c[k] * t * t);
});


const geometryOf = (b) => pack([[b]]);
const UP = [0, 0, 1], ACROSS = [1, 0, 0];

/** A ring about x at [x, y, z]: `section` is [[out from r, along x], ...] */
const ring = (b, [x, y, z], r, n, section, m) => b.grid(section.map(([dr, dx]) => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * PI * 2;
  return [x + dx, y + sin(a) * (r + dr), z + cos(a) * (r + dr)];
})), m, { closeU: true, closeV: true, flip: true });

/** Everything that doesn't turn */
function buildBicycleFrameGeometry({ seat, bracket } = BICYCLE) {
  const b = new Builder();
  const hub = [0, bracket.y, bracket.z], slope = (seat.z - bracket.z) / (seat.y - bracket.y);
  const seatTube = (y) => [0, y, bracket.z + (y - bracket.y) * slope];
  // Two triangles of thin round tubes
  b.tube([hub, seatTube(0.815)], 0.0143, 14, PAINT, { up: UP });
  b.tube([seatTube(0.79), [0, HEAD_TOP[1] - 0.026, HEAD_TOP[2] + 0.007]], 0.0143, 14, PAINT);
  b.tube([hub, [0, HEAD_BOTTOM[1] + 0.026, HEAD_BOTTOM[2] - 0.007]], 0.016, 14, PAINT, { up: UP });
  b.tube([HEAD_BOTTOM, HEAD_TOP], 0.018, 16, PAINT, { up: UP });
  for (const [x, y, z] of [HEAD_TOP, HEAD_BOTTOM]) b.tube([[x, y - 0.006, z + 0.0017], [x, y + 0.006, z - 0.0017]], 0.021, 16, SILVER, { up: UP });
  b.lathe([[0, 0.036], [0.02, 0.036], [0.021, 0.034], [0.021, -0.034], [0.02, -0.036], [0, -0.036]], 16, PAINT, { at: hub, flip: false });
  for (const side of [-1, 1]) {
    const axle = [side * 0.056, AXLE_Y, -AXLE_Z];
    b.tube([[side * 0.02, bracket.y, bracket.z - 0.015], [side * 0.034, bracket.y + 0.02, -0.25], axle], (t) => 0.0105 - 0.003 * t, 9, PAINT);
    b.tube([[side * 0.013, 0.79, seatTube(0.79)[2] - 0.006], [side * 0.032, 0.64, -0.315], axle], (t) => 0.0078 - 0.001 * t, 9, PAINT, { up: UP });
    // Track ends, open to the back, with the axle's nut
    b.box([side * 0.056, AXLE_Y, -AXLE_Z - 0.006], [0.003, 0.014, 0.026], PAINT, 0.003, 1);
    b.lathe([[0, 0.013], [0.009, 0.013], [0.011, 0.01], [0.011, 0]], 6, SILVER, { at: [side * 0.059, AXLE_Y, -AXLE_Z] });
  }
  // The collar & post, and the saddle on its rails
  b.tube([seatTube(0.808), seatTube(0.824)], 0.0185, 14, SILVER, { up: UP });
  b.tube([seatTube(0.815), seatTube(seat.y - 0.06)], 0.0136, 14, SILVER, { up: UP });
  b.box([0, seat.y - 0.054, seat.z], [0.018, 0.012, 0.022], DARK, 0.006, 2);
  for (const e of [-1, 1]) b.tube([[e * 0.03, seat.y - 0.02, seat.z - 0.11], [e * 0.022, seat.y - 0.046, seat.z - 0.05], [e * 0.022, seat.y - 0.046, seat.z + 0.05], [e * 0.008, seat.y - 0.024, seat.z + 0.13]], 0.0035, 6, SILVER);
  const saddle = [[-0.14, 0.001], [-0.138, 0.035], [-0.12, 0.062], [-0.08, 0.066], [-0.03, 0.045], [0.03, 0.026], [0.09, 0.019], [0.13, 0.017], [0.142, 0.01], [0.146, 0.001]];
  b.grid(saddle.map(([z, w]) => Array.from({ length: 13 }, (_, i) => {
    const a = PI - (i / 12) * PI;
    return [cos(a) * w, seat.y - 0.034 + sin(a) ** 0.55 * (0.03 + (z < -0.07 ? 0.007 : 0)), seat.z + z];
  })), SADDLE, { flip: true });
  b.grid([-1, 1].map((e) => saddle.map(([z, w]) => [e * w, seat.y - 0.034, seat.z + z])), SADDLE);
  // The chain's upper & lower run, & the sprocket they come to
  for (const e of [1, -1]) b.tube([[CHAIN_X, bracket.y + e * CHAINRING, bracket.z], [CHAIN_X, AXLE_Y + e * COG, -AXLE_Z]], [0.0038, 0.0045], 4, STEEL);
  // A lamp on the post
  const lamp = seatTube(0.88);
  b.box([0, 0.88, lamp[2] - 0.026], [0.014, 0.019, 0.009], TAIL, 0.006, 2);
  b.box([0, 0.88, lamp[2] - 0.011], [0.016, 0.014, 0.012], DARK, 0.005, 1);
  return geometryOf(b);
}

/** What turns with the bars, except for the wheel */
function buildBicycleFrontGeometry({ bars, gripHalf } = BICYCLE) {
  const b = new Builder();
  const { y, z } = bars, top = [0, HEAD_TOP[1] + 0.045, HEAD_TOP[2] - 0.0129];
  // The stem & bars, cut down to fit between mirrors
  b.tube([HEAD_TOP, top], 0.0165, 14, DARK, { up: UP });
  b.tube([[0, top[1] - 0.018, top[2] - 0.006], [0, y, z]], [0.0145, 0.016], 12, SILVER);
  b.tube([[-0.026, y, z], [0.026, y, z]], 0.0195, 14, SILVER);
  const end = gripHalf + 0.055;
  b.tube([[-end, y + 0.004, z - 0.022], [-0.06, y, z], [0.06, y, z], [end, y + 0.004, z - 0.022]], 0.0125, 12, SILVER);
  for (const side of [-1, 1]) {
    const along = (x) => [side * x, y + 0.004 * ((x - 0.06) / (end - 0.06)), z - 0.022 * ((x - 0.06) / (end - 0.06))];
    b.tube([along(gripHalf - 0.06), along(end)], 0.0162, 12, ACCENT);
    b.tube([along(end), along(end + 0.006)], 0.0172, 12, DARK);
    // Fork: slim blades that bend forward at the end
    const axle = [side * 0.052, AXLE_Y, AXLE_Z];
    b.tube([[side * 0.008, 0.704, 0.334], [side * 0.034, 0.697, 0.337], ...bend([side * 0.039, 0.67, 0.345], [side * 0.05, 0.43, 0.411], axle, 8)], (t) => 0.0125 - 0.0052 * t, 10, PAINT, { up: UP });
    b.lathe([[0, 0.013], [0.009, 0.013], [0.011, 0.01], [0.011, 0]], 6, SILVER, { at: [side * 0.055, AXLE_Y, AXLE_Z] });
  }
  // The lamp, clipped on beside the stem
  b.box([0.05, y + 0.026, z + 0.004], [0.017, 0.013, 0.022], DARK, 0.006, 2);
  b.lathe([[0, 0.004], [0.009, 0.003], [0.0125, 0]], 12, HEAD, { at: [0.05, y + 0.026, z + 0.026], axis: 'z' });
  return geometryOf(b);
}

/** A wheel centred on the origin, turning about x: a thin tyre, its rim, hub & spokes, and, at the back, the sprocket & a card */
function buildBicycleWheelGeometry(rear = false) {
  const b = new Builder(), centre = [0, 0, 0];
  const round = (from, to, n) => Array.from({ length: n + 1 }, (_, i) => { const a = from + ((to - from) * i) / n; return [cos(a) * WHEEL.tyre, sin(a) * WHEEL.tyre]; });
  const strip = (section, m) => b.grid(section.map(([dr, x]) => Array.from({ length: 64 }, (_, i) => { const a = (i / 64) * PI * 2; return [x, sin(a) * (WHEEL.radius + dr), cos(a) * (WHEEL.radius + dr)]; })), m, { closeU: true });
  strip(round(-1.05, 1.05, 6), RUBBER);
  strip(round(1.05, 2.6, 3), SKINWALL);
  strip(round(-2.6, -1.05, 3), SKINWALL);
  ring(b, centre, WHEEL.rim, 64, [[0.011, 0.0095], [0.011, -0.0095], [-0.006, -0.0095], [-0.016, -0.006], [-0.018, 0], [-0.016, 0.006], [-0.006, 0.0095]], SILVER);
  b.lathe([[0, 0.05], [0.008, 0.05], [0.009, 0.036], [0.029, 0.035], [0.029, 0.031], [0.014, 0.027], [0.014, -0.027], [0.029, -0.031], [0.029, -0.035], [0.009, -0.036], [0.008, -0.05], [0, -0.05]], 18, SILVER);
  for (let i = 0; i < WHEEL.spokes; i++) {
    const side = i % 2 ? 1 : -1, rim = (i / WHEEL.spokes) * PI * 2, hub = rim + (i % 4 < 2 ? 1 : -1) * 1.15;
    b.tube([[side * 0.033, sin(hub) * 0.027, cos(hub) * 0.027], [side * 0.003, sin(rim) * (WHEEL.rim - 0.014), cos(rim) * (WHEEL.rim - 0.014)]], 0.0011, 3, SILVER, { up: ACROSS, caps: false });
  }
  if (!rear) return geometryOf(b);
  ring(b, [CHAIN_X, 0, 0], COG, 15, [[0.003, 0.0012], [0.003, -0.0012], [-0.014, -0.003], [-0.014, 0.003]], STEEL);
  const card = (r0, r1, half, x, m) => { for (const e of [1, -1]) b.quad([[e * x, -half, r0], [e * x, half, r0], [e * x, half, r1], [e * x, -half, r1]].map(([px, py, pz]) => [px, py * e, pz]), m); };
  card(0.11, 0.225, 0.04, 0.0165, CARD);
  card(0.117, 0.15, 0.034, 0.0172, ACCENT);
  for (const [r, half] of [[0.165, 0.03], [0.18, 0.03], [0.195, 0.018]]) card(r, r + 0.007, half, 0.0172, DARK);
  return geometryOf(b);
}

/** Both cranks & the chainring, turning about the bottom bracket at the origin */
function buildBicycleCrankGeometry(length = BICYCLE.crankLength) {
  const b = new Builder();
  for (const side of [1, -1]) {
    b.tube([[side * 0.05, side * 0.014, 0], [side * 0.053, 0, 0], [side * 0.062, -side * length, 0], [side * 0.062, -side * (length + 0.01), 0]], (t) => [0.0062, 0.0135 - 0.0045 * t], 10, SILVER, { up: UP });
    b.tube([[side * 0.05, -side * length, 0], [side * 0.13, -side * length, 0]], 0.0055, 6, STEEL);
  }
  b.lathe([[0, 0.056], [0.012, 0.056], [0.014, 0.046], [0.014, -0.046], [0.012, -0.056], [0, -0.056]], 12, STEEL);
  // (cut teeth are finer than can be seen)
  ring(b, [CHAIN_X, 0, 0], CHAINRING - 0.004, 49, [[0.006, 0.001], [0.006, -0.001], [-0.002, -0.0022], [-0.013, -0.0022], [-0.013, 0.0022], [-0.002, 0.0022]], SILVER);
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * PI * 2 + 0.3;
    b.tube([[CHAIN_X - 0.005, sin(a) * 0.01, cos(a) * 0.01], [CHAIN_X - 0.004, sin(a) * 0.088, cos(a) * 0.088]], (t) => [0.0035, 0.0095 - 0.003 * t], 6, SILVER, { up: [0, cos(a), -sin(a)] });
  }
  return geometryOf(b);
}

/** A pedal with its toe clip & strap, the sole on y = 0.012 */
function buildBicyclePedalGeometry() {
  const b = new Builder();
  b.lathe([[0, 0.046], [0.009, 0.046], [0.01, 0], [0.009, -0.046], [0, -0.046]], 10, SILVER);
  for (const e of [-1, 1]) {
    b.box([0, 0, e * 0.03], [0.045, 0.011, 0.0018], STEEL, 0.001);
    b.box([e * 0.046, 0, 0], [0.0018, 0.008, 0.03], STEEL, 0.001);
    b.tube(bend([e * 0.018, 0, 0.032], [e * 0.02, 0.004, 0.115], [e * 0.008, 0.05, 0.1], 6).concat([[e * 0.006, 0.074, 0.045]]), 0.0024, 5, STEEL);
  }
  b.tube([[-0.05, -0.008, 0], [-0.058, 0.03, 0.006], [-0.042, 0.06, 0.02], [0, 0.076, 0.032], [0.042, 0.06, 0.02], [0.058, 0.03, 0.006], [0.05, -0.008, 0]], [0.007, 0.0015], 4, STRAP, { up: [0, 1, 0.001] });
  return geometryOf(b);
}

const createBicycleMaterial = (paint = 0x1d2024) => createCarMaterial({ player: { name: 'bicycle', paint } });

/**
 * What casts the bicycle's shadow: its wheels & tubes alone, thick enough for the shadow map, which would lose the real
 * ones between its texels. The front turns with the bars, about `BICYCLE.steering.point` like the front it stands for.
 */
function buildBicycleShadeGeometry({ seat, bars, gripHalf, bracket, steering: { point } } = BICYCLE) {
  const R = 0.038, frame = new Builder(), front = new Builder();
  const wheel = (b, z) => {
    const ring = Array.from({ length: 28 }, (_, i) => { const a = (i / 28) * 2 * PI; return [0, AXLE_Y + cos(a) * (AXLE_Y - R), z + sin(a) * (AXLE_Y - R)]; });
    b.tube(ring, R, 5, PAINT, { up: [1, 0, 0], close: true });
  };
  const hub = [0, bracket.y, bracket.z], top = [0, seat.y - 0.03, seat.z];
  const tube = (b, from, to) => b.tube([from, to], R, 5, PAINT, { up: [1, 0, 0] });
  wheel(frame, -AXLE_Z);
  tube(frame, hub, top);
  tube(frame, [0, 0.79, seat.z + 0.05], HEAD_TOP);
  tube(frame, hub, HEAD_BOTTOM);
  tube(frame, hub, [0, AXLE_Y, -AXLE_Z]);
  tube(frame, [0, 0.79, seat.z + 0.05], [0, AXLE_Y, -AXLE_Z]);
  frame.box([0, seat.y - 0.02, seat.z], [0.045, 0.02, 0.13], PAINT, 0.01, 1);
  wheel(front, AXLE_Z);
  tube(front, [0, AXLE_Y, AXLE_Z], HEAD_TOP);
  front.tube([[-gripHalf, bars.y, bars.z], [gripHalf, bars.y, bars.z]], R, 5, PAINT, { up: UP });
  return { frame: pack([[frame]]), front: pack([[front]]).translate(-point.x, -point.y, -point.z) };
}

export {
  BICYCLE,
  buildBicycleFrameGeometry,
  buildBicycleFrontGeometry,
  buildBicycleWheelGeometry,
  buildBicycleCrankGeometry,
  buildBicyclePedalGeometry,
  buildBicycleShadeGeometry,
  createBicycleMaterial
};
