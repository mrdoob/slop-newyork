import * as THREE from 'three/webgpu';
import {
  Fn, float, int, select, vec3, vec4, uv, attribute, attributeArray, cross, floor, instanceIndex, mix, normalLocal, normalize,
  step, texture, varying, vertexStage
} from 'three/tsl';
import { withPreviousPosition } from './tsl-materials.js';
import { PEOPLE, PEOPLE_TEXTURE } from './people.js';
import { KIND } from './people-models.js';
import { DYE_RANGE, place } from './people-picture.js';
import { createClips } from './people-motion.js';
import { RAGDOLL_POINTS } from './ragdoll.js';
import { prand } from './random.js';
import { Gait } from './gait.js';

// Skinned characters for pedestrian-system.js and the player controllers.
// Everybody is one of the heads and one of the outfits of people-models.js, dyed by seed. Each crowd level is one mesh that
// draws every model in view with an indirect draw, with 17-bone poses in a storage buffer. The upper body moves by the
// clips of people-motion.js.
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
  TOE_R: 14,
  HAND_L: 15,
  HAND_R: 16
};
const BONE_COUNT = 17;
// vec4s per person in the pose buffer: (quaternion) and (translation, scale) per bone, then the dye of each KIND
const APPEARANCE = BONE_COUNT * 2;
const STRIDE = APPEARANCE + 2;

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
  toe: [BONE.TOE_L, BONE.TOE_R],
  hand: [BONE.HAND_L, BONE.HAND_R]
};

function shoulderJoint(female) {
  return female ? [0.18, 1.415, -0.015] : [0.2, 1.43, -0.015];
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
    j[LIMB.hand[k]] = new THREE.Vector3(side * (sh[0] + ax * (1 + FOREARM / UPPER_ARM)), sh[1] + ay * (1 + FOREARM / UPPER_ARM), sh[2]);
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
// 2. MOTION OF THE UPPER BODY
// ============================================================================
// Frames of the clips as rotations [x, y, z, w] per joint, each relative to what it hangs from: the chest & head to
// the way the body faces, the arms to the chest, forearms to them, hands to those
const CLIP = { CHEST: 0, HEAD: 1, UPPER_ARM: 2, FOREARM: 4, HAND: 6, COUNT: 8 }; // (the arms' left & right in turn)
const MOTION = [false, true].map((female) => createClips({ shoulder: shoulderJoint(female), upper: UPPER_ARM, lower: FOREARM, tilt: ARM_BIND_ABDUCTION }));

// The joints of the person being posed. Clips are mixed straight across, which is as good as a slerp between poses
// this close, and joint() makes it a rotation again
const _body = new Float32Array(CLIP.COUNT * 4), _stride = new Float32Array(CLIP.COUNT * 4);
// Joints `first` to `last` of `clip` at `at` (0..1 through it), in steps of `step`, by `share` over what is there
function mixClip(clip, at, share, first = 0, last = CLIP.COUNT - 1, step = 1) {
  const f = at * (clip.frames - 1), i = Math.min(clip.frames - 2, Math.floor(f)), t = f - i;
  const from = i * CLIP.COUNT * 4, size = CLIP.COUNT * 4, d = clip.data;
  for (let j = first; j <= last; j += step) {
    for (let o = j * 4, end = o + 4; o < end; o++) {
      const v = d[from + o];
      _body[o] += (v + (d[from + size + o] - v) * t - _body[o]) * share;
    }
  }
}
const joint = (j, out) => out.set(_body[j * 4], _body[j * 4 + 1], _body[j * 4 + 2], _body[j * 4 + 3]).normalize();
// q towards `to` by t, in the same way
function blend(q, to, t) {
  const k = q.x * to.x + q.y * to.y + q.z * to.z + q.w * to.w < 0 ? -t : t, u = 1 - t;
  return q.set(q.x * u + to.x * k, q.y * u + to.y * k, q.z * u + to.z * k, q.w * u + to.w * k).normalize();
}
// Where a clip that doesn't loop is after `time` s, played forwards and back again
const backAndForth = (clip, time) => 1 - Math.abs(((time / clip.length) % 2) - 1);

// ============================================================================
// 3. APPEARANCE & MATERIAL
// ============================================================================
// Everybody's skin, hair & clothes are dyed, so that the same person isn't seen twice in a crowd
const TOP_COLORS = [0xd8d5cc, 0x26262a, 0x8b8e94, 0x2b3651, 0x5c6849, 0x8a3234, 0x8fa6c2, 0xc9b58f, 0x5a2f2f, 0x31463a, 0x8f7253, 0x5b5f66];
const TOP_COLORS_F = [0xe0dbd2, 0x2a282c, 0x7a2630, 0xb89a72, 0x2e3e5c, 0xc9c1b2, 0x5b6b4a, 0x8c5a7a, 0xb0745c, 0x7f9aa8, 0xa8483e, 0x4d4a55];
const SUIT_COLORS = [0x23262e, 0x2a3247, 0x3b3d42, 0x4a4138, 0x1d1d20, 0x5a5c60];
const COAT_COLORS = [0x2b2d33, 0x8a6a44, 0x3a4152, 0x6a6a66, 0x222024, 0x9c8462];
const SHIRT_COLORS = [0xe4e2dc, 0xb8c4d8, 0xcfc8b8, 0x9aa7b8, 0x5d7290, 0xd9b8b0];
const PUFFER_COLORS = [0x1b1c20, 0x1f2a40, 0x2f3b2e, 0x18181b, 0x7a2a26, 0x8a8d92, 0xb58a3a];
const FLANNEL_COLORS = [0x9a3a34, 0x3c5274, 0x47634f, 0x6d5a48, 0x74777c];
const DENIM_COLORS = [0x2a3448, 0x3b4c68, 0x5f7088, 0x2c2e33, 0x33425c, 0x7d8ea3];
const LEG_COLORS = [0x2a2c33, 0x51473d, 0x8d7d64, 0x3c3c3e, 0x9b8c6f, 0x4a4f40];
const DARK_COLORS = [0x1c1c20, 0x25252b, 0x2b2d38, 0x352c30];
const SHOE_COLORS = [0x231e1b, 0x3b2b1f, 0x1a1a1c, 0x4a3524];
const SNEAKER_COLORS = [0xd8d6d0, 0x2a2a2e, 0x8b8e94, 0x36425c, 0x7a2f2f];
const BAG_COLORS = [0x1b1c1f, 0x27304a, 0x4a3a2a, 0x3a4438, 0x6a2a28, 0x5b5f66];
const SKIN_COLORS = [0xdcab8b, 0xd39c79, 0xc48a66, 0xb47c58, 0x94603f, 0x74452c, 0x553322, 0x432a1e];
const HAIR_COLORS = [0x1f1916, 0x2a1f18, 0x3a2719, 0x523820, 0x7d5c37, 0xa98652, 0x6b3a20];
const GREY = [0x8d8a86, 0xb5b2ad, 0x5b5855];
// What is dyed how: [tops, legs, shoes] of the outfits that aren't dyed the usual way
const DYED = {
  suit: [SUIT_COLORS, null, SHOE_COLORS], coat: [COAT_COLORS, DARK_COLORS, SHOE_COLORS], shirt: [SHIRT_COLORS, LEG_COLORS, SHOE_COLORS],
  blouse: [SHIRT_COLORS, DARK_COLORS, SHOE_COLORS], puffer: [PUFFER_COLORS, DENIM_COLORS, SHOE_COLORS], jacket: [DENIM_COLORS, DENIM_COLORS, SNEAKER_COLORS],
  tee: [, DENIM_COLORS, SNEAKER_COLORS], hoodie: [, DENIM_COLORS, SNEAKER_COLORS], shorts: [, LEG_COLORS, SNEAKER_COLORS], knit: [, LEG_COLORS, SHOE_COLORS],
  dress: [, LEG_COLORS, SHOE_COLORS], striped: [, LEG_COLORS, SNEAKER_COLORS], flannel: [FLANNEL_COLORS, DENIM_COLORS, SHOE_COLORS]
};
const PROP = { NONE: 0, PHONE: 1, CUP: 2 };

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

const HEADS = [], OUTFITS = []; // by sex, the numbers of the models
PEOPLE.models.forEach(({ type, female, own }, i) => { if (!own) ((type === 'head' ? HEADS : OUTFITS)[female] ??= []).push(i); });

/**
 * Who a person is, from the seed: the models of the head & outfit, the dye of each KIND (packed) and, with `extras`, what
 * they carry. `outfit` & `hair` name one instead, `dyed` has colours of its own by KIND
 */
function personAppearance(seed, female, extras, { outfit, hair: cut, dyed }) {
  const lane = (salt) => prand(seed + salt);
  const pick = (list, t) => list[Math.min(list.length - 1, Math.floor(t * list.length))];
  const models = PEOPLE.models, named = (kind, name) => models.findIndex((m) => m.type === kind && m.female === female && m.name === name);
  const head = cut ? named('head', cut) : pick(HEADS[female], lane(17));
  const wears = outfit ? named('outfit', outfit) : pick(OUTFITS[female], lane(23));
  const { skin: [lightest, darkest], grey } = models[head];
  const tone = lerp(lightest, darkest, lane(41));
  const [tops = female ? TOP_COLORS_F : TOP_COLORS, below, shoes] = DYED[models[wears].name] ?? DYED.tee;
  const topColor = pick(tops, lane(31)), carry = extras ? lane(107) : 1;
  // (fair hair on fair skin only)
  const hair = grey ? pick(GREY, lane(43)) : pick(HAIR_COLORS, lane(43) * (tone < 2.5 ? 1 : tone < 4 ? 0.45 : 0.25));
  const dyes = [];
  dyes[KIND.SKIN] = pick(SKIN_COLORS, (Math.round(tone) + 0.5) / SKIN_COLORS.length);
  dyes[KIND.HAIR] = hair;
  dyes[KIND.TOP] = topColor;
  dyes[KIND.LEGS] = below ? pick(female && below === LEG_COLORS ? DARK_COLORS : below, lane(47)) : topColor; // (a suit's match)
  dyes[KIND.SHOE] = pick(shoes, lane(53));
  dyes[KIND.INNER] = 0xd9d7d1;
  dyes[KIND.BAG] = pick(BAG_COLORS, lane(59));
  dyes[KIND.PLAIN] = 0xffffff;
  Object.assign(dyes, dyed);
  return { head, outfit: wears, dyes: dyes.map(packColor), prop: carry < 0.24 ? PROP.PHONE : carry < 0.33 ? PROP.CUP : PROP.NONE };
}

// v rotated by unit quaternion q
const qrot = (q, v) => v.add(cross(q.xyz, cross(q.xyz, v).add(v.mul(q.w))).mul(2.0));

/**
 * Material for one crowd mesh, which draws everybody of one level of detail. `pose` holds STRIDE vec4s per person;
 * `order` starts with where the list of each model (or prop) begins, then come those lists of people. The vertex stage
 * finds the person, and skins them with two bones.
 */
function createPersonMaterial(pose, order) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0, alphaTest: 0.5 });
  const skin = attribute('skin', 'uvec4');
  const person = order.element(order.element(skin.w).add(instanceIndex));
  const base = int(person).mul(STRIDE).toVar();

  mat.positionNode = Fn(() => {
    const p = attribute('position', 'vec4').xyz.mul(2.0).toVar();
    const n = attribute('normal', 'vec4').xyz;
    const w = float(skin.z).div(255.0);
    const ia = base.add(int(skin.x).mul(2)).toVar();
    const ib = base.add(int(skin.y).mul(2)).toVar();
    const qa = pose.element(ia).toVar();
    const ta = pose.element(ia.add(1)).toVar();
    const qb = pose.element(ib).toVar();
    const tb = pose.element(ib.add(1)).toVar();
    normalLocal.assign(normalize(mix(qrot(qa, n), qrot(qb, n), w)));
    return withPreviousPosition(mix(qrot(qa, p).mul(ta.w).add(ta.xyz), qrot(qb, p).mul(tb.w).add(tb.xyz), w));
  })();

  // What the picture's colours are multiplied by, & how rough it is
  const kind = int(attribute('position', 'vec4').w.mul(32767.0).add(0.5)).toVar();
  const dye = Fn(() => {
    const own = unpackColor(pose.element(base.add(APPEARANCE).add(kind.min(KIND.PLAIN).shiftRight(2))).element(kind.bitAnd(3)));
    const isPhone = kind.equal(KIND.PHONE), isCup = kind.equal(KIND.CUP);
    const rough = select(kind.equal(KIND.HAIR), 1, select(kind.equal(KIND.SKIN), 0.8, select(kind.equal(KIND.SHOE).or(isPhone), 0.42, 0.86)));
    return vec4(select(isPhone, vec3(0.012), select(isCup, vec3(0.7, 0.67, 0.6), own)).mul(DYE_RANGE), rough);
  })();
  const vDye = varying(vertexStage(dye), 'vPersonDye').setInterpolation('flat');
  const isHair = step(0.95, vDye.w);

  // Alpha: how much hair there is; on the rest how much of the colour is the dye's
  const texel = texture(PEOPLE_TEXTURE, uv());
  mat.colorNode = texel.rgb.mul(mix(vec3(1.0), vDye.rgb, mix(texel.a, float(1.0), isHair)));
  mat.opacityNode = mix(float(1.0), texel.a, isHair);
  mat.roughnessNode = vDye.w;
  mat.aoNode = mix(float(1.0), float(0.6), isHair); // (strands shade each other)
  return mat;
}

// ============================================================================
// 4. CROWD: ONE MESH PER LEVEL OF DETAIL, ONE INDIRECT DRAW PER MODEL IN VIEW
// ============================================================================
const PHONE_MODEL = PEOPLE.models.length;
const CUP_MODEL = PHONE_MODEL + 1;
const MODEL_COUNT = CUP_MODEL + 1;
const PARTS = 3, NO_PART = 255; // a person is a head, an outfit & maybe something in the right hand

// What may be in the right hand, in the bind pose
function buildProps() {
  const wrist = BIND[0][BONE.HAND_R];
  const phone = new THREE.BoxGeometry(0.009, 0.15, 0.073).translate(wrist.x + 0.03, wrist.y - 0.1, wrist.z + 0.03);
  const cup = new THREE.CylinderGeometry(0.041, 0.03, 0.11, 10, 1).rotateX(Math.PI / 2).translate(wrist.x + 0.045, wrist.y - 0.085, wrist.z + 0.03);
  return [[phone, KIND.PHONE], [cup, KIND.CUP]];
}

let _buffers = null;
/** Everybody's vertices, props last, which all levels of detail share, & where each prop's indices start */
function sharedBuffers() {
  return _buffers ??= (() => {
    const props = buildProps(), v0 = PEOPLE.skin.length / 4, count = v0 + props.reduce((n, [g]) => n + g.attributes.position.count, 0);
    const grown = (array, size) => {
      const out = new array.constructor(count * size);
      out.set(array);
      return out;
    };
    const position = grown(PEOPLE.position, 4), normal = grown(PEOPLE.normal, 4), uvs = grown(PEOPLE.uv, 2), skin = grown(PEOPLE.skin, 4);
    const plain = place(PEOPLE.tiles.find((t) => t.name === 'skin'), 0.5, 0.5, PEOPLE.height).map((x) => Math.round(x * 65535));
    let v = v0;
    const indices = props.map(([g, kind], k) => {
      const p = g.attributes.position, n = g.attributes.normal, first = v;
      for (let i = 0; i < p.count; i++, v++) {
        position.set([p.getX(i), p.getY(i), p.getZ(i)].map((x) => Math.round(x / 2 * 32767)).concat(kind), v * 4);
        normal.set([n.getX(i), n.getY(i), n.getZ(i)].map((x) => Math.round(x * 127)), v * 4);
        uvs.set(plain, v * 2);
        skin.set([BONE.HAND_R, BONE.HAND_R, 0, PHONE_MODEL + k], v * 4);
      }
      return Array.from(g.index.array, (i) => first + i);
    });
    return {
      indices,
      attributes: {
        position: new THREE.BufferAttribute(position, 4, true),
        normal: new THREE.BufferAttribute(normal, 4, true),
        uv: new THREE.BufferAttribute(uvs, 2, true),
        skin: new THREE.BufferAttribute(skin, 4)
      }
    };
  })();
}

const _geometries = [];
/** Everybody at a level of detail. What is drawn of it isn't shared */
function buildPeopleGeometry(level) {
  const { indices, attributes } = sharedBuffers();
  const shared = _geometries[level] ??= (() => {
    const ranges = PEOPLE.models.map((m) => m.ranges[level]), index = PEOPLE.index[level].slice();
    for (const own of indices) {
      ranges.push([index.length, own.length]);
      for (const i of own) index.push(i);
    }
    return { ranges, index: new THREE.BufferAttribute(new Uint32Array(index), 1) };
  })();
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(shared.index);
  for (const [name, attr] of Object.entries(attributes)) geometry.setAttribute(name, attr);
  const draws = new THREE.IndirectStorageBufferAttribute(MODEL_COUNT, 5);
  shared.ranges.forEach(([start, count], i) => draws.array.set([count, 0, start, 0, 0], i * 5));
  geometry.setIndirect(draws, []);
  return geometry;
}

const upload = (attr, count) => {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, count);
  attr.needsUpdate = true;
};

class PersonCrowd {
  /**
   * @param {number} maxCount - most people drawn at once
   * @param {{ closeDistance?: number, farDistance?: number, castShadow?: boolean }} options - up to closeDistance (m)
   *   people have all their detail, beyond farDistance they use the far LOD. An infinite farDistance keeps the close one
   */
  constructor(maxCount, { closeDistance = 4.5, farDistance = 34, castShadow = true } = {}) {
    this.closeDistance = closeDistance;
    this.farDistance = farDistance;
    this.updates = 0;
    this.lods = (Number.isFinite(farDistance) ? [0, 1, 2] : [0]).map((level) => {
      const pose = attributeArray(maxCount * STRIDE, 'vec4').toReadOnly();
      const order = attributeArray(MODEL_COUNT + maxCount * PARTS, 'uint').toReadOnly();
      const mesh = new THREE.Mesh(buildPeopleGeometry(level), createPersonMaterial(pose, order));
      mesh.name = ['PeopleClose', 'PeopleNear', 'PeopleFar'][level];
      mesh.frustumCulled = false;
      mesh.castShadow = Boolean(castShadow && level < 2);
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      return { pose, order, mesh, count: 0, max: maxCount, parts: new Uint8Array(maxCount * PARTS) };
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
    const o = l.count++ * PARTS;
    l.parts[o] = rig.head;
    l.parts[o + 1] = rig.outfit;
    l.parts[o + 2] = rig.holding ? PHONE_MODEL + rig.holding - 1 : NO_PART;
  }

  end() {
    const warm = ++this.updates > 2;
    for (const l of this.lods) {
      l.mesh.visible = l.count > 0 || !warm;
      if (!l.mesh.visible) continue;
      if (l.count === 0) { // one (degenerate) person until warm-up finishes, so the pipelines compile up front
        l.pose.value.array.fill(0, 0, STRIDE * 4);
        l.parts.fill(NO_PART, 0, PARTS);
        l.parts[0] = 0;
        l.count = 1;
      }
      this.sort(l);
      upload(l.pose.value, l.count * STRIDE * 4);
    }
  }

  // Lists the people each model is part of, and draws the models there are any of
  sort({ mesh, order, count, parts }) {
    const list = order.value.array, draws = mesh.geometry.indirect, offsets = mesh.geometry.indirectOffset, total = count * PARTS;
    const amount = (model) => model * 5 + 1; // (its number of instances)
    for (let m = 0; m < MODEL_COUNT; m++) draws.array[amount(m)] = 0;
    for (let i = 0; i < total; i++) if (parts[i] !== NO_PART) draws.array[amount(parts[i])]++;
    offsets.length = 0;
    let next = MODEL_COUNT;
    for (let m = 0; m < MODEL_COUNT; m++) {
      const n = draws.array[amount(m)];
      _cursor[m] = list[m] = next;
      if (n) offsets.push(m * 20);
      next += n;
    }
    for (let i = 0; i < total; i++) if (parts[i] !== NO_PART) list[_cursor[parts[i]]++] = (i / PARTS) | 0;
    upload(order.value, next);
    draws.needsUpdate = true;
  }
}
const _cursor = new Uint32Array(MODEL_COUNT);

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
  maxBank: 0.1,
  // Athletic: lean per m/s² of speeding up or slowing down, and at most (rad)
  push: 0.035,
  maxPush: 0.17
};
// Standing: weight rests on one leg for a while (hips shifted over it and tilted up on its side, the other knee
// loose), then moves to the other or settles on both
const IDLE = { shift: 0.045, roll: 0.055, drop: 0.008, minHold: 3.5, maxHold: 11 };
// What people do besides walking & standing about: the clip, and whether only the right arm has to go along with it
const ACT = { NONE: 0, TEXT: 1, CUP: 2, CALL: 3, TALK: 4, LISTEN: 5 };
const ACT_CLIP = { [ACT.TEXT]: 'phone_text', [ACT.CUP]: 'drink', [ACT.CALL]: 'phone_talk', [ACT.TALK]: 'talk', [ACT.LISTEN]: 'listen' };
const STANCES = ['idle', 'idle', 'idle_look_around', 'pockets', 'crossed', 'clasped']; // how people stand about
const ONE_HANDED = { [ACT.CUP]: true, [ACT.CALL]: true };
const HEEL = new THREE.Vector3(0, -ANKLE_H, -0.07); // heel contact, from the ankle
const TOE_JOINT = new THREE.Vector3(0, 0.02 - ANKLE_H, 0.135);

const wrap = (a) => (a > -Math.PI && a < Math.PI ? a : a - Math.round(a / (Math.PI * 2)) * Math.PI * 2);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const clampAbs = (x, m) => (x < -m ? -m : x > m ? m : x);
const smooth = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (dt, tau) => 1 - Math.exp(-dt / tau); // share of the way a first-order lag covers in dt
let _easeDt = -1;
let _e015 = 0, _e03 = 0, _e045 = 0, _e07 = 0, _e10 = 0, _e12 = 0, _e15 = 0, _e22 = 0, _e35 = 0;
function syncEase(dt) {
  if (dt === _easeDt) return;
  _easeDt = dt;
  _e015 = ease(dt, 0.015);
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

// How the courier's fists hold a bar: each hand's turn from the bind pose, and how far above & behind the
// bar its wrist is then
let _grip = null;
const fistGrip = () => _grip ??= (() => {
  const down = 0.5, twist = 0.45, tilt = ARM_BIND_ABDUCTION;
  // the thumb's way, the way back up the arm & a third square to both, in the bind pose & on the bar
  const frame = (thumb, up) => new THREE.Matrix4().makeBasis(thumb, up, new THREE.Vector3().crossVectors(thumb, up));
  const turn = SIDES.map((side) => {
    const lean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), side * tilt);
    const from = frame(new THREE.Vector3(side * Math.sin(twist), 0, Math.cos(twist)).applyQuaternion(lean), new THREE.Vector3(0, 1, 0).applyQuaternion(lean));
    return new THREE.Quaternion().setFromRotationMatrix(frame(new THREE.Vector3(-side, 0, 0), new THREE.Vector3(0, Math.sin(down), -Math.cos(down))).multiply(from.invert()));
  });
  // (the bar runs 9 cm down the hand & 2.4 cm under its middle)
  const along = 0.078, under = 0.0235;
  return { turn, up: along * Math.sin(down) + under * Math.cos(down), back: along * Math.cos(down) - under * Math.sin(down) };
})();

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qPelvis = new THREE.Quaternion();
const _qChest = new THREE.Quaternion();
const _qUpper = new THREE.Quaternion();
const _qRoot = new THREE.Quaternion();
const _qUpright = new THREE.Quaternion();
const _qHand = new THREE.Quaternion();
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

// Breaths per second at rest .. out of breath
const breathRate = (exertion) => 0.27 + 0.45 * exertion;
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
    tx: 0, ty: 0, tz: 0, tyaw: 0, ex: 0, ey: 0, ez: 0, pitchOff: 0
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
   * @param {object} o - seed (who they are & how their clothes are dyed), scale (height / 1.8 m), female, outfit (the name
   *   of the one they wear, instead of one by the seed), hair (likewise) & dyed (colours by KIND), armSwing & stride (gait personality, ~1), extras (may carry a
   *   phone or a cup, and use their hands for more than swinging), slouch (rad, upper back forward) & hips (how much
   *   the pelvis moves, ~1), athletic (walks & runs by js/gait.js from head to foot) & jump (m/s it leaves the ground with)
   */
  constructor({ seed = 0, scale = 1, female = false, outfit = null, hair = null, dyed = null, armSwing = 1, stride = 1, extras = false,
    slouch = 0, hips = 1, athletic = false, jump = 5.2 } = {}) {
    this.jump = jump * scale; // speed it leaves the ground with (m/s)
    this.exertion = 0; // how far out of breath (0 to 1)
    this.breath = 0;
    this.seed = seed;
    this.s = scale;
    this.female = female ? 1 : 0;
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
    this.pelvisTurn = [0, 0, 0, 1]; // the stride's turn of the pelvis
    this.thighSplit = 0; // actual solved knee/ankle split driving contralateral arm & pelvis counter-rotation
    this.arm = 0; // smoothed contralateral arm drive
    this.yawRate = 0; // smoothed body turn rate (rad/s)
    this.back = 0; // backward motion blend (0 forward .. 1 backward)
    this.strider = athletic ? new Gait() : null;
    this.flex = [0, 0]; // the shoulders' & elbows' own motion
    this.elbow = [0, 0];
    this.own = 0; // how much of its own motion the upper body shows
    this.striding = 0; // how much of its stride shows
    this.push = 0; // lean into speeding up (+) or slowing down (-), rad
    this.forward = 0; // speed the way the body faces, eased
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
    this.pedalling = [0, 0]; // each foot's pitch on a bicycle's pedals
    this.pose = new Float32Array(STRIDE * 4);
    this.extras = extras;
    const look = personAppearance(seed, this.female, extras, { outfit, hair, dyed });
    this.pose.set(look.dyes, APPEARANCE * 4);
    this.head = look.head;
    this.outfit = look.outfit;
    this.prop = look.prop;
    this.holding = look.prop === PROP.CUP ? PROP.CUP : PROP.NONE; // (a phone comes out of the pocket when it is used)
    this.motion = MOTION[this.female];
    this.idleClip = this.motion[STANCES[Math.floor(prand(seed + 5.7) * STANCES.length)]];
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
    this.striding = this.push = this.forward = 0;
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
    this.breath = (this.breath + dt * Math.PI * 2 * breathRate(this.exertion)) % (Math.PI * 2);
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
    if (this.strider && this.gait < 0.12 && speed > 0.12 && backTarget < 0.5 && !this.feet[0].swing && !this.feet[1].swing && !this.wasAirborne) {
      // Setting off, the foot that is further behind leaves the ground at once
      const behind = (foot) => (foot.ax - x) * this.vx + (foot.az - z) * this.vz;
      this.phase = (this.duty() - 0.01 + (behind(this.feet[0]) <= behind(this.feet[1]) ? 0 : 0.5)) % 1;
    }
    this.gait += (Math.min(1, speed / 0.9) - this.gait) * (this.strider ? _e10 : _e22);
    this.run += (smooth(2.0, 3.1, speed) - this.run) * _e22;
    this.sprint += (smooth(3.5, 8.2, speed) * this.run - this.sprint) * _e15;
    if (this.strider) {
      this.striding = this.gait * (1 - this.back);
      this.strider.setSpeed(speed / this.s);
      // Bodies tip the way they are being pushed: forward setting off, back stopping
      const forward = this.forward + (fwdVel - this.forward) * _e12;
      const pushed = clampAbs(((forward - this.forward) / dt) * GAIT.push, GAIT.maxPush);
      this.forward = forward;
      this.push += (pushed - this.push) * _e15;
    }
    this.updateLean();
    if (this.extras) this.updateAttention(dt, air);

    const prepRaw = air < -1e-4 ? clamp01(-air) : 0;
    air = Math.max(0, air);
    const airborne = air > 0.005;
    if (airborne) {
      this.jumpPrep = 0;
      if (!this.wasAirborne) {
        this.wasAirborne = true;
        this.airVel = Math.max(air / dt, 0.92 * this.jump);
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
      const duty = this.duty();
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

    const vyNorm = clampAbs(this.airVel / this.jump, 1.25);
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
      if (this.prop === PROP.CUP) next = ACT.CUP;
      else if (this.prop === PROP.PHONE) next = r < (this.waiting || idle > 0.5 ? 0.6 : 0.34) ? ACT.TEXT : r > 0.82 ? ACT.CALL : ACT.NONE;
      this.actNext = next;
      this.actAt = this.time + 6 + 14 * prand(this.seed * 1.37 + n * 2.9);
    }
    let wanted = this.actNext;
    if (this.talking >= 0) wanted = this.prop === PROP.CUP ? ACT.CUP : this.talking > 0.5 ? ACT.TALK : ACT.LISTEN;
    // one pose gives way before the next one shows; hands are free to run, jump or fall
    const free = this.run > 0.15 || air !== 0 || this.airBlend > 0.05;
    if (this.act !== wanted && this.actBlend < 0.06) this.act = wanted;
    const target = !free && this.act === wanted && this.act !== ACT.NONE ? 1 : 0;
    this.actBlend += (target - this.actBlend) * _e22;
    if (this.prop === PROP.PHONE) this.holding = (this.act === ACT.TEXT || this.act === ACT.CALL) && this.actBlend > 0.35 ? PROP.PHONE : PROP.NONE;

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
      // on the screen (where the clip has them), but for a glance up at the way ahead
      const up = prand(this.seed * 3.3 + this.gazeCount) < 0.25 ? 1 : 0;
      yaw *= 0.4 * up;
      pitch = -0.3 * up;
    }
    this.lookYaw += (yaw - this.lookYaw) * _e15;
    this.lookPitch += (pitch - this.lookPitch) * _e15;
  }

  // Share of the stride each foot is on the ground
  duty() {
    const duty = lerp(GAIT.dutyWalk, lerp(GAIT.dutyRun, 0.225, this.sprint), this.run);
    return this.striding > 0 ? lerp(duty, this.strider.duty, this.striding) : duty;
  }

  updateGait(dt, x, z, heading, yawErr, ground, owner) {
    const s = this.s;
    const g = this.gait;
    const run = this.run;
    const sprint = this.sprint;
    const speed = this.speed;
    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    const duty = this.duty();
    const striding = this.striding;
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
      f = Math.max(GAIT.startCadence, lerp(walkF, runF, run));
      if (striding > 0) f = lerp(f, this.strider.cadence / Math.sqrt(s), striding);
      f *= 1 + turnQ * turning;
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
        f *= 1 + 1.5 * (1 - run * 2) * (this.strider ? smooth(0.05 * s, 0.12 * s, drop) : smooth(0.14 * s, 0.22 * s, drop));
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
      else this.stanceFoot(foot, clamp01(lp / duty), x, z, lp);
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
    const body = striding > 0 ? this.strider.readBody(this.phase) : null;
    if (body) {
      this.sway += (body[0] * s - this.bank * 0.45 * s - this.sway) * striding;
      this.pelvisTurn = this.strider.readPelvis(this.phase);
    }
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
    let drop = lerp(walkDrop, runDrop, run);
    if (body) drop = lerp(drop, -body[1] * s, striding);
    let y = this.standY - drop - IDLE.drop * s * Math.abs(this.lean) * idle;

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
    this.basePelvisY += (y - this.basePelvisY) * lerp(_e045, _e015, striding);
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
  stanceFoot(foot, u, x, z, phase = 0) {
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
    let pitch = lerp(fPitch, bPitch, this.back);
    if (this.striding > 0) pitch = lerp(pitch, this.strider.readFoot(phase)[3], this.striding);
    pitch += landCushion;
    this.plant(foot, pitch, pitch > 0 ? TOE_JOINT : HEEL);
    foot.rx = foot.ax - x;
    foot.rz = foot.az - z;
    foot.toe = pitch > 0 ? -pitch : 0; // (the toes stay on the ground)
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
    const striding = this.striding;
    if (striding > 0) {
      const landing = this.strider.readFoot(0);
      // (from the ankle as it lands to where it is once the foot is flat: rolling over the heel or the toes takes it along)
      ankleAt(0, 0, 0, 0, landing[3], landing[3] > 0 ? TOE_JOINT : HEEL, 1, _v);
      const ahead = (landing[2] - _v.z) * (1 - GAIT.turnShorten * turning) * s;
      const out = landing[0] * foot.side * s;
      foot.tx = lerp(foot.tx, x + this.tvx * tRem + sn * ahead + cs * out, striding);
      foot.tz = lerp(foot.tz, z + this.tvz * tRem + cs * ahead - sn * out, striding);
    }
    // left of the other foot for the left foot, right for the right (in the body's predicted frame)
    const gap = lerp(GAIT.footGap, 0.06, striding * smooth(2, 2.6, this.speed)) * s; // (runners' feet land nearly on one line)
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
    let strike = lerp(fStrike, bStrike, this.back);
    if (striding > 0) strike = lerp(strike, this.strider.readFoot(0)[3], striding);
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
    const sinY = Math.sin(this.yaw), cosY = Math.cos(this.yaw);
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
    const stepLen = Math.sqrt(drx * drx + drz * drz);
    const liveRun = smooth(1.8, 3.2, this.speed) * run;
    const runClear = lerp(0.18, 0.28, sprint) * (1 - 0.45 * this.back) * s;
    const stepChange = Math.max(0, foot.ty - foot.lground) * 1.15 + Math.max(0, foot.lground - foot.ty) * 0.25;
    const walkClear = (0.022 + 0.036 * Math.min(1, stepLen / (0.8 * s))) * s;
    const walkBump = 0.72 * Math.sin(Math.PI * Math.pow(w, 0.72)) + 0.28 * Math.sin(Math.PI * w);
    const runBump = liveRun > 0 ? Math.sin(Math.PI * Math.pow(w, 0.68)) * (1 - 0.22 * w2) : 0;
    foot.ay = lerp(foot.ly, foot.ey, eY) + lerp(walkClear * walkBump, runClear * runBump, liveRun) + stepChange * Math.sin(Math.PI * w);

    // Through the angles of the stride, from wherever the foot left the ground to wherever it will land
    let step = null;
    if (striding > 0) {
      const off = 1 - (1 - this.duty()) * (1 - foot.w0);
      step = this.strider.readFoot(off);
      const x0 = step[0] * foot.side, y0 = step[1], z0 = step[2], pitch0 = step[3];
      step = this.strider.readFoot(1);
      const x1 = step[0] * foot.side, y1 = step[1], z1 = step[2];
      step = this.strider.readFoot(1 - (1 - this.duty()) * (1 - rawW));
      const e = w2 * (3 - 2 * w), sx = step[0] * foot.side, sz = step[2];
      const flat = ANKLE_H * s;
      // what is left of the difference between where it was and where they have it, giving way to that at the landing
      const across0 = foot.rx * cosY - foot.rz * sinY - x0 * s, along0 = foot.rx * sinY + foot.rz * cosY - z0 * s;
      const across1 = r1x * cs - r1z * sn - x1 * s, along1 = r1x * sn + r1z * cs - z1 * s;
      const across = sx * s + lerp(across0, across1, e), along = sz * s + lerp(along0, along1, e);
      const height = step[1] * s + lerp(foot.ly - y0 * s - flat, foot.ey - y1 * s - flat, eY) + flat + stepChange * Math.sin(Math.PI * w);
      foot.ax = lerp(foot.ax, x + across * cosY + along * sinY, striding);
      foot.az = lerp(foot.az, z - across * sinY + along * cosY, striding);
      foot.ay = lerp(foot.ay, height, striding);
      foot.pitchOff = foot.lpitch - pitch0;
    }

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
    if (step) foot.pitch = lerp(foot.pitch, step[3] + foot.pitchOff * (1 - smooth(0, 0.4, w)), striding);
    const eYaw = w2 * (3 - 2 * w);
    foot.swingYaw = foot.lyaw + wrap(foot.tyaw - foot.lyaw) * eYaw;
    const solePitch = Math.sin(foot.pitch);
    let clearance = ANKLE_H * s + Math.max(solePitch * 0.14 * s, -solePitch * 0.08 * s);
    // (more closely: the ball of the foot and the toes, still bent from pushing off)
    if (step && solePitch > 0) clearance = lerp(clearance, (ANKLE_H * Math.cos(foot.pitch) + 0.135 * solePitch + 0.073 * Math.max(0, Math.sin(foot.pitch + foot.toe))) * s, striding);
    const minAnkleY = ground(owner, foot.ax, foot.az) + clearance;
    if (foot.ay < minAnkleY) foot.ay = minAnkleY;
    foot.contact = Math.max(0.25 * (1 - smooth(0, 0.2, w)), smooth(0.82, 1, w));
  }

  setPelvisRotation() {
    qY(_qPelvis, this.yaw + this.pelvisYaw);
    _qPelvis.multiply(qZ(_q, this.pelvisRoll + this.bank)).multiply(qX(_q, this.pelvisTilt));
    const striding = this.striding * (1 - this.airBlend);
    if (striding > 0) {
      const t = this.pelvisTurn;
      _q2.set(t[0], t[1], t[2], t[3]).normalize().premultiply(qX(_q, this.push)).premultiply(qZ(_q, this.bank)).premultiply(qY(_q, this.yaw));
      blend(_qPelvis, _q2, striding);
    }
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

  /** Puts `object`, made to fit the bind pose, on bone `b` */
  wear(b, object) {
    const a = this.pose, o = b * 8;
    object.quaternion.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
    object.position.set(a[o + 4], a[o + 5], a[o + 6]);
    object.scale.setScalar(a[o + 7]);
  }

  // Hand straight out from the forearm, whose elbow is at `elbow`
  writeHand(forearm, q, elbow) {
    const hand = forearm === BONE.FOREARM_L ? BONE.HAND_L : BONE.HAND_R;
    this.writeBone(hand, q, this.jointFrom(forearm, hand, q, elbow, _ra));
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
    if (lower < BONE.THIGH_L) this.writeHand(lower, _q2, _knee);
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
        if (!leg) this.writeHand(lower, _q2, _rb);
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

  // Where the eyes are, in world space
  eyes(out) {
    const o = BONE.HEAD * 8, a = this.pose;
    _q.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
    return out.set(0, 1.68 * this.s, 0.09 * this.s).applyQuaternion(_q).add(_v.set(a[o + 4], a[o + 5], a[o + 6]));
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
    const striding = this.striding * (1 - airB);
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
          const followW = Math.sin(Math.PI * w) * (0.5 + 0.5 * run) * (1 - 0.55 * this.back) * (1 - striding);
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
    const vyNorm = clampAbs(this.airVel / this.jump, 1.25);
    const jumpProg = clamp01(0.5 - 0.5 * clampAbs(vyNorm, 1));
    const ascentArc = Math.sin(Math.PI * Math.pow(jumpProg, 0.54)); // rises briskly on launch, sweeps down through descent
    const descendReach = smooth(0.32, 0.92, jumpProg);
    const prepSquat = smooth(0, 0.78, this.jumpPrep) * (1 - 0.55 * smooth(0.82, 1, this.jumpPrep));
    const prepBackswing = Math.sin(Math.PI * smooth(0, 0.88, this.jumpPrep)) * (1 - 0.55 * run);
    const prepDrive = smooth(0.7, 1, this.jumpPrep) * (1 - 0.55 * run);
    const landNorm = this.landDrop / s;
    // Upright & walking the upper body moves by its clips, or by the stride (js/gait.js); running, jumping, landing & going backwards have their own motion
    const motion = this.motion;
    let own = clamp01(Math.max(run * 1.15 * (1 - striding), airB, this.back * g, 2.2 * prepSquat, 14 * landNorm));
    if (this.strider) own = this.own += (own - this.own) * _e045; // (no arm snaps from one motion to the other)
    if (own < 1) {
      const clipTime = this.time + this.seed * 31.7, idleAt = backAndForth(this.idleClip, clipTime);
      mixClip(this.idleClip, idleAt, 1);
      if (striding > 0) {
        this.strider.readUpperBody(this.phase, this.armSwing, 0.05 * Math.sin(this.time * 0.83) * Math.sin(this.time * 0.31), _stride);
        for (let k = 0; k < _body.length; k++) _body[k] += (_stride[k] - _body[k]) * g;
      }
      else if (g > 0.005) { // walking, their upper arms as much as they swing them
        const first = CLIP.UPPER_ARM, last = first + 1;
        mixClip(motion.walk, this.phase, g, 0, first - 1);
        mixClip(motion.walk, this.phase, g * this.armSwing, first, last);
        mixClip(motion.walk, this.phase, g, last + 1);
      }
      if (this.actBlend > 0.003 && ACT_CLIP[this.act]) {
        const act = motion[ACT_CLIP[this.act]], at = backAndForth(act, clipTime);
        const share = this.actBlend * this.actBlend * (3 - 2 * this.actBlend);
        mixClip(act, at, share * (1 - 0.7 * g), CLIP.CHEST, CLIP.CHEST); // (less of its stance while walking)
        mixClip(act, at, share, CLIP.HEAD, CLIP.HEAD);
        if (ONE_HANDED[this.act]) mixClip(act, at, share, CLIP.UPPER_ARM + 1, CLIP.HAND + 1, 2);
        else mixClip(act, at, share, CLIP.UPPER_ARM);
      }
    }

    // Out of breath the chest heaves, faster & further
    const breathe = Math.sin(this.time * 1.7) * 0.008 * idle;
    const heave = this.exertion * (0.5 + 0.5 * idle) * 0.045 * -Math.cos(this.breath);
    const chestLean = 0.012 + (0.018 * g + (0.065 + 0.035 * sprint) * run) * fwdLean
      + 0.2 * prepSquat * (1 - 0.5 * run) - 0.07 * airB * clamp01(vyNorm) + 1.15 * landNorm + this.slouch * (1 - run);
    if (own < 1) {
      joint(CLIP.CHEST, _qChest).premultiply(qY(_q, yaw));
      if (this.push) _qChest.premultiply(_q.setFromAxisAngle(_v.set(cosY, 0, -sinY), this.push * 1.3));
      if (this.bank) _qChest.premultiply(_q.setFromAxisAngle(_v.set(sinY, 0, cosY), this.bank));
      if (this.exertion > 0.02) _qChest.multiply(qX(_q, 0.1 * this.exertion * idle - heave));
      if (this.slouch) _qChest.multiply(qX(_q, this.slouch));
    }
    if (own > 0) {
      _qa.copy(_qPelvis)
        .multiply(qY(_q, -1.75 * this.pelvisYaw))
        .multiply(qX(_q, chestLean + breathe))
        .multiply(qZ(_q, -0.8 * this.pelvisRoll));
      if (own < 1) blend(_qChest, _qa, own);
      else _qChest.copy(_qa);
    }
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    const look = this.extras ? this.lookYaw * (1 - airB) : Math.sin(this.time * 0.37 + this.seed) * 0.22 * idle * idle;
    const headPitch = this.lookPitch + 0.015 * idle - 0.02 * run * (1 - this.back) * (1 - striding) - 0.16 * prepSquat - 0.04 * airB * clamp01(vyNorm) - 0.38 * landNorm;
    qY(_qa, yaw + this.headTurn + look).multiply(qX(_q, headPitch));
    if (own < 1) _qa.multiply(blend(joint(CLIP.HEAD, _q2), _q.identity(), own));
    this.writeBone(BONE.HEAD, _qa, this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v));

    // Arms off the clips: energetic "cheek-to-hip-pocket" pump in run; backswing -> upward punch
    // -> open downward sweep in jumps (or contralateral hurdle sail in running jumps); soft counterweight on landing
    const armSignal = lerp(this.arm, this.thighSplit, 0.65 * g);
    const armScale = this.armSwing * Math.max(g, 0.35 * smooth(0.4, 2.2, Math.abs(this.yawRate)));
    const fwdRun = run * (1 - 0.6 * this.back);
    const moveJump = smooth(0.75, 3.3, this.speed) * (1 - 0.45 * this.back);
    const backScale = 1 - 0.42 * this.back;
    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      if (own < 1) {
        joint(CLIP.UPPER_ARM + i, _qUpper);
        joint(CLIP.FOREARM + i, _q2);
        joint(CLIP.HAND + i, _qHand);
      }
      if (own > 0) {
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
        const abduction = 0.095 + run * (0.06 + 0.03 * sprint) + this.back * run * 0.05
          + 0.1 * prepSquat + airB * jumpAbd + landNorm * 1.65;
        const crossIn = -side * ((0.05 * g + (0.16 + 0.08 * sprint) * fwdRun) * Math.min(1.1, posD) * (1 - airB)
          + (0.1 * (1 - moveJump) + 0.18 * moveJump) * airB * Math.max(0, airFlex));
        const walkElbow = 0.16 * idle + 0.2 * g + 0.44 * posD;
        const runElbow = (1.14 + 0.08 * sprint) + posD * (0.38 + 0.1 * sprint) - negD * 0.1;
        const prepElbow = 0.42 * prepBackswing + 1.15 * prepDrive;
        const groundElbow = lerp(walkElbow, runElbow, fwdRun) + prepElbow + landNorm * 1.95 * (1 - 0.65 * run);
        const standAirElbow = (1.28 * launchUp + 0.48 * ascentArc) * (1 - 0.8 * descendReach) + 0.2 * descendReach;
        const runAirElbow = oppLead > 0 ? lerp(1.38, 1.1, descendReach) : lerp(0.95, 1.08, descendReach);
        const airElbow = lerp(standAirElbow, runAirElbow, moveJump);
        let elbow = lerp(groundElbow, airElbow, airB);
        if (this.strider) { // from the push into the jump without a snap
          elbow = this.elbow[i] += (elbow - this.elbow[i]) * _e045;
          flex = this.flex[i] += (flex - this.flex[i]) * _e045;
        }
        qZ(_qa, side * (abduction - ARM_BIND_ABDUCTION)).multiply(qY(_q, crossIn)).multiply(qX(_q, -flex));
        if (own < 1) {
          blend(_qUpper, _qa, own);
          blend(_q2, qX(_q, -elbow), own);
          blend(_qHand, _q.identity(), own);
        } else {
          _qUpper.copy(_qa);
          qX(_q2, -elbow);
          _qHand.identity();
        }
      }
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      _qUpper.premultiply(_qChest);
      this.writeBone(LIMB.upperArm[i], _qUpper, _shoulder);
      this.jointFrom(LIMB.upperArm[i], LIMB.forearm[i], _qUpper, _shoulder, _v);
      _q2.premultiply(_qUpper);
      this.writeBone(LIMB.forearm[i], _q2, _v);
      this.jointFrom(LIMB.forearm[i], LIMB.hand[i], _q2, _v, _ra);
      this.writeBone(LIMB.hand[i], _qHand.premultiply(_q2), _ra);
    }
  }

  /**
   * Riding a bicycle: `root` (Object3D) is the bike frame (pose in its parent's space, e.g. the scene), `crank` the
   * pedal crank angle. Seat, bars and bottom bracket in the frame's space (metres, +Z forward). `stand`: how far out of the
   * saddle (0 to 1), `brace`: weight over the bars, to skid, `tuck`: how low over them, out of the wind, `sway`: how far the
   * bicycle rocks under the rider (rad)
   */
  ride(root, crank, { seat, bars, gripHalf = 0.22, bracket, crankLength = 0.17, steering }, steer = 0, { stand = 0, brace = 0, tuck = 0, sway = 0 } = {}) {
    const s = this.s;
    this.gait = 0;
    this.run = 0;
    root.updateWorldMatrix(true, false);
    root.matrixWorld.decompose(_rootPos, _qRoot, _v);
    const toWorld = (local) => local.applyQuaternion(_qRoot).add(_rootPos);
    const up = Math.max(stand, brace);

    // Pelvis on the saddle, leaning forward, or over the pedals, rising & falling with them and staying upright as the
    // bicycle rocks; chest further forward, head up looking ahead
    _qUpright.copy(_qRoot).multiply(qZ(_q, -sway));
    qX(_qPelvis, lerp(0.66 + 0.14 * tuck, 0.66 - 0.1 * brace, up)).premultiply(_qUpright);
    _pelvis.set(-0.022 * Math.sin(crank) * stand * (1 - brace), lerp(seat.y + 0.055 * s, bracket.y + (0.765 + 0.014 * Math.cos(2 * crank)) * s - 0.05 * brace, up),
      lerp(seat.z + 0.03, bracket.z + 0.07 + 0.1 * brace, up)).applyQuaternion(_qUpright).add(_rootPos);
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);
    _qChest.copy(_qPelvis).multiply(qX(_q, 0.3 + 0.12 * tuck * (1 - up) + 0.06 * up)).multiply(qZ(_q, sway * 0.3));
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    // The head stays nearly level as the bicycle leans, and looks into the turn
    _fwd.set(0, 0, 1).applyQuaternion(_qRoot);
    const lean = Math.asin(Math.max(-1, Math.min(1, _v.set(1, 0, 0).applyQuaternion(_qUpright).y)));
    _qa.setFromAxisAngle(_fwd, -lean * 0.7).multiply(_qUpright).multiply(qY(_q, Math.max(-0.45, Math.min(0.45, steer * 0.4 - lean * 0.6)))).multiply(qX(_q, 0.06 + 0.06 * tuck));
    this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v);
    this.writeBone(BONE.HEAD, _qa, _v);

    // Hands on the grips (elbows out & down, the arms' front kept towards the bike's front), feet on the pedals
    // (knees over the feet)
    this.yaw = Math.atan2(_fwd.x, _fwd.z);
    const grip = fistGrip();
    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      // (fists over the grips, thumbs inwards)
      _target.set(side * gripHalf, bars.y + grip.up * s, bars.z - 0.018 - grip.back * s);
      _qHand.copy(grip.turn[i]);
      if (steer) {
        _q.setFromAxisAngle(steering.axis, steer);
        _target.sub(steering.point).applyQuaternion(_q).add(steering.point);
        _qHand.premultiply(_q);
      }
      toWorld(_target);
      _pole.set(side * (0.75 + 0.35 * tuck), -1, -0.4).applyQuaternion(_qRoot);
      this.limb(LIMB.upperArm[i], LIMB.forearm[i], _shoulder, _target, UPPER_ARM * s, FOREARM * s, _pole, _fwd, side * ARM_BIND_ABDUCTION);
      this.writeBone(LIMB.hand[i], _qHand.premultiply(_qRoot), _ankle);

      // pedals go round bottom, back, top, front as `crank` grows (pedalling forwards)
      const a = crank + (i === 0 ? 0 : Math.PI);
      const footPitch = this.pedalling[i] = 0.16 + 0.16 * Math.cos(a) - 0.1 * Math.sin(a);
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

  /**
   * Sitting in a vehicle: `root` (Object3D) is its frame. The top of the seat under the hips, where each hand & foot rests
   * (left, right) and how far the head is turned are given in the frame's space (metres, +Z forward).
   */
  sit(root, { seat, hands, feet, footPitch = 0, lookYaw = 0, lookPitch = 0.06, recline = 0.16 }) {
    const s = this.s;
    this.gait = 0;
    this.run = 0;
    root.updateWorldMatrix(true, false);
    root.matrixWorld.decompose(_rootPos, _qRoot, _v);
    const toWorld = (local) => local.applyQuaternion(_qRoot).add(_rootPos);

    qX(_qPelvis, -recline).premultiply(_qRoot);
    toWorld(_pelvis.set(seat.x, seat.y + 0.1 * s, seat.z));
    this.writeBone(BONE.PELVIS, _qPelvis, _pelvis);
    _qChest.copy(_qPelvis).multiply(qX(_q, recline * 0.55));
    this.writeBone(BONE.CHEST, _qChest, this.jointFrom(BONE.PELVIS, BONE.CHEST, _qPelvis, _pelvis, _chest));
    _qa.copy(_qRoot).multiply(qY(_q, lookYaw)).multiply(qX(_q, lookPitch));
    this.jointFrom(BONE.CHEST, BONE.HEAD, _qChest, _chest, _v);
    this.writeBone(BONE.HEAD, _qa, _v);
    this.headPosition = (this.headPosition || new THREE.Vector3()).copy(_v);
    this.headQuaternion = (this.headQuaternion || new THREE.Quaternion()).copy(_qa);

    _fwd.set(0, 0, 1).applyQuaternion(_qRoot);
    this.yaw = Math.atan2(_fwd.x, _fwd.z);
    for (let i = 0; i < 2; i++) {
      const side = SIDES[i];
      this.jointFrom(BONE.CHEST, LIMB.upperArm[i], _qChest, _chest, _shoulder);
      toWorld(_target.copy(hands[i]));
      _pole.set(side * 0.35, -1, -0.5).applyQuaternion(_qRoot);
      this.limb(LIMB.upperArm[i], LIMB.forearm[i], _shoulder, _target, UPPER_ARM * s, (FOREARM + 0.07) * s, _pole, _fwd, side * ARM_BIND_ABDUCTION);
      this.jointFrom(LIMB.forearm[i], LIMB.hand[i], _q2, _knee, _ra);
      this.writeBone(LIMB.hand[i], _q2.multiply(qY(_q, -side * 1.3)).multiply(qX(_q, 0.25)), _ra);

      toWorld(_target.copy(feet[i]));
      this.jointFrom(BONE.PELVIS, LIMB.thigh[i], _qPelvis, _pelvis, _hip);
      // The knees point up: with the thighs level, forwards alone would leave them to turn over
      _pole.set(0, 1, 0.25).applyQuaternion(_qRoot);
      _front.copy(_pole);
      const ankle = this.limb(LIMB.thigh[i], LIMB.shin[i], _hip, _target, THIGH * s, SHIN * s, _pole, _front, 0, 0.012);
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
  BONE as PERSON_BONES, PersonCrowd, PersonRig, PRONE_RISE, SUPINE_RISE,
  RISE_BLEND
};
