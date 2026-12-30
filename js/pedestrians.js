import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  float,
  int,
  vec2,
  vec3,
  vec4,
  color,
  attribute,
  instanceIndex,
  attributeArray,
  normalLocal,
  varying,
  vertexStage,
  cross,
  normalize,
  atan,
  abs,
  sign,
  sin,
  dot,
  length,
  floor,
  fract,
  fwidth,
  max,
  clamp,
  mix,
  step,
  smoothstep,
  select,
  normalView,
  positionViewDirection
} from 'three/tsl';
import { withPreviousPosition, bumpNormal } from './tsl-materials.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RAGDOLL_POINTS } from './ragdoll.js';
import { prand } from './random.js';

// Skinned characters for pedestrian-system.js and the player controllers.
// Each crowd level uses one instanced draw, with 15-bone poses in a storage buffer and seeded appearance.
// PersonRig plants footsteps in world space and uses two-bone IK to place the legs; it also handles
// turns, curb steps, running, jumping, getting up after a fall, cycling and weight shifts while standing.

// ============================================================================
// 1. SKELETON
// ============================================================================
const BONE = {
  PELVIS: 0,
  CHEST: 1,
  HEAD: 2,
  UPPER_ARM_L: 3,
  FOREARM_L: 4,
  UPPER_ARM_R: 5,
  FOREARM_R: 6,
  THIGH_L: 7,
  SHIN_L: 8,
  FOOT_L: 9,
  TOE_L: 10,
  THIGH_R: 11,
  SHIN_R: 12,
  FOOT_R: 13,
  TOE_R: 14
};
const BONE_COUNT = 15;
// vec4s per person in the pose buffer: (quaternion) and (translation, scale) per bone, the appearance (4 vec4s, see
// personAppearance), then (bulk of the top, female, girth, fullness of the hair)
const APPEARANCE = BONE_COUNT * 2;
const STRIDE = APPEARANCE + 5;

// Bind pose (metres, a 1.75 m person standing at the origin facing +Z, +X on their left): legs straight down, arms
// hanging 8 degrees out from the body
const THIGH = 0.42;
const SHIN = 0.42;
const ANKLE_H = 0.08;
const HIP_X = 0.09;
const UPPER_ARM = 0.3;
const FOREARM = 0.255;
const ARM_BIND_ABDUCTION = 0.14;
const PELVIS_Y = 0.96;
const HIP_Y = ANKLE_H + SHIN + THIGH;
const SIDES = [1, -1]; // left (+X), right (-X)
const LIMB = {
  upperArm: [BONE.UPPER_ARM_L, BONE.UPPER_ARM_R],
  forearm: [BONE.FOREARM_L, BONE.FOREARM_R],
  thigh: [BONE.THIGH_L, BONE.THIGH_R],
  shin: [BONE.SHIN_L, BONE.SHIN_R],
  foot: [BONE.FOOT_L, BONE.FOOT_R],
  toe: [BONE.TOE_L, BONE.TOE_R]
};

function shoulderJoint(female) {
  return female ? [0.165, 1.415, -0.015] : [0.185, 1.43, -0.015];
}

function bindJoints(female) {
  const sh = shoulderJoint(female);
  const ax = Math.sin(ARM_BIND_ABDUCTION) * UPPER_ARM;
  const ay = -Math.cos(ARM_BIND_ABDUCTION) * UPPER_ARM;
  const j = [];
  j[BONE.PELVIS] = new THREE.Vector3(0, PELVIS_Y, 0);
  j[BONE.CHEST] = new THREE.Vector3(0, 1.12, -0.01);
  j[BONE.HEAD] = new THREE.Vector3(0, 1.52, -0.012);
  SIDES.forEach((side, k) => {
    j[LIMB.upperArm[k]] = new THREE.Vector3(side * sh[0], sh[1], sh[2]);
    j[LIMB.forearm[k]] = new THREE.Vector3(side * (sh[0] + ax), sh[1] + ay, sh[2]);
    j[LIMB.thigh[k]] = new THREE.Vector3(side * HIP_X, HIP_Y, 0);
    j[LIMB.shin[k]] = new THREE.Vector3(side * HIP_X, ANKLE_H + SHIN, 0);
    j[LIMB.foot[k]] = new THREE.Vector3(side * HIP_X, ANKLE_H, 0);
    j[LIMB.toe[k]] = new THREE.Vector3(side * HIP_X, 0.02, 0.135);
  });
  return j;
}
const BIND = [bindJoints(false), bindJoints(true)];

// The ragdoll's points (ragdoll.js) on the bones they move with, in the bind pose: [bone, x, y, z]. Joints but for the
// head's centre and the wrists
const RAGDOLL_INDEX = RAGDOLL_POINTS;
function ragdollBindPoints(female) {
  const j = BIND[female];
  const at = (b, v = j[b]) => [b, v.x, v.y, v.z];
  const out = [];
  out[RAGDOLL_INDEX.HIP_L] = at(BONE.THIGH_L);
  out[RAGDOLL_INDEX.HIP_R] = at(BONE.THIGH_R);
  out[RAGDOLL_INDEX.SPINE] = at(BONE.CHEST);
  out[RAGDOLL_INDEX.NECK] = at(BONE.HEAD);
  out[RAGDOLL_INDEX.HEAD] = [BONE.HEAD, 0, 1.63, 0];
  SIDES.forEach((side, k) => {
    const elbow = j[LIMB.forearm[k]];
    const sfx = k ? '_R' : '_L';
    out[RAGDOLL_INDEX['SHOULDER' + sfx]] = at(LIMB.upperArm[k]);
    out[RAGDOLL_INDEX['ELBOW' + sfx]] = at(LIMB.forearm[k]);
    out[RAGDOLL_INDEX['WRIST' + sfx]] = [LIMB.forearm[k], elbow.x + side * Math.sin(ARM_BIND_ABDUCTION) * FOREARM,
      elbow.y - Math.cos(ARM_BIND_ABDUCTION) * FOREARM, elbow.z];
    out[RAGDOLL_INDEX['KNEE' + sfx]] = at(LIMB.shin[k]);
    out[RAGDOLL_INDEX['ANKLE' + sfx]] = at(LIMB.foot[k]);
    out[RAGDOLL_INDEX['TOE' + sfx]] = at(LIMB.toe[k]);
  });
  return out;
}
const RAGDOLL_BIND = [ragdollBindPoints(0), ragdollBindPoints(1)];

// ============================================================================
// 2. SKINNED LOFTED BODY GEOMETRY
// ============================================================================
// From SKIRT on, not everybody has the part (nor hair): see `present` in createPersonMaterial
const PART = { BODY: 0, LEG: 1, SHOE: 2, ARM: 3, HAND: 4, HEAD: 5, HAIR: 6, LONG_HAIR: 7, SKIRT: 8, COLLAR: 9, BRIM: 10, BAG: 11, PROP: 12 };

const evenAngle = (i, n) => (i / n) * Math.PI * 2;
// The head's columns crowd together on the face (at a = PI / 2)
const faceAngle = (i, n) => evenAngle(i, n) + 0.62 * Math.cos(evenAngle(i, n));

// Superellipse ring around a vertical axis (x across, z to the front `rzF` or back `rzB`); `bump(a)` pushes points out
function ringY(y, rx, rzF, rzB, cz, n, ex = 2, bump = null, cx = 0, angle = evenAngle) {
  const e = 2 / ex;
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = angle(i, n);
    const c = Math.cos(a);
    const s = Math.sin(a);
    let x = Math.sign(c) * Math.abs(c) ** e * rx;
    let z = Math.sign(s) * Math.abs(s) ** e * (s >= 0 ? rzF : rzB);
    const b = bump ? bump(a) : 0;
    if (b) {
      const r = Math.hypot(x, z) || 1;
      x += (x / r) * b;
      z += (z / r) * b;
    }
    out.push(new THREE.Vector3(cx + x, y, cz + z));
  }
  return out;
}

const _down = new THREE.Vector3(0, -1, 0);
const _yAxis = new THREE.Vector3(0, 1, 0);
// Ring around a limb axis `dir` (rows run along it): x stays roughly across the body, z to the front; `twist` turns
// the ring about the axis
function limbRing(center, dir, rx, rz, n, ex = 2, twist = 0) {
  const q = new THREE.Quaternion().setFromUnitVectors(_down, dir);
  return ringY(0, rx, rz, rz, 0, n, ex).map((p) => p.applyAxisAngle(_yAxis, twist).applyQuaternion(q).add(center));
}

// Gaussian bump around angle a0 (wrapping)
function lobe(a, a0, width) {
  let d = a - a0;
  d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
  return Math.exp(-(d * d) / (width * width));
}

// Closed loft through rings of equal size (rows of the surface), with optional flat caps (centroid fans). Returns
// positions, uvs (u along the rows, v around), indices and the row each vertex belongs to; rings with the same layout
// give vertex-for-vertex matching positions, which the morph targets rely on.
function loftRings(sections, capStart, capEnd) {
  const rows = sections.length;
  const columns = sections[0].length;
  const per = columns + 1;
  const positions = [];
  const uvs = [];
  const indices = [];
  const rowOf = [];
  const rowU = [0];
  for (let i = 1; i < rows; i++) {
    let d = 0;
    for (let j = 0; j < columns; j++) d += sections[i][j].distanceTo(sections[i - 1][j]);
    rowU.push(rowU[i - 1] + d / columns);
  }
  const totalU = rowU[rows - 1] || 1;
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < per; j++) {
      const p = sections[i][j % columns];
      positions.push(p.x, p.y, p.z);
      uvs.push(rowU[i] / totalU, j / columns);
      rowOf.push(i);
    }
  }
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < columns; j++) {
      const a = i * per + j;
      const b = a + 1;
      const c = a + per + 1;
      const d = a + per;
      indices.push(a, b, d, b, c, d);
    }
  }
  const cap = (row, flip) => {
    const start = positions.length / 3;
    const centre = new THREE.Vector3();
    for (let j = 0; j < columns; j++) {
      const p = sections[row][j];
      centre.add(p);
      positions.push(p.x, p.y, p.z);
      uvs.push(row === 0 ? 0 : 1, j / columns);
      rowOf.push(row);
    }
    centre.divideScalar(columns);
    positions.push(centre.x, centre.y, centre.z);
    uvs.push(row === 0 ? 0 : 1, 0.5);
    rowOf.push(row);
    const c = start + columns;
    for (let j = 0; j < columns; j++) {
      const a = start + j;
      const b = start + ((j + 1) % columns);
      if (flip) indices.push(c, b, a);
      else indices.push(c, a, b);
    }
  };
  // rings run counter-clockwise looking back along the rows: the first cap faces back, the last one forward
  if (capStart) cap(0, true);
  if (capEnd) cap(rows - 1, false);
  return { positions, uvs, indices, rowOf, rows, per };
}

class BodyBuilder {
  constructor() {
    this.geometries = [];
  }

  // rows: { pts, ptsF (female), ptsS (the part's other style, see styleAmount in createPersonMaterial), skin: [boneA,
  // boneB, weightB], axis }
  // flattenBelow: normals of vertices lower than this face less downwards (the crotch of the trousers reads as cloth,
  // not as a dark gap between the legs)
  loft(rows, part, { capStart = false, capEnd = false, flattenBelow = -1 } = {}) {
    const lo = loftRings(rows.map((r) => r.pts), capStart, capEnd);
    const variant = (key) => (rows.some((r) => r[key]) ? loftRings(rows.map((r) => r[key] || r.pts), capStart, capEnd).positions : null);
    const fem = variant('ptsF');
    const style = variant('ptsS');

    const geo = new THREE.BufferGeometry();
    geo.setIndex(lo.indices);
    geo.setAttribute('position', new THREE.Float32BufferAttribute(lo.positions, 3));
    geo.computeVertexNormals();
    // weld the normals along the seam of every ring
    const normals = geo.attributes.normal;
    for (let i = 0; i < lo.rows; i++) {
      const a = i * lo.per;
      const b = a + lo.per - 1;
      _seam.set(normals.getX(a) + normals.getX(b), normals.getY(a) + normals.getY(b), normals.getZ(a) + normals.getZ(b)).normalize();
      normals.setXYZ(a, _seam.x, _seam.y, _seam.z);
      normals.setXYZ(b, _seam.x, _seam.y, _seam.z);
    }
    for (let v = 0; v < normals.count; v++) {
      if (lo.positions[v * 3 + 1] >= flattenBelow || normals.getY(v) >= 0) continue;
      _seam.set(normals.getX(v), normals.getY(v) * 0.3, normals.getZ(v)).normalize();
      normals.setXYZ(v, _seam.x, _seam.y, _seam.z);
    }

    // Packed (WebGPU allows 8 vertex buffers): skin = (bone A, bone B, weight of B, part), extra = (girth direction
    // x & z, u along the loft), femaleDelta, styleDelta
    const pos = lo.positions;
    const count = pos.length / 3;
    const skin = new Float32Array(count * 4);
    const extra = new Float32Array(count * 3);
    const femaleDelta = new Float32Array(count * 3);
    const styleDelta = new Float32Array(count * 3);
    for (let v = 0; v < count; v++) {
      const row = rows[lo.rowOf[v]];
      skin[v * 4] = row.skin[0];
      skin[v * 4 + 1] = row.skin[1];
      skin[v * 4 + 2] = row.skin[2];
      skin[v * 4 + 3] = part;
      if (row.axis) {
        extra[v * 3] = pos[v * 3] - row.axis.x;
        extra[v * 3 + 1] = pos[v * 3 + 2] - row.axis.z;
      }
      extra[v * 3 + 2] = lo.uvs[v * 2];
      for (let k = 0; k < 3; k++) {
        if (fem) femaleDelta[v * 3 + k] = fem[v * 3 + k] - pos[v * 3 + k];
        if (style) styleDelta[v * 3 + k] = style[v * 3 + k] - pos[v * 3 + k];
      }
    }
    geo.setAttribute('skin', new THREE.BufferAttribute(skin, 4));
    geo.setAttribute('extra', new THREE.BufferAttribute(extra, 3));
    geo.setAttribute('femaleDelta', new THREE.BufferAttribute(femaleDelta, 3));
    geo.setAttribute('styleDelta', new THREE.BufferAttribute(styleDelta, 3));
    this.geometries.push(geo);
  }

  build() {
    const geo = mergeGeometries(this.geometries);
    geo.computeBoundingSphere();
    return geo;
  }
}
const _seam = new THREE.Vector3();

// Profiles: [y, rx, rzFront, rzBack, centreZ, keep] for the male base and the female morph target. `keep` is the least
// detail level that drops the row: 0 all but the far one keep it, 1 every level does, 2 only the close one does
const TORSO = {
  m: [
    [1.615, 0.054, 0.05, 0.056, 0, 1],
    [1.575, 0.056, 0.052, 0.058, -0.006, 2],
    [1.535, 0.06, 0.055, 0.062, -0.012, 1],
    [1.508, 0.074, 0.06, 0.071, -0.017, 0],
    [1.488, 0.112, 0.068, 0.082, -0.02, 1],
    [1.468, 0.146, 0.08, 0.09, -0.02, 0],
    [1.446, 0.173, 0.094, 0.096, -0.018, 1],
    [1.41, 0.183, 0.109, 0.101, -0.014, 0],
    [1.35, 0.178, 0.121, 0.104, -0.01, 1],
    [1.27, 0.166, 0.121, 0.1, -0.006, 0],
    [1.2, 0.159, 0.115, 0.093, -0.002, 1],
    [1.13, 0.156, 0.111, 0.088, 0, 0],
    [1.06, 0.158, 0.108, 0.09, 0, 1],
    [0.99, 0.163, 0.103, 0.101, 0, 0],
    [0.935, 0.167, 0.097, 0.11, 0, 1],
    [0.885, 0.152, 0.08, 0.104, 0, 0],
    [0.845, 0.1, 0.055, 0.075, 0, 1]
  ],
  f: [
    [1.615, 0.046, 0.044, 0.05, 0],
    [1.575, 0.047, 0.045, 0.051, -0.006],
    [1.535, 0.05, 0.047, 0.053, -0.011],
    [1.508, 0.061, 0.052, 0.06, -0.015],
    [1.488, 0.094, 0.06, 0.07, -0.018],
    [1.468, 0.131, 0.072, 0.079, -0.018],
    [1.446, 0.155, 0.085, 0.085, -0.016],
    [1.41, 0.163, 0.1, 0.088, -0.012],
    [1.35, 0.156, 0.121, 0.089, -0.006],
    [1.27, 0.146, 0.12, 0.085, -0.002],
    [1.2, 0.134, 0.099, 0.08, 0],
    [1.13, 0.127, 0.091, 0.077, 0],
    [1.06, 0.144, 0.096, 0.086, 0],
    [0.99, 0.165, 0.1, 0.105, 0],
    [0.935, 0.175, 0.097, 0.116, 0],
    [0.885, 0.16, 0.08, 0.108, 0],
    [0.845, 0.104, 0.056, 0.078, 0]
  ]
};

function torsoSkin(y) {
  if (y > 1.6) return [BONE.CHEST, BONE.HEAD, 1];
  if (y > 1.56) return [BONE.CHEST, BONE.HEAD, 0.65];
  if (y > 1.52) return [BONE.CHEST, BONE.HEAD, 0.2];
  if (y > 1.15) return [BONE.CHEST, BONE.CHEST, 0];
  if (y > 1.1) return [BONE.PELVIS, BONE.CHEST, 0.5];
  if (y > 1.03) return [BONE.PELVIS, BONE.CHEST, 0.15];
  return [BONE.PELVIS, BONE.PELVIS, 0];
}

// [y, rx, rzFront, rzBack, centreZ, keep] around each leg's axis (x = +-HIP_X)
const LEG = {
  m: [
    [0.975, 0.054, 0.054, 0.054, 0, 1],
    [0.925, 0.062, 0.072, 0.075, 0, 2],
    [0.865, 0.083, 0.088, 0.091, 0.003, 1],
    [0.77, 0.078, 0.083, 0.083, 0.006, 0],
    [0.67, 0.071, 0.075, 0.073, 0.008, 1],
    [0.59, 0.064, 0.067, 0.064, 0.008, 2],
    [0.535, 0.058, 0.062, 0.058, 0.008, 1],
    [0.5, 0.056, 0.061, 0.056, 0.008, 1],
    [0.465, 0.054, 0.058, 0.056, 0.004, 1],
    [0.415, 0.054, 0.056, 0.06, 0, 2],
    [0.335, 0.053, 0.054, 0.061, -0.004, 1],
    [0.245, 0.051, 0.052, 0.054, -0.003, 0],
    [0.17, 0.051, 0.053, 0.053, 0, 1],
    [0.13, 0.052, 0.055, 0.053, 0.004, 2],
    [0.1, 0.044, 0.046, 0.044, 0.004, 1]
  ],
  f: [
    [0.975, 0.056, 0.056, 0.056, 0],
    [0.925, 0.066, 0.074, 0.08, 0],
    [0.865, 0.087, 0.087, 0.094, 0.003],
    [0.77, 0.078, 0.079, 0.08, 0.006],
    [0.67, 0.067, 0.069, 0.067, 0.008],
    [0.59, 0.057, 0.059, 0.057, 0.008],
    [0.535, 0.051, 0.055, 0.051, 0.008],
    [0.5, 0.049, 0.053, 0.049, 0.008],
    [0.465, 0.047, 0.051, 0.049, 0.004],
    [0.415, 0.047, 0.049, 0.054, 0],
    [0.335, 0.046, 0.047, 0.056, -0.004],
    [0.245, 0.04, 0.042, 0.045, -0.003],
    [0.17, 0.035, 0.037, 0.037, 0],
    [0.13, 0.034, 0.036, 0.035, 0.003],
    [0.1, 0.031, 0.033, 0.032, 0.003]
  ]
};

function legSkin(y, k) {
  const thigh = LIMB.thigh[k];
  const shin = LIMB.shin[k];
  const foot = LIMB.foot[k];
  // the hip bends over 0.75-0.95 m, below the jacket's hem, so the thigh tops stay inside the pelvis
  if (y > 0.95) return [BONE.PELVIS, thigh, 0.05];
  if (y > 0.9) return [BONE.PELVIS, thigh, 0.3];
  if (y > 0.84) return [BONE.PELVIS, thigh, 0.72];
  if (y > 0.74) return [BONE.PELVIS, thigh, 0.93];
  if (y > 0.55) return [thigh, thigh, 0];
  if (y > 0.52) return [thigh, shin, 0.12];
  if (y > 0.48) return [thigh, shin, 0.5];
  if (y > 0.44) return [thigh, shin, 0.88];
  if (y > 0.15) return [shin, shin, 0];
  if (y > 0.115) return [shin, foot, 0.25];
  return [shin, foot, 0.5];
}

// [distance along the arm from the shoulder, rx, rz, offset towards the body's side, offset forward, keep]
const ARM = [
  [-0.036, 0.014, 0.03, -0.034, -0.004, 1],
  [-0.024, 0.036, 0.046, -0.024, -0.004, 0],
  [-0.004, 0.049, 0.056, -0.014, -0.003, 1],
  [0.035, 0.0545, 0.06, -0.006, -0.001, 0],
  [0.1, 0.0535, 0.057, -0.001, 0, 1],
  [0.17, 0.049, 0.052, 0, 0.002, 0],
  [0.235, 0.046, 0.048, 0, 0, 0],
  [0.272, 0.044, 0.046, 0, -0.003, 2],
  [0.3, 0.043, 0.045, 0, -0.005, 1],
  [0.328, 0.044, 0.045, 0, -0.003, 2],
  [0.38, 0.044, 0.043, 0, 0, 0],
  [0.465, 0.038, 0.036, 0, 0, 1],
  [0.53, 0.033, 0.032, 0, 0, 1],
  [0.542, 0.034, 0.033, 0, 0, 2],
  [0.546, 0.026, 0.026, 0, 0, 1]
];
// [distance along the arm, thickness (across), width (front-back), offset to the palm's side, offset forward, keep]:
// the whole hand as a mitten, or the wrist & palm (to PALM_END) with fingers on it close up
const HAND = [
  [0.52, 0.0235, 0.027, 0, 0, 1],
  [0.555, 0.02, 0.029, 0, 0.001, 2],
  [0.585, 0.0185, 0.037, 0.001, 0.003, 2],
  [0.61, 0.0175, 0.0415, 0.002, 0.004, 1],
  [0.636, 0.015, 0.041, 0.004, 0.004, 2],
  [0.675, 0.0125, 0.036, 0.012, 0.004, 1],
  [0.703, 0.0105, 0.029, 0.022, 0.003, 2],
  [0.718, 0.006, 0.018, 0.029, 0.002, 1]
];
const PALM_END = 0.636;
// Fingers from the knuckles, index to little: [across the palm, length, radius]; relaxed, curling towards the palm
const FINGERS = [[0.03, 0.072, 0.0088], [0.0105, 0.08, 0.009], [-0.0095, 0.074, 0.0086], [-0.028, 0.058, 0.0076]];
const HAND_TWIST = 0.45; // relaxed hands: palms turned from facing the thighs towards the back

function armSkin(d, k) {
  const ua = LIMB.upperArm[k];
  const fa = LIMB.forearm[k];
  if (d < -0.03) return [BONE.CHEST, ua, 0.32];
  if (d < 0) return [BONE.CHEST, ua, 0.6];
  if (d < 0.06) return [BONE.CHEST, ua, 0.88];
  if (d < 0.26) return [ua, ua, 0];
  if (d < 0.29) return [ua, fa, 0.15];
  if (d < 0.315) return [ua, fa, 0.5];
  if (d < 0.36) return [ua, fa, 0.85];
  return [fa, fa, 0];
}

// [y, rx, rzFront, rzBack, centreZ, keep]: a head ~15.5 cm across and ~19.5 cm deep, without its features (faceRelief)
const HEAD = {
  m: [
    [1.754, 0.014, 0.016, 0.018, -0.014, 1],
    [1.744, 0.041, 0.047, 0.052, -0.014, 0],
    [1.724, 0.0615, 0.071, 0.08, -0.014, 1],
    [1.698, 0.0735, 0.0845, 0.0955, -0.013, 0],
    [1.674, 0.0775, 0.0905, 0.1015, -0.011, 1],
    [1.655, 0.078, 0.0925, 0.103, -0.01, 0],
    [1.641, 0.0775, 0.0925, 0.102, -0.009, 2],
    [1.628, 0.0765, 0.092, 0.0995, -0.008, 0],
    [1.614, 0.0752, 0.0915, 0.096, -0.007, 2],
    [1.6, 0.0735, 0.091, 0.091, -0.006, 1],
    [1.589, 0.0715, 0.0905, 0.086, -0.005, 0],
    [1.576, 0.0692, 0.0895, 0.079, -0.003, 2],
    [1.562, 0.0665, 0.088, 0.071, -0.001, 0],
    [1.549, 0.063, 0.0865, 0.063, 0.001, 2],
    [1.537, 0.0585, 0.084, 0.054, 0.003, 1],
    [1.522, 0.05, 0.079, 0.044, 0.006, 0],
    [1.508, 0.037, 0.068, 0.034, 0.01, 1],
    [1.5, 0.022, 0.048, 0.022, 0.013, 1]
  ],
  f: [
    [1.75, 0.0132, 0.015, 0.017, -0.014],
    [1.74, 0.039, 0.045, 0.05, -0.014],
    [1.721, 0.0585, 0.068, 0.077, -0.014],
    [1.696, 0.07, 0.081, 0.091, -0.013],
    [1.673, 0.0735, 0.087, 0.0965, -0.011],
    [1.655, 0.074, 0.0885, 0.098, -0.01],
    [1.641, 0.0735, 0.0885, 0.097, -0.009],
    [1.628, 0.0725, 0.088, 0.0945, -0.008],
    [1.614, 0.0712, 0.0875, 0.091, -0.007],
    [1.6, 0.0695, 0.087, 0.086, -0.006],
    [1.589, 0.0672, 0.0865, 0.081, -0.005],
    [1.577, 0.0643, 0.0855, 0.074, -0.003],
    [1.564, 0.0608, 0.084, 0.066, -0.001],
    [1.552, 0.0565, 0.0825, 0.058, 0.001],
    [1.541, 0.0512, 0.08, 0.05, 0.003],
    [1.527, 0.0425, 0.075, 0.041, 0.006],
    [1.514, 0.031, 0.064, 0.031, 0.01],
    [1.507, 0.018, 0.044, 0.02, 0.013]
  ]
};

const bell = (x, x0, w) => Math.exp(-(((x - x0) / w) ** 2));
// How far the face stands out (m, forward) from the head's rings at (x, y): brow, eye sockets, nose, cheekbones, lips
// and chin
function faceRelief(x, y, female) {
  const ax = Math.abs(x);
  // the nose: from the bridge between the eyes down to its tip, the wings either side
  const down = Math.min(1, Math.max(0, (1.642 - y) / (1.642 - 1.598)));
  const ridge = y > 1.598 ? 0.006 + 0.0145 * down ** 1.25 : 0.0205 * bell(y, 1.598, 0.0115);
  const nose = (y < 1.66 ? 1 : 0) * ridge * bell(ax, 0, 0.0085 + 0.004 * down) * (y > 1.642 ? bell(y, 1.642, 0.01) : 1)
    + 0.0065 * bell(ax, 0.0125, 0.0065) * bell(y, 1.593, 0.009);
  const brow = (female ? 0.0022 : 0.0045) * bell(y, 1.649, 0.009) * bell(ax, 0.024, 0.028);
  const socket = -0.0095 * bell(ax, 0.031, 0.0155) * bell(y, 1.63, 0.0105);
  const eyeball = 0.0035 * bell(ax, 0.031, 0.009) * bell(y, 1.627, 0.006);
  const cheek = 0.0045 * bell(ax, 0.046, 0.016) * bell(y, 1.603, 0.014) - 0.0035 * bell(ax, 0.043, 0.013) * bell(y, 1.562, 0.014);
  const lips = (female ? 0.0065 : 0.005) * bell(ax, 0, 0.018) * bell(y, 1.549, 0.0075) - 0.0035 * bell(ax, 0, 0.02) * bell(y, 1.5355, 0.006);
  const chin = (female ? 0.006 : 0.0085) * bell(ax, 0, 0.02) * bell(y, 1.518, 0.011);
  return nose + brow + socket + eyeball + cheek + lips + chin;
}
function headRing(row, n, relief, female) {
  const ring = ringY(row[0], row[1], row[2], row[3], row[4], n, 2.1, null, 0, faceAngle);
  if (relief) for (const p of ring) if (p.z > 0.02) p.z += faceRelief(p.x, p.y, female) * Math.min(1, (p.z - 0.02) / 0.03);
  return ring;
}

// Head profile at any height (for the hair shell)
function headAt(table, y) {
  if (y >= table[0][0]) return table[0];
  for (let i = 0; i < table.length - 1; i++) {
    const a = table[i];
    const b = table[i + 1];
    if (y <= a[0] && y >= b[0]) {
      const t = (a[0] - y) / (a[0] - b[0]);
      return a.map((v, k) => v + (b[k] - v) * t);
    }
  }
  return table[table.length - 1];
}

// The hairline's height round the head, from the middle of the forehead (0) to the nape (PI): over the temples, down the
// sideburns, up over the ears and down behind them
const HAIRLINE = [[0, 1.699], [0.42, 1.7], [0.72, 1.69], [0.98, 1.655], [1.2, 1.618], [1.42, 1.62], [1.65, 1.636], [1.95, 1.612], [2.3, 1.566], [Math.PI, 1.55]];
function hairlineY(a) {
  let d = a - Math.PI / 2;
  d = Math.abs(d - Math.round(d / (Math.PI * 2)) * Math.PI * 2);
  let k = 0;
  while (k < HAIRLINE.length - 2 && d > HAIRLINE[k + 1][0]) k++;
  const [a0, y0] = HAIRLINE[k];
  const [a1, y1] = HAIRLINE[k + 1];
  const t = Math.min(1, (d - a0) / (a1 - a0));
  return y0 + (y1 - y0) * t * t * (3 - 2 * t);
}

// Hair shell over the scalp, from the crown (f = 0) to the hairline (1). Cropped: a centimetre on top, close at the
// sides; full: a mop that is uneven all round. `clear`: how much further out (m) coarse rings keep off the scalp's facets
function hairShellRing(table, f, full, n, clear = 0) {
  const crown = table[0][0];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = faceAngle(i, n);
    const y = crown + (hairlineY(a) - crown) * f;
    const [, rx, rzF, rzB, cz] = headAt(table, y);
    const p = new THREE.Vector3(Math.cos(a) * rx, y, cz + Math.sin(a) * (Math.sin(a) >= 0 ? rzF : rzB));
    const c = new THREE.Vector3(0, 1.635, -0.012);
    const top = Math.max(0, (y - 1.66) / (crown - 1.66));
    const edge = 1 - f ** 4 * 0.75;
    const uneven = 1 + 0.16 * Math.sin(a * 3 + 1.1) * f + 0.12 * Math.sin(a * 5 - f * 6);
    // (combed over from a parting: fuller to the right of it)
    const t = (full ? (0.02 + 0.008 * top) * edge * uneven : (0.0045 + 0.008 * top * (1 - 0.35 * Math.cos(a))) * edge) + clear * (1 - f * f);
    out.push(p.sub(c).multiplyScalar(1 + t / Math.max(0.05, p.length())).add(c));
  }
  return out;
}

// Long hair down over the shoulders: [y, rx, rzFront, rzBack, centreZ]...
const LONG_HAIR = [
  [1.722, 0.05, 0.03, 0.07, -0.02],
  [1.655, 0.0895, 0.054, 0.11, -0.02],
  [1.59, 0.097, 0.062, 0.113, -0.024],
  [1.545, 0.096, 0.058, 0.103, -0.028],
  [1.5, 0.097, 0.044, 0.092, -0.04],
  [1.45, 0.103, 0.034, 0.083, -0.052],
  [1.4, 0.098, 0.028, 0.072, -0.062],
  [1.355, 0.07, 0.018, 0.05, -0.07]
];
// ... or tied back: a ponytail
const PONYTAIL = [
  [1.695, 0.012, 0.014, 0.014, -0.106],
  [1.69, 0.02, 0.018, 0.022, -0.118],
  [1.66, 0.026, 0.02, 0.026, -0.134],
  [1.62, 0.028, 0.02, 0.026, -0.14],
  [1.57, 0.027, 0.019, 0.025, -0.138],
  [1.52, 0.024, 0.017, 0.022, -0.133],
  [1.47, 0.018, 0.013, 0.017, -0.13],
  [1.43, 0.007, 0.006, 0.007, -0.13]
];

// What hangs below the waist outside the trousers, as [y, rx, rzFront, rzBack] from the waist to the hem (and just inside
// it): a jacket or a shirt to the hips, stretching to a knee-length coat or a skirt
const SKIRT = {
  m: [[1.075, 0.158, 0.109, 0.09], [1.0, 0.171, 0.113, 0.107], [0.945, 0.177, 0.112, 0.119], [0.9, 0.18, 0.111, 0.121], [0.86, 0.181, 0.11, 0.12], [0.866, 0.168, 0.1, 0.108]],
  f: [[1.075, 0.142, 0.096, 0.085], [1.0, 0.17, 0.107, 0.107], [0.945, 0.182, 0.108, 0.121], [0.9, 0.186, 0.108, 0.125], [0.86, 0.186, 0.107, 0.124], [0.866, 0.172, 0.097, 0.112]],
  long: [[1.075, 0.158, 0.109, 0.09], [0.94, 0.178, 0.114, 0.12], [0.8, 0.19, 0.132, 0.128], [0.65, 0.197, 0.146, 0.134], [0.5, 0.203, 0.152, 0.14], [0.506, 0.188, 0.138, 0.128]]
};

// A stand-up collar, from inside it up and over, as [y, rx, rzFront, rzBack, higher at the back, lower at the front,
// keep], or a hood lying on the shoulders
const COLLAR = [[1.49, 0.056, 0.048, 0.058, 0, 0, 1], [1.53, 0.064, 0.056, 0.066, 0.012, 0.022, 0], [1.532, 0.0725, 0.064, 0.074, 0.012, 0.022, 1], [1.502, 0.08, 0.068, 0.079, 0.008, 0.012, 1], [1.474, 0.106, 0.08, 0.086, 0, 0, 1]];
const HOOD = [[1.488, 0.06, 0.05, 0.06, 0, 0], [1.526, 0.074, 0.06, 0.1, 0.012, 0.03], [1.53, 0.094, 0.072, 0.128, 0.016, 0.03], [1.496, 0.122, 0.082, 0.146, 0, 0.014], [1.45, 0.128, 0.086, 0.118, -0.03, 0.01]];
function collarRing([y, rx, rzF, rzB, up, down], n) {
  return ringY(y, rx, rzF, rzB, -0.017, n).map((p, i) => {
    const s = Math.sin(evenAngle(i, n));
    p.y += s < 0 ? -s * up : -s * s * down;
    return p;
  });
}

// A backpack, as [y, rx, rz, centreZ], or a tote bag at the right hip, as [y, rx, rz]
const BACKPACK = [[1.47, 0.085, 0.022, -0.128], [1.455, 0.125, 0.05, -0.155], [1.36, 0.145, 0.066, -0.176], [1.2, 0.15, 0.074, -0.184], [1.09, 0.142, 0.068, -0.176], [1.07, 0.11, 0.045, -0.165]];
const TOTE = [[1.02, 0.012, 0.13], [1.015, 0.022, 0.148], [0.93, 0.04, 0.155], [0.82, 0.048, 0.157], [0.72, 0.048, 0.155], [0.705, 0.036, 0.14]];
const TOTE_X = -0.232;

// [z from the ankle, half width, top, sole, keep] (relative to the ankle joint)
const SHOE = [
  [-0.088, 0.02, -0.02, -0.066, 1],
  [-0.078, 0.034, 0.016, -0.08, 2],
  [-0.05, 0.042, 0.036, -0.08, 1],
  [-0.01, 0.045, 0.032, -0.08, 0],
  [0.04, 0.048, 0.006, -0.08, 1],
  [0.09, 0.05, -0.022, -0.08, 2],
  [0.13, 0.051, -0.035, -0.08, 1],
  [0.165, 0.048, -0.044, -0.08, 2],
  [0.192, 0.039, -0.05, -0.079, 1],
  [0.208, 0.022, -0.056, -0.075, 1]
];

function shoeRing(cx, z, hw, top, sole, n) {
  const out = [];
  const mid = sole + (top - sole) * 0.38;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const x = Math.sign(c) * Math.abs(c) ** 0.6 * hw;
    const y = s >= 0 ? mid + (top - mid) * s ** 0.85 : mid - (mid - sole) * Math.abs(s) ** 0.35;
    out.push(new THREE.Vector3(cx + x, ANKLE_H + y, z));
  }
  return out;
}

function shoeSkin(z, k) {
  const foot = LIMB.foot[k];
  const toe = LIMB.toe[k];
  if (z < 0.07) return [foot, foot, 0];
  if (z < 0.11) return [foot, toe, 0.12];
  if (z < 0.15) return [foot, toe, 0.55];
  return [toe, toe, 0];
}

const _geometryCache = new Map();

/**
 * The skinned person: detail 2 close up (fingers, ears, a finer face), 1 near, 0 far. Attributes: position & normal
 * (male bind pose), skin (two bones & the weight of the second, part id), extra (girth direction, u along the loft) and
 * the femaleDelta & styleDelta morph targets.
 */
function buildPersonGeometry(detail = 1) {
  if (_geometryCache.has(detail)) return _geometryCache.get(detail);
  const hi = detail > 0;
  const close = detail > 1;
  const keep = (row, flagIndex) => close || row[flagIndex] === 1 || (hi && row[flagIndex] === 0);
  const B = new BodyBuilder();
  const pick = (a, b, c) => (close ? a : hi ? b : c);
  const nTorso = pick(16, 12, 7);
  const nLeg = pick(10, 8, 5);
  const nArm = pick(10, 7, 4);
  const nHand = pick(8, 5, 3);
  const nHead = pick(24, 14, 7);
  const nShoe = pick(11, 7, 5);
  const nSkirt = pick(20, 14, 10);
  const nCollar = pick(14, 9, 0);

  // Torso & neck: a soft-cornered chest (superellipse), with a hint of bust on the female target
  const bust = (a) => 0.011 * (lobe(a, Math.PI / 2 - 0.5, 0.38) + lobe(a, Math.PI / 2 + 0.5, 0.38));
  const torsoRows = [];
  TORSO.m.forEach((m, i) => {
    if (!keep(m, 5)) return;
    const f = TORSO.f[i];
    const ex = m[0] > 1.5 ? 2 : m[0] > 1.0 ? 2.35 : 2.15;
    const fBump = m[0] < 1.37 && m[0] > 1.25 ? bust : null;
    torsoRows.push({
      pts: ringY(m[0], m[1], m[2], m[3], m[4], nTorso, ex),
      ptsF: ringY(f[0], f[1], f[2], f[3], f[4], nTorso, ex, fBump),
      skin: torsoSkin(m[0]),
      axis: new THREE.Vector3(0, m[0], m[4])
    });
  });
  B.loft(torsoRows, PART.BODY, { capEnd: hi, flattenBelow: 0.95 });

  // Trouser legs
  SIDES.forEach((side, k) => {
    const rows = [];
    LEG.m.forEach((m, i) => {
      if (!keep(m, 5)) return;
      const f = LEG.f[i];
      const cx = side * HIP_X;
      rows.push({
        pts: ringY(m[0], m[1], m[2], m[3], m[4], nLeg, 2, null, cx),
        ptsF: ringY(f[0], f[1], f[2], f[3], f[4], nLeg, 2, null, cx),
        skin: legSkin(m[0], k),
        axis: new THREE.Vector3(cx, m[0], m[4])
      });
    });
    B.loft(rows, PART.LEG);
  });

  // Sleeves & hands, along each arm's bind direction (female arms: slimmer & from narrower shoulders)
  SIDES.forEach((side, k) => {
    const dir = new THREE.Vector3(side * Math.sin(ARM_BIND_ABDUCTION), -Math.cos(ARM_BIND_ABDUCTION), 0);
    const shM = new THREE.Vector3(...shoulderJoint(false));
    const shF = new THREE.Vector3(...shoulderJoint(true));
    shM.x *= side;
    shF.x *= side;
    const at = (sh, d, ox, oz) => sh.clone().addScaledVector(dir, d).add(new THREE.Vector3(side * ox, 0, oz));
    const sleeve = [];
    for (const r of ARM) {
      if (!keep(r, 5)) continue;
      const [d, rx, rz, ox, oz] = r;
      const c = at(shM, d, ox, oz);
      sleeve.push({
        pts: limbRing(c, dir, rx, rz, nArm),
        ptsF: limbRing(at(shF, d, ox * 0.9, oz), dir, rx * 0.84, rz * 0.84, nArm),
        skin: armSkin(d, k),
        axis: c
      });
    }
    B.loft(sleeve, PART.ARM);

    const hand = [];
    const twist = -side * HAND_TWIST;
    const inHand = (sh, d, palm, across) => sh.clone().addScaledVector(dir, d)
      .add(new THREE.Vector3(-side * palm, 0, across).applyAxisAngle(_yAxis, twist));
    for (const r of HAND) {
      if (!keep(r, 5) || (close && r[0] > PALM_END)) continue;
      const [d, rx, rz, palm, oz] = r;
      hand.push({
        pts: limbRing(inHand(shM, d, palm, oz), dir, rx, rz, nHand, 2.4, twist),
        ptsF: limbRing(inHand(shF, d * 0.985, palm, oz), dir, rx * 0.86, rz * 0.86, nHand, 2.4, twist),
        skin: [LIMB.forearm[k], LIMB.forearm[k], 0],
        axis: null
      });
    }
    B.loft(hand, PART.HAND, { capEnd: true });

    if (hi) {
      // Digits as [along the arm, across the palm, to its side, radius]: the thumb along the front edge of the palm and,
      // close up, the fingers
      const digits = [[[0.565, 0.026, 0.004, 0.012], [0.6, 0.042, 0.01, 0.0108], [0.63, 0.049, 0.018, 0.0095], [0.65, 0.05, 0.024, 0.0055]]];
      if (close) {
        for (const [across, len, r] of FINGERS) {
          digits.push([[0, 0.002, 1], [0.4, 0.007, 1], [0.75, 0.019, 0.92], [1, 0.034, 0.6]]
            .map(([t, palm, w]) => [0.628 + len * t * (1 - 0.12 * t), 0.004 + across * (1 - 0.1 * t), palm, r * w]));
        }
      }
      for (const digit of digits) {
        const ring = (sh, m, [d, across, palm, r]) => limbRing(inHand(sh, m === 1 ? d : d * 0.985, palm * m, across * m), dir, r * m, r * m, close ? 6 : 4, 2, twist);
        const rows = (close ? digit : digit.filter((_, i) => i !== 1))
          .map((r) => ({ pts: ring(shM, 1, r), ptsF: ring(shF, 0.86, r), skin: [LIMB.forearm[k], LIMB.forearm[k], 0], axis: null }));
        B.loft(rows, PART.HAND, { capEnd: true });
      }
    }
  });

  // Head, and ears close up
  const headRows = [];
  const onHead = [BONE.HEAD, BONE.HEAD, 0];
  HEAD.m.forEach((m, i) => {
    if (!keep(m, 5)) return;
    headRows.push({ pts: headRing(m, nHead, hi, false), ptsF: headRing(HEAD.f[i], nHead, hi, true), skin: onHead, axis: null });
  });
  B.loft(headRows, PART.HEAD, { capStart: true, capEnd: close });
  if (hi) {
    SIDES.forEach((side) => {
      const ear = [[1.644, 0.003, 0.008, -0.019, 0.0775], [1.636, 0.0065, 0.0155, -0.018, 0.0815], [1.618, 0.007, 0.0155, -0.013, 0.081], [1.6, 0.0055, 0.0105, -0.007, 0.077], [1.588, 0.003, 0.006, -0.004, 0.0735]];
      const ring = ([y, rx, rz, cz, x], m) => ringY(y, rx, rz, rz, cz, close ? 8 : 5, 2, null, side * x * m);
      B.loft((close ? ear : [ear[0], ear[2], ear[4]]).map((r) => ({ pts: ring(r, 1), ptsF: ring(r, 0.945), skin: onHead, axis: null })), PART.HEAD, { capStart: close, capEnd: close });
    });
  }

  // Hair shell (cropped, or full) & long hair (a ponytail, or loose)
  B.loft(pick([0.03, 0.17, 0.36, 0.56, 0.74, 0.89, 1], [0.04, 0.2, 0.45, 0.75, 1], [0.05, 0.4, 1]).map((f) => ({
    pts: hairShellRing(HEAD.m, f, false, nHead, pick(0, 0.003, 0.009)),
    ptsF: hairShellRing(HEAD.f, f, false, nHead, pick(0, 0.003, 0.009)),
    ptsS: hairShellRing(HEAD.m, f, true, nHead, pick(0, 0.003, 0.009)),
    skin: onHead,
    axis: null
  })), PART.HAIR, { capStart: true });
  const nLong = pick(16, 8, 5);
  B.loft(LONG_HAIR.map((r, i) => [r, PONYTAIL[i]]).filter((r, i) => close || (hi ? i !== 2 && i !== 4 : i === 0 || i === 1 || i === 5 || i === 7)).map(([[y, rx, rzF, rzB, cz], t]) => ({
    pts: ringY(t[0], t[1], t[2], t[3], t[4], nLong),
    ptsS: ringY(y, rx, rzF, rzB, cz, nLong, 2.2, (a) => 0.004 * Math.sin(a * 5 + y * 40)),
    skin: y > 1.56 ? onHead : y > 1.47 ? [BONE.HEAD, BONE.CHEST, 0.35] : [BONE.HEAD, BONE.CHEST, 0.7],
    axis: null
  })), PART.LONG_HAIR, { capEnd: close });

  // The skirts of a jacket, coat or dress. The shader finds the thigh each vertex swings with (the second bone here)
  // once it knows how low it hangs
  const skirtRing = ([y, rx, rzF, rzB]) => ringY(y, rx, rzF, rzB, 0, nSkirt, 2.3, null, 0, (i, n) => evenAngle(i + 0.5, n));
  B.loft(SKIRT.m.map((m, i) => [m, SKIRT.f[i], SKIRT.long[i]]).filter((r, i) => close || (hi ? i !== 3 : i !== 1 && i !== 3 && i !== 5)).map(([m, f, long]) => ({
    pts: skirtRing(m),
    ptsF: skirtRing(f),
    ptsS: skirtRing(long),
    skin: [BONE.PELVIS, BONE.THIGH_L, 0],
    axis: new THREE.Vector3(0, m[0], 0)
  })), PART.SKIRT);

  if (hi) {
    B.loft(COLLAR.map((r, i) => [r, HOOD[i]]).filter(([r]) => keep(r, 6)).map(([r, h]) => ({
      pts: collarRing(r, nCollar),
      ptsF: collarRing([r[0], r[1] * 0.87, r[2] * 0.89, r[3] * 0.89, r[4], r[5]], nCollar),
      ptsS: collarRing(h, nCollar),
      skin: [BONE.CHEST, BONE.CHEST, 0],
      axis: null
    })), PART.COLLAR);

    // A cap's visor
    B.loft((close ? [[1.689, 0.98], [1.6865, 1], [1.684, 0.98]] : [[1.689, 1], [1.684, 1]]).map(([y, m]) => ({
      pts: ringY(y, 0.073 * m, 0.105 * m, 0.03, 0.06, close ? 16 : 8, 2.3).map((p) => {
        p.y -= Math.max(0, p.z - 0.07) * 0.22 + p.x * p.x * 3.2;
        return p;
      }),
      skin: onHead,
      axis: null
    })), PART.BRIM, { capStart: true, capEnd: true });
  }

  // The bag, on the back or hanging at the hip (the shader takes the second bone for a tote)
  const nBag = pick(14, 8, 4);
  B.loft(BACKPACK.map((r, i) => [r, TOTE[i]]).filter((r, i) => close || (hi ? i !== 3 : i === 1 || i === 4)).map(([[y, rx, rz, cz], [ty, tx, tz]]) => ({
    pts: ringY(y, rx, rz, rz, cz, nBag, 3.2),
    ptsS: ringY(ty, tx, tz, tz, 0.01, nBag, 3.2, null, TOTE_X),
    skin: [BONE.CHEST, BONE.PELVIS, 0],
    axis: null
  })), PART.BAG, { capStart: true, capEnd: true });

  // A phone in the right hand (rows across it), or a paper cup (rows up it)
  if (hi) {
    const dir = new THREE.Vector3(-Math.sin(ARM_BIND_ABDUCTION), -Math.cos(ARM_BIND_ABDUCTION), 0);
    const held = new THREE.Vector3(...shoulderJoint(false));
    held.x *= -1;
    held.addScaledVector(dir, 0.655);
    const n = close ? 10 : 6;
    const ring = (z, rThick, rLong, ex, palm, across) => ringY(0, rThick, rLong, rLong, 0, n, ex)
      .map((p) => new THREE.Vector3(p.x + palm, -p.z, z).applyAxisAngle(_yAxis, HAND_TWIST).add(held).add(new THREE.Vector3(0, across, 0)));
    const toFemale = new THREE.Vector3(shoulderJoint(false)[0] - shoulderJoint(true)[0], shoulderJoint(true)[1] - shoulderJoint(false)[1], 0);
    const cup = [[-0.055, 0.029], [-0.053, 0.03], [0.045, 0.039], [0.05, 0.041], [0.056, 0.036]];
    B.loft([-0.036, -0.0345, 0, 0.0345, 0.036].map((z, i) => {
      const pts = ring(z, i === 0 || i === 4 ? 0.0025 : 0.0045, 0.075, 5, 0.026, 0);
      return {
        pts,
        ptsF: pts.map((p) => p.clone().add(toFemale)),
        ptsS: ring(cup[i][0], cup[i][1], cup[i][1], 2, 0.05, 0.02),
        skin: [BONE.FOREARM_R, BONE.FOREARM_R, 0],
        axis: null
      };
    }), PART.PROP, { capStart: true, capEnd: true });
  }

  // Shoes, heel to toe (the toes bend at the ball of the foot)
  SIDES.forEach((side, k) => {
    const rows = SHOE.filter((r) => keep(r, 4)).map(([z, hw, top, sole]) => ({
      pts: shoeRing(side * HIP_X, z, hw, top, sole, nShoe),
      ptsF: shoeRing(side * HIP_X, z * 0.93, hw * 0.88, top * 0.92, sole, nShoe),
      skin: shoeSkin(z, k),
      axis: null
    }));
    B.loft(rows, PART.SHOE, { capStart: true, capEnd: true });
  });

  const geo = B.build();
  _geometryCache.set(detail, geo);
  return geo;
}

// ============================================================================
// 3. TSL MATERIAL: GPU SKINNING + PROCEDURAL CLOTHES
// ============================================================================
const COAT_COLORS = [0x2b3a52, 0x33332f, 0x8a6a44, 0x5a2f2f, 0x4f5238, 0x6a6a66, 0x222024, 0x7d3f22];
const COAT_COLORS_F = [0x7a2630, 0xb89a72, 0x2e3e5c, 0x1f1d22, 0xc9c1b2, 0x5b6b4a, 0x8c5a7a, 0x3c3c40];
const TEE_COLORS = [0xe6e4de, 0x1d1d1f, 0x8b8e94, 0x2b3651, 0x5c6849, 0x9a3434, 0x9db4cf, 0xd3c3a2];
const KNIT_COLORS = [0x5f666f, 0x252a3b, 0x6a2c33, 0xd3cbba, 0x31463a, 0x1e1e21, 0x8f7253, 0x4b5a77];
const SHIRT_COLORS = [0xe8e6e0, 0xb8c4d8, 0xcfc8b8, 0x9aa7b8];
const ACCENT_COLORS = [0xeae8e2, 0x1b1b1d, 0xb03a32, 0x2f4b7c, 0xd6b045, 0x6f8f5a];
const TIE_COLORS = [0x1e2b4c, 0x6b1f2a, 0x2b2b30, 0x3f5c7d, 0x5a4a2a];
const LEG_COLORS = [0x22242c, 0x35485b, 0x51473d, 0x7c7160, 0x252526];
const LEG_COLORS_F = [0x1c1c22, 0x2f4a6e, 0x46413b, 0xcfc8bb, 0x5a2a2e];
const DENIM_COLORS = [0x232b3b, 0x34435c, 0x5f7088, 0x28292c, 0x2b374d];
const HOODIE_COLORS = [0x6f7175, 0x1c1c1f, 0x2a3550, 0x7b2f33, 0x3f5146, 0xb9b4a8, 0x8a7f9c, 0x47474b];
const PUFFER_COLORS = [0x17181b, 0x1f2a40, 0x2f3b2e, 0x141416, 0x7a2a26, 0x8a8d92, 0xb58a3a, 0x3a3330];
const SKIRT_COLORS = [0x1a1a1f, 0x5a2a35, 0x2b3a55, 0x8a7a62, 0x3f4a3c, 0x7a2f2b];
const BAG_COLORS = [0x1b1c1f, 0x27304a, 0x4a3a2a, 0x3a4438, 0x6a2a28, 0x8a6a44, 0x5b5f66];
const HAT_COLORS = [0x18191c, 0x1f2b4a, 0x8f8f8c, 0x6b2226, 0x3c4a3a, 0xb59a6a];
const SHORTS_COLORS = [0xb3a282, 0x3d4b62, 0x2a2a2d, 0x6b7158, 0x8d8f93];
const SKIN_COLORS = [0xe0b090, 0xc68863, 0xa96f4c, 0x8a5535, 0x6b3d24, 0xd9a077, 0x4c2c1c];
const HAIR_COLORS = [0x1a1512, 0x3a2a1a, 0x584022, 0x6e6862, 0x2a2624, 0x8f6d43, 0x5e3020];

const LEATHER_COLORS = [0x201e1c, 0x2e231a, 0x3b2b1f, 0x4a3524];
const SOCK_COLORS = [0xe4e2dc, 0x26262a]; // white, dark
const EYE_COLORS = [0x2c1c12, 0x4a5e6c]; // brown, blue-grey

const isPartF = (pId, id) => step(abs(pId.sub(id)), 0.25);
// Triangle wave 0..1..0 with period 1 (a cheap stand-in for sin in fragment patterns)
const wave = (x) => abs(fract(x).sub(0.5)).mul(2.0);

// v rotated by unit quaternion q
const qrot = (q, v) => v.add(cross(q.xyz, cross(q.xyz, v).add(v.mul(q.w))).mul(2.0));

// Outfit codes, packed per person into one float (top + 8 bottom + 32 face + 192 detail + 768 female):
//   top: see TOP; bottom: 0 trousers, 1 jeans, 2 shorts, 3 skirt or dress (the last two show bare calves)
//   face: beard (0 none, 1 stubble, 2 full) + 3 for sunglasses
//   detail: 0 none, 1 tie (tailored), 2 striped T-shirt, 3 chest print
const TOP = { TAILORED: 0, ZIP: 1, TEE: 2, KNIT: 3, HOODIE: 4, PUFFER: 5 };
const BOTTOM = { TROUSERS: 0, JEANS: 1, SHORTS: 2, SKIRT: 3 };
// ... and yes or no, one bit each: OVER is cloth hanging outside the trousers from the waist (PART.SKIRT), LOWER that it
// is the skirt's & not the top's, OPEN a jacket worn open over what is under it
const FLAG = {
  SNEAKERS: 1, BALD: 2, BLUE_EYES: 4, DARK_SOCKS: 8, OVER: 16, LOWER: 32, BACKPACK: 64, TOTE: 128, CAP: 256, BEANIE: 512,
  PHONE: 1024, CUP: 2048, OPEN: 4096, TIED_HAIR: 8192, LONG_HAIR: 16384, COLLAR: 32768, HOOD: 65536
};
const SLEEVE_END = { TEE: 0.34, LONG: 0.93 }; // u along the sleeve loft where the cuff (or the bare forearm) starts
// How far a top stands off the body, as a share of the limbs' girth
const BULK = { [TOP.TAILORED]: 0.1, [TOP.ZIP]: 0.12, [TOP.TEE]: 0, [TOP.KNIT]: 0.07, [TOP.HOODIE]: 0.17, [TOP.PUFFER]: 0.36 };

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
// A colour in one float, exact in fp32: 8 bits per channel of the square root of its linear value (fine steps in the
// darks), red lowest
function packColor(hex) {
  const ch = (shift) => Math.round(Math.sqrt(srgbToLinear(((hex >> shift) & 255) / 255)) * 255);
  return ch(16) + ch(8) * 256 + ch(0) * 65536;
}
const unpackColor = (f) => {
  const b = floor(f.div(65536.0));
  const rg = f.sub(b.mul(65536.0));
  const g = floor(rg.div(256.0));
  const c = vec3(rg.sub(g.mul(256.0)), g, b).div(255.0);
  return c.mul(c);
};

/**
 * A person's look, worked out once from the seed (when the rig is made) and packed into the 4 appearance vec4s of the
 * pose buffer, so the shaders only unpack the colours each body part needs:
 *   0: skin, hair, top, shirt colours; 1: trousers, accent (tie, stripes or print), shoe upper, sole colours;
 *   2: hem height, bare-leg height (-1: covered legs), outfit code, flags;
 *   3: bag & hat colours, trouser width, how far the OVER cloth hangs (0 the hips .. 1 the knees)
 * `hair` is as PersonRig has it; `extras` lets them wear or carry more than clothes (hats, bags, phones, cups).
 */
function personAppearance(seed, female, hair = 0.2, extras = false) {
  const lane = (salt) => prand(seed + salt);
  const pick = (palette, t) => palette[Math.min(palette.length - 1, Math.floor(t * palette.length))];
  const f = female ? 1 : 0;
  const topRoll = lane(89);
  const top = topRoll < 0.24 ? TOP.TEE : topRoll < 0.42 ? TOP.KNIT : topRoll < 0.54 ? TOP.HOODIE : topRoll < 0.68 ? TOP.ZIP
    : topRoll < 0.76 ? TOP.PUFFER : TOP.TAILORED;
  const tee = top === TOP.TEE;
  const knit = top === TOP.KNIT;
  const tailored = top === TOP.TAILORED;
  const casual = top === TOP.HOODIE || top === TOP.PUFFER || top === TOP.ZIP;
  const skirt = f && !casual && lane(67) < (tailored ? 0.2 : 0.36);
  const dress = skirt && tee && lane(73) < 0.5;
  const shorts = !skirt && tee && lane(97) < 0.38;
  const jeans = !skirt && !shorts && lane(53) < (tailored ? 0.18 : 0.55);
  const bottom = skirt ? BOTTOM.SKIRT : shorts ? BOTTOM.SHORTS : jeans ? BOTTOM.JEANS : BOTTOM.TROUSERS;
  const beard = f ? 0 : lane(13) < 0.15 ? 2 : lane(13) < 0.34 ? 1 : 0;
  const glasses = lane(37) < 0.1 ? 1 : 0;
  const detail = tailored ? (!f && lane(43) < 0.55 ? 1 : 0) : tee ? (lane(59) < 0.2 ? 2 : lane(59) < 0.42 ? 3 : 0) : 0;
  const sneaker = lane(5) >= (tailored ? 0.75 : 0.35);
  // Tops hang over the trousers' waist, but for T-shirts tucked in over a belt or into a skirt; some coats reach the knees
  const coat = tailored && !skirt && lane(61) < 0.42;
  const tucked = (tee && !dress && (skirt || lane(61) >= 0.68)) || (skirt && !dress && !tailored);
  const lower = tucked && skirt;
  const over = !tucked || skirt;
  const hang = lower || dress ? 0.45 + lane(79) * 0.55
    : coat ? 0.4 + lane(79) * 0.6
      : tailored ? 0.02 + lane(79) * 0.12 : knit ? -0.1 + lane(79) * 0.1 : tee ? 0.02 + lane(79) * 0.1 : -0.12 + lane(79) * 0.14;
  const hemY = !over ? 0.99 : lower ? 1.03 : 0.9;
  const topHex = tee ? pick(TEE_COLORS, lane(29)) : knit ? pick(KNIT_COLORS, lane(29))
    : top === TOP.HOODIE ? pick(HOODIE_COLORS, lane(29)) : top === TOP.PUFFER ? pick(PUFFER_COLORS, lane(29))
      : pick(f ? COAT_COLORS_F : COAT_COLORS, lane(29));
  const legsHex = skirt ? pick(SKIRT_COLORS, lane(47)) : shorts
    ? pick(SHORTS_COLORS, lane(47))
    : jeans ? pick(DENIM_COLORS, lane(47)) : pick(f ? LEG_COLORS_F : LEG_COLORS, lane(47));
  const accentHex = tee ? pick(ACCENT_COLORS, lane(31)) : pick(TIE_COLORS, lane(43));
  const upperHex = sneaker ? (lane(31) >= 0.55 ? 0xc8c3b8 : 0x252b32) : pick(LEATHER_COLORS, lane(23));
  // Shorts end a hand above the knee; a skirt leaves the legs bare from somewhat above its hem
  const bareBelow = shorts ? 0.53 + lane(97) * 0.1 : skirt ? 0.93 - 0.36 * hang : -1;
  // From skinny to wide, wider for the young than the suited
  const legWidth = shorts ? 1.12 + lane(83) * 0.2 : skirt ? 0.95 : f ? (lane(83) < 0.3 ? 1.22 + lane(84) * 0.18 : 0.94 + lane(84) * 0.12)
    : lane(83) < 0.22 && !tailored ? 1.16 + lane(84) * 0.16 : 0.98 + lane(84) * 0.12;
  const bald = !f && lane(41) < 0.08;
  const bagRoll = extras ? lane(101) : 1;
  const hatRoll = extras ? lane(103) : 1;
  const carryRoll = extras ? lane(107) : 1;
  const backpack = bagRoll < 0.17;
  const tote = !backpack && bagRoll < (f ? 0.42 : 0.24);
  const cap = !tailored && hatRoll < 0.09;
  const beanie = !cap && !tee && hatRoll < 0.17;
  const long = hair > 0.75;
  let flags = 0;
  for (const [flag, on] of [
    [FLAG.SNEAKERS, sneaker], [FLAG.BALD, bald], [FLAG.BLUE_EYES, lane(19) >= 0.84], [FLAG.DARK_SOCKS, lane(7) >= 0.62],
    [FLAG.OVER, over], [FLAG.LOWER, lower], [FLAG.BACKPACK, backpack], [FLAG.TOTE, tote], [FLAG.CAP, cap], [FLAG.BEANIE, beanie],
    [FLAG.PHONE, carryRoll < 0.2], [FLAG.CUP, carryRoll >= 0.2 && carryRoll < 0.29],
    [FLAG.OPEN, (tailored || top === TOP.ZIP || top === TOP.PUFFER) && detail !== 1 && lane(109) < 0.45],
    [FLAG.TIED_HAIR, long && lane(113) < 0.35], [FLAG.LONG_HAIR, long && lane(113) >= 0.35],
    [FLAG.COLLAR, tailored || top === TOP.ZIP || top === TOP.PUFFER], [FLAG.HOOD, top === TOP.HOODIE]
  ]) if (on) flags += flag;
  const code = top + 8 * bottom + 32 * (beard + 3 * glasses) + 192 * detail + 768 * f;
  return [
    packColor(pick(SKIN_COLORS, lane(17))), packColor(pick(HAIR_COLORS, lane(3))), packColor(topHex), packColor(pick(SHIRT_COLORS, lane(71))),
    packColor(legsHex), packColor(accentHex), packColor(upperHex), packColor(sneaker ? 0xd5d1c8 : 0x191816),
    hemY, bareBelow, code, flags,
    packColor(pick(BAG_COLORS, lane(127))), packColor(pick(HAT_COLORS, lane(131))), legWidth, hang
  ];
}
// Which of the FLAGs a rig's appearance has
const hasFlag = (pose, flag) => Math.floor(pose[(APPEARANCE + 2) * 4 + 3] / flag) % 2 === 1;

/**
 * The appearance vec4s of the instance, read in the vertex stage: the packed colours (unpack them with unpackColor
 * once picked per part) and the outfit values the bind-pose morphs & varyings need. `keep` can hold on to what is read.
 */
function personLook(pose, base, keep = (v) => v) {
  const a0 = keep(pose.element(base.add(APPEARANCE)));
  const a1 = keep(pose.element(base.add(APPEARANCE + 1)));
  const a2 = keep(pose.element(base.add(APPEARANCE + 2)));
  const a3 = keep(pose.element(base.add(APPEARANCE + 3)));
  const code = a2.z;
  const flags = a2.w;
  const flag = (k) => fract(floor(flags.div(k).add(1e-3)).mul(0.5)).mul(2.0);
  const top = code.sub(floor(code.div(8.0).add(0.01)).mul(8.0));
  const bottom = floor(code.sub(floor(code.div(32.0).add(0.001)).mul(32.0)).div(8.0).add(0.01));
  const isTee = step(abs(top.sub(TOP.TEE)), 0.25);
  const bald = flag(FLAG.BALD);
  const hat = max(flag(FLAG.CAP), flag(FLAG.BEANIE));
  return {
    skin: a0.x, hair: a0.y, top: a0.z, shirt: a0.w, legs: a1.x, accent: a1.y, upper: a1.z, sole: a1.w,
    hemY: a2.x, bareBelow: a2.y, code, flag, bag: a3.x, hatCol: a3.y, legWidth: a3.z, hang: a3.w,
    isTee,
    isTailored: step(top, 0.5),
    isKnit: step(abs(top.sub(TOP.KNIT)), 0.25),
    isPuffer: step(abs(top.sub(TOP.PUFFER)), 0.25),
    bareLegs: step(1.5, bottom),
    cuffStart: mix(float(SLEEVE_END.LONG), float(SLEEVE_END.TEE), isTee),
    sneaker: flag(FLAG.SNEAKERS),
    bald,
    hat,
    eyeCol: mix(color(EYE_COLORS[0]), color(EYE_COLORS[1]), flag(FLAG.BLUE_EYES)),
    sockCol: mix(color(SOCK_COLORS[0]), color(SOCK_COLORS[1]), flag(FLAG.DARK_SOCKS))
  };
}
// Down to where a hat covers the hair (bind pose), sloping from the forehead to the back of the head
const hatEdge = (q) => float(1.664).add(q.z.mul(0.09));

/**
 * Material for one crowd mesh. `pose` is its storage buffer (STRIDE vec4s per instance). The vertex stage dresses the
 * bind pose (girth, female, hair, clothes, bare limbs; what the person doesn't have shrinks to nothing), skins it with
 * two bones and resolves per-instance palette colours & outfit codes; with `detail` the clothes' cut, folds, the face
 * and soft contact shading are painted per body part in the fragment stage, while the far LOD (`detail = 0`) shades its
 * part colours directly in the vertex stage.
 */
function createPersonMaterial(pose, detail = 1) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0 });
  const base = int(instanceIndex).mul(STRIDE);
  const info = pose.element(base.add(STRIDE - 1)); // bulk, female, girth, hair
  const look = personLook(pose, base);
  const female = info.y;

  const skinAttr = attribute('skin', 'vec4');
  const posAttr = attribute('position', 'vec3');
  const extraAttr = attribute('extra', 'vec3');
  const partId = skinAttr.w;
  const isPart = (id) => step(abs(partId.sub(id)), 0.25);
  const isTorso = isPart(PART.BODY);
  const isLeg = isPart(PART.LEG);
  const isShoe = isPart(PART.SHOE);
  const isArm = isPart(PART.ARM);
  const isHand = isPart(PART.HAND);
  const isHead = isPart(PART.HEAD);
  const isShell = isPart(PART.HAIR);
  const isLong = isPart(PART.LONG_HAIR);
  const isHairPart = isShell.add(isLong);
  const isSkirt = isPart(PART.SKIRT);
  const isCollar = isPart(PART.COLLAR);
  const isBrim = isPart(PART.BRIM);
  const isBag = isPart(PART.BAG);
  const isProp = isPart(PART.PROP);

  // How much of a part's other style (styleDelta) this person has, and whether they have the part at all
  const styleAmount = isShell.mul(mix(info.w, 0.3, look.hat))
    .add(isLong.mul(look.flag(FLAG.LONG_HAIR)))
    .add(isSkirt.mul(look.hang))
    .add(isCollar.mul(look.flag(FLAG.HOOD)))
    .add(isBag.mul(look.flag(FLAG.TOTE)))
    .add(isProp.mul(look.flag(FLAG.CUP)));
  const present = step(partId, PART.HEAD + 0.5)
    .add(isShell.mul(max(look.hat, float(1.0).sub(look.bald))))
    .add(isLong.mul(look.flag(FLAG.TIED_HAIR).add(look.flag(FLAG.LONG_HAIR))))
    .add(isSkirt.mul(look.flag(FLAG.OVER)))
    .add(isCollar.mul(look.flag(FLAG.COLLAR).add(look.flag(FLAG.HOOD))))
    .add(isBrim.mul(look.flag(FLAG.CAP)))
    .add(isBag.mul(look.flag(FLAG.BACKPACK).add(look.flag(FLAG.TOTE))))
    .add(isProp.mul(look.flag(FLAG.PHONE).add(look.flag(FLAG.CUP))));
  const styled = posAttr.add(attribute('styleDelta', 'vec3').mul(styleAmount));

  mat.positionNode = Fn(() => {
    const n = attribute('normal', 'vec3');
    const skin = skinAttr;
    const extra = extraAttr;
    const st = vec3(styled).toVar();
    // Bare forearms (T-shirts) & calves (shorts, skirts) are slimmer than the sleeves & trouser legs they replace: their
    // rings shrink towards the limb's axis, the calves more towards the ankle
    const bareArm = isArm.mul(look.isTee).mul(smoothstep(look.cuffStart, look.cuffStart.add(0.02), extra.z));
    const bareLeg = isLeg.mul(look.bareLegs).mul(smoothstep(look.bareBelow.add(0.01), look.bareBelow.sub(0.03), st.y));
    const calf = mix(mix(0.36, 0.1, female), mix(0.1, 0.03, female), smoothstep(0.16, 0.34, st.y));
    const slim = bareArm.mul(0.2).add(bareLeg.mul(calf));
    // Cloth stands off the body: thick tops, a T-shirt's loose sleeves, the cut of the trousers
    const sleeve = isArm.mul(float(1.0).sub(bareArm));
    const teeSleeve = look.isTee.mul(smoothstep(0.1, look.cuffStart, extra.z)).mul(0.13);
    const cloth = sleeve.mul(info.x.add(teeSleeve)).mul(smoothstep(0.0, 0.12, extra.z))
      .add(isTorso.mul(info.x).mul(0.45).mul(smoothstep(1.49, 1.4, st.y)))
      .add(isSkirt.mul(info.x.mul(0.3).add(look.legWidth.sub(1.0).max(0.0).mul(0.3)).add(look.flag(FLAG.LOWER).mul(0.045)).add(0.015)))
      .add(isLeg.mul(float(1.0).sub(bareLeg)).mul(look.legWidth.sub(1.0)).mul(smoothstep(0.93, 0.72, st.y)));
    // The heavier carry it in front
    const belly = isTorso.add(isSkirt).mul(max(info.z.sub(1.0), 0.0)).mul(smoothstep(0.0, 0.08, st.z))
      .mul(smoothstep(0.86, 1.04, st.y)).mul(smoothstep(1.3, 1.12, st.y)).mul(0.28);
    // A cap or beanie sits on the hair
    const hatLift = isShell.mul(look.hat).mul(step(hatEdge(st), st.y)).mul(0.055);
    const p = st
      .add(vec3(extra.x, 0.0, extra.y).mul(info.z.sub(1.0).add(cloth).sub(slim)))
      .add(attribute('femaleDelta', 'vec3').mul(info.y))
      .add(vec3(0.0, 0.0, belly))
      .add(st.sub(vec3(0.0, 1.62, -0.012)).mul(hatLift))
      // (a jacket's collar opens at the front)
      .sub(vec3(0.0, isCollar.mul(look.isTailored).mul(smoothstep(-0.015, 0.04, st.z)).mul(0.05), 0.0));
    // Cloth below the waist goes with the thigh on its side, between the two in the middle; a tote with the hips
    const swing = isSkirt.mul(smoothstep(0.98, 0.74, st.y)).mul(smoothstep(0.0, 0.075, abs(st.x)).mul(0.4).add(0.56));
    const w = skin.z.add(swing).add(isBag.mul(look.flag(FLAG.TOTE)));
    const boneB = skin.y.add(isSkirt.mul(step(st.x, 0.0)).mul(BONE.THIGH_R - BONE.THIGH_L));
    const ia = base.add(int(skin.x).mul(2));
    const ib = base.add(int(boneB.add(0.5)).mul(2));
    const qa = pose.element(ia);
    const ta = pose.element(ia.add(1));
    const qb = pose.element(ib);
    const tb = pose.element(ib.add(1));
    normalLocal.assign(normalize(mix(qrot(qa, n), qrot(qb, n), w)));
    const placed = mix(qrot(qa, p).mul(ta.w).add(ta.xyz), qrot(qb, p).mul(tb.w).add(tb.xyz), w);
    // What the person doesn't have shrinks to a point inside the chest
    return withPreviousPosition(mix(pose.element(base.add(BONE.CHEST * 2 + 1)).xyz, placed, present));
  })();

  const roughnessVal = mix(
    mix(mix(float(0.88), float(0.52), max(isHand, isHead)), float(0.62), isHairPart),
    float(0.4),
    max(isShoe.mul(float(1.0).sub(look.sneaker)), isProp)
  );

  if (!detail) {
    const vFarSurface = varying(
      vertexStage(
        Fn(() => {
          const q = styled;
          const skinCol = unpackColor(look.skin);
          const hairCol = unpackColor(look.hair);
          const topCol = unpackColor(look.top);
          const shirtCol = unpackColor(look.shirt);
          const legsCol = unpackColor(look.legs);
          const cuffCol = mix(mix(topCol.mul(0.8), shirtCol, look.isTailored), skinCol, look.isTee);
          const hairPartCol = mix(hairCol, unpackColor(look.hatCol), look.hat.mul(isShell).mul(step(hatEdge(q), q.y)));
          const opening = q.y.sub(1.33).mul(0.42);
          const shirtV = smoothstep(1.33, 1.36, q.y)
            .mul(step(abs(q.x), opening.add(0.01)))
            .mul(smoothstep(0.035, 0.075, q.z))
            .mul(look.isTailored).mul(0.4);
          const neckLine = 1.5;
          const torsoCol = mix(mix(legsCol, mix(topCol, shirtCol, shirtV), step(look.hemY, q.y)), skinCol, step(neckLine, q.y));
          const sleeveCol = mix(topCol, cuffCol, smoothstep(look.cuffStart, look.cuffStart.add(0.03), extraAttr.z));
          const legCol = mix(legsCol, mix(skinCol, look.sockCol, step(q.y, 0.15)), step(q.y, look.bareBelow));
          const skirtCol = mix(topCol, legsCol, look.flag(FLAG.LOWER));
          const shoeCol = mix(unpackColor(look.upper), unpackColor(look.sole), step(q.y, 0.022));
          const farCol = mix(
            mix(
              mix(mix(mix(mix(torsoCol, legCol, isLeg), shoeCol, isShoe), sleeveCol, isArm), skinCol, max(isHand, isHead)),
              mix(skirtCol, unpackColor(look.bag), isBag),
              max(isSkirt, isBag)
            ),
            hairPartCol,
            isHairPart
          );
          // Contact shading at a glance: under the arms, between the legs, under the chin
          const shade = float(1.0)
            .sub(isTorso.mul(smoothstep(0.12, 0.165, abs(q.x)).mul(smoothstep(1.42, 1.32, q.y)).mul(smoothstep(1.12, 1.26, q.y)).mul(0.3)))
            .sub(isTorso.mul(smoothstep(1.565, 1.52, q.y).mul(step(1.49, q.y)).mul(0.25)))
            .sub(isLeg.mul(smoothstep(0.66, 0.9, q.y)).mul(smoothstep(0.01, -0.03, extraAttr.x.mul(sign(q.x)))).mul(0.3));
          return vec4(farCol.mul(shade), roughnessVal);
        })()
      ),
      'vPersonFarSurface'
    );
    mat.colorNode = vFarSurface.xyz;
    mat.roughnessNode = vFarSurface.w;
    return mat;
  }

  // Varyings are what a crowd of skinned characters pays for most (every vertex writes them, every fragment reads
  // them), so the near LOD passes only the bind-pose position (+ contact shading), the girth direction, u along the
  // loft & part id, and the instance (flat): the fragment stage reads the person's packed appearance itself.
  const vInstance = varying(instanceIndex, 'vPersonInstance');

  // Soft contact shading where the body closes in on itself (armpits, inner arms & thighs, under the chin & the hem,
  // eye sockets, behind the ears): low-frequency, so it is worked out per vertex (branch-free, from the bind pose) and
  // occludes the sky & bounce light, and a little of the sun
  const contactShade = (() => {
    const q = styled;
    const side = sign(q.x);
    const gx = extraAttr.x.mul(side);
    const torso = float(1.0)
      .sub(smoothstep(0.115, 0.165, abs(q.x)).mul(smoothstep(1.42, 1.33, q.y)).mul(smoothstep(1.1, 1.26, q.y)).mul(0.4))
      .sub(smoothstep(1.6, 1.55, q.y).mul(step(1.5, q.y)).mul(smoothstep(-0.01, 0.03, q.z)).mul(0.5))
      .sub(smoothstep(0.93, 0.85, q.y).mul(0.3));
    const leg = float(1.0)
      .sub(smoothstep(0.01, -0.035, gx).mul(smoothstep(0.62, 0.9, q.y)).mul(0.5))
      .sub(smoothstep(0.0, -0.035, extraAttr.y).mul(smoothstep(0.06, 0.0, abs(q.y.sub(0.5)))).mul(0.25))
      .sub(smoothstep(0.17, 0.11, q.y).mul(0.25));
    const shoe = smoothstep(0.0, 0.03, q.y).mul(0.4).add(0.6);
    const arm = float(1.0).sub(smoothstep(0.012, -0.03, gx).mul(smoothstep(0.6, 0.05, extraAttr.z)).mul(0.5));
    const front = smoothstep(0.05, 0.075, q.z);
    const head = float(1.0)
      .sub(smoothstep(1.0, 0.35, length(vec2(abs(q.x).sub(0.031).div(0.02), q.y.sub(1.629).div(0.013)))).mul(front).mul(0.4))
      .sub(smoothstep(0.012, 0.0, length(vec2(q.x.mul(0.6), q.y.sub(1.583)))).mul(front).mul(0.12))
      .sub(smoothstep(1.525, 1.5, q.y).mul(0.45));
    return isTorso.mul(torso).add(isLeg.mul(leg)).add(isShoe.mul(shoe)).add(isArm.mul(arm)).add(isHand).add(isHead.mul(head)).add(step(PART.HAIR - 0.5, partId).mul(0.88));
  })();
  const vLocal = varying(vertexStage(vec4(styled, contactShade)), 'vPersonLocal');
  const vExtra = varying(vertexStage(vec4(extraAttr, partId)), 'vPersonExtra');
  const fBase = int(vInstance).mul(STRIDE);
  const readLook = () => personLook(pose, fBase, (v) => v.toVar()); // (each vec4 read once)

  // Outfit codes back from the packed float
  const outfit = (fLook) => {
    const code = floor(fLook.code.add(0.5));
    const fem = floor(code.div(768.0).add(0.001));
    const c1 = code.sub(fem.mul(768.0));
    const detailCode = floor(c1.div(192.0).add(0.001));
    const c2 = c1.sub(detailCode.mul(192.0));
    const face = floor(c2.div(32.0).add(0.001));
    const glasses = step(2.5, face);
    const low = c2.sub(face.mul(32.0));
    const bottom = floor(low.div(8.0).add(0.001));
    const top = low.sub(bottom.mul(8.0));
    const is = (v, k) => step(abs(v.sub(k)), 0.25);
    return {
      female: fem,
      isTailored: is(top, TOP.TAILORED),
      isZip: max(is(top, TOP.ZIP), is(top, TOP.PUFFER)),
      isTee: is(top, TOP.TEE),
      isKnit: is(top, TOP.KNIT),
      isHoodie: is(top, TOP.HOODIE),
      isPuffer: is(top, TOP.PUFFER),
      isJeans: is(bottom, BOTTOM.JEANS),
      bareLegs: step(BOTTOM.SHORTS - 0.5, bottom),
      beard: face.sub(glasses.mul(3.0)),
      glasses,
      hasTie: is(detailCode, 1),
      hasStripes: is(detailCode, 2),
      hasPrint: is(detailCode, 3)
    };
  };

  const q = vLocal.xyz;
  const occlusion = vLocal.w;
  const pId = vExtra.w;
  const along = vExtra.z;
  // Girth direction (from the limb's or torso's axis): which way a point faces in the bind pose
  const gx = vExtra.x;
  const gz = vExtra.y;
  const limbSide = sign(q.x);
  const ndv = clamp(dot(normalView, positionViewDirection), 0.0, 1.0);

  // The angle round the part's axis: the limb's for legs & arms, the body's for the rest
  const isLimb = pId.greaterThan(0.5).and(pId.lessThan(3.5));
  const azimuth = atan(select(isLimb, gx.mul(limbSide), q.x), select(isLimb, gz, q.z.add(0.015)));

  // Relief (m): folds where cloth bunches (elbows, knees, over the shoes, round the waist) and hangs, the quilting of a
  // puffer jacket, strands of hair. Everybody's folds fall a little differently. The parts share the same few waves,
  // each with its own place, spacing & depth
  mat.normalNode = Fn(() => {
    const fLook = readLook();
    const { isPuffer, bareLegs } = fLook;
    const footprint = fwidth(q.y).add(fwidth(along).mul(0.4)).toVar();
    const relief = float(0.0).toVar();
    const finest = mix(0.009, 0.022, isPuffer); // (m a pixel covers when they are gone; quilting is coarse)
    If(footprint.lessThan(finest).and(pId.lessThan(3.5).or(pId.greaterThan(5.5).and(pId.lessThan(8.5)))), () => {
      const near = (x, at, width) => smoothstep(width, 0.0, abs(x.sub(at)));
      const own = fract(fLook.legs.mul(0.0137).add(fLook.skin.mul(0.0071))).mul(6.28);
      const isLeg = isPartF(pId, PART.LEG);
      const isArm = isPartF(pId, PART.ARM);
      const isHair = step(abs(pId.sub(PART.HAIR + 0.5)), 0.75);
      const isBody = max(step(pId, 0.5), step(PART.SKIRT - 0.5, pId)); // torso & skirts
      const quilted = isPuffer.mul(float(1.0).sub(isLeg).sub(isHair)).toVar();
      const round = azimuth.toVar();
      const t = mix(q.y, along, isArm).toVar();
      const wobble = sin(round.mul(2.0).add(own)).toVar();
      const bunch = isBody.mul(near(t, 1.06, 0.17)).mul(0.0022)
        .add(isLeg.mul(max(near(t, 0.5, 0.11).mul(smoothstep(0.03, -0.03, gz).mul(0.7).add(0.3)), smoothstep(0.32, 0.17, t))).mul(0.0025))
        .add(isArm.mul(max(near(t, 0.57, 0.17), smoothstep(0.66, 0.88, t).mul(0.7))).mul(0.0024));
      const spacing = mix(isBody.mul(74.0).add(isLeg.mul(112.0)).add(isArm.mul(68.0)), isBody.mul(48.0).add(isArm.mul(31.0)), quilted);
      const across = sin(t.mul(spacing).add(wobble.mul(2.3).mul(float(1.0).sub(quilted))));
      const drape = isBody.mul(0.0016).add(isLeg.mul(smoothstep(0.6, 0.88, t)).mul(0.0014)).add(isArm.mul(smoothstep(0.4, 0.1, t)).mul(0.0014)).add(isHair.mul(0.0006));
      const down = sin(round.mul(isBody.mul(5.0).add(isLeg.mul(2.0)).add(isArm.mul(3.0)).add(isHair.mul(34.0)))
        .add(t.mul(isBody.mul(17.0).add(isLeg.mul(46.0)).add(isArm.mul(14.0)))).add(isHair.mul(wobble).mul(2.4)).add(own));
      const hanging = sin(round.mul(10.0).add(wobble.mul(2.0))).mul(isBody).mul(smoothstep(0.98, 0.7, t)).mul(0.0035);
      const isCloth = step(isBody.mul(t), 1.49).mul(float(1.0).sub(isLeg.mul(bareLegs).mul(step(t, fLook.bareBelow)))).mul(step(isArm.mul(t), fLook.cuffStart));
      relief.assign(mix(across.mul(bunch).add(down.mul(drape)), abs(across).sqrt().mul(0.011), quilted).add(hanging).mul(isCloth));
    });
    return bumpNormal(relief.mul(smoothstep(finest, finest.mul(0.45), footprint)));
  })();

  mat.colorNode = Fn(() => {
    const fLook = readLook();
    const o = outfit(fLook);
    // This part's colours (A: top, trousers, shoe upper, skin, hair, bag; B: shirt, skin, sole, cuff or hat), picked
    // packed and unpacked once each. The details below branch on the person's outfit, the same for every fragment of
    // a character, so a branch not taken costs next to nothing.
    const fHead = isPartF(pId, PART.HEAD);
    const fSkin = max(isPartF(pId, PART.HAND), fHead);
    const fHair = step(abs(pId.sub(PART.HAIR + 0.5)), 0.75);
    const fShoe = isPartF(pId, PART.SHOE);
    const fLeg = isPartF(pId, PART.LEG);
    const fArm = isPartF(pId, PART.ARM);
    const skirtPacked = select(isPartF(pId, PART.SKIRT).mul(fLook.flag(FLAG.LOWER)).greaterThan(0.5), fLook.legs, fLook.top);
    const colA = unpackColor(select(fHair.greaterThan(0.5), fLook.hair, select(fSkin.greaterThan(0.5), fLook.skin,
      select(fShoe.greaterThan(0.5), fLook.upper, select(fLeg.greaterThan(0.5), fLook.legs,
        select(pId.greaterThan(PART.BRIM + 0.5), fLook.bag, select(pId.greaterThan(PART.COLLAR + 0.5), fLook.hatCol, skirtPacked))))))).toVar();
    const cuffPacked = select(o.isTee.greaterThan(0.5), fLook.skin, select(o.isTailored.greaterThan(0.5), fLook.shirt, fLook.top));
    const plainCuff = fArm.mul(float(1.0).sub(max(o.isTee, o.isTailored)));
    const colB = unpackColor(select(fHair.greaterThan(0.5), fLook.hatCol, select(fHead.greaterThan(0.5), fLook.hair,
      select(fArm.greaterThan(0.5), cuffPacked, select(fShoe.greaterThan(0.5), fLook.sole,
        select(fLeg.greaterThan(0.5), fLook.skin, fLook.shirt)))))).mul(mix(1.0, 0.8, plainCuff)).toVar();
    const fwY = max(fwidth(q.y), 0.0004).toVar();
    const az = azimuth.toVar();
    const hemY = fLook.hemY;
    // Fine stitching & weave fade out once they are smaller than a pixel
    const fine = smoothstep(0.004, 0.0015, fwY).toVar();
    const outCol = vec3(colA).toVar();
    // What shows down the front of a jacket worn open: a strip narrowest at the chest
    const openHalf = float(0.028).add(abs(q.y.sub(1.32)).mul(0.13)).add(smoothstep(0.95, 0.8, q.y).mul(0.02));
    const openEdge = abs(q.x.add(0.006)).sub(openHalf);
    const isOpen = fLook.flag(FLAG.OPEN);
    const strapped = max(fLook.flag(FLAG.BACKPACK), fLook.flag(FLAG.TOTE)).greaterThan(0.5);
    const strap = smoothstep(0.0035, 0.001, abs(abs(q.x).sub(smoothstep(1.32, 1.12, q.y).mul(0.05).add(0.11))).sub(0.015)).mul(step(1.13, q.y)).mul(fLook.flag(FLAG.BACKPACK))
      .add(smoothstep(0.0035, 0.001, abs(q.x.add(q.y.sub(1.2).mul(-0.42)).add(0.02)).sub(0.014)).mul(fLook.flag(FLAG.TOTE)));

    If(pId.lessThan(0.5), () => {
      // Torso: the top's cut (lapels & shirt with a tie, zip & collar band, crew necks & ribbed hems, stripes or a
      // print), the neck above it and the trousers below the hem (belt when tucked in, back pockets on jeans)
      const chestFront = smoothstep(0.035, 0.075, q.z);
      const topCol = vec3(colA).toVar();
      const neckLine = float(1.51).toVar();
      const collarTop = float(1.51).toVar();
      const shirtCollar = float(0.0).toVar();
      If(o.isTailored.greaterThan(0.5), () => {
        const opening = q.y.sub(1.33).mul(0.42);
        const vEdge = abs(q.x).sub(opening);
        const shirtV = smoothstep(1.33, 1.35, q.y).mul(smoothstep(0.004, 0.0, vEdge)).mul(chestFront);
        const lapel = smoothstep(0.024, 0.009, abs(vEdge)).mul(smoothstep(1.32, 1.37, q.y)).mul(chestFront).mul(float(1.0).sub(shirtV));
        const collarEdge = smoothstep(0.003, 0.0008, abs(vEdge.add(0.013))).mul(step(1.43, q.y));
        const tieHalf = mix(0.0105, 0.022, smoothstep(1.46, 1.36, q.y));
        const tie = smoothstep(0.0012, -0.0006, abs(q.x).sub(tieHalf)).mul(o.hasTie).mul(step(q.y, 1.478));
        const buttonY = abs(abs(q.y.sub(1.282)).sub(0.04));
        const buttons = smoothstep(0.0065, 0.0045, length(vec2(q.x, buttonY))).mul(step(q.y, 1.33)).mul(chestFront);
        topCol.assign(topCol.mul(float(1.0).sub(lapel.mul(0.25)).sub(buttons.mul(0.55))));
        const shirt = mix(colB.mul(float(1.0).sub(collarEdge.mul(0.3))), unpackColor(fLook.accent).mul(mix(1.0, 0.82, step(1.448, q.y))), tie);
        topCol.assign(mix(topCol, shirt, shirtV));
        // The shirt's collar stands up around the neck
        neckLine.assign(1.495);
        collarTop.assign(1.53);
        shirtCollar.assign(smoothstep(1.495, 1.499, q.y).mul(smoothstep(0.079, 0.074, abs(q.x))));
      })
        .ElseIf(o.isZip.greaterThan(0.5), () => {
          const zip = smoothstep(0.006, 0.0025, abs(q.x)).mul(chestFront);
          topCol.assign(topCol.mul(float(1.0).sub(zip.mul(0.4))));
        })
        .Else(() => {
          // Crew necks: a ribbed band round the neckline, ribbed hems on sweaters, stripes or a print on T-shirts
          neckLine.assign(float(1.503).sub(smoothstep(-0.03, 0.05, q.z).mul(0.024)));
          collarTop.assign(neckLine);
          const crewRib = smoothstep(neckLine.sub(0.016), neckLine.sub(0.012), q.y);
          topCol.assign(topCol.mul(float(1.0).sub(crewRib.mul(0.14))));
          If(o.isHoodie.greaterThan(0.5), () => {
            // A pouch pocket & drawstrings
            const pouch = max(abs(q.x).sub(mix(0.075, 0.115, smoothstep(1.13, 1.05, q.y))), abs(q.y.sub(1.06)).sub(0.075));
            const cord = smoothstep(0.003, 0.0015, abs(abs(q.x).sub(0.028))).mul(step(1.36, q.y));
            topCol.assign(topCol.mul(float(1.0).sub(smoothstep(0.004, 0.001, abs(pouch)).mul(chestFront).mul(0.3))));
            topCol.assign(mix(topCol, color(0xc9c5bb), cord.mul(chestFront).mul(0.7)));
          })
            .ElseIf(o.hasStripes.greaterThan(0.5), () => {
              const stripe = smoothstep(0.45, 0.55, fract(q.y.mul(15.0))).mul(step(q.y, 1.44));
              topCol.assign(mix(topCol, unpackColor(fLook.accent), stripe.mul(0.92)));
            })
            .ElseIf(o.hasPrint.greaterThan(0.5), () => {
              const print = smoothstep(0.003, 0.0, max(abs(q.x).sub(0.06), abs(q.y.sub(1.31)).sub(0.045))).mul(chestFront);
              const ink = mix(float(0.55), smoothstep(0.3, 0.7, wave(q.x.mul(25.0)).mul(wave(q.y.mul(21.0))).mul(1.6)), fine);
              topCol.assign(mix(topCol, unpackColor(fLook.accent).mul(ink.mul(0.35).add(0.75)), print));
            });
        });
      // What is worn under an open jacket, and the straps of a bag
      If(isOpen.greaterThan(0.5).and(q.z.greaterThan(0.035)), () => {
        topCol.assign(mix(topCol, colB.mul(mix(0.55, 1.0, smoothstep(0.0, -0.016, openEdge))), smoothstep(0.002, -0.002, openEdge).mul(chestFront)));
      });
      If(strapped, () => {
        topCol.assign(mix(topCol, unpackColor(fLook.bag).mul(0.8), strap.mul(step(q.y, 1.5))));
      });
      outCol.assign(topCol);

      // Below the hem: trousers, with a belt under a tucked-in T-shirt and stitched back pockets on jeans
      If(q.y.lessThan(hemY.add(0.005)), () => {
        const trousers = unpackColor(fLook.legs).toVar();
        const fly = smoothstep(0.003, 0.001, abs(q.x.sub(0.012))).mul(smoothstep(0.05, 0.08, q.z)).mul(step(0.87, q.y)).mul(step(q.y, 0.965));
        trousers.assign(trousers.mul(float(1.0).sub(fly.mul(0.25))));
        If(o.isJeans.greaterThan(0.5), () => {
          const pocketEdge = max(abs(abs(q.x).sub(0.08)).sub(0.045), abs(q.y.sub(0.912)).sub(0.042));
          const pocket = smoothstep(0.0028, 0.0008, abs(pocketEdge)).mul(smoothstep(-0.03, -0.06, q.z));
          trousers.assign(trousers.mul(float(1.0).sub(pocket.mul(0.3))));
        });
        If(hemY.greaterThan(0.97), () => {
          const belt = smoothstep(hemY.sub(0.036), hemY.sub(0.032), q.y);
          const buckle = smoothstep(0.02, 0.016, abs(q.x)).mul(smoothstep(0.04, 0.07, q.z)).mul(belt);
          trousers.assign(mix(mix(trousers, color(0x2a1d15), belt), color(0x8f8a80), buckle));
        });
        outCol.assign(mix(trousers, topCol, smoothstep(hemY.sub(0.004), hemY.add(0.004), q.y)));
      });
      // The neck above the collar
      If(q.y.greaterThan(neckLine.sub(0.005)), () => {
        const neck = smoothstep(collarTop.sub(0.004), collarTop.add(0.004), q.y);
        outCol.assign(mix(mix(outCol, colB.mul(0.96), shirtCollar), unpackColor(fLook.skin), neck));
      });
    })
      .ElseIf(pId.greaterThan(7.5), () => {
        If(pId.lessThan(8.5), () => {
          // Skirts of tops & coats, open over the trousers if the jacket is; ribbed hems on sweaters & hoodies
          const isTop = float(1.0).sub(fLook.flag(FLAG.LOWER)).toVar();
          const front = smoothstep(0.02, 0.05, q.z).mul(isTop).toVar();
          If(max(o.isKnit, o.isHoodie).greaterThan(0.5).and(along.greaterThan(0.62)), () => {
            const ribLines = mix(float(0.5), wave(az.mul(24.0)), fine);
            outCol.assign(colA.mul(float(1.0).sub(smoothstep(0.62, 0.65, along).mul(isTop).mul(ribLines.mul(0.12).add(0.08)))));
          });
          If(o.hasStripes.greaterThan(0.5), () => {
            const stripe = smoothstep(0.45, 0.55, fract(q.y.mul(15.0))).mul(isTop);
            outCol.assign(mix(outCol, unpackColor(fLook.accent), stripe.mul(0.92)));
          });
          If(strapped, () => {
            outCol.assign(mix(outCol, unpackColor(fLook.bag).mul(0.8), strap.mul(isTop)));
          });
          If(front.greaterThan(0.0), () => {
            If(max(o.isTailored, isOpen).greaterThan(0.5), () => {
              const inside = mix(unpackColor(fLook.legs), colB, step(0.985, q.y)).mul(mix(0.45, 0.9, smoothstep(0.0, -0.02, openEdge)));
              const under = mix(colA.mul(0.55), inside, max(isOpen, step(q.y, 0.86)));
              const cutaway = abs(q.x).sub(float(0.975).sub(q.y).mul(0.32));
              const gap = mix(mix(cutaway, abs(q.x.sub(0.012)).sub(max(float(0.86).sub(q.y).mul(0.16), 0.0015)), step(0.3, fLook.hang)), openEdge, isOpen).toVar();
              outCol.assign(mix(outCol, under, smoothstep(0.002, -0.002, gap).mul(front)));
            }).Else(() => {
              outCol.assign(outCol.mul(float(1.0).sub(smoothstep(0.004, 0.0015, abs(q.x)).mul(front).mul(o.isZip).mul(0.4))));
            });
          });
          outCol.assign(outCol.mul(mix(1.0, 0.5, smoothstep(0.965, 0.985, along))));
        }).ElseIf(pId.lessThan(9.5), () => {
          outCol.assign(colA.mul(mix(0.5, 0.97, smoothstep(0.25, 0.42, along))));
        }).ElseIf(pId.lessThan(11.5), () => {
          // A bag: its lid's zip, a front pocket & a darker base
          const behind = step(PART.BRIM + 0.5, pId);
          const isTote = fLook.flag(FLAG.TOTE);
          const zip = smoothstep(0.005, 0.002, abs(abs(q.y.sub(1.29)).sub(0.1))).mul(float(1.0).sub(isTote));
          const mouth = smoothstep(1.0, 1.005, q.y).mul(isTote);
          outCol.assign(colA.mul(float(1.0).sub(zip.mul(0.45).add(mouth.mul(0.5)).mul(behind))));
        }).Else(() => {
          // A phone (its screen on the palm's far side) or a paper cup in its sleeve, with a lid
          const cupCol = mix(color(0xe9e4da), color(0x8a6544), step(abs(along.sub(0.5)), 0.22)).mul(mix(1.0, 0.2, smoothstep(0.82, 0.84, along)));
          outCol.assign(mix(color(0x14161a), cupCol, fLook.flag(FLAG.CUP)));
        });
      })
      .ElseIf(pId.lessThan(1.5), () => {
        // Trouser legs: front crease on trousers, faded fronts & an outer seam on jeans, folds at the knees and where
        // the hems break over the shoes; shorts end above bare calves and socks
        const front = smoothstep(0.0, 0.04, gz);
        const legCol = colA.toVar();
        If(o.isJeans.greaterThan(0.5), () => {
          const fade = front.mul(smoothstep(0.55, 0.7, q.y).mul(smoothstep(0.9, 0.76, q.y)).add(smoothstep(0.06, 0.0, abs(q.y.sub(0.49))).mul(0.6)));
          const seam = smoothstep(0.003, 0.001, abs(gz)).mul(step(0.0, gx.mul(limbSide))).mul(fine);
          legCol.assign(legCol.mul(fade.mul(0.22).add(1.0)));
          legCol.assign(mix(legCol, legCol.mul(color(0xd8a868)).mul(1.6), seam.mul(0.5)));
        }).Else(() => {
          const crease = smoothstep(0.004, 0.0, abs(abs(q.x).sub(HIP_X))).mul(step(0.0, q.z));
          legCol.assign(legCol.mul(float(1.0).sub(crease.mul(0.08))));
        });
        const kneeFolds = smoothstep(0.0, -0.03, gz).mul(smoothstep(0.05, 0.0, abs(q.y.sub(0.5)))).mul(wave(q.y.mul(41.0)));
        legCol.assign(legCol.mul(float(1.0).sub(kneeFolds.mul(0.1))));
        If(o.bareLegs.greaterThan(0.5), () => {
          const bareBelow = fLook.bareBelow;
          const bare = smoothstep(bareBelow.add(0.003), bareBelow.sub(0.003), q.y);
          const hemBand = smoothstep(bareBelow, bareBelow.add(0.004), q.y).mul(smoothstep(bareBelow.add(0.022), bareBelow.add(0.018), q.y));
          const sock = smoothstep(0.152, 0.146, q.y);
          const knee = smoothstep(0.035, 0.0, abs(q.y.sub(0.5))).mul(front);
          const bareCol = mix(colB.mul(float(1.0).sub(knee.mul(0.08))), fLook.sockCol, sock);
          outCol.assign(mix(legCol.mul(float(1.0).sub(hemBand.mul(0.18))), bareCol, bare));
        }).Else(() => {
          const breakFolds = smoothstep(0.26, 0.2, q.y).mul(wave(q.y.mul(27.0).add(gx.mul(9.5))));
          outCol.assign(legCol.mul(float(1.0).sub(breakFolds.mul(0.09))));
        });
      })
      .ElseIf(pId.lessThan(2.5), () => {
        // Shoes: sneakers or leather, soles, laces over the instep
        const isSneaker = fLook.sneaker;
        const sole = smoothstep(0.024, 0.016, q.y);
        const laces = smoothstep(0.6, 0.75, fract(q.z.mul(80.0)))
          .mul(step(abs(abs(q.x).sub(HIP_X)), 0.016))
          .mul(step(0.0, q.z))
          .mul(step(q.z, 0.09))
          .mul(step(0.075, q.y))
          .mul(isSneaker);
        outCol.assign(mix(mix(colA, colB, sole), color(0xb8b4aa), laces.mul(0.6)));
      })
      .ElseIf(pId.lessThan(3.5), () => {
        // Sleeves: the cuff (shirt cuff, ribbed cuff or bare forearm out of a T-shirt's hem), folds inside the elbow
        const cuffStart = fLook.cuffStart;
        const cuff = smoothstep(cuffStart, cuffStart.add(0.015), along);
        const teeHem = smoothstep(cuffStart.sub(0.03), cuffStart.sub(0.025), along).mul(float(1.0).sub(cuff)).mul(o.isTee);
        const ribCuff = smoothstep(0.86, 0.87, along).mul(max(o.isKnit, o.isHoodie));
        const elbow = smoothstep(0.0, 0.03, gz).mul(smoothstep(0.08, 0.0, abs(along.sub(0.56))));
        const folds = elbow.mul(wave(along.mul(24.0))).mul(float(1.0).sub(o.isTee));
        const sleeve = colA.mul(float(1.0).sub(teeHem.mul(0.16)).sub(ribCuff.mul(0.12)).sub(folds.mul(0.12)));
        outCol.assign(mix(sleeve, colB, cuff));
      })
      .ElseIf(pId.greaterThan(5.5), () => {
        // Hair: strands combed back from the hairline (and down the long hair), clumps catching the light
        const isLong = step(PART.LONG_HAIR - 0.5, pId);
        const lock = az.mul(9.0).add(wave(az.mul(1.4)).mul(0.6)).add(q.y.mul(mix(6.0, 2.0, isLong)));
        const strands = wave(lock).mul(0.6).add(wave(lock.mul(3.7)).mul(0.4)).mul(2.0).sub(1.0);
        const clumps = wave(az.mul(2.1).add(q.y.mul(5.6))).mul(2.0).sub(1.0);
        const hairShade = mix(float(0.0), strands, fine).mul(0.11).add(clumps.mul(0.08)).add(0.95);
        // thinning into the skin at the hairline
        const thin = smoothstep(0.86, 1.0, along.add(strands.mul(0.05))).mul(float(1.0).sub(isLong)).mul(0.55);
        const hairCol = mix(colA.mul(hairShade), unpackColor(fLook.skin), thin);
        outCol.assign(hairCol);
        // A hat over it: a knitted beanie with its rolled edge, or a cap's panels
        const edge = hatEdge(q);
        If(fLook.hat.greaterThan(0.5).and(pId.lessThan(PART.LONG_HAIR - 0.5)).and(q.y.greaterThan(edge)), () => {
          const isBeanie = fLook.flag(FLAG.BEANIE);
          const roll = smoothstep(edge.add(0.034), edge.add(0.03), q.y).mul(isBeanie);
          const knit = mix(float(0.5), wave(az.mul(22.0)), fine).mul(isBeanie).mul(0.22);
          outCol.assign(colB.mul(float(1.0).sub(knit).sub(roll.mul(0.12)).sub(smoothstep(edge.add(0.006), edge, q.y).mul(0.3))));
        });
      })
      .ElseIf(pId.greaterThan(4.5), () => {
        // Head: on the face eyes (whites, irises & lash lines in their sockets), brows, nostrils, lips,
        // a flush on the cheeks, stubble or a beard & sunglasses; ears & sideburns on the sides
        const skinCol = colA.toVar();
        const beardCol = colB.mul(0.85);
        If(q.z.greaterThan(0.035), () => {
          const front = smoothstep(0.05, 0.075, q.z);
          const ex = abs(q.x).sub(0.031);
          const ey = q.y.sub(1.627);
          const eyeR = length(vec2(ex.div(0.0125), ey.add(ex.mul(ex).mul(5.0)).div(0.0046)));
          const eyeOpen = smoothstep(1.0, 0.82, eyeR).mul(front);
          const iris = smoothstep(0.0061, 0.005, length(vec2(ex.add(0.001), ey.sub(0.0004)))).mul(eyeOpen);
          const lash = smoothstep(1.4, 1.02, eyeR).mul(float(1.0).sub(eyeOpen)).mul(smoothstep(-0.002, 0.0015, ey)).mul(front);
          const bx = ex.add(0.002).div(0.018);
          const browY = float(1.6445).add(float(0.0022).mul(float(1.0).sub(bx.mul(bx))));
          const brow = smoothstep(mix(0.0034, 0.0022, o.female), mix(0.0012, 0.0008, o.female), abs(q.y.sub(browY)))
            .mul(smoothstep(0.021, 0.015, abs(ex.add(0.002))))
            .mul(front);
          const nostril = smoothstep(0.0042, 0.0022, length(vec2(abs(q.x).sub(0.0085), q.y.sub(1.5865).mul(1.4)))).mul(front);
          const mx = abs(q.x).div(0.0215);
          const curve = max(float(1.0).sub(mx.mul(mx)), 0.2);
          const dy = q.y.sub(1.549);
          const below = float(1.549).sub(q.y);
          const upperLip = smoothstep(0.0, 0.001, dy).mul(smoothstep(0.006, 0.004, dy.div(curve)));
          const lowerLip = smoothstep(0.0, 0.001, below).mul(smoothstep(0.008, 0.0055, below.div(curve)));
          const lips = max(upperLip.mul(0.9), lowerLip).mul(smoothstep(1.0, 0.8, mx)).mul(front);
          const mouthLine = smoothstep(0.0013, 0.0003, abs(dy)).mul(smoothstep(1.0, 0.85, mx)).mul(front);
          const cheek = smoothstep(0.024, 0.0, length(vec2(abs(q.x).sub(0.047), q.y.sub(1.586))));
          skinCol.assign(skinCol.mul(mix(vec3(1.0), vec3(1.08, 0.9, 0.88), cheek.mul(0.6))));
          skinCol.assign(mix(skinCol, skinCol.mul(vec3(0.92, 0.62, 0.6)), lips.mul(mix(0.65, 0.9, o.female))));
          skinCol.assign(skinCol.mul(float(1.0).sub(nostril.mul(0.38)).sub(mouthLine.mul(0.45))));
          // Stubble or a full beard over the jaw, chin & upper lip
          If(o.beard.greaterThan(0.5), () => {
            const jaw = smoothstep(1.594, 1.575, q.y).mul(float(1.0).sub(lips));
            const moustache = smoothstep(1.553, 1.556, q.y).mul(smoothstep(1.57, 1.566, q.y)).mul(smoothstep(0.026, 0.02, abs(q.x))).mul(front);
            const grain = mix(float(0.5), wave(az.mul(14.0).add(q.y.mul(22.0))), fine);
            const amount = max(jaw, moustache).mul(float(1.0).sub(eyeOpen)).mul(mix(float(0.3), grain.mul(0.12).add(0.86), step(1.5, o.beard)));
            skinCol.assign(mix(skinCol, beardCol, amount));
          });
          const eyes = mix(mix(skinCol, color(0xcfc6b9), eyeOpen.mul(0.62)), fLook.eyeCol, iris);
          skinCol.assign(mix(mix(eyes, color(0x1c1512), lash.mul(0.7)), colB.mul(0.55), brow.mul(0.85)));
          // Sunglasses: two dark lenses and a bridge
          If(o.glasses.greaterThan(0.5), () => {
            const lens = smoothstep(0.0015, 0.0, max(abs(ex.add(0.001)).sub(0.019), abs(ey.add(0.001)).sub(0.011))).mul(smoothstep(0.045, 0.065, q.z));
            const bridge = smoothstep(0.0022, 0.0012, abs(q.y.sub(1.632))).mul(step(abs(q.x), 0.014)).mul(front);
            skinCol.assign(mix(skinCol, color(0x0c0d0f), max(lens, bridge)));
          });
        }).Else(() => {
          const ear = smoothstep(0.075, 0.085, abs(q.x)).mul(smoothstep(0.04, 0.02, abs(q.y.sub(1.607))));
          skinCol.assign(skinCol.mul(mix(vec3(1.0), vec3(1.08, 0.9, 0.88), ear.mul(0.6))));
          // The beard up the jaw to the sideburns, the sunglasses' arms back to the ears
          If(o.beard.greaterThan(0.5), () => {
            const jaw = smoothstep(1.594, 1.575, q.y).mul(smoothstep(-0.035, -0.005, q.z));
            const sideburn = smoothstep(0.066, 0.074, abs(q.x)).mul(smoothstep(1.625, 1.615, q.y)).mul(smoothstep(-0.03, -0.012, q.z));
            skinCol.assign(mix(skinCol, beardCol, max(jaw, sideburn).mul(mix(0.3, 0.9, step(1.5, o.beard)))));
          });
          If(o.glasses.greaterThan(0.5), () => {
            const temple = smoothstep(0.0024, 0.0014, abs(q.y.sub(1.633))).mul(smoothstep(0.05, 0.06, abs(q.x))).mul(smoothstep(-0.05, -0.03, q.z));
            skinCol.assign(mix(skinCol, color(0x0c0d0f), temple));
          });
        });
        outCol.assign(skinCol);
      });

    // Cloth catches light at grazing angles (fibres standing off the surface); contact shading darkens the creases
    const cloth = float(1.0).sub(max(fSkin, fHair)).mul(step(pId, PART.COLLAR + 0.5));
    const grazing = float(1.0).sub(ndv);
    const sheen = grazing.mul(grazing).mul(grazing).mul(0.28).mul(cloth);
    // Light scattered under the skin comes back out redder than its surface: warm the face & hands a little, so cool
    // sky light doesn't leave them grey
    const warm = mix(vec3(1.0), vec3(1.07, 0.97, 0.9), fSkin);
    return outCol.mul(warm).mul(sheen.add(1.0)).mul(occlusion.mul(0.45).add(0.55));
  })();

  mat.aoNode = occlusion;
  // Cloth matte, skin a little glossier, hair in between, leather shoes polished
  const fragSkin = max(isPartF(pId, PART.HAND), isPartF(pId, PART.HEAD));
  const polished = max(isPartF(pId, PART.SHOE).mul(float(1.0).sub(personLook(pose, fBase).sneaker)), isPartF(pId, PART.PROP));
  mat.roughnessNode = mix(
    mix(mix(float(0.88), float(0.52), fragSkin), float(0.62), step(abs(pId.sub(PART.HAIR + 0.5)), 0.75)),
    float(0.4),
    polished
  );

  return mat;
}


// ============================================================================
// 4. CROWD: ONE INSTANCED, SKINNED DRAW PER LEVEL OF DETAIL
// ============================================================================
class PersonCrowd {
  /**
   * @param {number} maxCount - most people drawn at once
   * @param {{ closeDistance?: number, farDistance?: number, castShadow?: boolean }} options - up to closeDistance (m)
   *   people have all their detail, beyond farDistance they use the far LOD. An infinite farDistance keeps the close one
   */
  constructor(maxCount, { closeDistance = 5, farDistance = 34, castShadow = true } = {}) {
    this.closeDistance = closeDistance;
    this.farDistance = farDistance;
    this.updates = 0;
    const levels = Number.isFinite(farDistance) ? [2, 1, 0] : [2];
    this.lods = levels.map((detail) => {
      const pose = attributeArray(maxCount * STRIDE, 'vec4').toReadOnly();
      const mesh = new THREE.Mesh(buildPersonGeometry(detail), createPersonMaterial(pose, detail));
      mesh.name = ['PeopleFar', 'PeopleNear', 'PeopleClose'][detail];
      mesh.count = 1; // one (degenerate) person until warm-up finishes, so the pipelines compile up front
      mesh.frustumCulled = false;
      mesh.castShadow = Boolean(castShadow && detail > 0);
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      return { pose, mesh, count: 0, max: maxCount, hasZero: true };
    });
    this.meshes = this.lods.map((l) => l.mesh);
  }

  begin() {
    for (const l of this.lods) l.count = 0;
  }

  add(rig, distance = 0) {
    const l = this.lods[this.lods.length === 1 || distance <= this.closeDistance ? 0 : distance <= this.farDistance ? 1 : 2];
    if (l.count >= l.max) return;
    l.pose.value.array.set(rig.pose, l.count * STRIDE * 4);
    l.count++;
  }

  end() {
    const hideEmpty = ++this.updates > 2;
    for (const l of this.lods) {
      if (l.count === 0) {
        if (!hideEmpty) {
          if (!l.hasZero) {
            const attr = l.pose.value;
            attr.array.fill(0, 0, STRIDE * 4);
            attr.clearUpdateRanges();
            attr.addUpdateRange(0, STRIDE * 4);
            attr.needsUpdate = true;
            l.hasZero = true;
          }
          l.mesh.count = 1;
          l.mesh.visible = true;
        } else {
          l.mesh.count = 0;
          l.mesh.visible = false;
        }
        continue;
      }
      l.hasZero = false;
      l.mesh.count = l.count;
      l.mesh.visible = true;
      const attr = l.pose.value;
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, l.count * STRIDE * 4);
      attr.needsUpdate = true;
    }
  }
}

// ============================================================================
// 5. PERSON RIG: PLANTED FOOTSTEPS, TWO-BONE IK & A GAIT THAT FOLLOWS THE FEET
// ============================================================================
// Reference walk (% of the gait cycle from heel strike): the knee bends ~15-20 degrees taking the weight, straightens
// by mid-stance, bends ~40 degrees while the heel rises before toe-off at ~60% and peaks near 60 degrees early in the
// swing. The pelvis rides highest over the stance foot and lowest just after each heel strike, ~4 cm apart.
const GAIT = {
  dutyWalk: 0.6, // share of the gait cycle each foot spends on the ground (a walk always has a foot down)
  dutyRun: 0.35, // ...and jogging/running (both feet off the ground in flight)
  minCadence: 1.05, // gait cycles per second stepping on the spot or settling to rest
  startCadence: 0.74,
  turnRate: 3.4, // rad/s standing, turning on the spot...
  walkTurnRate: 7, // ...and walking (the body faces where it goes within a step)
  spread: 0.074, // each foot's distance from the line of travel
  toeOut: 0.08,
  heelStrike: -0.28, // foot pitch at heel strike (toes up) and toe-off (heel up)
  toeOffWalk: 0.72,
  toeOffRun: 0.98,
  heelRoll: 0.14, // share of the stance spent rolling onto the sole, and when the heel comes up
  heelOffWalk: 0.44,
  heelOffRun: 0.34,
  landLeadWalk: 0.36, // feet land this share of the stance's travel ahead of the hips
  landLeadRun: 0.35,
  bob: 0.025, // walking pelvis dip after each heel strike at a 0.72 m step (m, for a 1.75 m person)
  maxDrop: 0.12, // planted feet never pull the pelvis lower than this below standing height (the foot slips instead)
  armLag: 0.06, // s the arm swing trails the legs
  // Turning: quicker, shorter steps the sharper the turn; hurried steps when a planted foot is left out of reach;
  // feet stay on their own side of each other; a lean into the turn
  turnQuicken: 0.4,
  turnShorten: 0.45,
  footGap: 0.1, // closest the ankles pass side by side (m)
  maxBank: 0.1
};
// Standing: weight rests on one leg for a while (hips shifted over it and tilted up on its side, the other knee
// loose), then moves to the other or settles on both
const IDLE = { shift: 0.045, roll: 0.055, drop: 0.008, minHold: 3.5, maxHold: 11 };
// What the arms do instead of swinging, for the left [0] and the right [1]: how far the upper arm comes forward, out and
// turns inwards, how far the elbow bends, how far the forearm turns the palm up and how much of the swing still shows
const ACT = { NONE: 0, TEXT: 1, CUP: 2, POCKETS: 3, TALK: 4, LISTEN: 5 };
const ARM_POSE = {
  [ACT.TEXT]: [null, [0.09, 0.19, 0.59, 1.69, 1.15, 0.04]],
  [ACT.CUP]: [null, [-0.01, 0.18, 0.46, 1.7, 0, 0.12]],
  [ACT.POCKETS]: [[-0.4, 0.02, 0.82, 0.86, 0, 0.1], [-0.4, 0.02, 0.82, 0.86, 0, 0.1]],
  [ACT.TALK]: [[0.1, 0.17, 0.4, 1.35, 0.7, 0], [0.14, 0.17, 0.4, 1.45, 0.7, 0]],
  [ACT.LISTEN]: [[0, 0.1, 0.3, 0.3, 0, 0], [-0.24, 0.15, 1.07, 1.76, 0, 0]]
};
const HEEL = new THREE.Vector3(0, -ANKLE_H, -0.07); // heel contact, from the ankle
const TOE_JOINT = new THREE.Vector3(0, 0.02 - ANKLE_H, 0.135);

const wrap = (a) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const clampAbs = (x, m) => (x < -m ? -m : x > m ? m : x);
const smooth = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (dt, tau) => 1 - Math.exp(-dt / tau); // share of the way a first-order lag covers in dt
let _easeDt = -1;
let _e03 = 0, _e045 = 0, _e07 = 0, _e10 = 0, _e12 = 0, _e15 = 0, _e22 = 0, _e35 = 0;
function syncEase(dt) {
  if (dt === _easeDt) return;
  _easeDt = dt;
  _e03 = ease(dt, 0.03);
  _e045 = ease(dt, 0.045);
  _e07 = ease(dt, GAIT.armLag);
  _e10 = ease(dt, 0.1);
  _e12 = ease(dt, 0.12);
  _e15 = ease(dt, 0.15);
  _e22 = ease(dt, 0.22);
  _e35 = ease(dt, 0.35);
}
const smin = (a, b, k) => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};
// Highest a hip at (hx, hz) can be with a leg of length `reach` down to the ankle at (ax, ay, az)
const reachTop = (ax, ay, az, hx, hz, reach) => {
  const dx = ax - hx;
  const dz = az - hz;
  return ay + Math.sqrt(Math.max(0, reach * reach - (dx * dx + dz * dz)));
};

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qPelvis = new THREE.Quaternion();
const _qChest = new THREE.Quaternion();
const _qUpper = new THREE.Quaternion();
const _qRoot = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _pelvis = new THREE.Vector3();
const _chest = new THREE.Vector3();
const _shoulder = new THREE.Vector3();
const _hip = new THREE.Vector3();
const _knee = new THREE.Vector3();
const _ankle = new THREE.Vector3();
const _target = new THREE.Vector3();
const _pole = new THREE.Vector3();
const _bend = new THREE.Vector3();
const _front = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _bx = new THREE.Vector3();
const _by = new THREE.Vector3();
const _bz = new THREE.Vector3();
const _ux = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _rootPos = new THREE.Vector3();
const _ra = new THREE.Vector3();
const _rb = new THREE.Vector3();
const _rc = new THREE.Vector3();
const _rd = new THREE.Vector3();
const AX = new THREE.Vector3(1, 0, 0);
const AY = new THREE.Vector3(0, 1, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const qX = (out, a) => out.setFromAxisAngle(AX, a);
const qY = (out, a) => out.setFromAxisAngle(AY, a);
const qZ = (out, a) => out.setFromAxisAngle(AZ, a);

function makeFoot(side) {
  return {
    side,
    swing: false,
    // planted: ground point under the ankle (foot flat), heading
    px: 0, py: 0, pz: 0, yaw: 0,
    // current ankle, foot pitch (+ heel up), toe bend (relative), heading while swinging, ground contact 0..1,
    // stance progress (0 at the ends, 1 at mid-stance)
    ax: 0, ay: 0, az: 0, pitch: 0, toe: 0, swingYaw: 0, contact: 1, stance: 0,
    // swing progress, lift-off state (world + body-relative rx/ry/rz), landing target and the ankle at touchdown
    w: 0, w0: 0, lx: 0, ly: 0, lz: 0, rx: 0, ry: 0, rz: 0, lyaw: 0, lpitch: 0, ltoe: 0, lground: 0,
    tx: 0, ty: 0, tz: 0, tyaw: 0, ex: 0, ey: 0, ez: 0
  };
}

// Ankle of a foot standing at ground point (px, py, pz) heading `yaw`, pitched by `pitch` about `pivot` (heel or toe
// joint, from the ankle) for a person of scale s
function ankleAt(px, py, pz, yaw, pitch, pivot, s, out) {
  const pyl = pivot.y * s;
  const pzl = pivot.z * s;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const forward = pzl - pyl * sp - pzl * cp;
  return out.set(px + Math.sin(yaw) * forward, py + pyl + ANKLE_H * s - pyl * cp + pzl * sp, pz + Math.cos(yaw) * forward);
}

class PersonRig {
  /**
   * @param {object} o - seed (dresses them), scale (height / 1.75 m), female, girth (build, ~0.9-1.15),
   *   hair (0 short .. 0.5 voluminous .. 1 long), armSwing & stride (gait personality, ~1), extras (may wear a hat
   *   and carry a bag, a phone or a cup, and use their hands for more than swinging), slouch (rad, upper back forward) &
   *   hips (how much the pelvis moves, ~1)
   */
  constructor({ seed = 0, scale = 1, female = false, girth = 1, hair = 0.2, armSwing = 1, stride = 1, extras = false,
    slouch = 0, hips = 1 } = {}) {
    this.seed = seed;
    this.s = scale;
    this.female = female ? 1 : 0;
    this.girth = girth;
    this.armSwing = armSwing;
    this.stride = stride;
    this.slouch = slouch;
    this.hips = hips;
    this.bind = BIND[this.female];
    this.placed = false;
    this.x = 0;
    this.z = 0;
    this.yaw = 0;
    this.vx = 0;
    this.vz = 0;
    this.tvx = 0; // velocity as footsteps plan with it: it follows the path round corners at once
    this.tvz = 0;
    this.speed = 0;
    this.gait = 0; // how much of the walking motion shows (0 standing .. 1 walking)
    this.run = 0;
    this.sprint = 0;
    this.phase = 0; // gait cycle: the left heel strikes at 0, the right at 0.5
    this.pelvisY = 0;
    this.basePelvisY = 0;
    this.standY = 0; // pelvis height standing straight on the ground under the feet (eased)
    this.pelvisYaw = 0;
    this.pelvisRoll = 0;
    this.pelvisTilt = 0.035;
    this.sway = 0; // pelvis shift to the left of the line of travel
    this.spreadF = 0; // how far the left foot is ahead of the right (per metre of height)
    this.thighSplit = 0; // actual solved knee/ankle split driving contralateral arm & pelvis counter-rotation
    this.arm = 0; // smoothed contralateral arm drive
    this.yawRate = 0; // smoothed body turn rate (rad/s)
    this.back = 0; // backward motion blend (0 forward .. 1 backward)
    this.wasAirborne = false;
    this.airBlend = 0; // airborne jump blend (0 grounded .. 1 airborne)
    this.prevAir = 0;
    this.airVel = 0; // vertical velocity while airborne (m/s)
    this.airPelvisOff = 0; // pelvis height above jump base (m)
    this.jumpPrep = 0; // pre-takeoff crouch/backswing progress [0..1]
    this.jumpLead = 1; // +1 left leg leads jump, -1 right leg leads
    this.landDrop = 0; // spring-damped landing knee compression (m)
    this.landVel = 0;
    this.landRoll = 0; // forefoot-to-heel cushion roll on standing/walking landings
    this.headTurn = 0; // the head leads into turns
    this.bank = 0; // lean into the turn (rad, + to the right)
    this.lean = 0; // standing weight: +1 on the left leg .. -1 on the right
    this.leanTarget = 0;
    this.leanCount = 0;
    this.time = seed * 7.3;
    this.leanAt = this.time + IDLE.minHold * prand(seed + 0.5);
    // What the arms are busy with (ACT), how much of it shows, and when that may next change
    this.act = ACT.NONE;
    this.actNext = ACT.NONE;
    this.actBlend = 0;
    this.actAt = 0;
    this.actCount = 0;
    // Where the eyes rest: turned from the way the body faces, and down; they move on every few seconds
    this.gazeYaw = 0;
    this.gazePitch = 0;
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.gazeAt = 0;
    this.gazeCount = 0;
    // Set by the crowd: in a conversation, 1 while speaking & 0 while listening (-1: in none), and stood waiting
    this.talking = -1;
    this.waiting = false;
    this.posed = false; // lying or getting up, off the gait: the next walking update stands it afresh
    this.feet = [makeFoot(1), makeFoot(-1)];
    this.pose = new Float32Array(STRIDE * 4);
    const look = personAppearance(seed, this.female, hair, extras);
    this.extras = extras;
    this.pose.set(look, APPEARANCE * 4);
    // (the hair shell of those with long hair keeps a little volume over it)
    this.pose.set([BULK[look[10] % 8], this.female, girth, hair > 0.75 ? 0.25 : Math.min(1, hair * 2)], (STRIDE - 1) * 4);
    this.hasPhone = hasFlag(this.pose, FLAG.PHONE);
    this.hasCup = hasFlag(this.pose, FLAG.CUP);
    this.hasTote = hasFlag(this.pose, FLAG.TOTE);
    this.hasPockets = look[10] % 8 !== TOP.TEE && look[10] % 8 !== TOP.KNIT && !hasFlag(this.pose, FLAG.LOWER);
  }

  get legLength() {
    return (THIGH + SHIN) * this.s;
  }

  // Pelvis height standing straight over feet at ground height y
  standingHeight(y) {
    return y + ANKLE_H * this.s + this.legLength * 0.997 + (PELVIS_Y - HIP_Y) * this.s;
  }

  // Standing still at (x, z) facing yaw, feet side by side on the ground
  reset(x, z, yaw, ground, owner = null) {
    this.x = x;
    this.z = z;
    this.yaw = yaw;
    this.vx = this.vz = this.tvx = this.tvz = this.speed = 0;
    this.gait = this.run = this.sprint = this.sway = 0;
    this.wasAirborne = false;
    this.yawRate = this.back = this.airBlend = this.prevAir = this.airVel = this.airPelvisOff = this.jumpPrep = 0;
    this.landDrop = this.landVel = this.landRoll = 0;
    this.jumpLead = 1;
    this.pelvisYaw = this.pelvisRoll = this.spreadF = this.thighSplit = this.arm = this.headTurn = this.bank = this.lean = 0;
    this.pelvisTilt = 0.025;
    this.posed = false;
    this.phase = 0;
    for (const foot of this.feet) {
      this.restPoint(foot, x, z, yaw, _v);
      foot.px = _v.x;
      foot.pz = _v.z;
      foot.py = ground(owner, _v.x, _v.z);
      foot.yaw = foot.swingYaw = yaw + foot.side * GAIT.toeOut;
      foot.swing = false;
      foot.w = foot.w0 = foot.pitch = foot.toe = foot.stance = 0;
      foot.contact = 1;
      this.plant(foot, 0, HEEL);
      foot.rx = foot.ax - x;
      foot.ry = foot.ay - foot.py;
      foot.rz = foot.az - z;
    }
    this.pelvisY = this.basePelvisY = this.standY = this.standingHeight((this.feet[0].py + this.feet[1].py) * 0.5);
    this.placed = true;
    this.solve();
  }

  restPoint(foot, x, z, yaw, out) {
    const d = foot.side * GAIT.spread * this.s;
    return out.set(x + Math.cos(yaw) * d, 0, z - Math.sin(yaw) * d);
  }

  // Ankle of the planted foot, pitched by `pitch` about `pivot`
  plant(foot, pitch, pivot) {
    ankleAt(foot.px, foot.py, foot.pz, foot.yaw, pitch, pivot, this.s, _v);
    foot.ax = _v.x;
    foot.ay = _v.y;
    foot.az = _v.z;
    foot.pitch = pitch;
  }

  /**
   * Walk the body to ground position (x, z), turning towards `heading`. `ground(owner, x, z)` gives the walking
   * surface's height anywhere around. `air` lifts the body off the ground (jumps). Set `updatePose` false for hidden
   * pedestrians: their gait and planted feet still advance, while bone transforms wait until they are drawn.
   */
  update(dt, x, z, heading, ground, owner = null, air = 0, updatePose = true) {
    const dx = x - this.x;
    const dz = z - this.z;
    if (!this.placed || dx * dx + dz * dz > 9) {
      this.reset(x, z, heading, ground, owner);
      return;
    }
    dt = Math.min(Math.max(dt, 1e-4), 0.1);
    this.time += dt;
    if (this.posed) {
      this.reset(x, z, this.yaw, ground, owner);
      return;
    }

    syncEase(dt);
    // Body velocity (smoothed), heading and how much walking & running show; the body leans into turns
    const rvx = (x - this.x) / dt;
    const rvz = (z - this.z) / dt;
    this.vx += (rvx - this.vx) * _e10;
    this.vz += (rvz - this.vz) * _e10;
    this.tvx += (rvx - this.tvx) * _e03;
    this.tvz += (rvz - this.tvz) * _e03;
    this.x = x;
    this.z = z;
    const speed = (this.speed = Math.sqrt(this.vx * this.vx + this.vz * this.vz));
    const yawErr = wrap(heading - this.yaw);
    const yawStep = clampAbs(yawErr, lerp(GAIT.turnRate, GAIT.walkTurnRate, this.gait) * dt);
    this.yaw = wrap(this.yaw + yawStep);
    this.yawRate += ((yawStep / dt) - this.yawRate) * _e10;
    const headLead = 0.6 * wrap(heading - this.yaw) + 0.16 * this.yawRate;
    this.headTurn += (clampAbs(headLead, 0.75) - this.headTurn) * _e15;
    this.bank += (clampAbs(-0.55 * speed * this.yawRate / 9.81, GAIT.maxBank) - this.bank) * _e15;
    const fwdVel = this.vx * Math.sin(this.yaw) + this.vz * Math.cos(this.yaw);
    const backTarget = speed > 0.12 ? smooth(-0.08, -0.45, fwdVel / speed) : 0;
    this.back += (backTarget - this.back) * _e15;
    this.gait += (Math.min(1, speed / 0.9) - this.gait) * _e22;
    this.run += (smooth(2.0, 3.1, speed) - this.run) * _e22;
    this.sprint += (smooth(3.5, 8.2, speed) * this.run - this.sprint) * _e15;
    this.updateLean();
    if (this.extras) this.updateAttention(dt, air);

    const prepRaw = air < -1e-4 ? clamp01(-air) : 0;
    air = Math.max(0, air);
    const airborne = air > 0.005;
    if (airborne) {
      this.jumpPrep = 0;
      if (!this.wasAirborne) {
        this.wasAirborne = true;
        this.airVel = Math.max(air / dt, 4.8 * this.s);
        const gndY = ground(owner, x, z);
        const baseY = gndY + air;
        this.airPelvisOff = this.pelvisY - gndY - air * 0.25;
        const sinY = Math.sin(this.yaw);
        const cosY = Math.cos(this.yaw);
        const zl = (this.feet[0].ax - x) * sinY + (this.feet[0].az - z) * cosY + (this.feet[0].swing ? 0.06 * this.s : 0);
        const zr = (this.feet[1].ax - x) * sinY + (this.feet[1].az - z) * cosY + (this.feet[1].swing ? 0.06 * this.s : 0);
        this.jumpLead = zl >= zr ? 1 : -1;
        for (const foot of this.feet) {
          foot.rx = foot.ax - x;
          foot.rz = foot.az - z;
          foot.ry = foot.ay - baseY;
        }
      } else {
        this.airVel += (((air - this.prevAir) / dt) - this.airVel) * _e03;
      }
    } else if (this.wasAirborne) {
      this.wasAirborne = false;
      this.jumpPrep = 0;
      const fallSpeed = Math.max(1.2 * this.s, -this.airVel);
      const impact = clamp01(fallSpeed / (5.2 * this.s));
      const gndY = ground(owner, x, z);
      const standH = this.standingHeight(gndY);
      this.standY = standH;
      const contDrop = Math.max(0, standH - (gndY + this.airPelvisOff));
      this.landDrop = Math.max((0.03 + 0.016 * impact) * this.s, Math.min(0.085 * this.s, contDrop));
      this.basePelvisY = standH - lerp(0.004, 0.018, this.run) * this.s;
      this.pelvisY = this.basePelvisY - this.landDrop;
      this.landVel = lerp(3.15, 1.35, this.run) * impact * this.s;
      this.landRoll = (1 - 0.75 * this.run) * 0.3 * impact;
      this.airVel = 0;

      // Plant feet cleanly at touchdown: two-foot absorption when standing, lead-foot strike + trail swing when moving
      const sinY = Math.sin(this.yaw);
      const cosY = Math.cos(this.yaw);
      const zl = (this.feet[0].ax - x) * sinY + (this.feet[0].az - z) * cosY;
      const zr = (this.feet[1].ax - x) * sinY + (this.feet[1].az - z) * cosY;
      const leadIdx = zl >= zr ? 0 : 1;
      const leadFoot = this.feet[leadIdx];
      const trailFoot = this.feet[1 - leadIdx];
      leadFoot.swing = false;
      leadFoot.w0 = 0;
      leadFoot.px = leadFoot.ax;
      leadFoot.pz = leadFoot.az;
      leadFoot.py = ground(owner, leadFoot.px, leadFoot.pz);
      this.phase = speed > 0.25 ? (leadIdx * 0.5 + 0.04) % 1 : 0;
      const duty = lerp(GAIT.dutyWalk, lerp(GAIT.dutyRun, 0.225, this.sprint), this.run);
      const trailLp = (this.phase + (1 - leadIdx) * 0.5) % 1;
      if (speed > 0.25 && trailLp >= duty) {
        this.liftOff(trailFoot, x, z, (trailLp - duty) / (1 - duty));
        trailFoot.lground = ground(owner, trailFoot.ax, trailFoot.az);
        trailFoot.ly = trailFoot.lground + ANKLE_H * this.s;
      } else {
        trailFoot.swing = false;
        trailFoot.w0 = 0;
        trailFoot.px = trailFoot.ax;
        trailFoot.pz = trailFoot.az;
        trailFoot.py = ground(owner, trailFoot.px, trailFoot.pz);
      }
    } else {
      this.jumpPrep = prepRaw > 0 ? prepRaw : this.jumpPrep * (1 - _e045);
    }
    this.prevAir = air;
    this.airBlend += ((airborne ? 1 : 0) - this.airBlend) * (airborne ? _e045 : _e10);
    if (!airborne && (this.landDrop > 1e-4 || Math.abs(this.landVel) > 1e-4)) {
      const steps = dt > 0.025 ? 2 : 1;
      const h = dt / steps;
      for (let k = 0; k < steps; k++) {
        const springAcc = -210 * this.landDrop - 27 * this.landVel;
        this.landVel += springAcc * h;
        this.landDrop = Math.max(0, Math.min(0.16 * this.s, this.landDrop + this.landVel * h));
      }
      if (this.landDrop < 1e-4 && this.landVel <= 0) this.landDrop = this.landVel = 0;
    } else if (airborne) {
      this.landDrop *= 1 - _e10;
      this.landVel = 0;
    }
    this.landRoll *= 1 - _e045;

    if (airborne) this.updateAirborne(dt, x, z, ground, owner, air);
    else this.updateGait(dt, x, z, heading, yawErr, ground, owner);
    if (updatePose) this.solve();
  }

  // Airborne (jumping): continuous velocity-clocked launch push -> soaring apex tuck/leap -> downward landing reach
  updateAirborne(dt, x, z, ground, owner, air) {
    const s = this.s;
    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    const groundY = ground(owner, x, z);
    const baseY = groundY + air;

    const vyNorm = clampAbs(this.airVel / (5.2 * s), 1.25);
    // Linear-in-time arc progress: 0 at launch (+vy), 0.5 at apex (vy=0), 1.0 approaching touchdown (-vy)
    const prog = clamp01(0.5 - 0.5 * clampAbs(vyNorm, 1));
    const launchPush = (1 - smooth(0, 0.26, prog)) * smooth(0.15, 0.75, vyNorm);
    const reachPhase = smooth(0.5, 0.96, prog);
    const tuckBell = Math.sin(Math.PI * smooth(0.03, 0.97, prog)) * smooth(0.04 * s, 0.32 * s, air);

    const moveJump = smooth(0.3, 3.2, this.speed);
    const sprintJump = this.sprint;
    const fwdSign = 1 - 1.55 * this.back;
    const followXZ = ease(dt, 0.05);
    const followY = ease(dt, 0.04);
    const followPitch = launchPush > 0.25 ? ease(dt, 0.02) : followXZ;

    for (let i = 0; i < 2; i++) {
      const foot = this.feet[i];
      const footSign = i === 0 ? 1 : -1;
      const isLead = footSign * this.jumpLead > 0;
      const lat = foot.side * GAIT.spread * s;

      // Standing jump: crisp plantarflexed toe push-off -> athletic heel-back tuck -> forefoot landing reach
      const standZ = ((-0.115 + 0.028 * footSign) * tuckBell + 0.025 * reachPhase) * s;
      const standY = ANKLE_H * s + (-0.035 * launchPush + 0.215 * tuckBell + 0.012 * reachPhase) * s;
      const standPitch = 0.62 * launchPush + 0.26 * tuckBell + 0.3 * reachPhase;

      // Moving / running jump: open diagonal split-leap — rear leg extends on push-off, sweeps back through apex,
      // then cycles under the hip on descent while the lead leg drives its knee high then reaches out to land
      let moveZ, moveY, movePitch;
      if (isLead) {
        const driveZ = (0.16 + 0.06 * sprintJump) * (1 - 0.3 * launchPush) * (1 - 0.35 * reachPhase)
          + (0.27 + 0.07 * sprintJump) * reachPhase;
        moveZ = driveZ * fwdSign * s;
        moveY = ANKLE_H * s + (0.03 * launchPush + (0.24 + 0.06 * sprintJump) * tuckBell + 0.015 * reachPhase) * s;
        movePitch = 0.16 * launchPush + 0.1 * tuckBell + lerp(0.14, -0.1, sprintJump) * reachPhase;
      } else {
        const sweepBack = (0.34 + 0.13 * sprintJump) * (0.55 * launchPush + 0.9 * tuckBell);
        const cycleUnder = (0.13 + 0.04 * sprintJump) * reachPhase;
        moveZ = -(sweepBack * (1 - 0.65 * reachPhase) + cycleUnder) * fwdSign * s;
        moveY = ANKLE_H * s + (-0.04 * launchPush + (0.2 + 0.07 * sprintJump) * tuckBell + 0.065 * reachPhase) * s;
        movePitch = 0.68 * launchPush + 0.52 * tuckBell + 0.24 * reachPhase;
      }

      const localZ = lerp(standZ, moveZ, moveJump);
      const targetRx = cosY * lat + sinY * localZ;
      const targetRz = -sinY * lat + cosY * localZ;
      const targetRy = lerp(standY, moveY, moveJump);
      const targetPitch = lerp(standPitch, movePitch, moveJump);

      foot.swing = false;
      foot.rx += (targetRx - foot.rx) * followXZ;
      foot.rz += (targetRz - foot.rz) * followXZ;
      foot.ry += (targetRy - foot.ry) * followY;

      foot.ax = x + foot.rx;
      foot.az = z + foot.rz;
      const footGround = ground(owner, foot.ax, foot.az);
      foot.pitch += (targetPitch - foot.pitch) * followPitch;
      const soleDepth = (ANKLE_H * Math.cos(foot.pitch) + Math.max(0.208 * Math.sin(foot.pitch), -0.088 * Math.sin(foot.pitch))) * s;
      foot.ay = Math.max(footGround + soleDepth, baseY + foot.ry);
      foot.px = foot.ax;
      foot.pz = foot.az;
      foot.py = footGround;
      foot.yaw = foot.swingYaw = this.yaw + foot.side * GAIT.toeOut;
      foot.toe *= 1 - followXZ;
      foot.contact = foot.stance = 0;
    }

    this.standY = this.standingHeight(groundY);
    const standOff = this.standingHeight(0);
    const targetPelvisOff = standOff + (0.01 * launchPush - (0.036 + 0.016 * moveJump) * tuckBell - 0.028 * reachPhase) * s;
    this.airPelvisOff += (targetPelvisOff - this.airPelvisOff) * followY;
    this.basePelvisY = this.standY;
    this.pelvisY = baseY + this.airPelvisOff;

    const targetTilt = 0.025 + (-0.025 * launchPush + (0.035 + 0.095 * moveJump) * tuckBell + 0.045 * reachPhase) * fwdSign;
    this.pelvisTilt += (targetTilt - this.pelvisTilt) * _e12;
    this.pelvisRoll *= 1 - _e15;
    this.pelvisYaw += (clampAbs(-0.11 * moveJump * this.jumpLead * tuckBell, 0.13) - this.pelvisYaw) * _e12;
    this.sway *= 1 - _e12;
  }

  // Standing weight shifts from leg to leg every few seconds (deterministic per person)
  updateLean() {
    if (this.time >= this.leanAt) {
      const n = ++this.leanCount;
      const r = prand(this.seed * 3.71 + n * 1.13);
      const side = this.leanTarget ? -Math.sign(this.leanTarget) : r < 0.5 ? 1 : -1;
      this.leanTarget = r < 0.18 ? 0 : side * (0.55 + 0.45 * prand(this.seed * 5.3 + n * 2.71));
      this.leanAt = this.time + lerp(IDLE.minHold, IDLE.maxHold, prand(this.seed * 1.9 + n * 0.77));
    }
    this.lean += (this.leanTarget * (1 - this.gait) - this.lean) * _e35;
  }

  // What people do with their hands & eyes as they walk or stand about (deterministic per person, but for conversations)
  updateAttention(dt, air) {
    const idle = 1 - this.gait;
    if (this.time >= this.actAt) {
      const n = ++this.actCount;
      const r = prand(this.seed * 2.33 + n * 1.71);
      let next = ACT.NONE;
      if (this.hasCup) next = ACT.CUP;
      else if (this.hasPhone) next = r < (this.waiting || idle > 0.5 ? 0.8 : 0.42) ? ACT.TEXT : ACT.NONE;
      else if (this.hasPockets && r > (idle > 0.5 ? 0.55 : 0.76)) next = ACT.POCKETS;
      this.actNext = next;
      this.actAt = this.time + 6 + 14 * prand(this.seed * 1.37 + n * 2.9);
    }
    let wanted = this.actNext;
    if (this.talking >= 0) wanted = this.hasCup ? ACT.CUP : this.talking > 0.5 ? ACT.TALK : this.hasPockets && this.actNext === ACT.POCKETS ? ACT.POCKETS : ACT.LISTEN;
    // one pose gives way before the next one shows; hands are free to run, jump or fall
    const free = this.run > 0.15 || air !== 0 || this.airBlend > 0.05;
    if (this.act !== wanted && this.actBlend < 0.06) this.act = wanted;
    const target = !free && this.act === wanted && this.act !== ACT.NONE ? 1 : 0;
    this.actBlend += (target - this.actBlend) * _e22;

    if (this.time >= this.gazeAt) {
      const n = ++this.gazeCount;
      const r = prand(this.seed * 4.19 + n * 0.83);
      const side = 2 * prand(this.seed * 2.71 + n * 1.93) - 1;
      // mostly ahead, now and then at something to the side; waiting, up & down the street
      const reach = this.waiting ? 0.95 : lerp(0.34, 0.65, idle);
      this.gazeYaw = r < 0.42 ? side * 0.08 : side * reach;
      this.gazePitch = 0.03 + 0.13 * prand(this.seed * 1.13 + n * 3.1) * (r < 0.7 ? 1 : -0.5);
      this.gazeAt = this.time + (r < 0.42 ? 1.6 : 0.7) + 2.4 * prand(this.seed * 0.57 + n * 1.31);
    }
    let yaw = this.gazeYaw;
    let pitch = this.gazePitch;
    if (this.talking >= 0) {
      // eyes on the other one, with nods while listening
      yaw *= this.talking > 0.5 ? 0.45 : 0.12;
      pitch = 0.03 + (this.talking > 0.5 ? 0.04 * Math.sin(this.time * 4.1 + this.seed) : 0.07 * Math.max(0, Math.sin(this.time * 7)) * Math.max(0, Math.sin(this.time * 0.9 + this.seed)));
    } else if (this.act === ACT.TEXT) {
      // on the screen, but for a glance up at the way ahead
      const up = prand(this.seed * 3.3 + this.gazeCount) < 0.25 ? 0.75 : 0;
      yaw = lerp(-0.12, yaw * 0.5, up);
      pitch = lerp(0.46, 0.08, up);
    }
    this.lookYaw += (yaw - this.lookYaw) * _e15;
    this.lookPitch += (pitch - this.lookPitch) * _e15;
  }

  updateGait(dt, x, z, heading, yawErr, ground, owner) {
    const s = this.s;
    const g = this.gait;
    const run = this.run;
    const sprint = this.sprint;
    const speed = this.speed;
    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    const duty = lerp(GAIT.dutyWalk, lerp(GAIT.dutyRun, 0.225, sprint), run);
    const turnSignal = Math.max(Math.abs(yawErr), Math.abs(this.yawRate) * 0.35);
    const turning = smooth(0.15, 1.2, turnSignal); // how sharp a turn the body is making
    const settleSq = (0.07 * s) * (0.07 * s);

    // Cadence: the walking gait cycle shortens with speed (step length ~0.68 m at 1.45 m/s); running scales from
    // ~1.45 Hz jogging to ~2.1 Hz sprinting so ground contact sweep stays matched to leg length while flight lengthens.
    let f = 0;
    if (speed > 0.08) {
      const walkF = Math.pow(speed, 0.48) / (1.12 * s * this.stride);
      const runF = (1.42 + 0.12 * Math.max(0, speed - 2.4)) / Math.sqrt(s);
      const turnQ = GAIT.turnQuicken * (1 - 0.65 * run);
      f = Math.max(GAIT.startCadence, lerp(walkF, runF, run)) * (1 + turnQ * turning);
    } else {
      let unsettled = false;
      let anySwing = false;
      const stopSettleSq = (0.12 * s) * (0.12 * s);
      for (const foot of this.feet) {
        this.restPoint(foot, x, z, this.yaw, _v);
        const fdx = foot.px - _v.x;
        const fdz = foot.pz - _v.z;
        const tolSq = this.gait > 0.05 ? stopSettleSq : settleSq;
        if (foot.swing) anySwing = true;
        if (foot.swing
          || fdx * fdx + fdz * fdz > tolSq
          || Math.abs(wrap(foot.yaw - this.yaw - foot.side * GAIT.toeOut)) > 0.25) unsettled = true;
      }
      if (unsettled) f = anySwing ? GAIT.minCadence * 1.25 : GAIT.minCadence;
    }
    // turning on the spot in quick steps of ~45-60 degrees
    if (Math.abs(yawErr) > 0.12 || Math.abs(this.yawRate) > 0.35) {
      f = Math.max(f, GAIT.minCadence * (1 + 0.6 * turning));
    }
    // Only hurry cadence when a planted foot is genuinely stranded sideways or far out of reach round a corner
    const reach = this.legLength * 0.997;
    if (f > 0 && run < 0.5) {
      for (const foot of this.feet) {
        if (foot.swing) continue;
        const hx = x + cosY * foot.side * HIP_X * s;
        const hz = z - sinY * foot.side * HIP_X * s;
        const drop = this.standY - (reachTop(foot.ax, foot.ay, foot.az, hx, hz, reach) + (PELVIS_Y - HIP_Y) * s);
        f *= 1 + 1.5 * (1 - run * 2) * smooth(0.14 * s, 0.22 * s, drop);
      }
    }

    // Advance the cycle: feet lift off when their phase passes the duty factor, land when it wraps
    const prev = this.phase;
    this.phase = (this.phase + f * dt) % 1;
    const tSwing = f > 0 ? (1 - duty) / f : 0.4;
    const tStance = f > 0 ? duty / f : 0.6;
    const turningInPlace = Math.abs(yawErr) > 0.12 || Math.abs(this.yawRate) > 0.35;
    for (let i = 0; i < 2; i++) {
      const foot = this.feet[i];
      const other = this.feet[1 - i];
      const lp0 = (prev + i * 0.5) % 1;
      const lp = (this.phase + i * 0.5) % 1;
      if (f > 0 && foot.swing && lp < lp0) {
        this.touchDown(foot);
      } else if (f > 0 && !foot.swing && lp >= duty && lp >= lp0) {
        // When stopping, don't start an extra micro-step if this foot is already settled near rest
        let needLift = speed > 0.14 || turningInPlace || other.swing;
        if (!needLift) {
          this.restPoint(foot, x, z, this.yaw, _v);
          const fdx = foot.px - _v.x;
          const fdz = foot.pz - _v.z;
          const stopSettleSq = (0.15 * s) * (0.15 * s);
          needLift = fdx * fdx + fdz * fdz > stopSettleSq
            || Math.abs(wrap(foot.yaw - this.yaw - foot.side * GAIT.toeOut)) > 0.25;
        }
        if (needLift) this.liftOff(foot, x, z, 0);
      }
      if (foot.swing) this.swingFoot(foot, other, clamp01((lp - duty) / (1 - duty)), tSwing, tStance, x, z, heading, turning, ground, owner);
      else this.stanceFoot(foot, clamp01(lp / duty), x, z);
    }

    // Pelvis: sways over the foot carrying the weight (or the leg the person stands on), turns with the stride and
    // drops on the side of the swinging leg
    const left = this.feet[0];
    const right = this.feet[1];
    const idle = 1 - g;
    const zl = (left.ax - x) * sinY + (left.az - z) * cosY;
    const zr = (right.ax - x) * sinY + (right.az - z) * cosY;
    const spreadF = (zl - zr) / s;
    const latL = (left.ax - x) * cosY - (left.az - z) * sinY;
    const latR = (right.ax - x) * cosY - (right.az - z) * sinY;
    const cSum = left.contact + right.contact;
    const weightLat = cSum > 0.01 ? (left.contact * latL + right.contact * latR) / cSum : 0;
    const swayTarget = weightLat * 0.4 * g * (1 - run * 0.65) - this.bank * 0.45 * s
      + (IDLE.shift * this.lean + 0.004 * Math.sin(this.time * 0.7)) * s * idle;
    this.sway += (swayTarget - this.sway) * _e12;
    const activeSplit = this.thighSplit || spreadF;
    const targetPelvisYaw = clampAbs(-0.13 * activeSplit * g * this.hips, 0.17);
    this.pelvisYaw += (targetPelvisYaw - this.pelvisYaw) * _e07;
    const targetPelvisRoll = 0.042 * this.hips * g * (left.contact - right.contact) * (1 - run * 0.55) + IDLE.roll * this.lean * idle;
    this.pelvisRoll += (targetPelvisRoll - this.pelvisRoll) * _e10;
    const fwdLean = 1 - 1.15 * this.back;
    const prepSquat = smooth(0, 0.78, this.jumpPrep) * (1 - 0.55 * smooth(0.82, 1, this.jumpPrep));
    const prepPush = smooth(0.76, 1, this.jumpPrep);
    const targetPelvisTilt = 0.025 + (0.02 * g + (0.055 + 0.035 * sprint) * run) * fwdLean
      + 0.14 * prepSquat * (1 - 0.5 * run);
    this.pelvisTilt += (targetPelvisTilt - this.pelvisTilt) * (this.jumpPrep > 0.01 ? _e045 : _e15);
    this.spreadF = spreadF;
    const turnArm = Math.sin(2 * Math.PI * this.phase) * 0.22 * smooth(0.4, 2.2, Math.abs(this.yawRate)) * (1 - g);
    this.arm += (activeSplit + turnArm - this.arm) * _e045;
    this.setPelvisRotation();

    // Height: walking follows Contact -> Down (~13% phase) -> Passing -> Up (~38% phase); running follows spring-mass
    // mechanics (lowest at mid-stance compression, highest in aerial flight).
    const stepWeights = left.contact + right.contact;
    const footGround = stepWeights > 0.01 ? (left.contact * left.py + right.contact * right.py) / stepWeights : (left.py + right.py) * 0.5;
    const groundAvg = lerp(footGround, ground(owner, x, z), 0.35 * g + 0.35 * run);
    this.standY += (this.standingHeight(groundAvg) - this.standY) * ease(dt, 0.085);
    const stepRatio = f > 0 ? Math.min(1.2, speed / (2 * f * 0.72 * s)) : 0;
    const walkWave = 0.5 + 0.5 * Math.cos(4 * Math.PI * (this.phase - 0.13));
    const walkDrop = s * g * GAIT.bob * stepRatio * walkWave;
    const runWave = 0.5 + 0.5 * Math.cos(4 * Math.PI * (this.phase - duty * 0.45));
    const runAmp = lerp(0.036, 0.02, sprint);
    const runBase = lerp(0.014, 0.022, sprint);
    const runDrop = s * (runBase + runAmp * runWave);
    let y = this.standY - lerp(walkDrop, runDrop, run) - IDLE.drop * s * Math.abs(this.lean) * idle;

    // ...never higher than the legs reach: planted feet hold the hips down during support, releasing smoothly at
    // push-off as the leg enters aerial flight so trailing feet never yank the pelvis downward mid-air.
    const lowest = this.standY - GAIT.maxDrop * s;
    const k = s * (0.004 + 0.03 * Math.max(g, run)); // smooth where the constraints hand over in a stride
    const swingRelease = 1.4 + 4.0 * run;
    const landPrep = lerp(0.55, 4.0, run);
    const runAir = run * s;
    for (let i = 0; i < 2; i++) {
      const foot = this.feet[i];
      this.hipOffset(i, _v);
      const hx = x + cosY * this.sway + _v.x;
      const hz = z - sinY * this.sway + _v.z;
      if (foot.swing) {
        const w = foot.w;
        const tRem = (1 - w) * tSwing;
        const flightFree = runAir * (0.18 + 0.25 * smooth(0, 0.1, w)) * (1 - 0.85 * smooth(0.9, 1, w));
        const fromLiftOff = reachTop(foot.ax, foot.ay, foot.az, hx, hz, reach) + flightFree + swingRelease * s * w * w;
        const toLanding = reachTop(foot.ex, foot.ey, foot.ez, hx + this.tvx * tRem, hz + this.tvz * tRem, reach) + flightFree + landPrep * s * (1 - w) * (1 - w);
        const swingFloor = this.standingHeight(Math.min(foot.lground, foot.ty)) - GAIT.maxDrop * s;
        y = smin(y, Math.max(Math.min(lowest, swingFloor), Math.min(fromLiftOff, toLanding) - _v.y), k);
      } else {
        const stanceRelease = (0.018 * g + 0.18 * run) * s * smooth(0.45, 1.0, 1 - foot.contact)
          + 0.03 * run * s * (1 - smooth(0, 0.28, foot.stance));
        const stanceFloor = this.standingHeight(foot.py) - GAIT.maxDrop * s;
        y = smin(y, Math.max(Math.min(lowest, stanceFloor), reachTop(foot.ax, foot.ay, foot.az, hx, hz, reach) + stanceRelease - _v.y), k);
      }
    }
    this.basePelvisY += (y - this.basePelvisY) * _e045;
    const prepDrop = s * lerp(0.115, 0.048, run) * prepSquat - s * 0.018 * prepPush;
    this.pelvisY = this.basePelvisY - this.landDrop - prepDrop;
  }

  touchDown(foot) {
    foot.swing = false;
    foot.w0 = 0;
    foot.px = foot.tx;
    foot.py = foot.ty;
    foot.pz = foot.tz;
    foot.yaw = foot.tyaw;
  }

  liftOff(foot, x, z, w0 = 0) {
    foot.swing = true;
    foot.w0 = w0;
    foot.lx = foot.ax;
    foot.ly = foot.ay;
    foot.lz = foot.az;
    foot.rx = foot.ax - x;
    foot.rz = foot.az - z;
    foot.lyaw = foot.yaw;
    foot.lpitch = foot.pitch;
    foot.ltoe = foot.toe;
    foot.lground = foot.py;
  }

  // Stance (u: 0 contact .. 1 push-off): forward walks roll heel-to-toe with early heel rise before opposite contact;
  // runs cushion onto midfoot and drive off the ball of the foot; backward steps roll forefoot-to-heel
  stanceFoot(foot, u, x, z) {
    const g = this.gait;
    const run = this.run;
    const sprint = this.sprint;
    const stepScale = smooth(0.15, 1.35, this.speed);
    const heelOff = lerp(GAIT.heelOffWalk, GAIT.heelOffRun, run);
    const toeOff = lerp(GAIT.toeOffWalk, GAIT.toeOffRun, run);
    const strikePitch = GAIT.heelStrike * g * (1 - run * (0.52 + 0.36 * sprint));
    let fPitch = 0;
    if (u < GAIT.heelRoll) {
      const t = 1 - u / GAIT.heelRoll;
      fPitch = strikePitch * t * t;
    } else if (u > heelOff) {
      const t = (u - heelOff) / (1 - heelOff);
      fPitch = toeOff * g * (0.45 + 0.55 * stepScale) * Math.pow(t, lerp(1.22, 1.35, run));
    }
    // Backward walk/jog: ball-of-foot touchdown (positive pitch) -> flat -> slight heel rock (negative pitch)
    let bPitch = 0;
    if (u < 0.26) {
      const t = 1 - u / 0.26;
      bPitch = 0.24 * g * (0.5 + 0.5 * stepScale) * t * t;
    } else if (u > 0.72) {
      const t = (u - 0.72) / 0.28;
      bPitch = -0.08 * g * (1 - run * 0.5) * t * t;
    }
    const landCushion = this.landRoll * (1 - smooth(0.35, 1.8, this.speed))
      + 0.36 * smooth(0.58, 1, this.jumpPrep) * (1 - 0.45 * run);
    const pitch = lerp(fPitch, bPitch, this.back) + landCushion;
    this.plant(foot, pitch, pitch > 0 ? TOE_JOINT : HEEL);
    foot.rx = foot.ax - x;
    foot.rz = foot.az - z;
    foot.toe = pitch > 0 ? -pitch : 0;
    foot.swingYaw = foot.yaw;
    // running, a foot carries the body only until mid-stance; behind the hips the leg drives push-off
    foot.contact = 1 - 0.75 * smooth(lerp(GAIT.heelOffWalk, 0.32, run), lerp(1, 0.65, run), u) * Math.max(g, run);
    foot.stance = Math.sin(Math.PI * u);
  }

  // Swing (w: 0 toe-off .. 1 touchdown) carried smoothly in body-relative space towards the future foothold on the
  // path, folding the heel high in running recovery, driving the front knee forward, and retracting into contact
  swingFoot(foot, other, rawW, tSwing, tStance, x, z, heading, turning, ground, owner) {
    const s = this.s;
    const g = this.gait;
    const run = this.run;
    const sprint = this.sprint;
    const w = foot.w0 !== 0 ? clamp01((rawW - foot.w0) / Math.max(0.05, 1 - foot.w0)) : rawW;
    foot.w = w;
    foot.stance = 0;
    const tRem = (1 - rawW) * tSwing;
    const yawPred = this.yaw + clampAbs(wrap(heading - this.yaw) + this.yawRate * tRem * 0.35, lerp(GAIT.turnRate, GAIT.walkTurnRate, g) * tRem);
    const sn = Math.sin(yawPred);
    const cs = Math.cos(yawPred);
    const lat = foot.side * GAIT.spread * s;
    const baseLead = lerp(GAIT.landLeadWalk, lerp(GAIT.landLeadRun, 0.37, sprint), run);
    const leadShare = lerp(baseLead, 0.56, this.back) * (1 - GAIT.turnShorten * turning);
    const leadTime = tStance * leadShare;
    foot.tx = x + this.tvx * (tRem + leadTime) + cs * lat;
    foot.tz = z + this.tvz * (tRem + leadTime) - sn * lat;
    // left of the other foot for the left foot, right for the right (in the body's predicted frame)
    const gap = GAIT.footGap * s;
    const across = ((foot.tx - other.ax) * cs - (foot.tz - other.az) * sn) * foot.side;
    if (!other.swing && across < gap) {
      foot.tx += cs * foot.side * (gap - across);
      foot.tz -= sn * foot.side * (gap - across);
    }
    foot.ty = ground(owner, foot.tx, foot.tz);
    foot.tyaw = yawPred + foot.side * GAIT.toeOut;

    const stepScale = smooth(0.15, 1.35, this.speed);
    const fStrike = GAIT.heelStrike * g * (1 - run * (0.52 + 0.36 * sprint));
    const bStrike = 0.22 * g * (0.5 + 0.5 * stepScale);
    const strike = lerp(fStrike, bStrike, this.back);
    ankleAt(foot.tx, foot.ty, foot.tz, foot.tyaw, strike, strike > 0 ? TOE_JOINT : HEEL, s, _v);
    foot.ex = _v.x;
    foot.ey = _v.y;
    foot.ez = _v.z;

    // Body-relative horizontal Hermite swing: brief toe-off follow-through, energetic mid-swing knee drive, and active
    // terminal retraction (pawback) into touchdown without backward mid-air skating or forward goose-stepping
    const futX = x + this.tvx * tRem;
    const futZ = z + this.tvz * tRem;
    const r1x = foot.ex - futX;
    const r1z = foot.ez - futZ;
    const drx = r1x - foot.rx;
    const drz = r1z - foot.rz;
    const v0Scale = lerp(0.26, 0.08, run) * (1 - 0.65 * this.back);
    const m0x = clampAbs(-this.vx * tSwing * v0Scale, Math.abs(drx) * 0.45 + 0.04 * s);
    const m0z = clampAbs(-this.vz * tSwing * v0Scale, Math.abs(drz) * 0.45 + 0.04 * s);
    const m1Scale = lerp(0.32, 0.58, run) * (1 - 0.55 * this.back);
    const m1x = clampAbs(-this.vx * tSwing * m1Scale, Math.abs(drx) * 1.05 + 0.04 * s);
    const m1z = clampAbs(-this.vz * tSwing * m1Scale, Math.abs(drz) * 1.05 + 0.04 * s);
    const w2 = w * w;
    const w3 = w2 * w;
    const h00 = 2 * w3 - 3 * w2 + 1;
    const h10 = w3 - 2 * w2 + w;
    const h01 = -2 * w3 + 3 * w2;
    const h11 = w3 - w2;
    foot.ax = x + h00 * foot.rx + h10 * m0x + h01 * r1x + h11 * m1x;
    foot.az = z + h00 * foot.rz + h10 * m0z + h01 * r1z + h11 * m1z;

    // Vertical swing: walking lifts early via knee flexion and arcs smoothly onto the heel at w=1; running folds the
    // heel up in recovery while ramping down through late swing so the foot opens naturally towards the ground
    const stepDown = foot.ty < foot.lground - 0.02;
    const walkEY = stepDown ? smooth(0.36, 1, w) : smooth(0, 0.96, w);
    const eY = lerp(walkEY, w2 * (3 - 2 * w), run);
    const stepLen = Math.hypot(drx, drz);
    const liveRun = smooth(1.8, 3.2, this.speed) * run;
    const runClear = lerp(0.18, 0.28, sprint) * (1 - 0.45 * this.back) * s;
    const stepChange = Math.max(0, foot.ty - foot.lground) * 1.15 + Math.max(0, foot.lground - foot.ty) * 0.25;
    const walkClear = (0.022 + 0.036 * Math.min(1, stepLen / (0.8 * s))) * s;
    const walkBump = 0.72 * Math.sin(Math.PI * Math.pow(w, 0.72)) + 0.28 * Math.sin(Math.PI * w);
    const runBump = Math.sin(Math.PI * Math.pow(w, 0.68)) * (1 - 0.22 * w2);
    foot.ay = lerp(foot.ly, foot.ey, eY) + lerp(walkClear * walkBump, runClear * runBump, liveRun) + stepChange * Math.sin(Math.PI * w);

    // swing round the planted foot rather than through it
    const pass = ((foot.ax - other.ax) * cs - (foot.az - other.az) * sn) * foot.side;
    const along = Math.abs((foot.ax - other.ax) * sn + (foot.az - other.az) * cs);
    if (!other.swing && pass < gap) {
      const out = (gap - pass) * Math.sin(Math.PI * w) * (1 - smooth(0.12 * s, 0.3 * s, along));
      foot.ax += cs * foot.side * out;
      foot.az -= sn * foot.side * out;
    }

    // Base swing foot pitch from push-off to touchdown (refined against actual shin angle in solve())
    const midLift = lerp(-0.12 * (1 - run), 0.06, this.back) * g * Math.sin(Math.PI * w);
    foot.pitch = foot.lpitch * (1 - smooth(0, 0.5, w)) + strike * smooth(0.55, 1, w) + midLift;
    foot.toe = lerp(foot.ltoe, 0, smooth(0, 0.3, w));
    const eYaw = w2 * (3 - 2 * w);
    foot.swingYaw = foot.lyaw + wrap(foot.tyaw - foot.lyaw) * eYaw;
    const solePitch = Math.sin(foot.pitch);
    const minAnkleY = ground(owner, foot.ax, foot.az) + ANKLE_H * s + Math.max(solePitch * 0.14 * s, -solePitch * 0.08 * s);
    if (foot.ay < minAnkleY) foot.ay = minAnkleY;
    foot.contact = Math.max(0.25 * (1 - smooth(0, 0.2, w)), smooth(0.82, 1, w));
  }

  setPelvisRotation() {
    qY(_qPelvis, this.yaw + this.pelvisYaw);
    _qPelvis.multiply(qZ(_q, this.pelvisRoll + this.bank)).multiply(qX(_q, this.pelvisTilt));
  }

  // Hip joint relative to the pelvis joint (out.y < 0: the hips are below it)
  hipOffset(i, out) {
    const j = this.bind;
    return out.copy(j[LIMB.thigh[i]]).sub(j[BONE.PELVIS]).multiplyScalar(this.s).applyQuaternion(_qPelvis);
  }

  // Joint `child` of a bone rotated by q whose joint `parent` is at parentPos
  jointFrom(parent, child, q, parentPos, out) {
    const j = this.bind;
    return out.copy(j[child]).sub(j[parent]).multiplyScalar(this.s).applyQuaternion(q).add(parentPos);
  }

  writeBone(b, q, p) {
    const s = this.s;
    _v2.copy(this.bind[b]).applyQuaternion(q).multiplyScalar(s);
    const o = b * 8;
    const a = this.pose;
    a[o] = q.x;
    a[o + 1] = q.y;
    a[o + 2] = q.z;
    a[o + 3] = q.w;
    a[o + 4] = p.x - _v2.x;
    a[o + 5] = p.y - _v2.y;
    a[o + 6] = p.z - _v2.z;
    a[o + 7] = s;
  }

  // Foot at `ankle` rotated by qFoot, toes bent by `toeBend` (+ down) at the ball of the foot
  writeFoot(i, ankle, qFoot, toeBend) {
    this.writeBone(LIMB.foot[i], qFoot, ankle);
    this.jointFrom(LIMB.foot[i], LIMB.toe[i], qFoot, ankle, _v);
    _q2.copy(qFoot).multiply(qX(_q, toeBend));
    this.writeBone(LIMB.toe[i], _q2, _v);
  }

  // Bone rotation whose +Y points `up` (from the child joint to this one) and +Z towards `front`
  basis(up, front, out) {
    _by.copy(up).normalize();
    _bz.copy(front).addScaledVector(_by, -front.dot(_by));
    if (_bz.lengthSq() < 1e-8) {
      if (Math.abs(_by.z) < 0.9) _bz.set(0, 0, 1).addScaledVector(_by, -_by.z);
      else _bz.set(0, 1, 0).addScaledVector(_by, -_by.y);
    }
    _bz.normalize();
    _bx.crossVectors(_by, _bz);
    _m.makeBasis(_bx, _by, _bz);
    return out.setFromRotationMatrix(_m);
  }

  /**
   * Two-bone IK from `root` towards `target`, the middle joint bending towards `pole`. Writes both bones (+Z towards
   * `front`, keeping the lower segment on the upper segment's hinge axis, then turned back by the limb's bind-pose tilt
   * about Z) and returns the end joint reached (in _ankle).
   */
  limb(upper, lower, root, target, l1, l2, pole, front, tilt = 0, soft = 0) {
    _dir.subVectors(target, root);
    const length = _dir.length();
    _dir.divideScalar(length || 1);
    const maxLen = l1 + l2;
    let dist;
    if (soft > 0) {
      const margin = maxLen * soft;
      const free = maxLen * (1 - soft * 1.15);
      dist = length <= free
        ? length
        : free + margin * (1 - Math.exp(-(length - free) / margin));
    } else {
      dist = Math.min(maxLen * 0.9999, length);
    }
    dist = Math.max(Math.abs(l1 - l2) + 1e-3, Math.min(maxLen * 0.9999, dist));
    _bend.copy(pole).addScaledVector(_dir, -pole.dot(_dir));
    if (_bend.lengthSq() < 1e-8) _bend.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    _bend.normalize();
    const cosA = (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist);
    _knee.copy(root).addScaledVector(_dir, l1 * cosA).addScaledVector(_bend, l1 * Math.sqrt(Math.max(0, 1 - cosA * cosA)));
    _ankle.copy(root).addScaledVector(_dir, dist);
    this.basis(_v2.subVectors(root, _knee), front, _qUpper);
    _ux.copy(_bx);
    if (tilt) _qUpper.multiply(qZ(_q, -tilt));
    this.writeBone(upper, _qUpper, root);

    // Lower segment shares the upper segment's lateral hinge axis (_ux), preventing 180° twist flips on high kicks
    _by.subVectors(_knee, _ankle).normalize();
    _bz.crossVectors(_ux, _by);
    if (_bz.lengthSq() < 1e-8) {
      this.basis(_v2.subVectors(_knee, _ankle), front, _q2);
    } else {
      _bz.normalize();
      _bx.crossVectors(_by, _bz);
      _m.makeBasis(_bx, _by, _bz);
      _q2.setFromRotationMatrix(_m);
    }
    if (tilt) _q2.multiply(qZ(_q, -tilt));
    this.writeBone(lower, _q2, _knee);
    return _ankle;
  }

  // Leg from the hip to the ankle target, knee towards the foot's heading, with soft full-extension cushion
  solveLeg(i, hip, ankleTarget, footYaw) {
    const s = this.s;
    _pole.set(Math.sin(footYaw) + Math.sin(this.yaw), 0, Math.cos(footYaw) + Math.cos(this.yaw));
    _front.set(Math.sin(footYaw), 0, Math.cos(footYaw)).addScaledVector(_pole, 0.5);
    return this.limb(LIMB.thigh[i], LIMB.shin[i], hip, ankleTarget, THIGH * s, SHIN * s, _pole, _front, 0, 0.012);
  }

  // Getting up off the ground, independent of the walking gait: `time` into keyframes `keys` (PRONE_RISE's layout,
  // an optional 14th column the pelvis' way forward of where the hands & feet are given from), the knees towards a
  // fixed `kneePole` [out, up, forward] if given
  solveRise(time, groundY, keys, kneePole = null) {
    const s = this.s;
    let frame = 0;
    while (frame < keys.length - 2 && time > keys[frame + 1][0]) frame++;
    const a = keys[frame];
    const b = keys[frame + 1];
    const t = smooth(a[0], b[0], time);
    const key = (k) => lerp(a[k], b[k], t);
    const pitch = key(2);
    const footPitch = key(12);
    const forward = a.length > 13 ? key(13) * s : 0;
    const footClearance = ANKLE_H * Math.cos(footPitch) + 0.208 * Math.sin(footPitch);
    // a point given in the person's frame (metres before scaling), on the ground under it
    const local = (out, lx, ly, lz) => {
      out.set(lx, ly, lz).multiplyScalar(s).applyQuaternion(_qRoot);
      out.x += this.x;
      out.y += groundY;
      out.z += this.z;
      return out;
    };
    qY(_qRoot, this.yaw);
    _qPelvis.copy(_qRoot).multiply(qX(_q, pitch));
    _pelvis.set(this.x + Math.sin(this.yaw) * forward, groundY + key(1) * s, this.z + Math.cos(this.yaw) * forward);
    this.pelvisY = _pelvis.y;
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);
    _qChest.copy(_qRoot).multiply(qX(_q, key(3)));
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    _qa.copy(_qRoot).multiply(qX(_q, key(4)));
    this.writeBone(BONE.HEAD, _qa, this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v));
    _front.set(0, 0, 1).applyQuaternion(_qChest);

    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      local(_target, side * key(7), key(5), key(6));
      _pole.set(side * 0.9, 0.25, -0.5).applyQuaternion(_qRoot);
      this.limb(LIMB.upperArm[i], LIMB.forearm[i], _shoulder, _target, UPPER_ARM * s, (FOREARM + 0.07) * s, _pole, _front, side * ARM_BIND_ABDUCTION);

      this.jointFrom(BONE.PELVIS, LIMB.thigh[i], _qPelvis, _pelvis, _hip);
      local(_target, side * GAIT.spread, Math.max(footClearance, key(8 + i * 2)), key(9 + i * 2));
      // Knees fold towards the chest, then tuck beneath the hips for the rise. A little outward bend keeps
      // the knees clear of the pavement when the body is lying flat.
      if (kneePole) _pole.set(side * kneePole[0], kneePole[1], kneePole[2]).applyQuaternion(_qRoot);
      else _pole.set(side * 0.45 * Math.sin(pitch), -0.2 * Math.sin(pitch), Math.cos(pitch)).applyQuaternion(_qRoot);
      const ankle = this.limb(LIMB.thigh[i], LIMB.shin[i], _hip, _target, THIGH * s, SHIN * s, _pole, _front);
      this.writeFoot(i, ankle, _qa.copy(_qRoot).multiply(qX(_q, footPitch)), 0);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Falls: the ragdoll (ragdoll.js) takes over from the pose the person had, gives the bones back from its points, and
  // the person gets up from however it lies
  // ---------------------------------------------------------------------------------------------------------------
  // World positions of the ragdoll's points (COUNT x 3) as the bones stand now
  ragdollPoints(out) {
    const a = this.pose;
    const points = RAGDOLL_BIND[this.female];
    for (let i = 0; i < points.length; i++) {
      const [b, px, py, pz] = points[i];
      const o = b * 8, s = a[o + 7] || this.s;
      _q.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
      _v.set(px * s, py * s, pz * s).applyQuaternion(_q);
      out[i * 3] = _v.x + a[o + 4];
      out[i * 3 + 1] = _v.y + a[o + 5];
      out[i * 3 + 2] = _v.z + a[o + 6];
    }
    return out;
  }

  // ...and standing in the bind pose (for the ragdoll's segment lengths)
  ragdollBind(out) {
    const points = RAGDOLL_BIND[this.female];
    for (let i = 0; i < points.length; i++) {
      out[i * 3] = points[i][1] * this.s;
      out[i * 3 + 1] = points[i][2] * this.s;
      out[i * 3 + 2] = points[i][3] * this.s;
    }
    return out;
  }

  // Bones from the ragdoll's points `x` (world positions, COUNT x 3): each bone's frame from the points it spans (its
  // axis, turned by the limb's bend or the frame it hangs from), against the same frame in the bind pose
  fromRagdoll(x) {
    const s = this.s;
    const frames = ragdollFrames(this.female);
    const pt = (i, out) => out.set(x[i * 3], x[i * 3 + 1], x[i * 3 + 2]);
    const R = RAGDOLL_INDEX;
    // pelvis, from the hips & the spine
    pt(R.HIP_L, _v); pt(R.HIP_R, _v2);
    _hip.addVectors(_v, _v2).multiplyScalar(0.5);
    _bx.subVectors(_v, _v2); // to its left
    pt(R.SPINE, _chest);
    _by.subVectors(_chest, _hip);
    _fwd.crossVectors(_bx, _by); // its front
    this.basis(_by, _fwd, _qPelvis).multiply(frames.pelvis);
    _pelvis.copy(frames.pelvisJoint).multiplyScalar(s).applyQuaternion(_qPelvis).add(_hip);
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);
    // chest & head
    pt(R.SHOULDER_L, _v); pt(R.SHOULDER_R, _v2);
    _ux.subVectors(_v, _v2); // the shoulders' line, to the left
    pt(R.NECK, _knee);
    _by.subVectors(_knee, _chest);
    _front.crossVectors(_ux, _by);
    this.basis(_by, _front, _qChest).multiply(frames.chest);
    this.writeBone(BONE.CHEST, _qChest, _chest);
    pt(R.HEAD, _target);
    _by.subVectors(_target, _knee);
    _dir.crossVectors(_ux, _by);
    this.basis(_by, _dir, _qa).multiply(frames.head);
    this.writeBone(BONE.HEAD, _qa, _knee);
    // limbs: the upper bone faces the way the joint bends (the lower one bends forward of an arm, behind a thigh), or
    // the body's front while it is straight; the lower bone turns about the upper one's crosswise axis
    for (let i = 0; i < 2; i++) {
      for (let leg = 0; leg < 2; leg++) {
        const root = leg ? (i ? R.HIP_R : R.HIP_L) : i ? R.SHOULDER_R : R.SHOULDER_L;
        const mid = leg ? (i ? R.KNEE_R : R.KNEE_L) : i ? R.ELBOW_R : R.ELBOW_L;
        const end = leg ? (i ? R.ANKLE_R : R.ANKLE_L) : i ? R.WRIST_R : R.WRIST_L;
        const upper = leg ? LIMB.thigh[i] : LIMB.upperArm[i];
        const lower = leg ? LIMB.shin[i] : LIMB.forearm[i];
        pt(root, _ra); pt(mid, _rb); pt(end, _rc);
        _rd.subVectors(_ra, _rb);
        const len = _rd.length();
        _bend.subVectors(_rc, _rb);
        _bend.addScaledVector(_rd, -_bend.dot(_rd) / (len * len || 1));
        if (leg) _bend.negate();
        const body = leg ? _fwd : _front;
        _bend.addScaledVector(body, (0.08 * len) / (body.length() || 1));
        this.basis(_rd, _bend, _qUpper);
        _pole.set(1, 0, 0).applyQuaternion(_qUpper); // the upper bone's crosswise axis
        _qUpper.multiply(leg ? frames.thigh[i] : frames.upperArm[i]);
        this.writeBone(upper, _qUpper, _ra);
        _rd.subVectors(_rb, _rc);
        _bend.crossVectors(_pole, _rd);
        this.basis(_rd, _bend, _q2).multiply(leg ? frames.shin[i] : frames.forearm[i]);
        this.writeBone(lower, _q2, _rb);
        if (leg) {
          // the foot from the ankle to the toes, square to the shin's crosswise axis
          pt(i ? R.TOE_R : R.TOE_L, _ra);
          _dir.subVectors(_ra, _rc);
          _bend.crossVectors(_dir, _pole);
          this.basis(_bend, _dir, _qa).multiply(frames.foot);
          this.writeBone(LIMB.foot[i], _qa, _rc);
          this.writeBone(LIMB.toe[i], _qa, _ra);
        }
      }
    }
    this.posed = true;
  }

  // Getting up off the ground where it lies at (x, z), facing `yaw` (head first face down, feet first face up), `time`
  // into `keys` (PRONE_RISE / SUPINE_RISE)
  rise(time, x, z, yaw, groundY, keys) {
    this.x = x;
    this.z = z;
    this.yaw = yaw;
    this.vx = this.vz = this.tvx = this.tvz = this.speed = this.gait = this.run = this.sprint = 0;
    this.placed = true;
    this.posed = true;
    this.solveRise(time, groundY, keys.poses, keys.kneePole);
  }

  // Blend the bones towards pose `from` (a copy of an earlier pose) by w: rotations and joint positions
  blendPose(from, w) {
    const a = this.pose;
    const bind = this.bind;
    for (let b = 0; b < BONE_COUNT; b++) {
      const o = b * 8, s = a[o + 7] || this.s;
      _q.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
      _q2.set(from[o], from[o + 1], from[o + 2], from[o + 3]);
      _v.copy(bind[b]).multiplyScalar(s).applyQuaternion(_q).add(_v2.set(a[o + 4], a[o + 5], a[o + 6]));
      _knee.copy(bind[b]).multiplyScalar(s).applyQuaternion(_q2).add(_v2.set(from[o + 4], from[o + 5], from[o + 6]));
      _v.lerp(_knee, w);
      _q.slerp(_q2, w);
      this.writeBone(b, _q, _v);
    }
  }

  // Bones of the whole body from the feet, pelvis and gait state (world space)
  solve() {
    const s = this.s;
    const g = this.gait;
    const run = this.run;
    const sprint = this.sprint;
    const airB = this.airBlend;
    const yaw = this.yaw;
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const idle = (1 - g) * (1 - airB);
    const fwdLean = 1 - 1.15 * this.back;
    this.setPelvisRotation();
    _pelvis.set(this.x + cosY * this.sway, this.pelvisY, this.z - sinY * this.sway);
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);

    // Solve legs first so actual world knee & ankle separation drives zero-lag contralateral arm & chest motion
    let kneeSplit = 0;
    let ankleSplit = 0;
    for (let i = 0; i < 2; i++) {
      const foot = this.feet[i];
      const footYaw = foot.swing ? foot.swingYaw : foot.yaw;
      this.jointFrom(BONE.PELVIS, LIMB.thigh[i], _qPelvis, _pelvis, _hip);
      const ankle = this.solveLeg(i, _hip, _target.set(foot.ax, foot.ay, foot.az), footYaw);
      const sign = i === 0 ? 1 : -1;
      kneeSplit += sign * ((_knee.x - this.x) * sinY + (_knee.z - this.z) * cosY);
      ankleSplit += sign * ((ankle.x - this.x) * sinY + (ankle.z - this.z) * cosY);
      let pitch = foot.pitch;
      const toe = foot.toe;
      if (foot.swing || (this.wasAirborne && airB > 0.05)) {
        const shinFwd = (_knee.x - ankle.x) * Math.sin(footYaw) + (_knee.z - ankle.z) * Math.cos(footYaw);
        const shinPitch = Math.atan2(shinFwd, _knee.y - ankle.y);
        if (foot.swing) {
          const w = foot.w;
          const followW = Math.sin(Math.PI * w) * (0.5 + 0.5 * run) * (1 - 0.55 * this.back);
          const naturalPitch = shinPitch * 0.9 + 0.12 * run * (1 - this.back);
          pitch = lerp(pitch, naturalPitch, followW);
          pitch = Math.max(shinPitch - 0.42, Math.min(shinPitch + 0.6, pitch));
        } else {
          const airClear = smooth(0.06 * s, 0.22 * s, ankle.y - (foot.py + ANKLE_H * s));
          const airNatural = Math.max(shinPitch - 0.36, Math.min(shinPitch + 0.68, pitch + shinPitch * 0.45));
          pitch = lerp(pitch, airNatural, airB * airClear);
        }
      }
      this.writeFoot(i, ankle, qY(_qa, footYaw).multiply(qX(_q, pitch)), toe);
    }
    this.thighSplit = clampAbs(0.62 * (kneeSplit / (THIGH * s)) + 0.38 * (ankleSplit / (0.62 * s)), 1.35);

    // Chest counter-rotates against the pelvis and leans athletically into the walk/run/landing; the head stays level
    const vyNorm = clampAbs(this.airVel / (5.2 * s), 1.25);
    const jumpProg = clamp01(0.5 - 0.5 * clampAbs(vyNorm, 1));
    const ascentArc = Math.sin(Math.PI * Math.pow(jumpProg, 0.54)); // rises briskly on launch, sweeps down through descent
    const descendReach = smooth(0.32, 0.92, jumpProg);
    const prepSquat = smooth(0, 0.78, this.jumpPrep) * (1 - 0.55 * smooth(0.82, 1, this.jumpPrep));
    const prepBackswing = Math.sin(Math.PI * smooth(0, 0.88, this.jumpPrep)) * (1 - 0.55 * run);
    const prepDrive = smooth(0.7, 1, this.jumpPrep) * (1 - 0.55 * run);
    const landNorm = this.landDrop / s;
    const breathe = Math.sin(this.time * 1.7) * 0.008 * idle;
    const chestLean = 0.012 + (0.018 * g + (0.065 + 0.035 * sprint) * run) * fwdLean
      + 0.2 * prepSquat * (1 - 0.5 * run) - 0.07 * airB * clamp01(vyNorm) + 1.15 * landNorm + this.slouch * (1 - run);
    _qChest.copy(_qPelvis)
      .multiply(qY(_q, -1.75 * this.pelvisYaw))
      .multiply(qX(_q, chestLean + breathe))
      .multiply(qZ(_q, -0.8 * this.pelvisRoll));
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    const look = this.extras ? this.lookYaw * (1 - airB) : Math.sin(this.time * 0.37 + this.seed) * 0.22 * idle * idle;
    const headPitch = this.lookPitch + 0.015 * idle - 0.02 * run * (1 - this.back) - 0.16 * prepSquat - 0.04 * airB * clamp01(vyNorm) - 0.38 * landNorm;
    qY(_qa, yaw + this.headTurn + look).multiply(qX(_q, headPitch));
    this.writeBone(BONE.HEAD, _qa, this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v));

    // Arms: relaxed symmetric pendulum in walk; energetic "cheek-to-hip-pocket" pump in run; backswing -> upward punch
    // -> open downward sweep in jumps (or contralateral hurdle sail in running jumps); soft counterweight on landing
    const armSignal = lerp(this.arm, this.thighSplit, 0.65 * g);
    const armScale = this.armSwing * Math.max(g, 0.35 * smooth(0.4, 2.2, Math.abs(this.yawRate)));
    const fwdRun = run * (1 - 0.6 * this.back);
    const moveJump = smooth(0.75, 3.3, this.speed) * (1 - 0.45 * this.back);
    const backScale = 1 - 0.42 * this.back;
    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      const drive = -side * armSignal * armScale;
      const posD = 0.5 * (drive + Math.sqrt(drive * drive + 0.015));
      const negD = posD - drive;
      const walkFlex = drive * 0.46;
      const runFlex = -0.03 + posD * (0.58 + 0.1 * sprint) - negD * (0.64 + 0.12 * sprint);
      const prepArmFlex = (-0.52 * prepBackswing + 0.42 * prepDrive) * backScale;
      const landArmFlex = landNorm * 0.78 * (1 - 0.65 * run) * (1 - 0.5 * this.back);
      const groundFlex = lerp(walkFlex, runFlex, fwdRun) + idle * 0.01 + prepArmFlex + landArmFlex;

      const oppLead = -side * this.jumpLead;
      // Standing/walking jump: explosive upward punch on launch (`prepDrive -> launchUp`), peaking early in ascent
      // before sweeping open and down beside the hips through apex and descent (no horizontal mid-air hold!)
      const launchUp = 1 - smooth(0.06, 0.56, jumpProg);
      const jumpStandFlex = ((0.64 * launchUp + 0.16 * ascentArc) * (1 - descendReach) - 0.18 * descendReach) * backScale;
      // Running jump: contralateral hurdle lift on ascent, smoothly counter-swinging into landing stride on descent
      const jumpRunFlex = oppLead > 0
        ? lerp(0.88, 0.22, descendReach)
        : lerp(-0.56, -0.14, descendReach);
      const airFlex = lerp(jumpStandFlex, jumpRunFlex, moveJump);
      let flex = lerp(groundFlex, airFlex, airB);

      const jumpAbd = 0.14 + 0.2 * Math.sin(Math.PI * jumpProg) + (oppLead < 0 ? 0.08 * moveJump : 0);
      let abduction = 0.095 + (this.hasTote && side < 0 ? 0.13 : 0) + (this.girth - 1) * 0.35 + run * (0.06 + 0.03 * sprint) + this.back * run * 0.05
        + 0.1 * prepSquat + airB * jumpAbd + landNorm * 1.65;
      let crossIn = -side * ((0.05 * g + (0.16 + 0.08 * sprint) * fwdRun) * Math.min(1.1, posD) * (1 - airB)
        + (0.1 * (1 - moveJump) + 0.18 * moveJump) * airB * Math.max(0, airFlex));
      const walkElbow = 0.16 * idle + 0.2 * g + 0.44 * posD;
      const runElbow = (1.14 + 0.08 * sprint) + posD * (0.38 + 0.1 * sprint) - negD * 0.1;
      const prepElbow = 0.42 * prepBackswing + 1.15 * prepDrive;
      const groundElbow = lerp(walkElbow, runElbow, fwdRun) + prepElbow + landNorm * 1.95 * (1 - 0.65 * run);
      const standAirElbow = (1.28 * launchUp + 0.48 * ascentArc) * (1 - 0.8 * descendReach) + 0.2 * descendReach;
      const runAirElbow = oppLead > 0 ? lerp(1.38, 1.1, descendReach) : lerp(0.95, 1.08, descendReach);
      const airElbow = lerp(standAirElbow, runAirElbow, moveJump);
      let elbow = lerp(groundElbow, airElbow, airB);
      let palm = 0;
      const pose = this.actBlend > 0.003 && ARM_POSE[this.act] ? ARM_POSE[this.act][i] : null;
      if (pose) {
        const w = this.actBlend * this.actBlend * (3 - 2 * this.actBlend);
        let toFlex = pose[0] + pose[5] * drive;
        let toElbow = pose[3];
        let toPalm = pose[4];
        if (this.act === ACT.TALK) {
          // hands beat along with the words, now one and now both
          const t = this.time * 1.25 + this.seed;
          const beat = Math.sin(t * 3.1 + i * 0.9) + 0.6 * Math.sin(t * 5.3 + i * 2.1);
          const busy = 0.5 + 0.5 * Math.sin(t * 0.9 + i * 2.4);
          toFlex = lerp(0.02, toFlex + 0.07 * beat, busy);
          toElbow = lerp(0.4, toElbow + 0.2 * beat, busy);
          toPalm = lerp(0.1, toPalm + 0.25 * Math.sin(t * 2.3 + i), busy);
        }
        flex = lerp(flex, toFlex, w);
        abduction = lerp(abduction, pose[1] + (this.girth - 1) * 0.35, w);
        crossIn = lerp(crossIn, -side * pose[2], w);
        elbow = lerp(elbow, toElbow, w);
        palm = side * toPalm * w;
      }
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      _qUpper.copy(_qChest)
        .multiply(qZ(_q, side * (abduction - ARM_BIND_ABDUCTION)))
        .multiply(qY(_q, crossIn))
        .multiply(qX(_q, -flex));
      this.writeBone(LIMB.upperArm[i], _qUpper, _shoulder);
      this.jointFrom(LIMB.upperArm[i], LIMB.forearm[i], _qUpper, _shoulder, _v);
      _q2.copy(_qUpper).multiply(qX(_q, -elbow));
      if (palm !== 0) _q2.multiply(qY(_q, palm));
      this.writeBone(LIMB.forearm[i], _q2, _v);
    }
  }

  /**
   * Riding a bicycle: `root` (Object3D) is the bike frame (pose in its parent's space, e.g. the scene), `crank` the
   * pedal crank angle. Seat, bars and bottom bracket in the frame's space (metres, +Z forward).
   */
  ride(root, crank, { seat, bars, gripHalf = 0.22, bracket, crankLength = 0.17 }) {
    const s = this.s;
    this.gait = 0;
    this.run = 0;
    root.updateWorldMatrix(true, false);
    root.matrixWorld.decompose(_rootPos, _qRoot, _v);
    const toWorld = (local) => local.applyQuaternion(_qRoot).add(_rootPos);

    // Pelvis on the saddle, leaning forward; chest further forward, head up looking ahead
    qX(_qPelvis, 0.42).premultiply(_qRoot);
    toWorld(_pelvis.set(0, seat.y + 0.055 * s, seat.z + 0.03));
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);
    _qChest.copy(_qPelvis).multiply(qX(_q, 0.2));
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    _qa.copy(_qRoot).multiply(qX(_q, -0.12));
    this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v);
    this.writeBone(BONE.HEAD, _qa, _v);
    this.headPosition = (this.headPosition || new THREE.Vector3()).copy(_v);
    this.headQuaternion = (this.headQuaternion || new THREE.Quaternion()).copy(_qa);

    // Hands on the grips (elbows out & down, the arms' front kept towards the bike's front), feet on the pedals
    // (knees over the feet)
    _fwd.set(0, 0, 1).applyQuaternion(_qRoot);
    this.yaw = Math.atan2(_fwd.x, _fwd.z);
    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      toWorld(_target.set(side * gripHalf, bars.y + 0.02, bars.z - 0.07));
      _pole.set(side * 0.6, -1, -0.4).applyQuaternion(_qRoot);
      this.limb(LIMB.upperArm[i], LIMB.forearm[i], _shoulder, _target, UPPER_ARM * s, (FOREARM + 0.07) * s, _pole, _fwd, side * ARM_BIND_ABDUCTION);

      // pedals go round bottom, back, top, front as `crank` grows (pedalling forwards)
      const a = crank + (i === 0 ? 0 : Math.PI);
      const footPitch = 0.16 + 0.16 * Math.cos(a) - 0.1 * Math.sin(a);
      qX(_q2, footPitch);
      // ball of the foot on the pedal: ankle = pedal - R * (ball offset from the ankle)
      _v2.set(0, TOE_JOINT.y * s - 0.012, TOE_JOINT.z * s * 0.85).applyQuaternion(_q2);
      _target.set(side * 0.1, bracket.y - Math.cos(a) * crankLength, bracket.z - Math.sin(a) * crankLength).sub(_v2);
      toWorld(_target);
      this.jointFrom(BONE.PELVIS, LIMB.thigh[i], _qPelvis, _pelvis, _hip);
      const ankle = this.solveLeg(i, _hip, _target, this.yaw);
      this.writeFoot(i, ankle, _qa.copy(_qRoot).multiply(qX(_q, footPitch)), 0);
    }
  }
}


// The bind pose's bone frames as fromRagdoll() makes them (inverted, to take them out of the frames it finds), and the
// pelvis joint from the hips' midpoint
const _ragdollFrames = [];
function ragdollFrames(female) {
  if (_ragdollFrames[female]) return _ragdollFrames[female];
  const basis = PersonRig.prototype.basis;
  const p = RAGDOLL_BIND[female].map(([, x, y, z]) => new THREE.Vector3(x, y, z));
  const R = RAGDOLL_INDEX;
  const v = (a, b) => new THREE.Vector3().subVectors(p[a], p[b]);
  const frame = (up, front) => basis(up, front, new THREE.Quaternion()).clone();
  const hip = new THREE.Vector3().addVectors(p[R.HIP_L], p[R.HIP_R]).multiplyScalar(0.5);
  const spineUp = new THREE.Vector3().subVectors(p[R.SPINE], hip);
  const pelvis = frame(spineUp, new THREE.Vector3().crossVectors(v(R.HIP_L, R.HIP_R), spineUp));
  const shoulders = v(R.SHOULDER_L, R.SHOULDER_R);
  const chestUp = v(R.NECK, R.SPINE);
  const headUp = v(R.HEAD, R.NECK);
  const out = {
    pelvis: pelvis.clone().invert(),
    pelvisJoint: BIND[female][BONE.PELVIS].clone().sub(hip),
    chest: frame(chestUp, new THREE.Vector3().crossVectors(shoulders, chestUp)).invert(),
    head: frame(headUp, new THREE.Vector3().crossVectors(shoulders, headUp)).invert(),
    upperArm: [], forearm: [], thigh: [], shin: [], foot: null
  };
  const front = new THREE.Vector3(0, 0, 1);
  for (let i = 0; i < 2; i++) {
    const sfx = i ? '_R' : '_L';
    for (const [upper, lower, root, mid, end] of [
      ['upperArm', 'forearm', 'SHOULDER', 'ELBOW', 'WRIST'], ['thigh', 'shin', 'HIP', 'KNEE', 'ANKLE']
    ]) {
      const q = frame(v(R[root + sfx], R[mid + sfx]), front);
      const across = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
      const down = v(R[mid + sfx], R[end + sfx]);
      out[upper][i] = q.clone().invert();
      out[lower][i] = frame(down, new THREE.Vector3().crossVectors(across, down)).invert();
      if (upper === 'thigh' && i === 0) {
        const foot = v(R.TOE_L, R.ANKLE_L);
        out.foot = frame(new THREE.Vector3().crossVectors(foot, across), foot).invert();
      }
    }
  }
  return (_ragdollFrames[female] = out);
}

// Getting up after a fall. Face down: a moment lying prone, a push-up, one knee under the body and a staggered rise.
// Face up: sitting up, hands pushing behind, knees drawn up, then rolling forward over the feet and standing (plus the
// pelvis' way forward of the hands & feet, with the knees pointing forward and up throughout)
const RISE_BLEND = 0.4; // s blending from the pose it fell in
const PRONE_RISE = {
  kneePole: null,
  // Time, pelvis height/pitch, chest/head pitch, hand height/forward/spread, left and right ankle height/forward,
  // foot pitch. Positions are metres in the way it faces, before each person's height scaling.
  poses: [
    [0,    0.135, 1.49, 1.45, 1.10, 0.08, 0.60, 0.32, 0.16, -0.80, 0.19, -0.76, 1.4],
    [0.43, 0.135, 1.49, 1.45, 1.10, 0.08, 0.60, 0.32, 0.16, -0.80, 0.19, -0.76, 1.4],
    [0.83, 0.40,  1.10, 1.00, 0.25, 0.11, 0.57, 0.30, 0.10, -0.44, 0.12, -0.50, 0.9],
    [1.18, 0.65,  0.55, 0.60, 0.10, 0.62, 0.40, 0.27, 0.08, 0.15,  0.12, -0.35, 0.3],
    [1.48, 0.83,  0.20, 0.30, 0.08, 0.80, 0.20, 0.25, 0.08, 0.03,  0.08, -0.03, 0],
    [1.78, 0.957, 0.035, 0.05, 0.05, 0.82, 0.03, 0.23, 0.08, 0,    0.08, 0,     0]
  ]
};
const SUPINE_RISE = {
  kneePole: [0.15, 0.5, 1],
  poses: [
    // t  pelvis y, pitch, chest, head, hand y, fwd, spread, ankle L y, fwd, R y, fwd, foot pitch, pelvis fwd
    [0,    0.11,  -1.5,  -1.52, -1.4,  0.05, -0.08, 0.3,  0.08, 0.86, 0.08, 0.84, -1.2,  0],
    [0.4,  0.11,  -1.5,  -1.52, -1.4,  0.05, -0.08, 0.3,  0.08, 0.86, 0.08, 0.84, -1.2,  0],
    [0.85, 0.12,  -1.15, -0.95, -0.55, 0.05, -0.26, 0.3,  0.08, 0.56, 0.08, 0.6,  -0.35, 0],
    [1.3,  0.13,  -0.3,  -0.05, 0.1,   0.05, -0.2,  0.3,  0.08, 0.44, 0.08, 0.46, 0,     0],
    [1.75, 0.42,  0.75,  0.95,  0.6,   0.07, 0.42,  0.28, 0.08, 0.44, 0.08, 0.46, 0,     0.28],
    [2.2,  0.74,  0.42,  0.48,  0.25,  0.6,  0.5,   0.27, 0.08, 0.44, 0.08, 0.46, 0,     0.42],
    [2.65, 0.957, 0.035, 0.05,  0.05,  0.82, 0.48,  0.23, 0.08, 0.45, 0.08, 0.45, 0,     0.45]
  ]
};
for (const rise of [PRONE_RISE, SUPINE_RISE]) {
  const last = rise.poses[rise.poses.length - 1];
  rise.duration = last[0];
  rise.forward = last.length > 13 ? last[13] : 0; // where it stands up, ahead of where it lay (before scaling)
}

export {
  BONE as PERSON_BONES, buildPersonGeometry, PersonCrowd, PersonRig, PRONE_RISE, SUPINE_RISE,
  RISE_BLEND
};
