import * as THREE from 'three/webgpu';
import {
  Fn, If, float, int, ivec2, ivec3, uvec3, vec2, vec3, vec4, uniform, texture, texture3D, textureStore, instanceIndex, normalWorld, positionWorld, positionView, cameraViewMatrix, lightPosition,
  smoothstep, mix, max, dot, renderGroup, diffuseContribution
} from 'three/tsl';
import { SunLightNode } from 'three/addons/lights/SunLightNode.js';
import { SoftSunShadowNode } from './soft-shadows.js';
import { run } from './workers.js';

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
const SCREEN_LIGHT_PARTS = 4; // frames in which the whole volume follows the pictures
const PATCH = 9; // m, the largest piece of screen that shines from its centre

/** The tallest building over every cell, from the buildings' colliders. Parapets & tunnel walls (`open`) are none. */
function createHeightMap(colliders) {
  const buildings = colliders.filter((c) => c.maxY > 4 && !c.open && !((c.minY ?? 0) > 1));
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

/**
 * The light of the advertising screens. What each of their `channels` casts on every place is baked, for a picture of
 * radiance 1; update() then adds them up by the colour of what each is showing (`radianceOf(channel)`), so the street
 * changes with the pictures. `screens`: { corners, normal, channel }, from collectScreens() (billboards.js).
 */
function createScreenLight(scene, map, screens, channels, radianceOf) {
  const patches = [];
  const box = new THREE.Box3();
  for (const { corners, normal: n, channel } of screens) {
    const right = corners[1].clone().sub(corners[0]), down = corners[2].clone().sub(corners[0]);
    const nx = Math.ceil(right.length() / PATCH), ny = Math.ceil(down.length() / PATCH);
    const area = right.length() * down.length() / (nx * ny);
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
      const center = corners[0].clone().addScaledVector(right, (i + 0.5) / nx).addScaledVector(down, (j + 0.5) / ny);
      box.expandByPoint(center);
      patches.push({ x: center.x, y: center.y, z: center.z, nx: n.x, ny: n.y, nz: n.z, area, channel });
    }
  }
  if (!patches.length) return null;

  const min = new THREE.Vector3(box.min.x - SCREEN_MARGIN, 0, box.min.z - SCREEN_MARGIN);
  const w = Math.ceil((box.max.x + SCREEN_MARGIN - min.x) / SCREEN_CELL);
  const d = Math.ceil((box.max.z + SCREEN_MARGIN - min.z) / SCREEN_CELL);
  const h = Math.ceil(SCREEN_TOP / SCREEN_CELL);
  // Of every channel a volume, one behind the other in a single texture, which a worker fills
  const cast = new THREE.Data3DTexture(null, w, h, d * channels);
  cast.format = THREE.RGBAFormat;
  cast.type = THREE.HalfFloatType;
  const { data, width, depth, minX, minZ, cell } = map;
  const baked = run('screenLight', { map: { data, width, depth, minX, minZ, cell }, patches, channels, min: { ...min }, w, h, d, cell: SCREEN_CELL, reach: SCREEN_REACH })
    .then((light) => {
      cast.image.data = light;
      cast.needsUpdate = true;
    });
  baked.catch(() => {}); // (whoever waits for it finds out)
  const volume = new THREE.Storage3DTexture(w, h, d * 3);
  volume.type = THREE.HalfFloatType;

  // A part of the volume at a time, slice by slice
  const slices = Math.ceil(d / SCREEN_LIGHT_PARTS);
  const part = uniform(0, 'int');
  const addUp = Fn(() => {
    const index = int(instanceIndex).toConst();
    const slice = index.div(w * h).add(part.mul(slices)).toConst();
    If(slice.lessThan(d), () => {
      const at = ivec3(index.mod(w), index.div(w).mod(h), slice).toConst();
      const sums = [0, 1, 2].map(() => vec4(0).toVar());
      for (let channel = 0; channel < channels; channel++) {
        const light = texture3D(cast).load(at.add(ivec3(0, 0, channel * d))).toConst();
        const radiance = radianceOf(channel).toConst();
        sums.forEach((sum, c) => sum.addAssign(light.mul([radiance.r, radiance.g, radiance.b][c])));
      }
      sums.forEach((sum, c) => textureStore(volume, uvec3(at.add(ivec3(0, 0, c * d))), sum));
    });
  })().compute(w * h * slices);
  ScreenLight.registerNode(ScreenLightNode);
  const screenLight = new ScreenLight(volume, min, new THREE.Vector3(w, h, d).multiplyScalar(SCREEN_CELL));
  scene.add(screenLight);
  /** Per frame while the light can be seen. `parts`: how many of the SCREEN_LIGHT_PARTS to bring up to date. */
  screenLight.update = (renderer, parts = 1) => {
    for (let i = 0; i < parts; i++) {
      part.value = (part.value + 1) % SCREEN_LIGHT_PARTS;
      renderer.compute(addUp);
    }
  };
  /** Settles once it can be added up */
  screenLight.baked = baked;
  return screenLight;
}

export { createHeightMap, createHeightTexture, createLookUp, sweepShade, CitySunLightNode, setupDistantShadows, updateDistantShadows, createScreenLight, SCREEN_LIGHT_PARTS };
