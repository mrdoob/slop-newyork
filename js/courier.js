import * as THREE from 'three/webgpu';
import { GLOW, Builder, Surface, stuff, clamp, ease } from './modelling.js';
import { pack } from './cars.js';
import { trunk } from './people-models.js';
import { PERSON_BONES as BONE, PersonRig } from './pedestrians.js';

// The bicycle courier: one of the city's people in a tee & rolled up jeans, with what the job takes. A helmet, a messenger
// bag on its strap and a chain round the waist, each made to fit someone standing in the bind pose and worn on a bone.

const { PI, abs, cos, hypot, min, sin } = Math;
const SHELL = stuff(0xe7e6e1, 0.28), LINING = stuff(0x141416, 0.85), RIM = stuff(0x1c1d20, 0.5), WEBBING = stuff(0x1a1b1e, 0.8);
const CANVAS = stuff(0x26282c, 0.85), FLAP = stuff(0xe5531a, 0.72), REFLECTIVE = stuff(0xdfe3e6, 0.3, { metal: 0.5 }), BUCKLE = stuff(0x0f0f11, 0.4);
const CHAIN = stuff(0x9b9ea1, 0.3, { metal: 1 }), LOCK = stuff(0xb98d3a, 0.35, { metal: 1 }), LIGHT = stuff(0xa00d16, 0.1, { glow: GLOW.TAIL, power: 1 });

/** A flat band `half` wide to either side of a line of points, whose outsides face along `normals` */
function band(b, points, normals, half, m, thick = 0.003) {
  const rows = points.map((p, i) => {
    const a = points[Math.max(0, i - 1)], c = points[min(points.length - 1, i + 1)], n = normals[i];
    const t = [0, 1, 2].map((k) => c[k] - a[k]);
    const w = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]], l = hypot(...w) || 1;
    return [[1, -1], [0.92, 1], [-0.92, 1], [-1, -1]].map(([e, out]) => [0, 1, 2].map((k) => p[k] + (w[k] / l) * half * e + n[k] * thick * out));
  });
  b.grid(rows, m);
}

/** On the head: a round city helmet with a few long vents, its rim & straps */
function buildHelmetGeometry() {
  const b = new Builder(), C = [0, 1.708, 0.02], R = [0.103, 0.119, 0.131];
  const shell = new Surface((x, y, z) => {
    const px = x / R[0], py = (y - C[1]) / R[1], pz = (z - C[2]) / R[2];
    return (hypot(px, py, pz) - 1) * 0.11;
  });
  // (its edge is high over the forehead, higher over the ears & low at the back)
  const edge = (a) => 0.03 + 0.012 * cos(a) - 0.04 * ease(1.9, 2.8, abs(a)) + 0.012 * ease(0.7, 0.2, abs(abs(a) - 1.45));
  shell.sheet(56, 18, (u, v) => {
    const a = (u * 2 - 1) * PI, low = Math.asin(clamp(edge(a) / 0.118, -0.9, 0.9)), up = low + (PI / 2 - low) * v;
    return [...C, sin(a) * cos(up), sin(up), cos(a) * cos(up)];
  }).weld();
  // Vents run from front to back, in rows
  const vent = (x, y, z) => {
    const across = Math.atan2(x, y - C[1] + 0.02) * 0.11, along = Math.atan2(z - C[2], hypot(x, y - C[1])) * 0.125;
    let d = Infinity;
    for (const [c, from, to] of [[0, 0.03, 0.1], [0, -0.085, -0.02], [0.036, 0.0, 0.078], [-0.036, 0.0, 0.078], [0.036, -0.09, -0.03], [-0.036, -0.09, -0.03], [0.07, -0.05, 0.045], [-0.07, -0.05, 0.045]]) {
      const l = clamp(along, from + 0.007, to - 0.007);
      d = min(d, hypot(across - c, along - l) - 0.0068);
    }
    return d;
  };
  shell.cut(vent, 'vent');
  b.surface(shell, { 0: { m: SHELL }, vent: { m: LINING, sink: 0.014, wall: SHELL } });
  // The rim, round & under the edge, & a short peak
  const around = (off, down) => Array.from({ length: 57 }, (_, i) => {
    const a = (i / 56) * 2 * PI - PI, y = edge(a) - down, k = cos(Math.asin(clamp(y / R[1], -0.9, 0.9)));
    return [C[0] + sin(a) * (R[0] * k + off), C[1] + y, C[2] + cos(a) * (R[2] * k + off)];
  });
  b.grid([around(-0.014, -0.006), around(-0.012, 0.007), around(-0.002, 0.009), around(0.003, 0.004), around(0.0025, -0.006), around(-0.001, -0.008)], RIM);
  const peak = (out, drop) => Array.from({ length: 15 }, (_, i) => {
    const t = i / 7 - 1, a = t * 0.85, y = edge(a) - 0.002, k = cos(Math.asin(y / R[1])), reach = out * (1 - t ** 4);
    return [sin(a) * (R[0] * k + reach * 0.4), C[1] + y - drop * (1 - t * t), C[2] + cos(a) * R[2] * k + reach];
  });
  b.grid([peak(0, -0.006), peak(0.02, -0.003), peak(0.036, 0.004), peak(0.035, 0.008), peak(0, 0.002)], RIM);
  for (const side of [-1, 1]) {
    const chin = [side * 0.02, 1.553, 0.086], ear = [side * 0.0755, 1.645, 0.035];
    for (const top of [[side * 0.094, 1.735, 0.06], [side * 0.09, 1.735, -0.03]]) band(b, [top, ear], [[side, 0, 0], [side, 0, 0.2]], 0.006, WEBBING, 0.001);
    band(b, [ear, [side * 0.0605, 1.592, 0.05], chin, [0, 1.549, 0.094]], [[side, -0.2, 0.2], [side, -0.5, 0.2], [side * 0.3, -1, 0.2], [0, -1, 0.2]], 0.006, WEBBING, 0.001);
  }
  b.box([0, 1.705, C[2] - 0.131], [0.019, 0.009, 0.006], LIGHT, 0.005, 2);
  return pack([[b]]);
}

/** On the chest: a messenger bag across the back, under a bright flap that traffic can see, & its strap over the left shoulder */
function buildBagGeometry() {
  const b = new Builder(), W = 0.21, H = 0.165, D = 0.092, tilt = 0.2;
  const centre = [-0.012, 1.25, -0.168], ct = cos(tilt), st = sin(tilt);
  // A soft box: at x across it, `a` round its section from the back out over the top, `off` its surface
  const at = (x, a, off = 0) => {
    const k = Math.max(0, 1 - abs(x / W) ** 5) ** 0.3, full = 1 + 0.1 * cos(x * 7) * cos(a) ** 2;
    const pow = (v, e) => Math.sign(v) * abs(v) ** e;
    const z = -pow(cos(a), 0.55) * (D * k * (cos(a) > 0 ? full : 0.45) + off), y = pow(sin(a), 0.5) * (H * (0.9 + 0.1 * k) + off) + (cos(a) > 0 ? 0.006 * sin(x * 31 + a * 3) * k * ease(0.9, 0, abs(a)) : 0);
    return [centre[0] + x * ct - y * st, centre[1] + y * ct + x * st, centre[2] + z + 0.10 * (y / H) * 0.12];
  };
  const patch = (x0, x1, a0, a1, off, m, nx = 20, na = 22) => {
    const rows = [];
    for (let j = 0; j <= na; j++) {
      const t = clamp((j - 1) / (na - 2), 0, 1), rim = j === 0 || j === na;
      rows.push(Array.from({ length: nx + 1 }, (_, i) => {
        const u = clamp((i - 1) / (nx - 2), 0, 1), side = i === 0 || i === nx;
        return at(x0 + (x1 - x0) * u, a0 + (a1 - a0) * t, rim || side ? 0 : off);
      }));
    }
    b.grid(rows, m, { flip: true });
  };
  const ends = Array.from({ length: 25 }, (_, i) => { const t = i / 12 - 1; return W * sin((t * PI) / 2); });
  b.grid(ends.map((x) => Array.from({ length: 36 }, (_, i) => at(x, (i / 36) * 2 * PI))), CANVAS, { closeU: true });
  patch(-W * 0.97, W * 0.97, -0.5, 2.1, 0.007, FLAP, 26, 26);
  patch(-W * 0.965, W * 0.965, -0.2, -0.02, 0.0085, REFLECTIVE, 26, 6);
  for (const x of [-0.11, 0.11]) {
    patch(x - 0.015, x + 0.015, -1.25, 0.5, 0.0105, WEBBING, 4, 14);
    const [px, py, pz] = at(x, -0.42, 0.014);
    b.box([px, py, pz], [0.02, 0.014, 0.006], BUCKLE, 0.004, 1);
  }
  b.box(at(0.0, 0.33, 0.012), [0.021, 0.012, 0.007], LIGHT, 0.005, 2);

  // The strap: down across the chest to the right hip, and over the shoulder to the bag
  const line = [[0.086, 1.5, 0.0], [0.07, 1.475, 0.5], [0.045, 1.43, 0.8], [0.012, 1.375, 1], [-0.03, 1.31, 1], [-0.075, 1.25, 1], [-0.115, 1.205, 0.8], [-0.15, 1.175, 0.45]];
  const points = [], normals = [];
  const put = (y, a, off) => {
    const p = trunk(0, y, a, off), q = trunk(0, y, a, off + 0.01), up = ease(1.42, 1.5, y) * 1.2, l = hypot(q[0] - p[0], q[2] - p[2]) || 1, n = [(q[0] - p[0]) / l, up, (q[2] - p[2]) / l], k = hypot(...n);
    points.push(p); normals.push(n.map((v) => v / k));
  };
  for (const [y, a, off] of [[1.38, 2.75, 0.03], [1.43, 2.5, 0.026], [1.472, 2.1, 0.022], [1.494, 1.55, 0.022], [1.482, 1.0, 0.024], [1.452, 0.66, 0.025], [1.41, 0.42, 0.025], [1.36, 0.18, 0.026], [1.31, -0.1, 0.028], [1.262, -0.42, 0.031], [1.222, -0.8, 0.034], [1.19, -1.2, 0.034], [1.17, -1.6, 0.034], [1.16, -2.05, 0.036], [1.165, -2.5, 0.05]]) put(y, a, off);
  const path = (list) => { const c = new THREE.CatmullRomCurve3(list.map((p) => new THREE.Vector3(...p))); return Array.from({ length: 49 }, (_, i) => c.getPoint(i / 48).toArray()); };
  const smooth = path(points), out = path(normals);
  band(b, smooth, out, 0.024, WEBBING, 0.0035);
  // (a pad on the shoulder, the slide it is pulled tight with, & a radio)
  band(b, smooth.slice(6, 17), out.slice(6, 17), 0.03, CANVAS, 0.006);
  const clip = (i, size, m, off) => { const from = b.mark(), n = new THREE.Vector3(...out[i]), t = new THREE.Vector3(...smooth[i + 1]).sub(new THREE.Vector3(...smooth[i - 1])).normalize(), q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3().crossVectors(t, n).normalize(), t, n)); b.box([0, 0, 0], size, m, 0.005, 2); b.move(from, (p, v) => [new THREE.Vector3(...p).applyQuaternion(q).add(new THREE.Vector3(...smooth[i]).addScaledVector(n, off)).toArray(), new THREE.Vector3(...v).applyQuaternion(q).toArray()]); };
  clip(29, [0.03, 0.014, 0.005], BUCKLE, 0.005);
  clip(20, [0.024, 0.042, 0.013], BUCKLE, 0.015);
  return pack([[b]]);
}

/** On the pelvis: the chain that locks the bicycle, worn as a belt, its padlock at the left hip */
function buildChainGeometry() {
  const b = new Builder(), links = 46;
  const at = (t) => { const a = t * 2 * PI; return new THREE.Vector3(...trunk(0, 1.0 - 0.012 * cos(a) + 0.014 * sin(a), a, 0.03)); };
  for (let i = 0; i < links; i++) {
    const p = at(i / links), along = at((i + 0.5) / links).sub(at((i - 0.5) / links)).normalize(), out = new THREE.Vector3(p.x, 0, p.z).normalize();
    const across = new THREE.Vector3().crossVectors(along, out).normalize().addScaledVector(out, i % 2 ? 1 : -1).normalize(); // (each link a quarter turn from the last)
    const ring = Array.from({ length: 12 }, (_, k) => { const a = (k / 12) * 2 * PI; return p.clone().addScaledVector(along, cos(a) * 0.0145).addScaledVector(across, sin(a) * 0.0085).toArray(); });
    b.tube(ring, 0.0036, 6, CHAIN, { up: new THREE.Vector3().crossVectors(along, across).toArray(), close: true });
  }
  const lock = at(0.3), a = 0.6 * PI;
  const from = b.mark();
  b.box([0, -0.03, 0.006], [0.023, 0.021, 0.01], LOCK, 0.005, 2);
  b.tube([[-0.014, -0.012, 0.006], [-0.014, 0.004, 0.006], [0, 0.016, 0.006], [0.014, 0.004, 0.006], [0.014, -0.012, 0.006]], 0.004, 7, CHAIN, { up: [0, 0, 1] });
  b.move(from, ([x, y, z], [nx, ny, nz]) => [[lock.x + x * cos(a) + z * sin(a), lock.y + y, lock.z - x * sin(a) + z * cos(a)], [nx * cos(a) + nz * sin(a), ny, -nx * sin(a) + nz * cos(a)]]);
  return pack([[b]]);
}

/** The courier's rig, & `gear`: meshes of what they wear, to be put on by dressCourier() once the rig is posed */
function createCourier(material) {
  const rig = new PersonRig({ seed: 12.8, outfit: 'courier', hair: 'short', dyed: { 2: 0x59655a, 3: 0x23262b, 4: 0xd8d6d0, 6: 0x1d1e21 } });
  const gear = new THREE.Group();
  gear.name = 'CourierGear';
  for (const [bone, geometry] of [[BONE.HEAD, buildHelmetGeometry()], [BONE.CHEST, buildBagGeometry()], [BONE.PELVIS, buildChainGeometry()]]) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.userData.bone = bone;
    gear.add(mesh);
  }
  return { rig, gear };
}

function dressCourier(rig, gear) {
  for (const mesh of gear.children) rig.wear(mesh.userData.bone, mesh);
}

export { createCourier, dressCourier };
