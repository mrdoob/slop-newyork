import * as THREE from 'three/webgpu';
import { Fn, attribute, cross, mix, normalLocal, smoothstep, step, texture, uv, varying, vec2, vec3, abs } from 'three/tsl';
import { cityUniforms, withPreviousPosition } from './tsl-materials.js';
import { pack } from './cars.js';
import { MODELS, GLOW, PICTURE, modelObject, paintSidewalkPrints } from './sidewalk-models.js';
import { POLE_MODELS } from './street-lights.js';
import { partsOf } from './sidewalk-sites.js';

let _material = null;
/**
 * One material for them all. Vertices say what they are made of, like the cars' (cars.js); per instance: objectPlace (position
 * & size), objectTurn (a quaternion), objectStretch (along x & z), objectPaint (linear rgb & which of four prints it has).
 */
function createSidewalkObjectMaterial() {
  if (_material) return _material;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PICTURE;
  paintSidewalkPrints(canvas.getContext('2d'));
  const prints = new THREE.CanvasTexture(canvas);
  prints.colorSpace = THREE.SRGBColorSpace;
  prints.anisotropy = 8;

  const material = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide });
  material.name = 'SidewalkObjects';
  const place = attribute('objectPlace', 'vec4'), turn = attribute('objectTurn', 'vec4'), stretch = attribute('objectStretch', 'vec2'), paint = attribute('objectPaint', 'vec4');
  const turned = (v) => v.add(cross(turn.xyz, cross(turn.xyz, v).add(v.mul(turn.w))).mul(2));
  const shape = attribute('position', 'vec3');
  material.positionNode = Fn(() => {
    const along = vec3(stretch.x, 1, stretch.y);
    normalLocal.assign(turned(attribute('normal', 'vec4').xyz.div(along).normalize()));
    return withPreviousPosition(turned(shape.mul(along).mul(place.w)).add(place.xyz));
  })();
  const tint = attribute('tint', 'vec4'), finish = attribute('finish', 'vec4'), at = uv();
  const choice = step(0.0605, at.y).mul(step(at.y, 0.5)).mul(paint.w).mul(0.25);
  const printed = texture(prints, varying(at.add(vec2(choice, 0)), 'vSidewalkPrint')).rgb;
  // Street dirt, splashed up from the pavement
  const dirt = smoothstep(0.35, 0, shape.y).mul(0.4);
  const base = tint.xyz.mul(tint.xyz).mul(mix(vec3(1), paint.xyz, tint.w));
  const color = varying(mix(base, vec3(0.1, 0.09, 0.08), dirt), 'vSidewalkColor').mul(printed).toVar();
  const skin = varying(vec2(finish.x.add(dirt.mul(0.4)).min(1), finish.y), 'vSidewalkFinish');
  const night = smoothstep(0.45, 1.1, cityUniforms.uInteriorGlow), id = finish.z.mul(15);
  const glow = varying(step(abs(id.sub(GLOW.LAMP)), 0.5).mul(night.mul(2.2)).add(step(abs(id.sub(GLOW.SCREEN)), 0.5).mul(night.mul(0.5).add(0.5))).mul(finish.w), 'vSidewalkGlow');
  material.colorNode = color;
  material.roughnessNode = skin.x;
  material.metalnessNode = skin.y;
  material.emissiveNode = color.mul(glow);
  return (_material = material);
}

const STRIDE = 16; // floats an instance: four vec4s, the third half empty
/** Room for `max` instances of a model, close by or far away */
class ObjectBatch {
  constructor(name, far, max) {
    this.count = 0;
    this.max = max;
    const geometry = pack([[modelObject(name, far, name in POLE_MODELS ? POLE_MODELS : MODELS)]]);
    // (interleaved: WebGPU allows 8 vertex buffers)
    this.data = new THREE.InstancedInterleavedBuffer(new Float32Array(max * STRIDE), STRIDE);
    ['objectPlace', 'objectTurn', 'objectStretch', 'objectPaint'].forEach((key, i) => geometry.setAttribute(key, new THREE.InterleavedBufferAttribute(this.data, key === 'objectStretch' ? 2 : 4, i * 4)));
    this.mesh = new THREE.Mesh(geometry, createSidewalkObjectMaterial());
    Object.assign(this.mesh, { name: `Sidewalk-${name}-${far ? 'far' : 'near'}`, receiveShadow: true, frustumCulled: false, matrixAutoUpdate: false, count: 0, visible: false });
  }

  /** `item`: { x, y, z, q (quaternion), size, sx, sz (stretched), paint, print } */
  write(i, { x, y, z, q, size = 1, sx = 1, sz = 1, paint, print = 0 }) {
    const a = this.data.array, o = i * STRIDE;
    a[o] = x; a[o + 1] = y; a[o + 2] = z; a[o + 3] = size;
    a[o + 4] = q.x; a[o + 5] = q.y; a[o + 6] = q.z; a[o + 7] = q.w;
    a[o + 8] = sx; a[o + 9] = sz;
    a[o + 12] = paint.r; a[o + 13] = paint.g; a[o + 14] = paint.b; a[o + 15] = print;
  }

  add(item) {
    if (this.count === this.max) return;
    item.batch = this;
    item.index = this.count;
    this.write(this.count++, item);
  }

  /** Writes an item again that has moved */
  move(item) {
    if (item.batch !== this || item.index >= this.count) return;
    this.write(item.index, item);
    this.data.addUpdateRange(item.index * STRIDE, STRIDE);
    this.data.needsUpdate = true;
  }

  end() {
    this.mesh.count = this.count;
    this.mesh.visible = this.count > 0;
    if (!this.count) return;
    this.data.clearUpdateRanges();
    this.data.addUpdateRange(0, this.count * STRIDE);
    this.data.needsUpdate = true;
  }
}

// ---- Around the camera ----------------------------------------------------------------------------------------------------

const NEAR = 34; // m from the camera up to which things have all their detail, and cast a shadow
const STEP = 5; // m the camera moves before they are chosen again
const CELL = 32;
// How far off each kind is still drawn, down to a few pixels (m)
const RANGE = { shed: 520, kitchen: 280, cart: 280, kiosk: 280, newsbox: 190, mailbox: 190, rack: 170, tub: 170, basket: 160, tables: 160, pile: 150, produce: 150, flowers: 150, board: 130, signalDetail: 60, octagonalDetail: 60, crookDetail: 60 };
// The most there are of each around any place on the island, near & far
const ROOM = {
  bag0: [40, 240], bag1: [40, 230], bag2: [34, 190], cartons: [10, 34], basket: [16, 84], newsbox: [40, 156], mailbox: [2, 6], rack: [28, 134], bicycle: [28, 120], tub: [20, 60],
  trough: [14, 42], table: [16, 46], chair: [32, 92], board: [6, 18], produce: [6, 10], flowers: [4, 10], cart: [6, 30], kitchen: [5, 20], kiosk: [6, 32], shed: [150, 680], shedEnd: [14, 130],
  signalDetail: [8], octagonalDetail: [48], crookDetail: [48] // (only from close by, over shapes that always show: street-lights.js)
};

const _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
const _contact = { nx: 0, nz: 0, depth: 0 };
const GRAVITY = 9.8;

class SidewalkObjects {
  constructor(sites) {
    this.group = new THREE.Group();
    this.group.name = 'SidewalkObjects';
    this.batches = {};
    for (const name of Object.keys(ROOM)) {
      this.batches[name] = ROOM[name].map((max, far) => new ObjectBatch(name, !!far, max));
      this.batches[name][0].mesh.castShadow = name in MODELS;
    }
    this.batches.shed[1].mesh.castShadow = this.batches.shedEnd[1].mesh.castShadow = true;
    this.all = Object.values(this.batches).flat();
    for (const { mesh } of this.all) {
      if (mesh !== this.all[0].mesh) mesh.userData.sharesPipelineWith = this.all[0].mesh;
      this.group.add(mesh);
    }
    // One of them is always there, out of sight, for its shaders to be compiled with the others
    this.hidden = { x: 0, y: -900, z: 0, q: new THREE.Quaternion(), paint: new THREE.Color() };
    // Sites by how far they show, then by cell
    this.fields = new Map();
    for (const site of sites) {
      const range = RANGE[site.kind];
      if (!this.fields.has(range)) this.fields.set(range, new Map());
      const cells = this.fields.get(range), key = Math.floor(site.x / CELL) * 65536 + Math.floor(site.z / CELL);
      if (cells.has(key)) cells.get(key).push(site); else cells.set(key, [site]);
    }
    this.at = new THREE.Vector3(Infinity, 0, 0);
    this.drawn = new Set(); // sites with their items made
    this.near = []; // light ones to be knocked over
    this.moving = [];
  }

  /** Takes away what a few lanes cut off a block have cars driving through. `edges`: of the road network */
  clear(edges) {
    const WIDE = 1.6, cells = new Map();
    for (const field of this.fields.values()) for (const [key, sites] of field) cells.set(key, (cells.get(key) ?? []).concat(sites));
    const gone = new Set();
    for (const { sx, sz, dx, dz, len } of edges) {
      const seen = new Set();
      for (let d = 0; d <= len + CELL / 2; d += CELL / 2) {
        const ix = Math.floor((sx + dx * d) / CELL), iz = Math.floor((sz + dz * d) / CELL);
        for (let k = 0; k < 9; k++) {
          const key = (ix - 1 + (k % 3)) * 65536 + iz - 1 + Math.floor(k / 3);
          if (seen.has(key)) continue;
          seen.add(key);
          for (const s of cells.get(key) ?? []) {
            const x = s.x - sx, z = s.z - sz, t = x * dx + z * dz;
            if (s.collider && t > 0 && t < len && Math.abs(x * dz - z * dx) < WIDE) gone.add(s);
          }
        }
      }
    }
    for (const site of gone) site.collider.minY = Infinity;
    for (const field of this.fields.values()) for (const [key, sites] of field) if (sites.some((s) => gone.has(s))) field.set(key, sites.filter((s) => !gone.has(s)));
    return gone.size;
  }

  items(site) {
    if (!site.items) {
      site.items = partsOf(site).map((p) => ({ ...p, q: new THREE.Quaternion().setFromAxisAngle(_up, p.yaw), paint: new THREE.Color(p.paint) }));
      this.drawn.add(site);
    }
    return site.items;
  }

  /** Chooses what is drawn again, once the camera has moved on */
  update(camera) {
    if (this.at.distanceToSquared(camera) < STEP * STEP) return;
    this.at.copy(camera);
    for (const batch of this.all) batch.count = 0;
    this.all[0].add(this.hidden);
    this.near.length = 0;
    for (const [range, cells] of this.fields) {
      const reach = range ** 2 - camera.y ** 2;
      if (reach <= 0) continue;
      const r = Math.sqrt(reach), x1 = Math.floor((camera.x + r) / CELL), z1 = Math.floor((camera.z + r) / CELL);
      for (let ix = Math.floor((camera.x - r) / CELL); ix <= x1; ix++) {
        for (let iz = Math.floor((camera.z - r) / CELL); iz <= z1; iz++) {
          for (const site of cells.get(ix * 65536 + iz) ?? []) {
            const d2 = (site.x - camera.x) ** 2 + (site.z - camera.z) ** 2;
            if (d2 > reach) continue;
            const far = Math.sqrt(d2 + camera.y ** 2) - (site.d ?? 0) / 2 < NEAR || site.kind in POLE_MODELS ? 0 : 1, items = this.items(site);
            if (!far && items.some((i) => i.half)) this.near.push(site);
            for (const item of items) this.batches[item.model][far].add(item);
          }
        }
      }
    }
    for (const batch of this.all) batch.end();
    // Forget those far behind, unless they were knocked over
    if (this.drawn.size > 6000) {
      for (const site of this.drawn) {
        if (site.moved || (site.x - camera.x) ** 2 + (site.z - camera.z) ** 2 < (RANGE[site.kind] + 50) ** 2) continue;
        site.items = null;
        this.drawn.delete(site);
      }
    }
  }

  /**
   * What the player's car or bicycle runs into flies off, and comes to rest lying on one of its sides.
   * @param world - { ground(x, z), colliders(x, z, r), contact(c, x, y, z, r, out) }
   */
  knock(dt, player, mode, world) {
    if (mode === 'car' || mode === 'cyclist') {
      const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
      const vx = sin * player.speed + (player.vx || 0), vz = cos * player.speed + (player.vz || 0);
      if (Math.hypot(vx, vz) > 0.4) {
        const [hx, hz] = mode === 'car' ? [0.95, 2.72] : [0.35, 0.95];
        for (const site of this.near) {
          if (!site.moved && (site.x - player.position.x) ** 2 + (site.z - player.position.z) ** 2 > 36) continue;
          for (const item of site.items) if (item.half) this.hit(site, item, player, mode, sin, cos, vx, vz, hx, hz);
        }
      }
    }
    for (let i = this.moving.length - 1; i >= 0; i--) {
      const item = this.moving[i];
      if (this.fall(item, Math.min(dt, 0.033), world)) this.moving.splice(i, 1);
      item.batch?.move(item);
    }
  }

  hit(site, item, player, mode, sin, cos, vx, vz, hx, hz) {
    const r = Math.min(item.half[0], item.half[2]), body = item.body;
    const dx = (body ? body.p.x : item.x) - player.position.x, dz = (body ? body.p.z : item.z) - player.position.z;
    const side = dx * cos - dz * sin, ahead = dx * sin + dz * cos; // in the vehicle's own frame
    const inX = hx + r - Math.abs(side), inZ = hz + r - Math.abs(ahead);
    if (inX <= 0 || inZ <= 0 || (body ? body.p.y - r : item.y) > player.position.y + 1.3) return;
    // Out through the nearest side of the vehicle; off its nose to either side, the more so the longer it is pushed along
    const b = body ?? this.loosen(site, item);
    let nx, nz;
    if (inX < inZ) { const s = Math.sign(side); nx = cos * s; nz = -sin * s; }
    else { const s = Math.sign(ahead), t = (0.6 * side) / hx + Math.sign(side) * Math.min(1.5, b.hits++ * 0.25), l = Math.hypot(1, t); nx = (sin * s + cos * t) / l; nz = (cos * s - sin * t) / l; }
    const into = (vx - b.v.x) * nx + (vz - b.v.z) * nz;
    b.p.x += nx * Math.min(inX, inZ); b.p.z += nz * Math.min(inX, inZ);
    if (into <= 0.2) return;
    const give = 1.15 + Math.random() * 0.15;
    b.v.x += nx * into * give; b.v.z += nz * into * give;
    b.v.y += Math.min(4, into * (0.12 + Math.random() * 0.14));
    // Hit low down, it tips over backwards
    b.w.x += -nz * into * 0.7 + (Math.random() - 0.5) * into * 0.5;
    b.w.y += (Math.random() - 0.5) * into * 0.6;
    b.w.z += nx * into * 0.7 + (Math.random() - 0.5) * into * 0.5;
    b.still = 0;
    if (!this.moving.includes(item)) this.moving.push(item);
    const loss = mode === 'car' ? 0.006 : 0.05;
    player.speed *= 1 - loss;
    this.onHit?.(player, item, b.p, nx, nz, into);
  }

  // A thing that stood on the sidewalk, as a loose box: no longer in anyone's way
  loosen(site, item) {
    site.moved = true;
    if (site.collider) site.collider.minY = Infinity;
    const [x, y, z] = item.half;
    _v.set(0, y, 0).applyQuaternion(item.q);
    item.body = { p: new THREE.Vector3(item.x, item.y, item.z).add(_v), v: new THREE.Vector3(), w: new THREE.Vector3(), r: Math.min(x, y, z), still: 0, hits: 0 };
    return item.body;
  }

  /** One step of its fall. Whether it has come to rest. */
  fall(item, dt, world) {
    const b = item.body, { p, v, w } = b, { q, half } = item;
    v.y -= GRAVITY * dt;
    p.addScaledVector(v, dt);
    const spin = w.length();
    if (spin > 1e-4) q.premultiply(_q.setFromAxisAngle(_v.copy(w).divideScalar(spin), spin * dt)).normalize();
    // Its three axes: how far down it reaches, and which of its sides is nearest to lying flat
    let reach = 0, flat = -1, fx = 0, fz = 0;
    for (let k = 0; k < 3; k++) {
      _v.set(+(k === 0), +(k === 1), +(k === 2)).applyQuaternion(q);
      reach += Math.abs(_v.y) * half[k];
      const lies = Math.abs(_v.y) - half[k] * 0.6; // (rather on a broad side)
      if (flat < lies || k === 0) { flat = lies; const s = Math.sign(_v.y) || 1; fx = -_v.z * s; fz = _v.x * s; }
    }
    const ground = world.ground(p.x, p.z), under = ground + reach - p.y;
    if (under > 0) {
      p.y += Math.min(under, 0.35);
      if (v.y < 0) v.y = v.y < -1.2 ? -v.y * 0.25 : 0;
      const slide = Math.hypot(v.x, v.z), slow = Math.max(0, 1 - (7 * dt) / Math.max(slide, 1e-6));
      v.x *= slow; v.z *= slow;
      // It topples onto that side, and stops turning
      w.x += fx * 45 * dt; w.z += fz * 45 * dt;
      w.multiplyScalar(Math.exp(-7 * dt));
    }
    for (const c of world.colliders(p.x, p.z, b.r + 0.5)) {
      if (c.furniture === 'light' || !world.contact(c, p.x, p.y, p.z, b.r, _contact)) continue;
      const { nx, nz, depth } = _contact, into = v.x * nx + v.z * nz;
      p.x += nx * depth; p.z += nz * depth;
      if (into < 0) { v.x -= 1.35 * into * nx; v.z -= 1.35 * into * nz; }
    }
    b.still = under > -0.02 && v.length() < 0.15 && w.length() < 0.25 && Math.hypot(fx, fz) < 0.06 ? b.still + dt : 0;
    _v.set(0, half[1], 0).applyQuaternion(q);
    item.x = p.x - _v.x; item.y = p.y - _v.y; item.z = p.z - _v.z;
    return b.still > 0.3;
  }
}

export { SidewalkObjects, NEAR, RANGE, ROOM, STEP, ObjectBatch, createSidewalkObjectMaterial };
