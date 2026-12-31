import * as THREE from 'three/webgpu';
import {
  float,
  vec2,
  color,
  attribute,
  abs,
  min,
  max,
  clamp,
  mix,
  smoothstep,
  length,
  fwidth,
  atan,
  round,
  dot,
  normalize,
  vec4,
  output,
  select,
  uniform,
  texture,
  uv,
  vec3,
  sign,
  positionLocal,
  positionViewDirection,
  normalView,
  cameraPosition,
  modelWorldMatrixInverse,
  transformNormalToView
} from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

function roundedRectShape(hw, hh, r) {
  const s = new THREE.Shape();
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + r);
  s.lineTo(hw, hh - r);
  s.quadraticCurveTo(hw, hh, hw - r, hh);
  s.lineTo(-hw + r, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - r);
  s.lineTo(-hw, -hh + r);
  s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return s;
}

// Rounded box extruded along z, centred on the origin
function roundedBox(hw, hh, depth, r, bevel = 0.012) {
  const g = new THREE.ExtrudeGeometry(roundedRectShape(hw - bevel, hh - bevel, Math.max(0.002, r - bevel)), {
    depth: Math.max(0.001, depth - 2 * bevel),
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
    curveSegments: 2
  });
  return g.translate(0, 0, -(depth - 2 * bevel) / 2);
}

// The player's sightseeing helicopter, after the Airbus H130 that flies tours over New York: 10.7 m long and 2 m wide, with
// three main blades, a tail rotor inside the fin and a cabin that is nearly all glass. The windows are real openings with
// a glass mesh in them, so the seats, the instruments and the people in them (controllers.js) are simply there.
//
// In metres, +z forward, +x to the left, the ground under the skids at y = 0.

const NOSE = 3.04;
const MAST = new THREE.Vector3(0, 3.2, -0.35); // the main rotor's hub
const FAN = new THREE.Vector3(0, 1.78, -6.72); // ... and the tail rotor's
const FAN_RADIUS = 0.5;
const FLOOR = 0.76;
const BULKHEAD = -0.6; // behind the back seats
const LANDING_LIGHT = new THREE.Vector3(0, 0.63, 2.36);
const LINING = 0.035; // how thick the cabin's wall is

// Whoever is on board: the pilot, on the left as in the real one, and three passengers
const SEATS = [0.6, 0, -0.6].map((x) => [x, 1.02]).concat([0.66, 0.22, -0.22, -0.66].map((x) => [x, -0.3]));
const SEAT_Y = 1.06;
const CREW = [
  { seat: 0, person: { seed: 3.1, outfit: 'shirt', scale: 0.95 }, pilot: true },
  { seat: 2, person: { seed: 4.1, outfit: 'knit', female: true, scale: 0.95 } },
  { seat: 3, person: { seed: 5.1, outfit: 'tee', scale: 0.97 } },
  { seat: 5, person: { seed: 6.1, outfit: 'jacket', female: true } }
];

// ---------------------------------------------------------------------------------------------------------------------
// The hull: cross-sections (superellipses) that change smoothly from the nose to the tail
// ---------------------------------------------------------------------------------------------------------------------

// Curves through the columns of `rows` over the first one, without overshooting (Fritsch & Carlson)
function curves(rows) {
  const n = rows.length, count = rows[0].length;
  const x = rows.map((row) => row[0]);
  const slopes = rows.map(() => new Float64Array(count));
  for (let c = 1; c < count; c++) {
    const d = (i) => (rows[i + 1][c] - rows[i][c]) / (x[i + 1] - x[i]);
    slopes[0][c] = d(0);
    slopes[n - 1][c] = d(n - 2);
    for (let i = 1; i < n - 1; i++) {
      const a = d(i - 1), b = d(i);
      slopes[i][c] = a * b <= 0 ? 0 : 2 * a * b / (a + b);
    }
  }
  return (at) => {
    let i = 0;
    while (i < n - 2 && at > x[i + 1]) i++;
    const h = x[i + 1] - x[i], t = Math.min(1, Math.max(0, (at - x[i]) / h));
    const u = t * t * (3 - 2 * t);
    return rows[i].map((v, c) => v + (rows[i + 1][c] - v) * u + h * t * (1 - t) * ((1 - t) * slopes[i][c] - t * slopes[i + 1][c]));
  };
}

/**
 * A closed body along z: `rows` of [distance behind `front`, half width, bottom, height of the widest point, top,
 * how boxy (2: an ellipse)]. The distance goes in as its square root, which makes the front round.
 */
function createBody(front, rows) {
  const shape = curves(rows.map(([distance, ...rest]) => [Math.sqrt(distance), ...rest]));
  const at = (z) => shape(Math.sqrt(Math.max(0, front - z)));
  // Above 1 outside the body, below it inside
  const level = (x, y, z) => {
    const [, w, bottom, middle, top, n] = at(z);
    const h = y > middle ? top - middle : middle - bottom;
    return Math.pow(Math.abs(x) / Math.max(w, 1e-4), n) + Math.pow(Math.abs(y - middle) / Math.max(h, 1e-4), n);
  };
  return {
    front,
    /** The point at `s`, the root of its distance behind the front, and `angle` round the section, from the left up */
    point(s, angle, p) {
      const [, w, bottom, middle, top, n] = shape(s);
      const c = Math.cos(angle), v = Math.sin(angle);
      const r = Math.pow(Math.pow(Math.abs(c), n) + Math.pow(Math.abs(v), n), -1 / n);
      return p.set(w * r * c, middle + (v > 0 ? top - middle : middle - bottom) * r * v, front - s * s);
    },
    normal({ x, y, z }, n) {
      if (front - z < 1e-3) return n.set(0, 0, 1);
      const e = 1e-4;
      n.set(level(x + e, y, z) - level(x - e, y, z), level(x, y + e, z) - level(x, y - e, z), level(x, y, z + e) - level(x, y, z - e));
      return n.normalize();
    },
    /** Half the width at height y */
    halfWidth(y, z) {
      const [, w, bottom, middle, top, n] = at(z);
      const v = Math.min(1, Math.abs(y - middle) / (y > middle ? top - middle : middle - bottom));
      return w * Math.pow(1 - Math.pow(v, n), 1 / n);
    }
  };
}

const HULL = createBody(NOSE, [
  [0, 0, 1.1, 1.1, 1.1, 2],
  [0.06, 0.23, 0.97, 1.1, 1.24, 2.1],
  [0.2, 0.43, 0.86, 1.1, 1.4, 2.2],
  [0.5, 0.65, 0.74, 1.11, 1.62, 2.4],
  [0.9, 0.83, 0.65, 1.13, 1.84, 2.6],
  [1.4, 0.95, 0.59, 1.16, 2.02, 2.8],
  [2, 1.005, 0.57, 1.19, 2.15, 3],
  [2.8, 1.015, 0.57, 1.22, 2.23, 3],
  [3.6, 1, 0.58, 1.25, 2.26, 3],
  [4.2, 0.93, 0.67, 1.31, 2.25, 2.8],
  [4.8, 0.76, 0.86, 1.42, 2.21, 2.5],
  [5.4, 0.54, 1.11, 1.56, 2.16, 2.3],
  [6, 0.39, 1.29, 1.66, 2.11, 2.2],
  [7, 0.3, 1.41, 1.72, 2.06, 2.1],
  [8.2, 0.24, 1.49, 1.75, 2.02, 2],
  [9.2, 0.16, 1.56, 1.78, 1.99, 2]
]);

// The engine deck on top, round the foot of the mast
const COWLING = createBody(1.02, [
  [0, 0, 2.16, 2.18, 2.2, 2],
  [0.12, 0.24, 2.15, 2.19, 2.32, 2.2],
  [0.45, 0.41, 2.17, 2.22, 2.5, 2.4],
  [0.95, 0.5, 2.18, 2.24, 2.64, 2.6],
  [1.45, 0.53, 2.18, 2.25, 2.7, 2.6],
  [2.1, 0.52, 1.95, 2.2, 2.66, 2.6],
  [2.8, 0.45, 1.9, 2.16, 2.53, 2.5],
  [3.4, 0.34, 1.9, 2.1, 2.36, 2.4],
  [3.95, 0.2, 1.9, 2.02, 2.16, 2.2]
]);

// Openings & doors, as seen from the side: [z, y] of the centres of their rounded corners
const WINDSCREEN = { radius: 0.07, points: [[3.3, 1.29], [2.3, 1.14], [1.9, 1.17], [1.28, 2.02], [1.14, 2.6], [3.3, 2.6]], post: 0.035 };
const CHIN = { radius: 0.06, points: [[2.7, 0.99], [2.28, 0.95], [2.2, 0.81], [2.42, 0.78], [2.62, 0.84]], post: 0.12 };
const FRONT_WINDOW = { radius: 0.09, points: [[1.57, 1.2], [1.03, 1.92], [0.7, 1.93], [0.66, 1.18]] };
const REAR_WINDOW = { radius: 0.09, points: [[0.32, 1.18], [0.4, 1.93], [-0.5, 1.91], [-0.72, 1.68], [-0.66, 1.2]] };
const WINDOWS = [WINDSCREEN, CHIN, FRONT_WINDOW, REAR_WINDOW];
const DOORS = [
  { radius: 0.1, points: [[1.71, 1.1], [1.1, 1.96], [0.62, 1.97], [0.58, 0.78], [1.6, 0.79]] },
  { radius: 0.1, points: [[0.4, 0.78], [0.46, 1.97], [-0.53, 1.95], [-0.78, 1.72], [-0.75, 0.84]] }
];

// Distance to the opening's edge as seen from the side, negative inside
function openingDistance({ points, radius, post = 0 }, x, y, z) {
  let nearest = Infinity, inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [az, ay] = points[j], [bz, by] = points[i];
    const ez = bz - az, ey = by - ay;
    const t = Math.min(1, Math.max(0, ((z - az) * ez + (y - ay) * ey) / (ez * ez + ey * ey)));
    nearest = Math.min(nearest, Math.hypot(z - az - ez * t, y - ay - ey * t));
    if ((ay > y) !== (by > y) && z < (y - ay) / ey * ez + az) inside = !inside;
  }
  return Math.max((inside ? -nearest : nearest) - radius, post - Math.abs(x));
}

const windowDistance = ({ x, y, z }) => WINDOWS.reduce((least, w) => Math.min(least, openingDistance(w, x, y, z)), Infinity);

// ---------------------------------------------------------------------------------------------------------------------
// Pieces: every one has a colour, a finish (roughness, metalness & which lamp it is) and its place in the picture
// ---------------------------------------------------------------------------------------------------------------------

const LAMP = { NONE: 0, SCREEN: 1, NAVIGATION: 2, BEACON: 3, STROBE: 4, LANDING: 5, CABIN: 6 };
const COAT = 0.004; // paint & glass mirror the street in white: this trace of metalness has reflections traced for them (deferred.js)
const FINISHES = {
  paint: [0.1, COAT],
  gloss: [0.12, COAT],
  metal: [0.38, 0.8],
  scorched: [0.5, 0.75],
  satin: [0.42, 0],
  matte: [0.7, 0],
  leather: [0.5, 0]
};

// The picture: the left & the right side, then a strip with the screens and a white spot for everything without a picture
const PICTURE = { width: 2048, height: 1536, side: 610, z0: -7.72, z1: 3.12, y0: 0.42, y1: 3.65 };
const WHITE = [2020, 1500];
const pictureUV = (px, py) => [px / PICTURE.width, 1 - py / PICTURE.height];
// Pixels per metre, the same both ways, and where (z, y) of a side is. Each side reads from left to right.
const SCALE = PICTURE.width / (PICTURE.z1 - PICTURE.z0);
const sidePixel = (left, z, y) => [
  (left ? PICTURE.z1 - z : z - PICTURE.z0) * SCALE,
  (left ? 0 : PICTURE.side) + (PICTURE.y1 - y) * SCALE
];

const _color = new THREE.Color();

function piece(geometry, hex, finish = 'satin', { lamp = LAMP.NONE, uvAt = null } = {}) {
  const g = geometry;
  if (!g.index) g.setIndex(Array.from({ length: g.attributes.position.count }, (_, i) => i));
  const { position } = g.attributes;
  const n = position.count;
  const colors = new Float32Array(n * 3), finishes = new Float32Array(n * 3), uvs = new Float32Array(n * 2);
  _color.set(hex);
  const [roughness, metalness] = FINISHES[finish];
  for (let i = 0; i < n; i++) {
    _color.toArray(colors, i * 3);
    finishes.set([roughness, metalness, lamp], i * 3);
    uvs.set(uvAt ? uvAt(position.getX(i), position.getY(i), position.getZ(i), i) : pictureUV(...WHITE), i * 2);
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  g.setAttribute('finish', new THREE.BufferAttribute(finishes, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'color', 'finish'].includes(name)) g.deleteAttribute(name);
  return g;
}

// Painted with one side of the picture
const livery = (geometry, left) => piece(geometry, 0xffffff, 'paint', { uvAt: (x, y, z) => pictureUV(...sidePixel(left, z, y)) });

const box = (w, h, d, x, y, z, r = 0.02) => roundedBox(w / 2, h / 2, d, r, Math.min(0.01, h / 4, w / 4)).translate(x, y, z);

function tube(points, radius, segments = 24, sides = 10) {
  return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p))), segments, radius, sides);
}

function rod(from, to, radius, endRadius = radius, sides = 10) {
  const a = new THREE.Vector3(...from), axis = new THREE.Vector3(...to).sub(a);
  const g = new THREE.CylinderGeometry(endRadius, radius, axis.length(), sides);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(THREE.Object3D.DEFAULT_UP, axis.clone().normalize()));
  return g.translate(a.x + axis.x / 2, a.y + axis.y / 2, a.z + axis.z / 2);
}

function indexed(positions, index, normals = null) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setIndex(index);
  if (normals) g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  else g.computeVertexNormals();
  return g;
}

// A sheet of `rows` x `columns` points: at(i, j) gives [x, y, z]
function sheet(rows, columns, at, flip = false) {
  const positions = [], index = [];
  for (let i = 0; i < rows; i++) for (let j = 0; j < columns; j++) positions.push(...at(i, j));
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < columns - 1; j++) {
      const a = i * columns + j, b = a + columns;
      index.push(...(flip ? [a, b, a + 1, b, b + 1, a + 1] : [a, a + 1, b, b, a + 1, b + 1]));
    }
  }
  return indexed(positions, index);
}

/**
 * One side of a body, cut along the edges of its windows. Returns what is left of the skin & the glass, as triangles of
 * shared points, and the segments of the cuts.
 */
function cutBody(body, left, stations, columns, distance) {
  const from = left ? -Math.PI / 2 : Math.PI / 2;
  const points = [], normals = [], distances = [], params = [];
  const add = (s, angle) => {
    const p = body.point(s, angle, new THREE.Vector3());
    if (Math.abs(p.x) < 1e-6) p.x = 0;
    points.push(p);
    normals.push(body.normal(p, new THREE.Vector3()));
    distances.push(distance ? distance(p) : 1);
    params.push([s, angle]);
    return points.length - 1;
  };
  for (const s of stations) for (let j = 0; j <= columns; j++) add(s, from + Math.PI * j / columns);

  // Where the edge from a to b crosses the opening's, found by bisection
  const crossings = new Map();
  const crossing = (a, b) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (!crossings.has(key)) {
      const [sa, aa] = params[a], [sb, ab] = params[b];
      const p = new THREE.Vector3();
      let lo = 0, hi = 1;
      for (let k = 0; k < 12; k++) {
        const t = (lo + hi) / 2;
        if ((distance(body.point(sa + (sb - sa) * t, aa + (ab - aa) * t, p)) < 0) === (distances[a] < 0)) lo = t;
        else hi = t;
      }
      crossings.set(key, add(sa + (sb - sa) * hi, aa + (ab - aa) * hi));
    }
    return crossings.get(key);
  };
  const skin = [], glass = [], cuts = [];
  const triangle = (...t) => {
    const signs = t.map((i) => distances[i] < 0);
    if (signs[0] === signs[1] && signs[1] === signs[2]) return (signs[0] ? glass : skin).push(...t);
    const k = signs[0] === signs[1] ? 2 : signs[1] === signs[2] ? 0 : 1; // the corner that is alone on its side
    const a = t[k], b = t[(k + 1) % 3], c = t[(k + 2) % 3];
    const ab = crossing(a, b), ac = crossing(a, c);
    (signs[k] ? glass : skin).push(a, ab, ac);
    (signs[k] ? skin : glass).push(ab, b, c, ab, c, ac);
    cuts.push([ab, ac, signs[k] ? a : b]); // and a point on the side of the glass
  };
  for (let i = 0; i < stations.length - 1; i++) {
    for (let j = 0; j < columns; j++) {
      const a = i * (columns + 1) + j, b = a + columns + 1;
      if (i > 0) triangle(a, b + 1, a + 1); // (the front is one point)
      triangle(a, b, b + 1);
    }
  }
  return { points, normals, skin, glass, cuts };
}

// The geometry of some of its triangles, `inset` deep under the skin and then facing inwards
function cutGeometry({ points, normals }, triangles, inset = 0, keep = null) {
  const used = new Map(), positions = [], facing = [], index = [];
  const vertex = (i) => {
    if (!used.has(i)) {
      used.set(i, used.size);
      const p = points[i], n = normals[i];
      positions.push(p.x - n.x * inset, p.y - n.y * inset, p.z - n.z * inset);
      facing.push(...(inset ? [-n.x, -n.y, -n.z] : [n.x, n.y, n.z]));
    }
    return used.get(i);
  };
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = triangles.slice(i, i + 3);
    if (keep && !keep(points[a], points[b], points[c])) continue;
    index.push(...(inset ? [a, c, b] : [a, b, c]).map(vertex));
  }
  return indexed(positions, index, facing);
}

// The thickness of the wall round the windows
function cutEdges({ points, normals, cuts }) {
  const positions = [], facing = [], index = [];
  const along = new THREE.Vector3(), n = new THREE.Vector3(), to = new THREE.Vector3();
  for (const [a, b, inside] of cuts) {
    if (points[a].distanceToSquared(points[b]) < 1e-10) continue;
    const base = positions.length / 3;
    along.subVectors(points[b], points[a]);
    n.crossVectors(along, normals[a]).normalize();
    const flip = n.dot(to.subVectors(points[inside], points[a])) < 0;
    if (flip) n.negate();
    for (const i of [a, b]) {
      const p = points[i], m = normals[i];
      positions.push(p.x, p.y, p.z, p.x - m.x * LINING, p.y - m.y * LINING, p.z - m.z * LINING);
      facing.push(n.x, n.y, n.z, n.x, n.y, n.z);
    }
    const quad = [base, base + 2, base + 1, base + 2, base + 3, base + 1];
    index.push(...(flip ? quad.reverse() : quad));
  }
  return indexed(positions, index, facing);
}

const range = (from, to, count) => Array.from({ length: count + 1 }, (_, i) => from + (to - from) * i / count);
// Rings of the hull: close together along the cabin, where the windows are cut, and far apart down the boom
const HULL_STATIONS = [...range(0, 0.95, 18).slice(0, -1), ...range(0.95, 2, 40).slice(0, -1), ...range(2, Math.sqrt(9.2), 18)];

let _hull = null;
const hullSides = () => (_hull ??= [true, false].map((left) => cutBody(HULL, left, HULL_STATIONS, 48, windowDistance)));

// ---------------------------------------------------------------------------------------------------------------------
// Outside
// ---------------------------------------------------------------------------------------------------------------------

// The fin seen from the side, [z, y], clockwise from the boom
const FIN_OUTLINE = [
  [-5.78, 2], [-6.15, 2.22], [-6.62, 2.78], [-7.12, 3.42], [-7.3, 3.6], [-7.58, 3.6], [-7.64, 3.45], [-7.5, 2.9], [-7.42, 2.35],
  [-7.4, 1.8], [-7.32, 1.38], [-7.08, 1.12], [-6.72, 1.04], [-6.35, 1.13], [-6.02, 1.42], [-5.78, 1.62]
];

function finGeometry(left) {
  const curve = new THREE.CatmullRomCurve3(FIN_OUTLINE.map(([z, y]) => new THREE.Vector3(0, y, z)), true, 'centripetal').getPoints(240);
  const angles = 73, rings = 16, side = left ? 1 : -1;
  const reach = Array.from({ length: angles }, (_, j) => {
    const a = j / (angles - 1) * Math.PI * 2, cz = Math.cos(a), cy = Math.sin(a);
    let far = 0;
    for (let k = 0; k < curve.length - 1; k++) {
      const p = curve[k], q = curve[k + 1];
      const pz = p.z - FAN.z, py = p.y - FAN.y, ez = q.z - p.z, ey = q.y - p.y;
      const det = cz * ey - cy * ez;
      if (Math.abs(det) < 1e-9) continue;
      const r = (pz * ey - py * ez) / det, t = (pz * cy - py * cz) / det;
      if (r > 0 && t >= 0 && t <= 1) far = Math.max(far, r);
    }
    return far;
  });
  return sheet(rings, angles, (i, j) => {
    const a = j / (angles - 1) * Math.PI * 2;
    const s = i < 2 ? 0 : Math.pow((i - 1) / (rings - 2), 0.75);
    const r = i === 0 ? FAN_RADIUS : FAN_RADIUS + 0.035 + (reach[j] - FAN_RADIUS - 0.035) * s;
    const y = FAN.y + Math.sin(a) * r;
    // as thick as the duct needs to be deep, and thinner up the fin
    const thick = 0.2 - 0.14 * THREE.MathUtils.smoothstep(y, 2.25, 3.2);
    const x = i === 0 ? thick - 0.035 : thick * Math.pow(1 - Math.pow(s, 2.4), 0.6);
    return [side * x, y, FAN.z + Math.cos(a) * r];
  }, !left);
}

// A wing's half from `root` to `tip`, each [x, y, z of the leading edge, chord, thickness]
function wing(root, tip, stations = 5) {
  const section = [[0, 0], [0.03, 0.55], [0.12, 0.92], [0.3, 1], [0.6, 0.68], [1, 0.04], [1, -0.04], [0.6, -0.68], [0.3, -1], [0.12, -0.92], [0.03, -0.55], [0, 0]];
  const g = sheet(stations, section.length, (i, j) => {
    const [x, y, z, chord, thick] = root.map((v, k) => v + (tip[k] - v) * i / (stations - 1));
    return [x, y + section[j][1] * thick / 2, z - section[j][0] * chord];
  }, tip[0] > root[0]);
  const end = new THREE.Shape(section.map(([c, t]) => new THREE.Vector2(c * tip[3], t * tip[4] / 2)));
  const cap = new THREE.ShapeGeometry(end).rotateY(Math.PI / 2).translate(tip[0], tip[1], tip[2]);
  if (tip[0] < root[0]) cap.index.array.reverse();
  cap.computeVertexNormals();
  cap.deleteAttribute('uv');
  return mergeGeometries([g, cap]);
}

/** Everything that is seen from outside and doesn't turn, but for the glass */
function buildHelicopterBodyGeometry() {
  const parts = [];
  const [DARK, RUBBER, STEEL] = [0x1d2126, 0x101214, 0x9a9fa6];

  hullSides().forEach((side, i) => {
    parts.push(livery(cutGeometry(side, side.skin), i === 0));
    parts.push(piece(cutEdges(side), RUBBER, 'matte'));
    const cowling = cutBody(COWLING, i === 0, range(0, Math.sqrt(3.95), 22), 18, null);
    parts.push(livery(cutGeometry(cowling, cowling.skin), i === 0));
    parts.push(livery(finGeometry(i === 0), i === 0));
  });

  // The duct through the fin, the tail gearbox in its middle and the vanes that hold it and straighten the air
  const duct = new THREE.CylinderGeometry(FAN_RADIUS, FAN_RADIUS, 0.332, 48, 1, true).rotateZ(Math.PI / 2);
  duct.index.array.reverse(); // seen from inside
  duct.computeVertexNormals();
  parts.push(piece(duct.translate(FAN.x, FAN.y, FAN.z), 0x5b6067, 'satin'));
  parts.push(piece(new THREE.CylinderGeometry(0.13, 0.15, 0.2, 20).rotateZ(Math.PI / 2).translate(0.06, FAN.y, FAN.z), DARK, 'satin'));
  for (let k = 0; k < 10; k++) {
    const vane = new THREE.BoxGeometry(0.09, FAN_RADIUS - 0.1, 0.014).translate(0.09, (FAN_RADIUS + 0.1) / 2, 0);
    parts.push(piece(vane.rotateX((k * 36 + 11) * Math.PI / 180).translate(0, FAN.y, FAN.z), DARK, 'satin'));
  }
  // The tail skid keeps it off the ground
  parts.push(piece(tube([[0, 1.1, -6.5], [0, 0.94, -6.75], [0, 0.9, -7.05]], 0.018, 10, 8), DARK));

  for (const x of [1, -1]) {
    parts.push(piece(wing([x * 0.1, 1.76, -5.02, 0.5, 0.07], [x * 1.365, 1.76, -5.1, 0.42, 0.05]), 0x101d3c, 'paint'));
    // Navigation lights: red on the left, green on the right
    parts.push(piece(new THREE.SphereGeometry(0.032, 10, 8).scale(1, 0.8, 1.9).translate(x * 1.38, 1.76, -5.24),
      x > 0 ? 0xff1a12 : 0x0cff5a, 'gloss', { lamp: LAMP.NAVIGATION }));

    // Skids, on two bows across under the belly, with a step along each side
    const skid = [[1.2, 0.36, 2.42], [1.2, 0.17, 2.2], [1.2, 0.06, 1.9], [1.2, 0.045, 1.5], [1.2, 0.045, 0], [1.2, 0.045, -1.5], [1.2, 0.045, -1.95]];
    parts.push(piece(tube(skid.map(([a, y, z]) => [x * a, y, z]), 0.045, 40, 10), DARK));
    for (const z of [1.94, -1.95]) {
      const y = z > 0 ? 0.39 : 0.045;
      parts.push(piece(new THREE.SphereGeometry(0.046, 10, 8).translate(x * 1.2, y - 0.03 * (z > 0), z > 0 ? 2.43 : z), DARK));
    }
    parts.push(piece(box(0.13, 0.035, 2.3, x * 1.15, 0.42, 0.42, 0.012), DARK, 'matte'));
    for (const z of [1.2, -0.95]) parts.push(piece(rod([x * 1.1, 0.4, z * 0.98], [x * 1.0, 0.47, z], 0.018), DARK));

    // Door handles & hinges
    for (const z of [0.72, 0.24]) parts.push(piece(box(0.03, 0.035, 0.15, x * (HULL.halfWidth(1.02, z) + 0.008), 1.02, z, 0.012), DARK, 'gloss'));
    // The rear door slides along a rail
    parts.push(piece(box(0.02, 0.025, 1.0, x * (HULL.halfWidth(1.06, -1.05) - 0.02), 1.06, -1.25, 0.008), STEEL, 'metal'));
  }
  for (const z of [1.25, -1.0]) {
    const bow = [[-1.2, 0.05, z], [-1.15, 0.26, z], [-0.98, 0.47, z], [-0.62, 0.575, z], [0, 0.585, z], [0.62, 0.575, z], [0.98, 0.47, z], [1.15, 0.26, z], [1.2, 0.05, z]];
    parts.push(piece(tube(bow, 0.042, 48, 10).translate(0, 0, 0), DARK));
  }

  // The turbine's exhaust & the air intakes' screens
  const pipe = new THREE.CylinderGeometry(0.135, 0.15, 0.5, 24, 1, true);
  const bore = new THREE.CylinderGeometry(0.12, 0.12, 0.5, 24, 1, true);
  bore.index.array.reverse();
  bore.computeVertexNormals();
  const lip = new THREE.RingGeometry(0.12, 0.135, 24).rotateX(-Math.PI / 2).translate(0, 0.25, 0);
  const plug = new THREE.CircleGeometry(0.12, 20).rotateX(-Math.PI / 2).translate(0, -0.1, 0);
  for (const [g, hex] of [[pipe, 0x6b625a], [bore, 0x0c0b0a], [lip, 0x8a7f74], [plug, 0x050505]]) {
    parts.push(piece(g.rotateX(-1.2).translate(0, 2.49, -2.12), hex, 'scorched'));
  }

  // The mast's fairing, the wire cutter, aerials, the pitot tubes and the lamps
  parts.push(piece(new THREE.CylinderGeometry(0.15, 0.3, 0.2, 24, 1).translate(0, 2.74, MAST.z), 0xc9ccd0, 'paint'));
  const blade = (x, y, z, height, chord, back) => {
    const s = new THREE.Shape([[0, 0], [chord, 0], [chord * 0.6 + back, height], [back, height]].map(([a, b]) => new THREE.Vector2(a, b)));
    return new THREE.ExtrudeGeometry(s, { depth: 0.014, bevelEnabled: false }).translate(0, 0, -0.007).rotateY(Math.PI / 2).translate(x, y, z);
  };
  parts.push(piece(blade(0, 2.66, -0.95, 0.2, 0.16, 0.08), 0xd8dade, 'satin'));
  parts.push(piece(blade(0, 2.05, -3.6, 0.22, 0.15, 0.09), 0xd8dade, 'satin'));
  parts.push(piece(blade(0, 2.17, 1.3, 0.16, 0.1, 0.05), DARK, 'satin'));
  for (const x of [0.2, -0.2]) parts.push(piece(rod([x, 0.99, 2.75], [x, 0.98, 3.2], 0.011, 0.008, 8), STEEL, 'metal'));
  const strobe = (x, y, z, hex, lamp) => parts.push(piece(new THREE.SphereGeometry(0.045, 12, 8).scale(1, 0.9, 1.2).translate(x, y, z), hex, 'gloss', { lamp }));
  strobe(0, 3.63, -7.44, 0xff2a16, LAMP.BEACON);
  strobe(0, 0.555, 0.15, 0xff2a16, LAMP.BEACON);
  strobe(0, 2.3, -7.42, 0xffffff, LAMP.STROBE);
  const lamp = new THREE.SphereGeometry(0.1, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.35, 1);
  parts.push(piece(lamp.rotateX(2.55).translate(0, 0.665, 2.33), 0xfff4e0, 'gloss', { lamp: LAMP.LANDING }));
  parts.push(piece(new THREE.TorusGeometry(0.1, 0.014, 8, 24).rotateX(Math.PI / 2).rotateX(2.55).translate(0, 0.665, 2.33), STEEL, 'metal'));
  return mergeGeometries(parts);
}

/** The panes, in the openings of the hull */
function buildHelicopterGlassGeometry() {
  const sides = hullSides().map((side) => cutGeometry(side, side.glass));
  return mergeGeometries(sides);
}

// ---------------------------------------------------------------------------------------------------------------------
// Inside
// ---------------------------------------------------------------------------------------------------------------------

const PANEL = { x: 0.3, y: 1.19, z: 1.99, tilt: 0.24 }; // the instruments, between the pilot and the middle

/** How the crew sits, for PersonRig.sit(): in the helicopter's space, left before right */
function crewSeating() {
  return CREW.map(({ seat, person, pilot = false }) => {
    const [x, z] = SEATS[seat];
    return {
      person,
      seat: new THREE.Vector3(x, SEAT_Y, z + 0.17),
      hands: pilot
        ? [new THREE.Vector3(x + 0.235, 1.1, z + 0.46), new THREE.Vector3(x - 0.03, 1.2, z + 0.5)] // collective & cyclic
        : [new THREE.Vector3(x + 0.12, SEAT_Y + 0.17, z + 0.5), new THREE.Vector3(x - 0.12, SEAT_Y + 0.17, z + 0.47)],
      feet: [1, -1].map((side) => new THREE.Vector3(x + side * (pilot ? 0.11 : 0.1), FLOOR + (pilot ? 0.12 : 0.085), z + (pilot ? 0.86 : 0.72))),
      footPitch: pilot ? -0.45 : 0,
      lookYaw: pilot ? 0 : x > 0 ? 0.55 : -0.45
    };
  });
}

function seatParts([x, z]) {
  const parts = [];
  const wide = z > 0.5 ? 0.5 : 0.42;
  const LEATHER = 0x2b2d31, INSERT = 0x8f8472, SHELL = 0x55595f;
  const leaning = (g) => g.rotateX(-0.16).translate(x, SEAT_Y, z);
  parts.push(piece(box(wide, 0.12, 0.48, x, SEAT_Y - 0.06, z + 0.25, 0.04), LEATHER, 'leather'));
  parts.push(piece(box(wide - 0.15, 0.02, 0.4, x, SEAT_Y + 0.003, z + 0.26, 0.008), INSERT, 'leather'));
  parts.push(piece(leaning(box(wide, 0.62, 0.1, 0, 0.27, 0, 0.05)), LEATHER, 'leather'));
  parts.push(piece(leaning(box(wide - 0.15, 0.5, 0.02, 0, 0.28, 0.052, 0.01)), INSERT, 'leather'));
  parts.push(piece(leaning(box(0.27, 0.17, 0.08, 0, 0.7, 0, 0.04)), LEATHER, 'leather'));
  parts.push(piece(leaning(box(wide - 0.03, 0.6, 0.03, 0, 0.27, -0.06, 0.02)), SHELL, 'satin'));
  parts.push(piece(box(wide - 0.12, SEAT_Y - 0.12 - FLOOR, 0.3, x, (SEAT_Y - 0.12 + FLOOR) / 2, z + 0.22, 0.02), SHELL, 'satin'));
  for (const side of [1, -1]) { // harness
    parts.push(piece(leaning(box(0.045, 0.5, 0.008, side * 0.1, 0.36, 0.066, 0.002)), 0x15161a, 'matte'));
  }
  return parts;
}

/** The cabin: its lining, floor, seats, instruments & controls. `heads` ({ position, quaternion }): who wears a headset */
function buildHelicopterCabinGeometry(heads = []) {
  const parts = [];
  const DARK = 0x17191c;
  for (const side of hullSides()) {
    const lining = cutGeometry(side, side.skin, LINING, (a, b, c) => Math.min(a.z, b.z, c.z) > BULKHEAD - 0.08);
    const g = piece(lining, 0xffffff);
    // Light above the doors' sills, dark below
    const colors = g.attributes.color, p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const dark = p.getY(i) < 1.06 || p.getZ(i) > 1.14;
      _color.set(dark ? 0x24272b : 0x9b978e);
      colors.setXYZ(i, _color.r, _color.g, _color.b);
    }
    parts.push(g);
  }
  const inside = (y, z) => Math.max(0.02, HULL.halfWidth(y, z) - LINING);
  parts.push(piece(sheet(15, 2, (i, j) => {
    const z = BULKHEAD - 0.05 + (2.3 - BULKHEAD) * i / 14;
    return [(j ? 1 : -1) * inside(FLOOR, z), FLOOR, z];
  }), 0x33363b, 'matte'));
  parts.push(piece(sheet(15, 2, (i, j) => {
    const y = FLOOR + (2.2 - FLOOR) * i / 14;
    return [(j ? 1 : -1) * inside(y, BULKHEAD), y, BULKHEAD];
  }, true), 0x6d6a64));
  for (const seat of SEATS) parts.push(...seatParts(seat));

  // The instrument panel on its pedestal, a hood over it, and the screens
  const { x, y, z, tilt } = PANEL;
  const onPanel = (g) => g.rotateX(tilt).translate(x, y, z);
  parts.push(piece(onPanel(box(0.76, 0.34, 0.1, 0, 0, 0.05, 0.03)), DARK, 'matte'));
  parts.push(piece(onPanel(box(0.82, 0.03, 0.26, 0, 0.185, 0.03, 0.014)), 0x0e0f11, 'matte'));
  parts.push(piece(box(0.3, 0.42, 0.26, x - 0.02, 0.9, z + 0.06, 0.03), DARK, 'matte'));
  parts.push(piece(box(0.17, 0.2, 0.62, 0.3, FLOOR + 0.1, 1.5, 0.03), DARK, 'matte')); // the console between the seats
  SCREENS.forEach(([px, py, w, h], i) => {
    const half = w / SCREEN_SCALE / 2, high = h / SCREEN_SCALE / 2;
    const screen = new THREE.PlaneGeometry(half * 2, high * 2).rotateY(Math.PI);
    const cx = [0.18, -0.2][i];
    parts.push(piece(onPanel(screen.translate(cx, 0.015, -0.0065)), 0xffffff, 'gloss', {
      lamp: LAMP.SCREEN,
      uvAt: (_x, _y, _z, k) => pictureUV(px + (k % 2) * w, py + (k > 1 ? h : 0))
    }));
    for (let k = 0; k < 6; k++) parts.push(piece(onPanel(box(0.022, 0.012, 0.01, cx + (k - 2.5) * 0.045, -0.135, -0.004, 0.003)), 0x4a4f56, 'satin'));
  });
  const radio = [0.3, FLOOR + 0.205, 1.62];
  for (let k = 0; k < 8; k++) {
    parts.push(piece(rod([radio[0] + (k % 2 ? 0.045 : -0.045), radio[1], radio[2] - (k >> 1) * 0.07], [radio[0] + (k % 2 ? 0.045 : -0.045), radio[1] + 0.022, radio[2] - (k >> 1) * 0.07], 0.013, 0.011, 10), 0x6a7078));
  }

  // The pilot's controls: the cyclic between the knees, the collective at the left hand and the pedals
  const [px, pz] = SEATS[0];
  const [left, right] = crewSeating()[0].hands;
  const grip = 0x0c0d0f;
  parts.push(piece(tube([[px, FLOOR, pz + 0.62], [px, FLOOR + 0.18, pz + 0.64], [px, right.y - 0.1, pz + 0.55]], 0.013, 14, 8), 0x3c4046, 'satin'));
  parts.push(piece(rod([px, right.y - 0.11, pz + 0.55], [px, right.y + 0.05, pz + 0.53], 0.02, 0.024), grip));
  parts.push(piece(rod([left.x, FLOOR + 0.14, pz + 0.1], [left.x, left.y - 0.02, left.z - 0.05], 0.016), 0x3c4046));
  parts.push(piece(rod([left.x, left.y - 0.03, left.z - 0.07], [left.x, left.y + 0.03, left.z + 0.07], 0.024), grip));
  for (const side of [1, -1]) {
    parts.push(piece(box(0.09, 0.15, 0.02, px + side * 0.11, FLOOR + 0.13, pz + 1.02, 0.01), 0x4a4e54, 'metal'));
    parts.push(piece(rod([px + side * 0.11, FLOOR, pz + 1.05], [px + side * 0.11, FLOOR + 0.13, pz + 1.03], 0.01), 0x4a4e54, 'metal'));
  }

  // Headsets: it is loud in there
  for (const { position, quaternion } of heads) {
    const band = new THREE.TorusGeometry(0.098, 0.011, 8, 20, Math.PI).scale(0.97, 1.43, 1.5).translate(0, 0.145, 0.03);
    const wear = (g, hex, finish) => parts.push(piece(g.applyQuaternion(quaternion).translate(position.x, position.y, position.z), hex, finish));
    wear(band, 0x15171a, 'satin');
    for (const side of [1, -1]) {
      wear(new THREE.CylinderGeometry(0.034, 0.04, 0.034, 16).rotateZ(-side * Math.PI / 2).scale(1, 1.25, 1).translate(side * 0.092, 0.135, 0.03), 0x1d4a34, 'satin');
    }
    wear(tube([[0.1, 0.12, 0.04], [0.095, 0.075, 0.1], [0.035, 0.055, 0.145]], 0.004, 10, 6), 0x15171a, 'satin');
    wear(new THREE.SphereGeometry(0.012, 8, 6).translate(0.03, 0.055, 0.147), 0x08090a, 'matte');
  }
  const cabin = mergeGeometries(parts);
  const { finish } = cabin.attributes;
  for (let i = 0; i < finish.count; i++) if (finish.getZ(i) === LAMP.NONE) finish.setZ(i, LAMP.CABIN); // it has a dim light at night
  return cabin;
}

// ---------------------------------------------------------------------------------------------------------------------
// The picture: paint, seams and lettering of both sides, and what the screens show
// ---------------------------------------------------------------------------------------------------------------------

const SCREEN_SCALE = 1000; // pixels per metre
const SCREENS = [[20, 1245, 340, 250], [380, 1245, 340, 250]]; // x, y, width & height in the picture

function paintSide(ctx, left) {
  const at = (z, y) => sidePixel(left, z, y);
  const line = (points, close = false) => {
    ctx.beginPath();
    points.forEach((p, i) => (i ? ctx.lineTo(...at(...p)) : ctx.moveTo(...at(...p))));
    if (close) ctx.closePath();
  };
  const smooth = (points) => new THREE.SplineCurve(points.map(([z, y]) => new THREE.Vector2(z, y))).getPoints(80).map((p) => [p.x, p.y]);
  const px = (metres) => metres * SCALE;
  const [x0, x1] = [0, PICTURE.width];
  const y0 = left ? 0 : PICTURE.side;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, y0, PICTURE.width, PICTURE.side);
  ctx.clip();

  // White above, navy below & up the fin, a yellow band between them
  ctx.fillStyle = '#d9dce0';
  ctx.fillRect(x0, y0, x1, PICTURE.side);
  const sweep = [[3.3, 0.93], [2.4, 0.86], [1.4, 0.92], [0.2, 1.02], [-1, 1.2], [-2.3, 1.5], [-3.8, 1.83], [-5, 2.08], [-6, 2.55], [-6.7, 3.2], [-7.2, 3.9]];
  const band = (offset, colour) => {
    line([...smooth(sweep.map(([z, y]) => [z - offset * 0.5, y + offset])), [-7.9, 3.9], [-7.9, 0.2], [3.4, 0.2]], true);
    ctx.fillStyle = colour;
    ctx.fill();
  };
  band(0.115, '#b9271f');
  band(0.09, '#d9dce0');
  band(0.065, '#f2a900');
  band(0, '#101d3c');

  // Seams between the panels
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(8, 10, 14, 0.5)';
  ctx.lineWidth = px(0.006);
  for (const seam of [
    [[-0.9, 0.5], [-0.98, 2.3]], [[-1.75, 0.6], [-1.75, 2.02]], [[-2.65, 1.2], [-2.65, 2.2]], [[-4.6, 1.3], [-4.6, 2.2]], [[-5.7, 1.3], [-5.7, 2.2]],
    [[-0.95, 1.94], [-2.9, 1.9]], [[0.35, 2.2], [0.35, 2.8]], [[-0.85, 2.1], [-0.85, 2.8]], [[-1.75, 2.05], [-1.75, 2.7]],
    [[-1.05, 1.02], [-1.62, 1.1], [-1.62, 1.62], [-1.05, 1.66], [-1.05, 1.02]], [[-6.55, 2.62], [-7.6, 2.62]]
  ]) {
    line(seam);
    ctx.stroke();
  }
  // Rivets down the boom
  ctx.fillStyle = 'rgba(8, 10, 14, 0.28)';
  for (const z of [-2.7, -4.55, -4.65, -5.65]) {
    for (let y = 1.45; y < 2.05; y += 0.045) {
      ctx.beginPath();
      ctx.arc(...at(z, y), px(0.005), 0, 7);
      ctx.fill();
    }
  }
  const outline = (opening, grow = 0) => line(roundedOutline(opening, grow), true);
  ctx.strokeStyle = 'rgba(8, 10, 14, 0.8)';
  ctx.lineWidth = px(0.01);
  for (const door of DOORS) {
    outline(door);
    ctx.stroke();
  }

  // The glass is bonded onto a black border
  ctx.fillStyle = '#0d0f12';
  for (const opening of WINDOWS) {
    outline(opening, opening === CHIN ? 0.02 : 0.035);
    ctx.fill();
  }

  // Air intakes: a mesh over a dark hole
  ctx.save();
  outline({ radius: 0.05, points: [[0.2, 2.33], [0.15, 2.5], [-0.62, 2.53], [-0.68, 2.36]] });
  ctx.fillStyle = '#0b0c0e';
  ctx.fill();
  ctx.clip();
  ctx.strokeStyle = '#4b5058';
  ctx.lineWidth = px(0.007);
  for (let k = -60; k < 60; k++) {
    for (const lean of [1, -1]) {
      line([[k * 0.026, 2.2], [k * 0.026 + lean * 0.5, 2.7]]);
      ctx.stroke();
    }
  }
  ctx.restore();
  // Louvres behind the turbine, and its soot
  ctx.fillStyle = '#1a1c20';
  for (let k = 0; k < 6; k++) {
    const [x, y] = at(-1.0 - k * 0.09, 2.45);
    ctx.fillRect(x - px(0.015), y, px(0.03), px(0.17));
  }
  const [sx, sy] = at(-2.35, 2.25);
  const soot = ctx.createRadialGradient(sx, sy, 0, sx, sy, px(0.5));
  soot.addColorStop(0, 'rgba(20, 16, 12, 0.45)');
  soot.addColorStop(1, 'rgba(20, 16, 12, 0)');
  ctx.fillStyle = soot;
  ctx.fillRect(sx - px(0.5), sy - px(0.5), px(1), px(1));

  // Lettering
  const write = (text, z, y, height, colour, { font = 'Arial, Helvetica, sans-serif', weight = 'bold', spacing = 0, turn = 0 } = {}) => {
    ctx.save();
    ctx.translate(...at(z, y));
    ctx.rotate(left ? -turn : turn);
    ctx.font = `${weight} ${Math.round(px(height) * 1.39)}px ${font}`; // capitals are 0.72 of the size
    ctx.letterSpacing = `${px(spacing).toFixed(1)}px`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = colour;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };
  write('SLOP NEW YORK', 0.62, 0.845, 0.12, '#f4f5f6', { weight: 'italic 900', spacing: 0.018 });
  write('N130NY', -3.75, 1.94, 0.13, '#101d3c', { spacing: 0.012, turn: -0.03 });
  write('SKY TOURS', -1.33, 1.4, 0.055, '#101d3c', { spacing: 0.008 });
  write('DANGER  TAIL ROTOR', -5.28, 1.67, 0.035, '#f2a900', { turn: -0.03 });
  write('NY', -7.22, 3.02, 0.24, '#f4f5f6', { weight: 'italic 900' });
  // A yellow ring round the tail rotor
  ctx.strokeStyle = '#f2a900';
  ctx.lineWidth = px(0.035);
  ctx.beginPath();
  ctx.arc(...at(FAN.z, FAN.y), px(FAN_RADIUS + 0.065), 0, Math.PI * 2);
  ctx.stroke();
  // Handles' recesses, the fuel cap & a static port
  ctx.fillStyle = 'rgba(8, 10, 14, 0.55)';
  for (const z of [0.72, 0.24]) {
    outline({ radius: 0.025, points: [[z - 0.075, 1.0], [z - 0.075, 1.04], [z + 0.075, 1.04], [z + 0.075, 1.0]] });
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(8, 10, 14, 0.6)';
  ctx.lineWidth = px(0.008);
  ctx.beginPath();
  ctx.arc(...at(-1.35, 1.24), px(0.055), 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

// Points along an opening's edge: an arc round each corner of the (convex) shape
function roundedOutline({ points, radius }, grow = 0) {
  const area = points.reduce((sum, [z, y], i) => sum + z * points[(i + 1) % points.length][1] - points[(i + 1) % points.length][0] * y, 0);
  const corners = area < 0 ? [...points].reverse() : points;
  const n = corners.length, out = [];
  const facing = (i) => {
    const [az, ay] = corners[(i + n) % n], [bz, by] = corners[(i + 1) % n];
    return Math.atan2(-(bz - az), by - ay); // out of the edge that starts at corner i
  };
  for (let i = 0; i < n; i++) {
    const from = facing(i - 1);
    let turn = facing(i) - from;
    while (turn < 0) turn += Math.PI * 2;
    if (turn > Math.PI) turn = 0;
    for (let k = 0; k <= 6; k++) {
      const a = from + turn * k / 6;
      out.push([corners[i][0] + Math.cos(a) * (radius + grow), corners[i][1] + Math.sin(a) * (radius + grow)]);
    }
  }
  return out;
}

// The primary flight display: horizon, speed, height & heading
function paintFlightDisplay(ctx, [x, y, w, h]) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.clip();
  ctx.fillStyle = '#1262b8';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#6b4a22';
  ctx.fillRect(0, h * 0.47, w, h);
  ctx.strokeStyle = ctx.fillStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.font = 'bold 13px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const cx = w / 2, cy = h * 0.47;
  for (let k = -3; k <= 3; k++) {
    const half = k === 0 ? w / 2 : k % 2 ? 14 : 30;
    ctx.beginPath();
    ctx.moveTo(cx - half, cy + k * 18);
    ctx.lineTo(cx + half, cy + k * 18);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(cx, cy, 78, Math.PI * 1.2, Math.PI * 1.8);
  ctx.stroke();
  ctx.fillStyle = 'rgba(6, 8, 12, 0.72)';
  ctx.fillRect(12, 18, 50, h - 74);
  ctx.fillRect(w - 66, 18, 54, h - 74);
  ctx.fillRect(70, h - 48, w - 140, 48);
  ctx.fillStyle = '#ffffff';
  for (let k = 0; k < 6; k++) {
    ctx.fillText(String(110 - k * 10), 38, 34 + k * 28);
    ctx.fillText(String(600 - k * 100), w - 38, 34 + k * 28);
  }
  ['33', 'N', '3', '6', 'E'].forEach((t, k) => ctx.fillText(t, 92 + k * 39, h - 22));
  ctx.strokeStyle = '#ffd21a';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(cx - 52, cy);
  ctx.lineTo(cx - 20, cy);
  ctx.lineTo(cx - 10, cy + 10);
  ctx.moveTo(cx + 52, cy);
  ctx.lineTo(cx + 20, cy);
  ctx.lineTo(cx + 10, cy + 10);
  ctx.stroke();
  ctx.restore();
}

// The other screen: Manhattan on a moving map, and the engine
function paintMapDisplay(ctx, [x, y, w, h]) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.clip();
  ctx.fillStyle = '#0a2340';
  ctx.fillRect(0, 0, w, h);
  const land = (points, colour) => {
    ctx.fillStyle = colour;
    ctx.beginPath();
    points.forEach(([a, b], i) => (i ? ctx.lineTo(a, b) : ctx.moveTo(a, b)));
    ctx.fill();
  };
  land([[0, 0], [150, 0], [96, 130], [60, 250], [0, 250]], '#27402c');
  land([[176, 0], [205, 0], [196, 60], [170, 150], [128, 222], [112, 216], [112, 180], [140, 80]], '#4c5a3a');
  land([[172, 38], [186, 42], [170, 90], [157, 86]], '#2f7a3a');
  land([[240, 0], [226, 70], [200, 150], [150, 250], [340, 250], [340, 0]], '#27402c');
  ctx.strokeStyle = '#ff4fd8';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(98, 236);
  ctx.lineTo(116, 150);
  ctx.lineTo(160, 30);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(122, 122);
  ctx.lineTo(113, 144);
  ctx.lineTo(126, 142);
  ctx.fill();
  ctx.fillStyle = 'rgba(6, 8, 12, 0.85)';
  ctx.fillRect(252, 0, 88, h);
  ctx.font = 'bold 12px Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ['TRQ', 'T4', 'N1', 'NR', 'FUEL'].forEach((name, k) => {
    const top = 24 + k * 46;
    ctx.fillStyle = '#dfe6ee';
    ctx.fillText(name, 262, top);
    ctx.fillStyle = '#27323f';
    ctx.fillRect(262, top + 11, 66, 8);
    ctx.fillStyle = k === 4 ? '#f2a900' : '#2ee06a';
    ctx.fillRect(262, top + 11, [44, 38, 56, 58, 40][k], 8);
  });
  ctx.restore();
}

function createPicture() {
  const canvas = document.createElement('canvas');
  canvas.width = PICTURE.width;
  canvas.height = PICTURE.height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  paintSide(ctx, true);
  paintSide(ctx, false);
  paintFlightDisplay(ctx, SCREENS[0]);
  paintMapDisplay(ctx, SCREENS[1]);
  const picture = new THREE.CanvasTexture(canvas);
  picture.colorSpace = THREE.SRGBColorSpace;
  picture.anisotropy = 8;
  return picture;
}

// ---------------------------------------------------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Everything but the glass & the blades. userData: how brightly each LAMP shines, and `city`, the light of the streets below on
 * the paint, which the lights in the game are too few for
 */
function createHelicopterMaterial() {
  const material = new THREE.MeshStandardNodeMaterial();
  const finish = attribute('finish', 'vec3');
  const lamps = uniform(new THREE.Vector4());
  const landing = uniform(0), cabin = uniform(0), city = uniform(0);
  const lamp = finish.z.add(0.5).floor().toVarying('vHelicopterLamp').setInterpolation('flat');
  const paint = texture(createPicture(), uv()).rgb.mul(attribute('color', 'vec3'));
  const level = select(lamp.lessThan(0.5), city, select(lamp.lessThan(1.5), lamps.x, select(lamp.lessThan(2.5), lamps.y,
    select(lamp.lessThan(3.5), lamps.z, select(lamp.lessThan(4.5), lamps.w, select(lamp.lessThan(5.5), landing, cabin))))));
  material.colorNode = paint.mul(select(lamp.greaterThan(0.5).and(lamp.lessThan(1.5)), 0.05, 1));
  material.emissiveNode = paint.mul(level).mul(mix(vec3(1), vec3(1, 0.78, 0.55), lamp.greaterThan(5.5).select(1, 0)));
  material.roughnessNode = finish.x;
  material.metalnessNode = finish.y;
  material.userData = { lamps: lamps.value, landing, cabin, city };
  return material;
}

/** Tinted acrylic: it reflects more the flatter it is looked at, and lets the rest through */
function createHelicopterGlassMaterial() {
  const material = new THREE.MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.04, metalness: 0 });
  material.colorNode = vec3(0.012, 0.016, 0.017);
  const grazing = float(1).sub(abs(dot(normalView, positionViewDirection)).clamp());
  const tint = grazing.mul(0.16).add(0.2); // a longer way through it
  const mirrored = grazing.pow(5).mul(0.96).add(0.04);
  material.opacityNode = float(1).sub(float(1).sub(tint).mul(float(1).sub(mirrored)));
  // Blending dims what is lit by the opacity, but a reflection has its full strength already
  material.outputNode = vec4(output.rgb.div(max(output.a, 0.05)), output.a);
  return material;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rotors
// ---------------------------------------------------------------------------------------------------------------------

/** What turns with the main rotor but isn't blurred: the mast, the swashplate & the star that holds the blades */
function buildHelicopterMainRotorGeometry() {
  const parts = [
    piece(new THREE.CylinderGeometry(0.06, 0.07, 0.62, 16).translate(0, -0.27, 0), 0x8d9299, 'metal'),
    piece(new THREE.CylinderGeometry(0.2, 0.22, 0.05, 24).translate(0, -0.27, 0), 0x3a3e44, 'metal'),
    piece(new THREE.CylinderGeometry(0.15, 0.17, 0.09, 24).translate(0, 0.0, 0), 0x2a2d32, 'satin'),
    piece(new THREE.SphereGeometry(0.1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.55, 1).translate(0, 0.045, 0), 0x9a9fa6, 'metal')
  ];
  for (let k = 0; k < MAIN_ROTOR.blades; k++) {
    const turn = (g) => g.rotateY(k * 2 * Math.PI / MAIN_ROTOR.blades);
    parts.push(piece(turn(box(0.56, 0.05, 0.13, 0.36, 0.012, 0, 0.015)), 0x23262b, 'satin'));
    parts.push(piece(turn(box(0.2, 0.1, 0.16, 0.62, 0.02, 0, 0.02)), 0x6c7178, 'metal'));
    parts.push(piece(turn(rod([0.19, -0.27, 0.1], [0.56, -0.02, 0.11], 0.013)), 0x9a9fa6, 'metal'));
    parts.push(piece(turn(box(0.1, 0.035, 0.05, 0.56, -0.02, 0.09, 0.01)), 0x6c7178, 'metal'));
  }
  return mergeGeometries(parts);
}

/** The hub of the tail rotor, which turns about x */
function buildHelicopterTailRotorGeometry() {
  return mergeGeometries([
    piece(new THREE.CylinderGeometry(0.135, 0.15, 0.07, 24).rotateZ(Math.PI / 2), 0x2a2d32, 'satin'),
    piece(new THREE.SphereGeometry(0.13, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.5, 1).rotateZ(Math.PI / 2).translate(-0.035, 0, 0), 0x767c84, 'metal')
  ]);
}

// The rotors' blades (radii in m from the shaft). Like all French helicopters' the main rotor turns clockwise, seen from
// above (`direction`), at 390 rpm; the tail rotor at 3568. Under lift the main one's blades cone up a little. `thickness` is
// how deep a blade looks seen edge-on: its own thickness plus its chord's rise at the blades' pitch.
const MAIN_ROTOR = {
  blades: 3, inner: 0.6, tip: 5.345, gripTo: 0.95, gripChord: 0.17, chord: 0.35, thickness: 0.05, direction: -1,
  tipPaint: 5.05, coning: 0.045, rate: 2 * Math.PI * 6.5
};
const TAIL_ROTOR = {
  blades: 10, inner: 0.14, tip: 0.492, gripTo: 0, gripChord: 0.07, chord: 0.07, thickness: 0.05, direction: 1,
  tipPaint: 1, coning: 0, rate: 2 * Math.PI * 59.5
};

/**
 * A rotor's blades as a disc turning about its +y (or the other way round, `direction`), seen as a camera sees spinning blades: each point is as opaque as
 * the share of the frame's exposure a blade spends over it. Sharp blades tens of degrees apart in successive frames
 * strobe; smeared over the angle they turn while the frame is exposed (`sweep`, set each frame), they trail into
 * blurred sectors, darker towards the hub, where a blade covers more of each circle, and once they turn further than
 * the gap between them, into a faint even disc. Seen edge-on, the blades' depth makes the disc a dark line.
 */
function createRotorDisc(spec) {
  const geometry = new THREE.RingGeometry(spec.inner, spec.tip + 0.05, 96, 1).rotateX(-Math.PI / 2);
  const position = geometry.attributes.position;
  for (let i = 0; i < position.count; i++) {
    position.setY(i, Math.hypot(position.getX(i), position.getZ(i)) * Math.tan(spec.coning));
  }
  geometry.computeVertexNormals();

  const sweep = uniform(0);
  const material = new THREE.MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    roughness: 0.55,
    metalness: 0.0
  });

  const p = positionLocal;
  const r = length(p.xz);
  // Angle in the direction the rotor turns: the blades sat at smaller angles earlier in the exposure
  const angle = atan(p.z.negate(), p.x).mul(spec.direction);
  const period = float((2 * Math.PI) / spec.blades);
  // A slanting view ray passes through a blade's depth too, which widens the blade along its path: seen edge-on,
  // most of what shows is the blades' leading & trailing edges, which face along that path rather than up
  const view = normalize(modelWorldMatrixInverse.mul(vec4(cameraPosition, 1.0)).xyz.sub(p));
  const path = vec2(p.z.negate(), p.x).div(r);
  const edges = abs(dot(view.xz, path)).div(max(abs(view.y), 0.05)).mul(spec.thickness);
  const surface = select(r.lessThan(spec.gripTo), float(spec.gripChord), float(spec.chord));
  const chord = surface.add(edges);
  const half = min(chord.div(r).mul(0.5), period.mul(0.5));
  const face = vec3(0.0, sign(view.y), 0.0);
  const edge = vec3(path.x, 0.0, path.y).mul(sign(dot(view.xz, path)));
  material.normalNode = transformNormalToView(normalize(mix(face, edge, edges.div(chord))));
  // Share of the angle from 0 to x that the blades cover
  const covered = (x) => {
    const turns = round(x.div(period));
    return turns.mul(half.mul(2.0)).add(clamp(x.sub(turns.mul(period)), half.negate(), half));
  };
  const exposure = max(sweep, 0.001);
  const coverage = covered(angle.add(exposure)).sub(covered(angle)).div(exposure);
  const tipEdge = fwidth(r);
  material.opacityNode = coverage.mul(smoothstep(tipEdge.negate().add(spec.tip), tipEdge.add(spec.tip), r).oneMinus());
  // Matte anthracite blades with high-visibility yellow tips
  material.colorNode = mix(color(0x1e232a), color(0xffbe28), smoothstep(spec.tipPaint, spec.tipPaint + 0.07, r));

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'RotorDisc';
  return { mesh, sweep };
}

export {
  MAST,
  FAN,
  MAIN_ROTOR,
  TAIL_ROTOR,
  LANDING_LIGHT,
  crewSeating,
  buildHelicopterBodyGeometry,
  buildHelicopterCabinGeometry,
  buildHelicopterGlassGeometry,
  buildHelicopterMainRotorGeometry,
  buildHelicopterTailRotorGeometry,
  createHelicopterMaterial,
  createHelicopterGlassMaterial,
  createRotorDisc
};
