import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, float, int, ivec2, vec2, vec3, vec4, uvec3, uniform, texture, texture3D, textureStore, instanceIndex, normalWorld, positionWorld,
  smoothstep, mix, max, renderGroup
} from 'three/tsl';
import { canyonSkyAONode } from './tsl-materials.js';

// The light of the day in the streets: how much of the sky each place sees, and the sunlight that the buildings and the
// ground around it reflect. A compute shader traces rays through the height map of the buildings (city-light.js) from the
// cells of a volume around the camera, a slab of it a frame, and only while the camera or the sun moves. The volume wraps
// around, so what stays in reach stays where it is. The lighting takes two samples of it.

const CELL = 8; // m, across
const SIZE = 128; // cells across
const LEVELS = 16; // up to TOP, closer together near the ground
const TOP = 400; // m
const SLABS = 32;
const RAYS = 48;
const STEPS = 14;
const FIRST_STEP = 5; // m, each next one is longer
const STEP_GROWTH = 1.35;

const ALBEDO = [0.36, 0.32, 0.28]; // of the city: masonry, asphalt & glass
// Of the sky's light: what arrives where no sky is seen, by way of the walls and the ground
const REFLECTED_SKY = 0.16;

const levelAt = (y) => y.div(TOP).clamp(0, 1).sqrt().mul(LEVELS);

/**
 * `map` and `shade`: the height map, and the texture of the heights up to which each of its cells is in the shade.
 * Returns the share of the ambient light that arrives (`visibility`), the irradiance of the reflected sunlight (`bounce`) and
 * update(), which traces.
 */
function createStreetLight(map, shade) {
  const data = new Uint16Array(map.data.length);
  for (let i = 0; i < data.length; i++) if (map.data[i] > 0) data[i] = THREE.DataUtils.toHalfFloat(map.data[i]);
  const heights = new THREE.DataTexture(data, map.width, map.depth, THREE.RedFormat, THREE.HalfFloatType);
  heights.needsUpdate = true;

  // Mean (w) and direction (xyz), of the sky in the lower half and of the reflected sunlight in the upper one
  const volume = new THREE.Storage3DTexture(SIZE, LEVELS * 2, SIZE);
  volume.type = THREE.HalfFloatType;
  volume.format = THREE.RGBAFormat;
  volume.wrapS = volume.wrapR = THREE.RepeatWrapping;
  volume.generateMipmaps = false;

  const center = uniform(new THREE.Vector2()); // the camera's cell
  const slab = uniform(0);
  const sun = uniform(new THREE.Vector3(0, 1, 0));
  const sunlight = uniform(new THREE.Color(0)).setGroup(renderGroup);
  const middle = uniform(new THREE.Vector2()).setGroup(renderGroup); // the camera's, m

  const coordAt = (xz) => ivec2(xz.sub(vec2(map.minX, map.minZ)).div(map.cell).floor());
  const inMap = (at) => at.x.greaterThanEqual(0).and(at.y.greaterThanEqual(0)).and(at.x.lessThan(map.width)).and(at.y.lessThan(map.depth));
  const lookUp = (source, xz) => {
    const at = coordAt(xz).toConst();
    return inMap(at).select(texture(source).load(at.clamp(ivec2(0), ivec2(map.width - 1, map.depth - 1))).r, 0);
  };

  const trace = Fn(() => {
    const index = int(instanceIndex).toConst();
    const i = index.mod(SIZE).toConst(), j = index.div(SIZE).mod(LEVELS).toConst();
    const k = index.div(SIZE * LEVELS).add(int(slab).mul(SIZE / SLABS)).toConst();
    // The cell nearest to the camera of those that share this place in the volume
    const place = vec2(float(i), float(k)).toConst();
    const offset = place.sub(center).add(SIZE / 2).toConst();
    const cell = center.add(offset.sub(offset.div(SIZE).floor().mul(SIZE))).sub(SIZE / 2);
    const y = float(j).add(0.5).div(LEVELS).pow2().mul(TOP).toConst();
    const from = cell.add(0.5).mul(CELL).toVar();
    // Cells in a building take the light beside it, which the filtering mixes into that of its walls
    If(lookUp(heights, from).greaterThan(y), () => {
      const open = from.toVar();
      const found = float(0).toVar();
      for (const distance of [CELL * 0.6, CELL * 1.2]) for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const beside = from.add(vec2(x, z).mul(distance)).toConst();
        If(found.equal(0).and(lookUp(heights, beside).lessThanEqual(y)), () => {
          open.assign(beside);
          found.assign(1);
        });
      }
      from.assign(open);
    });
    const origin = vec3(from.x, y, from.y).toConst();

    const sky = vec4(0).toVar(), bounce = vec4(0).toVar();
    Loop(RAYS, ({ i: ray }) => {
      // Evenly over the sphere
      const up = float(ray).add(0.5).mul(2 / RAYS).oneMinus().toConst();
      const angle = float(ray).mul(2.399963).toConst();
      const across = up.pow2().oneMinus().sqrt();
      const direction = vec3(angle.cos().mul(across), up, angle.sin().mul(across)).toConst();
      const weight = vec4(direction.mul(0.5), 0.25).mul(4 * Math.PI / RAYS / Math.PI).toConst();
      const distance = float(FIRST_STEP).toVar(), last = float(0).toVar();
      const light = float(-1).toVar(); // that of what the ray hits, or none
      Loop(STEPS, () => {
        const p = origin.add(direction.mul(distance)).toConst();
        If(p.y.lessThan(0), () => {
          const ground = origin.add(direction.mul(origin.y.div(direction.y.negate()))).toConst();
          light.assign(smoothstep(3, 0, lookUp(shade, ground.xz)).mul(sun.y));
          Break();
        });
        const height = lookUp(heights, p.xz).toConst();
        If(height.greaterThan(p.y), () => {
          // On a roof that it comes down on, or else on a wall that is taken to face it
          const before = origin.add(direction.mul(last)).toConst();
          const facing = before.y.greaterThan(height).select(sun.y, max(sun.xz.dot(direction.xz.normalize().negate()), 0));
          const at = before.y.greaterThan(height).select(height, p.y);
          const dark = lookUp(shade, before.xz).toConst();
          light.assign(smoothstep(dark.sub(2), dark.add(2), at.add(2)).mul(facing));
          Break();
        });
        If(p.y.greaterThan(TOP * 1.4), () => { Break(); });
        last.assign(distance);
        distance.mulAssign(STEP_GROWTH);
      });
      If(light.greaterThanEqual(0), () => {
        bounce.addAssign(weight.mul(light));
      }).ElseIf(up.greaterThan(0), () => {
        sky.addAssign(weight);
      }).Else(() => {
        bounce.addAssign(weight.mul(sun.y)); // far away, on the ground
      });
    });
    textureStore(volume, uvec3(i, j, k), sky).toWriteOnly();
    textureStore(volume, uvec3(i, j.add(LEVELS), k), bounce).toWriteOnly();
  })().compute(SIZE * LEVELS * SIZE / SLABS);

  const sampleVolume = (half) => {
    const at = positionWorld.add(normalWorld.mul(CELL * 0.6)).toConst();
    const level = levelAt(max(at.y, 0)).clamp(0.5, LEVELS - 0.5).add(half * LEVELS);
    const uvw = vec3(at.x.div(CELL * SIZE), level.div(LEVELS * 2), at.z.div(CELL * SIZE));
    return max(texture3D(volume, uvw).level(0).dot(vec4(normalWorld, 1)), 0);
  };
  const away = positionWorld.xz.sub(middle).abs();
  const inReach = smoothstep(CELL * SIZE * 0.47, CELL * SIZE * 0.4, max(away.x, away.y));

  const visibility = Fn(() => {
    // Of the light that the same surface would get in the open, which the environment and the hemisphere light hold
    const open = normalWorld.y.mul(0.5).add(0.5);
    const seen = sampleVolume(0).add(0.06).div(open.add(0.06)).clamp();
    return mix(canyonSkyAONode(), mix(float(REFLECTED_SKY), float(1), seen), inReach);
  })();
  const bounce = Fn(() => sunlight.mul(vec3(...ALBEDO)).mul(sampleVolume(1)).mul(inReach))();

  let pending = 0, next = 0, version = -1, traced = false;
  const cellNow = new THREE.Vector2(), sunNow = new THREE.Vector3();

  function update(renderer, camera, light) {
    middle.value.set(camera.x, camera.z);
    sunlight.value.copy(light.color).multiplyScalar(light.intensity);
    cellNow.set(Math.floor(camera.x / CELL), Math.floor(camera.z / CELL));
    sunNow.copy(light.position).normalize();
    const jump = !traced || cellNow.distanceTo(center.value) > SIZE / 8;
    // The shade is ready before the sun is where it is going, as the time of day changes
    const moved = sunNow.distanceToSquared(sun.value) > 1e-6;
    if (shade.version !== version || moved || !cellNow.equals(center.value) || !traced) {
      version = shade.version;
      center.value.copy(cellNow);
      sun.value.copy(sunNow);
      pending = SLABS;
      traced = true;
    }
    // All of it at once after a jump across the city
    for (let count = jump ? SLABS : Math.min(pending, 1); count > 0; count--, pending--) {
      slab.value = next;
      next = (next + 1) % SLABS;
      renderer.compute(trace);
    }
  }

  return { visibility, bounce, update };
}

export { createStreetLight };
