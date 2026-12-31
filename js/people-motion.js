import * as THREE from 'three/webgpu';
import { clamp, lerp, ease } from './modelling.js';

// How people hold & move their upper bodies: every clip is a function of time that says where the hands are and how the
// chest & head are turned, played into frames once. Two-bone IK finds the arms.

const { PI, sin, cos } = Math;
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3(), _m = new THREE.Matrix4();
const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
const about = (axis, angle) => new THREE.Quaternion().setFromAxisAngle(axis, angle);
const frame = (down, front, out) => { // the turn from an arm hanging straight down & bending forward to this one
  _y.copy(down).negate().normalize();
  _z.copy(front).addScaledVector(_y, -front.dot(_y)).normalize();
  return out.setFromRotationMatrix(_m.makeBasis(_x.crossVectors(_y, _z), _y, _z));
};
const turn = (pitch, yaw = 0, roll = 0) => about(Y, yaw).multiply(about(X, pitch)).multiply(about(Z, roll));

// Slow wandering between -1 and 1
const drift = (t, k) => 0.5 * sin(t * 0.61 + k * 2.4) + 0.3 * sin(t * 1.07 + k * 5.1) + 0.2 * sin(t * 1.93 + k * 1.3);
// 0 most of the time & 1 for `long` s out of every `every`
const now = (t, every, long, at = 0) => {
  const s = ((t + at) % every + every) % every;
  return ease(0, 0.5, s) * ease(long + 0.5, long, s);
};
// Looks that jump from one place to the next, as eyes do, and rest there for `hold` s
const glance = (t, hold, k) => {
  const i = Math.floor(t / hold), at = (n) => { const s = sin(n * 12.9898 + k * 78.233) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
  return lerp(at(i - 1), at(i), ease(0, 0.45, t - i * hold));
};

/**
 * The clips of one sex. `shoulder`: where the left arm hangs from, `upper` & `lower`: how long it is, `tilt`: how far
 * from straight down it hangs in the bind pose. Each clip is { frames, length (s), data }: for every frame the turns
 * [x, y, z, w] of the chest & head (in the way the body faces), the upper arms (in the chest), the forearms & the hands
 * (each in the one before), left before right
 */
function createClips({ shoulder, upper, lower, tilt }) {
  const S = new THREE.Vector3(...shoulder);
  const bind = [1, -1].map((side) => turn(0, 0, side * tilt)); // (undoes the lean of the arm in the bind pose)

  /**
   * An arm with its wrist at `hand` (metres from the middle of the body on its own side, up, ahead), its elbow towards
   * `elbow`, the forearm rolled `roll` (+ palm up) and the hand bent by `wrist` [towards the palm, towards the thumb]
   */
  function arm(side, { hand, elbow = [0.35, -0.8, -0.6], roll = 0, wrist = [0, 0] }) {
    const from = new THREE.Vector3(S.x, S.y, S.z), to = new THREE.Vector3(...hand).sub(from);
    const reach = clamp(to.length(), 0.12, (upper + lower) * 0.998), dir = to.normalize();
    const along = (upper * upper + reach * reach - lower * lower) / (2 * reach), off = Math.sqrt(Math.max(0, upper * upper - along * along));
    const pole = new THREE.Vector3(...elbow);
    pole.addScaledVector(dir, -pole.dot(dir)).normalize();
    const a = dir.clone().multiplyScalar(along).addScaledVector(pole, off), b = dir.clone().multiplyScalar(reach).sub(a);
    a.x *= side; b.x *= side; pole.x *= side;
    const front = pole.negate(), q1 = frame(a, front, new THREE.Quaternion());
    // (the forearm keeps the hinge of the elbow)
    const hinge = new THREE.Vector3(1, 0, 0).applyQuaternion(q1), q2 = frame(b, new THREE.Vector3().crossVectors(hinge, b.clone().negate()), new THREE.Quaternion());
    q2.multiply(turn(0, side * roll));
    const q3 = q2.clone().multiply(turn(wrist[1], 0, -side * wrist[0]));
    const k = side > 0 ? 0 : 1, un = bind[k].clone().invert();
    return [q1, q2, q3].map((q) => q.multiply(un));
  }
  /** An arm by its angles: how far the upper arm swings forward & out, how far the elbow bends */
  function swing(side, { forward, out = 0.07, bend, inward = 0, wrist = [0.1, 0], roll = 0 }) {
    const q1 = turn(-forward, side * inward * 0.4, side * out), q2 = q1.clone().multiply(turn(-bend, 0, -side * inward)).multiply(turn(0, side * roll));
    const q3 = q2.clone().multiply(turn(wrist[1], 0, -side * wrist[0])), un = bind[side > 0 ? 0 : 1].clone().invert();
    return [q1, q2, q3].map((q) => q.multiply(un));
  }

  function clip(length, frames, pose) {
    const data = new Float32Array(frames * 32);
    for (let i = 0; i < frames; i++) {
      const p = pose((i / (frames - 1)) * length);
      const [l, r] = p.arms, inv = (q) => q.clone().invert();
      [turn(...p.chest), turn(...p.head), l[0], r[0], inv(l[0]).multiply(l[1]), inv(r[0]).multiply(r[1]), inv(l[1]).multiply(l[2]), inv(r[1]).multiply(r[2])]
        .forEach((q, j) => {
          const k = q.w < 0 ? -1 : 1; // (all on one side, so that any two mix the short way round)
          data.set([q.x * k, q.y * k, q.z * k, q.w * k], (i * 8 + j) * 4);
        });
    }
    return { frames, length, data };
  }
  const both = (f) => [f(1), f(-1)];
  const hang = (t, side, k = 0) => swing(side, {
    forward: 0.05 + 0.03 * drift(t, side + k), out: 0.05 + 0.015 * drift(t * 0.8, side * 2 + k), bend: 0.2 + 0.05 * drift(t * 0.7, side * 3 + k), inward: 0.12, roll: -0.15, wrist: [0.12, 0.03]
  });
  const stance = (t, k) => [0.035 + 0.012 * sin(t * 1.6) + 0.01 * drift(t * 0.6, k), 0.05 * drift(t * 0.45, k + 1), 0.02 * drift(t * 0.5, k + 2)];
  const around = (t, k, wide = 0.08) => [0.03 + 0.07 * glance(t + 1.3, 2.9, k + 5), wide * glance(t, 2.9, k), 0.04 * drift(t * 0.7, k)];

  // A walking step's worth of arms: each swings against its own leg, from the shoulder, the elbow bending more ahead
  // than behind and a little later, the shoulders turning with them. Starts where the left heel strikes
  const walk = clip(1.1, 33, (t) => {
    const p = (t / 1.1) * 2 * PI;
    return {
      chest: [0.045 + 0.012 * cos(2 * p - 0.6), 0.075 * cos(p + 0.15), 0.018 * sin(p)],
      head: [0.03 + 0.012 * cos(2 * p + 0.9), 0.012 * cos(p), 0.008 * sin(p)],
      arms: both((side) => {
        const s = -side * cos(p - 0.12), late = -side * cos(p - 0.55);
        return swing(side, { forward: -0.03 + (s > 0 ? 0.31 : 0.37) * s, out: 0.075 - 0.02 * s, bend: 0.32 + 0.2 * late, inward: 0.14 + 0.12 * Math.max(0, late), roll: -0.2, wrist: [0.14, -0.08 * late] });
      })
    };
  });

  const quarter = (make) => clip(16, 97, make);
  return {
    walk,
    idle: quarter((t) => ({ chest: stance(t, 0), head: around(t, 0), arms: both((s) => hang(t, s)) })),
    idle_look_around: quarter((t) => ({ chest: [0.03, 0.16 * glance(t + 0.2, 3.7, 9), 0.02 * drift(t, 4)], head: [0.02 + 0.1 * glance(t, 3.7, 8), 0.5 * glance(t, 3.7, 9), 0.04 * drift(t, 2)], arms: both((s) => hang(t, s, 4)) })),
    pockets: quarter((t) => ({
      chest: [0.02, 0.04 * drift(t * 0.5, 7), 0.02 * drift(t * 0.4, 8)], head: around(t, 20),
      arms: both((s) => arm(s, { hand: [0.185, 0.975, 0.055], elbow: [0.55, 0, -0.9], roll: -0.25, wrist: [0.35, 0.1] }))
    })),
    crossed: quarter((t) => ({
      chest: [0.01 + 0.012 * sin(t * 1.5), 0.05 * drift(t * 0.5, 3), 0.02 * drift(t * 0.4, 1)], head: around(t, 30),
      arms: [arm(1, { hand: [-0.09, 1.21, 0.215], elbow: [0.8, -0.8, 0.1], roll: 0.1, wrist: [0.25, 0] }), arm(-1, { hand: [-0.075, 1.165, 0.185], elbow: [0.8, -0.8, 0.1], roll: 0.1, wrist: [0.25, 0] })]
    })),
    clasped: quarter((t) => ({ // (one hand over the other in front)
      chest: stance(t, 5), head: around(t, 40),
      arms: [arm(1, { hand: [0.055, 0.985, 0.19], elbow: [0.7, -0.2, -0.7], roll: 0.2, wrist: [0.45, 0] }), arm(-1, { hand: [0.06, 0.965, 0.205], elbow: [0.7, -0.2, -0.7], roll: 0.2, wrist: [0.45, 0] })]
    })),

    // Hands that come up & beat time with what is being said, one more than the other, and drop again
    talk: quarter((t) => ({
      chest: [0.05 + 0.03 * drift(t * 1.4, 1), 0.09 * drift(t * 0.9, 2), 0.03 * drift(t, 3)],
      head: [0.02 + 0.06 * sin(t * 3.1) * now(t, 5, 3) + 0.03 * drift(t * 2.2, 3), 0.14 * drift(t * 1.2, 5), 0.07 * drift(t * 0.9, 6)],
      arms: both((s) => {
        const up = Math.max(now(t, 6.4, 3.6, s > 0 ? 0 : 1.1), 0.75 * now(t, 9, 3, s > 0 ? 5 : 2)), beat = sin(t * 5.3 + s) * 0.5 + sin(t * 8.1 + s * 2) * 0.3;
        return arm(s, {
          hand: [lerp(0.25, 0.17 + 0.07 * drift(t * 1.6, s * 4) + 0.02 * beat, up), lerp(0.9, 1.14 + 0.05 * drift(t * 1.3, s) + 0.04 * beat, up), lerp(0.06, 0.29 + 0.05 * drift(t * 1.1, s * 2), up)],
          elbow: [0.35, -0.7, -0.8], roll: lerp(-0.1, 0.75 + 0.35 * drift(t * 1.7, s * 7), up), wrist: [0.12 - 0.2 * up * drift(t * 2, s * 5), 0.1 * beat * up]
        });
      })
    })),
    listen: quarter((t) => ({
      chest: [0.03 + 0.01 * sin(t * 1.5), 0.05 * drift(t * 0.5, 11), 0.025 * drift(t * 0.45, 12)],
      head: [0.03 + 0.09 * Math.max(0, sin(t * 7)) * now(t, 4.7, 0.9), 0.07 * drift(t * 0.8, 13), 0.09 * drift(t * 0.35, 14)],
      arms: [hang(t, 1, 9), arm(-1, { hand: lerp3([0.24, 0.89, 0.05], [0.07, 1.4, 0.19], now(t, 13, 4, 3)), elbow: [0.5, -0.8, -0.5], roll: 0.5 * now(t, 13, 4, 3), wrist: [0.15 + 0.3 * now(t, 13, 4, 3), 0] })]
    })),
    // The phone in the right hand, held up in front of the chest; the left helps now & then
    phone_text: quarter((t) => {
      const help = now(t, 11, 6.5), tap = 0.008 * sin(t * 13) * help;
      return {
        chest: [0.09, 0.03 * drift(t * 0.5, 15), 0.02 * drift(t * 0.4, 16)],
        head: [0.52 - 0.3 * now(t, 9.7, 1.3), -0.06 + 0.35 * now(t, 9.7, 1.3) * glance(t, 9.7, 17), 0.03 * drift(t, 17)],
        arms: [
          arm(1, { hand: lerp3([0.25, 0.89, 0.04], [0.085, 1.175 + tap, 0.265], help), elbow: [0.5, -0.9, -0.4], roll: lerp(-0.1, 0.9, help), wrist: [0.1 + 0.25 * help, 0] }),
          arm(-1, { hand: [0.095, 1.17 + 0.008 * drift(t, 18), 0.255], elbow: [0.45, -0.9, -0.4], roll: 1.15, wrist: [0.2, -0.25] })
        ]
      };
    }),
    phone_talk: quarter((t) => ({
      chest: [0.03 + 0.02 * drift(t, 21), 0.12 * drift(t * 0.6, 22), 0.03 * drift(t * 0.7, 23)],
      head: [0.05 + 0.05 * drift(t * 1.3, 24), 0.2 * glance(t, 3.3, 25), 0.1 + 0.03 * drift(t, 26)],
      arms: [hang(t, 1, 12), arm(-1, { hand: [0.15, 1.56, 0.075], elbow: [0.35, -0.6, 0.6], roll: 0.55, wrist: [0.25, -0.1] })]
    })),
    drink: quarter((t) => {
      const sip = now(t, 8, 1.7, 5);
      return {
        chest: stance(t, 27), head: [lerp(0.04, -0.1, sip) + 0.03 * drift(t, 28), 0.2 * glance(t, 3.1, 29) * (1 - sip), 0],
        arms: [hang(t, 1, 14), arm(-1, { hand: lerp3([0.17, 1.14 + 0.01 * drift(t, 30), 0.24], [0.105, 1.475, 0.185], sip), elbow: [0.4, -0.9, -0.3], roll: 0.05, wrist: [0.05, 0.1 + 0.35 * sip] })]
      };
    })
  };
}
const lerp3 = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));

export { createClips };
