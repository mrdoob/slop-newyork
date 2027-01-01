const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
  copy(v) { return this.set(v.x, v.y, v.z); }
  equals(v) { return v.x === this.x && v.y === this.y && v.z === this.z; }
  distanceTo(v) { return Math.hypot(v.x - this.x, v.y - this.y, v.z - this.z); }
}
class Vector2 extends Vector3 {}
const node = new Proxy(() => node, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : node) });
const uniform = (value) => { const u = new Proxy({ value }, { get: (o, key) => (key === 'value' ? o.value : key === 'setGroup' ? () => u : node) }); return u; };
// A compute pass of `count` invocations is that number here
const Fn = (fn) => () => new Proxy(node, { get: (_, key) => (key === 'compute' ? (count) => ({ count }) : node[key]) });
const { createClouds } = loadModule(readFileSync(join(__dirname, '../js/clouds.js'), 'utf8'), {
  imports: {
    'three/webgpu': { MathUtils: { smoothstep: () => 1 }, Vector2, Vector3, Storage3DTexture: class {} },
    'three/tsl': new Proxy({}, { get: (_, key) => ({ uniform, Fn })[key] ?? node })
  }
});

test('the sky is drawn a few rows a frame, faster after a new time of day, and at once after a jump', () => {
  const computed = [];
  const clouds = createClouds({ compute: (pass) => computed.push(pass.count) });
  const frames = (n, x = 0) => {
    computed.length = 0;
    let settled = 0;
    for (let i = 0; i < n; i++) if (clouds.update({ x, y: 2, z: 0 }, 1 / 60)) settled++;
    return settled;
  };
  const noon = new Vector3(0, 1, 0), evening = new Vector3(-0.995, 0.1, 0);

  clouds.setSky(0.4, noon);
  clouds.redraw();
  const whole = computed.at(-1);
  assert.equal(frames(1200), 0, 'nothing to catch up with');
  assert.equal(computed.length, 1200);
  assert.ok(computed.every((count) => count === whole / 512), 'the same work in every frame');

  clouds.setSky(0.4, noon);
  assert.equal(frames(1200), 0, 'the same sky again changes nothing');
  clouds.setSky(0.4, evening);
  assert.equal(frames(20), 1, 'says once that the new light has arrived, soon even with a slow picture under way');
  assert.equal(computed.filter((count) => count === whole / 8).length, 16);
  assert.equal(computed.at(-1), whole / 512);
  assert.equal(frames(1200), 0);

  frames(1, 5000);
  assert.deepEqual(computed, [whole]);
});
