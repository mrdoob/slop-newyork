import * as THREE from 'three/webgpu';
import {
  Fn,
  float,
  vec2,
  vec3,
  vec4,
  mat3,
  mat4,
  color,
  uniform,
  renderGroup,
  attribute,
  uniformArray,
  int,
  select,
  varying,
  varyingProperty,
  dFdx,
  dFdy,
  positionGeometry,
  positionLocal,
  positionPrevious,
  positionWorld,
  positionView,
  positionViewDirection,
  normalLocal,
  normalWorld,
  normalWorldGeometry,
  normalGeometry,
  normalView,
  normalViewGeometry,
  modelNormalMatrix,
  frontFacing,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  screenSize,
  uv,
  time,
  sin,
  cos,
  abs,
  floor,
  fract,
  mod,
  min,
  max,
  clamp,
  mix,
  step,
  smoothstep,
  dot,
  cross,
  length,
  normalize,
  reflect,
  pow,
  log2,
  exp,
  exp2,
  sign,
  fwidth,
  atan,
  texture,
  rotateUV,
  If,
  sqrt,
  specularColor,
  specularColorBlended,
  specularF90
} from 'three/tsl';
import {
  CENTRAL_PARK_BOUNDS,
  ISLAND_BOUNDS,
  getIslandBoundsAtZ,
  NJ_SHORELINE_POLYGON,
  LONG_ISLAND_POLYGONS,
  streetZ
} from './city-config.js';
import { mulberry32 } from './random.js';
import {
  getAsphaltTexture, getConcreteTexture, getCrackTexture, ASPHALT_TILE, CONCRETE_TILE, CRACK_TILE, CRACK_RANGE, SLOPE_RANGE
} from './ground-textures.js';
import { TRADES, TILE as INTERIOR_TILE, LAYERS as INTERIOR_LAYERS, WALLS, FLOOR, WINDOW, getShopInteriors } from './shop-interiors.js';

// Procedural city materials: facades and interiors, vegetation, roads, water and lighting effects.

// Shared live uniforms controlled by lighting / time-of-day presets
const cityUniforms = {
  uSunColor: uniform(new THREE.Color(0xffca92)),
  uSkyTopColor: uniform(new THREE.Color(0x2c568c)),
  uSkyHorizonColor: uniform(new THREE.Color(0xebd1b5)),
  uInteriorGlow: uniform(0.78),
  uRoadWetness: uniform(0.38),
  uMipBias: uniform(0) // for lettering: picks its mipmaps for the full resolution instead of the scene's lower one (rendering.js)
};

// The leaf helpers below with a layout (setLayout) are WGSL functions, built once per shader; without one, a Fn's body
// is built again into the shader at every call.

// Deterministic 2D -> [0, 1) hash: fract(sin(dot(p, k)) * 43758.5) on the input wrapped (exactly) into [0, 1024), so
// sin's argument stays below ~1e5. Unwrapped, it reaches the millions for centimetre detail a few hundred metres from
// the origin, where sin loses its precision and the hash breaks down into rows & stripes of repeats.
const hash2D = Fn(([p]) => {
  return hashWrapped(fract(vec2(p).mul(1.0 / 1024.0)).mul(1024.0));
}).setLayout({ name: 'hash2D', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });
const hashWrapped = (q) => fract(sin(dot(q, vec2(12.9898, 78.233))).mul(43758.5453));

// Value noise from a table: 256 x 256 random lattice values in four independent channels, interpolated by the texture
// unit (the fade applied to the coordinates first): one fetch for what would take four hashes, and four layers at once.
// The lattice repeats every 256 cells, wrapped exactly so the coordinates stay small. The filtering's fixed-point weights
// step in 1/256ths of a cell: fine for tones & masks, too coarse for bump relief (see tableNoiseFine). noise2D: one layer
// of it. tableCell: one cell's four values, unfiltered (cells are whole numbers).
const NOISE_TABLE = 256;
let _noiseTable = null;
function noiseTable() {
  if (_noiseTable) return _noiseTable;
  const data = new Uint8Array(NOISE_TABLE * NOISE_TABLE * 4);
  let seed = 0x2545f491;
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = seed >>> 24;
  }
  _noiseTable = new THREE.DataTexture(data, NOISE_TABLE, NOISE_TABLE, THREE.RGBAFormat);
  _noiseTable.wrapS = _noiseTable.wrapT = THREE.RepeatWrapping;
  _noiseTable.magFilter = THREE.LinearFilter;
  // Mipmaps & anisotropy for tableNoiseFiltered; every other lookup reads level 0
  _noiseTable.minFilter = THREE.LinearMipmapLinearFilter;
  _noiseTable.generateMipmaps = true;
  _noiseTable.anisotropy = 4;
  _noiseTable.needsUpdate = true;
  return _noiseTable;
}
const tableNoise = Fn(([p]) => {
  const pv = vec2(p).toVar();
  const i = floor(pv);
  const f = pv.sub(i);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  return texture(noiseTable(), fract(i.mul(1.0 / NOISE_TABLE)).add(u.add(0.5).mul(1.0 / NOISE_TABLE))).level(0);
});
const noise2D = (p) => tableNoise(p).x;
const tableCell = (i) => texture(noiseTable(), fract(vec2(i).mul(1.0 / NOISE_TABLE)).add(0.5 / NOISE_TABLE)).level(0);
// The same noise filtered for the pixel's footprint by the texture unit, trilinear & anisotropic from the gradients of p
// across the pixel (gx, gy): it settles to its mean as its cells shrink below a pixel, and at grazing angles keeps its
// detail along the footprint's short axis, as a texture would, instead of fading out with the long one. The gradients
// need uniform control flow (take them first); the lookup itself can go in a branch.
const tableNoiseFiltered = Fn(([p, gx, gy]) => {
  const pv = vec2(p).toVar();
  const i = floor(pv);
  const f = pv.sub(i);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  return texture(noiseTable(), fract(i.mul(1.0 / NOISE_TABLE)).add(u.add(0.5).mul(1.0 / NOISE_TABLE)))
    .grad(vec2(gx).mul(1.0 / NOISE_TABLE), vec2(gy).mul(1.0 / NOISE_TABLE));
});
// The same noise interpolated in full precision from the cell's four corners, smooth enough for bump relief
const tableNoiseFine = Fn(([p]) => {
  const pv = vec2(p).toVar();
  const i = floor(pv).toVar();
  const f = pv.sub(i);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0))).toVar();
  const a = tableCell(i), b = tableCell(i.add(vec2(1.0, 0.0)));
  const c = tableCell(i.add(vec2(0.0, 1.0))), d = tableCell(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

/**
 * Mikkelsen's Surface-Gradient Hardware Derivative Bump Mapping (ported from CityGeneratorUtils.js)
 * Wrapped in Fn() so `height` is evaluated once into a scalar parameter before dFdx/dFdy!
 */
const bumpNormal = Fn(([height]) => {
  const h = float(height).toVar();
  const dpdx = positionView.dFdx();
  const dpdy = positionView.dFdy();
  const r1 = dpdy.cross(normalView);
  const r2 = normalView.cross(dpdx);
  const det = dpdx.dot(r1);
  const grad = det.sign().mul(h.dFdx().mul(r1).add(h.dFdy().mul(r2)));
  return det.abs().mul(normalView).sub(grad).normalize();
});

/**
 * A sample of a surface tile (ground-textures.js), its slope unpacked: xy = slope along the tile's u & v, z = tone,
 * w = variance of the slopes finer than the pixel, along each axis
 */
const groundTile = (sample) => {
  const t = sample.toVar();
  const slope = t.xy.mul(255 / 127).sub(128 / 127).mul(SLOPE_RANGE).toVar();
  return vec4(slope, t.z, max(t.w.mul(SLOPE_RANGE * SLOPE_RANGE).sub(dot(slope, slope)), 0.0).mul(0.5));
};
// View-space normal `n` of level ground, tilted by the slope of its relief along world x & z
const slopedNormal = (n, slope) => normalize(n.sub(cameraViewMatrix.mul(vec4(slope.x, 0.0, slope.y, 0.0)).xyz));
// GGX roughness `micro` widened by the per-axis variance of slopes too fine for the pixel (alpha^2 grows by twice that)
const widenedRoughness = (micro, variance) => sqrt(sqrt(pow(micro, 4.0).add(variance.mul(2.0))));
/**
 * Coverage of a crack of half width `halfWidth` (m; none where <= 0) at `distance` (m) from its middle, for a pixel `px`
 * metres across
 */
const crackCover = (distance, halfWidth, px) => {
  const drawn = max(halfWidth, px.mul(0.6)).toVar();
  return smoothstep(drawn.add(px.mul(0.6)).add(0.0005), drawn.sub(px.mul(0.6)).sub(0.0005), distance).mul(clamp(halfWidth.div(drawn), 0.0, 1.0));
};

/**
 * Filter-Width Anti-Aliased Filled Band (ported from CityGenerator.js)
 * Wrapped in Fn() so its inputs are evaluated once into variables before fwidth (inlined at each call: a WGSL function
 * can't take the derivatives of its caller's values).
 */
const lineAA = Fn(([coord, halfWidth]) => {
  const c = float(coord).toVar();
  const hw = float(halfWidth).toVar();
  const aa = fwidth(c).max(0.0001).toVar();
  const effHw = max(hw, aa.mul(0.5)).toVar();
  const cov = smoothstep(effHw.add(aa), effHw.sub(aa), abs(c));
  return cov.mul(min(float(1.0), hw.div(effHw)));
});

/**
 * Filter-Width Anti-Aliased Repeating Grid Line (ported from CityGenerator.js & SidewalkGenerator.js)
 */
const gridLine = Fn(([coord, period, halfWidth]) => {
  const p = float(period).toVar();
  const g = float(coord).div(p).toVar();
  const d = float(0.5).sub(abs(fract(g).sub(0.5))).toVar();
  const aa = fwidth(g).max(0.0001).toVar();
  const hw = float(halfWidth).div(p).toVar();
  const effHw = max(hw, aa.mul(0.5)).toVar();
  const cov = smoothstep(effHw.add(aa), effHw.sub(aa), d);
  return cov.mul(min(float(1.0), hw.div(effHw)));
});

/**
 * Box-Filtered Periodic Pulse: fraction of a footprint `w` wide around `x` where fract() lies in [a, b].
 * Exact anti-aliasing that settles to the mean coverage (b - a) once a period shrinks below a pixel, so facade grids
 * don't shimmer or moiré at distance & grazing angles. Pass the in-cell coordinate (fract) for precision.
 */
const filteredPulse = Fn(([x, a, b, w]) => {
  const p = float(x).toVar();
  const lo = float(a).toVar();
  const hi = float(b).toVar();
  const hw = max(float(w), 0.0001).mul(0.5).toVar();
  const integral = (t) => floor(t).mul(hi.sub(lo)).add(clamp(fract(t), lo, hi).sub(lo));
  return integral(p.add(hw)).sub(integral(p.sub(hw))).div(hw.mul(2.0));
}).setLayout({
  name: 'filteredPulse',
  type: 'float',
  inputs: [{ name: 'x', type: 'float' }, { name: 'a', type: 'float' }, { name: 'b', type: 'float' }, { name: 'w', type: 'float' }]
});

// Share of [x - s, x + s] covered by the non-repeating interval [a, b].
const boxCoverage = Fn(([x, a, b, s]) => {
  const xv = float(x).toVar();
  const sv = max(float(s), 0.001).toVar();
  return clamp(min(xv.add(sv), b).sub(max(xv.sub(sv), a)).div(sv.mul(2.0)), 0.0, 1.0);
}).setLayout({
  name: 'boxCoverage',
  type: 'float',
  inputs: [{ name: 'x', type: 'float' }, { name: 'a', type: 'float' }, { name: 'b', type: 'float' }, { name: 's', type: 'float' }]
});

// Four random values (0..1) for whole numbers `i` up to a few thousand, without the cost of as many sines (hash42 of
// Dave Hoskins' "Hash without Sine")
const roomCell = Fn(([i]) => {
  const p = fract(i.xyxy.mul(vec4(0.1031, 0.1030, 0.0973, 0.1099))).toVar();
  p.addAssign(dot(p, p.wzxy.add(33.33)));
  return fract(p.xxyz.add(p.yzzw).mul(p.zywx));
}).setLayout({ name: 'roomCell', type: 'vec4', inputs: [{ name: 'i', type: 'vec2' }] });

// Rooms lit by the colour `warm` or `cool` (`warmth`: the share of warm ones)
const LAMPS = {
  home: { warm: 0xffd6a6, cool: 0xf1ede8 },
  office: { warm: 0xffd6a4, cool: 0xe2ebf8 }
};

// Keep distant lit windows in 1–2 pixel clusters. Adjacent world-anchored scales cross-fade, and
// the half-width inset leaves room for filtering at cell edges while preserving mean brightness.
// `wide`: how many clusters side by side switch together, as offices light whole stretches of a floor.
const distantWindowLight = (grid, fw, probability, seed, warmth, lamps, wide) => {
  const mean = mix(color(lamps.cool), color(lamps.warm), warmth).mul(probability).toVar();
  const light = vec3(mean).toVar();
  If(cityUniforms.uInteriorGlow.greaterThan(0.5), () => {
    const level = log2(max(max(fw.x, fw.y).mul(4.0), 2.0)).toVar();
    const scale = exp2(floor(level)).toVar();
    const cluster = (size) => {
      const p = grid.div(size).toVar();
      const width = fw.div(size).toVar();
      const random = roomCell(floor(vec2(p.x.div(wide), p.y)).add(vec2(seed, 73.0))).toVar();
      const coverage = filteredPulse(fract(p.x), 0.25, 0.75, width.x)
        .mul(filteredPulse(fract(p.y), 0.25, 0.75, width.y));
      return mix(color(lamps.cool), color(lamps.warm), step(warmth.oneMinus(), random.y))
        .mul(step(float(1.0).sub(probability), random.x)).mul(random.z.add(0.5)).mul(coverage).mul(4.0);
    };
    const clustered = mix(cluster(scale), cluster(scale.mul(2.0)), smoothstep(0.0, 1.0, fract(level)));
    light.assign(mix(mean, clustered, smoothstep(0.5, 1.2, cityUniforms.uInteriorGlow)));
  });
  return light;
};

// By day, in clusters alike, the windows whose blinds are down are paler than the rest: a factor with a mean of 1
const distantBlinds = (grid, fw, seed, wide) => {
  const level = log2(max(max(fw.x, fw.y).mul(4.0), 2.0)).toVar();
  const scale = exp2(floor(level)).toVar();
  const cluster = (size) => {
    const p = grid.div(vec2(size.mul(wide), size)).toVar();
    const width = fw.div(vec2(size.mul(wide), size)).toVar();
    return roomCell(floor(p).add(vec2(seed, 29.0))).x.sub(0.5)
      .mul(filteredPulse(fract(p.x), 0.05, 0.95, width.x)).mul(filteredPulse(fract(p.y), 0.15, 0.85, width.y));
  };
  return mix(cluster(scale), cluster(scale.mul(2.0)), fract(level)).mul(1.5).add(1.0);
};

/**
 * Occlusion-Aware Urban Canyon Sky Visibility, past the reach of street-light.js
 * Models how Manhattan street canyons occlude overhead sky irradiance near the street floor (y = 0..65m),
 * while opening up in Central Park and on upper tower shafts.
 */
const canyonSkyAONode = Fn(() => {
  const wp = positionWorld;
  // Open sky inside Central Park (city-config.js CENTRAL_PARK_BOUNDS, 5th Ave to Central Park West, 59th to 110th St)
  const cp = CENTRAL_PARK_BOUNDS;
  const inParkX = smoothstep(cp.minX - 10.0, cp.minX + 20.0, wp.x).mul(float(1.0).sub(smoothstep(cp.maxX - 20.0, cp.maxX + 10.0, wp.x)));
  const inParkZ = smoothstep(cp.minZ - 10.0, cp.minZ + 30.0, wp.z).mul(float(1.0).sub(smoothstep(cp.maxZ - 30.0, cp.maxZ + 10.0, wp.z)));
  const inPark = inParkX.mul(inParkZ);

  const heightOpenness = smoothstep(0.0, 68.0, wp.y);
  const streetCrevice = smoothstep(0.0, 7.5, wp.y).mul(0.22).add(0.78);
  const canyonAO = mix(float(0.44), float(1.0), heightOpenness).mul(streetCrevice);
  return mix(canyonAO, float(1.0), inPark);
});

// Material caches to prevent duplicate WebGPU WGSL shader compilation across blocks & landmarks
const _curtainWallCache = new Map();
const _preWarCache = new Map();

// Camera-independent facade frame: the view/world normal round trip can change the dominant axis on 45-degree
// walls. Resolve near-ties in the vertex shader and keep that choice flat across each face.
const facadeNormalVertex = normalize(modelNormalMatrix.mul(normalLocal));
const facadeWorldNormal = varying(facadeNormalVertex, 'vFacadeWorldNormal').normalize();
const facadeAlongZ = varying(
  step(abs(facadeNormalVertex.z).sub(0.0001), abs(facadeNormalVertex.x)),
  'vFacadeAlongZ'
).setInterpolation(THREE.InterpolationSamplingType.FLAT, THREE.InterpolationSamplingMode.EITHER);

// Along the wall, level, in the direction in which its facade cells count up
const wallTangent = () => vec3(facadeWorldNormal.z.negate(), 0.0, facadeWorldNormal.x)
  .mul(mix(sign(facadeWorldNormal.z).negate(), sign(facadeWorldNormal.x), facadeAlongZ));
// How far a ray through the glass moves across (x) and up (y) for each metre it goes in. `across` runs along the wall's
// tangent (+x on walls facing ±z, +z on walls facing ±x, turning with walls that follow a non-grid street)
const interiorSlope = Fn(() => {
  const rayWorld = normalize(positionWorld.sub(cameraPosition)).toVar();
  const dirX = dot(rayWorld, wallTangent()).toVar();
  const dirY = rayWorld.y.toVar();
  const dirZ = max(abs(dot(rayWorld, facadeWorldNormal)), 0.05).toVar();
  return vec2(dirX, dirY).div(dirZ);
});

/**
 * The room behind a pane, in metres: `at` is where the ray meets its shell (x from the middle, y from the floor, z from
 * the glass) and `through( z )` where it passes that depth. Rooms span whole window bays (`bays`), so that their walls end
 * at piers and mullions. `room`, `more` & `pane` are random values: two sets for the room and one for the window.
 */
function roomBehind({ grid, cellV, bayWidth, floorHeight, seed, slope: given }, bays, phase, height, depth) {
  const slope = (given ?? interiorSlope()).toVar();
  const across = grid.x.add(phase).div(bays).toVar();
  const cell = floor(grid).toVar();
  const key = vec2(floor(across), cell.y).add(seed).toVar();
  const width = bayWidth.mul(bays).toVar();
  const origin = vec2(fract(across).sub(0.5).mul(width), cellV.mul(floorHeight)).toVar();
  const steep = abs(slope).max(0.001).toVar();
  const up = step(0.0, slope.y).toVar();
  const toSide = width.mul(0.5).sub(origin.x.mul(sign(slope.x))).div(steep.x).toVar();
  const toFlat = mix(origin.y, height.sub(origin.y), up).div(steep.y).toVar();
  const z = min(min(toSide, toFlat), depth).toVar();
  const at = vec3(origin.add(slope.mul(z)), z).toVar();
  const back = step(depth, z).toVar();
  const flat = step(toFlat, toSide).mul(back.oneMinus()).toVar();
  const ceiling = flat.mul(up).toVar(), ground = flat.sub(ceiling).toVar();
  // Corners are darker: the distances from the hit to the walls, the floor & the ceiling and the back
  const side = back.add(flat).oneMinus();
  const open = vec3(width.mul(0.5).sub(abs(at.x)), min(at.y, height.sub(at.y)), depth.sub(z)).mul(1.6).add(vec3(side, flat, back)).clamp(0.0, 1.0);
  const corners = open.x.mul(open.y).mul(open.z).mul(0.4).add(0.6).toVar();
  return {
    slope, steep, width, height, at, z, back, ceiling, ground, corners,
    room: roomCell(key).toVar(), more: roomCell(key.add(vec2(101.0, 57.0))).toVar(), pane: roomCell(cell.add(seed).add(vec2(31.0, 173.0))).toVar(),
    through: (d) => origin.add(slope.mul(d))
  };
}

// Random values of a storey of a building
const floorCell = ({ grid, seed }) => roomCell(vec2(floor(grid.y).add(19.0), seed));

/**
 * A room of an apartment: a ceiling light or a floor lamp whose light falls off across it, painted walls with a door and a
 * picture, a sofa, a bookcase; behind the glass drapes, a roller shade pulled down some way, or nothing. Assigns its
 * colour by `day` and the `light` that comes out of it when the lamps are on. `foot`: the pixel's size in metres.
 */
function homeInterior(view, foot, warmth, probability, day, light) {
  const storey = floorCell(view).toVar();
  const bays = step(0.5, storey.x).add(2.0).toVar();
  const depth = 4.8;
  const r = roomBehind(view, bays, floor(storey.y.mul(bays)), view.floorHeight.mul(0.93).toVar(), float(depth));
  const { room, more, pane, at } = r;
  const band = (p, a, b, w) => boxCoverage(p, a, b, w.mul(0.5));

  const lit = step(probability.oneMinus(), room.x);
  const tone = mix(color(LAMPS.home.cool), mix(color(LAMPS.home.warm), color(0xffcb98), room.w.mul(0.7)), step(warmth.oneMinus(), more.w));
  const lamps = tone.mul(lit.mul(room.z.mul(room.z).mul(0.85).add(0.25)).add(0.012)).toVar();

  // Drapes to both sides, or a shade: the windows of a room have the same kind, not all pulled equally far
  const shift = r.slope.mul(0.1).toVar();
  const u = view.pane.x.add(shift.x.div(view.paneSize.x)).toVar(), v = view.pane.y.add(shift.y.div(view.paneSize.y)).toVar();
  const fu = foot.x.div(view.paneSize.x).toVar(), fv = foot.y.div(view.paneSize.y);
  const hasShade = step(0.42, room.w).toVar();
  const drawn = mix(0.1, 0.3, more.z).add(step(0.86, pane.x).mul(0.3)).toVar();
  const drapes = max(band(u, -9.0, drawn, fu), band(u, drawn.oneMinus(), 9.0, fu));
  const pulled = mix(mix(0.12, 0.6, more.z), pane.y, step(0.6, pane.x)).mul(step(room.w, 0.9));
  const cover = mix(drapes, band(v, pulled.oneMinus(), 9.0, fv), hasShade).toVar();

  If(cover.lessThan(1.0), () => {
    const mirror = step(0.5, more.w).mul(2.0).sub(1.0).toVar(); // which side the furniture is on
    const shell = mix(mix(color(0xe9e0cf), color(0xc9b494), room.y), mix(color(0x9fb0a8), color(0xb08a74), more.x), step(0.72, more.z)).toVar();
    If(r.back.greaterThan(0.5), () => {
      const across = at.x.mul(mirror).toVar();
      const door = band(across, 0.7, 1.6, foot.x).mul(band(at.y, 0.0, 2.1, foot.y));
      const picture = band(across, -1.5, -0.4, foot.x).mul(band(at.y, 1.35, 2.1, foot.y));
      shell.assign(mix(mix(shell, color(0x6a5440), door), mix(color(0x2c4456), color(0x9a5f38), pane.w), picture));
    }).ElseIf(r.ground.greaterThan(0.5), () => {
      const rug = band(at.x, r.width.mul(-0.28), r.width.mul(0.28), foot.x).mul(band(at.z, 1.4, 3.6, foot.y.div(r.steep.y)));
      shell.assign(mix(mix(color(0x5b3d26), color(0x8a6442), room.y), mix(color(0x7a3b32), color(0x50687a), more.x), rug.mul(0.85)));
    }).ElseIf(r.ceiling.greaterThan(0.5), () => {
      shell.assign(color(0xe6e0d4));
    });

    // The furniture stands across the room, and a floor lamp beside it
    const stand = mix(1.7, 3.0, more.x).toVar();
    If(stand.lessThan(r.z), () => {
      const f = r.through(stand).toVar();
      const across = f.x.mul(mirror).toVar();
      const sofa = band(across, -1.3, 0.5, foot.x).mul(band(f.y, 0.0, 0.82, foot.y));
      const bookcase = band(across, 1.5, 2.3, foot.x).mul(band(f.y, 0.0, 1.95, foot.y)).mul(step(0.5, more.y));
      shell.assign(mix(shell, mix(color(0x4b5a62), color(0x6d4a34), room.w), max(sofa, bookcase)));
    });

    const lampAt = mix(vec3(mirror.mul(0.95), 1.55, stand), vec3(0.0, r.height.sub(0.35), depth * 0.5), step(0.45, more.y)).toVar();
    const toLamp = at.sub(lampAt).toVar();
    const lampSeen = r.through(lampAt.z).sub(lampAt.xy).toVar();
    const bulb = band(lampSeen.x, -0.2, 0.2, foot.x).mul(band(lampSeen.y, -0.14, 0.14, foot.y)).mul(step(lampAt.z, r.z));
    const falloff = float(1.9).div(dot(toLamp, toLamp).mul(0.75).add(1.0)).add(0.16);
    shell.mulAssign(r.corners);
    day.assign(shell.mul(float(1.1).div(at.z.mul(at.z).mul(0.3).add(1.0)).add(0.12)));
    light.assign(shell.mul(falloff.add(bulb.mul(3.0))));
  });
  If(cover.greaterThan(0.0), () => {
    const pleats = sin(u.mul(44.0).add(pane.z.mul(6.0))).mul(0.22).mul(smoothstep(0.045, 0.015, fu)).add(0.9);
    const cloth = mix(mix(mix(color(0xd3c6ac), color(0x6b7c86), step(0.5, more.x)), color(0x94604a), step(0.8, more.x)).mul(pleats), color(0xe4dbc6), hasShade).toVar();
    day.assign(mix(day, cloth, cover));
    light.assign(mix(light, cloth.mul(mix(0.2, mix(0.28, 0.5, v), hasShade)), cover)); // what it lets through
  });
  light.mulAssign(lamps);
  return cover;
}

/**
 * An open-plan office: a white ceiling with rows of lights, carpet, rows of desks with their screens and the core of the
 * building at the back, behind blinds let down some way. Whole stretches of a floor are lit, by the same lights.
 */
function officeInterior(view, foot, warmth, probability, day, light) {
  const storey = floorCell(view).toVar();
  const bays = step(0.5, storey.x).mul(2.0).add(3.0).toVar();
  const depth = 8.5;
  const r = roomBehind(view, bays, floor(storey.y.mul(bays)), view.floorHeight.mul(0.97).toVar(), float(depth));
  const { room, more, pane, at } = r;
  const band = (p, a, b, w) => boxCoverage(p, a, b, w.mul(0.5));
  const row = (p, period, share, w) => filteredPulse(fract(p.div(period)), 0.0, share, w.div(period));

  const lit = step(probability.mul(storey.z.mul(storey.z).mul(2.25).add(0.25)).oneMinus(), room.x);
  const tone = mix(color(LAMPS.office.cool), color(LAMPS.office.warm), step(warmth.oneMinus(), storey.y.mul(0.75).add(room.y.mul(0.25))));
  const lamps = tone.mul(lit.mul(room.z.mul(0.6).add(0.35)).add(0.015)).toVar();

  // Blinds: many are up; some hang as the whole room has them, others each their own way
  const v = view.pane.y.add(r.slope.y.mul(0.08).div(view.paneSize.y)).toVar();
  const pulled = mix(more.w.sub(0.35).max(0.03), pane.y, step(0.6, pane.x));
  const cover = band(v, pulled.oneMinus(), 9.0, foot.y.div(view.paneSize.y)).toVar();

  If(cover.lessThan(1.0), () => {
    const shell = color(0xc2bfb8).toVar();
    const lamplight = mix(0.85, 0.4, at.z.div(depth)).toVar();
    const deep = foot.y.div(r.steep.y).toVar(); // the pixel's size along the floor & the ceiling
    If(r.ceiling.greaterThan(0.5), () => {
      // Recessed lights: long rows or separate panels, the same all over the floor
      const panels = row(at.x.add(more.z), 2.4, 0.26, foot.x).mul(mix(row(at.z, 2.4, 0.5, deep), 1.0, step(0.5, storey.w)));
      shell.assign(color(0xc9c7c1));
      lamplight.addAssign(panels.mul(3.4));
    }).Else(() => {
      If(r.back.greaterThan(0.5), () => {
        const accent = mix(mix(color(0x5d7484), color(0x9c7450), step(0.35, more.x)), color(0x77826a), step(0.7, more.x));
        const doors = row(at.x.add(more.z.mul(3.0)), 4.2, 0.22, foot.x).mul(band(at.y, 0.0, 2.1, foot.y));
        shell.assign(mix(mix(shell, mix(accent, color(0x8c6f52), step(0.6, room.y)), step(0.4, more.y)), color(0x4a4440), doors));
      }).ElseIf(r.ground.greaterThan(0.5), () => {
        shell.assign(mix(color(0x4d5257), color(0x6a6259), storey.w));
      });
      // Desk tops, seen from above, and what stands on them
      const DESK = 0.74;
      const toDesk = r.through(0).y.sub(DESK).div(r.steep.y).toVar();
      If(r.slope.y.lessThan(0.0).and(toDesk.greaterThan(0.0)).and(toDesk.lessThan(r.z)), () => {
        const desks = row(r.through(toDesk).x.add(more.w), 3.0, 0.94, foot.x).mul(row(toDesk.sub(0.9), 2.6, 0.55, deep));
        shell.assign(mix(shell, mix(color(0xb99c78), color(0xd8d6d0), step(0.5, storey.w)), desks));
      });
      const s = r.through(1.6).toVar();
      If(r.z.greaterThan(1.6).and(s.y.lessThan(1.5)).and(s.y.greaterThan(0.5)), () => {
        const slot = s.x.add(more.w).div(1.5).toVar();
        const things = roomCell(vec2(floor(slot).add(view.seed), view.seed.add(floor(view.grid.y)).add(211.0))).toVar();
        const screens = filteredPulse(fract(slot), 0.2, 0.62, foot.x.div(1.5)).mul(band(s.y, DESK, things.x.mul(0.3).add(1.0), foot.y))
          .mul(step(0.3, things.y));
        shell.assign(mix(shell, color(0x3a3e44), screens));
      });
    });
    shell.mulAssign(r.corners);
    day.assign(shell.mul(float(1.1).div(at.z.mul(0.35).add(1.0))));
    light.assign(shell.mul(lamplight));
  });
  If(cover.greaterThan(0.0), () => {
    const slats = filteredPulse(fract(v.mul(view.paneSize.y).div(0.07)), 0.0, 0.3, foot.y.div(0.07)).mul(-0.45).add(1.13);
    const cloth = color(0xc4c1b8).mul(slats).toVar();
    day.assign(mix(day, cloth, cover));
    light.assign(mix(light, cloth.mul(0.42), cover));
  });
  light.mulAssign(lamps);
  return cover;
}
homeInterior.lamps = LAMPS.home;
homeInterior.distant = { day: 0x82796a, light: 0.34, wide: 1 };
officeInterior.lamps = LAMPS.office;
officeInterior.distant = { day: 0x7c7c78, light: 0.36, wide: 3 };

/**
 * The interior (homeInterior or officeInterior), traced only where `coverage` (the share of the pixel that is glazing) is
 * non-zero: walls, frames, spandrels and roofs skip it, as their outputs weight it by that coverage or by a narrower mask.
 * Once windows shrink to a pixel or two there is no room to see, and they skip it as well: lit windows merge into filtered
 * clusters, so distant towers don't twinkle in motion. Returns a mat3: the colour by day, the light at night, and how far
 * blinds or curtains cover the window.
 */
function interiorBehind(interior, coverage, facade, pane, floorHeight, seed, warmth, probability) {
  return Fn(() => {
    // Whatever takes derivatives is evaluated here, outside the branch
    const fw = vec2(facade.fw).toVar();
    const grid = vec2(facade.gridU, facade.gridV).toVar();
    const size = vec2(facade.bayWidth, floorHeight).toVar();
    const day = vec3(0.0).toVar(), light = vec3(0.0).toVar(), drawn = float(0.0).toVar();
    If(coverage.greaterThan(0.0), () => {
      const { distant, lamps } = interior;
      const own = floor(seed).add(facade.boxSeed).toVar(); // the building's
      const far = smoothstep(0.3, 0.8, max(fw.x, fw.y)).toVar();
      If(far.lessThan(1.0), () => {
        const view = { slope: facade.slope, grid, cellV: facade.cellUV.y, bayWidth: size.x, floorHeight: size.y, seed: own, pane, paneSize: size.mul(facade.paneShare ?? (interior === homeInterior ? 0.54 : 0.8)) };
        drawn.assign(interior(view, fw.mul(size).toVar(), warmth, probability, day, light));
      });
      If(far.greaterThan(0.0), () => {
        day.assign(mix(day, color(distant.day).mul(distantBlinds(grid, fw, own, distant.wide)), far));
        drawn.assign(mix(drawn, 0.3, far));
        light.assign(mix(light, distantWindowLight(grid, fw, probability, own, warmth, lamps, distant.wide).mul(distant.light), far));
      });
    });
    return mat3(day, light, vec3(drawn));
  })().toVar();
}

// Street fronts may have shops; courtyard walls have windows and shared lot-line walls are solid masonry.
const WALL_KINDS = { shop: 0, front: 1, rear: 2, lotLine: 3, screen: 4 }; // a screen hides the machines on a roof

// A door in the middle of every 28 m or so of wall: metres from the middle of the nearest, and how wide its stretch is
const entrancePlace = (wallS, wallW) => {
  const width = wallW.div(max(floor(wallW.div(28).add(0.5)), 1));
  return { width, x: fract(wallS.div(width)).sub(0.5).mul(width) };
};

/**
 * Shared facade coordinates and masks. World-space by default; createFacadeBoxes and createBuildingFootprints
 * supply wall dimensions to fit whole window bays between the corners. `cornerPier` reserves solid masonry
 * at each end above the ground-floor shops. Partial storeys and the coping remain solid at each wall's top.
 */
function facadeCell(windowWidth, floorHeight, boxLocal, cornerPier = 0, footprintLocal = false) {
  // Local walls use geometry normals; world-space walls use the stable facade frame.
  const nWall = boxLocal ? normalGeometry : facadeWorldNormal;
  const nW = abs(nWall);
  let isRoof = step(0.75, nW.y);
  const alongZ = boxLocal ? step(nW.z, nW.x) : facadeAlongZ;
  let uCoord = mix(positionWorld.x, positionWorld.z, alongZ);
  let bayWidth = float(windowWidth);
  let gridU = uCoord.div(bayWidth);
  let inPier = float(0.0);
  let rim = float(0.0);
  let kind = float(WALL_KINDS.front);
  let tone = float(0.5);
  let wallS = float(0.0);
  let wallW = float(1.0);
  let wallH = float(1.0);
  let exposedHeight = float(1.0);
  let fromTop = float(0.0);
  let boxSeed = float(0.0);
  let nearDoor = float(1.0);

  if (boxLocal) {
    const box = attribute('box', 'vec4'); // width, height, depth (exposed height for footprints), seed + tone
    // Merged footprints carry normalized distance along each wall, metres below its top, and its WALL_KINDS treatment.
    const wall = footprintLocal ? attribute('facadeWall', 'vec3') : null;
    const wallWidth = footprintLocal ? box.x : mix(box.x, box.z, alongZ);
    if (footprintLocal) {
      kind = wall.z;
      // The top of a parapet is the coping of its wall
      rim = isRoof.mul(step(WALL_KINDS.lotLine - 0.5, kind));
      isRoof = isRoof.sub(rim);
    }
    // The seed's fraction (0.1..0.9, never near an integer so floor() is stable on inexact varyings) is the tone
    tone = fract(box.w).sub(0.1).div(0.8);
    boxSeed = floor(box.w);
    // Whole-bay offset per wall so walls don't repeat each other's windows
    const wallSeed = floor(box.w.add(dot(nWall, vec3(17.0, 0.0, 37.0))));
    const along = footprintLocal ? wall.x : mix(positionGeometry.x, positionGeometry.z, alongZ).add(0.5); // 0..1 along the wall
    wallW = wallWidth;
    // Read painted signs left to right when facing the wall.
    const flip = mix(step(nWall.z, 0.0), step(0.0, nWall.x), alongZ);
    wallS = mix(along, float(1.0).sub(along), flip).mul(wallWidth);
    wallH = box.y;
    exposedHeight = footprintLocal ? box.z : box.y;
    fromTop = footprintLocal ? wall.y : float(0.5).sub(positionGeometry.y).mul(box.y);
    if (cornerPier > 0) {
      const pier = min(float(cornerPier), wallWidth.mul(0.2));
      const inner = wallWidth.sub(pier.mul(2.0));
      const bays = max(floor(inner.div(windowWidth).add(0.497)), 1.0); // not on a half: walls measure in half metres, and floor() must not flip between pixels
      const s = along.mul(wallWidth); // metres from the wall's corner
      bayWidth = inner.div(bays);
      gridU = s.sub(pier).div(bayWidth).add(wallSeed);
      inPier = float(1.0).sub(step(pier, s).mul(step(s, wallWidth.sub(pier))));
    } else {
      const bays = max(floor(wallWidth.div(windowWidth).add(0.497)), 1.0);
      bayWidth = wallWidth.div(bays);
      gridU = along.mul(bays).add(wallSeed);
    }
    if (footprintLocal) {
      // The bays that the entrance (createBuildingEntrance) takes up or crowds
      const fromCentre = float(0.5).sub(fract(gridU)).mul(bayWidth).mul(float(1.0).sub(flip.mul(2.0)));
      const door = entrancePlace(wallS, wallW);
      nearDoor = step(abs(door.x.add(fromCentre)), bayWidth.mul(0.5).add(0.9)).max(step(wallW, 6.0));
    }
    uCoord = gridU.mul(bayWidth);
  }

  // Height over the building's foot, which Central Park's hills raise & lower
  const vCoord = footprintLocal ? attribute('box', 'vec4').y.add(0.22).sub(attribute('facadeWall', 'vec3').y) : positionWorld.y;
  const gridV = vCoord.div(floorHeight);
  const cellId = vec2(floor(gridU), floor(gridV));
  const cellUV = vec2(fract(gridU), fract(gridV));
  const fw = vec2(fwidth(gridU), fwidth(gridV));

  // Ground floor is strictly floor index 0 (0.0 <= gridV < 1.0) so floor 1 is never sliced in half
  // and below-grade skirt/foundation vertices (gridV < 0) do not render ground-floor storefronts!
  const floor0 = step(0.0, gridV).mul(float(1.0).sub(step(1.0, gridV)));
  const wall = float(1.0).sub(isRoof);
  const isGroundFloor = floor0.mul(float(1.0).sub(step(WALL_KINDS.shop + 0.5, kind)));
  const blank = step(WALL_KINDS.lotLine - 0.5, kind).mul(wall);
  const back = step(WALL_KINDS.rear - 0.5, kind).mul(wall);
  // Fronts without shops have ground-floor windows, but not where their doors are
  const baseWall = floor0.sub(isGroundFloor).mul(float(1.0).sub(back)).mul(wall).mul(nearDoor);
  // A box that isn't a whole number of storeys (landmark tiers) ends in a solid parapet instead of slicing a row of
  // windows, and starts with one above the roof it stands on; every wall is capped by a coping at its top
  let partial = float(0.0);
  let coping = float(0.0);
  if (boxLocal) {
    const top = vCoord.add(fromTop);
    const floorBase = floor(gridV).mul(floorHeight);
    const belowTop = step(floorBase.add(floorHeight), top.add(0.05));
    // Surveyed walls start at the sidewalk; only stacked boxes need a bottom cutoff.
    const whole = footprintLocal ? belowTop : step(top.sub(wallH).sub(0.05), floorBase).mul(belowTop);
    partial = float(1.0).sub(whole).mul(wall);
    coping = float(1.0).sub(step(0.32, fromTop)).mul(wall);
  }
  const solid = max(max(inPier.mul(float(1.0).sub(isGroundFloor)), blank), max(partial, baseWall));
  return {
    isRoof, uCoord, vCoord, gridU, gridV, cellId, cellUV, fw, bayWidth, isGroundFloor, solid, back, blank, tone,
    wallS, wallW, wallH, exposedHeight, fromTop, boxSeed, partial, coping, kind, floor0, rim
  };
}

// The shops: the name and the small print on their sign bands and awnings (a row each of the label atlas, white on clear)
// and the word on their blade signs (js/storefront-details.js). Each run of TRADES.length follows the order of the trades
// in shop-interiors.js, which furnishes them.
const STOREFRONTS = [
  ['CORNER MARKET', 'DELI', 'GROCERIES · SANDWICHES · COLD BEER'], ['COFFEE & BAKERY', 'CAFE', 'ESPRESSO · PASTRIES · BREAKFAST ALL DAY'],
  ['BOOKS & RECORDS', 'BOOKS', 'NEW · USED · OUT OF PRINT'], ['CLEANERS', 'CLEANERS', 'SAME DAY SERVICE · ALTERATIONS'],
  ['FLOWERS', 'FLOWERS', 'WEDDINGS · EVENTS · WE DELIVER'], ['HARDWARE', 'HARDWARE', 'KEYS · PAINT · PLUMBING · ELECTRICAL'],
  ['PIZZA', 'PIZZA', 'BRICK OVEN · HEROS · PASTA'], ['NAIL SALON', 'NAILS', 'MANICURE · PEDICURE · WAXING'],
  ['WINE & LIQUORS', 'WINE', 'FINE WINES · SPIRITS · CHILLED CHAMPAGNE'], ['PHARMACY', 'PHARMACY', 'PRESCRIPTIONS · SURGICAL SUPPLIES'],
  ['LAUNDROMAT', 'LAUNDRY', 'WASH · DRY · FOLD · OPEN 7 DAYS'], ['OPTICIAN', 'OPTICAL', 'EYE EXAMS · CONTACT LENSES'],
  ['SHOE REPAIR', 'SHOES', 'HEELS · SOLES · SHINE'], ['THAI KITCHEN', 'THAI', 'LUNCH · DINNER · FREE DELIVERY'],
  ['VINTAGE CLOTHING', 'VINTAGE', 'BUY · SELL · TRADE'], ['BARBER SHOP', 'BARBER', 'HAIRCUTS · HOT TOWEL SHAVES'],
  ['NEIGHBORHOOD DELI', 'DELI', 'HOT & COLD SANDWICHES · CATERING'], ['BAGELS', 'BAGELS', 'HAND ROLLED · BAKED ALL DAY'],
  ['RARE BOOKS', 'BOOKS', 'PRINTS · MAPS · FIRST EDITIONS'], ['TAILOR & CLEANERS', 'TAILOR', 'CUSTOM SUITS · REPAIRS'],
  ['GARDEN & FLOWERS', 'PLANTS', 'PLANTS · POTS · BOUQUETS'], ['PAINT & HARDWARE', 'PAINT', 'LOCKSMITH · TOOLS · HOUSEWARES'],
  ['PIZZA BY THE SLICE', 'PIZZA', 'SLICES · CALZONES · COLD DRINKS'], ['BEAUTY SALON', 'BEAUTY', 'NAILS · FACIALS · THREADING'],
  ['LIQUOR STORE', 'LIQUOR', 'WINES · WHISKEY · DISCOUNT PRICES'], ['DRUGS & SUNDRIES', 'DRUGS', 'COSMETICS · VITAMINS · CARDS'],
  ['WASH & FOLD', 'LAUNDRY', 'DROP OFF · PICK UP · SELF SERVICE'], ['EYEWEAR', 'OPTICAL', 'FRAMES · LENSES · SUNGLASSES'],
  ['SHOES & LEATHER', 'SHOES', 'BAGS · BELTS · REPAIRS'], ['NOODLE HOUSE', 'NOODLES', 'DUMPLINGS · SOUPS · RICE'],
  ['MENSWEAR', 'SUITS', 'SUITS · SHIRTS · TIES'], ['HAIRCUTS', 'HAIR', 'MEN · WOMEN · CHILDREN · WALK IN']
].map(([name, blade, line]) => ({ name, blade, line }));
const SIGN_ROW = { width: 640, height: 80 };
const SIGN_FONTS = ['800 $ sans-serif', '700 $ serif', '900 $ Impact, "Arial Narrow", sans-serif', 'italic 700 $ Georgia, serif', '700 $ "Trebuchet MS", sans-serif'];
let _storefrontSignTexture;

function getStorefrontSignTexture() {
  if (_storefrontSignTexture) return _storefrontSignTexture;
  const { width, height } = SIGN_ROW;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height * STOREFRONTS.length;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  STOREFRONTS.forEach(({ name, line }, i) => {
    ctx.font = SIGN_FONTS[i % SIGN_FONTS.length].replace('$', '44px');
    ctx.fillText(name, width / 2, i * height + 31, width * 0.94);
    ctx.font = '600 15px sans-serif';
    ctx.fillText(line, width / 2, i * height + 66, width * 0.8);
  });
  _storefrontSignTexture = new THREE.CanvasTexture(canvas);
  return _storefrontSignTexture;
}

// The shop name in `row` of the label atlas, at u (0..1 left to right) and v (0..1 down the letters)
function storefrontLabel(row, u, v) {
  const rows = STOREFRONTS.length;
  return texture(getStorefrontSignTexture(), vec2(u.clamp(0, 1), float(1).sub(row.add(v.clamp(0, 1)).div(rows)))).bias(cityUniforms.uMipBias);
}

// Shop signs, backlit awnings and the lights under them come on with the evening: 0 by day and at golden hour (an
// uInteriorGlow of 0.24 and 0.48), 1 from twilight on (1.25 and 1.55)
const SHOP_NIGHT = [0.5, 1.4];
const shopNightFactor = () => smoothstep(SHOP_NIGHT[0], SHOP_NIGHT[1], cityUniforms.uInteriorGlow);

// The value of `values` at t (0..1), stepping through them in equal shares: colours (hex) or nodes
const pickNode = (t, values, make = color) => values.map((v) => typeof v === 'number' ? make(v) : v)
  .reduce((acc, v, i) => mix(acc, v, step(i / values.length, t)));

// The front of one shop (a quad of building-footprints.js). wall: metres from its left end seen from the street, its
// width and the height of its top; shop: who keeps it (building-details.js shopAt): a seed for the hashes that pick its
// door side, frame, base and sign, its name, whether it is lit and whether an awning carries its name instead of the
// sign band; y: world height. Piers and the sign stand proud of the windows, most entrances are set back further, and
// behind the glass are the room, what stands in it and the window display of the shop's trade (shop-interiors.js), each
// at its own depth. The dark shops pull their roll-down gates in the evening. Returns a mat4, by column: colour, emission,
// roughness with metalness & relief, and the slope of the gates' slats (the tangent of their tilt, upwards).
const SHOP = { floor: 0.22, ceiling: 3.15, pier: 0.2, head: 2.9, setBack: 0.16, entry: 1.3, entryHeight: 2.5, stands: 2.1, display: 0.4 };
const SLAT = { height: 0.095, groove: 0.2, slope: 0.4 }; // of the gates: m, share of it, tangent of the steepest tilt

function storefront(wall, shop, y) {
  const x = wall.x, width = wall.y, top = wall.z;
  const fw = vec2(fwidth(x), fwidth(y)).toVar();
  // Walls too narrow for a shop are left as dark panels
  const mask = step(2.4, width);

  // One branch works out all of the outputs at once
  return Fn(() => {
    const out = mat4(vec4(0.07, 0.068, 0.064, 0), vec4(0), vec4(0.55, 0, 0, 0), vec4(0)).toVar();
    If(mask.greaterThan(0.001), () => {
      const id = vec2(shop.x, 0);
      const lit = shop.z;
      const { x: choice, y: style, z: signPick, w: gatePick } = roomCell(id.add(vec2(3, 17))).toVar();
      const band = (p, a, b, w) => boxCoverage(p, a, b, w.mul(0.5));
      const night = shopNightFactor();

      // How far the view ray moves to the right (x) and up (y) for each metre that it goes in
      const ray = positionWorld.sub(cameraPosition).toVar();
      const n = facadeWorldNormal;
      const inward = max(abs(dot(ray, n)), 0.1).toVar();
      const slope = vec2(dot(ray, vec3(n.z, 0, n.x.negate())), ray.y).div(inward).toVar();
      const steep = abs(slope).max(0.001).toVar();
      const right = step(0, slope.x).toVar(), up = step(0, slope.y).toVar();
      const at = (depth) => vec2(x, y).add(slope.mul(depth));

      // The wall plane holds the piers and all above the shop's head; the rest lies behind it, and beside it are the
      // reveals of the piers and the underside of the head
      const p = at(SHOP.setBack).toVar();
      const x0 = float(SHOP.pier), x1 = width.sub(SHOP.pier).toVar();
      const behind = band(x, x0, x1, fw.x).mul(band(y, -9, SHOP.head, fw.y)).toVar();
      const front = behind.mul(band(p.x, x0, x1, fw.x)).mul(band(p.y, -9, SHOP.head, fw.y)).toVar();

      // The entrance at one end; the display window fills the rest, split into panes of about 2 m under a row of transoms
      const doorRight = step(0.5, choice);
      const doorX = mix(x0, x1.sub(SHOP.entry), doorRight).toVar();
      const spanA = mix(doorX.add(SHOP.entry), x0, doorRight).toVar();
      const spanB = mix(x1, doorX, doorRight).toVar();
      const inEntry = band(p.x, doorX, doorX.add(SHOP.entry), fw.x).mul(band(p.y, -9, SHOP.entryHeight, fw.y)).mul(front).toVar();
      const inDisplay = band(p.x, spanA, spanB, fw.x).mul(front).toVar();
      const bars = (from, to, size, half) => {
        const pitch = to.sub(from).div(max(floor(to.sub(from).div(size).add(0.5)), 1)), bar = float(half).div(pitch);
        return filteredPulse(fract(p.x.sub(from).div(pitch).add(0.5)), float(0.5).sub(bar), float(0.5).add(bar), fw.x.div(pitch));
      };
      const display = band(p.x, spanA.add(0.05), spanB.sub(0.05), fw.x).mul(band(p.y, 0.6, 2.46, fw.y)).mul(front).mul(bars(spanA, spanB, 2.1, 0.026).oneMinus());
      const transom = band(p.x, x0.add(0.04), x1.sub(0.04), fw.x).mul(band(p.y, 2.55, 2.85, fw.y)).mul(front).mul(bars(x0, x1, 1.25, 0.02).oneMinus());
      const bulkhead = inDisplay.mul(band(p.y, -9, 0.56, fw.y)).toVar();

      // Roll-down gates: shops that stay dark close at their own moment of the evening (time-of-day changes animate
      // uInteriorGlow, so the gates come down one after another), and vacant ones stay shut all day
      const dark = float(1).sub(lit);
      const vacant = dark.mul(step(gatePick, 0.25));
      const closeAt = mix(0.55, 1.35, fract(gatePick.mul(7.31)));
      const lowered = max(vacant, dark.mul(smoothstep(closeAt.sub(0.06), closeAt.add(0.06), cityUniforms.uInteriorGlow)));
      const gateBottom = mix(float(SHOP.head), float(SHOP.floor), lowered).toVar();
      const gate = front.mul(band(p.y, gateBottom, 9, fw.y)).toVar();
      const basePick = fract(style.mul(13.7)).toVar();
      const light = mix(color(0xffe0b8), color(0xe9f1f2), step(0.5, fract(choice.mul(11.3)))).toVar();
      const surface = vec3(0).toVar(), emission = vec3(0).toVar(), finish = vec3(0.4, 0, 0).toVar(), tilt = float(0).toVar();
      const entryGlass = float(0).toVar();
      // Most pixels show nothing but glass, and skip all that isn't
      const panes = max(display, transom).mul(gate.oneMinus()).toVar();
      If(panes.lessThan(1), () => {
        // Polished granite, stone, a panel or tiles under the windows; anodised aluminium, dark bronze or black steel
        // frames, or painted wood
        const paint = pickNode(fract(style.mul(7.7)), [0x24432f, 0x5c1f1d, 0x1f2c46, 0xcfc6ae]);
        const frameColor = pickNode(style, [0xa3a7a9, 0xa3a7a9, 0x3b3027, 0x1b1d1f, paint, paint]).toVar();
        const frameRough = pickNode(style, [0.34, 0.34, 0.38, 0.42, 0.56, 0.56], float).toVar();
        const frameMetal = pickNode(style, [0.85, 0.85, 0.75, 0.55, 0, 0], float).toVar();
        const base = pickNode(basePick, [0x1d1e21, 0x6f6c67, frameColor.mul(0.85), 0xc6bfad]).toVar();
        surface.assign(frameColor);
        finish.assign(vec3(frameRough, frameMetal, 0));

        // Entrances: a flush door, or one at the back of a porch between the sides of the windows
        If(inEntry.greaterThan(0.001), () => {
          const deep = mix(0.05, 0.95, step(0.35, fract(choice.mul(5.7)))).toVar();
          const o = vec2(p.x.sub(doorX), p.y).toVar();
          const toSide = mix(o.x, float(SHOP.entry).sub(o.x), right).div(steep.x);
          const toFlat = mix(o.y.sub(SHOP.floor), float(SHOP.entryHeight).sub(o.y), up).max(0).div(steep.y);
          const z = min(min(toSide, toFlat), deep).toVar();
          const e = o.add(slope.mul(z)).toVar();
          const leaf = band(e.x, 0.12, 1.18, fw.x).mul(band(e.y, 0.24, 2.36, fw.y));
          If(z.greaterThanEqual(deep), () => {
            const handle = band(e.x, 1.0, 1.04, fw.x).mul(band(e.y, 0.95, 1.45, fw.y));
            const kickplate = leaf.mul(band(e.y, 0.24, 0.44, fw.y));
            const pane = band(e.x, 0.21, 1.09, fw.x).mul(band(e.y, 0.48, 2.27, fw.y)).mul(handle.oneMinus());
            entryGlass.assign(max(pane, band(e.x, 0.12, 1.18, fw.x).mul(band(e.y, 2.41, 2.47, fw.y))));
            surface.assign(mix(mix(frameColor.mul(0.6), frameColor, leaf), color(0x9a9c98), max(handle, kickplate)));
          }).ElseIf(toSide.lessThan(toFlat), () => {
            entryGlass.assign(band(z, 0.06, deep.sub(0.05), fw.x).mul(band(e.y, 0.6, 2.44, fw.y)));
            surface.assign(mix(frameColor.mul(0.7), base.mul(0.7), band(e.y, -9, 0.56, fw.y)));
          }).ElseIf(up.greaterThan(0.5), () => {
            // The lamp in the soffit
            const spot = length(vec2(e.x.sub(SHOP.entry / 2), z.sub(0.45)));
            surface.assign(vec3(0.42));
            emission.assign(color(0xffdfb0).mul(smoothstep(0.1, 0.07, spot).mul(2).add(0.12)).mul(lit).mul(night));
          }).Else(() => {
            const mosaic = max(filteredPulse(fract(e.x.div(0.16)), 0, 0.06, fw.x.div(0.16)), filteredPulse(fract(z.div(0.16)), 0, 0.06, fw.y.div(steep.y).div(0.16)));
            surface.assign(mix(color(0x55524c), color(0x2c2a28), mosaic));
            finish.assign(vec3(0.6, 0, 0));
          });
          entryGlass.mulAssign(inEntry);
          surface.assign(mix(surface, surface.mul(0.45), z.div(deep).mul(step(0.5, deep))));
        });

        // Granite speckle and tile grout under the windows, averaged away before they get smaller than a pixel
        If(bulkhead.greaterThan(0.001), () => {
          const fine = float(1).sub(smoothstep(0.004, 0.015, max(fw.x, fw.y)));
          const speckle = noise2D(p.mul(70)).sub(0.5).mul(fine).mul(step(basePick, 0.5));
          const joint = (v, size, w) => filteredPulse(fract(v.div(size)), 0, float(0.008).div(size), w.div(size));
          const tiled = step(0.75, basePick);
          const size = mix(float(0.9), float(0.15), tiled);
          const joints = max(joint(p.x, size, fw.x), joint(p.y, mix(float(2), float(0.15), tiled), fw.y));
          // Street dirt gathers at its foot
          const splash = smoothstep(0.5, 0.2, p.y).mul(noise2D(vec2(p.x.mul(2.3), p.y.mul(1.1)).add(id)).mul(0.5).add(0.12));
          const panel = mix(mix(base.mul(speckle.mul(0.7).add(1)), base.mul(0.45).add(0.03), joints), color(0x57524a), splash);
          surface.assign(mix(surface, panel, bulkhead));
          finish.assign(mix(finish, vec3(pickNode(basePick, [0.16, 0.3, frameRough, 0.32], float).add(splash.mul(0.4)),
            pickNode(basePick, [0.02, 0.02, frameMetal, 0.02], float), 0), bulkhead));
        });
        // The shade of the head and the reveals
        surface.mulAssign(mix(0.5, float(1).sub(smoothstep(2.35, 2.9, p.y).mul(0.45)), front));

        If(gate.greaterThan(0.001), () => {
          // Rounded slats with a dark groove between them. They fade into their average before they get finer than two
          // pixels, where they would beat with the pixels' rows, and their tilt turns into roughness
          const slat = p.y.sub(gateBottom).div(SLAT.height).toVar(), pixel = fw.y.div(SLAT.height).toVar();
          const drawn = smoothstep(0.45, 0.2, pixel).toVar();
          const slats = mix(SLAT.groove, filteredPulse(fract(slat), 0, SLAT.groove, pixel), drawn);
          const gateFinish = fract(gatePick.mul(3.3));
          const steel = pickNode(gateFinish, [0x8b8e8d, 0x8b8e8d, 0x74777a, 0x2f4a3a, 0x6e2a24, 0x2c3f5c]);
          const rise = p.y.sub(gateBottom), bar = band(rise, 0, 0.07, fw.y).toVar();
          const grime = smoothstep(1.2, 0.0, rise).mul(0.3).add(noise2D(vec2(p.x.mul(0.8), p.y.mul(3.0)).add(id)).mul(0.15));
          const ribbed = mix(steel, steel.mul(0.55), slats).mul(float(1).sub(grime));
          // Graffiti, kept off the bottom bar: marker tags scribbled in patches (iso-lines of noise) on most gates, and
          // a bubble-letter piece (filled noise blobs with a dark outline) on a third of them
          const wall = band(p.y, 0.45, 2.3, fw.y).mul(band(p.x, 0.3, width.sub(0.3), fw.x));
          const where = p.add(id.mul(17.0));
          const patch = smoothstep(0.5, 0.58, noise2D(where.mul(vec2(0.9, 1.6)))).mul(band(p.y, 0.8, 2.0, fw.y));
          const scribble = noise2D(where.mul(vec2(4.5, 7.5)));
          const tag = float(1).sub(smoothstep(0.03, 0.055, abs(scribble.sub(0.5)))).mul(patch).mul(step(0.3, fract(gatePick.mul(11.7))))
            .mul(float(1).sub(smoothstep(0.01, 0.03, max(fw.x, fw.y)))); // finer than a pixel from there on
          const blob = noise2D(where.mul(vec2(0.9, 1.5)).add(5.3));
          const piece = step(0.67, fract(gatePick.mul(5.9)));
          const fill = smoothstep(0.62, 0.65, blob).mul(piece);
          const outline = smoothstep(0.57, 0.6, blob).mul(piece).sub(fill).max(0);
          const tagCol = pickNode(fract(gatePick.mul(31.7)), [0x111111, 0x111111, 0xeeeeee, 0x2a62c9, 0xc22a2a]);
          const pieceCol = pickNode(fract(gatePick.mul(23.1)), [0xe0478f, 0x3fa7e0, 0xf2c230, 0x5bc85b, 0xeeeeee]);
          const painted = mix(mix(mix(ribbed, pieceCol, fill.mul(wall)), color(0x121212), outline.mul(wall)), tagCol, tag.mul(wall));
          surface.assign(mix(surface, mix(painted, color(0x3a3c3d), bar), gate));
          finish.assign(mix(finish, vec3(widenedRoughness(0.48, drawn.mul(drawn).oneMinus().mul(SLAT.slope ** 2 / 4)), mix(float(0.6), float(0.1), step(0.5, gateFinish)), 0), gate));
          tilt.assign(sin(slat.sub(SLAT.groove / 2).mul(Math.PI * 2)).mul(SLAT.slope).mul(drawn).mul(bar.oneMinus()).mul(gate));
        });
        // In the wall plane: the piers, a hood over the windows and the sign band above it, up to a thin coping
        If(behind.lessThan(1), () => {
          // Sign bands: dark, red, green or blue with gold or white letters, or cream with black or red; most open shops
          // light their letters at night, or the whole of a cream one
          const signTop = top.sub(0.08);
          const signPanel = band(x, 0.08, width.sub(0.08), fw.x).mul(band(y, 3.0, signTop, fw.y));
          const signBg = pickNode(signPick, [0x121314, 0x173a2a, 0x7c1518, 0x15274b, 0xe4dac2, 0x2a2a2e]);
          const lightSign = step(4 / 6, signPick).mul(float(1).sub(step(5 / 6, signPick)));
          const inkPick = step(0.5, fract(signPick.mul(13.1)));
          const ink = mix(mix(color(0xd8b25c), color(0xf2efe6), inkPick), mix(color(0x1b1b1b), color(0x9c1c1c), inkPick), lightSign);
          const glows = lit.mul(step(0.35, fract(signPick.mul(5.3)))).mul(night);
          // Under an awning the band is a plain fascia: the awning carries the name
          const lettered = float(1).sub(shop.w);
          const border = signPanel.mul(step(0.5, fract(signPick.mul(3.7)))).mul(lettered)
            .mul(float(1).sub(band(x, 0.13, width.sub(0.13), fw.x).mul(band(y, 3.045, signTop.sub(0.045), fw.y))));
          // The name, centred on the band in the atlas's 8:1 proportions: up to 0.62 m tall, narrower shops get smaller ones
          const textW = min(min(signTop.sub(3.05), 0.7).mul(8), width.mul(0.9)).toVar();
          const textH = textW.div(8);
          const signUV = vec2(x.sub(width.mul(0.5)).div(textW).add(0.5), y.sub(signTop.add(3.0).mul(0.5)).div(textH).add(0.5)).toVar();
          const signLod = log2(max(fw.x.mul(SIGN_ROW.width).div(textW), fw.y.mul(SIGN_ROW.height).div(textH))).toVar();
          const signMask = band(signUV.x, 0, 1, fw.x.div(textW))
            .mul(band(signUV.y, 0, 1, fw.y.div(textH))).mul(float(1).sub(smoothstep(4, 6, signLod))).mul(lettered).toVar();
          const signInk = float(0).toVar();
          If(signMask.greaterThan(0.001), () => {
            const row = floor(shop.y.mul(STOREFRONTS.length));
            signInk.assign(storefrontLabel(row, signUV.x, float(1).sub(signUV.y)).level(signLod.clamp(0, 5)).a.mul(signMask));
          });
          const weather = noise2D(vec2(x.mul(1.3), y.mul(0.5)).add(id)).sub(0.5).mul(0.22).add(1);
          const hood = band(y, SHOP.head, 3.0, fw.y);
          // Its relief rises over four pixels, which is what slopes taken from 2 x 2 pixels can follow
          const ledge = band(y, fw.y.mul(2).add(SHOP.head), 3.0, fw.y.mul(4));
          const signFace = mix(signBg.mul(weather), ink, max(signInk, border));
          const face = mix(mix(frameColor.mul(weather), mix(frameColor, color(0x7d8082), 0.6), hood), signFace, signPanel);
          surface.assign(mix(face, surface, behind));
          finish.assign(mix(vec3(mix(frameRough, float(0.5), signPanel), mix(frameMetal, float(0.05), signPanel), ledge.mul(0.012).add(signInk.mul(0.006))), finish, behind));
          emission.assign(mix(mix(ink.mul(signInk).mul(1.6), signBg.mul(signInk.oneMinus()).mul(signPanel).mul(0.8), lightSign).mul(glows), emission, behind));
        });
      });
      const seen = max(panes, entryGlass.mul(gate.oneMinus())).clamp(0, 1).toVar();
      // Finish the opaque parts first, so that few of their values stay live through the glass
      out.assign(mat4(vec4(surface, 0), vec4(emission, 0), vec4(finish, 0), vec4(tilt)));

      If(seen.greaterThan(0.001), () => {
        // The room: its back & side walls from the picture of the trade's walls, the floor and the lamps in the ceiling
        const trade = mod(floor(shop.y.mul(STOREFRONTS.length)), TRADES.length).toVar();
        const depth = mix(4.2, 6.4, fract(choice.mul(3.3))).toVar();
        const toSide = mix(x, width.sub(x), right).div(steep.x).toVar();
        const toFlat = mix(y.sub(SHOP.floor), float(SHOP.ceiling).sub(y), up).max(0).div(steep.y).toVar();
        const z = min(min(toSide, toFlat), depth).toVar();
        const hit = at(z).toVar();
        const foot = (d) => fw.mul(float(1).add(float(d).div(inward)));
        const picture = (layer, u, v, size, texels, w) => texture(getShopInteriors(), vec2(u.div(size.width), v)).depth(int(layer))
          .level(log2(w.x.mul(INTERIOR_TILE.width / size.width).mul(w.y.mul(texels / size.height)).max(1e-6)).mul(0.5).add(cityUniforms.uMipBias).clamp(0, 8));
        const room = vec3(0).toVar();
        const far = foot(z).toVar();
        If(toFlat.lessThan(min(toSide, depth)), () => {
          const across = far.y.div(steep.y);
          const tile = (size, share) => filteredPulse(fract(hit.x.div(size)), 0, share, far.x.div(size));
          const course = (size, share) => filteredPulse(fract(z.div(size)), 0, share, across.div(size));
          const lamps = tile(2.1, 0.5).mul(course(1.7, 0.16));
          const a = tile(0.8, 0.5), b = course(0.8, 0.5);
          const checker = mix(color(0xb9b4a6), color(0x4a4c4c), a.add(b).sub(a.mul(b).mul(2)).mul(step(0.5, basePick)));
          const planks = mix(color(0x7a5536), color(0x3d2918), max(tile(0.14, 0.07), course(1.9, 0.01)));
          room.assign(mix(mix(checker, planks, step(0.5, fract(style.mul(5.1)))).mul(0.7), mix(color(0xbab7ae), vec3(4), lamps), up));
        }).Else(() => {
          const side = step(toSide, depth);
          const u = mix(hit.x, z, side), v = float(SHOP.ceiling).sub(hit.y).div(SHOP.ceiling - SHOP.floor).clamp(0, 1);
          room.assign(picture(trade.add(INTERIOR_LAYERS.walls), u, v, WALLS, INTERIOR_TILE.height, vec2(mix(far.x, far.x.div(steep.x.max(0.1)), side), far.y)).rgb
            .mul(mix(1, 0.8, side)));
        });
        room.mulAssign(mix(1.1, 0.62, z.div(depth)));
        // Counters, tables and people halfway in
        const over = (layer, share) => room.assign(room.mul(layer.a.mul(share).oneMinus()).add(layer.rgb.mul(share)));
        If(z.greaterThan(SHOP.stands), () => {
          const s = at(SHOP.stands).toVar();
          const v = float(SHOP.floor + FLOOR.height).sub(s.y).div(FLOOR.height).clamp(0.02, 0.98).add(mod(trade, 2)).mul(0.5);
          const u = s.x.sub(width.sub(FLOOR.width).max(0).mul(fract(choice.mul(17.9)))).toVar();
          over(picture(floor(trade.mul(0.5)).add(INTERIOR_LAYERS.floor), u, v, FLOOR, INTERIOR_TILE.height / 2, foot(SHOP.stands)), band(u, 0, FLOOR.width, fw.x));
        });
        // The window display, and what hangs in the window
        const d = at(SHOP.display).toVar();
        const shown = band(d.x, spanA.add(0.02), spanB.sub(0.02), fw.x);
        If(shown.greaterThan(0.001), () => {
          const v = float(WINDOW.y + WINDOW.height).sub(d.y).div(WINDOW.height).clamp(0.01, 0.99);
          // Stretched a little to fill the window, repeated in very wide ones, cut short in narrow ones
          const span = spanB.sub(spanA), fit = mix(1, max(floor(span.div(WINDOW.width).add(0.4)), 1).mul(WINDOW.width).div(span), step(4.2, span));
          over(picture(trade.add(INTERIOR_LAYERS.window), d.x.sub(spanA).mul(fit), v, WINDOW, INTERIOR_TILE.height, foot(SHOP.display)), shown);
        });

        // How much of its light the glass reflects rather than lets through: a tenth face on, most of it at grazing angles
        const grazing = float(1).sub(inward.div(length(ray))).clamp(0, 1);
        const through = float(0.9).sub(grazing.mul(grazing).mul(grazing).mul(0.72));
        // Lamps, neon and lit boards, the brightest there is, shine
        const shine = smoothstep(0.7, 1, max(max(room.r, room.g), room.b)).mul(1.2).add(1);
        const interior = room.mul(light).mul(through).toVar();
        // Shops are lit by day as well as by night, so their interiors still read through the glass by day
        const glow = interior.mul(shine).mul(lit.mul(0.62).add(0.012)).mul(max(cityUniforms.uInteriorGlow, 0.62));
        const dust = smoothstep(0.95, 0.55, p.y).mul(0.14);
        out.assign(mat4(
          vec4(mix(surface, interior.mul(mix(0.16, 0.3, lit)).add(dust.mul(0.12)), seen), 0), vec4(mix(emission, glow, seen), 0),
          vec4(mix(finish, vec3(dust.add(0.06), 0.02, 0), seen), 0), vec4(tilt)
        ));
      });
    });
    return out;
  })().toVar();
}

// Shop floors (the ground floor of every shop wall, split off by building-footprints.js) are drawn with this material
// alone, so the facade shaders above them never carry the storefront's code.
function createStorefrontMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial();
  // Not interpolated: although a quad's corners agree on its shop, GPUs may round interpolated values differently from pixel
  // to pixel, which the hashes of the seed would turn into noise
  const keeper = varying(attribute('shop', 'vec4')).setInterpolation(THREE.InterpolationSamplingType.FLAT);
  const shop = storefront(attribute('shopWall', 'vec3'), keeper, positionWorld.y);
  mat.colorNode = shop.element(0).xyz;
  mat.emissiveNode = shop.element(1).xyz;
  mat.roughnessNode = shop.element(2).x;
  mat.metalnessNode = shop.element(2).y;
  const detailFade = float(1).sub(smoothstep(18, 140, length(positionWorld.sub(cameraPosition))));
  const up = cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz;
  // The windows stay flat up to their frames, or their edges would mirror something else
  const relief = mix(bumpNormal(shop.element(2).z.mul(detailFade)), normalView, smoothstep(0.3, 0.2, shop.element(2).x));
  mat.normalNode = relief.sub(up.mul(shop.element(3).x)).normalize();
  return mat;
}

// Entrances share the facade surface, including its lighting, shadows and distance filtering.
function createBuildingEntrance(facade, trim, local, modern = false) {
  const { wallS, wallW, wallH, fromTop, boxSeed, uCoord, vCoord, back, isRoof, coping, kind } = facade;
  const place = local ? entrancePlace(wallS, wallW) : null;
  const width = local ? place.width : float(28);
  const horizontal = local ? wallS : uCoord.mul(mix(sign(facadeWorldNormal.z), sign(facadeWorldNormal.x).negate(), facadeAlongZ));
  const grid = horizontal.div(width);
  const x = local ? place.x : fract(grid).sub(0.5).mul(width), y = vCoord.sub(0.22);
  const fw = vec2(fwidth(horizontal), fwidth(vCoord)).toVar();
  const band = (p, a, b, w) => boxCoverage(p, a, b, w.mul(0.5));
  const doubleDoor = step(modern ? 5 : 18, width);
  const halfWidth = min(mix(0.56, 0.95, doubleDoor), width.mul(0.5).sub(0.28));
  const height = local ? min(2.48, vCoord.add(fromTop).sub(0.74)) : float(2.48);
  const grounded = local ? float(1).sub(step(0.35, vCoord.add(fromTop).sub(wallH))) : float(1);
  const mask = band(x, halfWidth.add(0.20).negate(), halfWidth.add(0.20), fw.x)
    .mul(band(y, 0, height.add(0.20), fw.y)).mul(grounded).mul(step(WALL_KINDS.shop + 0.5, kind))
    .mul(float(1).sub(max(max(back, isRoof), coping))).mul(step(1.3, width)).mul(step(1.7, height)).toVar();
  // Few pixels show a door, so the rest skip it. Colour, light, then x: roughness, y: relief (m)
  const door = Fn(() => {
    const result = mat3(vec3(0), vec3(0), vec3(0)).toVar();
    If(mask.greaterThan(0.001), () => {
      const recess = band(x, halfWidth.add(0.07).negate(), halfWidth.add(0.07), fw.x)
        .mul(band(y, 0.06, height.add(0.07), fw.y));
      const leaf = band(x, halfWidth.negate(), halfWidth, fw.x).mul(band(y, 0.10, height, fw.y));
      const leafX = mix(x, abs(x).sub(halfWidth.mul(0.5)), doubleDoor);
      const leafWidth = mix(halfWidth, halfWidth.mul(0.5), doubleDoor);
      const inset = band(leafX, leafWidth.sub(0.10).negate(), leafWidth.sub(0.10), fw.x);
      const glass = inset.mul(band(y, height.mul(0.48), height.sub(0.16), fw.y)).mul(leaf);
      const panel = inset.mul(band(y, 0.25, height.mul(0.40), fw.y)).mul(leaf);
      const handleX = mix(halfWidth.sub(0.13), float(0.12), doubleDoor);
      const handle = band(mix(x, abs(x), doubleDoor), handleX.sub(0.02), handleX.add(0.02), fw.x)
        .mul(band(y, 0.98, 1.34, fw.y)).mul(leaf);
      const seam = band(x, -0.018, 0.018, fw.x).mul(doubleDoor).mul(leaf);
      const glazing = glass.mul(float(1).sub(max(handle, seam)));
      const choice = hash2D(vec2(boxSeed, floor(grid)));
      const paint = modern ? color(0x282d32) : mix(color(0x49372a), color(0x263d33), step(0.5, choice));
      const painted = mix(mix(paint, paint.mul(0.62), panel), color(0x14191c), seam);
      const doorColor = mix(mix(painted, color(0x23302c), glazing), color(0xa6a69b), handle);
      result.assign(mat3(
        mix(mix(trim.mul(0.85), color(0x101515), recess), doorColor, leaf),
        color(0xffd6a0).mul(glazing).mul(0.09).mul(cityUniforms.uInteriorGlow),
        vec3(
          mix(mix(0.72, 0.43, leaf), 0.16, max(glazing, handle)),
          recess.mul(-0.025).add(leaf.mul(0.009)).sub(panel.mul(0.004)).add(handle.mul(0.012)),
          0
        )
      ));
    });
    return result;
  })().toVar();
  return { mask, color: door.element(0), emissive: door.element(1), roughness: door.element(2).x, relief: door.element(2).y };

}

// Four hashes (0..1) that tell one building from the next, constant over it and worked out per vertex: its colour, its
// window frames, whether it has a stone base... `seed`: a whole number for each building, `last`: what to take for the fourth
const buildingLook = (seed, last = hash2D(vec2(seed, 89.9))) => vec4(
  hash2D(vec2(seed, 3.1)), hash2D(vec2(seed, 17.7)), hash2D(vec2(seed, 41.3)), last
);

// What a look makes of the colours & windows of its facade style. Shared with what reflections show of a building
// (building-reflections.js).
const curtainWallTones = (look, glass, frame, surveyed = true) => ({
  // The style's own, aluminium, pale or bronze
  frame: (surveyed ? pickNode(fract(look.w.mul(12.0)), [frame, 0xa9aeb0, 0xc9c5ba, 0x4d4035]) : frame).mul(look.x.mul(0.5).add(0.72)),
  glass: mix(glass, mix(color(0x21332f), color(0x2b2620), step(0.5, look.z)), look.y.mul(0.6))
});
/** The fourth value in the look of a surveyed glass building, by its tone: the kind of its grid & of its frames, 12 of each in turn */
const glassKind = (tone) => fract(tone.mul(7.31));
/** Of a pane's bay and storey, what the frame takes on each side & the spandrel at the foot: even, bands of windows, piers that run up the whole front or nearly all glass */
const curtainWallGrid = (look) => ({ mullion: pickNode(look.w, [0.075, 0.03, 0.17, 0.035], float), spandrel: pickNode(look.w, [0.2, 0.4, 0.2, 0.09], float) });
const masonryTones = (look, stone, trim, brickShare) => {
  const brickOnly = step(0.99, brickShare);
  const reds = pickNode(look.y, [stone, 0x7a4537, 0x8d5444, 0x65382f, 0x9a6248, 0x84503f]);
  const buffs = pickNode(look.y, [0xb39c78, 0xa08562, 0xaaa08c, 0x8f5442, 0xc6bda8, 0x76543f, 0x99755a]);
  return { brick: mix(buffs, reds, brickOnly), stone: mix(mix(stone, color(0xb3aea2), look.y.mul(0.75)), trim, brickOnly) };
};
/** Of a window's bay and storey, what the wall takes on each side of the opening, and whether (1) it lies between piers that run up the whole front */
const masonryWindow = (look, front = float(1.0)) => {
  const piers = step(0.66, fract(look.z.mul(5.7))).mul(front);
  return { piers, x: mix(pickNode(fract(look.y.mul(3.9)), [0.25, 0.28, 0.21], float), float(0.15), piers), y: mix(pickNode(fract(look.x.mul(6.1)), [0.21, 0.17], float), float(0.19), piers) };
};

/**
 * The flat roof of a building at world xz (gx, gy: its gradients across the pixel): rolls of roofing felt a metre wide,
 * lapped & tarred at the seams, under one of the coatings New York's roofs get (aluminium paint, mineral cap sheet, bare
 * bitumen, gravel ballast, white reflective paint), with tar patches, the rings that ponding water leaves and soot.
 * Everything is filtered for the pixel, as most roofs are seen from high up.
 */
const flatRoof = Fn(([look, xz, gx, gy]) => {
  const p = vec2(xz).toVar();
  const foot = abs(gx).add(abs(gy)).toVar();
  const px = max(foot.x, foot.y).toVar();
  const turned = step(0.5, fract(look.y.mul(7.3)));
  const across = mix(p.x, p.y, turned).toVar(), along = mix(p.y, p.x, turned).toVar();
  const fwAcross = mix(foot.x, foot.y, turned), fwAlong = mix(foot.y, foot.x, turned);
  const kind = fract(look.x.mul(13.7));
  const coat = pickNode(kind, [0x8f8f8b, 0x9d9d98, 0x62625e, 0x6d675d, 0x474746, 0x7d766a, 0xb4b3ad]);
  const gravel = step(5 / 7, kind).mul(float(1.0).sub(step(6 / 7, kind)));

  // Rolls, each its own shade & laid in lengths of 10 m; a tarred lap where they meet
  const roll = floor(across);
  const rollCell = tableCell(vec2(roll, floor(look.z.mul(199.0)))).toVar();
  const lengths = along.div(10.0).add(rollCell.y);
  const rollTone = tableCell(vec2(roll, floor(lengths))).z.sub(0.5).mul(float(1.0).sub(smoothstep(0.4, 1.0, px)));
  const seam = max(filteredPulse(fract(across), 0.0, 0.055, fwAcross), filteredPulse(fract(lengths), 0.0, 0.006, fwAlong.div(10.0)));

  // Weathering: broad soot & wear, ponds that dry to a dark patch with a pale rim, the grain of the granules
  const broad = tableNoise(p.mul(0.11).add(look.xy.mul(97.0))).toVar();
  const mid = tableNoiseFiltered(p.mul(0.9), gx.mul(0.9), gy.mul(0.9)).toVar();
  const grain = tableNoiseFiltered(p.mul(11.0), gx.mul(11.0), gy.mul(11.0)).x.sub(0.5);
  const pondField = broad.y.mul(0.75).add(mid.y.mul(0.25));
  const pond = smoothstep(0.6, 0.66, pondField);
  const rim = pond.mul(float(1.0).sub(smoothstep(0.66, 0.72, pondField)));

  // Tar patches: rectangles over old leaks, in one 6 m cell out of three
  const cell = floor(p.div(6.0));
  const ca = tableCell(cell.add(vec2(31.0, 173.0))).toVar(), cb = tableCell(cell.add(vec2(97.0, 11.0)));
  const q = abs(p.sub(cell.add(ca.xy.mul(0.4).add(0.3)).mul(6.0))).sub(cb.xy.mul(1.1).add(0.35));
  const patch = smoothstep(px.mul(0.5), px.mul(-0.5), max(q.x, q.y)).mul(step(0.67, ca.z));

  const worn = broad.x.sub(0.5).mul(0.5).add(mid.x.sub(0.5).mul(0.3)).add(rollTone.mul(0.22).mul(float(1.0).sub(gravel)))
    .add(grain.mul(gravel.mul(0.5).add(0.2)));
  const surface = coat.mul(worn.add(1.0)).mul(float(1.0).sub(pond.mul(0.22))).mul(rim.mul(0.16).add(1.0));
  const laps = mix(surface, color(0x33322f), seam.mul(0.5).mul(float(1.0).sub(gravel)));
  return mix(laps, mix(color(0x2e2e2d), color(0x8a8a86), step(0.8, cb.z)), patch.mul(0.8));
});
// Only traced where there is a roof; its gradients need uniform control flow
const roofColor = (isRoof, look) => Fn(() => {
  const gx = vec2(positionWorld.xz.dFdx()).toVar();
  const gy = vec2(positionWorld.xz.dFdy()).toVar();
  return fadedDetail(isRoof.greaterThan(0.5), vec3(0.0), () => flatRoof(look, positionWorld.xz, gx, gy));
})();

/**
 * Curtain-Wall Glass Skyscraper TSL Material
 * Features:
 * - Mikkelsen `bumpNormal` 3D Mullion Relief & Per-Pane Thermal Glass Warble
 * - Interior mapping for offices (shop floors have their own material, createStorefrontMaterial)
 */
function createCurtainWallMaterial(opts = {}) {
  const {
    glassTint = 0x162c42,
    frameTint = 0x26323e,
    windowWidth = 2.8,
    floorHeight = 3.8,
    litProbability = 0.36,
    warmth = 0.62,
    reflectivity = 0.92,
    seed = 1.0,
    boxLocal = false,
    footprintLocal = false
  } = opts;

  const cacheKey = `${glassTint}_${frameTint}_${windowWidth}_${floorHeight}_${litProbability}_${warmth}_${reflectivity}_${seed}_${boxLocal}_${footprintLocal}`;
  if (_curtainWallCache.has(cacheKey)) {
    return _curtainWallCache.get(cacheKey);
  }

  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.72,
    roughness: 0.12
  });

  // The style's parameters are uniforms (not baked-in constants), so every curtain-wall style compiles to one shader
  const cGlass = uniform(new THREE.Color(glassTint));
  const cFrame = uniform(new THREE.Color(frameTint));
  const uWindowWidth = uniform(windowWidth);
  const uFloorHeight = uniform(floorHeight);
  const uLitProbability = uniform(litProbability);
  const uWarmth = uniform(warmth);
  const uReflectivity = uniform(reflectivity);
  const uSeed = uniform(seed);

  // The facade cell and the office behind each pane are built once and shared by every output below, so the
  // shader carries a single copy of them (and evaluates the interior mapping once per pixel)
  const facade = facadeCell(uWindowWidth, uFloorHeight, boxLocal || footprintLocal, 0, footprintLocal);
  const { isRoof, vCoord, gridV, cellId, cellUV, fw, solid, coping } = facade;
  // Towers of one style differ in the tint of their glass, the finish of their frames and, the surveyed ones, in their grid
  const look = varying(buildingLook(boxLocal || footprintLocal ? facade.boxSeed : floor(uSeed), footprintLocal ? glassKind(facade.tone) : undefined));
  const { frame, glass: glassTone } = curtainWallTones(look, cGlass, cFrame, footprintLocal), frameTone = frame.toVar();
  const grid = footprintLocal ? curtainWallGrid(look) : { mullion: float(0.075), spandrel: float(0.2) };
  const mullionThickness = grid.mullion.toVar(), spandrelRatio = grid.spandrel.toVar();
  // Pane UV inside the mullions and spandrel.
  const winUV = clamp(
    vec2(
      cellUV.x.sub(mullionThickness).div(mullionThickness.mul(-2.0).add(1.0)),
      cellUV.y.sub(spandrelRatio).div(float(1.0).sub(spandrelRatio).sub(mullionThickness))
    ),
    vec2(0.0),
    vec2(1.0)
  );
  // Solid walls and coping have no glazing. The emissive pane mask below lies inside this one.
  const isGlassPane = filteredPulse(cellUV.x, mullionThickness.mul(0.5), mullionThickness.mul(-0.5).add(1.0), fw.x)
    .mul(filteredPulse(cellUV.y, spandrelRatio.add(0.015), mullionThickness.mul(-0.5).add(1.0), fw.y))
    .mul(float(1.0).sub(isRoof)).mul(float(1.0).sub(solid)).mul(float(1.0).sub(coping));
  const room = interiorBehind(officeInterior, isGlassPane, facade, winUV, uFloorHeight, uSeed, uWarmth, uLitProbability.mul(0.65));
  const entrance = createBuildingEntrance(facade, cFrame, boxLocal || footprintLocal, true);
  const floorIdx = floor(gridV);
  const isMechFloor = max(float(1.0).sub(step(1.0, mod(floorIdx.add(uSeed), 16.0))).mul(step(4.0, floorIdx)),
    step(WALL_KINDS.screen - 0.5, facade.kind));
  const roof = roofColor(isRoof, look);

  mat.colorNode = Fn(() => {
    // Louvres, averaged once they shrink below a pixel
    const louverWidth = fwidth(vCoord).div(0.28);
    const louverStripes = mix(filteredPulse(fract(vCoord.div(0.28)), 0.0, 0.5, louverWidth), 0.5, smoothstep(0.3, 0.7, louverWidth));

    // Interior mapping behind the upper-floor glazing.
    const pooledDirt = float(1.0).sub(smoothstep(spandrelRatio, spandrelRatio.add(0.22), cellUV.y)).mul(0.32);
    const grime = float(0.56).add(pooledDirt).sub(room.element(2).x.mul(0.3)).clamp(0.0, 0.92);
    const glazedBase = mix(room.element(0).mul(color(0xb6c6bf)), glassTone, grime);

    // The metallic coating of solar control glass, which mirrors more than bare glass does
    const glassColor = glazedBase.add(color(0xb4c4cc).mul(uReflectivity).mul(0.3));

    const spandrelDark = frameTone.mul(footprintLocal ? mix(0.52, 0.86, step(0.25, look.w)) : 0.52);
    const frameBase = mix(frameTone, spandrelDark, filteredPulse(cellUV.y, 0.0, spandrelRatio, fw.y));

    const facadeCol = mix(frameBase, glassColor, isGlassPane.mul(float(1.0).sub(isMechFloor)));
    const mechCol = mix(frameTone.mul(0.36), frameTone.mul(0.76), louverStripes);
    const finalWall = mix(facadeCol, mechCol, isMechFloor.mul(float(1.0).sub(isRoof)));

    // Brushed-aluminium coping capping every wall
    const withCap = mix(finalWall, mix(frameTone, color(0xc9ced3), 0.45).mul(facade.rim.mul(-0.35).add(1.0)), coping);

    return mix(mix(withCap, roof, isRoof), entrance.color, entrance.mask);
  })();

  mat.roughnessNode = Fn(() => {
    const isFrame = float(1.0).sub(
      filteredPulse(cellUV.x, mullionThickness, mullionThickness.oneMinus(), fw.x).mul(filteredPulse(cellUV.y, spandrelRatio, 1.0, fw.y))
    );
    const sillDirt = float(1.0).sub(smoothstep(spandrelRatio, spandrelRatio.add(0.18), cellUV.y)).mul(0.18);
    const glassOrFrame = mix(float(0.05).add(sillDirt), float(0.54), max(max(isFrame, isRoof), solid));
    return mix(mix(mix(glassOrFrame, float(0.36), coping), entrance.roughness, entrance.mask), float(0.88), isRoof);
  })();
  mat.metalnessNode = float(0.72).mul(float(1.0).sub(isRoof));

  // Hardware derivative bumpNormal for raised curtain-wall mullions & spandrel channels (ramps >= 2px, see pre-war)
  mat.normalNode = Fn(() => {
    const camDist = length(positionWorld.sub(cameraPosition));
    const detailFade = float(1.0).sub(smoothstep(18.0, 140.0, camDist)).mul(float(1.0).sub(isRoof))
      .mul(float(1.0).sub(smoothstep(0.03, 0.1, max(fw.x, fw.y))));

    const ramp = fw.mul(2.0).max(0.02);
    const inPane = filteredPulse(cellUV.x, mullionThickness.add(0.01), mullionThickness.negate().add(0.99), ramp.x)
      .mul(filteredPulse(cellUV.y, spandrelRatio.add(0.01), mullionThickness.negate().add(0.99), ramp.y))
      .mul(float(1.0).sub(solid)).mul(float(1.0).sub(coping));
    const mullionRelief = float(1.0).sub(inPane).mul(0.014).add(coping.mul(0.01));

    // No pane is quite flat, nor in line with the next: what they mirror bends and breaks from one to the next
    const tilt = roomCell(cellId.add(vec2(uSeed, 3.7))).xy.sub(0.5).mul(0.012)
      .add(cellUV.sub(0.5).mul(vec2(0.014, 0.01))).mul(inPane).mul(float(1.0).sub(isRoof))
      .mul(float(1.0).sub(smoothstep(0.15, 0.6, max(fw.x, fw.y))));
    const along = normalize(cross(vec3(0, 1, 0), normalWorldGeometry).add(vec3(1e-5, 0, 0)));
    const bend = cameraViewMatrix.transformDirection(along).mul(tilt.x).add(cameraViewMatrix.transformDirection(vec3(0, 1, 0)).mul(tilt.y));
    // The glass stays flat up to its frame, or its edge would mirror something else
    const relief = mix(bumpNormal(mix(mullionRelief, entrance.relief, entrance.mask).mul(detailFade)), normalView, isGlassPane.mul(entrance.mask.oneMinus()));
    return normalize(relief.add(bend));
  })();

  mat.emissiveNode = Fn(() => {
    const inPane = filteredPulse(cellUV.x, mullionThickness.add(0.015), mullionThickness.oneMinus().sub(0.015), fw.x)
      .mul(filteredPulse(cellUV.y, spandrelRatio.add(0.02), mullionThickness.mul(-0.5).add(1.0), fw.y));
    const paneMask = inPane.mul(float(1.0).sub(isRoof)).mul(float(1.0).sub(isMechFloor))
      .mul(float(1.0).sub(solid)).mul(float(1.0).sub(coping));

    const viewDir = normalize(cameraPosition.sub(positionWorld));
    const fresnel = pow(clamp(float(1.0).sub(abs(dot(viewDir, normalWorldGeometry))), 0.0, 1.0), 2.0);
    const transmission = float(1.0).sub(fresnel.mul(0.75));

    const emission = room.element(1)
      .mul(transmission)
      .mul(paneMask)
      .mul(cityUniforms.uInteriorGlow)
      .mul(0.72);
    return mix(emission, entrance.emissive, entrance.mask);
  })();

  _curtainWallCache.set(cacheKey, mat);
  return mat;
}

/**
 * The air conditioner in a window: a box on the sill from the frame, `reveal` metres behind the wall, to some 30 cm in front
 * of it, with filler panels at its sides. It is flat on the wall like everything else, drawn where the view ray would meet it.
 * Rays from beyond the window's own bay can't be followed, so at grazing angles it stands out less.
 * Returns a mat3: the colour; the normal (world); and the cover, the share of the glass it blocks & the shade on the wall.
 */
function windowAirConditioner({ facade, slope: given, floorHeight, sill, windowOpening, reveal, halfPane, random }, present) {
  return Fn(() => {
    const colour = vec3(0.0).toVar(), normal = vec3(0.0, 0.0, 1.0).toVar(), masks = vec3(0.0).toVar();
    // Evaluated outside the branch, as others use them too
    const size = vec2(facade.bayWidth, floorHeight).toVar();
    const fw = facade.fw.mul(size).toVar(); // metres to the pixel
    const uv = vec2(facade.cellUV).toVar(), foot = float(sill).toVar(), pane = float(halfPane).toVar(), opening = float(windowOpening).toVar();
    const slope = vec2(given).toVar(), wallNormal = vec3(facadeWorldNormal).toVar(), tangent = wallTangent().toVar();
    If(present.greaterThan(0.0), () => {
      const half = vec2(min(mix(0.25, 0.32, random.y), pane.sub(0.02)), mix(0.18, 0.225, random.y)).toVar();
      const p = uv.sub(vec2(0.5, foot)).mul(size).sub(vec2(0.0, half.y)).toVar(); // metres from its middle
      const steep = abs(slope).max(0.001).toVar(), side = mix(vec2(-1.0), vec2(1.0), step(0.0, slope)).toVar();
      const space = vec2(size.x.mul(0.5).sub(half.x), mix(foot.mul(size.y), foot.oneMinus().mul(size.y).sub(half.y.mul(2.0)), step(0.0, slope.y)));
      const reach = min(mix(0.24, 0.38, random.z), min(space.x.div(steep.x), space.y.div(steep.y))).toVar();

      // What a box covers is the hull of its front & its back as seen on the wall: three strips, the third along the slope
      const across = vec2(slope.y.negate(), slope.x).add(vec2(1e-4, 0.0)).normalize().toVar();
      const acrossHalf = dot(abs(across), half).toVar();
      const ends = boxCoverage(dot(p, across), acrossHalf.negate(), acrossHalf, dot(abs(across), fw).mul(0.5)).toVar();
      const hull = (depth) => {
        const a = slope.mul(reach).toVar(), b = slope.mul(-depth).toVar();
        const lo = min(a, b).sub(half).toVar(), hi = max(a, b).add(half).toVar();
        return boxCoverage(p.x, lo.x, hi.x, fw.x.mul(0.5)).mul(boxCoverage(p.y, lo.y, hi.y, fw.y.mul(0.5))).mul(ends);
      };
      const cover = max(hull(0), hull(reveal).mul(opening)).toVar();

      const casing = mix(mix(color(0xd9d4c6), color(0xb9b09b), fract(random.w.mul(7.3))), color(0x8b8a84), step(0.8, random.w)).toVar();

      // The front: a grille in a frame, slats or upright bars, with the fins of the coil in the dark 4 cm behind it
      const front = p.sub(slope.mul(reach)).toVar();
      const inFront = boxCoverage(front.x, half.x.negate(), half.x, fw.x.mul(0.5)).mul(boxCoverage(front.y, half.y.negate(), half.y, fw.y.mul(0.5))).toVar();
      const inner = half.sub(0.03).toVar();
      const within = (at) => boxCoverage(at.x, inner.x.negate(), inner.x, fw.x.mul(0.5)).mul(boxCoverage(at.y, inner.y.negate(), inner.y, fw.y.mul(0.5)));
      const upright = step(0.5, fract(random.w.mul(3.7))).toVar();
      const pitch = mix(float(0.045), float(0.028), upright).toVar();
      const bars = (at) => filteredPulse(fract(mix(at.y, at.x, upright).div(pitch)), 0.0, mix(0.42, 0.25, upright), mix(fw.y, fw.x, upright).div(pitch));
      const coilAt = front.add(slope.mul(0.04)).toVar();
      const fins = filteredPulse(fract(coilAt.x.div(0.014)), 0.0, 0.5, fw.x.div(0.014));
      const coil = mix(color(0x1c1b19), color(0x59564f), fins).mul(bars(coilAt.add(vec2(0.0, 0.015))).mul(0.5).oneMinus());
      const behindBars = mix(casing.mul(0.3), coil, within(coilAt));
      const face = mix(casing, mix(behindBars, casing.mul(0.86), bars(front)), within(front));

      // The sides with their vents, the top or the underside: where the ray comes in, from the edge nearest to the eye
      const edge = p.mul(side).add(half).toVar();
      const onSide = edge.y.mul(steep.x).sub(edge.x.mul(steep.y)).div(dot(steep.yx, fw).max(1e-5)).add(0.5).clamp(0.0, 1.0).toVar();
      const out = edge.x.div(steep.x).toVar(); // metres in front of the wall
      const up = p.y.sub(slope.y.mul(out)).toVar();
      const outFw = fw.x.div(steep.x).toVar();
      const vents = boxCoverage(reach.sub(out), 0.05, 0.2, outFw.mul(0.5)).mul(boxCoverage(up, half.y.mul(-0.6), half.y.mul(0.7), fw.y.mul(0.5)))
        .mul(filteredPulse(fract(up.div(0.03)), 0.0, 0.45, fw.y.add(outFw.mul(steep.y)).div(0.03)));
      const flat = mix(casing.mul(0.9), casing.mul(vec3(0.72, 0.68, 0.62)), step(0.0, slope.y));
      const flank = mix(flat, casing.mul(0.92).mul(vents.mul(0.75).oneMinus()), onSide);
      const unit = mix(flank, face, inFront).toVar();
      const turned = vec3(mix(vec2(0.0, side.y), vec2(side.x, 0.0), onSide).negate().mul(inFront.oneMinus()), inFront).toVar();

      // Pleated panels close the window at both sides of it, and the sash comes down on top
      const back = p.add(slope.mul(reveal)).toVar();
      const beside = boxCoverage(back.x, pane.negate(), pane, fw.x.mul(0.5)).mul(opening).toVar();
      const panel = boxCoverage(back.y, half.y.negate(), half.y, fw.y.mul(0.5)).mul(beside).toVar();
      const sash = boxCoverage(back.y, half.y.negate(), half.y.add(0.05), fw.y.mul(0.5)).mul(beside);
      const pleats = filteredPulse(fract(back.x.div(0.03)), 0.0, 0.5, fw.x.div(0.03)).mul(0.22).add(0.5);

      const total = mix(panel, 1.0, cover).toVar();
      const share = cover.div(total.max(0.001)).toVar();
      colour.assign(mix(casing.mul(pleats), unit, share));
      const n = mix(vec3(0.0, 0.0, 1.0), turned, share).toVar();
      normal.assign(tangent.mul(n.x).add(wallNormal.mul(n.z)).add(vec3(0.0, n.y, 0.0)).add(wallNormal.mul(0.001)).normalize());

      // Its shade on the wall below, and the stain of what drips from it
      const below = p.y.add(half.y).negate().toVar();
      const shade = smoothstep(-0.1, 0.08, half.x.sub(abs(p.x))).mul(smoothstep(0.5, 0.0, below)).mul(0.55);
      const drip = smoothstep(0.07, 0.0, abs(p.x.sub(random.z.sub(0.5).mul(half.x)))).mul(smoothstep(0.75, 0.2, below)).mul(step(0.4, random.y)).mul(0.3);
      masks.assign(vec3(total, max(total, sash), max(shade, drip).mul(step(0.0, below))));
    });
    return mat3(colour, normal, masks);
  })().toVar();
}

/**
 * Pre-War Limestone, Terra Cotta, Running-Bond Brick & Brownstone TSL Material
 * Features (ported from SkyscraperGenerator.js):
 * - Standard-size brick in common bond or limestone ashlar over a rusticated base, picked & coloured per building
 * - String courses, lintels, sills & window frames, box-filtered for the pixel
 * - Fast 3D Apartment Interior Mapping on Upper Floors
 * - Window air conditioners that stand out of the wall & sit back into the opening, by parallax
 * - Grimy Soda-Lime Window Glazing (pooled sill dirt + vertical rain streaks)
 */
function createPreWarBuildingMaterial(opts = {}) {
  const {
    stoneColor = 0xd8ceb8,
    trimColor = 0x9e937f,
    windowGlassColor = 0x162432,
    windowWidth = 2.7,
    floorHeight = 3.8,
    windowRatioX = 0.50,
    windowRatioY = 0.58,
    litProbability = 0.36,
    warmth = 0.82,
    seed = 42.0,
    boxLocal = false,
    footprintLocal = false,
    brickShare = 0.0, // share of the buildings built of brick instead of limestone; a style of brick alone (1) takes its reds from stoneColor
    cornerPier = 1.2 // solid masonry at both ends of every wall above the shopfronts (box-local mode)
  } = opts;

  const cacheKey = `${stoneColor}_${trimColor}_${windowWidth}_${floorHeight}_${litProbability}_${warmth}_${seed}_${boxLocal}_${footprintLocal}_${cornerPier}_${brickShare}`;
  if (_preWarCache.has(cacheKey)) {
    return _preWarCache.get(cacheKey);
  }

  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.06,
    roughness: 0.76
  });

  // The style's parameters are uniforms (not baked-in constants), so every masonry style compiles to one shader
  const cStone = uniform(new THREE.Color(stoneColor));
  const cTrim = uniform(new THREE.Color(trimColor));
  const cGlass = uniform(new THREE.Color(windowGlassColor));
  const uWindowWidth = uniform(windowWidth);
  const uFloorHeight = uniform(floorHeight);
  const uLitProbability = uniform(litProbability);
  const uWarmth = uniform(warmth);
  const uSeed = uniform(seed);
  const uBrickShare = uniform(brickShare);
  const cSoot = color(0x4a4236);

  // The facade cell, the window opening and the apartment behind it are built once and shared by every output below,
  // so the shader carries a single copy of them (and evaluates the interior mapping once per pixel)
  const facade = facadeCell(uWindowWidth, uFloorHeight, boxLocal || footprintLocal, cornerPier, footprintLocal);
  const { isRoof, uCoord, vCoord, gridV, cellId, cellUV, fw, isGroundFloor, solid, back, blank, tone, coping } = facade;
  const { wallS, wallW, wallH, exposedHeight, fromTop, boxSeed } = facade;
  const open = float(1.0).sub(solid);
  const front = float(1.0).sub(back);
  // What tells this building from its neighbours: brick or limestone and its colour, the window frames, the base
  const look = varying(buildingLook(boxLocal || footprintLocal ? facade.boxSeed : floor(uSeed)));
  // Surveyed buildings also differ in their windows: punched ones of three proportions or, in a third of them, wide ones
  // between piers that run up the whole front, with panels (spandrels) from one to the next
  const pick = (value, factor) => fract(value.mul(factor));
  const share = footprintLocal && masonryWindow(look, front);
  const piers = share ? share.piers.toVar() : float(0.0);
  const effHalfX = share ? share.x.toVar() : float((1.0 - windowRatioX) * 0.5);
  const effHalfY = share ? share.y.toVar() : float((1.0 - windowRatioY) * 0.5);
  // Their ornament: stone lintels, upright (soldier) bricks or whole surrounds
  const dress = pick(look.w, 9.7);
  const wallX = filteredPulse(cellUV.x, effHalfX, float(1.0).sub(effHalfX), fw.x).mul(open);
  const wallY = filteredPulse(cellUV.y, effHalfY, float(1.0).sub(effHalfY), fw.y);
  // Shop fascia at the top of the ground floor, where the storefront material doesn't draw it
  const fascia = footprintLocal ? float(0.0) : isGroundFloor.mul(filteredPulse(cellUV.y, 0.86, 1.0, fw.y));
  // Window AC units (~12% of upper-floor windows), sitting on the sill
  const acRand = roomCell(cellId.add(vec2(uSeed.mul(1.3).add(7.1), 91.7))).toVar();
  const hasAC = step(0.88, acRand.x).mul(float(1.0).sub(facade.floor0)).mul(float(1.0).sub(isRoof)).mul(open).toVar();
  // The opening, and the glass inside its frame, its meeting rail & (in half the buildings) its centre bar. Every output
  // below shares these masks. The frame stands back from the wall: `glassUV` is where the view ray gets to in its plane, or
  // beyond the opening where it meets the side, the head or the sill on its way
  const windowOpening = wallX.mul(wallY).mul(float(1.0).sub(isRoof)).mul(float(1.0).sub(fascia)).toVar();
  const REVEAL = 0.2;
  const slope = interiorSlope().toVar();
  const glassUV = cellUV.add(slope.mul(REVEAL).div(vec2(facade.bayWidth, uFloorHeight))).toVar();
  // Windows about as small as pixels show their average instead
  const small = smoothstep(0.25, 0.6, max(fw.x, fw.y)).toVar();
  const inFrame = mix(boxCoverage(glassUV.x, effHalfX, effHalfX.oneMinus(), fw.x.mul(0.5))
    .mul(boxCoverage(glassUV.y, effHalfY, effHalfY.oneMinus(), fw.y.mul(0.5))), 0.92, small).toVar();
  // Glazing UV inside the apartment window opening.
  const winUV = clamp(glassUV.sub(vec2(effHalfX, effHalfY)).div(vec2(effHalfX, effHalfY).mul(-2.0).add(1.0)), vec2(0.0), vec2(1.0));
  const airConditioner = windowAirConditioner({ facade, slope, floorHeight: uFloorHeight, sill: effHalfY, windowOpening, reveal: REVEAL, random: acRand,
    halfPane: mix(float(0.5).sub(effHalfX), float(0.121), piers).mul(facade.bayWidth) }, hasAC);
  const acCover = airConditioner.element(2).x;
  const FRAME_X = 0.024, FRAME_Y = 0.017;
  const bar = (at, half, w) => boxCoverage(at, 0.5 - half, 0.5 + half, w.mul(0.5));
  // One bar down the middle, or two in the wide windows; iron bars at the ground floor of some
  const uprights = max(bar(glassUV.x, 0.008, fw.x).mul(step(0.5, fract(look.w.mul(5.3)))).mul(piers.oneMinus()),
    bar(abs(glassUV.x.sub(0.5)).add(0.37), 0.009, fw.x).mul(piers));
  const grille = facade.floor0.mul(step(0.45, pick(look.y, 8.3))).mul(filteredPulse(fract(uCoord.div(0.13)), 0.0, 0.14, fw.x.mul(facade.bayWidth).div(0.13)));
  const sashMask = max(max(bar(glassUV.y.sub(0.02), 0.011, fw.y), uprights), footprintLocal ? grille : 0.0);
  const glazing = mix(boxCoverage(glassUV.x, effHalfX.add(FRAME_X), float(1.0 - FRAME_X).sub(effHalfX), fw.x.mul(0.5))
    .mul(boxCoverage(glassUV.y, effHalfY.add(FRAME_Y), float(1.0 - FRAME_Y).sub(effHalfY), fw.y.mul(0.5)))
    .mul(sashMask.oneMinus()), 0.76, small).mul(windowOpening).mul(airConditioner.element(2).y.oneMinus()).toVar();
  const behindGlass = { ...facade, slope, gridU: floor(facade.gridU).add(glassUV.x), gridV: floor(gridV).add(glassUV.y), cellUV: glassUV,
    paneShare: footprintLocal ? vec2(effHalfX, effHalfY).mul(-2.0).add(1.0) : undefined };
  const room = interiorBehind(homeInterior, glazing, behindGlass, winUV, uFloorHeight, uSeed, uWarmth, uLitProbability.mul(0.62));
  const entrance = createBuildingEntrance(facade, cTrim, boxLocal || footprintLocal);
  // A projecting string course over every sixth floor of the street fronts, clear of the windows
  const COURSE = 0.968;
  const coursePhase = fract(gridV.div(6.0));
  // and one between the ground floor and the rest
  const stringCourse = max(filteredPulse(coursePhase, COURSE, 1.0, fw.y.div(6.0)), footprintLocal ? boxCoverage(gridV, 0.93, 1.0, fw.y.mul(0.5)) : 0.0)
    .mul(front).mul(float(1.0).sub(isRoof));
  // The panels between the windows of a bay, from the second floor up to the last
  const spandrel = wallX.mul(wallY.oneMinus()).mul(piers).mul(step(1.0, gridV)).mul(stringCourse.oneMinus()).mul(float(1.0).sub(isRoof)).toVar();

  // Brick in standard sizes (8 x 2 2/3 inches with its 3/8 inch joint) laid in common bond, a course of headers in every
  // sixth, or limestone ashlar with six courses to the floor. Colours are per building; brick buildings may stand on a
  // stone base. Courtyard & party walls use common brick, with weathered parging on some party walls
  const tones = (() => {
    const { brick, stone } = masonryTones(look, cStone, cTrim, uBrickShare);
    return {
      brick: varying(brick),
      stone: varying(stone),
      mortar: mix(color(0x4e4944), color(0xa39b8d), step(0.3, fract(look.z.mul(9.1))))
    };
  })();
  const isBrick = max(step(look.x, uBrickShare).mul(float(1.0).sub(step(gridV, 1.0).mul(step(0.4, look.z)))), back);
  // x..z: colour, then x: roughness, y: relief (m)
  const masonry = Fn(() => {
    const colour = vec3(0.0).toVar();
    const finish = vec3(0.8, 0.0, 0.0).toVar();
    const u = float(uCoord).toVar(), v = float(vCoord).toVar();
    const foot = vec2(fwidth(u), fwidth(v)).max(0.0001).toVar();
    const gx = vec2(u.dFdx(), v.dFdx()).toVar(), gy = vec2(u.dFdy(), v.dFdy()).toVar();
    // Roofs and pixels that are all window skip it
    If(isRoof.lessThan(0.5).and(windowOpening.lessThan(1.0)), () => {
      // Weathering a few metres & a few hands across, and the grain of the surface
      const broad = tableNoise(vec2(u.mul(0.16), v.mul(0.11)).add(look.xy.mul(61.0))).toVar();
      const grain = tableNoiseFiltered(vec2(u, v).mul(vec2(4.9, 9.0)), gx.mul(vec2(4.9, 9.0)), gy.mul(vec2(4.9, 9.0))).toVar();
      const fine = float(1.0).sub(smoothstep(0.006, 0.012, max(foot.x, foot.y))).toVar();
      const weather = broad.x.sub(0.5).mul(0.2);
      // Share of the footprint `w` that lies in the joints (m wide) between units l x h; bevelled over two pixels it is also the relief
      const joints = (x, y, l, h, joint, w) => {
        const jx = float(joint).div(l).mul(0.5), jy = float(joint).div(h).mul(0.5);
        return filteredPulse(fract(x), jx, jx.oneMinus(), w.x.div(l)).mul(filteredPulse(fract(y), jy, jy.oneMinus(), w.y.div(h))).oneMinus();
      };
      If(isBrick.greaterThan(0.5), () => {
        const row = v.div(0.0677).toVar();
        const course = floor(row).toVar();
        const brickL = mix(float(0.203), float(0.1015), step(4.5, mod(course, 6.0))).toVar();
        const col = u.div(brickL).add(mod(course, 2.0).mul(0.5)).toVar();
        const each = float(1.0).sub(smoothstep(0.5, 1.0, max(foot.x.div(0.203), foot.y.div(0.0677)))).toVar();
        const cell = vec4(0.5).toVar();
        If(each.greaterThan(0.0), () => { cell.assign(tableCell(vec2(floor(col), course))); });
        const mortar = joints(col, row, brickL, 0.0677, 0.01, foot).mul(0.95);
        // Shade & warmth from brick to brick, an overburnt one here and there
        const shade = cell.x.sub(0.5).mul(0.34).sub(step(0.93, cell.y).mul(0.3)).mul(each).add(grain.x.sub(0.5).mul(0.22)).add(weather).add(1.0);
        const warmth = cell.z.sub(0.5).mul(0.14).mul(each);
        const brick = tones.brick.toVar();
        If(back.greaterThan(0.5), () => {
          brick.assign(mix(
            mix(color(0x6c4236), color(0x83523f), fract(tone.mul(7.31))),
            mix(color(0x8f7c62), color(0xa38f72), fract(tone.mul(5.17))),
            step(0.58, tone)
          ));
        });
        brick.mulAssign(vec3(warmth.add(1.0), 1.0, warmth.oneMinus()).mul(shade));
        const parged = float(0.0).toVar();
        If(blank.greaterThan(0.5), () => {
          const patch = smoothstep(0.6, 0.76, broad.y);
          parged.assign(max(step(0.74, fract(tone.mul(3.7))), patch.mul(0.85)));
        });
        colour.assign(mix(mix(brick, tones.mortar.mul(weather.add(1.0)), mortar), color(0x8f8b84).mul(weather.add(1.0)), parged));
        finish.x.assign(0.86);
        If(fine.greaterThan(0.0), () => {
          const relief = joints(col, row, brickL, 0.0677, 0.01, foot.mul(2.0)).mul(-0.005).add(cell.w.mul(0.0012)).add(grain.y.mul(0.001));
          finish.y.assign(relief.mul(fine).mul(parged.oneMinus()));
        });
      }).Else(() => {
        const blockH = uFloorHeight.div(6.0);
        const row = v.div(blockH).toVar();
        const course = floor(row).toVar();
        const col = u.div(1.24).add(mod(course, 2.0).mul(0.5)).toVar();
        const each = float(1.0).sub(smoothstep(0.35, 0.8, max(foot.x, foot.y))).toVar();
        const cell = tableCell(vec2(floor(col), course.add(57.0))).toVar();
        // Rusticated ground floor: wide, deep joints
        const rustic = step(gridV, 1.0).mul(front);
        const wide = mix(float(0.012), float(0.075), rustic);
        const joint = joints(col, row, 1.24, blockH, wide, foot);
        const shade = cell.x.sub(0.5).mul(0.11).mul(each).add(grain.x.sub(0.5).mul(0.1)).add(weather.mul(0.8)).add(1.0);
        const warmth = cell.y.sub(0.5).mul(0.05).mul(each);
        colour.assign(tones.stone.mul(shade).mul(vec3(warmth.add(1.0), 1.0, warmth.oneMinus())).mul(joint.mul(0.5).oneMinus()));
        const relief = joints(col, row, 1.24, blockH, wide, foot.mul(2.0)).mul(mix(float(-0.004), float(-0.02), rustic)).add(grain.y.mul(0.0012).mul(fine));
        finish.assign(vec3(0.76, relief, 0.0));
      });
    });
    return mat3(colour, finish, vec3(0.0));
  })().toVar();
  const roof = roofColor(isRoof, look);

  mat.colorNode = Fn(() => {
    const oneMinusEffX = float(1.0).sub(effHalfX);
    const oneMinusEffY = float(1.0).sub(effHalfY);

    // Rain carries the soot of ledges & sills down the walls in streaks, and the street splashes their foot
    const streak = tableNoise(vec2(uCoord.mul(1.7), vCoord.mul(0.06)).add(look.zw.mul(31.0))).x;
    const streaks = mix(float(0.5), smoothstep(0.35, 0.85, streak), float(1.0).sub(smoothstep(0.5, 1.0, fwidth(uCoord).mul(1.7))));
    const sootDirt = streaks.mul(mix(float(0.24), float(0.1), smoothstep(10.0, 160.0, vCoord)))
      .add(smoothstep(1.8, 0.2, vCoord).mul(0.22)).toVar();

    const lintelShadow = smoothstep(oneMinusEffY.sub(0.14), oneMinusEffY, glassUV.y).mul(0.58);
    const jambShadow = float(1.0).sub(smoothstep(0.0, 0.08, min(glassUV.x.sub(effHalfX), oneMinusEffX.sub(glassUV.x)))).mul(0.35);
    const dressed = tones.stone.mul(0.94);
    const wallFw = fw.mul(vec2(facade.bayWidth, uFloorHeight)).toVar(); // metres to the pixel
    // Pixels that are all window skip what the wall wears
    const masonryWeathered = masonry.element(0).toVar();
    // Evaluated here, as the other outputs use them too
    const [courses, panels, bricks, acShade] = [stringCourse, spandrel, isBrick, airConditioner.element(2).z].map((node) => node.toVar());
    If(windowOpening.lessThan(1.0).and(isRoof.lessThan(0.5)), () => {
      const sillSpan = boxCoverage(cellUV.x, effHalfX.sub(0.045), oneMinusEffX.add(0.045), fw.x.mul(0.5)).mul(open).mul(float(1.0).sub(fascia)).mul(piers.oneMinus());
      const isSillTop = boxCoverage(cellUV.y, effHalfY.sub(0.032), effHalfY, fw.y.mul(0.5)).mul(sillSpan);
      const isSillUnderShadow = boxCoverage(cellUV.y, effHalfY.sub(0.075), effHalfY.sub(0.032), fw.y.mul(0.5)).mul(sillSpan);

      // Over the windows of brick fronts stone lintels or bricks on end; some fronts have stone all around the windows
      const overWindow = boxCoverage(cellUV.y, oneMinusEffY, oneMinusEffY.add(0.058), fw.y.mul(0.5)).mul(sillSpan).mul(front);
      const soldiers = footprintLocal ? step(0.35, dress).mul(step(dress, 0.7)) : float(0.0);
      const surround = footprintLocal
        ? step(0.7, dress).mul(front).mul(sillSpan).mul(boxCoverage(cellUV.y, effHalfY, oneMinusEffY.add(0.04), fw.y.mul(0.5))) : float(0.0);
      const lintel = max(overWindow.mul(bricks).mul(soldiers.oneMinus()), surround);
      const onEnd = overWindow.mul(bricks).mul(soldiers).toVar();
      // Blocks (dentils) in a band under the coping of half the fronts
      const frieze = footprintLocal
        ? boxCoverage(fromTop, 0.42, 1.0, fw.y.mul(uFloorHeight).mul(0.5)).mul(front).mul(step(0.5, pick(look.x, 11.3))).mul(float(1.0).sub(isRoof)).toVar() : float(0.0);
      // The shade under the string course and under the coping
      const ledgeShade = smoothstep(COURSE - 0.02, COURSE, coursePhase).mul(step(coursePhase, COURSE)).mul(0.3).mul(front)
        .add(boxLocal || footprintLocal ? boxCoverage(fromTop, 0.32, 0.5, fw.y.mul(uFloorHeight).mul(0.5)).mul(0.3) : 0.0);

      // Faded advertisements on broad party walls. Lettering is evaluated only within the painted panel.
      const signW = max(min(wallW.sub(3.0), 18.0), 0.1);
      const signH = max(min(min(min(wallH.mul(0.3), signW.mul(0.42)), 6.5), exposedHeight.sub(1.8)), 0.1);
      const hasSign = blank.mul(float(1.0).sub(step(0.74, fract(tone.mul(3.7)))))
        .mul(step(0.8, fract(tone.mul(13.7).add(boxSeed.mul(0.618)))))
        .mul(step(5.0, signW)).mul(step(2.6, signH));
      const su = wallS.sub(wallW.sub(signW).mul(0.5)).div(signW);
      const sv = fromTop.sub(1.2).div(signH);
      const signFw = vec2(wallFw.x.div(signW), wallFw.y.div(signH));
      const panel = boxCoverage(su, 0.0, 1.0, signFw.x.mul(0.5)).mul(boxCoverage(sv, 0.0, 1.0, signFw.y.mul(0.5))).mul(hasSign);
      const signPaint = vec4(0.0).toVar();
      If(panel.greaterThan(0.001), () => {
        const pal = fract(tone.mul(29.3));
        const ground = mix(mix(color(0xd3c9ae), color(0x86392b), step(0.5, pal)), color(0x2b3340), step(0.8, pal));
        const ink = mix(mix(color(0x6b2a20), color(0xddd2b6), step(0.5, pal)), color(0xd5c086), step(0.8, pal));
        const border = float(1.0).sub(filteredPulse(su, 0.02, 0.98, signFw.x).mul(filteredPulse(sv, 0.045, 0.955, signFw.y)));
        const lettering = (v0, v1, line) => {
          const glyphW = signH.mul((v1 - v0) * 0.64);
          const n = floor(signW.mul(0.86).div(glyphW));
          const gx = su.mul(signW).sub(signW.sub(n.mul(glyphW)).mul(0.5)).div(glyphW);
          const fy = sv.sub(v0).div(v1 - v0);
          const wx = signFw.x.mul(signW).div(glyphW);
          const wy = signFw.y.div(v1 - v0);
          const fx = fract(gx);
          const h1 = hash2D(vec2(floor(gx).add(line * 31.0), tone.mul(91.0)));
          const h2 = hash2D(vec2(floor(gx).add(line * 31.0 + 7.0), tone.mul(53.0)));
          const verticals = max(
            max(filteredPulse(fx, 0.1, 0.28, wx).mul(step(0.22, h1)), filteredPulse(fx, 0.41, 0.59, wx).mul(step(h1, 0.22))),
            filteredPulse(fx, 0.72, 0.9, wx).mul(step(0.45, h2))
          );
          const bars = max(
            max(filteredPulse(fy, 0.0, 0.17, wy).mul(step(0.35, fract(h1.mul(7.0)))), filteredPulse(fy, 0.42, 0.58, wy).mul(step(0.5, fract(h2.mul(5.0))))),
            filteredPulse(fy, 0.83, 1.0, wy).mul(step(0.4, fract(h1.mul(3.0))))
          ).mul(filteredPulse(fx, 0.1, 0.9, wx));
          const inText = boxCoverage(gx, 0.0, n, wx.mul(0.5)).mul(boxCoverage(fy, 0.0, 1.0, wy.mul(0.5))).mul(step(0.1, fract(h2.mul(11.0))));
          return max(verticals, bars).mul(inText);
        };
        const letters = max(lettering(0.14, 0.56, 0), lettering(0.66, 0.86, 1));
        const flake = smoothstep(0.5, 0.74, noise2D(vec2(wallS.mul(0.7), fromTop.mul(1.1)).add(tone.mul(31.0))));
        const cover = mix(float(0.34), float(0.66), fract(tone.mul(7.7))).mul(float(1.0).sub(flake.mul(0.9))).mul(panel);
        signPaint.assign(vec4(mix(ground, ink, max(letters, border)), cover));
      });

      const wallTint = mix(masonryWeathered, signPaint.xyz, signPaint.w);
      // Dressed stone on the string courses, lintels, sills, the shop fascia and the coping capping every wall
      const trimMix = max(max(max(courses, lintel), max(isSillTop, fascia)), max(coping, frieze));
      const trimmed = mix(wallTint, dressed.mul(facade.rim.mul(-0.35).add(1.0)), trimMix).toVar(); // (weather darkens the top of a parapet)
      if (footprintLocal) {
        If(frieze.add(onEnd).add(panels).greaterThan(0.0), () => {
          const w = wallFw;
          const blocks = filteredPulse(fract(uCoord.div(0.34)), 0.0, 0.55, w.x.div(0.34));
          const dentils = boxCoverage(fromTop, 0.42, 0.68, w.y.mul(0.5));
          trimmed.mulAssign(frieze.mul(dentils.mul(blocks.oneMinus()).mul(0.55).add(boxCoverage(fromTop, 0.68, 0.76, w.y.mul(0.5)).mul(0.3))).oneMinus());
          const upright = filteredPulse(fract(uCoord.div(0.0677)), 0.0, 0.14, w.x.div(0.0677));
          trimmed.assign(mix(trimmed, mix(tones.brick.mul(0.9), tones.mortar, upright), onEnd));
          // Bronze, painted iron, terra cotta or the masonry of the piers, in a moulded frame
          const panel = pickNode(pick(look.w, 3.3), [0x3b352d, 0x3f5a50, tones.stone.mul(0.85), 0x2a2d30, trimmed.mul(0.82), trimmed.mul(0.82)]);
          const py = fract(cellUV.y.add(effHalfY));
          const height = effHalfY.mul(2.0);
          const moulding = boxCoverage(cellUV.x, effHalfX.add(0.05), oneMinusEffX.sub(0.05), fw.x.mul(0.5)).mul(boxCoverage(py, height.mul(0.2), height.mul(0.8), fw.y.mul(0.5)));
          const edge = boxCoverage(cellUV.x, effHalfX.add(0.02), oneMinusEffX.sub(0.02), fw.x.mul(0.5));
          trimmed.assign(mix(trimmed, panel.mul(mix(1.12, 0.84, moulding)).mul(mix(0.6, 1.0, edge)), panels));
        });
      }
      masonryWeathered.assign(mix(trimmed, cSoot, sootDirt)
        .mul(float(1.0).sub(ledgeShade))
        .mul(float(1.0).sub(isSillUnderShadow.mul(0.42)))
        .mul(acShade.oneMinus()));
    });

    // Upper apartment floors use interior mapping behind grimy soda-lime glazing.
    const pooledDirt = float(1.0).sub(smoothstep(0.0, 0.32, winUV.y)).mul(0.36);
    // Grimy soda-lime glazing film (SkyscraperGenerator.js line 1688): baseline haze so panes read as glass, not open holes
    const upperGrime = float(0.52).add(sootDirt.mul(0.35)).add(pooledDirt).sub(room.element(2).x.mul(0.25)).clamp(0.0, 0.90);

    const recessShade = float(1.0).sub(max(lintelShadow, jambShadow));

    const upperGlassBase = mix(room.element(0).mul(color(0xb6c6bf)), cGlass, upperGrime);
    const glassCol = upperGlassBase.mul(recessShade);

    // Painted wood, bronze or aluminium frames
    const frameCol = vec3(0.0).toVar();
    If(windowOpening.greaterThan(0.0), () => {
      frameCol.assign(pickNode(look.w, [0xc9c4b6, 0x35302b, 0x26302b, 0x8d9093, 0x4a3426]).mul(recessShade));
    });

    const wallOrRoof = mix(masonryWeathered, roof, isRoof);
    // The sides & the head of the opening are masonry in the shade, its foot is the sill
    const masonryTone = mix(tones.stone, tones.brick, isBrick.mul(front));
    const reveal = mix(masonryTone.mul(mix(0.6, 0.34, step(oneMinusEffY, glassUV.y))), dressed.mul(0.8), step(glassUV.y, effHalfY));
    const iron = color(0x17191a);
    const withFrames = mix(wallOrRoof, mix(reveal, mix(frameCol, iron, footprintLocal ? grille : 0.0), inFrame), windowOpening);
    const withGlass = mix(withFrames, glassCol, glazing.div(max(windowOpening, 0.001)).clamp(0.0, 1.0).mul(windowOpening));
    return mix(mix(withGlass, airConditioner.element(0), acCover), entrance.color, entrance.mask);
  })();

  mat.roughnessNode = Fn(() => {
    const pooledRough = float(1.0).sub(smoothstep(0.0, 0.32, winUV.y)).mul(0.3);
    const glassRough = float(0.1).add(pooledRough);
    const wall = mix(mix(masonry.element(1).x, float(0.55), spandrel), float(0.45), windowOpening.mul(inFrame));
    return mix(mix(mix(mix(wall, glassRough, glazing), float(0.5), acCover), entrance.roughness, entrance.mask), float(0.88), isRoof);
  })();
  // Masonry is no metal: only the glass gets the pipeline's reflections, which it traces for whatever has metalness
  mat.metalnessNode = glazing.mul(0.06);

  // Hardware derivative bumpNormal for domed brickwork, stone courses, & recessed windows. Edges ramp over
  // >= 2px and the fine brick relief fades before it shrinks to pixels: sharper height steps turn into
  // derivative sparkles that crawl along every mortar joint & sill as the camera moves
  mat.normalNode = Fn(() => {
    const camDist = length(positionWorld.sub(cameraPosition));
    const detailFade = float(1.0).sub(smoothstep(16.0, 150.0, camDist)).mul(float(1.0).sub(isRoof))
      .mul(float(1.0).sub(smoothstep(0.03, 0.1, max(fw.x, fw.y)))).toVar();
    const ramp = fw.mul(2.0);

    const relief = masonry.element(1).y.toVar();
    const totalHeight = float(0.0).toVar();
    If(detailFade.greaterThan(0.0), () => {
      const inX = filteredPulse(cellUV.x, effHalfX, float(1.0).sub(effHalfX), ramp.x).mul(open).mul(float(1.0).sub(fascia));
      const inY = filteredPulse(cellUV.y, effHalfY, float(1.0).sub(effHalfY), ramp.y);
      const isWindow = inX.mul(inY);

      const sillLedge = filteredPulse(cellUV.y, effHalfY.sub(0.032), effHalfY, ramp.y).mul(inX).mul(0.016);
      const corniceLedge = filteredPulse(coursePhase, COURSE, 1.0, ramp.y.div(6.0)).mul(front).mul(0.03);

      // Walls stand proud of the frames, the frames of the glass
      const wallHeight = relief.mul(float(1.0).sub(max(coping, spandrel))).add(spandrel.mul(-0.018)).add(0.03).add(sillLedge).add(corniceLedge).add(coping.mul(0.024));
      totalHeight.assign(mix(wallHeight, 0.0, isWindow));
    });

    // (the glass stays flat up to its frame)
    const bumped = mix(bumpNormal(mix(totalHeight, entrance.relief, entrance.mask).mul(detailFade)), normalView, glazing.mul(entrance.mask.oneMinus()));
    return normalize(mix(bumped, cameraViewMatrix.transformDirection(airConditioner.element(1)), acCover));
  })();

  mat.emissiveNode = Fn(() => {
    const winEmit = vec3(room.element(1)).toVar();
    If(glazing.greaterThan(0.0), () => {
      const viewDir = normalize(cameraPosition.sub(positionWorld));
      const fresnel = pow(clamp(float(1.0).sub(abs(dot(viewDir, facadeWorldNormal))), 0.0, 1.0), 1.8);
      const transmission = float(1.0).sub(fresnel.mul(0.82));
      winEmit.mulAssign(transmission.mul(glazing).mul(cityUniforms.uInteriorGlow).mul(0.76));
    });
    return mix(winEmit, entrance.emissive, entrance.mask);
  })();

  _preWarCache.set(cacheKey, mat);
  return mat;
}

// Axis-aligned landmark boxes, with dimensions and a seed for whole-bay facade layouts.
function createFacadeBoxes(material, boxes) {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const box = new THREE.InstancedBufferAttribute(new Float32Array(boxes.length * 4), 4);
  geometry.setAttribute('box', box);

  const mesh = new THREE.InstancedMesh(geometry, material, boxes.length);
  const matrix = new THREE.Matrix4();
  boxes.forEach((b, i) => {
    mesh.setMatrixAt(i, matrix.makeScale(b.w, b.h, b.d).setPosition(b.x, b.y, b.z));
    box.setXYZW(i, b.w, b.h, b.d, ((i * 29) % 1000) + 0.5);
  });
  return mesh;
}

/**
 * Chrysler Building & Architectural Stainless-Steel Crown TSL Material
 */
let _chryslerCrownMat = null;
const _carPaintCache = new Map();

function createChryslerCrownMaterial() {
  if (_chryslerCrownMat) return _chryslerCrownMat;
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.86,
    roughness: 0.11
  });

  const cSteel = color(0xe4edf5);
  const cSeam = color(0x8e9ba8);
  const cWindowFrame = color(0x28323c);
  const cWindowGlass = color(0x162432);
  const cGoldGlow = color(0xffe094);

  // Evaluates the 7 radiating Art Deco triangular sunburst dormer windows per crown tier face
  const evaluateSunburstArch = Fn(() => {
    const p = uv();
    const isVertFace = float(1.0).sub(step(0.70, abs(normalWorldGeometry.y)));

    // 7 radial bays across each tier face, following a parabolic Art Deco arch curve
    const bayCoord = p.x.mul(7.0);
    const bayIdx = floor(bayCoord);
    const bayUVx = fract(bayCoord);
    const bayCenterNorm = bayIdx.add(0.5).div(7.0).sub(0.5).mul(2.0); // -1..1 across face
    const inInnerBays = step(abs(bayCenterNorm), 0.78); // 5 central bays per face

    const archProfile = float(1.0).sub(bayCenterNorm.mul(bayCenterNorm).mul(0.72));
    const vBase = float(0.14).add(archProfile.mul(0.10));
    const vApex = vBase.add(archProfile.mul(0.56));
    const tY = clamp(p.y.sub(vBase).div(max(0.04, vApex.sub(vBase))), 0.0, 1.0);

    // Triangular window tapering to a sharp apex at tY = 1.0
    const halfTriOuter = float(0.36).mul(float(1.0).sub(tY));
    const halfTriInner = float(0.28).mul(float(1.0).sub(tY.mul(1.06)));
    const distFromCenter = abs(bayUVx.sub(0.5));

    const inYOuter = step(vBase, p.y).mul(step(p.y, vApex));
    const inYInner = step(vBase.add(0.035), p.y).mul(step(p.y, vApex.sub(0.035)));

    const outerTri = step(distFromCenter, halfTriOuter).mul(inYOuter).mul(inInnerBays).mul(isVertFace);
    const innerGlass = step(distFromCenter, max(0.0, halfTriInner)).mul(inYInner).mul(inInnerBays).mul(isVertFace);

    // Radiating stainless-steel standing seams across the arch
    const radialSeam = lineAA(fract(p.x.mul(14.0)).sub(0.5), 0.045).mul(isVertFace);
    return vec3(outerTri, innerGlass, radialSeam);
  });

  mat.colorNode = Fn(() => {
    const mask = evaluateSunburstArch();
    const outerTri = mask.x;
    const innerGlass = mask.y;
    const radialSeam = mask.z;

    const steelSurface = mix(cSteel, cSeam, radialSeam.mul(0.55));

    const glowAmt = clamp(cityUniforms.uInteriorGlow.mul(0.85).add(0.28), 0.28, 1.0);
    const glassCol = mix(cWindowGlass, cGoldGlow, glowAmt.mul(0.78));
    const withFrame = mix(steelSurface, cWindowFrame, outerTri);
    return mix(withFrame, glassCol, innerGlass);
  })();

  mat.roughnessNode = Fn(() => {
    const mask = evaluateSunburstArch();
    return mix(float(0.10).add(mask.z.mul(0.18)), float(0.05), mask.y);
  })();

  mat.metalnessNode = Fn(() => {
    const mask = evaluateSunburstArch();
    return mix(float(0.88), float(0.15), mask.x);
  })();

  mat.emissiveNode = Fn(() => {
    const mask = evaluateSunburstArch();
    const innerGlass = mask.y;
    const outerTri = mask.x;
    const glowFactor = max(float(0.42), cityUniforms.uInteriorGlow);
    return cGoldGlow.mul(innerGlass.mul(1.85).add(outerTri.mul(0.18)).add(0.08)).mul(glowFactor);
  })();

  _chryslerCrownMat = mat;
  return mat;
}

// Glossy vehicle paint
function createCarPaintMaterial(baseHex = 0xffc218) {
  if (_carPaintCache.has(baseHex)) return _carPaintCache.get(baseHex);
  const mat = new THREE.MeshStandardNodeMaterial({ color: baseHex, metalness: 0.4, roughness: 0.11 });

  _carPaintCache.set(baseHex, mat);
  return mat;
}

// Sunlight shining through leaves (Barré-Brisebois & Bouchard's fast translucency approximation): looking against
// the light, a leaf glows with the light it lets through. It takes the direct light's colour, so shadows (the crown's
// own included) dim it like the sunlit side. Materials set `translucencyNode` (vec3, 0 where nothing shines through), and
// `selfShadowNode` (the share of direct light that gets through the crown) if they cast no shadows on themselves. What is
// seen against the light is the far side of the crown, in the shade of all of it.
class FoliageLightingModel extends THREE.PhysicalLightingModel {
  direct(lightData, builder) {
    const { translucencyNode: translucency, selfShadowNode: selfShadow } = builder.material;
    if (selfShadow) {
      const farSide = smoothstep(0.3, -0.8, dot(positionViewDirection, lightData.lightDirection));
      lightData = { ...lightData, lightColor: lightData.lightColor.mul(selfShadow).mul(farSide.mul(0.6).oneMinus()) };
    }
    const { lightDirection, lightColor, reflectedLight } = lightData;
    if (translucency) {
      const scatter = normalize(lightDirection.add(normalView.mul(0.3)));
      const through = pow(clamp(dot(positionViewDirection, scatter.negate()), 0.0, 1.0), 3.0);
      reflectedLight.directDiffuse.addAssign(lightColor.mul(translucency).mul(through));
    }
    super.direct(lightData, builder);
  }
}

class TreeNodeMaterial extends THREE.MeshStandardNodeMaterial {
  static get type() {
    return 'TreeNodeMaterial';
  }

  constructor(parameters) {
    super(parameters);
    this.translucencyNode = null;
    this.selfShadowNode = null;
  }

  setupLightingModel() {
    return new FoliageLightingModel();
  }
}

// Marks `position` (a positionNode's result) as also last frame's, for the velocity the G-buffer holds: three.js starts
// from the raw geometry otherwise, which sends the reflections of these surfaces looking far from where they were.
// Their own movement within a frame (sway, a person's step) is too small to matter there.
const withPreviousPosition = Fn(([position], builder) => {
  const moved = position.toVar();
  if (builder.needsPreviousData()) positionPrevious.assign(moved);
  return moved;
});

// Where the trees are seen from, in every pass: the shadow maps have cameras of their own. `cutoffs`: how far those of each
// tier are drawn (js/trees.js).
const treeView = {
  position: uniform(new THREE.Vector3()).setGroup(renderGroup),
  cutoffs: uniform(new THREE.Vector3(1e5, 1e5, 1e5)).setGroup(renderGroup)
};
const TREE_CENTER = 6; // the distance of a tree is that of the point this high up (m)
const treeDistance = (place) => length(place.xyz.add(vec3(0.0, TREE_CENTER, 0.0)).sub(treeView.position));

// From a tree's own frame to the city's
const turnedTree = (v, place) => vec3(v.x.mul(cos(place.w)).add(v.z.mul(sin(place.w))), v.y, v.z.mul(cos(place.w)).sub(v.x.mul(sin(place.w))));

// Prevailing wind (xz, blowing from the west-north-west across Manhattan)
const TREE_WIND = vec2(0.86, 0.51);

// Gusts rolling downwind across the city: how strong the wind is at a tree
const treeGust = (place) => {
  const gust = sin(time.mul(0.5).sub(dot(place.xz, TREE_WIND).mul(0.045))).mul(0.5).add(0.5);
  return gust.mul(gust).mul(0.7).add(0.3);
};
// The whole tree bends with the height (m, unscaled), leaning downwind and rocking across it
const treeSway = (height, strength, phase) => {
  const h = height.div(11.0);
  const lean = sin(time.mul(0.85).add(phase)).mul(0.45).add(0.55).mul(strength).mul(0.2);
  const rock = sin(time.mul(0.67).add(phase.mul(1.7))).mul(0.06).mul(strength);
  return vec3(TREE_WIND.x.mul(lean).sub(TREE_WIND.y.mul(rock)), 0.0, TREE_WIND.y.mul(lean).add(TREE_WIND.x.mul(rock))).mul(h.mul(h));
};

/**
 * Instanced street & park tree material (js/trees.js): bark tubes and alpha-tested leaf cards in ONE draw per mesh.
 * Geometry attributes:
 * - uv: leaf-atlas coordinates on the cards; on the bark (metres round the stem, metres along it)
 * - normal: on the cards, out of their clump and out of the crown, blended with the card's face, so a crown shades as
 *   leafy volumes and both sides of a card light alike (the back faces keep them unflipped)
 * - aTree (vec4): x = 1 on leaf cards / 0 on bark, y = crown occlusion (0 deep inside .. 1 on the outer shell),
 *   z = sway weight (0 on the trunk .. 1 at the twig tips & cards), w = per-card random (leaf flutter phase)
 * - aTreeFar (vec4): xyz = where the vertex is in the next level of detail, w = the distances (m) at which it sets out and
 *   gets there: the first one, and the second one as hundredths
 * - aTreePlace (instanced vec4): the foot of the tree & its turn about y, and aTreeScale (instanced vec4): xyz
 * - aTreeData (instanced vec4): rgb = per-tree linear foliage tint, w = species index + per-tree random fraction
 *   (species 0 London plane: flaking camouflage bark, 1 honey locust & 2 elm: dark furrowed bark)
 * Leaf atlas texels: r = leaf brightness, g = per-leaf hue jitter, b = twig / stalk mask, a = coverage (its mipmaps
 * keep the coverage, so distant crowns stay full). Its `normals` have the lean of each half of a leaf's blade.
 * Shading: per-tree tint with sun-yellowed & cooler leaves, deep leaves darker and occluded from the sky, sunlight
 * shining through the leaves toward the camera (FoliageLightingModel), alpha-to-coverage leaf edges on the MSAA scene
 * pass (alpha-tested in the shadow maps: dappled shadows). Wind: gusts rolling across the city sway the crowns
 * (shadows follow), branches bob and leaves flutter.
 */
function createTreeMaterial({ texture: leafAtlas, normals: leafNormals }, { still = false } = {}) {
  const mat = new TreeNodeMaterial({
    side: THREE.DoubleSide,
    alphaToCoverage: true,
    metalness: 0.0,
    roughness: 0.8
  });

  const aTree = attribute('aTree', 'vec4');
  const aData = attribute('aTreeData', 'vec4');
  const isLeaf = aTree.x;
  const crownAO = aTree.y;
  const rnd = fract(aData.w);
  const species = floor(aData.w);
  const leaf = texture(leafAtlas, uv());

  const place = attribute('aTreePlace', 'vec4');
  const scale = attribute('aTreeScale', 'vec4').xyz;
  const crownNormal = still ? normalWorldGeometry : varying(normalize(turnedTree(normalGeometry.div(scale), place)));
  if (!still) mat.positionNode = Fn(() => {
    const far = attribute('aTreeFar', 'vec4');
    // The vertex in the tree's own frame (metres), on its way to the next level of detail
    const gone = smoothstep(floor(far.w), fract(far.w).mul(100.0), treeDistance(place));
    const shape = mix(positionGeometry, far.xyz, gone).toVar();
    // Wind
    const phase = rnd.mul(6.2832);
    const strength = treeGust(place).toVar();
    const sway = treeSway(shape.y, strength, phase);
    // branches bob, the phase flowing smoothly through the crown so joints stay together
    const bob = sin(time.mul(2.1).add(shape.x.mul(0.9)).add(shape.z.mul(0.7)).add(phase)).mul(0.05).mul(aTree.z).mul(strength);
    // leaves flutter, every card on its own
    const flutter = sin(time.mul(8.0).add(aTree.w.mul(37.0)).add(shape.y.mul(2.0))).mul(0.03).mul(isLeaf).mul(aTree.z).mul(strength.add(0.25));
    return withPreviousPosition(turnedTree(shape.mul(scale), place).add(place.xyz)
      .add(sway).add(vec3(0.0, bob, 0.0)).add(crownNormal.mul(flutter)));
  })();

  // Coverage: leaf cards from the atlas; bark is opaque from outside (its back faces are dropped)
  const alpha = mix(float(frontFacing), leaf.a, isLeaf);
  mat.alphaTest = 0.5;

  mat.colorNode = Fn(() => {
    const texel = leaf.toVar();
    const albedo = vec3(0.0).toVar();
    If(isLeaf.greaterThan(0.5), () => {
      // Leaves: per-tree tint x atlas brightness, a share of sun-yellowed and of cooler leaves, brown twigs & stalks,
      // darker deep in the crown
      const tint = aData.xyz;
      const base = tint.mul(texel.r.mul(1.4));
      const warm = smoothstep(0.62, 1.0, texel.g).mul(0.55);
      const cool = smoothstep(0.38, 0.0, texel.g).mul(0.45);
      const leafCol = mix(mix(base, base.mul(vec3(1.25, 1.08, 0.5)), warm), base.mul(vec3(0.8, 0.92, 1.05)), cool);
      albedo.assign(mix(leafCol, color(0x4a3b2c), texel.b).mul(crownAO.mul(0.45).add(0.55)));
    }).Else(() => {
      // Bark (uv in metres): furrowed grey-brown ridges, or the London plane's olive bark flaking to cream & tan
      const bu = uv();
      const n1 = noise2D(vec2(bu.x.mul(5.0), bu.y.mul(1.1)).add(rnd.mul(17.0)));
      const n2 = noise2D(bu.mul(vec2(3.2, 1.9)).add(rnd.mul(31.0)));
      const ridge = float(1.0).sub(abs(n1.sub(0.5).mul(2.0)));
      const furrowed = mix(color(0x2e261f), color(0x5c5043), smoothstep(0.35, 0.9, ridge));
      const planeBark = mix(mix(color(0x645e4b), color(0x948c73), smoothstep(0.56, 0.66, n2)), color(0x4a3f31), smoothstep(0.3, 0.22, n2));
      albedo.assign(mix(furrowed, planeBark, step(species, 0.5)).mul(crownAO.mul(0.4).add(0.6)));
    });
    return vec4(albedo, alpha);
  })();

  mat.roughnessNode = mix(float(0.93), float(0.72).sub(leaf.r.mul(0.1)), isLeaf);

  // Crown normals on both faces of the cards (no back-face flip), and every leaf leans off them its own way
  mat.normalNode = Fn(() => {
    const st = uv();
    const dx = dFdx(st);
    const dy = dFdy(st);
    const px = dFdx(positionView);
    const py = dFdy(positionView);
    const handed = sign(dx.x.mul(dy.y).sub(dy.x.mul(dx.y)));
    const right = px.mul(dy.y).sub(py.mul(dx.y)).mul(handed);
    const up = py.mul(dx.x).sub(px.mul(dy.x)).mul(handed).negate(); // the atlas runs from the top down
    const lean = texture(leafNormals, st).rg.mul(2.0).sub(1.0).mul(isLeaf).mul(LEAF_LEAN);
    const unit = (v) => v.div(max(length(v), 1e-9));
    return normalize(cameraViewMatrix.mul(vec4(crownNormal, 0.0)).xyz.add(unit(right).mul(lean.x)).add(unit(up).mul(lean.y)));
  })();

  // Sky light: street-canyon occlusion, deep inside the crown far less
  mat.aoNode = crownAO.mul(0.75).add(0.25);

  mat.translucencyNode = leafTranslucency(aData.xyz, leaf.r, crownAO).mul(isLeaf);
  // Leaves take their shadows a little out of the crown, so that a card doesn't stipple itself and its neighbours with them
  mat.receivedShadowPositionNode = positionWorld.add(crownNormal.mul(isLeaf.mul(0.35)));

  return mat;
}

const LEAF_LEAN = 0.9;

// Light through the leaves: yellow-green, strongest out on the thin shell
const leafTranslucency = (tint, brightness, crownAO) =>
  tint.mul(vec3(1.0, 1.2, 0.45)).mul(brightness.mul(1.5)).mul(crownAO.mul(0.8).add(0.2));

/**
 * A distant tree (js/tree-impostors.js): one instanced card that faces the camera, or the sun in the shadow maps, and shows
 * the pictures of `atlas` (an ImpostorAtlas) nearest to the direction it is seen from.
 * `outlines`: how wide the card is at its 4 heights, in each row of pictures, as a share of the pictures' width.
 * Geometry attributes: position (x -1..1, y 0..1 & z the number of the height), aTreeData (as above), aTreePlace (instanced vec4: the foot of
 * the tree & its turn about y) and aTreeScale (instanced vec4, w = its tier).
 * `fade`: the distances between which it shows up, piece by piece, while the leaves of the geometry in front of it shrink away.
 */
function createTreeImpostorMaterial(atlas, outlines, fade) {
  const { azimuths, maxElevation, halfHeights, textures } = atlas;
  const rows = halfHeights.length;
  const lastRow = rows - 1;
  const elevationOf = (row) => row / lastRow * maxElevation;
  // The measures of the tree are uniforms, so that all the trees' materials have one and the same shader to compile
  const middle = uniform(atlas.center);
  const halfWidth = uniform(atlas.halfWidth);
  // Half of each row's height, and how far its foot is below the middle of the picture
  const rowData = uniformArray(halfHeights.map((h, row) => new THREE.Vector2(h, atlas.center.y * Math.cos(elevationOf(row)))), 'vec2');

  const mat = new TreeNodeMaterial({ side: THREE.DoubleSide, alphaToCoverage: true, alphaTest: 0.5, metalness: 0.0, roughness: 0.8 });
  mat.shadowSide = THREE.DoubleSide;
  const aData = attribute('aTreeData', 'vec4');
  const place = attribute('aTreePlace', 'vec4');
  const scale = attribute('aTreeScale', 'vec4').xyz;
  const tier = attribute('aTreeScale', 'vec4').w;
  // x = the picture, y = how far to the next one round, z = the row, with its fraction, w = height above the tree's foot
  const vView = varyingProperty('vec4', 'vTreeView');
  const outline = uniformArray(outlines.map((widths) => new THREE.Vector4(...widths)), 'vec4');
  const vAcross = varyingProperty('float', 'vTreeAcross');
  const vShown = varyingProperty('float', 'vTreeShown'); // 0 .. 1 over `fade`

  const turned = (v) => turnedTree(v, place);
  const turnedBack = (v) => vec3(v.x.mul(cos(place.w)).sub(v.z.mul(sin(place.w))), v.y, v.x.mul(sin(place.w)).add(v.z.mul(cos(place.w))));

  mat.positionNode = Fn(() => {
    // In the tree's own frame, unscaled
    const perspective = cameraProjectionMatrix.element(3).w.lessThan(0.5);
    const backward = vec3(cameraViewMatrix.element(0).z, cameraViewMatrix.element(1).z, cameraViewMatrix.element(2).z);
    const toCamera = select(
      perspective,
      turnedBack(cameraPosition.sub(place.xyz)).div(scale).sub(middle),
      turnedBack(backward).div(scale)
    ).toVar();
    const forward = normalize(toCamera).toVar();
    const flat = max(length(toCamera.xz), 1e-6).toVar();
    const right = vec3(toCamera.z, 0.0, toCamera.x.negate()).div(flat);
    const up = cross(forward, right);
    const turn = atan(toCamera.x, toCamera.z).mul(azimuths / (2 * Math.PI)).add(azimuths).toVar();
    const row = clamp(atan(toCamera.y, flat).mul(lastRow / maxElevation), 0.0, lastRow).toVar();

    // Tall enough for the pictures of both rows, lined up at the foot of the tree
    const lower = int(floor(row)).toConst();
    const upper = int(min(floor(row).add(1.0), lastRow)).toConst();
    const a = rowData.element(lower);
    const b = rowData.element(upper);
    const at = int(positionGeometry.z);
    const across = positionGeometry.x.mul(max(outline.element(lower).element(at), outline.element(upper).element(at))).toVar();
    const height = mix(min(a.y.sub(a.x), b.y.sub(b.x)), max(a.y.add(a.x), b.y.add(b.x)), positionGeometry.y).toVar();
    const foot = middle.y;
    vView.assign(vec4(mod(floor(turn), azimuths), fract(turn), row, height));
    vAcross.assign(across.mul(0.5).add(0.5));

    // For the camera the card stands through the tree's axis. For the sun it stands behind the crown, out of the way of the
    // light that falls on the other one, but above the ground, which under a high sun is less far behind. Along the light, moving
    // it leaves the shadow where it is.
    const point = middle.add(right.mul(across.mul(halfWidth))).add(up.mul(height.sub(forward.xz.length().mul(foot))));
    const behind = clamp(point.y.sub(1.0).div(max(forward.y, 0.05)), halfWidth.negate(), halfWidth.add(0.5));
    const placed = select(perspective, point, point.sub(forward.mul(behind)));
    const distance = treeDistance(place).toVar();
    vShown.assign(clamp(distance.sub(fade[0]).div(fade[1] - fade[0]), 0.0, 1.0));
    // At the limit of what is drawn, it grows out of the ground
    const cutoff = treeView.cutoffs.element(int(tier));
    const grown = smoothstep(cutoff, cutoff.mul(0.85), distance);
    const sway = treeSway(placed.y.max(0.0), treeGust(place), fract(aData.w).mul(6.2832));
    return withPreviousPosition(turned(placed.mul(scale)).add(sway).mul(grown).add(place.xyz));
  })();

  // The two pictures of a row on either side of the camera
  const pictureSize = uniform(atlas.tileSize);
  const texel = vec2(0.5).div(pictureSize);
  const level = Fn(() => {
    const perMetre = pictureSize.y.div(rowData.element(int(vView.z)).x.mul(2.0));
    const [dx, dy] = [dFdx, dFdy].map((d) => vec2(d(vAcross).mul(pictureSize.x), d(vView.w).mul(perMetre)));
    return max(log2(max(max(dot(dx, dx), dot(dy, dy)), 1e-6)).mul(0.5), 0.0);
  })().toVar();
  const pictures = (row) => {
    const { x: half, y: foot } = rowData.element(int(row));
    const y = float(0.5).sub(vView.w.sub(foot).div(half.mul(2.0)));
    const inside = step(0.0, y).mul(step(y, 1.0));
    const at = clamp(vec2(vAcross, y), texel, vec2(1.0).sub(texel));
    const grid = vec2(azimuths, rows);
    const view = floor(vView.x.add(0.5));
    const uvs = [view, mod(view.add(1.0), azimuths)].map((v) => vec2(v, row).add(at).div(grid));
    return { inside, read: (map) => uvs.map((p) => texture(map, p).level(level)) };
  };
  const row = floor(vView.z);
  const albedo = Fn(() => {
    const between = fract(vView.z);
    const sum = vec4(0.0).toVar();
    const solid = float(0.0).toVar();
    const add = (r, share) => {
      const { inside, read } = pictures(r);
      const [a, b] = read(textures.albedo).map((node) => node.toConst());
      const weights = vec2(a.a.mul(vView.y.oneMinus()), b.a.mul(vView.y)).mul(inside).mul(share).toConst();
      sum.addAssign(vec4(a.rgb.mul(weights.x).add(b.rgb.mul(weights.y)), weights.x.add(weights.y)));
      solid.addAssign(max(a.a, b.a).mul(inside).mul(share));
    };
    add(row, between.oneMinus());
    If(between.greaterThan(0.02), () => add(min(row.add(1.0), lastRow), between)); // from the street, all is in the lowest row
    // What only one of the pictures shows stays solid while they blend
    return vec4(sum.rgb.div(max(sum.a, 1e-4)), mix(sum.a, solid, 0.25));
  })().toVar();
  // It shows up in pieces about as large as leaves
  const alpha = Fn(() => {
    const shown = float(1.0).toVar();
    If(vShown.lessThan(1.0), () => {
      const piece = smoothstep(0.1, 0.9, noise2D(vec2(vAcross.mul(halfWidth).mul(2.0), vView.w).mul(3.0))).mul(0.7);
      shown.assign(smoothstep(piece, piece.add(0.3), vShown));
    });
    return albedo.a.mul(shown);
  })();
  // This changes little from row to row: the nearest one will do. It is only read where there is something to see.
  const surface = Fn(() => {
    const value = vec4(0.5).toVar();
    If(albedo.a.greaterThan(0.4), () => {
      const [a, b] = pictures(floor(vView.z.add(0.5))).read(textures.surface);
      value.assign(mix(a, b, vView.y));
    });
    return value;
  })().toVar();
  // Its alpha is 0 on wood, and from 0.3 to 1 on leaves, by how open their place in the crown is (tree-impostors.js)
  const isLeaf = smoothstep(0.1, 0.3, surface.a);
  const crownAO = mix(float(0.6), clamp(surface.a.sub(0.3).div(0.7), 0.0, 1.0), isLeaf);

  // The pictures have a tint of 0.5
  mat.colorNode = vec4(albedo.rgb.mul(mix(vec3(1.0), aData.xyz.mul(2.0), isLeaf)), alpha);
  mat.roughnessNode = mix(float(0.93), float(0.65), isLeaf);
  mat.normalNode = Fn(() => {
    const n = turned(surface.xyz.mul(2.0).sub(1.0).div(scale));
    return normalize(cameraViewMatrix.mul(vec4(n, 0.0)).xyz);
  })();
  mat.aoNode = crownAO.mul(0.75).add(0.25);
  mat.translucencyNode = leafTranslucency(aData.xyz, float(0.6), crownAO).mul(isLeaf);
  mat.selfShadowNode = smoothstep(0.0, 0.8, crownAO).mul(0.65).add(0.08); // by eye, next to the geometry
  return mat;
}

// Pointy-top hexagon cell of p (in hex units): x = distance to the cell edge (0 at the joint .. 0.5 at the centre),
// yz = cell id
const hexCell = Fn(([p]) => {
  const pv = vec2(p).toVar();
  const r = vec2(1.0, 1.7320508);
  const h = vec2(0.5, 0.8660254);
  const a = mod(pv, r).sub(h).toVar();
  const b = mod(pv.sub(h), r).sub(h).toVar();
  const gv = mix(b, a, step(dot(a, a), dot(b, b))).toVar();
  const q = abs(gv);
  const edge = float(0.5).sub(max(dot(q, vec2(0.5, 0.8660254)), q.x));
  return vec3(edge, pv.sub(gv));
});

// Joint mask (1 in the joints) of the park / plaza paving style at world xz
const pavingJoints = Fn(([style, wx, wz]) => {
  const hex = hexCell(vec2(wx, wz).div(0.21));
  const hexAA = fwidth(hex.x).max(0.0001);
  const hexJoint = smoothstep(hexAA.add(0.035), float(0.035).sub(hexAA), hex.x);
  const offG = mod(floor(wz.div(0.45)), 2.0).mul(0.45);
  const granJoint = max(gridLine(wx.add(offG), 0.9, 0.01), gridLine(wz, 0.45, 0.01));
  const blueJoint = max(gridLine(wx, 0.6, 0.012), gridLine(wz, 0.6, 0.012));
  const isGranite = step(0.5, style).mul(float(1.0).sub(step(1.5, style)));
  return mix(mix(hexJoint, granJoint, isGranite), blueJoint, step(1.5, style));
});

/**
 * NYC Parks Paths & Pedestrian Plaza Paving TSL Material: one shared material (one batched draw call) whose
 * paving style is picked per mesh through its uv.x:
 * - 0: NYC Parks hexagonal asphalt paver blocks (charcoal 8-inch hexes with sanded joints)
 * - 1: Light-grey granite plaza pavers in running bond with scattered dark pavers (Times Sq, Herald Sq, Flatiron)
 * - 2: Bluestone & granite square slabs (fountain & monument plazas)
 */
function createParkPavingMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.0,
    roughness: 0.86
  });

  mat.colorNode = Fn(() => {
    const wx = positionWorld.x;
    const wz = positionWorld.z;
    const style = uv().x;
    const camDist = length(positionWorld.sub(cameraPosition));
    const detail = smoothstep(170.0, 12.0, camDist);
    const grime = noise2D(vec2(wx.mul(0.35), wz.mul(0.35)));
    const grit = noise2D(vec2(wx.mul(13.0), wz.mul(13.0))).sub(0.5).mul(0.06).mul(detail);
    const joints = pavingJoints(style, wx, wz).mul(detail);

    // 0: charcoal hex asphalt pavers with per-block tone
    const hexTone = hash2D(hexCell(vec2(wx, wz).div(0.21)).yz);
    const hexCol = mix(color(0x41413e), color(0x5c5b57), hexTone);

    // 1: granite running bond, 15% darker pavers
    const rowG = floor(wz.div(0.45));
    const idG = vec2(floor(wx.add(mod(rowG, 2.0).mul(0.45)).div(0.9)), rowG);
    const granCol = mix(
      mix(color(0x9d9c95), color(0xbab9b1), hash2D(idG)),
      color(0x6a6964),
      step(0.85, hash2D(idG.add(vec2(17.3, 5.1))))
    );

    // 2: bluestone squares
    const blueCol = mix(color(0x62686d), color(0x878b8c), hash2D(floor(vec2(wx, wz).div(0.6))));

    const isGranite = step(0.5, style).mul(float(1.0).sub(step(1.5, style)));
    const base = mix(mix(hexCol, granCol, isGranite), blueCol, step(1.5, style));
    return base.mul(grime.mul(0.18).add(0.91)).add(grit).mul(float(1.0).sub(joints.mul(0.42)));
  })();

  mat.roughnessNode = Fn(() => {
    const style = uv().x;
    return mix(mix(float(0.9), float(0.72), step(0.5, style)), float(0.78), step(1.5, style));
  })();

  mat.normalNode = Fn(() => {
    const wx = positionWorld.x;
    const wz = positionWorld.z;
    const camDist = length(positionWorld.sub(cameraPosition));
    const detail = smoothstep(110.0, 10.0, camDist);
    const grain = tableNoiseFine(vec2(wx, wz).mul(5.0)).x.sub(0.5).mul(0.0025);
    return bumpNormal(grain.sub(pavingJoints(uv().x, wx, wz).mul(0.006)).mul(detail));
  })();

  return mat;
}

/**
 * Central Park Perimeter Wall TSL Material: coursed grey schist & gneiss ashlar with recessed mortar joints on
 * the vertical faces and a smoother pale bluestone coping on top (axis-aligned walls, world-space courses).
 */
function createParkWallMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.0,
    roughness: 0.9
  });

  const wallField = (wp, n) => {
    const u = wp.x.mul(abs(n.z)).add(wp.z.mul(abs(n.x)));
    const row = floor(wp.y.div(0.31));
    const off = hash2D(vec2(row, 3.7)).mul(1.3);
    const blockL = hash2D(vec2(row, 9.1)).mul(0.35).add(0.62);
    const id = hash2D(vec2(floor(u.add(off).div(blockL)), row));
    const mortar = max(gridLine(wp.y, 0.31, 0.016), gridLine(u.add(off), blockL, 0.018));
    return vec3(id, mortar, u);
  };

  mat.colorNode = Fn(() => {
    const wp = positionWorld;
    const n = normalWorldGeometry;
    const f = wallField(wp, n);
    const camDist = length(wp.sub(cameraPosition));
    const detail = smoothstep(160.0, 12.0, camDist);
    const rough = noise2D(vec2(f.z, wp.y).mul(5.0));
    const stone = mix(color(0x55524d), color(0x8a8378), f.x).mul(rough.mul(0.24).add(0.86));
    const wall = mix(stone, color(0x3a3833), f.y.mul(detail).mul(0.75));
    const coping = mix(color(0x8f8e88), color(0x75746d), noise2D(wp.xz.mul(0.7)));
    return mix(wall, coping, smoothstep(0.6, 0.9, n.y));
  })();

  mat.normalNode = Fn(() => {
    const wp = positionWorld;
    const n = normalWorldGeometry;
    const f = wallField(wp, n);
    const camDist = length(wp.sub(cameraPosition));
    const detail = smoothstep(90.0, 8.0, camDist).mul(float(1.0).sub(smoothstep(0.6, 0.9, n.y)));
    const relief = tableNoiseFine(vec2(f.z, wp.y).mul(3.0)).x.mul(0.012).sub(f.y.mul(0.012));
    return bumpNormal(relief.mul(detail));
  })();

  return mat;
}

/**
 * Black Cast-Iron Park Fence TSL Material for flat fence strips.
 * uv.x = metres along the fence, uv.y = 0 (ground) .. 1 (top). Filtered coverage keeps sub-pixel ironwork stable.
 */
function createIronFenceMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.55,
    roughness: 0.5,
    side: THREE.DoubleSide,
    alphaToCoverage: true
  });

  mat.colorNode = Fn(() => {
    const u = uv().x;
    const v = uv().y;
    const fw = fwidth(uv()).max(0.0001).toVar();
    const picketCoord = u.div(0.13);
    const postCoord = u.div(2.6).add(0.5);
    const picket = filteredPulse(fract(picketCoord), 0.4, 0.6, fw.x.div(0.13))
      .mul(clamp(float(0.985).sub(v).div(fw.y).add(0.5), 0.0, 1.0));
    const post = filteredPulse(fract(postCoord), 0.483, 0.517, fw.x.div(2.6));
    const rails = filteredPulse(v, 0.872, 0.928, fw.y).add(filteredPulse(v, 0.098, 0.142, fw.y));
    const vertical = clamp(picket.add(post), 0.0, 1.0);
    // Keep fractional coverage for the multisampled scene pass; alpha testing would erase distant pickets.
    const alpha = float(1.0).sub(float(1.0).sub(vertical).mul(float(1.0).sub(rails)));
    return vec4(color(0x171a17), alpha);
  })();

  return mat;
}

/**
 * NYC Parks Lamppost Glass Globe: milky white by day, warm glow (bloom) at dusk & night.
 */
function createParkLampGlobeMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    color: 0xece8dc,
    roughness: 0.35,
    metalness: 0.0
  });
  mat.emissiveNode = Fn(() => {
    const night = smoothstep(0.35, 1.3, cityUniforms.uInteriorGlow);
    return color(0xffd6a0).mul(night.mul(2.6).add(0.05));
  })();
  return mat;
}

/**
 * Warm pool of lamplight on the paving under a park lamppost: additive, depth-tested flat decal (uv radial falloff),
 * fading in with the dusk/night interior-glow uniform and fully off by day.
 */
function createParkLampPoolMaterial() {
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  mat.colorNode = Fn(() => {
    const night = smoothstep(0.35, 1.3, cityUniforms.uInteriorGlow);
    const r = length(uv().sub(0.5)).mul(2.0);
    const falloff = pow(clamp(float(1.0).sub(r), 0.0, 1.0), 2.2);
    return color(0xffc890).mul(falloff.mul(night).mul(0.32));
  })();
  mat.opacityNode = float(1.0);
  return mat;
}

/**
 * Darkness inside a tunnel mouth: a black, depth-tested layer laid over the tunnel's road, walls and ceiling whose
 * opacity rises with uv.x (0 at the mouth -> 1 at the far end of the layer), standing in for the missing sky
 * occlusion so the bore fades from daylit concrete at the portal to black within a few metres.
 */
function createTunnelShadeMaterial() {
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0x000000, transparent: true, depthWrite: false });
  mat.opacityNode = Fn(() => float(0.22).add(smoothstep(0.0, 1.0, uv().x).mul(0.76)))();
  return mat;
}

/**
 * Duffy Square TKTS red glass bleacher steps: glossy ruby glass treads with bright LED-lit riser nosings and a
 * gentle inner glow by day that becomes a strong red beacon at dusk & night. Risers are `riserH` tall from `baseY`.
 */
function createTktsStepMaterial(baseY = 0.24, riserH = 0.18) {
  const mat = new THREE.MeshStandardNodeMaterial({
    color: 0xb3122a,
    roughness: 0.14,
    metalness: 0.08
  });
  const stepFract = () => fract(positionWorld.y.sub(baseY).div(riserH));
  mat.colorNode = Fn(() => {
    const n = normalWorldGeometry;
    const riser = abs(n.z).mul(float(1.0).sub(abs(n.y)));
    const scuff = noise2D(positionWorld.xz.mul(1.7)).mul(0.12);
    return mix(color(0xa30f24), color(0xd4182e), riser.mul(0.6)).mul(float(0.94).sub(scuff));
  })();
  mat.emissiveNode = Fn(() => {
    const n = normalWorldGeometry;
    const night = smoothstep(0.35, 1.3, cityUniforms.uInteriorGlow);
    const riser = abs(n.z).mul(float(1.0).sub(abs(n.y)));
    const nosing = smoothstep(0.82, 0.97, stepFract()).mul(riser);
    const glow = mix(float(0.16), float(1.35), night);
    return color(0xff1430).mul(glow.mul(riser.mul(0.55).add(0.45))).add(color(0xff5a66).mul(nosing.mul(mix(0.3, 2.2, night))));
  })();
  return mat;
}

/**
 * Weathered Tuckahoe Marble Ashlar TSL Material for park monuments (Washington Square Arch): coursed blocks with
 * fine joints on the vertical faces, faint veining & per-block tone, rain streaks and ground-splash grime.
 */
function createMarbleAshlarMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0.0, roughness: 0.6 });
  mat.colorNode = Fn(() => {
    const wp = positionWorld;
    const n = normalWorldGeometry;
    const vertical = float(1.0).sub(abs(n.y));
    const u = wp.x.mul(abs(n.z)).add(wp.z.mul(abs(n.x)));
    const row = floor(wp.y.div(0.62));
    const off = hash2D(vec2(row, 5.3)).mul(1.4);
    const detail = smoothstep(240.0, 15.0, length(wp.sub(cameraPosition)));
    const joints = max(gridLine(wp.y, 0.62, 0.012), gridLine(u.add(off), 1.45, 0.012)).mul(vertical).mul(detail);
    const blockTone = hash2D(vec2(floor(u.add(off).div(1.45)), row));
    const vein = noise2D(vec2(u.mul(1.3).add(wp.y.mul(0.7)), wp.y.mul(2.1)));
    const base = mix(color(0xa9a293), color(0xc4bdae), blockTone.mul(0.55).add(vein.mul(0.45)));
    const streaks = smoothstep(0.55, 0.9, noise2D(vec2(u.mul(2.7), wp.y.mul(0.08)))).mul(0.14).mul(vertical);
    const grime = smoothstep(3.6, 0.2, wp.y).mul(0.24);
    return base.mul(float(1.0).sub(streaks).sub(grime)).mul(float(1.0).sub(joints.mul(0.4)));
  })();
  return mat;
}

/**
 * Concentric Cast-Iron Sidewalk Tree Pit Grate TSL Material (ported from StreetTreeGenerator.js)
 */
function createTreeGrateMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.45,
    roughness: 0.68
  });

  mat.colorNode = Fn(() => {
    const r = length(positionLocal.xz);
    const concentricSlots = smoothstep(0.35, 0.52, fract(r.mul(11.0)));
    const radialRibs = smoothstep(0.25, 0.45, abs(sin(positionLocal.x.mul(14.0)).mul(cos(positionLocal.z.mul(14.0)))));
    return mix(color(0x141312), color(0x3b3936), max(concentricSlots, radialRibs));
  })();

  return mat;
}

// Post-rain puddle field (organic standing rainwater pools) shared by every road surface channel
function roadPuddleField(wx, wz) {
  const nMacro = tableNoise(vec2(wx.mul(0.095), wz.mul(0.075))).x;
  const nMid = tableNoise(vec2(wx.mul(0.25).add(19.4), wz.mul(0.22).add(11.8))).y;
  const nDetail = tableNoise(vec2(wx.mul(0.68).sub(7.3), wz.mul(0.68).add(29.1))).z;
  const spawnPool = smoothstep(4.2, 1.4, length(vec2(wx.sub(1.6), wz.sub(122.8)))).mul(0.10);
  return nMacro.mul(0.52).add(nMid.mul(0.34)).add(nDetail.mul(0.14)).add(spawnPool);
}

/**
 * Wetness masks over a puddle field, driven by cityUniforms.uRoadWetness (0 = bone dry … 1 = right after a downpour):
 * x = damp stains (darker, satin), y = standing water (mirror-smooth; none on a dry day), z = wet film over everything, thinner on high spots.
 * Water collects in the field's highest (lowest-lying) spots first, so pools appear, grow & merge as wetness rises;
 * `drainage` raises the water line for better-drained surfaces such as the crowned sidewalk flags.
 */
function roadWetMasks(field, drainage = 0.0) {
  const w = cityUniforms.uRoadWetness;
  const level = mix(float(0.86), float(0.56), clamp(w.sub(0.1).div(0.55), 0.0, 1.0)).add(drainage);
  const damp = smoothstep(level.sub(0.09), level.sub(0.015), field);
  const puddle = smoothstep(level, level.add(0.022), field).mul(smoothstep(0.1, 0.22, w));
  const film = wetFilm().mul(smoothstep(0.25, 0.6, field).mul(0.4).add(0.6));
  return vec3(damp, puddle, film);
}
// How wet the ground is all over (0 .. 1), after more than a shower
const wetFilm = () => smoothstep(0.2, 0.7, cityUniforms.uRoadWetness);
// What water on the ground mirrors, by the angle to it (Schlick's Fresnel, F0 = 0.02)
const waterMirror = () => pow(float(1.0).sub(clamp(normalize(cameraPosition.sub(positionWorld)).y, 0.0, 1.0)), 5.0).mul(0.98).add(0.02);

/**
 * `detail()` where `active` holds, else `flat`, the value the detail's own fade settles to: texture that the pixel
 * footprint or the distance has faded out is skipped instead of computed and multiplied by zero. Call inside a Fn, with
 * every input that is shared with other code or takes derivatives already in a variable.
 */
function fadedDetail(active, flat, detail) {
  const out = (flat.isNode ? flat : float(flat)).toVar();
  If(active, () => {
    out.assign(detail());
  });
  return out;
}

/**
 * Wear & repairs of the asphalt at world xz, `px` metres a pixel, given the two noise-table entries of its 11 m patch
 * cell (patchCell) and how worn the surface is there (roadWorn): x = signed distance to the edge of a rectangular
 * utility-cut patch (m, < 0 inside), y = pothole depth (0 .. 1 at the bottom of the bowl), z = 1 where the 11 m cell has
 * a patch. Potholes are only traced in their cells.
 */
const patchCell = (wxz) => floor(wxz.div(11.0));
// Worn stretches (0 .. 1): about a quarter of the roadway, in patches a block or so across
const roadWorn = (wxz) => smoothstep(0.5, 0.78, tableNoise(wxz.mul(0.045).add(71.0)).x);
const roadWear = Fn(([wxz, px, pa, pb, worn]) => {
  // Rectangular utility-cut patches (ConEd, water & sewer trenches): one 11 m cell in two, kept inside its cell. Some
  // are squarish cuts, others long narrow trenches running along the avenue or across it
  const pCell = patchCell(wxz);
  const hasPatch = step(0.5, pa.x);
  const trench = step(0.6, pa.y);
  const alongX = step(0.5, pa.z);
  const pCentre = pCell.add(0.5).add(vec2(pa.w, pb.x).sub(0.5).mul(mix(float(0.4), float(0.08), trench))).mul(11.0);
  const cutHalf = vec2(pb.y.mul(1.8).add(0.6), pb.z.mul(1.4).add(0.5));
  const trenchLong = pb.w.mul(2.0).add(2.4);
  const trenchNarrow = fract(pa.x.mul(7.31).add(pb.w.mul(3.17))).mul(0.25).add(0.3);
  const trenchHalf = mix(vec2(trenchNarrow, trenchLong), vec2(trenchLong, trenchNarrow), alongX);
  const pHalf = mix(cutHalf, trenchHalf, trench);
  const pq = abs(wxz.sub(pCentre)).sub(pHalf);
  const patchDist = max(pq.x, pq.y);

  // Potholes, mostly in the worn stretches: a ragged bowl a hand or two across
  const hCell = floor(wxz.div(7.0)).toVar();
  const ha = tableCell(hCell.add(vec2(53.0, 211.0))).toVar();
  const hCentre = hCell.add(ha.xy.mul(0.6).add(0.2)).mul(7.0);
  const pothole = float(0.0).toVar();
  If(ha.z.greaterThanEqual(float(0.975).sub(worn.mul(0.12))), () => {
    const hRadius = ha.w.mul(0.24).add(0.12);
    const hDist = length(wxz.sub(hCentre)).mul(tableNoise(wxz.mul(6.0)).w.sub(0.5).mul(0.5).add(1.0));
    pothole.assign(smoothstep(hRadius.add(px), hRadius.mul(0.35), hDist));
  });

  return vec3(patchDist, pothole, hasPatch);
});

/**
 * One family of cracks: lines running along v, one in each band `spacing` metres wide across u, set at random in its
 * band, meandering over metres, jagged over centimetres, and broken into runs (`runShare` of the line's length).
 * `sealedShare` of the lines carry a band of tar sealant 3-6 cm wide, the rest are open cracks 2-6 mm wide. fu & fv
 * are the pixel's world-space footprint along u & v; each line is box-filtered for the footprint across it (its jagged
 * course tilts it a little off the axis). Returns (open crack, sealant) coverage.
 */
function crackFamily(u, v, fu, fv, spacing, seed, sealedShare, runShare) {
  const band = floor(u.div(spacing)).toVar();
  const line = tableCell(vec2(band, seed)).toVar();
  const course = tableNoise(vec2(v.mul(0.22), band.mul(7.13).add(seed))).x.sub(0.5).mul(spacing * 0.1)
    .add(tableNoise(vec2(v.mul(3.1), band.mul(3.71).add(seed + 0.5))).y.sub(0.5).mul(0.04))
    .add(tableNoise(vec2(v.mul(17.0), band.mul(1.37).add(seed + 0.25))).z.sub(0.5).mul(0.012));
  const dist = abs(u.sub(band.add(line.x.mul(0.6).add(0.2)).mul(spacing)).sub(course));
  const pour = tableNoise(vec2(v.mul(5.3), band.mul(2.9).add(seed + 0.6))).y; // the sealant's uneven width
  const run = smoothstep(0.5 - runShare * 0.5, 0.56 - runShare * 0.5, tableNoise(vec2(v.mul(0.14), band.mul(5.31).add(seed + 0.75))).w);
  const sealed = step(1.0 - sealedShare, line.y);
  const halfWidth = mix(line.z.mul(0.002).add(0.001), line.z.mul(0.016).add(0.012).mul(pour.mul(0.9).add(0.55)), sealed);
  const across = fu.add(fv.mul(0.3));
  const effWidth = max(halfWidth, across.mul(0.6));
  const cover = float(1.0).sub(smoothstep(effWidth, effWidth.add(across), dist)).mul(halfWidth.div(effWidth)).mul(run);
  return vec2(cover.mul(float(1.0).sub(sealed)), cover.mul(sealed));
}

/**
 * Cracks in the asphalt at world xz, `foot` the pixel's world-space footprint along x & z (fwidth), `worn` how worn the
 * surface is (roadWorn). Asphalt cracks across the carriageway as it shrinks in the cold (transverse cracks, every
 * several metres) and along it at the joints between paving passes & in the wheel paths (longitudinal), and the city
 * seals most of those with tar ("tar snakes"); Manhattan's streets run along the world axes, so each kind is a family
 * of lines along one of them. Each line is filtered for the footprint across it, so a crack running away from the camera
 * stays sharp far down the street while one crossing the view thins & fades before it can alias.
 * Open cracks wander between them, and the worst of the worn stretches have broken up into chunks a hand or two across
 * ("alligator" cracking): both patterns come from the crack texture, their lines thinning out to nothing where its slow
 * noise says so.
 * Returns (open crack, sealant, shade of the loose chunks around 0).
 */
const roadCracks = Fn(([wxz, foot, worn]) => {
  const out = vec3(0.0).toVar();
  const chunks = texture(getCrackTexture(), wxz.div(CRACK_TILE)).toVar();
  const slabs = texture(getCrackTexture(), vec2(wxz.x.mul(0.94).sub(wxz.y.mul(0.34)), wxz.x.mul(0.34).add(wxz.y.mul(0.94))).div(CRACK_TILE * 3.2)).toVar();
  const px = min(foot.x, foot.y).toVar();
  If(px.lessThan(0.3), () => {
    const alongX = crackFamily(wxz.y, wxz.x, foot.y, foot.x, 7.5, 11.0, 0.8, 0.4);
    const alongZ = crackFamily(wxz.x, wxz.y, foot.x, foot.y, 6.5, 151.0, 0.8, 0.4);
    out.xy.assign(max(alongX, alongZ));
    If(px.lessThan(0.04), () => {
      const wander = crackCover(slabs.y.mul(CRACK_RANGE * 3.2), slabs.w.add(worn.mul(0.2)).sub(0.55).mul(0.016).min(0.0035), px);
      const broken = smoothstep(0.72, 1.15, worn.mul(0.75).add(slabs.w.sub(0.5).mul(1.2))).toVar();
      const fatigue = crackCover(chunks.x.mul(CRACK_RANGE), broken.sub(chunks.w.mul(0.6)).mul(0.007).min(0.0025), px);
      out.x.assign(max(out.x, max(wander, fatigue)));
      out.z.assign(chunks.z.sub(0.5).mul(broken));
    });
  });
  return out;
});

/**
 * Unified Manhattan Roadway Asphalt with physically based reflectances: weathered asphalt (aggregate in an oxidised
 * binder) averages about 10% (fresh blacktop 4-5%, only in the newer patches), and the cast-iron manhole covers are bare
 * metal where tyres polish them. Its stones are a texture (getAsphaltTexture): their shades & slopes where the pixel
 * resolves them; where they are finer than the pixel their slopes widen the specular lobe (GGX roughness) instead, and
 * the diffuse is rough (EON, energy-preserving Oren-Nayar): the stones shadow each other under a low sun and the surface
 * brightens with the sun behind the viewer. Wear & repairs over it: cracks, tar snakes, tar-sealed utility-cut patches &
 * trenches, potholes, oil drips, a gentle swell of the paving (see roadWear & roadCracks) & post-rain wetness.
 * cityUniforms.uRoadWetness drives damp stains, a faint wet sheen & standing puddles (roadWetMasks): bone dry at
 * midday, a few small pools at golden hour, glossy stains & pools mirroring the lights at night. Water's Fresnel rides
 * on metalness (as for the rivers), so puddles reflect the street through SSR at grazing angles yet only darken seen
 * from above.
 * Its noise all comes from the noise table (tableNoise, tableCell; tableNoiseFine for the relief): the roadway covers
 * most of the screen, and a texture fetch costs a fraction of the four hashes behind each noise2D value.
 * Lane markings & the traffic's tracks are separate geometry built from the road network (js/road-paint.js).
 */
function createRoadSurfaceMaterial() {
  const mat = new THREE.MeshPhysicalNodeMaterial({
    metalness: 0.0,
    roughness: 0.65
  });

  // Albedos: the asphalt's dark binder & its palest stones (10% on average), utility-cut patches either fresh blacktop or
  // old & greyer, black tar sealant; cast iron (bare & polished: its specular colour as a metal) and the grime packed
  // around its pattern
  const cBinder = color(0x383838);
  const cStone = color(0x94918c);
  const cSealant = color(0x343537);
  const cIron = color(0x7a7875);
  const cGrime = color(0x3b3631);

  // World size of a pixel (the long axis of its footprint), and its footprint along x & z
  const pixelSize = length(fwidth(positionWorld.xz));
  const footprint = fwidth(positionWorld.xz);
  // Utility-cut patches & potholes, and the cracks, shared by every channel below (see roadWear, roadCracks)
  const pCell = patchCell(positionWorld.xz);
  const patchA = tableCell(pCell), patchB = tableCell(pCell.add(vec2(101.0, 37.0)));
  const worn = roadWorn(positionWorld.xz);
  const wear = roadWear(positionWorld.xz, pixelSize, patchA, patchB, worn);
  const patchDist = wear.x;
  const pothole = wear.y;
  const hasPatch = wear.z;
  const patchCover = smoothstep(pixelSize, pixelSize.negate(), patchDist).mul(hasPatch);
  // The tar sealing the saw-cut edge of each patch, a few centimetres wide
  const sealWidth = max(float(0.022), pixelSize.mul(0.75));
  const patchSeal = float(1.0).sub(smoothstep(sealWidth, sealWidth.add(pixelSize), abs(patchDist))).mul(float(0.022).div(sealWidth)).mul(hasPatch);
  // Fresh patches are darker & tighter than the roadway, old ones paler & greyer
  const patchFresh = step(0.55, patchB.x);
  // Cracks & tar snakes, none in the (newer) patches
  const cracks = roadCracks(positionWorld.xz, footprint, worn).mul(float(1.0).sub(patchCover));
  const crack = cracks.x;
  const tarSnake = cracks.y;
  // The stones: two samples of their tile, turned off the street grid & each other, taking turns so that neither repeats
  const stones = Fn(() => {
    const layer = (turn, scale) => {
      const c = Math.cos(turn), s = Math.sin(turn);
      const p = positionWorld.xz;
      const t = groundTile(texture(getAsphaltTexture(), vec2(p.x.mul(c).sub(p.y.mul(s)), p.x.mul(s).add(p.y.mul(c))).mul(scale / ASPHALT_TILE))).toVar();
      return vec4(t.x.mul(c).add(t.y.mul(s)), t.y.mul(c).sub(t.x.mul(s)), t.zw);
    };
    return mix(layer(0.35, 1.0), layer(1.92, 0.83), smoothstep(0.42, 0.58, tableNoise(positionWorld.xz.mul(1.1).add(41.0)).x));
  })();
  // How far they stand out: more where the surface has ravelled, less in the tight fresh patches, and not at all under tar
  const exposure = tableNoise(positionWorld.xz.mul(0.31).add(9.0)).y.mul(0.5).add(0.6).add(worn.mul(0.25))
    .mul(float(1.0).sub(patchCover.mul(patchFresh).mul(0.55)))
    .mul(float(1.0).sub(max(patchSeal, tarSnake).mul(0.85)));
  // Oil & coolant drips from parked & idling cars: ragged dark blots a hand or two across, one 2.5 m cell in three
  const oilDrip = Fn(() => {
    const px = float(pixelSize).toVar();
    const oilCell = floor(positionWorld.xz.div(2.5)).toVar();
    const oil = tableCell(oilCell.add(vec2(17.0, 233.0))).toVar();
    return fadedDetail(oil.x.greaterThanEqual(0.66), 0.0, () => {
      const oilCentre = oilCell.add(oil.yz.mul(0.6).add(0.2)).mul(2.5);
      const oilDist = length(positionWorld.xz.sub(oilCentre)).mul(tableNoise(positionWorld.xz.mul(5.0)).z.sub(0.5).mul(0.8).add(1.0));
      const oilRadius = oil.w.mul(0.25).add(0.1);
      return smoothstep(oilRadius.add(px), oilRadius.mul(0.3), oilDist).mul(fract(oil.x.mul(5.37)).mul(0.6).add(0.4));
    });
  })();

  // Cast-iron manhole covers (ConEd & DEP sewer), one 14 m cell in three: a 66 cm cover seated in a steel frame ring,
  // with a raised pattern (a waffle of square bosses, or concentric rings & spokes) inside a plain rim, and two pick
  // holes. Tyres polish the raised faces & the frame to bare iron; grime packs the recesses.
  // x = coverage of cover & frame, y = bare polished iron (settling to its share where the pattern shrinks below a
  // pixel), z = relief (m) relative to the cover's face
  const mhCell = floor(positionWorld.xz.div(14.0));
  const mh = tableCell(mhCell.add(vec2(71.0, 149.0)));
  const mhCentre = mhCell.add(mh.xy.mul(0.6).add(0.2)).mul(14.0);
  const mhOffset = positionWorld.xz.sub(mhCentre);
  const mhDist = length(mhOffset);
  const manhole = Fn(() => {
    const px = float(pixelSize).toVar();
    const r = float(mhDist).toVar();
    const out = vec3(0.0).toVar();
    If(mh.z.greaterThanEqual(0.66).and(r.lessThan(px.add(0.4))), () => {
      const aa = max(px, float(0.002));
      const inside = smoothstep(aa.mul(0.5).add(0.4), aa.mul(-0.5).add(0.4), r);
      const frame = smoothstep(0.33, aa.add(0.33), r);
      const rim = smoothstep(0.285, aa.add(0.285), r);
      const seam = float(1.0).sub(smoothstep(0.004, aa.add(0.004), abs(r.sub(0.33))));
      // The pattern in the cover's own frame, turned at random
      const turn = mh.w.mul(Math.PI * 2.0);
      const c = cos(turn), s = sin(turn);
      const q = vec2(mhOffset.x.mul(c).sub(mhOffset.y.mul(s)), mhOffset.x.mul(s).add(mhOffset.y.mul(c))).toVar();
      const edge = aa.div(0.05).mul(0.5);
      const boss = abs(fract(q.div(0.05)).sub(0.5));
      const waffle = smoothstep(edge.add(0.32), float(0.32).sub(edge), max(boss.x, boss.y));
      const ringEdge = aa.div(0.045).mul(0.5);
      const ring = smoothstep(ringEdge.add(0.28), float(0.28).sub(ringEdge), abs(fract(r.div(0.045)).sub(0.5)));
      const spokeAngle = fract(atan(q.y, q.x).mul(12.0 / (Math.PI * 2.0)));
      const spokeDist = float(0.5).sub(abs(spokeAngle.sub(0.5))).mul(r).mul(Math.PI * 2.0 / 12.0);
      const spoke = smoothstep(aa.mul(0.5).add(0.008), aa.mul(-0.5).add(0.008), spokeDist);
      const rings = max(ring, spoke.mul(step(0.06, r)));
      const pattern = mix(waffle, rings, step(0.5, fract(mh.w.mul(13.7))));
      const raised = mix(float(0.5), pattern, smoothstep(0.02, 0.008, px));
      const pick = float(1.0).sub(smoothstep(0.012, aa.add(0.012), min(length(q.sub(vec2(0.24, 0.0))), length(q.add(vec2(0.24, 0.0))))));
      const polished = max(raised, max(rim, frame.mul(0.85))).mul(float(1.0).sub(seam)).mul(float(1.0).sub(pick));
      const relief = polished.mul(0.004).sub(seam.mul(0.008)).sub(pick.mul(0.012));
      out.assign(vec3(inside, polished, relief));
    });
    return out;
  })();
  const isManhole = manhole.x;
  const mhPolish = manhole.y;

  // Puddle field & wetness masks shared by every channel below (each node is generated once per fragment); potholes
  // hold water first, cracks too, and stones stand out of its shallow edges
  const puddleField = roadPuddleField(positionWorld.x, positionWorld.z).add(pothole.mul(0.45))
    .sub(stones.z.sub(0.3).mul(0.012)).add(crack.mul(0.012));
  const wet = roadWetMasks(puddleField);
  const damp = wet.x;
  const puddle = wet.y;
  const film = wet.z;
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const waterFresnel = waterMirror();

  mat.colorNode = Fn(() => {
    const wx = positionWorld.x;
    const wz = positionWorld.z;
    const camDist = length(positionWorld.sub(cameraPosition));
    const detail = smoothstep(240.0, 22.0, camDist);

    // Asphalt is even at the scale of metres: faint pours & blotches where binder has bled or stones have ravelled out,
    // and oily wear
    const wideTone = tableNoise(vec2(wx.mul(0.11), wz.mul(0.11))).toVar();
    const blotch = tableNoise(vec2(wx.mul(0.52), wz.mul(0.52)).add(41.0)).toVar();
    const oilyStain = smoothstep(0.55, 0.9, wideTone.w.mul(0.55).add(blotch.w.mul(0.45))).mul(detail);
    const tone = stones.z.sub(0.3).mul(exposure.mul(1.15)).add(0.3)
      .add(wideTone.z.sub(0.5).mul(0.1)).add(blotch.x.sub(0.5).mul(0.05)).add(worn.mul(0.04));
    const baseAsphalt = mix(cBinder, cStone, max(tone, 0.0))
      .mul(float(1.0).sub(oilyStain.mul(0.2)))
      .mul(cracks.z.mul(0.2).add(1.0));

    // Utility-cut patches with their tar-sealed edges, stone chips, tar snakes, oil drips, cracks & potholes
    const patchCol = baseAsphalt.mul(mix(mix(float(1.12), float(1.4), patchB.w), float(0.52), patchFresh));
    const repaired = mix(baseAsphalt, patchCol, patchCover)
      .mul(float(1.0).sub(patchSeal.mul(0.5)))
      .mul(float(1.0).sub(oilDrip.mul(0.45)))
      .mul(float(1.0).sub(pothole.mul(0.4)));
    // Sealant over its cracks; an open crack is a shadowed slot, dark but for the sky it lets in
    const sealedCracked = mix(repaired, cSealant, tarSnake).mul(float(1.0).sub(crack.mul(0.8)));

    // Water filling the pores darkens the surface: soaked asphalt is about half as bright as dry
    const wetDarkening = min(mix(mix(float(1.0), float(0.72), damp), float(0.5), puddle), mix(float(1.0), float(0.5), film));
    return mix(sealedCracked, mix(cGrime, cIron, mhPolish), isManhole).mul(wetDarkening);
  })();

  mat.roughnessNode = Fn(() => {
    // The micro roughness of the stones' traffic-polished faces & of the binder (rougher where the binder has
    // oxidised & ravelled), widened by the slopes of the stones too fine for the pixel
    const micro = float(0.58).add(worn.mul(0.06)).add(tableNoise(positionWorld.xz.mul(0.7).add(5.0)).w.sub(0.5).mul(0.1));
    const asphalt = widenedRoughness(micro, stones.w.mul(exposure).mul(exposure).mul(film.oneMinus()));
    // Tar sealant is a smooth film of bitumen, oil satin, fresh patches a little tighter, potholes & cracks rougher.
    // Bare iron is polished by the traffic, the grime around it rough.
    const dry = mix(asphalt, float(0.45), max(patchSeal, tarSnake))
      .sub(oilDrip.mul(0.15))
      .sub(patchCover.mul(patchFresh).mul(0.06))
      .add(pothole.mul(0.1))
      .add(crack.mul(0.1));
    const road = mix(dry, mix(float(0.88), float(0.56), mhPolish), isManhole);
    // The wet film rounds off the stones: glossy enough to smear the lights & shop windows down the street, while damp
    // stains and standing water are smoother still
    const filmed = mix(road, float(0.42), film);
    const wetRough = mix(filmed, float(0.34), damp.mul(0.85));
    return mix(wetRough, float(0.1), puddle);
  })();

  // Bare iron is a metal. Water's Fresnel (F0 = 0.02): trades diffuse for reflection in pools (fully),
  // damp stains (partly) and the wet film (mostly)
  const waterMetal = clamp(waterFresnel.mul(1.6), 0.0, 0.85).mul(max(puddle, max(damp.mul(0.35), film.mul(0.7))));
  mat.metalnessNode = mix(waterMetal, mhPolish, isManhole.mul(float(1.0).sub(puddle)));

  // Rough diffuse (EON): the pores & stone flanks between the stones shadow & mask each other; tar sealant is
  // smoother, and water filling the texture levels it
  mat.diffuseRoughnessNode = float(0.4).mul(float(1.0).sub(tarSnake.mul(0.6)))
    .mul(float(1.0).sub(max(puddle, max(damp, film).mul(0.8))));

  // Relief: a gentle swell & sag of the paving, shallow ruts & ripples, crack grooves, raised patches with their tar
  // seals, tar-snake beads, pothole bowls and the manhole covers' frames, patterns, seams & pick holes via bumpNormal
  // (steps ramp over >= 2 px so no edge sparkles), and the slopes of the stones (a film of water partly fills them).
  // Flattens to mirror-smooth inside standing rainwater puddles so SSR reflections stay crisp!
  mat.normalNode = Fn(() => {
    const wx = positionWorld.x;
    const wz = positionWorld.z;
    const px = float(pixelSize).toVar();
    const coarseFade = smoothstep(0.12, 0.035, px).toVar();
    const ramp = max(float(0.012), px.mul(2.0));

    const swell = fadedDetail(px.lessThan(1.2), 0.0, () =>
      tableNoiseFine(vec2(wx.mul(0.55), wz.mul(0.55)).add(23.0)).x.sub(0.5).mul(0.02).mul(smoothstep(1.2, 0.5, px)))
      .add(fadedDetail(px.lessThan(0.4), 0.0, () =>
        tableNoiseFine(vec2(wx.mul(1.9), wz.mul(1.9))).y.sub(0.5).mul(0.005).mul(smoothstep(0.4, 0.15, px))));
    const ripples = fadedDetail(px.lessThan(0.3), 0.0, () =>
      tableNoiseFine(vec2(wx.mul(3.6), wz.mul(3.6)).add(61.0)).z.sub(0.5).mul(0.004).mul(smoothstep(0.3, 0.1, px)));
    const snakeBead = tarSnake.mul(0.0018);
    const crackGroove = crack.mul(0.003).mul(smoothstep(0.03, 0.006, px));
    const patchStep = smoothstep(ramp, ramp.negate(), patchDist).mul(hasPatch).mul(0.004);
    const sealBead = float(1.0).sub(smoothstep(0.0, max(float(0.03), ramp), abs(patchDist))).mul(hasPatch).mul(0.0015);
    const bowl = pothole.mul(0.03);
    // The cover sits a few millimetres below the asphalt in its frame
    const manholeRelief = manhole.z.sub(0.004).mul(coarseFade);

    const height = swell.add(ripples).add(snakeBead)
      .sub(crackGroove).add(patchStep).add(sealBead).sub(bowl);
    const dryland = float(1.0).sub(puddle);
    return slopedNormal(bumpNormal(mix(height, manholeRelief, isManhole).mul(dryland)),
      stones.xy.mul(exposure).mul(float(1.0).sub(max(film.mul(0.78), damp.mul(0.95)))).mul(float(1.0).sub(isManhole)).mul(dryland));
  })();

  mat.emissiveNode = Fn(() => {
    const wx = positionWorld.x;
    const wz = positionWorld.z;

    const roadFresnel = pow(clamp(float(1.0).sub(abs(viewDir.y)), 0.0, 1.0), 2.3);

    const skyMirror = mix(cityUniforms.uSkyHorizonColor, cityUniforms.uSkyTopColor, 0.40).mul(0.10).toVar();

    // Neon tint only within reach of Times Square
    const tsDist = clamp(float(1.0).sub(length(vec2(wx.add(212.0), wz.add(45.0))).div(145.0)), 0.0, 1.0).toVar();
    const reflectCol = vec3(skyMirror).toVar();
    If(tsDist.greaterThan(0.0), () => {
      const neonPatch = tableNoise(vec2(wx.mul(0.15), wz.mul(0.15))).x;
      const neonCol = mix(color(0xff2a85), color(0x2ad4ff), neonPatch).mul(0.32);
      reflectCol.assign(mix(skyMirror, neonCol, tsDist.mul(0.65)));
    });

    return reflectCol.mul(max(puddle, film.mul(0.35))).mul(roadFresnel).mul(cityUniforms.uInteriorGlow).mul(0.07);
  })();

  return mat;
}

/**
 * Road markings built from the road network (js/road-paint.js): vertex-coloured strips whose `paint` attribute
 * holds (metres along the strip, pattern period, duty cycle) and `side` the offset from the strip's centre line.
 * Strips thinner than ~1.5 px are widened on screen and faded to match (phone-wire AA) and dashes are box-filtered,
 * so distant markings fade out smoothly instead of breaking up and flickering. Worn, and dark & glossy in puddles.
 */
let _roadPaintMaterial = null;

function createRoadPaintMaterial() {
  if (_roadPaintMaterial) return _roadPaintMaterial;
  const mat = new THREE.MeshStandardNodeMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    metalness: 0.0
  });

  const paint = attribute('paint', 'vec3');
  const side = attribute('side', 'vec2');
  const sideOffset = vec3(side.x, 0.0, side.y);

  // How much to widen the strip so it is at least 1.5 px wide on screen (1 when it already is)
  const widen = Fn(() => {
    const toClip = (p) => cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(p, 1.0)));
    const edge = toClip(positionGeometry).toVar();
    const centre = toClip(positionGeometry.sub(sideOffset)).toVar();
    const halfWidthPx = length(edge.xy.div(edge.w).sub(centre.xy.div(centre.w)).mul(screenSize).mul(0.5));
    const inFront = step(0.05, min(edge.w, centre.w));
    return clamp(float(0.75).div(max(halfWidthPx, 0.001)), 1.0, 16.0).mul(inFront).max(1.0);
  })();
  mat.positionNode = positionGeometry.add(sideOffset.mul(widen.sub(1.0)));

  // Exact box filter of the dashes (on for `duty` of each period) over the pixel footprint
  const t = paint.x.div(paint.y);
  const footprint = max(fwidth(t), 0.0001);
  const duty = paint.z;
  const onSoFar = (x) => floor(x).mul(duty).add(clamp(fract(x).sub(float(1.0).sub(duty).mul(0.5)), 0.0, duty));
  const dashes = onSoFar(t.add(footprint.mul(0.5))).sub(onSoFar(t.sub(footprint.mul(0.5)))).div(footprint);

  const xz = positionWorld.xz;
  const camDist = length(positionWorld.sub(cameraPosition));
  const detail = smoothstep(70.0, 15.0, camDist);
  const distFade = smoothstep(1650.0, 1300.0, camDist);
  const wear = Fn(() => {
    const w = float(0.5).toVar();
    If(detail.greaterThan(0.001), () => {
      w.assign(mix(float(0.5), noise2D(xz.mul(0.8)).mul(0.6).add(noise2D(xz.mul(2.3)).mul(0.4)), detail));
    });
    return w;
  })();

  // Standing-water puddle mask is zero when uRoadWetness <= 0.1 (e.g. midday); evaluate once and share across channels
  const puddle = Fn(() => {
    const p = float(0.0).toVar();
    If(cityUniforms.uRoadWetness.greaterThan(0.1), () => {
      p.assign(roadWetMasks(roadPuddleField(positionWorld.x, positionWorld.z)).y);
    });
    return p;
  })();
  const film = wetFilm();
  // Water over it mirrors the street instead, as on the asphalt around it: that much of the road shows through
  const mirrored = waterMirror().mul(max(puddle, film.mul(0.7)));
  mat.opacityNode = dashes.mul(varying(float(1.0).div(widen))).mul(smoothstep(0.1, 0.6, wear).mul(0.4).add(0.55)).mul(distFade)
    .mul(float(1.0).sub(mirrored));
  mat.colorNode = vec3(mix(float(1.0), float(0.72), puddle).mul(mix(float(1.0), float(0.8), film)));
  mat.roughnessNode = mix(mix(float(0.62), float(0.42), film), float(0.2), puddle);

  _roadPaintMaterial = mat;
  return mat;
}

/**
 * What the traffic leaves on each lane (js/road-paint.js), darkening the asphalt under it: the band of oil & soot down
 * its middle, growing towards the stop line where the queues drip, two fainter tracks of tyre rubber either side, and now
 * and then the skid marks of a hard stop. `side` is the offset from the lane's middle, `paint` holds the metres along it,
 * its whole length & a whole number of its own (0 .. 255).
 */
let _laneWearMaterial = null;

function createLaneWearMaterial() {
  if (_laneWearMaterial) return _laneWearMaterial;
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0x050505, transparent: true, depthWrite: false });
  mat.opacityNode = Fn(() => {
    const paint = attribute('paint', 'vec3');
    const side = attribute('side', 'vec2');
    const xz = positionWorld.xz;
    const px = length(fwidth(xz)).toVar();
    const across = side.x.add(side.y).toVar(); // streets run along x or z, so one of them is (nearly) 0
    const offset = length(side).toVar();
    const toStop = paint.y.sub(paint.x).toVar();
    const queue = smoothstep(45.0, 4.0, toStop).toVar();
    // Streaks along the lane & patches where it is stronger
    const streaks = tableNoise(vec2(across.mul(5.0).add(floor(xz.x.add(xz.y).mul(0.002))), paint.x.mul(0.12))).toVar();
    const patches = tableNoise(xz.mul(0.09).add(17.0)).toVar();
    const oil = smoothstep(0.75, 0.1, offset.add(streaks.x.sub(0.5).mul(0.35))).mul(queue.mul(0.22).add(0.2)).mul(patches.x.mul(0.8).add(0.6));
    const track = smoothstep(0.42, 0.08, abs(offset.sub(0.82)).add(streaks.y.sub(0.5).mul(0.2)));
    const rubber = track.mul(streaks.z.mul(0.1).add(0.05));
    // Skids start at random before the stop line; one lane in five or so
    const skid = Fn(() => {
      const out = float(0.0).toVar();
      If(toStop.lessThan(24.0).and(px.lessThan(0.3)), () => {
        const lane = tableCell(vec2(floor(paint.z.add(0.5)), 7.0)).toVar();
        const drift = lane.y.sub(0.5).mul(0.6).add(toStop.mul(lane.z.sub(0.5)).mul(0.03));
        const tyre = abs(abs(across.sub(drift)).sub(0.76));
        const start = lane.w.mul(12.0).add(9.0);
        out.assign(smoothstep(px.add(0.11), float(0.08).sub(px.mul(0.5)), tyre).mul(smoothstep(start, start.sub(5.0), toStop))
          .mul(smoothstep(2.5, 5.0, toStop)).mul(step(0.72, lane.x)).mul(streaks.w.mul(0.3).add(0.2)));
      });
      return out;
    })();
    const edge = smoothstep(1.6, 1.3, offset).mul(smoothstep(0.0, 4.0, min(paint.x, toStop)));
    return oil.add(rubber).add(skid).mul(edge).mul(float(1.0).sub(waterMirror().mul(wetFilm()))).mul(smoothstep(300.0, 120.0, length(positionWorld.sub(cameraPosition))));
  })();
  _laneWearMaterial = mat;
  return mat;
}

/**
 * NYC Concrete Sidewalk Flags: 5 ft squares with filter-width anti-aliased 6 mm tooled joints (rounded `bumpNormal`
 * grooves, trowelled margins & joint grime), each flag its own pour of worn concrete (getConcreteTexture: sand, stones,
 * air holes & broom strokes along one of its sides) & tone, paler replaced stretches, slightly heaved flags, cracked
 * ones, trodden chewing gum, spills, weathering stains & Post-Rain Damp Patches
 * that follow cityUniforms.uRoadWetness like the roadway (better drained: fewer, smaller pools)
 * (Ported from SidewalkGenerator.js)
 */
function createSidewalkMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.0,
    roughness: 0.88
  });

  const cConcreteA = color(0xa9a398);
  const cConcreteB = color(0x8b877f);
  const cDirt = color(0x3d382f);
  const cGumOld = color(0x77756f);
  const cGumNew = color(0x34332f);

  // The noise behind every channel below, each lookup four independent layers. Damp patches & pools: own field, drains
  // better than the roadway
  const wide = tableNoise(positionWorld.xz.mul(0.14).add(vec2(7.4, -13.1))).toVar();
  const broad = tableNoise(positionWorld.xz.mul(0.43)).toVar();
  const hand = tableNoise(positionWorld.xz.mul(2.9)).toVar();
  const fingers = tableNoise(positionWorld.xz.mul(7.1).add(3.7)).toVar();
  const swField = wide.x.mul(0.65).add(broad.w.mul(0.35));
  const swWet = roadWetMasks(swField.add(fingers.w.sub(0.5).mul(0.03)), 0.06);
  const swPuddle = swWet.y.mul(smoothstep(0.5, 0.9, normalWorldGeometry.y));
  const swFresnel = waterMirror();
  const pixelSize = length(fwidth(positionWorld.xz));

  // 5 ft (1.524 m) flags poured in place: the flag, where in it (-0.5 .. 0.5) and how far to its tooled joints (m)
  const FLAG = 1.524;
  const wxz = positionWorld.xz;
  const flagCoord = wxz.div(FLAG);
  const flagId = floor(flagCoord);
  const flagA = tableCell(flagId).toVar(), flagB = tableCell(flagId.add(vec2(91.0, 47.0))).toVar();
  const flagHash = flagA.x;
  const flagLocal = fract(flagCoord).sub(0.5);
  const edgeDist = float(0.5).sub(max(abs(flagLocal.x), abs(flagLocal.y))).mul(FLAG);
  // One stretch of flags in eight or so is a newer, paler replacement (utilities dig up a few at a time) that hasn't
  // collected the grime & gum of its neighbours yet
  const stretch = tableCell(floor(flagCoord.div(vec2(2.0, 3.0))).add(vec2(33.0, 173.0)));
  const replaced = step(0.8, stretch.x).mul(step(0.25, flagHash));
  // 6 mm tooled joints filled with dirt, the grime that collects either side of them and the smooth trowelled margin the
  // jointing tool leaves beyond that (filter-width anti-aliased: each settles to its mean once below a pixel)
  const gridBand = (halfWidth) => max(gridLine(positionWorld.x, FLAG, halfWidth), gridLine(positionWorld.z, FLAG, halfWidth));
  const joints = gridBand(0.003);
  const jointGrime = gridBand(0.018);
  const tooledBand = gridBand(0.045).sub(jointGrime).max(0.0);

  // Flattened chewing gum: a dark fresh blob here and there, grey ghosts of older ones, thickest on busy stretches.
  // Only traced where blobs can show, and only the cells that have one
  const gumCell = 0.32;
  const gumCoord = wxz.div(gumCell);
  const gumId = floor(gumCoord);
  const gum = Fn(() => {
    const px = float(pixelSize).toVar();
    const notReplaced = float(1.0).sub(replaced.mul(0.8)).toVar();
    const coord = vec2(gumCoord).toVar();
    const id = vec2(gumId).toVar();
    return fadedDetail(px.lessThan(0.04), 0.0, () => {
      const gumDensity = smoothstep(0.3, 0.8, wide.y).mul(0.5).add(0.16).mul(notReplaced);
      const ga = tableCell(id.add(vec2(7.0, 131.0))).toVar();
      return fadedDetail(ga.x.greaterThanEqual(float(1.0).sub(gumDensity)), 0.0, () => {
        const gumCentre = ga.yz.mul(0.6).add(0.2);
        const gumRadius = ga.w.mul(ga.w).mul(0.014).add(0.007);
        const gumWobble = noise2D(coord.mul(9.0)).sub(0.5).mul(0.35).add(1.0);
        const gumDist = length(fract(coord).sub(gumCentre)).mul(gumCell).mul(gumWobble);
        const gumAA = max(px, 0.001);
        return smoothstep(gumRadius.add(gumAA), gumRadius.sub(gumAA.mul(0.5)), gumDist).mul(smoothstep(0.04, 0.015, px));
      });
    });
  })();
  const gumAge = tableCell(gumId.add(vec2(19.0, 71.0))).x;

  // One flag in six has cracked: a stretch of the crack texture of its own, its lines thinning out along the way
  const crackMap = texture(getCrackTexture(), wxz.div(CRACK_TILE).add(flagB.zw)).grad(wxz.dFdx().div(CRACK_TILE), wxz.dFdy().div(CRACK_TILE)).toVar();
  const hasCrack = step(0.83, flagA.w).mul(float(1.0).sub(replaced));
  const crack = crackCover(crackMap.y.mul(CRACK_RANGE), crackMap.w.mul(0.006).add(flagB.x.mul(0.002)).sub(0.0022).min(0.0025), pixelSize)
    .mul(hasCrack);

  // Its concrete: every flag has its own piece of the tile, broomed along either of its sides
  const concreteTile = Fn(() => {
    const across = step(0.5, flagB.y).toVar();
    const turned = (v) => mix(v, v.yx, across).div(CONCRETE_TILE);
    const t = groundTile(texture(getConcreteTexture(), turned(flagLocal.mul(FLAG)).add(flagA.yz)).grad(turned(wxz.dFdx()), turned(wxz.dFdy()))).toVar();
    return vec4(mix(t.xy, t.yx, across), t.zw);
  })();
  // Spills & drips: a few dark, ragged blots, a little paler in the middle, one 1.9 m cell in three
  const spill = Fn(() => {
    const cell = floor(wxz.div(1.9)).toVar();
    const s = tableCell(cell.add(vec2(151.0, 29.0))).toVar();
    return fadedDetail(s.x.greaterThanEqual(0.68), 0.0, () => {
      const d = length(wxz.sub(cell.add(s.yz.mul(0.6).add(0.2)).mul(1.9))).mul(fingers.w.sub(0.5).mul(0.9).add(hand.w.sub(0.5).mul(0.8)).add(1.0));
      const radius = s.w.mul(s.w).mul(0.3).add(0.05);
      return smoothstep(radius.mul(1.1), radius.mul(0.8), d).mul(smoothstep(0.0, radius, d).mul(0.25).add(0.75)).mul(fract(s.x.mul(9.7)).mul(0.7).add(0.3));
    });
  })().mul(float(1.0).sub(replaced.mul(0.7)));

  mat.colorNode = Fn(() => {
    const px = float(pixelSize).toVar();
    const camDist = length(positionWorld.sub(cameraPosition)).toVar();
    const detail = smoothstep(190.0, 16.0, camDist).toVar();

    // Pour-to-pour tone, broad traffic-worn & weathered stains, cloudy trowel & curing mottling a hand or two across, and
    // the sand & stones of the concrete
    const stain = smoothstep(0.45, 0.85, broad.y.mul(0.6).add(hand.x.mul(0.25)).add(fingers.z.mul(0.15))).mul(mix(float(0.24), float(0.06), replaced));
    const mottle = hand.y.mul(0.6).add(fingers.y.mul(0.4)).sub(0.5).mul(0.1).mul(smoothstep(0.15, 0.05, px));
    const flagTone = flagHash.sub(0.5).mul(0.18).add(1.0).mul(mix(float(1.0), float(1.07), replaced));
    // Dirt gathers towards the joints, unevenly
    const dirt = smoothstep(0.3, 0.0, edgeDist.add(hand.z.mul(0.28))).mul(0.16).add(jointGrime.mul(fingers.x.mul(0.35).add(0.1))).mul(mix(float(1.0), float(0.4), replaced));
    const concrete = mix(cConcreteB, cConcreteA, broad.x.mul(0.6).add(flagB.x.mul(0.4)))
      .mul(flagTone)
      .mul(float(1.0).sub(stain))
      .mul(mottle.add(1.0))
      .mul(concreteTile.z.sub(0.5).mul(mix(float(1.15), float(0.6), replaced)).add(1.0))
      .mul(tooledBand.mul(0.06).add(1.0))
      .mul(float(1.0).sub(spill.mul(0.28)));

    const withGum = mix(mix(concrete, cDirt, dirt), mix(cGumNew, cGumOld, gumAge), gum.mul(mix(float(0.9), float(0.45), gumAge)));
    const withJoints = mix(withGum, cDirt, max(joints.mul(0.75).mul(detail), crack.mul(0.8)));

    // Post-rain damp patches, pools & the overall wet film darken the flags
    return withJoints
      .mul(min(mix(float(1.0), float(0.62), max(swWet.x, swPuddle)), mix(float(1.0), float(0.62), swWet.z)));
  })();

  mat.roughnessNode = Fn(() => {
    const dry = widenedRoughness(float(0.88).sub(flagHash.mul(0.06)).sub(tooledBand.mul(0.1)), concreteTile.w).sub(gum.mul(0.25)).sub(spill.mul(0.12));
    const wetRough = mix(dry, float(0.45), max(swWet.z, swWet.x.mul(0.7)));
    return mix(wetRough, float(0.2), swPuddle);
  })();

  // Water's Fresnel (F0 = 0.02) on pools & the wet film, as for the roadway
  mat.metalnessNode = clamp(swFresnel.mul(1.6), 0.0, 0.85).mul(max(swPuddle, swWet.z.mul(0.65)));

  // 6 mm tooled joint grooves with rounded edges, flags heaved a little out of true by tree roots & frost, hairline
  // cracks, gum blobs and a faint unevenness via bumpNormal, and the slopes of the concrete's own texture. Edges ramp over >= 2 px so nothing sparkles along the joints.
  mat.normalNode = Fn(() => {
    const px = float(pixelSize).toVar();
    const camDist = length(positionWorld.sub(cameraPosition)).toVar();
    const detail = smoothstep(140.0, 14.0, camDist);
    const rampPx = px.mul(2.0);

    const groove = float(1.0).sub(smoothstep(0.003, max(float(0.012), rampPx), edgeDist)).mul(0.006).mul(smoothstep(0.02, 0.006, px));
    const tiltAngle = flagB.x.mul(Math.PI * 2.0);
    const tiltSlope = flagB.y.mul(0.012).mul(float(1.0).sub(replaced));
    const tilt = dot(flagLocal, vec2(cos(tiltAngle), sin(tiltAngle))).mul(FLAG).mul(tiltSlope)
      .mul(smoothstep(0.0, max(float(0.06), px.mul(3.0)), edgeDist));
    // The whole relief fades out with distance, so its grain is skipped beyond that
    const grain = fadedDetail(camDist.lessThan(140.0), 0.0, () => tableNoiseFine(positionWorld.xz.mul(4.5)).x.sub(0.5).mul(0.003));
    const height = grain.add(tilt).sub(groove).sub(crack.mul(0.0015)).add(gum.mul(0.0008))
      .mul(detail).mul(float(1.0).sub(swPuddle));
    return slopedNormal(bumpNormal(height), concreteTile.xy.mul(mix(float(1.0), float(0.7), replaced)).mul(max(gum, joints).oneMinus())
      .mul(float(1.0).sub(swPuddle)).mul(float(1.0).sub(max(swWet.z.mul(0.78), swWet.x.mul(0.95)))).mul(smoothstep(0.5, 0.9, normalWorldGeometry.y)));
  })();

  return mat;
}

/**
 * NYC Dressed Granite Curbstone TSL Material: grey flamed granite, its light feldspar & dark mica crystals filtered like
 * a texture, in stones 1.5 m long that differ a little, the road side darkened by splashes & scuffed black by tyres.
 */
function createCurbMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.0,
    roughness: 0.72
  });

  mat.colorNode = Fn(() => {
    const wp = positionWorld;
    const topFace = smoothstep(0.5, 0.85, normalWorldGeometry.y).toVar();
    const q = mix(vec2(wp.x.add(wp.z), wp.y), wp.xz, topFace).toVar();
    const gx = vec2(q.dFdx()).toVar(), gy = vec2(q.dFdy()).toVar();
    // (skipped where a pixel covers so many of them that they have settled to their mean)
    const grainPx = min(length(gx), length(gy)).toVar();
    const crystals = (f) => fadedDetail(grainPx.lessThan(3 / f), vec4(0.5), () =>
      mix(vec4(0.5), tableNoiseFiltered(q.mul(f), gx.mul(f), gy.mul(f)), smoothstep(3 / f, 1.5 / f, grainPx)));
    const coarse = crystals(75.0).toVar(), fine = crystals(190.0).toVar();
    // Pale crystals, black specks between them
    const speckle = coarse.x.sub(0.5).mul(0.5).add(fine.x.sub(0.5).mul(0.45)).sub(smoothstep(0.7, 0.9, coarse.y).sub(0.05).mul(0.35));
    const weather = tableNoise(wp.xz.mul(0.7)).toVar();
    const stoneId = tableCell(floor(wp.xz.div(1.5))).x.sub(0.5);
    const stone = color(0x7d7c79).mul(speckle.add(stoneId.mul(0.2)).add(weather.x.sub(0.5).mul(0.24)).add(1.0));

    const joints = max(gridLine(wp.x, 1.5, 0.005), gridLine(wp.z, 1.5, 0.005));
    const scuffs = smoothstep(0.55, 0.8, tableNoise(vec2(q.x.mul(0.9), wp.y.mul(14.0))).z).mul(0.45).mul(topFace.oneMinus());
    return mix(stone.mul(0.7), stone, topFace).mul(scuffs.oneMinus()).mul(joints.mul(0.45).oneMinus()).mul(mix(float(1.0), float(0.65), wetFilm())); // rain-darkened, like the roadway
  })();

  mat.roughnessNode = mix(float(0.72), float(0.42), wetFilm());
  mat.metalnessNode = waterMirror().mul(wetFilm()).mul(smoothstep(0.5, 0.85, normalWorldGeometry.y)).mul(0.6);

  mat.normalNode = Fn(() => {
    const px = length(fwidth(positionWorld));
    return bumpNormal(fadedDetail(px.lessThan(0.05), 0.0, () =>
      tableNoiseFine(positionWorld.xz.mul(11.0)).x.sub(0.5).mul(0.0022).mul(smoothstep(0.05, 0.01, px))));
  })();

  return mat;
}

/**
 * Tileable wind-wave texture shared by every water surface, synthesised once on the CPU: a random-phase directional
 * wind-sea spectrum (k^-4 saturation range above a spectral peak, cos² spreading) inverse-FFT'd to height & slopes.
 * RGBA half-float: R,G = slope (dh/du, dh/dv in tile units, unit RMS), B = squared slope, A = height (unit RMS).
 * The box-filtered mip chain is averaged in float, so trilinear / anisotropic sampling returns the mean slope AND the
 * mean squared slope over each pixel footprint: their difference is the slope variance of waves too small to resolve,
 * which createWaterMaterial turns into GGX roughness (LEAN mapping) instead of letting them shimmer.
 */
let _waterWaveTexture = null;

// In-place 2D inverse FFT (unnormalised, n = power of two) on separate real / imaginary arrays
function fft2DInverse(re, im, n) {
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const fft1D = () => {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = ar[i]; ar[i] = ar[j]; ar[j] = t;
        t = ai[i]; ai[i] = ai[j]; ai[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const wr = Math.cos((2 * Math.PI) / len);
      const wi = Math.sin((2 * Math.PI) / len);
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k;
          const b = a + half;
          const tr = ar[b] * cr - ai[b] * ci;
          const ti = ar[b] * ci + ai[b] * cr;
          ar[b] = ar[a] - tr; ai[b] = ai[a] - ti;
          ar[a] += tr; ai[a] += ti;
          const nr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = nr;
        }
      }
    }
  };
  for (let pass = 0; pass < 2; pass++) { // rows, then columns
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) { const idx = pass === 0 ? r * n + c : c * n + r; ar[c] = re[idx]; ai[c] = im[idx]; }
      fft1D();
      for (let c = 0; c < n; c++) { const idx = pass === 0 ? r * n + c : c * n + r; re[idx] = ar[c]; im[idx] = ai[c]; }
    }
  }
}

function getWaterWaveTexture() {
  if (_waterWaveTexture) return _waterWaveTexture;
  const N = 256;
  const size = N * N;
  const rand = mulberry32(0x2f6b9d1);
  const gRe = new Float64Array(size);
  const gIm = new Float64Array(size);
  for (let i = 0; i < size; i++) { // complex Gaussian white noise (Box-Muller)
    const r = Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-9)));
    const a = 2 * Math.PI * rand();
    gRe[i] = r * Math.cos(a);
    gIm[i] = r * Math.sin(a);
  }

  const sRe = new Float64Array(size); // slope field packed as dh/du + i dh/dv
  const sIm = new Float64Array(size);
  const hRe = new Float64Array(size); // height field
  const hIm = new Float64Array(size);
  const kPeak = 5.0; // spectral peak (cycles per tile)
  const kCut = 56.0; // soft high cut, well inside Nyquist so slopes stay resolved at mip 0
  const windU = Math.cos(0.3);
  const windV = Math.sin(0.3);
  for (let y = 0; y < N; y++) {
    const ky = y < N / 2 ? y : y - N;
    for (let x = 0; x < N; x++) {
      const kx = x < N / 2 ? x : x - N;
      const k = Math.hypot(kx, ky);
      if (k < 1 || k > N / 2 - 2) continue;
      const c = (kx * windU + ky * windV) / k;
      const spread = 0.22 + c * c; // mostly along the wind axis, with some cross-sea
      const amp = Math.sqrt(spread * Math.exp(-1.25 * (kPeak / k) ** 2 - (k / kCut) ** 2)) / (k * k);
      const i = y * N + x;
      const m = ((N - y) % N) * N + ((N - x) % N); // index of -k: H(-k) = conj(H(k)) keeps both fields real
      const aRe = (gRe[i] + gRe[m]) * amp;
      const aIm = (gIm[i] - gIm[m]) * amp;
      hRe[i] = aRe;
      hIm[i] = aIm;
      sRe[i] = -kx * aIm - ky * aRe; // FFT⁻¹(i·kx·H − ky·H) = dh/du + i·dh/dv (up to 2π, normalised below)
      sIm[i] = kx * aRe - ky * aIm;
    }
  }
  fft2DInverse(sRe, sIm, N);
  fft2DInverse(hRe, hIm, N);

  let s2 = 0;
  let h2 = 0;
  for (let i = 0; i < size; i++) {
    s2 += sRe[i] * sRe[i] + sIm[i] * sIm[i];
    h2 += hRe[i] * hRe[i];
  }
  const sNorm = 1 / Math.sqrt(s2 / size);
  const hNorm = 1 / Math.sqrt(h2 / size);

  let w = N;
  let level = new Float32Array(size * 4);
  for (let i = 0; i < size; i++) {
    const sx = sRe[i] * sNorm;
    const sy = sIm[i] * sNorm;
    level[i * 4] = sx;
    level[i * 4 + 1] = sy;
    level[i * 4 + 2] = sx * sx + sy * sy;
    level[i * 4 + 3] = hRe[i] * hNorm;
  }
  const toHalf = THREE.DataUtils.toHalfFloat;
  const mipmaps = [];
  for (;;) {
    const data = new Uint16Array(level.length);
    for (let i = 0; i < level.length; i++) data[i] = toHalf(level[i]);
    mipmaps.push({ data, width: w, height: w });
    if (w === 1) break;
    const h = w >> 1;
    const next = new Float32Array(h * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < h; x++) {
        for (let c = 0; c < 4; c++) {
          const a = (2 * y * w + 2 * x) * 4 + c;
          next[(y * h + x) * 4 + c] = 0.25 * (level[a] + level[a + 4] + level[a + w * 4] + level[a + w * 4 + 4]);
        }
      }
    }
    level = next;
    w = h;
  }

  const tex = new THREE.DataTexture(mipmaps[0].data, N, N, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mipmaps = mipmaps;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = false;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  _waterWaveTexture = tex;
  return tex;
}

/**
 * Hudson River, East River, Upper Bay & Central Park Lakes: Physically Based Estuary Water TSL Material
 * - Wave normals (normalNode) from 4 rotated, scaled & drifting samples of the LEAN wave texture whose energy follows
 *   slowly drifting wind patches; the slope variance below each pixel footprint (plus always-unresolved capillary
 *   ripples) becomes GGX roughness, so crisp chop near the piers turns into a soft glitter path towards the horizon
 *   and from the air, without shimmer or visible tiling.
 * - Murky, sediment-laden green-grey body colour lit as a diffuse volume. Metalness carries the water's Fresnel
 *   (F0 = 0.02): it hands the transmitted share to the body colour and weights the pipeline's SSR, so reflections come
 *   only from the sky IBL, the sun's GGX specular and SSR (no painted-in glint).
 * - Night: the lit skyline & far shores sit beyond SSR's reach, so an analytic city (lots, lit windows, storefronts &
 *   riverside lamps on Manhattan's shoreline, the NJ / Queens / Brooklyn waterfronts & Central Park's rim) is reflected
 *   through the same wave normals & Fresnel, blurred by the unresolved slopes into the familiar vertical light streaks.
 * - Park lakes, the Reservoir & fountains (well above the harbour) get finer, calmer ripples and a greener, duller body.
 */
function createWaterMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({
    metalness: 0.0,
    roughness: 0.25
  });

  const waveTex = getWaterWaveTexture();
  const harbourY = ISLAND_BOUNDS ? ISLAND_BOUNDS.waterLevel : -2.2;
  // Central Park's lakes, some of them lower than the harbour is drawn, and every pool above it
  const lakes = CENTRAL_PARK_BOUNDS, at = positionWorld;
  const inPark = step(lakes.minX, at.x).mul(step(at.x, lakes.maxX)).mul(step(lakes.minZ, at.z)).mul(step(at.z, lakes.maxZ));
  const pond = max(smoothstep(harbourY + 1.0, harbourY + 2.0, at.y), inPark);

  // [tile size (m), rotation (rad), RMS slope]: incommensurate scales & angles so no pattern repeats
  const LAYERS = [
    [61.0, 0.0, 0.052],
    [23.3, 1.93, 0.06],
    [8.7, 4.07, 0.064],
    [3.3, 2.71, 0.064]
  ];

  // vec4(mean slope x, mean slope z, unresolved slope variance, crest height)
  const waves = Fn(() => {
    const p = positionWorld.xz;
    const t = time;
    const q = p.mul(mix(float(1.0), float(2.6), pond)); // sheltered ponds: finer ripples

    // Wind patches drifting with the breeze: large-scale wave energy that reads from the air and hides tiling
    const gustA = noise2D(p.mul(0.0047).add(vec2(t.mul(0.011), t.mul(-0.007))));
    const gustB = noise2D(p.mul(0.0135).add(vec2(t.mul(-0.009), t.mul(0.013))).add(31.7));
    const gust = smoothstep(0.18, 0.82, gustA.mul(0.62).add(gustB.mul(0.38)));
    const energy = mix(float(0.45), float(1.3), gust).mul(mix(float(1.0), float(0.42), pond)).toVar();

    const slope = vec2(0.0, 0.0).toVar();
    const variance = energy.mul(energy).mul(0.0022).toVar(); // capillary ripples, always below a pixel
    const crest = float(0.0).toVar();
    for (const [L, rot, sigma] of LAYERS) {
      const c = Math.cos(rot);
      const s = Math.sin(rot);
      const speed = (0.8 * Math.sqrt(L / 9)) / L; // ~phase speed of the tile's dominant waves, in tiles per second
      const uv = vec2(q.x.mul(c).sub(q.y.mul(s)), q.x.mul(s).add(q.y.mul(c))).div(L)
        .add(vec2(Math.cos(0.3) * speed, Math.sin(0.3) * speed).mul(t));
      const smp = texture(waveTex, uv);
      const amp = energy.mul(sigma);
      slope.addAssign(vec2(smp.x.mul(c).add(smp.y.mul(s)), smp.y.mul(c).sub(smp.x.mul(s))).mul(amp));
      variance.addAssign(max(smp.z.sub(dot(smp.xy, smp.xy)), 0.0).mul(amp.mul(amp)));
      crest.addAssign(smp.w.mul(sigma));
    }
    return vec4(slope, variance, crest.mul(4.0));
  })();

  const slope = waves.xy;
  const variance = waves.z;
  // Fountain rims & other non-horizontal faces keep their own normal
  const flatTop = smoothstep(0.5, 0.9, normalWorldGeometry.y);
  const waterNormal = normalize(mix(normalWorldGeometry, vec3(slope.x.negate(), 1.0, slope.y.negate()), flatTop));
  mat.normalNode = cameraViewMatrix.transformDirection(waterNormal);

  // GGX alpha ≈ RMS slope of the unresolved waves (Beckmann m), roughness = sqrt(alpha); murkier ponds a touch duller
  mat.roughnessNode = clamp(pow(variance, 0.25).add(pond.mul(0.05)), 0.08, 0.65);

  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const fresnel = pow(float(1.0).sub(clamp(dot(waterNormal, viewDir), 0.0, 1.0)), 5.0).mul(0.98).add(0.02);
  mat.metalnessNode = clamp(fresnel.mul(1.6), 0.0, 0.9);

  // Sediment-laden estuary: deep blue-green grey ↔ silty olive grey; thin sunlit crests transmit a greener tint
  mat.colorNode = Fn(() => {
    const silt = noise2D(positionWorld.xz.mul(0.0031).add(7.3));
    const body = mix(color(0x162d2c), color(0x2e3f36), smoothstep(0.25, 0.85, silt));
    const lake = mix(color(0x24321f), color(0x33402a), silt);
    const crestTint = smoothstep(0.6, 2.4, waves.w).mul(0.35).add(1.0);
    return mix(body, lake, pond).mul(crestTint);
  })();

  // Night: the lit city seen along the reflected ray. Manhattan is a stack of boxes roughly inscribed in its shoreline;
  // across the rivers stand the NJ & Queens / Brooklyn waterfronts, and around the park lakes Central Park's rim.
  // Each is a row of lots with varied heights, lit windows, storefronts & riverside lamps, box-filtered by the unresolved
  // wave slopes (vertically) & the foreshortened lateral slopes (horizontally), so distant lights smear into streaks.
  // The boxes & shorelines come from the real geography (city-config.js): [minX, minZ, maxX, maxZ] slabs inscribed in
  // the island ~1.1 km apart, the NJ shore west of it & the Brooklyn / Queens shore east of it every 900 m of z

  const IB = ISLAND_BOUNDS;
  const MANHATTAN_BOXES = [];
  for (let z0 = IB.minZ; z0 < IB.maxZ - 1; z0 += 1140) {
    const z1 = Math.min(IB.maxZ, z0 + 1140);
    let x0 = -Infinity, x1 = Infinity;
    for (let z = z0; z <= z1 + 0.1; z += (z1 - z0) / 8) {
      const s = getIslandBoundsAtZ(z);
      x0 = Math.max(x0, s.westX + 40);
      x1 = Math.min(x1, s.eastX - 40);
    }
    if (x1 - x0 > 100) MANHATTAN_BOXES.push([Math.round(x0), Math.round(z0), Math.round(x1), Math.round(z1)]);
  }
  const crossings = (polys, z) => {
    const xs = [];
    for (const poly of polys) {
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a.z > z) !== (b.z > z)) xs.push(a.x + ((z - a.z) * (b.x - a.x)) / (b.z - a.z));
      }
    }
    return xs;
  };
  const westShore = [], eastShore = [];
  for (let z = IB.minZ - 900; z <= IB.maxZ + 900; z += 900) {
    const s = getIslandBoundsAtZ(Math.max(IB.minZ, Math.min(IB.maxZ, z)));
    const w = crossings([NJ_SHORELINE_POLYGON], z).filter((x) => x < s.westX - 150);
    const e = crossings(LONG_ISLAND_POLYGONS || [], z).filter((x) => x > s.eastX + 100);
    westShore.push([z, w.length ? Math.max(...w) : s.westX - 1300]);
    eastShore.push([z, e.length ? Math.min(...e) : s.eastX + 900]);
  }
  // A shoreline x(z) through its control points, linear from one to the next. Built as a balanced sum of independent
  // per-segment terms: a 17-deep chain of nested mix() nodes takes TSL's node build exponentially long (getNodeType
  // recurses unmemoized into every path) and stalls the page
  const shoreAt = (pts, z) => {
    let terms = [];
    for (let i = 1; i < pts.length; i++) {
      const [za, xa] = pts[i - 1];
      const [zb, xb] = pts[i];
      const t = clamp(z.sub(za).div(zb - za), 0.0, 1.0);
      const before = float(1.0).sub(step(zb, z));
      const inSeg = i === 1 ? before : i === pts.length - 1 ? step(za, z) : step(za, z).mul(before);
      terms.push(inSeg.mul(mix(float(xa), float(xb), t)));
    }
    while (terms.length > 1) {
      const next = [];
      for (let i = 0; i < terms.length; i += 2) next.push(i + 1 < terms.length ? terms[i].add(terms[i + 1]) : terms[i]);
      terms = next;
    }
    return terms[0];
  };
  const CPB = CENTRAL_PARK_BOUNDS;
  const zSt = (n) => streetZ(n);
  mat.emissiveNode = Fn(() => {
    const emit = vec3(0.0).toVar();
    const night = smoothstep(0.55, 1.35, cityUniforms.uInteriorGlow);
    // Uniform time-of-day gate: skips reflection vector, derivatives & skyline raycast completely in daytime presets
    If(night.greaterThan(0.0001), () => {
      const P = positionWorld.xz;
      // The analytic skyline only models the rivers along the detailed island: fade it out up the Hudson & Harlem River
      // and down the Upper Bay, where its shorelines no longer match the boroughs
      const region = smoothstep(IB.minZ - 400.0, IB.minZ - 100.0, P.y)
        .mul(float(1.0).sub(smoothstep(IB.maxZ + 200.0, IB.maxZ + 600.0, P.y)));
      const weight = night.mul(region);

      const R = reflect(viewDir.negate(), waterNormal);
      const horiz = max(length(R.xz), 0.001);
      const dir = R.xz.div(horiz).toVar();
      const tanEl = R.y.div(horiz).toVar();
      // Materialize derivatives in uniform control flow (.toVar() emits before the spatial region branch)
      const fwPSum = fwidth(P.x.add(P.y)).toVar();
      const fwDirSum = fwidth(dir.x.add(dir.y)).toVar();
      const fwTanEl = fwidth(tanEl).toVar();

      If(weight.greaterThan(0.0001), () => {
        const sgn = vec2(mix(float(-1.0), float(1.0), step(0.0, dir.x)), mix(float(-1.0), float(1.0), step(0.0, dir.y)));
        const inv = sgn.div(max(abs(dir), vec2(0.0001))).toVar();

        // Nearest Manhattan face entered from outside
        const tIsland = float(1e5).toVar();
        for (const [x0, z0, x1, z1] of MANHATTAN_BOXES) {
          const ta = vec2(x0, z0).sub(P).mul(inv);
          const tb = vec2(x1, z1).sub(P).mul(inv);
          const tn = max(min(ta.x, tb.x), min(ta.y, tb.y));
          const tf = min(max(ta.x, tb.x), max(ta.y, tb.y));
          tIsland.assign(min(tIsland, mix(float(1e5), tn, step(0.0, tn).mul(step(tn, tf)))));
        }
        // Across the rivers: the New Jersey waterfront to the west, Queens & Brooklyn to the east
        const xWest = shoreAt(westShore, P.y).toVar();
        const xEast = shoreAt(eastShore, P.y).toVar();
        const tShoreRaw = mix(xWest, xEast, step(0.0, dir.x)).sub(P.x).mul(inv.x).toVar();
        const tShore = mix(float(8000.0), clamp(tShoreRaw, 60.0, 8000.0), step(0.0, tShoreRaw)).toVar();
        const onIsland = step(tIsland, tShore);
        // Park lakes: the walls of buildings around Central Park's rectangle, seen from inside it
        const ca = vec2(CPB.minX, CPB.minZ).sub(P).mul(inv);
        const cb = vec2(CPB.maxX, CPB.maxZ).sub(P).mul(inv);
        const tPark = clamp(min(max(ca.x, cb.x), max(ca.y, cb.y)), 60.0, 4200.0);
        const lake = step(0.5, pond);

        const tHit = mix(min(tIsland, tShore), tPark, lake).toVar();
        const hit = P.add(dir.mul(tHit)).toVar();
        const hRefl = tHit.mul(tanEl); // height up the facades that this reflection sees
        const u = hit.x.add(hit.y); // runs along whichever face was hit

        // Skyline heights: Midtown (60th to 28th St) & the Financial District (south of Chambers St) stand tallest
        const midtown = smoothstep(zSt(80), zSt(60), hit.y).mul(float(1.0).sub(smoothstep(zSt(28), zSt(14), hit.y)));
        const manhattanS = mix(float(70.0), float(215.0), max(midtown, smoothstep(4400.0, 4950.0, hit.y)));
        // Across the rivers: the Jersey City towers (Newport to Exchange Place) & Long Island City (opposite 60th-26th St)
        const jerseyCity = smoothstep(3300.0, 3900.0, hit.y).mul(float(1.0).sub(smoothstep(6100.0, 6500.0, hit.y))).mul(step(hit.x, 0.0));
        const lic = smoothstep(zSt(62), zSt(57), hit.y).mul(float(1.0).sub(smoothstep(zSt(30), zSt(25), hit.y))).mul(step(0.0, hit.x));
        const S = mix(mix(mix(float(30.0), float(120.0), max(jerseyCity, lic)), manhattanS, onIsland), float(120.0), lake);
        const brightness = mix(mix(float(0.6), float(1.0), onIsland), float(0.8), lake);

        // Footprint on the facades (m): unresolved slopes tilt the reflection ±2σ, laterally foreshortened at grazing views
        const sigma2 = sqrt(variance).mul(2.0);
        const fwH = tHit.mul(fwTanEl).add(abs(tanEl).mul(fwPSum));
        const fwU = fwPSum.add(tHit.mul(fwDirSum));
        const sV = tHit.mul(sigma2).add(fwH).add(0.5).toVar();
        const sU = tHit.mul(sigma2).mul(max(viewDir.y, 0.05)).add(fwU).add(0.3).toVar();

        // Lots 24 m wide with heights 0.3–1.3× the district skyline (averaged once a footprint spans several lots)
        const lot = floor(u.div(24.0));
        const r1 = hash2D(vec2(lot, 5.1));
        const r2 = hash2D(vec2(lot, 9.7));
        const r3 = hash2D(vec2(lot, 13.3));
        const lotMix = smoothstep(5.0, 20.0, sU);
        const upper = mix(boxCoverage(hRefl, 4.5, S.mul(r1.mul(r1).add(0.3)), sV), boxCoverage(hRefl, 4.5, S.mul(0.63), sV), lotMix);
        const ground = boxCoverage(hRefl, 0.0, 4.5, sV);

        // Lit windows (3.2 m bays × 3.6 m floors), resolving to each lot's mean occupancy, then the street's
        const dens = mix(float(0.2), float(0.6), r2);
        const bayF = u.div(3.2);
        const floorF = hRefl.div(3.6);
        const litWin = step(hash2D(floor(vec2(bayF, floorF)).add(lot.mul(0.731))), dens);
        const pane = filteredPulse(fract(bayF), 0.16, 0.84, sU.div(3.2)).mul(filteredPulse(fract(floorF), 0.3, 0.88, sV.div(3.6)));
        const winDetail = float(1.0).sub(smoothstep(0.7, 1.8, max(sU.div(3.2), sV.div(3.6))));
        const windows = mix(mix(dens.mul(0.394), litWin.mul(pane), winDetail), float(0.4 * 0.394), lotMix);
        const tint = mix(mix(color(0xffc58a), color(0xdde6ff), step(0.62, r3)), color(0xf6d3aa), lotMix);
        const shopLit = mix(mix(float(0.1), float(1.0), step(0.35, r3)), float(0.7), lotMix);

        // Riverside promenade / highway lamps every 30 m, heads at ~8.5 m
        const lampDist = abs(fract(u.div(30.0)).sub(0.5)).mul(30.0);
        const lampU = mix(boxCoverage(lampDist, -0.45, 0.45, sU), float(0.9 / 30.0), smoothstep(5.0, 14.0, sU));
        const lamps = lampU.mul(boxCoverage(hRefl, 8.2, 8.8, sV)).mul(70.0);

        const city = tint.mul(windows.mul(upper).mul(0.95))
          .add(color(0xffcf9a).mul(ground.mul(shopLit).mul(0.4)))
          .add(color(0xffd9b0).mul(lamps));
        const treeline = mix(float(1.0), smoothstep(0.2, 0.42, tanEl), lake); // lake shores: only towers above the trees
        emit.assign(city.mul(brightness).mul(treeline).mul(fresnel).mul(weight));
      });
    });
    return emit;
  })();

  return mat;
}

// Grass is a canopy of blades that shadow each other, not a flat dielectric: at grazing angles a plain F0 = 0.04 /
// F90 = 1 Fresnel mirrors the sky and turns lawns teal, so weaken the specular and cap its grazing rise
function setupGrassSpecular() {
  specularColor.assign(vec3(0.025));
  specularColorBlended.assign(vec3(0.025));
  specularF90.assign(0.3);
}

// Blades of grass at world xz `p`, with its screen derivatives, in two crossed lattices of long narrow cells and tufts,
// filtered like a texture for the pixel. x: how much light a blade catches (0..1), y: height (0..1, settling to its
// mean), z: tufts, w: dry blades. Can go in a branch.
function grassBlades(p, gx, gy) {
  const lattice = (v, c, sn, fx, fy) => vec2(v.x.mul(c).sub(v.y.mul(sn)).mul(fx), v.x.mul(sn).add(v.y.mul(c)).mul(fy));
  const layer = (v, c, sn, fx, fy) => tableNoiseFiltered(lattice(v, c, sn, fx, fy), lattice(gx, c, sn, fx, fy), lattice(gy, c, sn, fx, fy)).toVar();
  const tuft = layer(p, 0.71, 0.7, 9.0, 7.0);
  // Tufts bend the blades out of their lattices & favour one direction or the other
  const bent = p.add(tuft.zw.sub(0.5).mul(0.035)).toVar();
  // Skipped where a pixel covers so many of them that they have settled to their mean
  const near = smoothstep(0.08, 0.04, min(length(gx), length(gy))).toVar();
  const blades = fadedDetail(near.greaterThan(0.0), vec2(0.5), () => {
    const a = layer(bent, 0.92, 0.39, 105.0, 15.0);
    const b = layer(bent, 0.47, 0.88, 90.0, 12.0);
    const lit = mix(a.x, b.y, smoothstep(0.35, 0.65, tuft.x)).mul(0.65).add(max(a.y, b.x).mul(0.35));
    return mix(vec2(0.5), vec2(lit, a.z), near);
  }).toVar();
  return vec4(blades.x.mul(0.7).add(tuft.x.mul(0.3)), blades.x.add(tuft.x.mul(0.6)), tuft.y, blades.y);
}

// The colour of grass with those blades (`turf`), over clover, sun-bleached & worn patches at the scale of metres. Meadows
// (`meadow` 0..1: the Great Lawn, Sheep Meadow) are mown in broad stripes, which lay the blades towards & away from the
// viewer; `foot` is the width of a pixel (m). Can go in a branch.
function grassColor(p, turf, meadow, foot) {
  const macro = tableNoise(p.mul(0.045)).toVar();
  const mid = tableNoise(p.mul(0.31).add(19.0)).toVar();
  const vigour = macro.x.mul(0.55).add(mid.x.mul(0.45)).toVar();
  const grass = mix(color(0x2c3a18), mix(color(0x4c6029), color(0x55692c), meadow), vigour.mul(0.7).add(turf.z.mul(0.3))).toVar();
  // Clover in cool dark patches, straw where the sun has bleached it, and thin turf showing the soil
  grass.assign(mix(grass, color(0x2f4a22), smoothstep(0.45, 0.85, mid.y).mul(0.45)));
  const straw = smoothstep(0.52, 0.8, macro.y.mul(0.6).add(mid.z.mul(0.4))).mul(0.55).add(smoothstep(0.72, 0.95, turf.w).mul(0.35));
  grass.assign(mix(grass, color(0x857b48), straw.mul(0.6)));
  const bare = smoothstep(0.6, 0.84, macro.z.mul(0.55).add(mid.w.mul(0.3)).add(turf.z.mul(0.15))).mul(mix(float(0.75), float(0.4), meadow));
  grass.assign(mix(grass, color(0x574a35), bare));
  const along = p.x.mul(0.94).add(p.y.mul(0.34)).div(5.0);
  grass.mulAssign(filteredPulse(fract(along), 0.0, 0.5, float(foot).div(5.0).max(0.12)).mul(0.1).sub(0.05).mul(meadow).add(1.0));
  // Deep between the blades it is dark
  return grass.mul(turf.x.mul(1.5).add(0.32));
}

/** The grass of the squares & waterfront parks, or a mown meadow: blades underfoot, a nap further off that never shimmers */
function createParkLawnMaterial(isMeadow = false) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0.0, roughness: 0.86 });
  const turf = Fn(() => {
    const p = positionWorld.xz;
    return grassBlades(p, vec2(p.dFdx()).toVar(), vec2(p.dFdy()).toVar());
  })().toVar();
  mat.colorNode = Fn(() => {
    const p = positionWorld.xz;
    return grassColor(p, turf, float(isMeadow ? 1.0 : 0.0), length(fwidth(p)));
  })();
  mat.normalNode = Fn(() => {
    const px = length(fwidth(positionWorld.xz));
    return bumpNormal(turf.y.mul(0.012).mul(smoothstep(0.05, 0.008, px)));
  })();
  mat.setupSpecular = setupGrassSpecular;
  return mat;
}

// Worn park asphalt of colour `base` at world xz `p` (derivatives gx & gy, `foot` their size): the grain of its stones over
// worn & stained patches, with cracks sealed or left open. Can go in a branch.
function parkAsphalt(base, p, gx, gy, foot) {
  const grain = tableNoiseFiltered(p.mul(38.0), gx.mul(38.0), gy.mul(38.0)).x.add(tableNoiseFiltered(p.mul(9.0), gx.mul(9.0), gy.mul(9.0)).y.mul(0.5)).sub(0.75);
  const broad = tableNoise(p.mul(0.13)).toVar(), mid = tableNoise(p.mul(0.9)).toVar();
  const wear = broad.x.sub(0.5).mul(0.24).add(mid.y.sub(0.5).mul(0.14));
  const stain = smoothstep(0.6, 0.8, broad.z.mul(0.6).add(mid.z.mul(0.4))).mul(0.2);
  const cracks = roadCracks(p, foot, smoothstep(0.5, 0.7, broad.w));
  return base.mul(wear.add(grain.mul(0.35)).add(1.0)).mul(stain.oneMinus())
    .mul(cracks.x.mul(0.6).oneMinus()).mul(cracks.y.mul(0.35).oneMinus());
}

/** The asphalt of park paths around `base` */
function createParkPathMaterial(base) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0.0, roughness: 0.88 });
  const cBase = uniform(new THREE.Color(base));
  mat.colorNode = Fn(() => {
    const p = positionWorld.xz;
    const gx = vec2(p.dFdx()).toVar(), gy = vec2(p.dFdy()).toVar();
    return parkAsphalt(cBase, p, gx, gy, abs(gx).add(abs(gy)).toVar());
  })();
  return mat;
}

/**
 * All of Central Park's ground on its terrain: grass, mown meadows and the woods' leaf litter, crossed by drives, paths &
 * bridle paths, with schist breaking through and paved terraces, playgrounds & courts. What lies where comes from
 * createParkGroundMaps (park-fields.js): signed distances in metres to the edge of each, clamped to ±range, at uv.
 */
function createParkGroundMaterial([mapA, mapB], range) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0.0, roughness: 0.87 });
  // Colour, and height for the relief
  const ground = Fn(() => {
    const p = positionWorld.xz.toVar();
    const gx = vec2(p.dFdx()).toVar(), gy = vec2(p.dFdy()).toVar();
    const foot = abs(gx).add(abs(gy)).toVar();
    const width = max(foot.x, foot.y).toVar();
    const near = smoothstep(0.05, 0.008, width).toVar();
    // Edges wander a little: grass creeps over the paving, litter over the grass
    const ragged = tableNoise(p.mul(2.3)).toVar();
    const a = texture(mapA, uv()).sub(0.5).mul(range * 2).toVar();
    const b = texture(mapB, uv()).sub(0.5).mul(range * 2).toVar();
    // (a pixel wider than the maps reach has the mipmaps blend what lies in it)
    const blur = min(width, range * 0.8).toVar();
    const cover = (d, soft, creep) => smoothstep(-0.5, 0.5, d.add(ragged.x.sub(0.5).mul(creep)).div(max(blur, soft))).toVar();
    const road = cover(a.x, 0.04, 0.05), path = cover(a.y, 0.04, 0.12), dirt = cover(a.z, 0.5, 0.7), rock = cover(a.w, 0.12, 0.9);
    const plaza = cover(b.x, 0.04, 0.0), meadow = cover(b.y, 1.2, 0.8), wood = cover(b.z, 1.5, 2.5), court = cover(b.w, 0.05, 0.0);
    const asphalt = max(road, path).toVar();
    const paved = max(asphalt, max(plaza, court)).toVar();

    const col = vec3(0.0).toVar(), relief = float(0.0).toVar();
    If(paved.lessThan(0.999), () => {
      const turf = grassBlades(p, gx, gy).toVar();
      col.assign(grassColor(p, turf, meadow, width));
      relief.assign(turf.y.mul(0.012).mul(near));
      If(wood.greaterThan(0.001), () => {
        // Leaf litter & bare soil under the trees, with ivy and ferns in patches
        const leaves = tableNoiseFiltered(p.mul(17.0), gx.mul(17.0), gy.mul(17.0)).toVar();
        const patch = tableNoise(p.mul(0.21).add(43.0)).toVar();
        const litter = mix(color(0x37301f), color(0x62553a), leaves.x.mul(0.6).add(patch.x.mul(0.4))).mul(leaves.y.mul(0.5).add(0.72));
        const green = color(0x2d3d1b).mul(turf.x.mul(1.2).add(0.45));
        col.assign(mix(col, mix(litter, green, smoothstep(0.42, 0.62, patch.y.mul(0.7).add(leaves.z.mul(0.3)))), wood));
      });
      If(dirt.greaterThan(0.001), () => {
        const grit = tableNoiseFiltered(p.mul(23.0), gx.mul(23.0), gy.mul(23.0)).toVar();
        const damp = tableNoise(p.mul(0.4).add(9.0)).toVar();
        col.assign(mix(col, mix(color(0x6f5b41), color(0x9a8362), damp.x.mul(0.7).add(grit.x.mul(0.3))).mul(grit.y.mul(0.3).add(0.85)), dirt));
        relief.assign(mix(relief, grit.x.mul(0.004).mul(near), dirt));
      });
      If(rock.greaterThan(0.001), () => {
        // Manhattan schist: foliated, glinting with mica, stained by rain & lichen
        const q = vec2(p.x.mul(0.8).add(p.y.mul(0.6)), p.y.mul(0.8).sub(p.x.mul(0.6))).toVar();
        const qx = vec2(gx.x.mul(0.8).add(gx.y.mul(0.6)), gx.y.mul(0.8).sub(gx.x.mul(0.6)));
        const qy = vec2(gy.x.mul(0.8).add(gy.y.mul(0.6)), gy.y.mul(0.8).sub(gy.x.mul(0.6)));
        const bands = vec2(0.7, 6.0);
        const foliation = tableNoiseFiltered(q.mul(bands), qx.mul(bands), qy.mul(bands)).toVar();
        const grain = tableNoiseFiltered(q.mul(21.0), qx.mul(21.0), qy.mul(21.0)).toVar();
        const stain = tableNoise(p.mul(0.37).add(5.0)).toVar();
        const stone = mix(color(0x4b4b4a), color(0x8a877f), foliation.x.mul(0.45).add(stain.x.mul(0.35)).add(grain.x.mul(0.2))).toVar();
        stone.assign(mix(stone, color(0x5c6143), smoothstep(0.62, 0.85, stain.y.mul(0.7).add(grain.y.mul(0.3))).mul(0.5)));
        col.assign(mix(col, stone.mul(grain.z.mul(0.3).add(0.85)), rock));
        relief.assign(mix(relief, foliation.x.mul(0.05).add(grain.x.mul(0.006)).mul(smoothstep(0.12, 0.02, width)), rock));
      });
    });
    If(asphalt.greaterThan(0.001), () => {
      const base = mix(color(0x77736b), color(0x4b4c4e), road.div(max(asphalt, 0.001)));
      col.assign(mix(col, parkAsphalt(base, p, gx, gy, foot), asphalt));
      relief.mulAssign(asphalt.oneMinus());
    });
    If(max(plaza, court).greaterThan(0.001), () => {
      const broad = tableNoise(p.mul(0.35)).toVar();
      const row = floor(p.y.div(0.6));
      const slab = vec2(p.x.div(0.6).add(mod(row, 2.0).mul(0.5)), p.y.div(0.6)).toVar();
      const joint = max(filteredPulse(fract(slab.x), 0.0, 0.02, foot.x.div(0.6)), filteredPulse(fract(slab.y), 0.0, 0.02, foot.y.div(0.6)));
      const tone = tableCell(floor(slab)).x.sub(0.5).mul(smoothstep(0.5, 0.15, width)).add(0.5);
      const brick = mix(color(0x77736a), color(0x928d82), tone).mul(broad.x.mul(0.2).add(0.9)).mul(joint.mul(0.45).oneMinus());
      const surface = mix(color(0x5f5a52), color(0x6e4a3b), smoothstep(0.35, 0.65, tableNoise(p.mul(0.02)).x)).mul(broad.y.mul(0.2).add(0.9));
      const over = max(plaza, court).mul(asphalt.oneMinus());
      col.assign(mix(col, mix(surface, brick, plaza.div(max(max(plaza, court), 0.001))), over));
      relief.mulAssign(over.oneMinus());
    });
    return vec4(col, relief);
  })().toVar();
  mat.colorNode = ground.xyz;
  mat.normalNode = bumpNormal(ground.w);
  mat.setupSpecular = setupGrassSpecular;
  return mat;
}

/**
 * Plain dressed stone of any shape (columns, copings, monuments, sea walls): `base` with the mottling of its bed, a
 * filtered grain, rain streaks down its upright faces and grime at the foot of whatever stands on the ground.
 */
function createWeatheredStoneMaterial(base, { roughness = 0.78 } = {}) {
  const mat = new THREE.MeshStandardNodeMaterial({ metalness: 0.0, roughness });
  const cBase = uniform(new THREE.Color(base));
  const stone = Fn(() => {
    const wp = positionWorld;
    const upright = smoothstep(0.7, 0.4, abs(normalWorldGeometry.y)).toVar();
    // Unrolled onto the face: along it & up it, or the ground plane on tops
    const q = mix(wp.xz, vec2(wp.x.add(wp.z), wp.y), upright).toVar();
    const gx = vec2(q.dFdx()).toVar(), gy = vec2(q.dFdy()).toVar();
    const broad = tableNoise(q.mul(vec2(0.31, 0.43))).toVar();
    const mid = tableNoise(q.mul(1.9)).toVar();
    const grain = tableNoiseFiltered(q.mul(31.0), gx.mul(31.0), gy.mul(31.0)).toVar();
    const streak = tableNoise(vec2(q.x.mul(2.3), wp.y.mul(0.09)));
    const dirt = smoothstep(0.5, 0.9, streak.x.mul(0.8).add(broad.y.mul(0.3))).mul(0.18).mul(upright)
      .add(smoothstep(2.4, 0.1, wp.y).mul(0.18).mul(upright)).add(smoothstep(0.55, 0.8, broad.z).mul(0.14).mul(upright.oneMinus()));
    const tone = broad.x.sub(0.5).mul(0.18).add(mid.x.sub(0.5).mul(0.12)).add(grain.x.sub(0.5).mul(0.2)).add(1.0);
    return vec4(cBase.mul(tone).mul(vec3(1.0, 0.96, 0.88).mul(dirt).oneMinus().max(0.2)), grain.y);
  })().toVar();
  mat.colorNode = stone.xyz;
  return mat;
}

/**
 * Synthesizes a 256x256 procedural domain-warped multi-octave turbulent smoke/steam cloud texture
 * for camera-facing SpriteNodeMaterial particles (following webgpu_particles.html):
 * - R: local 3D cloud billow illumination (top-left warm sun catch)
 * - G: vertical hemisphere self-shadowing gradient (1 at top rim, 0 at shadowed belly)
 * - B: inner core vapor density
 * - A: soft, wispy, multi-lobe cloud silhouette that feathers to 0.0 well inside the quad edges
 */
let _smokeCloudTexture = null;
function getSmokeCloudTexture() {
  if (_smokeCloudTexture) return _smokeCloudTexture;

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  // Adjacent texels and fBm samples reuse the same lattice points. Keep full-precision hashes for this bake only.
  const hashRows = [];
  const hash = (ix, iy) => {
    const row = hashRows[iy] || (hashRows[iy] = []);
    if (row[ix] !== undefined) return row[ix];
    const s = Math.sin(ix * 127.1 + iy * 311.7 + 19.19) * 43758.5453;
    return row[ix] = s - Math.floor(s);
  };
  const vnoise = (x, y) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3.0 - 2.0 * fx);
    const uy = fy * fy * (3.0 - 2.0 * fy);
    const a = hash(ix, iy);
    const b = hash(ix + 1, iy);
    const c = hash(ix, iy + 1);
    const d = hash(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };
  const fbm = (x, y) => {
    let v = 0.0;
    let amp = 0.52;
    let freq = 1.0;
    for (let o = 0; o < 5; o++) {
      v += vnoise(x * freq, y * freq) * amp;
      freq *= 2.05;
      amp *= 0.5;
    }
    return v;
  };

  for (let py = 0; py < size; py++) {
    const ny = (py / (size - 1)) * 2.0 - 1.0; // -1 (top) to +1 (bottom)
    for (let px = 0; px < size; px++) {
      const nx = (px / (size - 1)) * 2.0 - 1.0;
      const r = Math.hypot(nx, ny);
      const idx = (py * size + px) * 4;

      if (r >= 0.98) {
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = 0;
        continue;
      }

      // Domain-warped coordinates for swirling turbulent vapor tendrils
      const u = nx * 2.3 + 4.1;
      const v = ny * 2.3 + 7.3;
      const wx = fbm(u, v) - 0.5;
      const wy = fbm(u + 5.2, v + 1.3) - 0.5;
      const cloud = fbm(u + wx * 2.2, v + wy * 2.2);
      const fineWisp = fbm((u + wx) * 2.4 + 11.7, (v + wy) * 2.4 + 3.9);

      // Multi-lobe billowy outer boundary so the puff silhouette is organic, never circular or boxy
      const angle = Math.atan2(ny, nx);
      const lobeRadius =
        0.78 +
        0.11 * Math.sin(angle * 3.0 + wx * 4.0) +
        0.07 * Math.cos(angle * 5.0 - wy * 4.0);
      const normR = r / Math.max(0.25, lobeRadius);
      const radialFalloff = Math.pow(Math.max(0.0, 1.0 - normR * normR), 1.95);

      const density = radialFalloff * Math.max(0.0, Math.min(1.0, (cloud * 0.72 + fineWisp * 0.38 - 0.14) * 1.45));

      // Finite-difference cloud height gradient for 3D puff self-shadowing
      const cloudUp = fbm(u + wx * 2.2, v - 0.18 + wy * 2.2);
      const cloudLeft = fbm(u - 0.18 + wx * 2.2, v + wy * 2.2);
      const dUp = (cloud - cloudUp) * 1.8 - ny * 0.45;
      const dLeft = (cloud - cloudLeft) * 1.8 - nx * 0.35;
      const sunLobe = Math.max(0.0, Math.min(1.0, 0.58 + dUp * 0.42 + dLeft * 0.28));
      const hemiGrad = Math.max(0.0, Math.min(1.0, (1.0 - ny) * 0.5 * 0.75 + cloud * 0.25));

      data[idx] = Math.round(sunLobe * 255);
      data[idx + 1] = Math.round(hemiGrad * 255);
      data[idx + 2] = Math.round(radialFalloff * 255);
      data[idx + 3] = Math.round(Math.min(1.0, density) * 255);
    }
  }

  ctx.putImageData(imgData, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  _smokeCloudTexture = tex;
  return tex;
}

/**
 * ConEd Iconic Street Steam Stack Volumetric Billowing SpriteNodeMaterial
 * Modelled after `three.js/examples/webgpu_particles.html`:
 * - Uses `THREE.SpriteNodeMaterial` on an instanced `PlaneGeometry(1, 1)` so every puff is a
 *   camera-facing billboard sprite with zero polygonal facets.
 * - Continuously rises from the orange-and-white ConEd stack nozzle (`life = fract(phase + time * speed)`),
 *   expands (`scaleNode`), curls downwind (`positionNode`), and rotates (`rotateUV`) with soft
 *   sunlit top rims and cool urban-canyon self-shadowing.
 */
function createSteamMaterial() {
  const smokeMap = getSmokeCloudTexture();

  const mat = new THREE.SpriteNodeMaterial({
    transparent: true,
    depthWrite: false
  });

  const aOrigin = attribute('aSmokeOrigin', 'vec3');
  const aWind = attribute('aSmokeWind', 'vec3');
  const aParams = attribute('aSmokeParams', 'vec4'); // x: phaseOffset, y: spinSpeed, z: curlSeed, w: scaleMul

  const life = fract(aParams.x.add(time.mul(0.16)));

  // World position of each rising, wind-drifted, turbulent steam sprite
  mat.positionNode = Fn(() => {
    const l = life.toVar();
    const lift = pow(l, 0.78).mul(aWind.y);
    const drift = pow(l, 1.68).mul(4.6);
    const curlAng = l.mul(5.4).add(aParams.z).add(time.mul(0.85));
    const curlAmp = pow(l, 1.15).mul(0.68);

    const px = aOrigin.x.add(aWind.x.mul(drift)).sub(aWind.z.mul(sin(curlAng)).mul(curlAmp));
    const py = aOrigin.y.add(lift).add(cos(curlAng.mul(1.3)).mul(l).mul(0.25));
    const pz = aOrigin.z.add(aWind.z.mul(drift)).add(aWind.x.mul(cos(curlAng)).mul(curlAmp));
    return vec3(px, py, pz);
  })();

  // Billboard sprite scale: tight jet at stack mouth (~0.88m), billowing wide (~4.3m) as it rises
  mat.scaleNode = Fn(() => {
    const l = life.toVar();
    const s = mix(float(0.88), float(4.35), pow(l, 0.72)).mul(aParams.w);
    return vec2(s, s);
  })();

  const rotAngle = aParams.z.add(time.mul(aParams.y));
  const texNode = texture(smokeMap, rotateUV(uv(), rotAngle));

  mat.colorNode = Fn(() => {
    const l = life.toVar();
    const tSample = texNode;
    const billowLight = tSample.r;
    const hemiLight = tSample.g;

    const cShadowVapor = mix(color(0x8e9baa), cityUniforms.uSkyTopColor, 0.22);
    const cMidVapor = mix(color(0xdbe2ea), cityUniforms.uSkyHorizonColor, 0.18);
    const cLitVapor = mix(color(0xffffff), cityUniforms.uSunColor, 0.22);

    // Pressurized wet steam near the stack mouth is bright white; upper plume picks up warm sun & sky shadow
    const nozzleWhiteness = smoothstep(0.32, 0.0, l).mul(0.32);
    const shadeFactor = clamp(
      hemiLight.mul(0.52).add(billowLight.mul(0.48)).add(nozzleWhiteness),
      0.0,
      1.0
    );
    const baseVapor = mix(cShadowVapor, cMidVapor, smoothstep(0.0, 0.55, shadeFactor));
    return mix(baseVapor, cLitVapor, smoothstep(0.42, 0.96, shadeFactor));
  })();

  mat.opacityNode = Fn(() => {
    const l = life.toVar();
    const alphaTex = texNode.a;
    // Smooth fade-in emerging from the stack nozzle and soft dissipation fade-out at top of plume
    const fadeIn = smoothstep(0.0, 0.08, l);
    const fadeOut = pow(clamp(float(1.0).sub(l), 0.0, 1.0), 1.45);
    const nozzleCore = smoothstep(0.30, 0.02, l).mul(0.22).add(1.0);
    return clamp(alphaTex.mul(fadeIn).mul(fadeOut).mul(nozzleCore).mul(0.44), 0.0, 0.72);
  })();

  return mat;
}

/**
 * Soft Rounded-Rectangle Under-Vehicle Contact Shadow (Ambient Occlusion) TSL Material
 * That of a bicycle ({ size, axle }, in m) is two thin tires and, fainter, the rider above, who leans to
 * a side (userData.lean, in m).
 */
function createContactShadowMaterial({ person = false, bicycle = null } = {}) {
  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    fog: false
  });

  const lean = bicycle && (mat.userData.lean = uniform(0));
  const shadowOpacity = Fn(() => {
    const uvCentered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
    if (person) return smoothstep(1.0, 0.05, length(uvCentered)).mul(0.38); // Two feet, not four tires & a chassis
    if (bicycle) {
      const p = uvCentered.mul(bicycle.size).div(2).toConst(); // m
      const tires = exp(length(vec2(p.x.div(0.06), abs(p.y).sub(bicycle.axle).div(0.2))).pow(2).negate());
      const rider = exp(length(vec2(p.x.sub(lean).div(0.24), p.y.div(0.48))).pow(2).negate());
      const edge = smoothstep(1.0, 0.7, max(abs(uvCentered.x), abs(uvCentered.y)));
      return float(1.0).sub(tires.mul(0.7).oneMinus().mul(rider.mul(0.3).oneMinus())).mul(edge);
    }
    const p = abs(uvCentered);
    // Rounded-box SDF in normalized [-1, 1]^2 quad coords with smooth falloff to 0 before quad edges
    const q = p.sub(vec2(0.64, 0.70));
    const d = length(max(q, vec2(0.0, 0.0))).add(min(max(q.x, q.y), 0.0));
    const chassisAO = smoothstep(0.30, -0.14, d);
    const coreAO = smoothstep(0.76, 0.12, p.x).mul(smoothstep(0.82, 0.16, p.y));
    // Extra contact darkening directly under the 4 tires
    const wheelPatch = smoothstep(0.22, 0.0, length(p.sub(vec2(0.68, 0.56)).mul(vec2(1.4, 1.0))));
    return clamp(chassisAO.mul(0.72).add(coreAO.mul(0.18)).add(wheelPatch.mul(0.18)), 0.0, 0.88);
  })();

  mat.colorNode = Fn(() => color(0x020305))();
  mat.opacityNode = shadowOpacity;

  return mat;
}

export {
  buildingLook,
  glassKind,
  curtainWallGrid,
  curtainWallTones,
  masonryTones,
  masonryWindow,
  boxCoverage,
  canyonSkyAONode,
  cityUniforms,
  WALL_KINDS,
  filteredPulse,
  pickNode,
  STOREFRONTS,
  storefrontLabel,
  SHOP_NIGHT,
  shopNightFactor,
  createCurtainWallMaterial,
  createPreWarBuildingMaterial,
  createStorefrontMaterial,
  createFacadeBoxes,
  createChryslerCrownMaterial,
  createCarPaintMaterial,
  createTreeMaterial,
  createTreeImpostorMaterial,
  treeView,
  TREE_CENTER,
  createParkPavingMaterial,
  createParkWallMaterial,
  createIronFenceMaterial,
  createParkLampGlobeMaterial,
  createParkLampPoolMaterial,
  createTunnelShadeMaterial,
  createTktsStepMaterial,
  createMarbleAshlarMaterial,
  createTreeGrateMaterial,
  createRoadSurfaceMaterial,
  createRoadPaintMaterial,
  createLaneWearMaterial,
  createSidewalkMaterial,
  createCurbMaterial,
  createWaterMaterial,
  createParkLawnMaterial,
  createParkPathMaterial,
  createParkGroundMaterial,
  createWeatheredStoneMaterial,
  createSteamMaterial,
  createContactShadowMaterial,
  withPreviousPosition,
  bumpNormal
};
