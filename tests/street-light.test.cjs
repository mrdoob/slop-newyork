const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

class Vector {
  constructor(...v) { this.v = v; }
  set(...v) { this.v = v; return this; }
  copy(o) { this.v = [...o.v]; return this; }
  equals(o) { return this.v.every((x, i) => x === o.v[i]); }
  distanceToSquared(o) { return this.v.reduce((sum, x, i) => sum + (x - o.v[i]) ** 2, 0); }
  distanceTo(o) { return Math.sqrt(this.distanceToSquared(o)); }
  normalize() { const length = Math.hypot(...this.v); this.v = this.v.map((x) => x / length); return this; }
  multiplyScalar(s) { this.v = this.v.map((x) => x * s); return this; }
}
const node = new Proxy(() => node, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : node) });
const uniform = (value) => { const u = { value, setGroup: () => u }; return u; };
const { createStreetLight } = loadModule(readFileSync(join(__dirname, '../js/street-light.js'), 'utf8'), {
  imports: {
    'three/webgpu': { Vector2: Vector, Vector3: Vector, Color: Vector, Storage3DTexture: class {}, DataTexture: class {}, DataUtils: {} },
    'three/tsl': new Proxy({}, { get: (_, key) => (key === 'uniform' ? uniform : node) }),
    './city-light.js': { createHeightTexture: () => ({}), createLookUp: () => node },
    './tsl-materials.js': { canyonSkyAONode: node }
  }
});

test('the street light is traced while the camera or the sun moves, all around, and then rests', () => {
  const shade = { version: 1 };
  const light = { position: new Vector(0, 1, 0), color: new Vector(1, 1, 1), intensity: 1 };
  let count = 0;
  const renderer = { compute: () => count++ };
  const { update } = createStreetLight({ data: [], width: 0, depth: 0 }, shade, { setShadeTexture() {}, sunlightAt: () => node });
  const frames = (n, x = 0) => { count = 0; for (let i = 0; i < n; i++) update(renderer, { x, z: 0 }, light); return count; };

  assert.equal(frames(1), 32); // everything at first
  assert.equal(frames(50), 0);
  assert.equal(frames(100, 10), 32); // the next cell, a slab a frame
  assert.equal(frames(1, 2000), 32); // a jump
  shade.version++;
  assert.equal(frames(100, 2000), 32);
  light.position.set(1, 1, 0); // the sun goes on after the shade is ready
  assert.equal(frames(100, 2000), 32);
});
