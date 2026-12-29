const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const G_BUFFER_LAYER = 4;
const DEFERRED_LAYER = 5;
const FORWARD_LAYER = 6;

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { Object.assign(this, { x, y, z }); }
  copy(v) { return Object.assign(this, { x: v.x, y: v.y, z: v.z }); }
  distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
  dot(v) { return this.x * v.x + this.y * v.y + this.z * v.z; }
}

class Box3 {
  constructor(min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)) { this.min = min; this.max = max; }
  copy(b) { this.min = new Vector3().copy(b.min); this.max = new Vector3().copy(b.max); return this; }
  applyMatrix4() { return this; }
  isEmpty() { return this.max.x < this.min.x; }
  union(b) {
    for (const k of ['x', 'y', 'z']) {
      this.min[k] = Math.min(this.min[k], b.min[k]);
      this.max[k] = Math.max(this.max[k], b.max[k]);
    }
    return this;
  }
  expandByScalar(s) {
    for (const k of ['x', 'y', 'z']) { this.min[k] -= s; this.max[k] += s; }
    return this;
  }
  getCenter(v) { for (const k of ['x', 'y', 'z']) v[k] = (this.min[k] + this.max[k]) / 2; return v; }
  getSize(v) { for (const k of ['x', 'y', 'z']) v[k] = this.max[k] - this.min[k]; return v; }
  distanceToPoint(p) { return Math.hypot(...['x', 'y', 'z'].map((k) => Math.max(this.min[k] - p[k], 0, p[k] - this.max[k]))); }
}

class Layers {
  constructor() { this.mask = 1; }
  set(l) { this.mask = 1 << l; }
  enable(l) { this.mask |= 1 << l; }
  disable(l) { this.mask &= ~(1 << l); }
  isEnabled(l) { return (this.mask & (1 << l)) !== 0; }
}

class Mesh {
  constructor(geometry) {
    Object.assign(this, { geometry, layers: new Layers(), userData: {}, visible: true, position: new Vector3(), scale: new Vector3() });
  }
  updateMatrix() {}
}

const THREE = { Vector3, Box3, Mesh, BoxGeometry: class {}, MeshBasicNodeMaterial: class {} };

function setup() {
  const { setupOcclusionCulling, updateOcclusionCulling, hideOccludedFromGBuffer } = loadModule(
    readFileSync(join(__dirname, '../js/occlusion-culling.js'), 'utf8'),
    { imports: { 'three/webgpu': THREE, './scene-culling.js': { G_BUFFER_LAYER, DEFERRED_LAYER, FORWARD_LAYER } } }
  );
  const mesh = new Mesh({ boundingBox: new Box3(new Vector3(100, 0, 100), new Vector3(110, 10, 110)) });
  mesh.layers.enable(G_BUFFER_LAYER);
  mesh.layers.enable(DEFERRED_LAYER);
  const queries = [];
  setupOcclusionCulling({ add: (o) => queries.push(o) }, [{ mesh, reach: 500 }]);
  const camera = { position: new Vector3(), direction: new Vector3(0, 0, 1), getWorldDirection(v) { return v.copy(this.direction); } };
  const frame = (occluded, inView = true, renders = 1) => {
    updateOcclusionCulling(camera);
    hideOccludedFromGBuffer();
    for (let i = 0; i < renders; i++) if (inView && queries[0].visible) queries[0].onBeforeRender({ isOccluded: () => occluded });
  };
  const drawn = () => mesh.layers.isEnabled(G_BUFFER_LAYER) && mesh.layers.isEnabled(DEFERRED_LAYER);
  const hide = () => {
    for (let i = 0; i < 4; i++) frame(true);
    assert.equal(drawn(), false);
  };
  return { mesh, query: queries[0], camera, frame, drawn, hide };
}

test('a group hides after a few occluded results in a row, and shows with the first visible one', () => {
  const { mesh, frame, drawn, hide } = setup();
  frame(true);
  frame(true);
  frame(false);
  frame(true);
  assert.equal(drawn(), true, 'the results were not in a row');
  hide();
  assert.equal(mesh.layers.isEnabled(DEFERRED_LAYER), false);
  assert.equal(mesh.layers.isEnabled(0), true, 'it still casts its shadow');
  frame(false);
  frame(false);
  assert.equal(drawn(), true);
  assert.equal(mesh.layers.isEnabled(FORWARD_LAYER), false, 'only the pass that drew it before draws it again');
});

test('a hidden group shows when its box leaves the view, and on a camera cut', () => {
  const { camera, frame, drawn, hide } = setup();
  hide();
  frame(true, false);
  frame(true, false);
  assert.equal(drawn(), true, 'nothing is known about it out of view');
  hide();
  camera.position.x = 50;
  frame(true);
  assert.equal(drawn(), true, 'the camera jumped');
});

test('a group is not tested with the camera inside its box or beyond its cull distance', () => {
  const { query, camera, frame, drawn, hide } = setup();
  hide();
  Object.assign(camera.position, { x: 105, y: 5, z: 98.5 }); // within the margin
  frame(true);
  assert.equal(query.visible, false);
  assert.equal(drawn(), true);
  camera.position.x = 1000;
  frame(true);
  assert.equal(query.visible, false);
});

test('a frame that renders the G-buffer twice counts as one result', () => {
  const { frame, drawn } = setup();
  for (let i = 0; i < 3; i++) frame(true, true, 2);
  assert.equal(drawn(), true);
  frame(true);
  assert.equal(drawn(), false);
});

test('the shader warm-up, before the first update, asks for no result', () => {
  const { query } = setup();
  query.onBeforeRender({ isOccluded: () => assert.fail('no pass has rendered yet') });
});

test('meshes with the same userData.occlusionGroup share a query, wherever they are', () => {
  const { setupOcclusionCulling } = loadModule(
    readFileSync(join(__dirname, '../js/occlusion-culling.js'), 'utf8'),
    { imports: { 'three/webgpu': THREE, './scene-culling.js': { G_BUFFER_LAYER, DEFERRED_LAYER, FORWARD_LAYER } } }
  );
  const meshes = [0, 900, 1800].map((x) => {
    const mesh = new Mesh({ boundingBox: new Box3(new Vector3(x, 0, 0), new Vector3(x + 10, 1, 10)) });
    if (x < 1000) mesh.userData.occlusionGroup = 'cell';
    return { mesh, reach: 500 };
  });
  const queries = [];
  setupOcclusionCulling({ add: (o) => queries.push(o) }, meshes);
  assert.equal(queries.length, 2);
});
