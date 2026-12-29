import * as THREE from 'three/webgpu';
import {
  Fn, float, ivec2, vec2, vec3, vec4, uniform, texture, texture3D, normalWorld, positionWorld, positionView, cameraViewMatrix, lightPosition,
  smoothstep, mix, max, dot, renderGroup, diffuseContribution
} from 'three/tsl';
import { SunLightNode } from 'three/addons/lights/SunLightNode.js';
import { SoftSunShadowNode } from './soft-shadows.js';

// Light worked out from a height map of the city's buildings, on the CPU, and looked up by the lighting:
// - The shadows past the reach of the shadow maps, at any distance, for one texture fetch: for every 4 m of ground, the
//   height up to which it is in the shade.
// - The light that Times Square's screens cast on everything around them, for three.

const CELL = 4; // m
const SHADE_BIAS = 1.5; // m, half of the height over which the light comes in
const FADE_START = 0.85; // of the shadow maps' reach
const SWEEP_MS = 2; // a frame

const SCREEN_CELL = 4; // m
const SCREEN_REACH = 110; // m
const SCREEN_MARGIN = 60; // m around the screens
const SCREEN_TOP = 80; // m
// The screens are drawn as bright as the picture can show, far dimmer than real ones are next to street lights. What they
// cast is not bound by that.
const SCREEN_GAIN = 4;
const PATCH = 9; // m, the largest piece of screen that shines from its centre

/** The tallest building over every cell, from the buildings' colliders */
function createHeightMap(colliders) {
  const buildings = colliders.filter((c) => c.maxY > 4 && !((c.minY ?? 0) > 1));
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const c of buildings) {
    minX = Math.min(minX, c.minX); maxX = Math.max(maxX, c.maxX);
    minZ = Math.min(minZ, c.minZ); maxZ = Math.max(maxZ, c.maxZ);
  }
  minX -= 200; minZ -= 200; maxX += 200; maxZ += 200;
  const width = Math.ceil((maxX - minX) / CELL), depth = Math.ceil((maxZ - minZ) / CELL);
  const data = new Float32Array(width * depth);
  const cuts = [];
  for (const c of buildings) {
    const rings = c.polygon ? [c.polygon.outer, ...c.polygon.holes] : null;
    const x0 = Math.max(0, Math.ceil((c.minX - minX) / CELL - 0.5)), x1 = Math.min(width - 1, Math.floor((c.maxX - minX) / CELL - 0.5));
    const z0 = Math.max(0, Math.ceil((c.minZ - minZ) / CELL - 0.5)), z1 = Math.min(depth - 1, Math.floor((c.maxZ - minZ) / CELL - 0.5));
    for (let j = z0; j <= z1; j++) {
      const z = minZ + (j + 0.5) * CELL;
      const row = j * width;
      const fill = (from, to) => { for (let i = from; i <= to; i++) data[row + i] = Math.max(data[row + i], c.maxY); };
      if (!rings) {
        fill(x0, x1);
        continue;
      }
      cuts.length = 0;
      for (const ring of rings) {
        for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
          const a = ring[i], b = ring[k];
          if ((a.z > z) !== (b.z > z)) cuts.push(a.x + (b.x - a.x) * (z - a.z) / (b.z - a.z));
        }
      }
      cuts.sort((a, b) => a - b);
      for (let i = 0; i + 1 < cuts.length; i += 2) {
        fill(Math.max(x0, Math.ceil((cuts[i] - minX) / CELL - 0.5)), Math.min(x1, Math.floor((cuts[i + 1] - minX) / CELL - 0.5)));
      }
    }
  }
  return {
    data, width, depth, minX, minZ, cell: CELL,
    at(x, z) {
      const i = Math.floor((x - minX) / CELL), j = Math.floor((z - minZ) / CELL);
      return i < 0 || j < 0 || i >= width || j >= depth ? 0 : data[j * width + i];
    }
  };
}

function createHeightTexture(map) {
  const data = new Uint16Array(map.data.length);
  for (let i = 0; i < data.length; i++) if (map.data[i] > 0) data[i] = THREE.DataUtils.toHalfFloat(map.data[i]);
  const heights = new THREE.DataTexture(data, map.width, map.depth, THREE.RedFormat, THREE.HalfFloatType);
  heights.needsUpdate = true;
  return heights;
}

/** The cell of a texture of the map's at world xz, 0 outside of it */
function createLookUp(map) {
  return (source, xz) => {
    const at = ivec2(xz.sub(vec2(map.minX, map.minZ)).div(CELL).floor()).toConst();
    const inside = at.x.greaterThanEqual(0).and(at.y.greaterThanEqual(0)).and(at.x.lessThan(map.width)).and(at.y.lessThan(map.depth));
    return inside.select(texture(source).load(at.clamp(ivec2(0), ivec2(map.width - 1, map.depth - 1))).r, 0);
  };
}

/**
 * Up to what height every cell is in the shade of the buildings towards `sun`, swept from cell to cell away from it.
 * A generator, which yields after every row of cells.
 */
function* sweepShade(map, sun, out) {
  const { data, width, depth } = map;
  const alongX = Math.abs(sun.x) > Math.abs(sun.z);
  const major = alongX ? sun.x : sun.z, minor = alongX ? sun.z : sun.x;
  const rows = alongX ? width : depth, columns = alongX ? depth : width;
  const rowStep = alongX ? 1 : width, columnStep = alongX ? width : 1;
  const towards = major > 0 ? 1 : -1;
  const shift = minor / Math.abs(major);
  const drop = sun.y * CELL / Math.abs(major);
  let above = new Float32Array(columns), current = new Float32Array(columns); // the higher of the buildings & their shade
  for (let n = 0; n < rows; n++) {
    const row = towards > 0 ? rows - 1 - n : n;
    for (let c = 0; c < columns; c++) {
      const at = c + shift;
      const i = Math.floor(at), f = at - i;
      const a = i >= 0 && i < columns ? above[i] : 0, b = i + 1 >= 0 && i + 1 < columns ? above[i + 1] : 0;
      const shade = Math.max(0, a + (b - a) * f - drop);
      const index = row * rowStep + c * columnStep;
      out[index] = shade === 0 ? 0 : THREE.DataUtils.toHalfFloat(shade);
      current[c] = Math.max(shade, data[index]);
    }
    [above, current] = [current, above];
    yield;
  }
}

const shade = { map: null, texture: null, sun: new THREE.Vector3(), sweep: null, reach: uniform(220).setGroup(renderGroup) };

/** 1 where the sun reaches past the buildings, at any distance */
const distantSunlight = Fn(() => {
  const { map } = shade;
  // Beside the wall that is lit, not in the middle of it
  const at = positionWorld.xz.add(normalWorld.xz.mul(CELL * 1.25));
  const uv = at.sub(vec2(map.minX, map.minZ)).div(vec2(map.width * CELL, map.depth * CELL));
  const height = texture(shade.texture, uv).level(0).r;
  const lit = smoothstep(height.sub(SHADE_BIAS), height.add(SHADE_BIAS), positionWorld.y.add(SHADE_BIAS * 2));
  return mix(float(1), lit, smoothstep(shade.reach.mul(FADE_START), shade.reach, positionView.z.negate()));
});

/** The sun, with the shadow maps' cascades up close and the city's shade map beyond them */
class CitySunLightNode extends SunLightNode {
  static get type() {
    return 'CitySunLightNode';
  }

  setupShadowNode() {
    return new SoftSunShadowNode(this.light);
  }

  setupDirect() {
    const lightDirection = cameraViewMatrix.transformDirection(lightPosition(this.light));
    return { lightDirection, lightColor: shade.texture ? this.colorNode.mul(distantSunlight()) : this.colorNode };
  }
}

function setupDistantShadows(map) {
  shade.map = map;
  const data = new Uint16Array(map.width * map.depth);
  shade.texture = new THREE.DataTexture(data, map.width, map.depth, THREE.RedFormat, THREE.HalfFloatType);
  shade.texture.minFilter = shade.texture.magFilter = THREE.LinearFilter;
  return shade.texture;
}

/**
 * Every frame: `sun` is the direction of the direct light (where it is going, while the time of day changes), `reach` how far
 * the shadow maps go. A new direction is worked out over a number of frames, but for the first.
 */
function updateDistantShadows(sun, reach) {
  if (!shade.texture) return;
  shade.reach.value = reach;
  const first = shade.sun.lengthSq() === 0;
  if (!shade.sun.equals(sun)) {
    shade.sun.copy(sun);
    shade.sweep = sun.y > 0 ? sweepShade(shade.map, shade.sun.clone(), shade.texture.image.data) : null;
  }
  if (!shade.sweep) return;
  const start = performance.now();
  while (!shade.sweep.next().done) if (!first && performance.now() - start > SWEEP_MS) return;
  shade.sweep = null;
  shade.texture.needsUpdate = true;
}

/**
 * The light of the screens around a place: its mean (w) and its direction (xyz), for red, green & blue in three volumes, one
 * behind the other in a single texture. The deferred lighting is close to the 16 textures that WebGPU guarantees.
 */
class ScreenLight extends THREE.Light {
  constructor(volume, min, size) {
    super(0xffffff, SCREEN_GAIN);
    this.isScreenLight = true;
    this.name = 'ScreenLight';
    this.volume = volume;
    this.min = min;
    this.size = size;
  }
}

class ScreenLightNode extends THREE.AnalyticLightNode {
  static get type() {
    return 'ScreenLightNode';
  }

  setup(builder) {
    const { volume, min, size } = this.light;
    const depth = volume.image.depth / 3;
    const irradiance = Fn(() => {
      const uvw = positionWorld.add(normalWorld.mul(SCREEN_CELL * 0.6)).sub(min).div(size).toConst();
      const edge = smoothstep(0.5, 0.42, max(uvw.x.sub(0.5).abs(), uvw.z.sub(0.5).abs())).mul(smoothstep(1, 0.85, uvw.y)).toConst();
      const n = vec4(normalWorld, 1).toConst();
      const slice = uvw.z.mul(depth).clamp(0.5, depth - 0.5).toConst();
      const [r, g, b] = [0, 1, 2].map((channel) => max(dot(texture3D(volume, vec3(uvw.xy, slice.add(channel * depth).div(3 * depth))).level(0), n), 0));
      return vec3(r, g, b).mul(edge);
    })();
    builder.context.reflectedLight.directDiffuse.addAssign(irradiance.mul(this.colorNode).mul(diffuseContribution).div(Math.PI));
  }
}

/** Bakes the light of every screen (a quad of a material with userData.screenLight, the mean radiance of its picture) */
function createScreenLight(scene, map) {
  const patches = [];
  const box = new THREE.Box3();
  const corners = [0, 1, 2, 3].map(() => new THREE.Vector3());
  scene.updateMatrixWorld(true);
  scene.traverse((mesh) => {
    const radiance = mesh.material?.userData?.screenLight;
    if (!radiance) return;
    const { position, normal } = mesh.geometry.attributes;
    for (let q = 0; q + 3 < position.count; q += 4) {
      corners.forEach((corner, i) => corner.fromBufferAttribute(position, q + i).applyMatrix4(mesh.matrixWorld));
      const n = new THREE.Vector3().fromBufferAttribute(normal, q).transformDirection(mesh.matrixWorld);
      const right = corners[1].clone().sub(corners[0]), down = corners[2].clone().sub(corners[0]);
      const nx = Math.ceil(right.length() / PATCH), ny = Math.ceil(down.length() / PATCH);
      const area = right.length() * down.length() / (nx * ny);
      for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
        const center = corners[0].clone().addScaledVector(right, (i + 0.5) / nx).addScaledVector(down, (j + 0.5) / ny);
        box.expandByPoint(center);
        patches.push({ x: center.x, y: center.y, z: center.z, nx: n.x, ny: n.y, nz: n.z, area, r: radiance.r, g: radiance.g, b: radiance.b });
      }
    }
  });
  if (!patches.length) return null;

  const min = new THREE.Vector3(box.min.x - SCREEN_MARGIN, 0, box.min.z - SCREEN_MARGIN);
  const w = Math.ceil((box.max.x + SCREEN_MARGIN - min.x) / SCREEN_CELL);
  const d = Math.ceil((box.max.z + SCREEN_MARGIN - min.z) / SCREEN_CELL);
  const h = Math.ceil(SCREEN_TOP / SCREEN_CELL);
  const light = new Float32Array(w * h * d * 12);
  const inside = new Uint8Array(w * h * d);
  for (let k = 0; k < d; k++) for (let i = 0; i < w; i++) {
    const x = min.x + (i + 0.5) * SCREEN_CELL, z = min.z + (k + 0.5) * SCREEN_CELL;
    const top = map.at(x, z);
    const near = patches.filter((p) => (p.x - x) * p.nx + (p.z - z) * p.nz < 0 && (p.x - x) ** 2 + (p.z - z) ** 2 < SCREEN_REACH ** 2);
    for (let j = 0; j < h; j++) {
      const y = (j + 0.5) * SCREEN_CELL;
      const cell = i + w * (j + h * k);
      if (y < top) {
        inside[cell] = 1;
        continue;
      }
      const o = cell * 12;
      for (const p of near) {
        const dx = p.x - x, dy = p.y - y, dz = p.z - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const distance = Math.sqrt(d2);
        const facing = -(dx * p.nx + dy * p.ny + dz * p.nz) / distance;
        const flux = facing * p.area / (d2 + p.area / Math.PI) * (1 - (distance / SCREEN_REACH) ** 4);
        if (flux < 0.002) continue;
        const steps = Math.floor(distance / 6);
        let blocked = false;
        for (let s = 1; s < steps && !blocked; s++) {
          const t = s / steps;
          blocked = map.at(x + dx * t, z + dz * t) > y + dy * t;
        }
        if (blocked) continue;
        // The irradiance of a light from one direction, as a mean and a direction: 3/4 facing it, none facing away
        const a = flux * 0.25, b = flux * 0.5 / distance;
        const rgb = [p.r, p.g, p.b];
        for (let c = 0; c < 3; c++) {
          light[o + c * 4] += rgb[c] * dx * b;
          light[o + c * 4 + 1] += rgb[c] * dy * b;
          light[o + c * 4 + 2] += rgb[c] * dz * b;
          light[o + c * 4 + 3] += rgb[c] * a;
        }
      }
    }
  }
  // The cells in the walls take the light of those beside them, which the filtering mixes in
  for (let k = 1; k < d - 1; k++) for (let j = 0; j < h; j++) for (let i = 1; i < w - 1; i++) {
    const cell = i + w * (j + h * k);
    if (!inside[cell]) continue;
    const open = [cell - 1, cell + 1, cell - w * h, cell + w * h].filter((n) => !inside[n]);
    for (const n of open) for (let c = 0; c < 12; c++) light[cell * 12 + c] += light[n * 12 + c] / open.length;
  }
  const cells = w * h * d;
  const data = new Uint16Array(cells * 12);
  for (let i = 0; i < cells; i++) for (let c = 0; c < 12; c++) {
    data[(Math.floor(c / 4) * cells + i) * 4 + c % 4] = THREE.DataUtils.toHalfFloat(light[i * 12 + c]);
  }
  const volume = new THREE.Data3DTexture(data, w, h, d * 3);
  volume.format = THREE.RGBAFormat;
  volume.type = THREE.HalfFloatType;
  volume.minFilter = volume.magFilter = THREE.LinearFilter;
  volume.needsUpdate = true;
  ScreenLight.registerNode(ScreenLightNode);
  const screenLight = new ScreenLight(volume, min, new THREE.Vector3(w, h, d).multiplyScalar(SCREEN_CELL));
  scene.add(screenLight);
  return screenLight;
}

export { createHeightMap, createHeightTexture, createLookUp, sweepShade, CitySunLightNode, setupDistantShadows, updateDistantShadows, createScreenLight };
