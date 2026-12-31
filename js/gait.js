// Walking & running from a stroll to a sprint, worked out from how people move: the angles that thighs, knees & feet go through
// in a stride, and what the pelvis, trunk & arms do to balance them. js/pedestrians.js plants the feet on the ground with it.

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const THIGH = 0.42, SHIN = 0.42, ANKLE = 0.08; // m, as in js/pedestrians.js
const lerp = (a, b, t) => a + (b - a) * t;
const ramp = (from, to, x) => { const t = Math.min(1, Math.max(0, (x - from) / (to - from))); return t * t * (3 - 2 * t); };

// Where in the step the angles are given: 0 the foot lands, 1 it leaves the ground, 2 it lands again
const KEYS = [0, 0.2, 0.5, 0.8, 1, 1.15, 1.35, 1.55, 1.75, 1.9];
// Degrees. thigh: forward of straight down; knee: bent; foot: heel up (+) or toes up (-)
const WALK = {
  thigh: [24, 19, 2, -15, -10, 2, 15, 24, 27, 25],
  knee: [4, 17, 8, 8, 36, 52, 60, 42, 14, 3],
  foot: [-18, 0, 0, 16, 58, 56, 40, 14, -13, -21],
  // rad & m: the pelvis' and the trunk's turn, tilt & roll, the pelvis' ride, the arms' swing about a mean
  yaw: 0.075, roll: 0.045, tilt: 0.045, sway: 0.018, low: 0.022, bounce: 0.017,
  chestYaw: 0.075, chestTilt: 0.03, arm: 0.34, armMean: 0.02, elbow: 0.32, elbowSwing: 0.16, out: 0.09, inward: 0.1
};
const RUN = {
  thigh: [32, 27, 6, -16, -24, -20, 6, 34, 42, 36],
  knee: [14, 32, 40, 24, 16, 45, 88, 92, 50, 20],
  foot: [-8, 0, 4, 30, 58, 70, 78, 50, 6, -8],
  yaw: 0.1, roll: 0.06, tilt: 0.12, sway: 0.008, low: 0.045, bounce: 0.036,
  chestYaw: 0.15, chestTilt: 0.14, arm: 0.56, armMean: -0.26, elbow: 1.6, elbowSwing: 0.14, out: 0.17, inward: 0.42
};
const SPRINT = {
  thigh: [36, 30, 6, -18, -28, -22, 14, 50, 58, 46],
  knee: [22, 34, 36, 22, 16, 58, 112, 108, 60, 26],
  foot: [2, 4, 8, 36, 62, 80, 98, 60, 8, 0],
  yaw: 0.13, roll: 0.06, tilt: 0.17, sway: 0.005, low: 0.06, bounce: 0.027,
  chestYaw: 0.2, chestTilt: 0.22, arm: 0.86, armMean: -0.14, elbow: 1.58, elbowSwing: 0.28, out: 0.15, inward: 0.36
};
const CURVES = ['thigh', 'knee', 'foot'];
const RUN_SPEED = 4, SPRINT_SPEED = 7; // m/s that RUN & SPRINT are for

// a * b for quaternions in arrays
function multiply(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
  ];
}
const about = (axis, angle) => { const q = [0, 0, 0, Math.cos(angle / 2)]; q[axis] = Math.sin(angle / 2); return q; };
const turned = (yaw, roll, tilt) => multiply(multiply(about(1, yaw), about(2, roll)), about(0, tilt));

class Gait {
  constructor() {
    this.cadence = 1; // strides per second
    this.duty = 0.6; // share of the stride each foot is on the ground
    this.reach = 1; // how far the legs swing, slower than an easy walk
    this.angles = Object.fromEntries(CURVES.map((name) => [name, new Float32Array(KEYS.length)]));
    this.form = { ...WALK }; // the numbers of this speed
    this.body = [0, 0];
    this.foot = [0, 0, 0, 0];
    this.speed = -1;
  }

  /** `speed` in m/s for a person with legs of the usual length */
  setSpeed(speed) {
    if (speed === this.speed) return;
    this.speed = speed;
    const running = ramp(1.9, 2.6, speed), sprinting = Math.max(0, Math.min(1.15, (speed - RUN_SPEED) / (SPRINT_SPEED - RUN_SPEED)));
    const over = Math.max(0, speed - 2.5);
    // Walkers lengthen & quicken their steps alike; runners mostly lengthen them, until they sprint
    this.cadence = lerp(0.95 * Math.sqrt(Math.max(0.1, speed) / 1.4), 1.32 + 0.03 * over + 0.015 * over * over, running);
    this.duty = lerp(Math.max(0.55, 0.66 - 0.045 * speed), 0.4 * (2.5 / Math.max(2.5, speed)) ** 0.6, running);
    // A slow run is a smaller one
    const size = lerp(lerp(0.45, 1, Math.min(1, speed / 1.4)), lerp(0.78, 1, ramp(2, RUN_SPEED, speed)), running);
    this.reach = size;
    const mix = (name, i) => {
      const at = (gait) => (i === undefined ? gait[name] : gait[name][i]);
      return lerp(at(WALK), lerp(at(RUN), at(SPRINT), sprinting), running);
    };
    for (const name of CURVES) {
      const curve = this.angles[name];
      for (let i = 0; i < KEYS.length; i++) curve[i] = mix(name, i) * DEG * size;
    }
    for (const name in this.form) if (!CURVES.includes(name)) this.form[name] = mix(name);
    for (const name of ['yaw', 'roll', 'sway', 'bounce', 'chestYaw', 'arm']) this.form[name] *= size;
  }

  // An angle at `phase` since the foot landed: a smooth curve through the keys, round and round
  angle(name, phase) {
    const v = this.angles[name], n = KEYS.length, duty = this.duty;
    const when = (i) => { // of key i, which may lie in the stride before or after
      const k = KEYS[(i + n) % n];
      return (k < 1 ? k * duty : duty + (k - 1) * (1 - duty)) + Math.floor(i / n);
    };
    const p = phase - Math.floor(phase);
    let i = n - 1;
    while (when(i) > p) i--;
    const t0 = when(i), t1 = when(i + 1), h = t1 - t0, t = (p - t0) / h;
    const at = (k) => v[(k + n) % n];
    const a = at(i), b = at(i + 1);
    // Slopes from the neighbours either side, level at a peak
    const slope = (k) => {
      const before = (at(k) - at(k - 1)) / (when(k) - when(k - 1)), after = (at(k + 1) - at(k)) / (when(k + 1) - when(k));
      return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
    };
    const t2 = t * t, t3 = t2 * t;
    return a * (2 * t3 - 3 * t2 + 1) + b * (3 * t2 - 2 * t3) + h * (slope(i) * (t3 - 2 * t2 + t) + slope(i + 1) * (t3 - t2));
  }

  // The left foot lands at phase 0, the right one at 0.5

  /** The pelvis: [to the left, up from standing], m */
  readBody(phase) {
    const { sway, low, bounce } = this.form, running = ramp(1.9, 2.6, this.speed);
    // Walkers vault over the standing leg, lowest with both feet down; runners sink into it and fly off it
    const lowest = lerp(0.08, this.duty * 0.48, running);
    this.body[0] = sway * Math.cos(TAU * (phase - this.duty * 0.5));
    this.body[1] = -low * this.reach - bounce * Math.cos(2 * TAU * (phase - lowest));
    return this.body;
  }

  /** A foot at `phase` since it landed: the ankle's [out, up from where it stands flat, forward] (m, from under the body) & pitch */
  readFoot(phase, right = false) {
    const thigh = this.angle('thigh', phase), shin = thigh - this.angle('knee', phase);
    const drop = this.readBody(right ? phase + 0.5 : phase)[1];
    this.foot[0] = lerp(0.075, 0.035, ramp(1.9, 3.2, this.speed)); // (runners' feet land nearly on one line)
    this.foot[1] = THIGH + SHIN + drop - THIGH * Math.cos(thigh) - SHIN * Math.cos(shin);
    this.foot[2] = THIGH * Math.sin(thigh) + SHIN * Math.sin(shin);
    this.foot[3] = this.angle('foot', phase);
    return this.foot;
  }

  /** Turn of the pelvis from standing straight, a quaternion in an array */
  readPelvis(phase) {
    const { yaw, roll, tilt } = this.form;
    return turned(-yaw * Math.cos(TAU * phase), roll * Math.cos(TAU * (phase - this.duty * 0.4)), tilt);
  }

  /** The upper body's joints as js/pedestrians.js mixes them (CLIP): the chest & head from the body, the rest from what they hang from */
  readUpperBody(phase, swing, vary, out) {
    const f = this.form, beat = Math.cos(TAU * phase - 0.12), nod = Math.cos(2 * TAU * (phase - this.duty * 0.55));
    const put = (slot, q) => { const s = q[3] < 0 ? -1 : 1; for (let k = 0; k < 4; k++) out[slot * 4 + k] = q[k] * s; };
    const chestYaw = f.chestYaw * beat;
    put(0, turned(chestYaw, -0.35 * f.roll * Math.cos(TAU * (phase - this.duty * 0.4)), f.chestTilt + 0.6 * f.bounce * nod));
    put(1, turned(chestYaw * 0.12, 0, 0.02 + 0.012 * nod)); // the head stays on the way ahead
    for (let i = 0; i < 2; i++) {
      const side = i ? -1 : 1;
      // Each arm with the other leg; it lingers a little at the back, where it turns round
      const beatHere = -side * Math.cos(TAU * phase - 0.2), lag = -side * Math.cos(TAU * phase - 0.55);
      const drive = beatHere + 0.08 * Math.cos(2 * TAU * phase - 0.4);
      const flex = f.armMean + f.arm * swing * (1 + side * vary) * drive;
      const ahead = 0.5 + 0.5 * beatHere;
      put(2 + i, multiply(multiply(about(2, side * (f.out - 0.14 + 0.05 * f.arm * (1 - ahead))), about(1, -side * f.inward * (0.45 + 0.55 * ahead))), about(0, -flex)));
      put(4 + i, about(0, -(f.elbow + f.elbowSwing * lag)));
      put(6 + i, multiply(about(0, -0.12 - 0.05 * lag), about(2, -side * 0.06)));
    }
    return out;
  }
}

export { Gait };
