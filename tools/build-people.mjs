#!/usr/bin/env node
// Builds js/people.bin.gz & js/people.webp, the pedestrians' models, motion and textures, from Microsoft Rocketbox avatars (MIT) in the
// glTF conversion of https://github.com/ch-bas/rocketbox-threejs (MIT; its "mid" and "animations" release zips):
//
//   npm install --no-save @gltf-transform/core @gltf-transform/extensions meshoptimizer sharp three
//   node tools/build-people.mjs <folder of *.mid.glb> <folder of rocketbox-anims-*.glb> js/people
//
// Every avatar is brought onto the one skeleton of js/pedestrians.js: stood in its bind pose with its joints moved onto
// the skeleton's, its 80 bones gathered into 17 and two of them kept per vertex. Its three textures become one
// cell of the picture, with what may be dyed marked in alpha, and its mesh is simplified to three levels of detail.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptSimplifier, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { Matrix4, Quaternion, Vector3 } from 'three';

const [, , MODELS, CLIPS, OUT] = process.argv;
const PEOPLE = [
  ...['Female_Adult_01', 'Female_Adult_02', 'Female_Adult_03', 'Female_Adult_05', 'Female_Adult_06', 'Female_Adult_07', 'Female_Adult_08',
    'Female_Adult_09', 'Female_Adult_11', 'Female_Adult_12', 'Female_Adult_15', 'Female_Adult_17', 'Female_Party_02', 'Business_Female_01',
    'Business_Female_03'].map((name) => ({ name, female: 1 })),
  ...['Male_Adult_01', 'Male_Adult_02', 'Male_Adult_03', 'Male_Adult_04', 'Male_Adult_06', 'Male_Adult_07', 'Male_Adult_08', 'Male_Adult_10',
    'Male_Adult_12', 'Male_Adult_13', 'Male_Adult_14', 'Male_Adult_16', 'Male_Adult_17', 'Male_Adult_18', 'Business_Male_02', 'Business_Male_05',
    'Business_Male_07'].map((name) => ({ name, female: 0 }))
];
// Tops that can't be told from skin, or whose colours run into each other: not dyed
const KEEP = ['Female_Adult_01', 'Female_Adult_05', 'Female_Adult_06', 'Female_Adult_09', 'Business_Female_03', 'Business_Male_07', 'Male_Adult_12'];
const LEVELS = [ // [triangles, error allowed (of the height)]
  [6000, 0.002], [2800, 0.02], [900, 1]
];
const ATLAS = [1024, 512]; // of one person...
const GRID = [4, 8]; // ...and how many of them fill the picture
const AREA = { body: [0, 0, 512, 512], head: [512, 0, 512, 384], opacity: [512, 384, 512, 128] };
const PIXEL_PAD = 6;
const FPS = 15;

// The skeleton of js/pedestrians.js: bones, and joints in its bind pose
const BONES = ['PELVIS', 'CHEST', 'HEAD', 'UPPER_ARM_L', 'FOREARM_L', 'UPPER_ARM_R', 'FOREARM_R', 'THIGH_L', 'SHIN_L', 'FOOT_L', 'TOE_L', 'THIGH_R',
  'SHIN_R', 'FOOT_R', 'TOE_R', 'HAND_L', 'HAND_R'];
const B = Object.fromEntries(BONES.map((b, i) => [b, i]));
const BIND = [[0.2, 1.43], [0.18, 1.415]].map(([x, y]) => { // (the shoulders of men & women)
  const arm = (side, along) => [side * (x + Math.sin(0.14) * along), y - Math.cos(0.14) * along, -0.015];
  const joints = { PELVIS: [0, 0.96, 0], CHEST: [0, 1.12, -0.01], HEAD: [0, 1.52, -0.012] };
  for (const [side, S] of [[1, '_L'], [-1, '_R']]) {
    Object.assign(joints, {
      ['UPPER_ARM' + S]: arm(side, 0), ['FOREARM' + S]: arm(side, 0.3), ['HAND' + S]: arm(side, 0.555),
      ['THIGH' + S]: [side * 0.09, 0.92, 0], ['SHIN' + S]: [side * 0.09, 0.5, 0], ['FOOT' + S]: [side * 0.09, 0.08, 0], ['TOE' + S]: [side * 0.09, 0.02, 0.135]
    });
  }
  return BONES.map((b) => joints[b]);
});

// Which of them each bone of an avatar goes with: [bone, share] pairs
function gather(name) {
  const n = name.replace('Bip01 ', '').replace('Bip01', 'Pelvis');
  const side = n.startsWith('L ') ? '_L' : n.startsWith('R ') ? '_R' : '';
  const part = side ? n.slice(2) : n;
  if (/^(Pelvis|Footsteps)/.test(part)) return [[B.PELVIS, 1]];
  if (part === 'Spine') return [[B.PELVIS, 0.5], [B.CHEST, 0.5]];
  if (/^(Spine|Clavicle)/.test(part)) return [[B.CHEST, 1]];
  if (part === 'Neck') return [[B.CHEST, 0.4], [B.HEAD, 0.6]];
  const limb = { UpperArm: 'UPPER_ARM', Forearm: 'FOREARM', Hand: 'HAND', Finger: 'HAND', Thigh: 'THIGH', Calf: 'SHIN', Foot: 'FOOT', Toe: 'TOE' };
  if (side) for (const [k, b] of Object.entries(limb)) if (part.startsWith(k)) return [[B[b + side], 1]];
  return [[B.HEAD, 1]];
}

await Promise.all([MeshoptDecoder.ready, MeshoptSimplifier.ready, MeshoptEncoder.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const V = (a) => new Vector3().fromArray(a);
const local = (node) => new Matrix4().compose(V(node.getTranslation()), new Quaternion().fromArray(node.getRotation()), V(node.getScale()));

// --- Motion ---------------------------------------------------------------------------------------------------------

class Clip {
  constructor(animation) {
    this.tracks = new Map();
    this.duration = 0;
    for (const c of animation.listChannels()) {
      const s = c.getSampler(), times = s.getInput().getArray(), node = c.getTargetNode().getName();
      if (!this.tracks.has(node)) this.tracks.set(node, {});
      const values = [];
      for (let i = 0; i < times.length; i++) values.push(s.getOutput().getElement(i, []));
      this.tracks.get(node)[c.getTargetPath()] = { times, values };
      this.duration = Math.max(this.duration, times[times.length - 1]);
    }
  }
  at(node, path, time) {
    const t = this.tracks.get(node)?.[path];
    if (!t) return null;
    let i = 0;
    while (i < t.times.length - 2 && t.times[i + 1] < time) i++;
    if (t.times.length === 1) return t.values[0];
    const f = Math.min(1, Math.max(0, (time - t.times[i]) / (t.times[i + 1] - t.times[i])));
    if (path === 'rotation') return new Quaternion().fromArray(t.values[i]).slerp(new Quaternion().fromArray(t.values[i + 1]), f).toArray();
    return t.values[i].map((v, k) => v + (t.values[i + 1][k] - v) * f);
  }
}

/** World matrices of an avatar's nodes, by name, in its own pose or at a time of a clip */
function worlds(root, clip = null, time = 0) {
  const out = new Map();
  const visit = (node, parent) => {
    const m = local(node);
    const r = clip?.at(node.getName(), 'rotation', time);
    if (r) m.compose(V(node.getTranslation()), new Quaternion().fromArray(r), V(node.getScale()));
    m.premultiply(parent);
    out.set(node.getName(), m);
    for (const c of node.listChildren()) visit(c, m);
  };
  for (const n of root.listScenes()[0].listChildren()) visit(n, new Matrix4());
  return out;
}
const at = (w, name) => new Vector3().setFromMatrixPosition(w.get('Bip01 ' + name));

/** For each of the skeleton's bones, what takes the avatar's surface from the pose `w` onto the bind pose */
function toBind(w, female) {
  const joint = (b) => V(BIND[female][B[b]]);
  const out = [];
  // The trunk: stretched between the hips and the neck
  const hip = at(w, 'L Thigh').add(at(w, 'R Thigh')).multiplyScalar(0.5), neck = at(w, 'Neck');
  const hip2 = joint('THIGH_L').setX(0), neck2 = joint('HEAD');
  const k = (neck2.y - hip2.y) / (neck.y - hip.y);
  const lean = (neck2.z - hip2.z - (neck.z - hip.z)) / (neck.y - hip.y);
  const trunk = new Matrix4().set(1, 0, 0, -hip.x, 0, k, 0, hip2.y - hip.y * k, 0, lean, 1, hip2.z - hip.z - hip.y * lean, 0, 0, 0, 1);
  out[B.PELVIS] = out[B.CHEST] = trunk;
  out[B.HEAD] = new Matrix4().makeTranslation(neck2.clone().sub(neck));
  // A limb's length: turned the shortest way onto the skeleton's and stretched along it
  const segment = (a, b, a2, b2) => {
    const d = b.clone().sub(a), d2 = b2.clone().sub(a2), length = d.length(), length2 = d2.length();
    const q = new Quaternion().setFromUnitVectors(d.divideScalar(length), d2.divideScalar(length2));
    const s = length2 / length - 1; // I + s d2 d2^T
    const { x, y, z } = d2;
    const stretch = new Matrix4().set(1 + s * x * x, s * x * y, s * x * z, 0, s * x * y, 1 + s * y * y, s * y * z, 0, s * x * z, s * y * z, 1 + s * z * z, 0, 0, 0, 0, 1);
    return new Matrix4().makeTranslation(a2).multiply(stretch).multiply(new Matrix4().makeRotationFromQuaternion(q)).multiply(new Matrix4().makeTranslation(a.clone().negate()));
  };
  for (const [s, S] of [['L ', '_L'], ['R ', '_R']]) {
    const shoulder = at(w, s + 'UpperArm'), elbow = at(w, s + 'Forearm'), wrist = at(w, s + 'Hand');
    out[B['UPPER_ARM' + S]] = segment(shoulder, elbow, joint('UPPER_ARM' + S), joint('FOREARM' + S));
    const forearm = out[B['FOREARM' + S]] = segment(elbow, wrist, joint('FOREARM' + S), joint('HAND' + S));
    out[B['HAND' + S]] = new Matrix4().makeTranslation(joint('HAND' + S)).multiply(new Matrix4().makeRotationFromQuaternion(rotationOf(forearm)))
      .multiply(new Matrix4().makeTranslation(wrist.negate()));
    // The sole stays on the ground, so the skeleton's lower ankle sits inside the foot
    const hipJ = at(w, s + 'Thigh'), knee = at(w, s + 'Calf'), ankle = at(w, s + 'Foot'), toe = at(w, s + 'Toe0');
    const ankle2 = joint('FOOT' + S);
    out[B['THIGH' + S]] = segment(hipJ, knee, joint('THIGH' + S), joint('SHIN' + S));
    out[B['SHIN' + S]] = segment(knee, ankle, joint('SHIN' + S), ankle2.clone().setY(ankle.y));
    const turn = -Math.atan2(toe.x - ankle.x, toe.z - ankle.z);
    const foot = new Matrix4().makeTranslation(ankle2.x, 0, ankle2.z).multiply(new Matrix4().makeRotationY(turn)).multiply(new Matrix4().makeTranslation(-ankle.x, 0, -ankle.z));
    out[B['FOOT' + S]] = out[B['TOE' + S]] = foot;
  }
  return out;
}
function rotationOf(m) { // of a matrix that may also stretch: the nearest rotation, by averaging with the inverse transpose
  const r = m.clone().setPosition(0, 0, 0);
  for (let i = 0; i < 12; i++) {
    const t = r.clone().invert().transpose();
    r.elements.forEach((v, k) => { r.elements[k] = (v + t.elements[k]) / 2; });
  }
  return new Quaternion().setFromRotationMatrix(r);
}

// The avatar's bone that each of the skeleton's follows
const SOURCE = { PELVIS: 'Pelvis', CHEST: 'Spine2', HEAD: 'Head', UPPER_ARM_L: 'L UpperArm', FOREARM_L: 'L Forearm', HAND_L: 'L Hand', UPPER_ARM_R: 'R UpperArm',
  FOREARM_R: 'R Forearm', HAND_R: 'R Hand', THIGH_L: 'L Thigh', SHIN_L: 'L Calf', FOOT_L: 'L Foot', THIGH_R: 'R Thigh', SHIN_R: 'R Calf', FOOT_R: 'R Foot' };
const CLIP_LIST = [['walk'], ['stroll'], ['idle'], ['idle_look_around'], ['talk', 0, 14], ['listen', 0, 14], ['phone_text', 4, 14], ['phone_talk', 4, 14], ['drink', 0, 12]];
const CLIP_BONES = ['PELVIS', 'CHEST', 'HEAD', 'UPPER_ARM_L', 'FOREARM_L', 'HAND_L', 'UPPER_ARM_R', 'FOREARM_R', 'HAND_R'];

// --- Textures -------------------------------------------------------------------------------------------------------

const srgb = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Calls back for every texel of `size` that a triangle covers, with its barycentric coordinates */
function rasterize(size, uv, tri, callback) {
  const [w, h] = size;
  const p = tri.map((i) => [uv[i * 2] * w - 0.5, uv[i * 2 + 1] * h - 0.5]);
  const x0 = Math.max(0, Math.ceil(Math.min(p[0][0], p[1][0], p[2][0]) - 1)), x1 = Math.min(w - 1, Math.floor(Math.max(p[0][0], p[1][0], p[2][0]) + 1));
  const y0 = Math.max(0, Math.ceil(Math.min(p[0][1], p[1][1], p[2][1]) - 1)), y1 = Math.min(h - 1, Math.floor(Math.max(p[0][1], p[1][1], p[2][1]) + 1));
  const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[2][0] - p[0][0]) * (p[1][1] - p[0][1]);
  if (Math.abs(area) < 1e-9) return;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const a = ((p[1][0] - x) * (p[2][1] - y) - (p[2][0] - x) * (p[1][1] - y)) / area;
    const b = ((p[2][0] - x) * (p[0][1] - y) - (p[0][0] - x) * (p[2][1] - y)) / area;
    const c = 1 - a - b;
    if (a > -0.02 && b > -0.02 && c > -0.02) callback(x, y, a, b, c);
  }
}
/** Spreads the colours of the covered texels over their surroundings, so that filtering never reaches the background */
function pad(rgba, w, h, covered, times) {
  for (let n = 0; n < times; n++) {
    const next = covered.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (covered[i]) continue;
      const sum = [0, 0, 0, 0];
      let count = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h || !covered[Y * w + X]) continue;
        for (let c = 0; c < 4; c++) sum[c] += rgba[(Y * w + X) * 4 + c];
        count++;
      }
      if (!count) continue;
      for (let c = 0; c < 4; c++) rgba[i * 4 + c] = sum[c] / count;
      next[i] = 1;
    }
    covered.set(next);
  }
}
/** Pads a little, then gives the rest the average colour, for the smaller mipmaps */
function fill(rgba, w, h, covered) {
  pad(rgba, w, h, covered, PIXEL_PAD);
  const sum = [0, 0, 0];
  let count = 0;
  covered.forEach((yes, i) => {
    if (!yes) return;
    for (let c = 0; c < 3; c++) sum[c] += rgba[i * 4 + c];
    count++;
  });
  covered.forEach((yes, i) => { if (!yes) rgba.set([sum[0] / count, sum[1] / count, sum[2] / count, 128], i * 4); });
}
function hsv(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const h = d === 0 ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, mx ? d / mx : 0, mx / 255];
}

// --- Avatars --------------------------------------------------------------------------------------------------------

const clips = {};
const clipFiles = {};
for (const g of ['female', 'male']) {
  clipFiles[g] = await io.read(join(CLIPS, `rocketbox-anims-${g}.glb`));
  clips[g] = Object.fromEntries(clipFiles[g].getRoot().listAnimations().map((a) => [a.getName(), new Clip(a)]));
}

async function convert({ name, female }) {
  const doc = await io.read(join(MODELS, name + '.mid.glb'));
  const root = doc.getRoot();
  const idle = clips[female ? 'female' : 'male'].idle;
  const w = worlds(root, idle, 0);
  const map = toBind(w, female);
  const mesh = { position: [], normal: [], uv: [], skin: [], part: [], tris: [] };
  const atlas = new Uint8Array(ATLAS[0] * ATLAS[1] * 4);
  const areas = {};
  for (const node of root.listNodes()) {
    const m = node.getMesh(), skin = node.getSkin();
    if (!m || !skin) continue;
    const joints = skin.listJoints(), ibm = skin.getInverseBindMatrices();
    const skins = joints.map((j, i) => w.get(j.getName()).clone().multiply(new Matrix4().fromArray(ibm.getElement(i, []))));
    const shares = joints.map((j) => gather(j.getName()));
    // Each joint's matrix onto the bind pose, blended where it goes with two bones
    const full = skins.map((s, i) => {
      const e = new Matrix4().elements.map(() => 0);
      for (const [b, share] of shares[i]) map[b].clone().multiply(s).elements.forEach((v, k) => { e[k] += v * share; });
      return new Matrix4().fromArray(e);
    });
    for (const prim of m.listPrimitives()) {
      const kind = prim.getMaterial().getName().split('_').pop();
      const area = AREA[kind], first = mesh.part.length;
      const P = prim.getAttribute('POSITION'), N = prim.getAttribute('NORMAL'), U = prim.getAttribute('TEXCOORD_0'), J = prim.getAttribute('JOINTS_0'), W = prim.getAttribute('WEIGHTS_0');
      const texInfo = prim.getMaterial().getBaseColorTextureInfo()?.getExtension('KHR_texture_transform');
      const scale = texInfo?.getScale() ?? [1, 1], offset = texInfo?.getOffset() ?? [0, 0];
      const uv = [];
      for (let i = 0; i < P.getCount(); i++) {
        const j = J.getElement(i, []), wt = W.getElement(i, []);
        const total = wt[0] + wt[1] + wt[2] + wt[3];
        const p = new Vector3(), n = new Vector3(), bones = new Map();
        for (let c = 0; c < 4; c++) {
          if (!wt[c]) continue;
          const k = wt[c] / total;
          p.addScaledVector(V(P.getElement(i, [])).applyMatrix4(full[j[c]]), k);
          n.addScaledVector(V(N.getElement(i, [])).transformDirection(full[j[c]]), k);
          for (const [b, share] of shares[j[c]]) bones.set(b, (bones.get(b) ?? 0) + k * share);
        }
        const top = [...bones].sort((a, b) => b[1] - a[1]).slice(0, 2);
        if (top.length < 2) top.push([top[0][0], 0]);
        mesh.position.push(p.x, p.y, p.z);
        // Cards of hair are lit as the head they lie on, not as the sheets they are
        if (kind === 'opacity') n.set(p.x, p.y - 1.62, p.z + 0.01);
        n.normalize();
        mesh.normal.push(n.x, n.y, n.z);
        mesh.skin.push(top[0][0], top[1][0], top[1][1] / (top[0][1] + top[1][1]));
        const u = U.getElement(i, []);
        uv.push(u[0] * scale[0] + offset[0], u[1] * scale[1] + offset[1]); // (quantized, undone by a texture transform)
        mesh.uv.push((area[0] + uv[i * 2] * area[2]) / ATLAS[0], (area[1] + uv[i * 2 + 1] * area[3]) / ATLAS[1]);
        mesh.part.push(kind === 'opacity' ? 1 : 0);
      }
      const index = prim.getIndices().getArray();
      const covered = new Uint8Array(area[2] * area[3]);
      const image = await sharp(prim.getMaterial().getBaseColorTexture().getImage()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const { width, height } = image.info, source = image.data;
      if (kind === 'opacity') { // colour under the clear parts, from the hair next to them
        const solid = new Uint8Array(width * height).map((_, i) => (source[i * 4 + 3] > 40 ? 1 : 0)), alpha = source.slice();
        pad(source, width, height, solid, 12);
        for (let i = 3; i < source.length; i += 4) source[i] = alpha[i];
      }
      const pixels = new Uint8Array(await sharp(source, { raw: { width, height, channels: 4 } }).resize(area[2], area[3], { kernel: 'mitchell', fit: 'fill' }).raw().toBuffer());
      const heights = new Float32Array(area[2] * area[3]), limb = new Uint8Array(area[2] * area[3]);
      for (let t = 0; t < index.length; t += 3) {
        const tri = [index[t], index[t + 1], index[t + 2]];
        rasterize([area[2], area[3]], uv, tri, (x, y, a, b, c) => {
          const i = y * area[2] + x;
          covered[i] = 1;
          const [p0, p1, p2] = tri.map((v) => mesh.position[(first + v) * 3 + 1]);
          heights[i] = a * p0 + b * p1 + c * p2;
          const bone = mesh.skin[(first + tri[0]) * 3];
          limb[i] = bone >= B.HAND_L ? 1 : bone === B.UPPER_ARM_L || bone === B.UPPER_ARM_R || bone === B.FOREARM_L || bone === B.FOREARM_R || bone === B.CHEST ? 2
            : [B.FOOT_L, B.FOOT_R, B.TOE_L, B.TOE_R].includes(bone) ? 3 : 4;
        });
        mesh.tris.push(first + tri[0], first + tri[1], first + tri[2]);
        if (kind === 'opacity') mesh.back = (mesh.back ?? []).concat([first + tri[0], first + tri[2], first + tri[1]]);
      }
      areas[kind] = { pixels, covered, heights, limb, area };
    }
  }
  dye(areas, mesh, KEEP.includes(name));
  for (const { pixels, covered, area } of Object.values(areas)) {
    if (area !== AREA.opacity) fill(pixels, area[2], area[3], covered);
    for (let y = 0; y < area[3]; y++) atlas.set(pixels.subarray(y * area[2] * 4, (y + 1) * area[2] * 4), ((area[1] + y) * ATLAS[0] + area[0]) * 4);
  }
  return { mesh, atlas, w, map, levels: LEVELS.map((l, i) => simplify(mesh, l, i)), tone: mesh.tone };
}

/** Marks in alpha what may be dyed: above a half the top, below it the trousers or skirt, neither for skin & shoes */
function dye({ body, head }, mesh, keepTop) {
  // Skin, by the face's: the median colour between eyes and mouth
  const { pixels, area } = head, face = [[], [], []];
  for (let y = 0.33; y < 0.44; y += 0.01) for (let x = 0.42; x < 0.58; x += 0.01) {
    const i = (Math.floor(y * area[3]) * area[2] + Math.floor(x * area[2])) * 4;
    for (let c = 0; c < 3; c++) face[c].push(pixels[i + c]);
  }
  const skin = face.map((v) => v.sort((a, b) => a - b)[v.length >> 1]);
  const [sh, ss, sv] = hsv(...skin);
  mesh.skinTone = skin;
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 128;
  const n = body.covered.length, mark = new Float32Array(n);
  const tone = { 1: [0, 0, 0, 0], [-1]: [0, 0, 0, 0] };
  // Of the rest, what is surely the top or on the legs, by the bones it goes with, tells what the main cloth of either
  // looks like; that is what is dyed, also further down the sleeves, over the shoes & about the waist
  const TOP_SIDE = 1, LEG_SIDE = -1, EITHER = 2, SLEEVE = 3, SHOE = 4;
  const where = new Int8Array(n), look = new Float32Array(n * 3), sure = { [TOP_SIDE]: [], [LEG_SIDE]: [] };
  for (let i = 0; i < n; i++) {
    if (!body.covered[i]) continue;
    const rgb = body.pixels.subarray(i * 4, i * 4 + 3), [h, sat, v] = hsv(...rgb);
    const dh = Math.abs(((h - sh + 540) % 360) - 180);
    if (dh < 13 && Math.abs(sat - ss) < 0.24 && v > sv * 0.45 && v < sv * 1.5) continue;
    const [r, g, b] = [...rgb].map((c) => (c / 255) ** 2.2 + 0.004), sum = r + g + b;
    look.set([Math.log(sum) * 0.16, (r / sum) * 3, (b / sum) * 3], i * 3);
    const y = body.heights[i], limb = body.limb[i];
    where[i] = limb === 1 ? SLEEVE : limb === 3 ? SHOE : limb === 2 && y > 1.04 ? TOP_SIDE : y > 0.86 ? EITHER : y > 0.2 ? LEG_SIDE : SHOE;
  }
  // What hangs together in the picture is cut from one cloth: an island that is surely one of them is all of it
  const seen = new Uint8Array(n), width = body.area[2];
  for (let from = 0; from < n; from++) {
    if (!body.covered[from] || seen[from]) continue;
    const island = [from], amount = { [TOP_SIDE]: 0, [LEG_SIDE]: 0 };
    seen[from] = 1;
    for (let k = 0; k < island.length; k++) {
      const i = island[k];
      if (where[i] in amount) amount[where[i]]++;
      for (const j of [i - 1, i + 1, i - width, i + width]) if (j >= 0 && j < n && body.covered[j] && !seen[j]) { seen[j] = 1; island.push(j); }
    }
    const side = amount[TOP_SIDE] > amount[LEG_SIDE] ? TOP_SIDE : LEG_SIDE;
    if (amount[side] > 200 && amount[side] > 8 * amount[-side]) for (const i of island) if (where[i]) where[i] = side;
  }
  where.forEach((side, i) => sure[side]?.push(i));
  const far = (i, c) => Math.hypot(look[i * 3] - c[0], look[i * 3 + 1] - c[1], look[i * 3 + 2] - c[2]);
  const main = {};
  for (const side of [TOP_SIDE, LEG_SIDE]) { // the larger of two groups of alike texels, or both where they are close
    const list = sure[side];
    if (keepTop && side === TOP_SIDE) continue;
    if (list.length < 800) continue;
    const by = list.slice().sort((a, b) => look[a * 3] - look[b * 3]);
    let c = [0.15, 0.85].map((q) => [...look.subarray(by[Math.floor(q * by.length)] * 3).subarray(0, 3)]), size;
    for (let pass = 0; pass < 12; pass++) {
      const sum = [[0, 0, 0], [0, 0, 0]];
      size = [0, 0];
      for (const i of list) {
        const k = far(i, c[0]) < far(i, c[1]) ? 0 : 1;
        for (let a = 0; a < 3; a++) sum[k][a] += look[i * 3 + a];
        size[k]++;
      }
      c = c.map((old, k) => (size[k] ? sum[k].map((v) => v / size[k]) : old));
    }
    const apart = Math.hypot(...c[0].map((v, a) => v - c[1][a])), k = size[0] > size[1] ? 0 : 1;
    main[side] = apart > 0.28 && side === TOP_SIDE ? { colour: c[k], other: c[1 - k] } : { colour: c[0].map((v, a) => (v * size[0] + c[1][a] * size[1]) / list.length), other: null };
  }
  const like = (i, side) => {
    const m = main[side];
    if (!m) return Infinity;
    const d = far(i, m.colour);
    return m.other && far(i, m.other) < d ? Infinity : d;
  };
  for (let i = 0; i < n; i++) {
    const w = where[i];
    if (!w) continue;
    const top = w === LEG_SIDE || w === SHOE ? Infinity : like(i, TOP_SIDE), legs = w === TOP_SIDE || w === SLEEVE ? Infinity : like(i, LEG_SIDE);
    const near = Math.min(top, legs), limit = w === TOP_SIDE ? 0.6 : w === LEG_SIDE ? 0.8 : w === SHOE ? 0.16 : 0.2;
    mark[i] = near < limit && top < Infinity && top < legs * 1.6 + 0.06 ? 1 : near < limit ? -1 : 0;
  }
  // (a few stray texels of either kind go with their neighbours)
  const [w, h] = [body.area[2], body.area[3]];
  let m = mark;
  for (let pass = 0; pass < 3; pass++) {
    const next = m.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!body.covered[i]) continue;
      const votes = { 0: 0, 1: 0, [-1]: 0 };
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const X = x + dx, Y = y + dy;
        if (X >= 0 && Y >= 0 && X < w && Y < h && body.covered[Y * w + X]) votes[m[Y * w + X]]++;
      }
      next[i] = votes[1] >= votes[0] && votes[1] >= votes[-1] ? 1 : votes[-1] >= votes[0] ? -1 : 0;
    }
    m = next;
  }
  for (let i = 0; i < n; i++) {
    body.pixels[i * 4 + 3] = m[i] > 0 ? 250 : m[i] < 0 ? 6 : 128;
    if (m[i] && body.covered[i]) {
      const t = tone[m[i]];
      const lum = srgb(...[0, 1, 2].map((c) => (body.pixels[i * 4 + c] / 255) ** 2.2));
      t[0] += lum;
      t[1]++;
    }
  }
  mesh.tone = [1, -1].map((k) => (tone[k][1] > 400 ? tone[k][0] / tone[k][1] : 0));
}

/** One level of detail: { vertices, indices }, in the order that suits a GPU's caches */
function simplify(mesh, [triangles, error], level) {
  const count = mesh.part.length;
  let tris = Uint32Array.from(mesh.back && level < 2 ? [...mesh.tris, ...mesh.back] : mesh.tris);
  const positions = Float32Array.from(mesh.position);
  if (tris.length / 3 > triangles) {
    const attributes = new Float32Array(count * 5);
    for (let i = 0; i < count; i++) {
      attributes.set(mesh.normal.slice(i * 3, i * 3 + 3), i * 5);
      attributes.set(mesh.uv.slice(i * 2, i * 2 + 2), i * 5 + 3);
    }
    const face = Uint8Array.from({ length: count }, (_, i) => (level === 2 && mesh.skin[i * 3] === B.HEAD && !mesh.part[i] && mesh.position[i * 3 + 2] > 0.03 ? 6 : 0)); // (keep its seams, and more of it)
    const weights = level === 0 ? [0.3, 0.3, 0.3, 2, 2] : level === 1 ? [0.2, 0.2, 0.2, 1, 1] : [0.1, 0.1, 0.1, 1.5, 1.5];
    let r = MeshoptSimplifier.simplifyWithAttributes(tris, positions, 3, attributes, 5, weights, face, triangles * 3, error, level ? ['Prune', 'Permissive'] : ['Prune']);
    if (level && r[0].length > triangles * 3 * 1.15) r = MeshoptSimplifier.simplifyWithAttributes(tris, positions, 3, attributes, 5, weights.map((v) => v * 0.1), face, triangles * 3, 1, ['Prune', 'Permissive']);
    if (level && r[0].length > triangles * 3 * 1.15) r = MeshoptSimplifier.simplifySloppy(tris, positions, 3, null, triangles * 3, 1);
    tris = r[0];
  }
  const indices = Uint32Array.from(tris);
  const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, true);
  const vertices = new Array(unique);
  remap.forEach((to, from) => { if (to !== 0xffffffff) vertices[to] = from; });
  return { vertices, indices };
}

// --- File -----------------------------------------------------------------------------------------------------------

const quantize = (v, n) => Math.round(Math.max(-1, Math.min(1, v)) * n);
const sections = [], header = { people: [], levels: [], clips: [{}, {}], bones: BONES, clipBones: CLIP_BONES, fps: FPS, atlas: ATLAS };
let offset = 0;
function put(array) {
  const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength), start = offset;
  sections.push(bytes);
  offset += bytes.length;
  const over = offset % 4;
  if (over) { sections.push(Buffer.alloc(4 - over)); offset += 4 - over; }
  return [start, bytes.length];
}

const only = process.env.ONLY?.split(',');
const people = [];
for (const p of PEOPLE) if (!only || only.includes(p.name)) {
  const a = await convert(p);
  people.push(a);
  const ys = a.mesh.position.filter((_, i) => i % 3 === 1);
  console.log(p.name, a.levels.map((l) => `${l.vertices.length}v ${l.indices.length / 3}t`).join(', '), 'top', Math.max(...ys).toFixed(3), 'low', Math.min(...ys).toFixed(3), 'tone', a.tone.map((x) => x.toFixed(2)).join(' '));
  if (process.env.DEBUG) await sharp(a.atlas, { raw: { width: ATLAS[0], height: ATLAS[1], channels: 4 } }).png().toFile(`${process.env.DEBUG}/${p.name}.png`);
}
for (let level = 0; level < LEVELS.length; level++) {
  const vertices = people.reduce((n, a) => n + a.levels[level].vertices.length, 0), indices = people.reduce((n, a) => n + a.levels[level].indices.length, 0);
  const position = new Int16Array(vertices * 4), normal = new Int8Array(vertices * 4), uv = new Uint16Array(vertices * 2), skin = new Uint8Array(vertices * 4);
  const index = new Uint32Array(indices), ranges = [];
  let v = 0, t = 0;
  people.forEach(({ mesh, levels }, who) => {
    const l = levels[level], base = v;
    ranges.push([t, l.indices.length]);
    for (const i of l.indices) index[t++] = base + i;
    for (const i of l.vertices) {
      for (let c = 0; c < 3; c++) {
        position[v * 4 + c] = quantize(mesh.position[i * 3 + c] / 2, 32767);
        normal[v * 4 + c] = quantize(mesh.normal[i * 3 + c], 127);
      }
      position[v * 4 + 3] = mesh.part[i]; // 1: hair that alpha cuts out
      for (let c = 0; c < 2; c++) uv[v * 2 + c] = Math.round(Math.max(0, Math.min(1, (mesh.uv[i * 2 + c] + (c ? Math.floor(who / GRID[0]) : who % GRID[0])) / GRID[c])) * 65535);
      skin.set([mesh.skin[i * 3], mesh.skin[i * 3 + 1], Math.round(mesh.skin[i * 3 + 2] * 255), who], v * 4);
      v++;
    }
  });
  header.levels.push({ vertices, position: put(position), normal: put(normal), uv: put(uv), skin: put(skin), index: put(index), ranges });
}
for (const [i, a] of people.entries()) {
  const p = PEOPLE.filter((x) => !only || only.includes(x.name))[i];
  header.people.push({ name: p.name, female: p.female, tone: a.tone.map((x) => +x.toFixed(3)), skin: a.mesh.skinTone });
}
// Motion: the turn of each bone from the bind pose, in the person's own space
for (const g of ['female', 'male']) {
  const root = clipFiles[g].getRoot(), female = g === 'female' ? 1 : 0;
  const rest = worlds(root, clips[g].idle, 0), map = toBind(rest, female);
  const out = header.clips[female];
  for (const [name, from = 0, seconds = Infinity] of CLIP_LIST) {
    const clip = clips[g][name], length = Math.min(clip.duration - from, seconds), frames = Math.round(length * FPS) + 1;
    const data = new Int16Array(frames * CLIP_BONES.length * 4), feet = [];
    for (let f = 0; f < frames; f++) {
      const w = worlds(root, clip, from + (f / (frames - 1)) * length);
      CLIP_BONES.forEach((b, k) => {
        const q0 = new Quaternion().setFromRotationMatrix(rest.get('Bip01 ' + SOURCE[b])), q = new Quaternion().setFromRotationMatrix(w.get('Bip01 ' + SOURCE[b]));
        q.multiply(q0.invert()).multiply(rotationOf(map[B[b]]).invert()); // vertices: rest -> bind is `map`
        q.toArray().forEach((v, c) => { data[(f * CLIP_BONES.length + k) * 4 + c] = quantize(v, 32767); });
      });
      feet.push(['L Foot', 'R Foot'].map((b) => at(w, b).sub(at(w, 'Pelvis')).toArray().map((x) => +x.toFixed(3))));
    }
    out[name] = { frames, length: +length.toFixed(3), data: put(data), ...(name === 'walk' || name === 'stroll' ? { feet } : {}) };
  }
}
let head = Buffer.from(JSON.stringify(header));
head = Buffer.concat([head, Buffer.alloc((4 - (head.length % 4)) % 4, 32)]);
const start = Buffer.alloc(8);
start.write('NYP1', 0, 'latin1');
start.writeUInt32LE(head.length, 4);
const file = Buffer.concat([start, head, ...sections]);
const packed = gzipSync(file, { level: 9 });
writeFileSync(OUT + '.bin.gz', packed);
const picture = new Uint8Array(ATLAS[0] * GRID[0] * ATLAS[1] * GRID[1] * 4), row = ATLAS[0] * 4;
people.forEach(({ atlas }, who) => {
  const x = who % GRID[0], y = Math.floor(who / GRID[0]) * ATLAS[1];
  for (let i = 0; i < ATLAS[1]; i++) picture.set(atlas.subarray(i * row, (i + 1) * row), ((y + i) * GRID[0] + x) * row);
});
const { size } = await sharp(picture, { raw: { width: ATLAS[0] * GRID[0], height: ATLAS[1] * GRID[1], channels: 4 } }).webp({ quality: 78, alphaQuality: 80, effort: 5 }).toFile(OUT + '.webp');
console.log('geometry & motion', file.length, 'gzip', packed.length, 'picture', size);
