import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, float, int, uint, uvec3, vec2, vec3, vec4, uniform, texture3D, textureStore, instanceIndex, hash, mix, max, min, exp,
  smoothstep, dot, renderGroup
} from 'three/tsl';

// Clouds with volume: fair-weather cumulus that drifts over the city and shades it, under thin streaks of ice cloud.
//   1. A small tiling volume of noise is worked out once, and from it the rough shape of the clouds, in a volume that repeats
//      every PERIOD metres. How much cloud lies between each place in it and the sun is worked out when the sun moves.
//   2. A compute shader marches rays through both into a picture of the whole sky, a few rows a frame. Two finished pictures,
//      moved to where the wind and the camera have got to since, blend into each other while the next one is made.
//   3. Another one works out how much sun the layer lets through, for all of it at once (`sunlightAt`).

const PERIOD = 12800; // m
const NOISE_SIZE = 64;
const SHAPE_SIZE = 256, SUN_SIZE = 256, LEVELS = 16; // of the volumes of the clouds' shape and sunlight, across and up
const BASE = 1150, TOP = 2250; // m
const MIDDLE = 1450; // m, the height at which the pictures are moved
const EARTH = 6.36e6; // m
const LOWEST = 0.022; // the sine of the angle above the horizon from which they show

const SIZE = 1024; // of the pictures, across
const SLICES = [512, 256, 128, 64]; // frames that a picture takes: the fewer, the faster the camera moves
const DRIFT = 80; // m that it may move meanwhile
const QUICK_SLICES = 8; // while the time of day changes
const STEPS = 80, SUN_STEPS = 10;
const NEAR_SUN_STEP = 45; // m, the part of the way to the sun in which the billows count
const BLUR = 60; // m, how far the volume of the sunlight smears the edges of the clouds, which would shade them
const GAP = 500; // m to the next cloud, at least, for each 1 below 0 of the density
const LONGEST = 9000; // m, the part of a ray in the layer that is marched
const SUN_REACH = 1000; // m
const EXTINCTION = 0.05; // per metre, in the middle of a cloud
const SUN_GAIN = 3.2; // for the light scattered many times, which the three rounds below fall short of

const WIND = [7, 3.5]; // m/s
const JUMP = 200; // m in a frame, from which the pictures can no longer be moved along

const SHADE_STEPS = 16;
const MIN_SHADE_SLOPE = 0.5; // a low sun's rays pass through so much of the layer that hardly any would get to the city
const THROUGH = 0.14; // of the sunlight under the thickest cloud

/** Distance along a ray, which starts at height `y` and climbs by `up`, to a height above the round earth */
const distanceTo = (height, y, up) => {
  const rise = height.sub(y);
  return rise.mul(2).div(up.add(up.mul(up).add(rise.mul(2 / EARTH)).sqrt()));
};

/** Places on the upper half of a sphere, spread over a square with its border as the horizon */
const toSquare = (direction) => {
  const p = direction.xz.div(direction.x.abs().add(direction.z.abs()).add(max(direction.y, 0)));
  return vec2(p.x.add(p.y), p.x.sub(p.y)).mul(0.5).add(0.5);
};
const fromSquare = (uv) => {
  const q = uv.mul(2).sub(1).toConst();
  const p = vec2(q.x.add(q.y), q.x.sub(q.y)).mul(0.5).toConst();
  return vec3(p.x, float(1).sub(p.x.abs()).sub(p.y.abs()), p.y).normalize();
};

function storageVolume(width, height, depth, type = THREE.HalfFloatType) {
  const volume = new THREE.Storage3DTexture(width, height, depth);
  volume.type = type;
  volume.format = THREE.RGBAFormat;
  volume.generateMipmaps = false;
  return volume;
}

/** Tiling noise. Red: billows, joined by smoother noise. Green, blue: billows, finer and finest. Alpha: smooth. */
function createNoise(volume) {
  const at = (cell, frequency) => {
    const c = cell.add(frequency).mod(frequency).toConst();
    return uint(c.x.add(c.y.mul(frequency)).add(c.z.mul(frequency * frequency))).add(frequency * 7919).mul(3).toConst();
  };
  // 1 at points scattered one to a cell, 0 far from them
  const billows = (p, frequency) => Fn(() => {
    const q = p.mul(frequency).toConst();
    const cell = q.floor().toConst(), f = q.sub(cell).toConst();
    const nearest = float(1).toVar();
    Loop(27, ({ i }) => {
      const offset = vec3(float(i.mod(3)), float(i.div(3).mod(3)), float(i.div(9))).sub(1).toConst();
      const seed = at(cell.add(offset), frequency);
      const point = offset.add(vec3(hash(seed), hash(seed.add(1)), hash(seed.add(2)))).sub(f).toConst();
      nearest.assign(min(nearest, dot(point, point)));
    });
    return nearest.sqrt().oneMinus();
  })();
  const smooth = (p, frequency) => Fn(() => {
    const q = p.mul(frequency).toConst();
    const cell = q.floor().toConst(), f = q.sub(cell).toConst();
    const w = f.mul(f).mul(f).mul(f.mul(f.mul(6).sub(15)).add(10)).toConst();
    const sum = float(0).toVar();
    Loop(8, ({ i }) => {
      const corner = vec3(float(i.mod(2)), float(i.div(2).mod(2)), float(i.div(4))).toConst();
      const seed = at(cell.add(corner), frequency);
      const slope = vec3(hash(seed), hash(seed.add(1)), hash(seed.add(2))).mul(2).sub(1);
      const share = mix(w.oneMinus(), w, corner).toConst();
      sum.addAssign(dot(slope, f.sub(corner)).mul(share.x).mul(share.y).mul(share.z));
    });
    return sum;
  })();
  return Fn(() => {
    const index = int(instanceIndex).toConst();
    const cell = vec3(float(index.mod(NOISE_SIZE)), float(index.div(NOISE_SIZE).mod(NOISE_SIZE)), float(index.div(NOISE_SIZE * NOISE_SIZE))).toConst();
    const p = cell.add(0.5).div(NOISE_SIZE).toConst();
    const b4 = billows(p, 4).toConst(), b8 = billows(p, 8).toConst(), b14 = billows(p, 14).toConst(), b20 = billows(p, 20).toConst();
    const fine = smooth(p, 4).add(smooth(p, 8).mul(0.5)).add(smooth(p, 16).mul(0.25)).mul(0.6).add(0.5).clamp().toConst();
    const coarse = b4.mul(0.625).add(b8.mul(0.25)).add(b14.mul(0.125)).toConst();
    const joined = fine.add(coarse.mul(0.9).sub(0.25)).mul(0.62).clamp();
    textureStore(volume, uvec3(cell), vec4(joined, coarse, b8.mul(0.55).add(b14.mul(0.3)).add(b20.mul(0.15)), fine)).toWriteOnly();
  })().compute(NOISE_SIZE ** 3);
}

/** `renderer`: may be null, for a sky without clouds */
function createClouds(renderer) {
  const noise = storageVolume(NOISE_SIZE, NOISE_SIZE, NOISE_SIZE, THREE.UnsignedByteType);
  noise.wrapS = noise.wrapT = noise.wrapR = THREE.RepeatWrapping;
  const pictures = storageVolume(SIZE, SIZE, 3); // one behind the other

  const coverage = uniform(0.4);
  const sun = new THREE.Vector3(0, 1, 0);
  // Where the camera is in the layer, which the wind moves: now, and when each of the pictures was begun
  const eye = uniform(new THREE.Vector3()).setGroup(renderGroup);
  const origins = [0, 1, 2].map(() => new THREE.Vector3());
  // The picture under way. What is in it stays the same from its first row to its last.
  const drawing = {
    origin: uniform(new THREE.Vector3()), sun: uniform(new THREE.Vector3()), coverage: uniform(0), layer: uniform(2, 'int'), row: uniform(0, 'int')
  };
  const shown = [0, 1].map((layer) => ({ origin: uniform(new THREE.Vector3()).setGroup(renderGroup), layer: uniform(layer).setGroup(renderGroup) }));
  const blend = uniform(1).setGroup(renderGroup);

  // The rough shape, without what depends on the height and on how much of the sky is covered
  const shapes = storageVolume(SHAPE_SIZE, LEVELS, SHAPE_SIZE);
  shapes.wrapS = shapes.wrapR = THREE.RepeatWrapping;
  const cellOf = (size) => {
    const index = int(instanceIndex).toConst();
    return uvec3(index.mod(size), index.div(size).mod(LEVELS), index.div(size * LEVELS)).toConst();
  };
  const placeOf = (cell, size) => vec3(cell).add(0.5).mul(vec3(PERIOD / size, (TOP - BASE) / LEVELS, PERIOD / size)).toConst();
  const shapeClouds = Fn(() => {
    const cell = cellOf(SHAPE_SIZE);
    const p = placeOf(cell, SHAPE_SIZE);
    const flat = vec3(p.x, p.y.add(BASE).mul(0.6), p.z).toConst();
    const weather = texture3D(noise, vec3(p.x, 0, p.z).div(PERIOD)).level(0).a.sub(0.5);
    const shape = texture3D(noise, flat.mul(2 / PERIOD)).level(0).toConst();
    const towers = texture3D(noise, flat.mul(5 / PERIOD)).level(0).g;
    const sum = shape.r.mul(0.4).add(shape.g.mul(0.2)).add(towers.mul(0.4)).add(weather.mul(0.5));
    textureStore(shapes, cell, vec4(sum, 0, 0, 0)).toWriteOnly();
  })().compute(SHAPE_SIZE * LEVELS * SHAPE_SIZE);
  const inVolume = (p, h) => vec3(p.x.div(PERIOD), h, p.z.div(PERIOD));

  // How thick the cloud is at a place in the layer, 0 to 1, or how far it is from being any (below 0). `cover`: of the sky,
  // `detail`: how much of the finest billows to carve out of it
  const densityAt = (p, height, cover, detail) => {
    const h = height.sub(BASE).div(TOP - BASE).toConst();
    const result = float(0).toVar();
    If(h.greaterThan(0).and(h.lessThan(1)), () => {
      // Flat underneath, and the thinner the higher it gets
      const body = texture3D(shapes, inVolume(p, h)).level(0).r.add(cover.mul(0.6)).sub(0.735).mul(1.7)
        .sub(h.mul(0.36)).sub(smoothstep(0.05, 0, h).mul(0.3)).toConst();
      If(body.greaterThan(0), () => {
        const carved = body.mul(9).toVar();
        if (detail) {
          const lumps = texture3D(noise, vec3(p.x, height, p.z).mul(9 / PERIOD)).level(0).b.toConst();
          const fine = texture3D(noise, vec3(p.x, height, p.z).mul(31 / PERIOD)).level(0).b.toConst();
          // Round lumps on top, wisps underneath
          const billows = lumps.mul(0.68).add(fine.mul(0.32)).toConst();
          const erosion = mix(billows, billows.oneMinus(), smoothstep(0.02, 0.15, h)).toConst();
          carved.subAssign(erosion.mul(detail).mul(2.1));
        }
        result.assign(carved.clamp());
      }).Else(() => { result.assign(body); });
    });
    return result;
  };

  // How many metres of the thickest cloud are on the way to the sun, past the first NEAR_SUN_STEP
  const sunDepths = storageVolume(SUN_SIZE, LEVELS, SUN_SIZE);
  sunDepths.wrapS = sunDepths.wrapR = THREE.RepeatWrapping;
  const castOnClouds = Fn(() => {
    const cell = cellOf(SUN_SIZE);
    const p = placeOf(cell, SUN_SIZE);
    const sum = float(0).toVar();
    for (let k = 0; k < SUN_STEPS; k++) {
      const at = (i) => NEAR_SUN_STEP + (SUN_REACH - NEAR_SUN_STEP) * (i / SUN_STEPS) ** 1.5;
      const s = (at(k) + at(k + 1)) / 2;
      sum.addAssign(densityAt(p.add(drawing.sun.mul(s)), p.y.add(BASE).add(drawing.sun.y.mul(s)), drawing.coverage, 0).max(0).mul(at(k + 1) - at(k)));
    }
    textureStore(sunDepths, cell, vec4(sum, 0, 0, 0)).toWriteOnly();
  })().compute(SUN_SIZE * LEVELS * SUN_SIZE);

  const henyey = (cosine, g) => float(1 + g * g).sub(cosine.mul(2 * g)).pow(-1.5).mul((1 - g * g) / (4 * Math.PI));

  // Red: the sunlight that arrives; green: that of the sky; blue: that from below; alpha: what shows of the sky behind
  const draw = (count) => Fn(() => {
    const index = int(instanceIndex).toConst();
    const x = index.mod(SIZE).toConst(), y = index.div(SIZE).add(drawing.row).toConst();
    const direction = fromSquare(vec2(float(x), float(y)).add(0.5).div(SIZE)).toConst();
    const start = drawing.origin.toConst();
    const near = distanceTo(float(BASE), start.y, direction.y).toConst();
    const light = vec3(0).toVar(), clear = float(1).toVar();
    If(direction.y.greaterThan(LOWEST), () => {
      const far = min(distanceTo(float(TOP), start.y, direction.y), near.add(LONGEST)).toConst();
      const step = near.mul(0.004).add(12).toConst();
      const cosine = direction.dot(drawing.sun).toConst();
      const phases = [0, 1, 2].map((k) => mix(henyey(cosine, 0.78 * 0.5 ** k), henyey(cosine, -0.2 * 0.5 ** k), 0.45).toConst());
      const dither = hash(index.add(drawing.row.mul(SIZE))).toConst();
      const detail = smoothstep(30000, 6000, near).mul(0.75).add(0.25).toConst();
      const t = near.add(dither.mul(step)).toVar();
      Loop(STEPS, () => {
        If(t.greaterThan(far), () => { Break(); });
        const p = start.add(direction.mul(t)).toConst();
        const height = p.y.add(t.mul(t).mul(0.5 / EARTH)).toConst();
        const density = densityAt(p, height, drawing.coverage, detail).toConst();
        If(density.greaterThan(0.004), () => {
          const h = height.sub(BASE).div(TOP - BASE).toConst();
          const s = NEAR_SUN_STEP / 2;
          const close = densityAt(p.add(drawing.sun.mul(s)), height.add(drawing.sun.y.mul(s)), drawing.coverage, detail).max(0).mul(NEAR_SUN_STEP);
          const depth = texture3D(sunDepths, inVolume(p.add(drawing.sun.mul(BLUR)), h.add(drawing.sun.y.mul(BLUR / (TOP - BASE))))).level(0).r.add(close).mul(EXTINCTION).toConst();
          const direct = phases.reduce((sum, phase, k) => sum.add(phase.mul(0.55 ** k).mul(exp(depth.mul(-(0.4 ** k))))), float(0));
          // The hollows see less of the sky
          const open = density.oneMinus().mul(0.5).add(0.5).toConst();
          const source = vec3(direct.mul(SUN_GAIN), h.mul(1.04).clamp(0, 0.65).add(0.25).mul(open), exp(h.mul(-3.5)).mul(open));
          const passed = exp(density.mul(-EXTINCTION).mul(step)).toConst();
          light.addAssign(source.mul(clear).mul(passed.oneMinus()));
          clear.mulAssign(passed);
          If(clear.lessThan(0.01), () => { Break(); });
        });
        t.addAssign(density.greaterThan(0).select(step, max(step.mul(1.5), density.mul(-GAP))));
      });
    });
    textureStore(pictures, uvec3(x, y, drawing.layer), vec4(light, max(clear.sub(0.01).div(0.99), 0))).toWriteOnly();
  })().compute(SIZE * SIZE / count);

  // A picture, seen from where the camera is now
  const look = (direction, { origin, layer }) => {
    const moved = direction.mul(distanceTo(float(MIDDLE), eye.y, direction.y)).add(eye).sub(origin);
    const uv = toSquare(moved.normalize()).clamp(0.5 / SIZE, 1 - 0.5 / SIZE);
    return texture3D(pictures, vec3(uv, layer.add(0.5).div(3))).level(0);
  };

  /** What is in the sky in a direction: the light of the sun, of the sky and from below that gets to the eye, and how clear it is */
  const at = (direction) => mix(look(direction, shown[0]), look(direction, shown[1]), blend);

  /** How much of the sky streaks of ice cloud cover, 0 to 1 */
  const streaksAt = (direction) => {
    const p = direction.xz.mul(distanceTo(float(8500), eye.y, direction.y)).add(eye.xz).toConst();
    const along = vec2(p.x.mul(0.8).add(p.y.mul(0.6)), p.y.mul(0.8).sub(p.x.mul(0.6))).toConst();
    const read = (x, y, slice) => texture3D(noise, vec3(x, y, slice)).level(0).a;
    const bend = read(along.x.div(50000), along.y.div(30000), 0.3).sub(0.5).mul(2600).toConst();
    const where = read(along.x.div(75000), along.y.div(48000), 0.7);
    const across = along.y.add(bend).toConst();
    const threads = read(along.x.div(42000), across.div(9000), 0.5).mul(0.5).add(read(along.x.div(23000), across.div(3700), 0.1).mul(0.3))
      .add(read(along.x.div(9000), across.div(1300), 0.9).mul(0.2));
    return smoothstep(0.45, 0.8, where).mul(smoothstep(0.35, 0.8, threads));
  };

  // The shade of the layer, along the sun's rays from the underside up. It goes in a layer of someone else's texture, as the
  // deferred lighting has no room for another one.
  let shade = null, castShade = null;
  const slope = uniform(new THREE.Vector2()).setGroup(renderGroup); // how far the rays go sideways for each metre up
  const wind = uniform(new THREE.Vector2()).setGroup(renderGroup);
  const strength = uniform(1).setGroup(renderGroup);

  /** `volume`: wraps around in x & z, where it is `size` cells across. The shade goes in the cells at height `layer`. */
  function setShadeTexture(volume, size, layer, height) {
    shade = { volume, v: (layer + 0.5) / height };
    castShade = Fn(() => {
      const index = int(instanceIndex).toConst();
      const x = index.mod(size).toConst(), z = index.div(size).toConst();
      const sum = float(0).toVar();
      const step = (TOP - BASE) / SHADE_STEPS;
      Loop(9 * SHADE_STEPS, ({ i }) => {
        const part = vec2(float(i.mod(3)), float(i.div(3).mod(3))).add(0.5).div(3);
        const up = float(i.div(9)).add(0.5).mul(step).toConst();
        const p = vec2(float(x), float(z)).add(part).mul(PERIOD / size).add(slope.mul(up)).toConst();
        sum.addAssign(densityAt(vec3(p.x, 0, p.y), up.add(BASE), coverage, 0).max(0));
      });
      const depth = sum.mul(step * EXTINCTION / 9);
      textureStore(volume, uvec3(x, layer, z), vec4(min(depth, 8), 0, 0, 0)).toWriteOnly();
    })().compute(size * size);
    castVersion = -1;
  }

  /** The share of the sunlight that gets to a place under the clouds */
  const sunlightAt = (position) => {
    if (!shade) return float(1);
    const p = position.xz.add(slope.mul(float(BASE).sub(position.y))).add(wind).div(PERIOD);
    const depth = texture3D(shade.volume, vec3(p.x, shade.v, p.y)).level(0).r;
    return mix(float(1), exp(depth.mul(-0.9)).mul(1 - THROUGH).add(THROUGH), strength);
  };

  let ready = false, next = 0, slices = SLICES[0], layers = [0, 1, 2], unsettled = 0;
  let version = 0, castVersion = -1, castOnCloudsVersion = -1;
  let blended = 0; // how far the two pictures shown had blended when the one under way was begun
  let pace = 0; // m a frame
  const passes = new Map();
  const drawPass = (count) => {
    if (!passes.has(count)) passes.set(count, draw(count));
    return passes.get(count);
  };

  function show(...pair) {
    for (const [i, { origin, layer }] of shown.entries()) {
      layer.value = pair[i];
      origin.value.copy(origins[pair[i]]);
    }
  }

  function begin() {
    next = 0;
    blended = blend.value;
    slices = unsettled > 0 ? QUICK_SLICES : SLICES.find((n) => n * pace <= DRIFT) ?? SLICES.at(-1);
    drawing.layer.value = layers[2];
    drawing.origin.value.copy(eye.value);
    drawing.sun.value.copy(sun);
    drawing.coverage.value = coverage.value;
    origins[layers[2]].copy(eye.value);
    if (ready && castOnCloudsVersion !== version) {
      castOnCloudsVersion = version;
      renderer.compute(castOnClouds);
    }
  }

  /** The time of day: what share of the sky they cover, and the sun's or the moon's direction */
  function setSky(amount, direction) {
    if (coverage.value === amount && sun.equals(direction)) return;
    coverage.value = amount;
    sun.copy(direction);
    const low = Math.max(direction.y, Math.hypot(direction.x, direction.z) * MIN_SHADE_SLOPE, 1e-3);
    slope.value.set(direction.x / low, direction.z / low);
    strength.value = THREE.MathUtils.smoothstep(direction.y, 0, 0.5) * 0.6 + 0.4;
    version++;
    if (!ready || slices === QUICK_SLICES) {
      unsettled = 3; // the picture under way and the two after it
      return;
    }
    unsettled = 2; // a slow picture under way is given up for a quick one
    begin();
  }

  /** All of it at once */
  function redraw() {
    if (!renderer) return;
    if (!ready) for (const pass of [createNoise(noise), shapeClouds]) renderer.compute(pass);
    ready = true;
    begin();
    drawing.row.value = 0;
    renderer.compute(drawPass(1));
    layers = [layers[0], layers[2], layers[1]];
    unsettled = 0;
    show(layers[1], layers[1]);
    blend.value = 0;
    begin();
  }

  const last = new THREE.Vector3();
  /** Every frame. `seconds`: since the last one. Returns whether the sky has just caught up with a new time of day. */
  function update(camera, seconds) {
    wind.value.x -= WIND[0] * seconds;
    wind.value.y -= WIND[1] * seconds;
    eye.value.set(camera.x + wind.value.x, camera.y, camera.z + wind.value.y);
    if (!ready) return false;
    if (castShade && castVersion !== version) {
      castVersion = version;
      renderer.compute(castShade);
    }
    const moved = last.distanceTo(eye.value);
    const jumped = moved > JUMP;
    if (!jumped) pace += (moved - pace) * 0.1;
    last.copy(eye.value);
    if (jumped) {
      redraw();
      return false;
    }
    drawing.row.value = next * SIZE / slices;
    renderer.compute(drawPass(slices));
    next++;
    blend.value = blended + (1 - blended) * next / slices;
    if (next < slices) return false;
    layers = [layers[1], layers[2], layers[0]];
    blend.value = 0;
    show(layers[0], layers[1]);
    const settled = unsettled === 1;
    if (unsettled > 0) unsettled--;
    begin();
    return settled;
  }

  return { at, streaksAt, sunlightAt, setShadeTexture, setSky, redraw, update };
}

export { createClouds, LOWEST };
