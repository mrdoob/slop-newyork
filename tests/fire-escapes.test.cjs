const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const fireEscapesSource = readFileSync(join(__dirname, '../js/fire-escapes.js'), 'utf8');

// Numeric TSL + 2x2 pixel-quad harness so hardware derivatives (dFdx, dFdy, fwidth) and WGSL
// derivative uniformity rules are tested directly on the production TSL node graph.
const shaderState = {
  quad: null, // Array of 4 vertex/fragment sample contexts: [p00, p10, p01, p11]
  stage: 'fragment',
  branchDepth: 0,
  derivativesInBranch: 0,
  totalDerivatives: 0,
  varyingCache: null
};

const toQuad = (v) => {
  if (v instanceof QuadNode) return v.eval();
  if (typeof v === 'number') return [[v], [v], [v], [v]];
  if (Array.isArray(v) && typeof v[0] === 'number') return [v.slice(), v.slice(), v.slice(), v.slice()];
  return v;
};

const mapQuad = (a, fn) => toQuad(a).map((lane, q) => lane.map((x, c) => fn(x, q, c)));
const zipQuad = (a, b, fn) => {
  const qa = toQuad(a), qb = toQuad(b);
  return [0, 1, 2, 3].map((q) => {
    const la = qa[q], lb = qb[q];
    const n = Math.max(la.length, lb.length);
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = fn(la[i % la.length], lb[i % lb.length]);
    return out;
  });
};

class QuadNode {
  constructor(fn) {
    this._fn = typeof fn === 'function' ? fn : () => fn;
  }
  eval() { return this._fn(); }
  get x() { return new QuadNode(() => toQuad(this).map((v) => [v[0]])); }
  get y() { return new QuadNode(() => toQuad(this).map((v) => [v[1]])); }
  get z() { return new QuadNode(() => toQuad(this).map((v) => [v[2]])); }
  get w() { return new QuadNode(() => toQuad(this).map((v) => [v[3]])); }
  get xy() { return new QuadNode(() => toQuad(this).map((v) => [v[0], v[1]])); }
  get xz() { return new QuadNode(() => toQuad(this).map((v) => [v[0], v[2]])); }
  add(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => x + y)); }
  sub(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => x - y)); }
  mul(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => x * y)); }
  div(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => x / y)); }
  negate() { return this.mul(-1); }
  min(b) { return new QuadNode(() => zipQuad(this, b, Math.min)); }
  max(b) { return new QuadNode(() => zipQuad(this, b, Math.max)); }
  and(b) { return this.mul(b); }
  greaterThan(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => (x > y ? 1 : 0))); }
  lessThan(b) { return new QuadNode(() => zipQuad(this, b, (x, y) => (x < y ? 1 : 0))); }
  dFdx() {
    return new QuadNode(() => {
      shaderState.totalDerivatives++;
      if (shaderState.branchDepth > 0) shaderState.derivativesInBranch++;
      const q = toQuad(this);
      const d0 = q[0].map((_, c) => q[1][c] - q[0][c]);
      const d1 = q[2].map((_, c) => q[3][c] - q[2][c]);
      return [d0, d0.slice(), d1, d1.slice()];
    });
  }
  dFdy() {
    return new QuadNode(() => {
      shaderState.totalDerivatives++;
      if (shaderState.branchDepth > 0) shaderState.derivativesInBranch++;
      const q = toQuad(this);
      const d0 = q[0].map((_, c) => q[2][c] - q[0][c]);
      const d1 = q[1].map((_, c) => q[3][c] - q[1][c]);
      return [d0, d1, d0.slice(), d1.slice()];
    });
  }
  toVar() {
    let slot = shaderState.quad ? toQuad(this).map((v) => v.slice()) : null;
    const variable = new QuadNode(() => (slot ? slot.map((v) => v.slice()) : toQuad(this)));
    variable.assign = (rhs) => { slot = toQuad(rhs).map((v) => v.slice()); };
    return variable;
  }
}

const wrap = (v) => (v instanceof QuadNode ? v : new QuadNode(toQuad(v)));

const tslStub = {
  Fn: (builder) => (...args) => new QuadNode(() => toQuad(builder(args.map(wrap)))),
  If: (cond, body) => {
    let matched = toQuad(cond)[0][0] > 0;
    if (matched) {
      shaderState.branchDepth++;
      try { body(); } finally { shaderState.branchDepth--; }
    }
    const chain = {
      ElseIf(c, b) {
        if (!matched && toQuad(c)[0][0] > 0) {
          matched = true;
          shaderState.branchDepth++;
          try { b(); } finally { shaderState.branchDepth--; }
        }
        return chain;
      },
      Else(b) {
        if (!matched) {
          matched = true;
          shaderState.branchDepth++;
          try { b(); } finally { shaderState.branchDepth--; }
        }
        return chain;
      }
    };
    return chain;
  },
  float: (v) => wrap(v),
  vec2: (...args) => new QuadNode(() => {
    const qs = args.map(toQuad);
    return [0, 1, 2, 3].map((q) => qs.flatMap((x) => x[q]).slice(0, 2));
  }),
  vec3: (...args) => new QuadNode(() => {
    const qs = args.map(toQuad);
    return [0, 1, 2, 3].map((q) => {
      const flat = qs.flatMap((x) => x[q]);
      return flat.length === 1 ? [flat[0], flat[0], flat[0]] : flat.slice(0, 3);
    });
  }),
  vec4: (...args) => new QuadNode(() => {
    const qs = args.map(toQuad);
    return [0, 1, 2, 3].map((q) => {
      const flat = qs.flatMap((x) => x[q]);
      return flat.length === 1 ? [flat[0], flat[0], flat[0], flat[0]] : flat.slice(0, 4);
    });
  }),
  attribute: (name) => new QuadNode(() => shaderState.quad.map((s) => s.attrs[name])),
  positionGeometry: new QuadNode(() => shaderState.quad.map((s) => s.positionGeometry)),
  positionLocal: new QuadNode(() => shaderState.quad.map((s) => s.positionGeometry)),
  normalGeometry: new QuadNode(() => shaderState.quad.map((s) => s.normalGeometry)),
  normalLocal: { assign() {} },
  cameraPosition: new QuadNode(() => toQuad([3, 2, 12])),
  screenCoordinate: new QuadNode(() => toQuad([0.5, 0.5])),
  length: (a) => new QuadNode(() => toQuad(a).map((v) => [Math.hypot(...v)])),
  varying: (node, name) => {
    const key = name || Symbol('varying');
    return new QuadNode(() => {
      if (shaderState.varyingCache && shaderState.varyingCache.has(key)) {
        return shaderState.varyingCache.get(key);
      }
      const prev = shaderState.stage;
      shaderState.stage = 'vertex';
      const val = toQuad(node).map((v) => v.slice());
      shaderState.stage = prev;
      if (shaderState.varyingCache) shaderState.varyingCache.set(key, val);
      return val;
    });
  },
  vertexStage: (node) => new QuadNode(() => {
    const prev = shaderState.stage;
    shaderState.stage = 'vertex';
    const val = toQuad(node).map((v) => v.slice());
    shaderState.stage = prev;
    return val;
  }),
  abs: (a) => new QuadNode(() => mapQuad(a, Math.abs)),
  floor: (a) => new QuadNode(() => mapQuad(a, Math.floor)),
  fract: (a) => new QuadNode(() => mapQuad(a, (x) => x - Math.floor(x))),
  mod: (a, b) => new QuadNode(() => zipQuad(a, b, (x, y) => x - y * Math.floor(x / y))),
  step: (edge, x) => new QuadNode(() => zipQuad(edge, x, (e, v) => (v < e ? 0 : 1))),
  fwidth: (a) => new QuadNode(() => {
    const n = wrap(a);
    return tslStub.abs(n.dFdx()).add(tslStub.abs(n.dFdy())).eval();
  }),
  max: (...args) => args.map(wrap).reduce((acc, cur) => new QuadNode(() => zipQuad(acc, cur, Math.max))),
  min: (...args) => args.map(wrap).reduce((acc, cur) => new QuadNode(() => zipQuad(acc, cur, Math.min))),
  mix: (a, b, t) => new QuadNode(() => {
    const qa = toQuad(a), qb = toQuad(b), qt = toQuad(t);
    return [0, 1, 2, 3].map((q) => {
      const la = qa[q], lb = qb[q], lt = qt[q];
      const n = Math.max(la.length, lb.length, lt.length);
      const out = new Array(n);
      for (let i = 0; i < n; i++) {
        const u = la[i % la.length], v = lb[i % lb.length], k = lt[i % lt.length];
        out[i] = u + (v - u) * k;
      }
      return out;
    });
  }),
  clamp: (x, lo, hi) => new QuadNode(() => {
    const qx = toQuad(x), qlo = toQuad(lo), qhi = toQuad(hi);
    return [0, 1, 2, 3].map((q) => qx[q].map((v, i) => Math.min(qhi[q][i % qhi[q].length], Math.max(qlo[q][i % qlo[q].length], v))));
  })
};

const filteredPulseStub = tslStub.Fn(([x, a, b, w]) => {
  const p = tslStub.float(x).toVar();
  const lo = tslStub.float(a).toVar();
  const hi = tslStub.float(b).toVar();
  const hw = tslStub.max(tslStub.float(w), 0.0001).mul(0.5).toVar();
  const integral = (t) => tslStub.floor(t).mul(hi.sub(lo)).add(tslStub.clamp(tslStub.fract(t), lo, hi).sub(lo));
  return integral(p.add(hw)).sub(integral(p.sub(hw))).div(hw.mul(2.0));
});

// Minimal geometry/math stubs sufficient to run escapeGeometry() and createFireEscapes() without WebGPU.
class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
}

class Sphere {
  constructor(center = new Vector3(), radius = -1) {
    this.center = center;
    this.radius = radius;
  }
}

class BufferAttribute {
  constructor(array, itemSize) {
    this.array = array instanceof Float32Array || array instanceof Uint16Array || array instanceof Uint32Array
      ? array
      : new Float32Array(array);
    this.itemSize = itemSize;
    this.count = this.array.length / itemSize;
    this.usage = 0;
    this.updateRanges = [];
  }
  setUsage(u) { this.usage = u; return this; }
  clearUpdateRanges() { this.updateRanges.length = 0; }
  addUpdateRange(start, count) { this.updateRanges.push([start, count]); }
  set needsUpdate(v) {}
  setXYZW(i, ...values) { this.array.set(values, i * this.itemSize); }
}

class Float32BufferAttribute extends BufferAttribute {
  constructor(array, itemSize) {
    super(array instanceof Float32Array ? array : new Float32Array(array), itemSize);
  }
}

class InstancedBufferAttribute extends BufferAttribute {}

class BufferGeometry {
  constructor() {
    this.attributes = {};
    this.index = null;
    this.boundingBox = null;
    this.boundingSphere = null;
  }
  setAttribute(name, attr) { this.attributes[name] = attr; return this; }
  getAttribute(name) { return this.attributes[name]; }
  setIndex(idx) {
    this.index = idx instanceof BufferAttribute ? idx : new BufferAttribute(new Uint16Array(idx), 1);
    return this;
  }
}

class Object3D {
  constructor() {
    this.position = new Vector3();
    this.rotation = new Vector3();
    this.matrix = new Float32Array(16);
    this.children = [];
    this.userData = {};
    this.visible = true;
    this.matrixAutoUpdate = true;
    this.matrixWorldAutoUpdate = true;
  }
  add(child) { this.children.push(child); return this; }
  updateMatrix() {
    const ry = this.rotation.y;
    const c = Math.cos(ry), s = Math.sin(ry);
    this.matrix.set([
      c, 0, -s, 0,
      0, 1, 0, 0,
      s, 0, c, 0,
      this.position.x, this.position.y, this.position.z, 1
    ]);
  }
}

class MeshStandardNodeMaterial {
  constructor(opts = {}) { Object.assign(this, opts); }
}

class InstancedMesh extends Object3D {
  constructor(geometry, material, count) {
    super();
    this.isInstancedMesh = true;
    this.geometry = geometry;
    this.material = material;
    this.maxCount = count;
    this.count = count;
    this.instanceMatrix = new InstancedBufferAttribute(new Float32Array(count * 16), 16);
  }
  setMatrixAt(index, matrix) {
    this.instanceMatrix.array.set(matrix, index * 16);
  }
}

const threeStub = {
  BufferGeometry,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  MeshStandardNodeMaterial,
  InstancedMesh,
  Object3D,
  Sphere,
  DoubleSide: 2,
  DynamicDrawUsage: 35048
};

const {
  landingGeometry,
  escapeGeometry,
  createFireEscapeMaterial,
  createFireEscapes
} = loadModule(fireEscapesSource, {
  imports: {
    'three/webgpu': threeStub,
    'three/tsl': tslStub,
    './tsl-materials.js': { filteredPulse: filteredPulseStub, pickNode: () => wrap([0, 0, 0]), withPreviousPosition: (position) => position },
    './batching.js': loadModule(readFileSync(join(__dirname, '../js/batching.js'), 'utf8'), {
      imports: { 'three/webgpu': {}, 'three/addons/utils/BufferGeometryUtils.js': {} }
    })
  },
  filename: 'js/fire-escapes.js'
});

function evalSample(node, baseSample, dxSample = {}, dySample = {}) {
  const make = (over) => ({
    positionGeometry: over.positionGeometry || baseSample.positionGeometry,
    normalGeometry: over.normalGeometry || baseSample.normalGeometry,
    attrs: { ...baseSample.attrs, ...(over.attrs || {}) }
  });
  const p00 = make({});
  const p10 = make(dxSample);
  const p01 = make(dySample);
  const p11 = make({
    positionGeometry: p00.positionGeometry.map((v, i) => v + (p10.positionGeometry[i] - v) + (p01.positionGeometry[i] - v)),
    normalGeometry: p00.normalGeometry,
    attrs: p00.attrs
  });
  shaderState.quad = [p00, p10, p01, p11];
  shaderState.stage = 'fragment';
  shaderState.branchDepth = 0;
  shaderState.derivativesInBranch = 0;
  shaderState.totalDerivatives = 0;
  shaderState.varyingCache = new Map();
  try {
    return node.eval()[0];
  } finally {
    shaderState.quad = null;
  }
}

const shapes = { landingGeometry: landingGeometry(), escapeGeometry: escapeGeometry() };
// The vertices as shader samples, for instance attributes `size` & `place`
const verticesOf = (geometry) => {
  const { position, normal, escapePart, escapeBars } = geometry.attributes;
  const at = ({ array, itemSize }, i) => Array.from(array.subarray(i * itemSize, (i + 1) * itemSize));
  return Array.from({ length: position.count }, (_, i) => ({ position: at(position, i), normal: at(normal, i), part: at(escapePart, i), bars: at(escapeBars, i) }));
};
const sampleOf = (v, size, place) => ({
  positionGeometry: v.position, normalGeometry: v.normal,
  attrs: { escapePart: v.part, escapeBars: v.bars, escapeSize: size, escapePlace: place }
});
const FLIGHT = 1, LOWEST = 2, HIGHEST = 3;

test('every quad has one kind, landing & use, and unit normals', () => {
  for (const [name, geometry] of Object.entries(shapes)) {
    const vertices = verticesOf(geometry);
    assert.equal(vertices.length % 4, 0);
    for (let i = 0; i < vertices.length; i += 4) {
      for (const v of vertices.slice(i, i + 4)) {
        assert.equal(v.bars[2], vertices[i].bars[2], name);
        assert.deepEqual(v.part.slice(0, 2), vertices[i].part.slice(0, 2), name);
        assert.ok(Math.abs(Math.hypot(...v.normal) - 1) < 1e-5, name);
      }
    }
  }
});

test('positionNode ends every flight on the next landing and hides what an escape does not have', () => {
  const material = createFireEscapeMaterial();
  const storey = 3.85, landings = 4, climb = 5;
  const move = (v, level, roof = climb) => evalSample(material.positionNode, sampleOf(v, [storey, landings, roof, 4.4], [1, 0, level, 0.3]));
  const vertices = verticesOf(shapes.landingGeometry);

  for (let level = 0; level < landings; level++) {
    const placed = (use, roof) => vertices.filter((v) => v.part[1] === use).map((v) => move(v, level, roof));
    const hidden = (points) => points.every((p) => Math.hypot(...p) < 1e-9);
    assert.equal(hidden(placed(FLIGHT)), level === landings - 1, 'no flight up from the highest');
    assert.equal(hidden(placed(LOWEST)), level !== 0, 'a drop ladder from the lowest');
    assert.equal(hidden(placed(HIGHEST)), level !== landings - 1, 'a roof ladder from the highest');
    assert.ok(hidden(placed(HIGHEST, 0)), 'or none');
    if (level === landings - 1) continue;
    // The steps climb from one deck to the next, forth and back by turns
    const steps = vertices.filter((v) => v.part[1] === FLIGHT && v.normal[1] === 1).map((v) => move(v, level)).sort((a, b) => a[1] - b[1]);
    assert.ok(steps[0][1] > level * storey && steps.at(-1)[1] < (level + 1) * storey);
    assert.equal(Math.sign(steps.at(-1)[0] - steps[0][0]), level % 2 ? -1 : 1);
  }
  // The balcony is as wide as asked
  const deck = vertices.filter((v) => v.part[1] === 0).map((v) => move(v, 1)[0]);
  assert.ok(Math.abs(Math.max(...deck) - 2.2) < 0.05 && Math.abs(Math.min(...deck) + 2.2) < 0.05);
});

test('opacityNode keeps derivatives out of branches (WGSL uniformity) and coverage within 0..1', () => {
  const material = createFireEscapeMaterial();
  const kinds = new Map();
  for (const geometry of Object.values(shapes)) {
    const vertices = verticesOf(geometry);
    for (let i = 0; i < vertices.length; i += 4) kinds.set(vertices[i].bars[2], vertices.slice(i, i + 4));
  }
  assert.equal(kinds.size, 8);
  for (const [kind, [a, b, c, d]] of kinds) {
    for (const seed of [0.2, 0.6, 0.9]) {
      const between = (s, t) => {
        const lerp = (key) => a[key].map((v, i) => v + (b[key][i] - v) * s * (1 - t) + (c[key][i] - v) * s * t + (d[key][i] - v) * (1 - s) * t);
        return sampleOf({ position: lerp('position'), normal: a.normal, part: lerp('part'), bars: lerp('bars') }, [3.7, 5, 4, 4.4], [1, 0, 0, seed]);
      };
      for (const [s, t] of [[0.13, 0.2], [0.5, 0.52], [0.81, 0.9]]) {
        const [alpha] = evalSample(material.opacityNode, between(s, t), between(s + 0.004, t), between(s, t + 0.004));
        assert.equal(shaderState.derivativesInBranch, 0, `kind ${kind}`);
        assert.ok(alpha >= 0 && alpha <= 1, `kind ${kind}: ${alpha}`);
        if (kind === 0) assert.equal(alpha, 1, 'boxes are solid');
      }
    }
  }
});

test('createFireEscapes casts shadows only near, shows only occupied far cells, and bounds its instances', () => {
  const group = new Object3D();
  const sys = createFireEscapes(group);

  const [nearMesh, midMesh, ...farMeshes] = group.children;
  assert.equal(nearMesh.castShadow, true);
  assert.equal(midMesh.castShadow, true);
  assert.equal(nearMesh.frustumCulled, true);
  for (const m of farMeshes) {
    assert.equal(m.castShadow, false, 'distant fire escapes do not rasterize into shadow cascades');
    assert.equal(m.frustumCulled, true);
  }

  // Case 1: Empty stream region -> far cells hidden
  sys.begin(120, -340);
  sys.end();
  for (const m of farMeshes) {
    assert.equal(m.count, 0);
    assert.equal(m.visible, false);
  }

  // Case 2: Populated stream region around (focusX = 50, focusZ = -80)
  sys.begin(50, -80);
  const placements = [
    { x: 60, y: 4.5, z: -70, landings: 4, climb: 4, width: 4.2, seed: 0.5, storey: 3.5, facing: 0 },       // d = 14.1 m -> near
    { x: 140, y: 5.0, z: -20, landings: 4, climb: 4, width: 4.2, seed: 0.5, storey: 3.6, facing: 1.57 }, // d = 108.2 m -> mid (<= 115 m)
    { x: -350, y: 4.2, z: -420, landings: 4, climb: 4, width: 4.2, seed: 0.5, storey: 3.5, facing: 0 },    // NW far cell
    { x: -320, y: 4.8, z: -390, landings: 4, climb: 4, width: 4.2, seed: 0.5, storey: 3.5, facing: 3.14 }, // same NW far cell
    { x: 430, y: 4.5, z: 310, landings: 4, climb: 4, width: 4.2, seed: 0.5, storey: 3.5, facing: 0 }       // SE far cell
  ];
  for (const p of placements) sys.add(p);
  sys.end();

  assert.equal(nearMesh.count, 4, 'escapes within 70 m are drawn landing by landing');
  assert.equal(midMesh.count, 1, 'those within 115 m as planes that cast shadows');

  const visibleFar = farMeshes.filter((m) => m.visible);
  assert.equal(visibleFar.length, 2, 'only the 2 occupied 280 m cells are visible; 14 empty cells are skipped');
  assert.equal(visibleFar.reduce((s, m) => s + m.count, 0), 3);

  // Every visible bucket's boundingSphere must enclose its instances and stay compact enough for frustum culling
  for (const m of visibleFar) {
    assert.ok(m.boundingSphere.radius > 0 && m.boundingSphere.radius < 220);
  }
  // and so must the two near ones
  [nearMesh, midMesh].forEach((mesh, i) => {
    const p = placements[i], { center, radius } = mesh.boundingSphere;
    assert.ok(Math.hypot(p.x - center.x, p.y + 3 * p.storey - center.y, p.z - center.z) <= radius);
  });
});
