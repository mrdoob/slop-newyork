import * as THREE from 'three/webgpu';
import {
  Fn, abs, attribute, clamp, cos, dot, float, lights, max, mix, normalLocal, normalView, positionView, positionViewDirection, pow, select, sign, sin,
  smoothstep, step, texture, time, uniform, uv, varying, vec2, vec3
} from 'three/tsl';
import { cityUniforms, withPreviousPosition } from './tsl-materials.js';
import { castOnly } from './scene-culling.js';
import { GLOW } from './modelling.js';
import { carArrays, packParts, BODY_SPECS } from './car-models.js';
import { SIZE, paintDecals } from './car-decals.js';

// Cars, vans & pickups, drawn: the shapes that car-models.js makes at four levels of detail, one draw for all bodies & wheels
// of a kind at a level (the vertex stage turns the wheels), and one for the glass.
// Vertices say what they are made of, so that pixels cost next to nothing.

const LEVELS = 4;

/** A geometry of the arrays that packParts() makes */
function geometryOf({ position, normal, tint, finish, uv, index }) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 4, true));
  geometry.setAttribute('tint', new THREE.BufferAttribute(tint, 4, true));
  geometry.setAttribute('finish', new THREE.BufferAttribute(finish, 4, true));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2, true));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  return geometry;
}

const pack = (parts) => geometryOf(packParts(parts));

// Modelling them all takes a second or two: workers do it while the city is built. What they haven't made is made on the spot.
const _made = new Map();
function modelCars() {
  if (typeof Worker === 'undefined' || typeof document === 'undefined') return Promise.resolve();
  const jobs = [['bus'], ['taxi'], ['suv', 'police'], ['pickup'], ['sedan'], ['minivan'], ['van']];
  const count = Math.min(3, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 1));
  return Promise.all(Array.from({ length: count }, () => new Promise((done) => {
    const worker = new Worker(new URL('./car-worker.js', import.meta.url), { type: 'module' });
    const next = () => {
      const job = jobs.shift();
      if (job) return worker.postMessage(job);
      worker.terminate();
      done();
    };
    worker.onmessage = ({ data }) => { for (const [key, arrays] of data) _made.set(key, arrays); next(); };
    worker.onerror = () => { worker.terminate(); done(); };
    next();
  })));
}
const carsModelled = modelCars();

const build = (...what) => {
  const key = what.join(), arrays = _made.has(key) ? _made.get(key) : carArrays(...what); // (null: no glass)
  return arrays && geometryOf(arrays);
};

/** A car's body at a level of detail, with its wheels in place (normal.w: 1 on the front ones, -1 on the rear ones) & its driver (0.25) */
const buildCarGeometry = (kind, level) => build(kind, level, 'whole');
const buildCarGlassGeometry = (kind, level) => build(kind, level, 'glass');
/** The body alone, for a car whose wheels & driver are meshes of their own */
const buildCarBodyGeometry = (kind, level) => build(kind, level, 'body');
/** One wheel about its hub: side 1 is the car's left */
const buildCarWheelGeometry = (kind, side) => build(kind, 0, side > 0 ? 'left' : 'right');

let _decals = null;
function decalTexture() {
  if (_decals) return _decals;
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = SIZE;
  paintDecals(canvas.getContext('2d'));
  _decals = new THREE.CanvasTexture(canvas);
  _decals.colorSpace = THREE.SRGBColorSpace;
  _decals.anisotropy = 8;
  return _decals;
}

const turnY = (v, a) => vec3(v.x.mul(cos(a)).add(v.z.mul(sin(a))), v.y, v.z.mul(cos(a)).sub(v.x.mul(sin(a))));
const turnX = (v, a) => vec3(v.x, v.y.mul(cos(a)).sub(v.z.mul(sin(a))), v.z.mul(cos(a)).add(v.y.mul(sin(a))));
const turnZ = (v, a) => vec3(v.x.mul(cos(a)).sub(v.y.mul(sin(a))), v.y.mul(cos(a)).add(v.x.mul(sin(a))), v.z);

/**
 * Puts an instance's vertices where it is. Per instance: carPose (position, yaw) & carMotion (the body's pitch & roll, the
 * wheels' spin and steering); carPaint.w is the road's slope, which the wheels follow too.
 */
const _hub = new THREE.Vector3();
function carPosition(hasWheels) {
  // (x, radius & z of the left front wheel's hub, of the kind that the mesh draws)
  const hubOf = uniform(_hub).onObjectUpdate(({ object }, self) => self.value.copy(object.userData.hub ?? _hub));
  return Fn(() => {
    const pose = attribute('carPose', 'vec4');
    const motion = attribute('carMotion', 'vec4');
    const slope = attribute('carPaint', 'vec4').w;
    const packed = attribute('normal', 'vec4');
    const p = attribute('position', 'vec3');
    const body = (v) => turnX(turnZ(v, motion.y), motion.x.add(slope));
    let moved = body(p), n = body(packed.xyz);
    if (hasWheels) {
      const isWheel = step(0.5, abs(packed.w));
      const steer = motion.w.mul(step(0.5, packed.w));
      const hub = vec3(sign(p.x).mul(hubOf.x), hubOf.y, packed.w.mul(hubOf.z));
      const wheel = (v) => turnY(turnX(v, motion.z), steer);
      moved = mix(moved, turnX(wheel(p.sub(hub)).add(hub), slope), isWheel);
      // (whoever drives shrinks to a point in a parked car)
      const isDriver = step(0.1, packed.w).mul(step(packed.w, 0.4));
      moved = mix(moved, vec3(0, 0.6, 0), isDriver.mul(step(attribute('carState', 'vec4').x, -0.5)));
      n = mix(n, turnX(wheel(packed.xyz), slope), isWheel);
    }
    normalLocal.assign(turnY(n, pose.w));
    return withPreviousPosition(turnY(moved, pose.w).add(pose.xyz));
  })();
}

const _materials = new Map();

/** How brightly what a vertex belongs to glows (GLOW in modelling.js). state: brake, left & right turn signal; reverse: 0 or 1 */
function glowOf(finish, tint, x, state, reverse) {
  const id = finish.z.mul(15).add(0.5).floor();
  const on = step(-0.5, state.x);
  const night = smoothstep(0.6, 1.15, cityUniforms.uInteriorGlow).mul(on);
  const brake = max(state.x, 0), blink = select(x.greaterThan(0), state.y, state.z);
  const white = vec3(1, 0.93, 0.82), red = vec3(1, 0.016, 0.02);
  const flash = (phase) => step(0.5, sin(time.mul(9).add(phase)).mul(0.5).add(0.5)).mul(step(0, sin(time.mul(38))).mul(0.5).add(0.5));
  let glow = vec3(0);
  for (const [k, value] of [
    [GLOW.HEAD, white.mul(night.mul(5).add(0.12))],
    [GLOW.RUN, vec3(0.92, 0.96, 1).mul(night.mul(0.9).add(1.1)).mul(on)],
    [GLOW.TURN, vec3(1, 0.3, 0.01).mul(blink.mul(2.4).add(night.mul(0.12)))],
    [GLOW.TAIL, red.mul(night.mul(0.6).add(0.03).add(brake.mul(1.1)))],
    [GLOW.BRAKE, red.mul(night.mul(0.25).add(0.02).add(max(brake, blink).mul(2.3)))],
    [GLOW.REVERSE, white.mul(reverse.mul(1.8))],
    [GLOW.SIGN, tint.mul(night.mul(1.3).add(0.35))],
    [GLOW.RED, vec3(1, 0.02, 0.03).mul(flash(0).mul(6).add(0.05))],
    [GLOW.BLUE, vec3(0.03, 0.1, 1).mul(flash(Math.PI).mul(7).add(0.05))],
    [GLOW.DASH, vec3(0.25, 0.5, 0.8).mul(night.mul(0.25).add(0.12))],
    [GLOW.LIT, tint.mul(night.mul(0.55))],
    [GLOW.WHITE, white.mul(night.mul(2).add(0.1))]
  ]) glow = select(abs(id.sub(k)).lessThan(0.5), value, glow);
  return glow.mul(finish.w);
}

/**
 * The material of bodies & wheels. Instanced by default (see carPosition; carPaint: the paint's colour, carState: brake
 * lights (-1: parked, with the lamps off & nobody in it), left & right turn signal, dirt from 0 to 1); `player` ({ name, paint }) makes the one of a vehicle of the
 * player's, whose state is a uniform (userData.carState: brake, left, right, reverse).
 */
function createCarMaterial({ player = null } = {}) {
  const key = player ? player.name : 'cars';
  if (_materials.has(key)) return _materials.get(key);
  const mat = new THREE.MeshStandardNodeMaterial();
  let paint, state, dirt, reverse;
  if (player) {
    const u = uniform(new THREE.Vector4());
    mat.userData.carState = u;
    paint = uniform(new THREE.Color(player.paint));
    state = u;
    dirt = float(0.15);
    reverse = u.w;
  } else {
    mat.positionNode = carPosition(true);
    paint = attribute('carPaint', 'vec4').xyz;
    state = attribute('carState', 'vec4');
    dirt = state.w;
    reverse = float(0);
  }
  // All of it is worked out at the vertices, but the lettering
  const p = attribute('position', 'vec3'), finish = attribute('finish', 'vec4');
  const tint = attribute('tint', 'vec4');
  // (no paint is as white as 0xffffff)
  const coat = paint.mul(mix(float(0.8), float(0.62), smoothstep(0.35, 0.92, dot(paint, vec3(0.299, 0.587, 0.114)))));
  // (seams thinner than a pixel would be dashes: they fade away with the distance)
  const seam = step(12.5, finish.z.mul(15)).mul(smoothstep(4, 12, positionView.z.negate()));
  const own = mix(tint.xyz.mul(tint.xyz).mul(mix(vec3(1), coat, tint.w)), coat, seam);
  // Street dust, thickest along the sills
  const dust = smoothstep(0.75, 0.15, p.y).mul(0.75).add(0.08).mul(dirt).mul(tint.w.mul(0.5).add(0.5));
  // Every cab has its advertisement and every car its plate, told by its dirt
  const luck = player ? float(0) : dirt.mul(977).fract();
  const at = uv(), ad = step(at.y, 0.751).mul(step(0.6, at.y)), route = step(0.0001, at.y).mul(step(at.y, 0.55)), plate = step(1 - 65 / SIZE[1], at.y).mul(step(0.2495, at.x));
  const letters = texture(decalTexture(), varying(at.add(vec2(plate.mul(luck.mul(3).floor()).mul(0.25), ad.mul(luck.mul(4).floor()).add(route.mul(luck.mul(8).floor())).mul(-64 / SIZE[1]))), 'vCarLetters')).rgb;
  const glow = varying(glowOf(finish, own, p.x, state, reverse), 'vCarGlow');
  mat.colorNode = varying(mix(own, vec3(0.13, 0.115, 0.095), dust), 'vCarColor').mul(letters);
  const skin = varying(vec2(finish.x.add(dust.mul(0.5)), finish.y), 'vCarFinish');
  mat.roughnessNode = skin.x;
  mat.metalnessNode = skin.y;
  mat.emissiveNode = glow.mul(letters);
  _materials.set(key, mat);
  return mat;
}

/** A car's glass, over the cabin behind it: a tint, and the sky's reflection */
function createCarGlassMaterial({ player = false } = {}) {
  const key = player ? 'glass-player' : 'glass';
  if (_materials.has(key)) return _materials.get(key);
  const mat = new THREE.MeshStandardNodeMaterial({
    color: 0x000000, roughness: 0.03, metalness: 0, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor
  });
  if (!player) mat.positionNode = carPosition(false);
  mat.lightsNode = lights([]);
  const facing = clamp(dot(normalView, positionViewDirection), 0, 1);
  mat.opacityNode = mix(varying(attribute('tint', 'vec4').w.mul(0.5).add(0.3), 'vGlassTint'), float(1), pow(facing.oneMinus(), 5));
  _materials.set(key, mat);
  return mat;
}

const INSTANCE_ATTRIBUTES = ['carPose', 'carMotion', 'carPaint', 'carState'];

const FAR = [0, 0, 0];

/** Instances of one kind of car at every level of detail. Fill it anew each frame: begin(), add() for each car, end(). */
class CarBatch {
  constructor(kind, max) {
    this.updates = 0;
    const { wheelX, wheelRadius, wheelZ } = BODY_SPECS[kind];
    const hub = new THREE.Vector3(wheelX, wheelRadius, wheelZ);
    this.levels = [0, 1, 2, 3].map((level) => {
      const mesh = (geometry, material, name) => {
        const m = new THREE.Mesh(geometry, material);
        m.name = `${name}-${kind}-${level}`;
        m.userData.hub = hub;
        m.frustumCulled = false;
        m.matrixAutoUpdate = false;
        return m;
      };
      const body = mesh(buildCarGeometry(kind, level), createCarMaterial(), 'Cars');
      body.castShadow = level > 1;
      body.receiveShadow = true;
      const meshes = [body];
      const panes = buildCarGlassGeometry(kind, level);
      if (panes) {
        const glass = mesh(panes, createCarGlassMaterial(), 'CarGlass');
        glass.renderOrder = 1;
        meshes.push(glass);
      }
      return { meshes, count: 0, data: null };
    });
    // The third level of detail casts the shadows of the two nearest ones: they'd look the same with two to five times the triangles
    const { attributes, index } = this.levels[2].meshes[0].geometry;
    for (const l of this.levels.slice(0, 2)) {
      const simple = new THREE.BufferGeometry();
      for (const [name, a] of Object.entries(attributes)) simple.setAttribute(name, a);
      simple.setIndex(index);
      const shade = castOnly(new THREE.Mesh(simple, createCarMaterial()));
      Object.assign(shade, { name: `CarShade-${kind}-${this.levels.indexOf(l)}`, frustumCulled: false, matrixAutoUpdate: false });
      shade.userData.hub = hub;
      l.meshes.push(shade);
    }
    this.meshes = this.levels.flatMap((l) => l.meshes);
    this.max = 0;
    this.grow(max);
  }

  /** Makes room for n more */
  grow(n) {
    this.max += n;
    for (const l of this.levels) {
      // (interleaved: WebGPU allows 8 vertex buffers)
      l.data = new THREE.InstancedInterleavedBuffer(new Float32Array(this.max * 16), 16);
      l.data.setUsage(THREE.DynamicDrawUsage);
      for (const { geometry } of l.meshes) INSTANCE_ATTRIBUTES.forEach((name, i) => geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(l.data, 4, i * 4)));
    }
  }

  begin() {
    for (const l of this.levels) l.count = 0;
  }

  /** `paint`: linear rgb; `lamps`: brake lights, left & right turn signal; slope: the road's, which the wheels follow too */
  add(level, x, y, z, yaw, pitch, roll, slope, spin, steer, paint, lamps, dirt) {
    const l = this.levels[level], a = l.data.array;
    if (l.count === this.max) return;
    let i = l.count++ * 16;
    a[i++] = x; a[i++] = y; a[i++] = z; a[i++] = yaw;
    a[i++] = pitch; a[i++] = roll; a[i++] = spin; a[i++] = steer;
    a[i++] = paint[0]; a[i++] = paint[1]; a[i++] = paint[2]; a[i++] = slope;
    a[i++] = lamps[0]; a[i++] = lamps[1]; a[i++] = lamps[2]; a[i] = dirt;
  }

  end() {
    // Empty levels are hidden, but not before the shader warm-up has seen them (with one instance deep underground)
    const warm = ++this.updates > 2;
    for (const l of this.levels) {
      if (l.count === 0 && !warm) this.add(this.levels.indexOf(l), 0, -1000, 0, 0, 0, 0, 0, 0, 0, FAR, FAR, 0);
      for (const m of l.meshes) {
        m.visible = l.count > 0;
        m.count = l.count;
      }
      if (l.count > 0) {
        l.data.clearUpdateRanges();
        l.data.addUpdateRange(0, l.count * 16);
        l.data.needsUpdate = true;
      }
    }
  }
}

// Up to how far from the camera (m) each level of detail but the last is used
const REACH = [11, 32, 80];

/** All the traffic's cars: begin(), add() with their distance from the camera, end() */
class CarFleet {
  constructor(counts) {
    this.batches = Object.fromEntries(Object.entries(counts).map(([kind, n]) => [kind, new CarBatch(kind, Math.max(n, 1))]));
    this.meshes = Object.values(this.batches).flatMap((b) => b.meshes);
  }

  grow(counts) {
    for (const [kind, n] of Object.entries(counts)) this.batches[kind].grow(n);
  }

  begin() {
    for (const kind in this.batches) this.batches[kind].begin();
  }

  /** `car`: what it is drawn for, which remembers its level: at the edge of one it would flicker between two */
  add(car, kind, distance, ...rest) {
    let level = car.detail ?? 0;
    while (level < 3 && distance > REACH[level] * 1.05) level++;
    while (level > 0 && distance < REACH[level - 1]) level--;
    car.detail = level;
    this.batches[kind].add(level, ...rest);
  }

  end() {
    for (const kind in this.batches) this.batches[kind].end();
  }
}

export { BODY_SPECS, LEVELS, CarBatch, CarFleet, pack, carsModelled, buildCarGeometry, buildCarBodyGeometry, buildCarGlassGeometry, buildCarWheelGeometry, createCarMaterial, createCarGlassMaterial, decalTexture };
