import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, attribute, varying, vertexStage, cameraPosition, screenCoordinate,
  positionGeometry, positionLocal, normalGeometry, normalLocal,
  abs, floor, fract, length, mod, step, fwidth, max, min, mix, clamp
} from 'three/tsl';
import { filteredPulse, pickNode, withPreviousPosition } from './tsl-materials.js';
import { flagRange } from './batching.js';

// Fire escapes as New York's tenement and multiple dwelling laws shaped them: slatted iron balconies on brackets across
// two windows, steep open stairs through a hole in each deck, a drop ladder under the lowest and, on most, a gooseneck
// ladder from the highest to the roof.
//
// Within DETAIL_DIST each landing is an instance of its own, with rails, brackets, stringers and steps as boxes. Further
// away an escape is one instance of a few planes that draw the same bars in the shader. Both share one material.

const MAX_ESCAPES = 2400;
const MAX_LANDINGS = 7; // (buildings.js addSurveyedFireEscapes)
const STOREY = 3.6; // m, of the slopes' normals alone: the vertex shader raises the flights to each building's storeys
const DETAIL_DIST = 70; // m
const NEAR_SHADOW_DIST = 115; // m: cast filigree sun shadows nearby; far cells skip shadow rasterization
const FAR_GRID = 4; // 4x4 spatial cells (280 m each across the 1120 m stream box) for tight frustum culling
const FAR_SPAN = 560;
const FAR_CELL = (FAR_SPAN * 2) / FAR_GRID;
// Above 1024, which three.js would give the matrices as a uniform array sized to the mesh: every mesh shares one shader
const NEAR_CAPACITY = 1600; // landings
const FAR_CAPACITY = 1088; // escapes

// The balcony of an escape WIDTH m wide; wider ones move their ends out (`stretch`). The wall is at z = -DEPTH.
const WIDTH = 3.4;
const HALF = WIDTH / 2;
const DEPTH = 0.55;
const RUN = 1.2; // the flights go from x = -RUN to RUN on even landings, back on odd ones
const STEPS = 15; // risers to a storey
const FLIGHT_Z = 0.17, FLIGHT_HALF = 0.29; // their middle & half their width
const HOLE_Z = -0.16; // the hole in the decks is open in front of this
const GUARD = 0.95; // m, top of the rails
const LADDER_Z = -0.26; // the roof ladder, clear of the cornices

// What a vertex belongs to: shown on every landing, or only on those with a flight up, on the lowest or on the highest
const ALWAYS = 0, FLIGHT = 1, LOWEST = 2, HIGHEST = 3;
// How a plane is drawn. The far guards & flights include the rails that near ones have as boxes.
const SOLID = 0, GUARD_X = 1, GUARD_Z = 2, SLATS = 3, RUNGS = 4, FAR_GUARD_X = 5, FAR_GUARD_Z = 6, FAR_FLIGHT = 7;

/**
 * Collects quads. A point is [x, y, z, rise = 0, stretch = 0]: `rise` adds that share of the storey (of the climb to the
 * roof for HIGHEST) to its height, `stretch` that share of the balcony's extra half width to x.
 */
function createShape(level = 0, shape = { position: [], normal: [], part: [], bars: [], index: [] }) {
  const quad = (points, { shown = ALWAYS, kind = SOLID, uv = [0, 0, 0, 0, 0, 0, 0, 0] } = {}) => {
    const o = shape.position.length / 3;
    const [a, b, , d] = points.map(([x, y, z, rise = 0]) => [x, y + rise * STOREY, z]);
    const u = b.map((v, i) => v - a[i]), v = d.map((w, i) => w - a[i]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n);
    points.forEach(([x, y, z, rise = 0, stretch = 0], i) => {
      shape.position.push(x, y, z);
      shape.normal.push(n[0] / l, n[1] / l, n[2] / l);
      shape.part.push(level, shown, stretch, rise);
      shape.bars.push(uv[i * 2], uv[i * 2 + 1], kind);
    });
    shape.index.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  // A bar from `a` to `b` (points) with a cross-section of `width` x `height`, its ends left open
  const bar = (a, b, width, height, options) => {
    const dx = b[0] - a[0], dz = b[2] - a[2], flat = Math.hypot(dx, dz);
    // Sideways from the bar, and up, or out along z for the upright ones
    const side = flat < 1e-6 ? [1, 0] : [-dz / flat, dx / flat];
    const up = flat < 1e-6 ? [0, 0, 1] : [0, 1, 0];
    const at = (p, s, t) => [p[0] + side[0] * s * width / 2 + up[0] * t * height / 2, p[1] + up[1] * t * height / 2,
      p[2] + side[1] * s * width / 2 + up[2] * t * height / 2, p[3], p[4]];
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    // Outward faces: which way round depends on the frame's handedness
    const flip = flat < 1e-6;
    corners.forEach((c, i) => {
      const e = corners[(i + 1) % 4];
      const points = [at(a, ...c), at(a, ...e), at(b, ...e), at(b, ...c)];
      quad(flip ? points : points.reverse(), options);
    });
  };
  return { shape, quad, bar };
}

function toGeometry({ position, normal, part, bars, index }) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  geometry.setAttribute('escapePart', new THREE.Float32BufferAttribute(part, 4)); // landing, shown, stretch, rise
  geometry.setAttribute('escapeBars', new THREE.Float32BufferAttribute(bars, 3)); // metres across & along the bars, kind
  geometry.setIndex(index);
  return geometry;
}

// The guard's three sides from `bottom` to `top`, and the deck around its hole, which the lowest landing has covered
function addPlanes({ quad }, bottom, top, kindX, kindZ) {
  const y0 = bottom, y1 = top, h = HALF, d = DEPTH;
  quad([[-h, y0, d, 0, -1], [h, y0, d, 0, 1], [h, y1, d, 0, 1], [-h, y1, d, 0, -1]], { kind: kindX, uv: [0, y0, 0, y0, 0, y1, 0, y1] });
  for (const s of [-1, 1]) {
    quad([[s * h, y0, s * d, 0, s], [s * h, y0, -s * d, 0, s], [s * h, y1, -s * d, 0, s], [s * h, y1, s * d, 0, s]],
      { kind: kindZ, uv: [s * d, y0, -s * d, y0, -s * d, y1, s * d, y1] });
  }
  const deck = (x0, s0, x1, s1, z0, z1, shown) => quad(
    [[x0, 0, z1, 0, s0], [x1, 0, z1, 0, s1], [x1, 0, z0, 0, s1], [x0, 0, z0, 0, s0]],
    { shown, kind: SLATS, uv: [z1, 0, z1, 0, z0, 0, z0, 0] });
  deck(-h, -1, h, 1, -d, HOLE_Z, ALWAYS);
  deck(-h, -1, -RUN, 0, HOLE_Z, d, ALWAYS);
  deck(RUN, 0, h, 1, HOLE_Z, d, ALWAYS);
  deck(-RUN, 0, RUN, 0, HOLE_Z, d, LOWEST);
}

// Bars across the ladders, whose spacing runs up from the deck
const LADDER_X = -HALF + 0.42;
function addLadderRungs({ quad }, x, z, stretch, y0, y1, half, options, rise = 0) {
  quad([[x - half, y0, z, 0, stretch], [x + half, y0, z, 0, stretch], [x + half, y1, z, rise, stretch], [x - half, y1, z, rise, stretch]],
    { ...options, kind: RUNGS, uv: [-half, 0, half, 0, half, 0, -half, 0] });
}

/** One landing up close: its balcony, the flight up from it and, on the lowest and highest, their ladders */
export function landingGeometry() {
  const maker = createShape();
  const { quad, bar } = maker;
  const h = HALF, d = DEPTH;
  // Deck frame, guard rails & posts
  for (const [y, width, height] of [[-0.045, 0.02, 0.09], [GUARD - 0.012, 0.04, 0.024]]) {
    bar([-h, y, d, 0, -1], [h, y, d, 0, 1], width, height);
    for (const s of [-1, 1]) bar([s * h, y, -d, 0, s], [s * h, y, d, 0, s], width, height);
  }
  for (const s of [-1, 1]) bar([s * h, -0.09, d, 0, s], [s * h, GUARD + 0.06, d, 0, s], 0.036, 0.036);
  // The hole's edges
  for (const s of [-1, 1]) bar([s * RUN, -0.03, HOLE_Z], [s * RUN, -0.03, d], 0.012, 0.06);
  bar([-h, -0.03, HOLE_Z, 0, -1], [h, -0.03, HOLE_Z, 0, 1], 0.012, 0.06);
  addPlanes(maker, 0, GUARD, GUARD_X, GUARD_Z);

  // Brackets: a bearer under the deck and a strut down to the wall
  for (const [x, stretch] of [[-h + 0.12, -1], [0, 0], [h - 0.12, 1]]) {
    bar([x, -0.115, -d, 0, stretch], [x, -0.115, d, 0, stretch], 0.045, 0.05);
    bar([x, -0.62, -d, 0, stretch], [x, -0.13, d - 0.3, 0, stretch], 0.03, 0.04);
  }

  // The flight: stringers, open steps, handrails on posts
  const flight = { shown: FLIGHT };
  for (const s of [-1, 1]) {
    const z = FLIGHT_Z + s * FLIGHT_HALF;
    bar([-RUN, -0.02, z], [RUN, -0.02, z, 1], 0.014, 0.17, flight);
    bar([-RUN, 0.86, z], [RUN, 0.86, z, 1], 0.03, 0.045, flight);
    for (const t of [0.03, 0.5]) {
      const x = -RUN + 2 * RUN * t;
      bar([x, 0, z, t], [x, 0.86, z, t], 0.022, 0.022, flight);
    }
  }
  const z0 = FLIGHT_Z - FLIGHT_HALF, z1 = FLIGHT_Z + FLIGHT_HALF;
  for (let i = 1; i < STEPS; i++) {
    const t = i / STEPS, x = -RUN + 2 * RUN * t, x0 = x - 0.1, x1 = x + 0.09;
    quad([[x0, 0, z1, t], [x1, 0, z1, t], [x1, 0, z0, t], [x0, 0, z0, t]], flight);
    quad([[x0, -0.035, z0, t], [x0, -0.035, z1, t], [x0, 0, z1, t], [x0, 0, z0, t]], flight);
  }

  // The drop ladder, hung up in front of the lowest landing
  const drop = { shown: LOWEST }, dropHalf = 0.2;
  for (const s of [-1, 1]) {
    bar([LADDER_X + s * dropHalf, -1, d + 0.06, 0, -1], [LADDER_X + s * dropHalf, 2.1, d + 0.06, 0, -1], 0.014, 0.045, drop);
  }
  addLadderRungs(maker, LADDER_X, d + 0.06, -1, -1, 2.1, dropHalf, drop);

  // The gooseneck ladder: flat bars up past the cornice, over and down onto the roof
  const climb = { shown: HIGHEST }, bend = 0.4, over = 0.7;
  for (const x of [-0.2, 0.2]) {
    bar([x, 0, LADDER_Z], [x, over, LADDER_Z, 1], 0.014, 0.05, climb);
    const edge = (i, r) => {
      const angle = Math.PI * i / 6;
      return [x, over + Math.sin(angle) * r, LADDER_Z - bend + Math.cos(angle) * r, 1];
    };
    for (let i = 0; i < 6; i++) {
      quad([edge(i, bend + 0.025), edge(i + 1, bend + 0.025), edge(i + 1, bend - 0.025), edge(i, bend - 0.025)], climb);
    }
    quad([[x, 0, LADDER_Z - 2 * bend - 0.025, 1], [x, 0, LADDER_Z - 2 * bend + 0.025, 1],
      [x, over, LADDER_Z - 2 * bend + 0.025, 1], [x, over, LADDER_Z - 2 * bend - 0.025, 1]], climb);
  }
  addLadderRungs(maker, 0, LADDER_Z, 0, 0, over, 0.2, climb, 1);
  return toGeometry(maker.shape);
}

/** A whole escape as planes, for the distance */
export function escapeGeometry() {
  const maker = createShape();
  for (let level = 0; level < MAX_LANDINGS; level++) {
    const at = createShape(level, maker.shape);
    addPlanes(at, -0.09, GUARD, FAR_GUARD_X, FAR_GUARD_Z);
    if (level === MAX_LANDINGS - 1) continue;
    const y0 = -0.45, y1 = 0.9;
    at.quad([[-RUN, y0, FLIGHT_Z], [RUN, y0, FLIGHT_Z, 1], [RUN, y1, FLIGHT_Z, 1], [-RUN, y1, FLIGHT_Z]],
      { shown: FLIGHT, kind: FAR_FLIGHT, uv: [0, y0, 2 * RUN, y0, 2 * RUN, y1, 0, y1] });
  }
  // The ladders are on the lowest & the highest landing, whichever that is
  addLadderRungs(maker, LADDER_X, DEPTH + 0.06, -1, -1, 2.1, 0.21, { shown: LOWEST });
  for (let level = 1; level < MAX_LANDINGS; level++) {
    addLadderRungs(createShape(level, maker.shape), 0, LADDER_Z, 0, 0, 0.9, 0.21, { shown: HIGHEST }, 1);
  }
  return toGeometry(maker.shape);
}

export function createFireEscapeMaterial() {
  // Painted iron: without metalness, which would have reflections traced for it
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.62, metalness: 0, side: THREE.DoubleSide, alphaToCoverage: true });
  const part = attribute('escapePart', 'vec4');
  const bars = attribute('escapeBars', 'vec3');
  const size = attribute('escapeSize', 'vec4'); // storey, landings, climb from the highest to the roof, width
  const place = attribute('escapePlace', 'vec4'); // cosine & sine of the facing, landing of the instance, seed
  const kind = bars.z;
  const cs = place.x, sn = place.y;
  const is = (value, id) => step(abs(value.sub(id)), 0.5);
  const turned = (v) => vec3(v.x.mul(cs).add(v.z.mul(sn)), v.y, v.z.mul(cs).sub(v.x.mul(sn)));

  const level = part.x.add(place.z);
  const onFlight = is(part.y, FLIGHT), onHighest = is(part.y, HIGHEST);
  // Flights turn half round, about their middle, on every other landing
  const turn = mod(level, 2).mul(onFlight).mul(-2).add(1);
  // Where the vertex is on its escape: the instance matrix, which three.js applies first, only moves & turns it
  const height = positionGeometry.y.add(part.w.mul(mix(size.x, size.z, onHighest)));
  const local = vec3(
    positionGeometry.x.mul(turn).add(part.z.mul(size.w.sub(WIDTH)).mul(0.5)),
    height.add(level.mul(size.x)),
    positionGeometry.z.sub(FLIGHT_Z).mul(turn).add(FLIGHT_Z)
  );
  const last = size.y.sub(1);
  const shown = mix(mix(step(level, last.sub(onFlight).add(0.5)), step(level, 0.5), is(part.y, LOWEST)),
    is(level, last).mul(step(0.1, size.z)), onHighest);

  material.positionNode = Fn(() => {
    normalLocal.assign(turned(vec3(normalGeometry.x.mul(turn), normalGeometry.y, normalGeometry.z.mul(turn))));
    // Landings that this escape doesn't have collapse to a point
    return withPreviousPosition(positionLocal.add(turned(local.sub(positionGeometry))).mul(shown));
  })();

  // For the shader's bars: how far across and along them the pixel is (m), and the view's slope across them. The bars are
  // as deep as they are thick, so they cover more of their plane, the more slanting they are seen.
  const pattern = varying(vertexStage(Fn(() => {
    const across = mix(mix(bars.x, local.x, is(kind, GUARD_X).add(is(kind, FAR_GUARD_X))), height, is(kind, RUNGS));
    return vec3(across, bars.y, kind);
  })()), 'vEscapePattern');
  const view = varying(vertexStage(Fn(() => {
    const toCamera = cameraPosition.sub(positionLocal);
    const x = toCamera.x.mul(cs).sub(toCamera.z.mul(sn)), z = toCamera.x.mul(sn).add(toCamera.z.mul(cs));
    const onSide = is(kind, GUARD_Z).add(is(kind, FAR_GUARD_Z)), onDeck = is(kind, SLATS);
    const upright = is(kind, RUNGS).add(is(kind, FAR_FLIGHT));
    return vec2(mix(mix(x, z, onSide.add(onDeck)), toCamera.y, upright), mix(mix(z, x, onSide), toCamera.y, onDeck));
  })()), 'vEscapeView');
  const style = varying(vertexStage(place.w), 'vEscapeStyle');

  // Black, mostly; also green, brown, red lead, grey, or the cream of a painted front
  material.colorNode = varying(vertexStage(pickNode(fract(place.w.mul(7.31)),
    [0x1b1d1f, 0x222527, 0x15191a, 0x1e1f20, 0x1b1d1f, 0x222527, 0x15191a, 0x23302a, 0x33281f, 0x54291f, 0x5d6061, 0x8f8672])), 'vEscapePaint');

  material.opacityNode = Fn(() => {
    const u = pattern.x.toVar(), v = pattern.y.toVar(), id = pattern.z.toVar();
    // Derivatives before branching (WGSL uniformity)
    const fu = max(fwidth(u), 0.0001).toVar(), fv = max(fwidth(v), 0.0001).toVar();
    const slope = abs(view.x).div(max(abs(view.y), 0.001)).min(20).toVar();
    // Bars every `period` m of a square or flat section, `width` x `depth`. Filtered to the pixel, not widened to one.
    const row = (period, width, depth) => {
      const half = min(slope.mul(depth / 2 / period).add(width / 2 / period), 0.5);
      return filteredPulse(fract(u.div(period).add(0.5)), float(0.5).sub(half), half.add(0.5), fu.div(period));
    };
    // One bar along the plane, from `a` to `b` across it
    const band = (at, footprint, a, b) => clamp(min(at.add(footprint.mul(0.5)), b).sub(max(at.sub(footprint.mul(0.5)), a)).div(footprint), 0, 1);
    const alpha = float(1).toVar();

    If(id.greaterThan(FAR_FLIGHT - 0.5), () => {
      // The steps' thin edges, or their width from above & below, between the stringers; a handrail on posts
      const deep = slope.mul(FLIGHT_HALF).min(0.4);
      const steps = band(v, fv, deep.negate().sub(0.02), deep.sub(0.02)).mul(0.8);
      const posts = filteredPulse(fract(u.div(RUN)), 0, 0.03, fu.div(RUN)).mul(band(v, fv, 0, 0.86));
      alpha.assign(max(max(steps, band(v, fv, -0.105, 0.065)), max(band(v, fv, 0.837, 0.883), posts)));
    }).ElseIf(id.greaterThan(RUNGS - 0.5).and(id.lessThan(RUNGS + 0.5)), () => {
      alpha.assign(row(0.3, 0.022, 0.022));
    }).ElseIf(id.greaterThan(SLATS - 0.5).and(id.lessThan(SLATS + 0.5)), () => {
      alpha.assign(row(0.07, 0.035, 0.01));
    }).ElseIf(id.greaterThan(SOLID + 0.5), () => {
      // Guards. Three patterns: upright bars between two rails, with a row of rings under the top one, or with crosses
      const rail = (y, half) => band(v, fv, y - half, y + half);
      const pickets = row(0.125, 0.014, 0.013);
      const rails = max(rail(0.09, 0.012), rail(0.77, 0.009));
      const fine = max(fu, fv);
      const ornament = float(0).toVar();
      const upTo = float(GUARD).toVar();
      If(style.greaterThan(0.72), () => {
        const x = abs(fract(u.div(0.5)).sub(0.5)).mul(0.5), y = v.sub(0.43);
        ornament.assign(band(abs(abs(y).sub(x.mul(1.36))).mul(0.59), fine, -0.009, 0.009).mul(step(abs(y), 0.34)));
      }).ElseIf(style.greaterThan(0.45), () => {
        const ring = abs(length(vec2(fract(u.div(0.16)).sub(0.5).mul(0.16), v.sub(0.86))).sub(0.068));
        ornament.assign(band(ring, fine, -0.008, 0.008));
        upTo.assign(0.77);
      });
      alpha.assign(max(max(pickets.mul(band(v, fv, 0, upTo)), rails), ornament));
      If(id.greaterThan(FAR_GUARD_X - 0.5), () => {
        alpha.assign(max(alpha, max(band(v, fv, -0.09, 0), band(v, fv, GUARD - 0.024, GUARD))));
      });
    });
    return alpha;
  })().toVar();
  material.maskNode = material.opacityNode.greaterThan(0);
  // Slats & bars finer than the shadow maps let through their share of the light, in a 2 x 2 pattern
  const texel = floor(mod(screenCoordinate.xy, 2));
  material.maskShadowNode = material.opacityNode.greaterThan(mod(texel.x.mul(2).add(texel.y.mul(3)), 4).add(0.5).div(4));
  return material;
}

export function createFireEscapes(group) {
  const landing = landingGeometry();
  const whole = escapeGeometry();
  const material = createFireEscapeMaterial();

  const makeBucket = (name, baseGeometry, capacity, castShadow, primaryMesh) => {
    const geo = new THREE.BufferGeometry();
    geo.setIndex(baseGeometry.index);
    for (const [attrName, attr] of Object.entries(baseGeometry.attributes)) geo.setAttribute(attrName, attr);
    const sizes = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    const places = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    geo.setAttribute('escapeSize', sizes);
    geo.setAttribute('escapePlace', places);

    const mesh = new THREE.InstancedMesh(geo, material, capacity);
    mesh.name = name;
    mesh.count = 0;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.matrixWorldAutoUpdate = false;
    mesh.boundingSphere = new THREE.Sphere();
    mesh.frustumCulled = true;
    if (primaryMesh) mesh.userData.sharesPipelineWith = primaryMesh;
    group.add(mesh);

    return {
      mesh,
      sizes,
      places,
      max: capacity,
      count: 0,
      sphere: mesh.boundingSphere,
      minX: Infinity, minY: Infinity, minZ: Infinity,
      maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity
    };
  };

  const buckets = [];
  const nearBucket = makeBucket('FireEscapesNear', landing, NEAR_CAPACITY, true, null);
  const midBucket = makeBucket('FireEscapesMid', whole, FAR_CAPACITY, true, nearBucket.mesh);
  buckets.push(nearBucket, midBucket);
  for (let i = 0; i < FAR_GRID * FAR_GRID; i++) {
    buckets.push(makeBucket('FireEscapesFar', whole, FAR_CAPACITY, false, nearBucket.mesh));
  }

  const dummy = new THREE.Object3D();
  const put = (b, x, y, z, facing, level, fe) => {
    dummy.rotation.set(0, facing, 0);
    dummy.position.set(x, y, z);
    dummy.updateMatrix();
    b.mesh.setMatrixAt(b.count, dummy.matrix);
    b.sizes.setXYZW(b.count, fe.storey, fe.landings, fe.climb, fe.width);
    b.places.setXYZW(b.count, Math.cos(facing), Math.sin(facing), level, fe.seed);
    b.count++;
  };
  let total = 0;
  let originX = 0;
  let originZ = 0;

  return {
    meshes: buckets.map((b) => b.mesh),
    begin(focusX = 0, focusZ = 0) {
      total = 0;
      originX = focusX;
      originZ = focusZ;
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        b.count = 0;
        b.minX = b.minY = b.minZ = Infinity;
        b.maxX = b.maxY = b.maxZ = -Infinity;
      }
    },
    add(fe) {
      if (total >= MAX_ESCAPES) return;
      const dx = fe.x - originX;
      const dz = fe.z - originZ;
      const distance = Math.hypot(dx, dz);
      let b;
      if (distance <= DETAIL_DIST && nearBucket.count + fe.landings <= nearBucket.max) b = nearBucket;
      else if (distance <= NEAR_SHADOW_DIST && midBucket.count < midBucket.max) b = midBucket;
      else {
        const gx = Math.max(0, Math.min(FAR_GRID - 1, Math.floor((dx + FAR_SPAN) / FAR_CELL)));
        const gz = Math.max(0, Math.min(FAR_GRID - 1, Math.floor((dz + FAR_SPAN) / FAR_CELL)));
        b = buckets[2 + gz * FAR_GRID + gx];
        if (b.count >= b.max) return;
      }
      total++;
      for (let level = 0; level < (b === nearBucket ? fe.landings : 1); level++) put(b, fe.x, fe.y, fe.z, fe.facing, level, fe);
      const baseY = fe.y - 1.1, topY = fe.y + (fe.landings - 1) * fe.storey + Math.max(2.2, fe.climb + 1.2);
      if (fe.x - 3 < b.minX) b.minX = fe.x - 3;
      if (fe.x + 3 > b.maxX) b.maxX = fe.x + 3;
      if (baseY < b.minY) b.minY = baseY;
      if (topY > b.maxY) b.maxY = topY;
      if (fe.z - 3 < b.minZ) b.minZ = fe.z - 3;
      if (fe.z + 3 > b.maxZ) b.maxZ = fe.z + 3;
    },
    end() {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (b.count === 0) {
          if (i === 0) {
            // Keep one underground stand-in on the primary mesh so precompileShaders() and the warm-up frame
            // always compile both beauty and shadow pipelines even if the player spawns away from pre-war blocks.
            put(b, originX, -10000, originZ, 0, 0, { storey: STOREY, landings: 1, climb: 0, width: WIDTH, seed: 0 });
            b.mesh.count = 1;
            b.mesh.visible = true;
            b.sphere.center.set(originX, -10000, originZ);
            b.sphere.radius = 5;
            flagRange(b.mesh.instanceMatrix, 1);
            flagRange(b.sizes, 1);
            flagRange(b.places, 1);
          } else {
            b.mesh.count = 0;
            b.mesh.visible = false;
          }
          continue;
        }
        b.mesh.count = b.count;
        b.mesh.visible = true;
        const cx = (b.minX + b.maxX) * 0.5;
        const cy = (b.minY + b.maxY) * 0.5;
        const cz = (b.minZ + b.maxZ) * 0.5;
        b.sphere.center.set(cx, cy, cz);
        b.sphere.radius = Math.hypot(b.maxX - cx, b.maxY - cy, b.maxZ - cz) + 2.5;
        flagRange(b.mesh.instanceMatrix, b.count);
        flagRange(b.sizes, b.count);
        flagRange(b.places, b.count);
      }
    }
  };
}
