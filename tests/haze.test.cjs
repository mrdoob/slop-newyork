const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const { pickLamps } = loadModule(readFileSync(join(__dirname, '../js/haze.js'), 'utf8'), {
  imports: { 'three/webgpu': {}, 'three/tsl': new Proxy({}, { get: () => () => ({}) }), './vehicle-lights.js': {} }
});
const lamp = (z, intensity = 100) => ({ intensity, distance: 25, userData: {}, matrixWorld: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1] } });
const eye = { x: 0, y: 0, z: 0 }, forward = { x: 0, y: 0, z: -1 };

test('the haze takes the strongest lamps in view and fades a lamp out before it loses its place', () => {
  const near = lamp(-10), off = lamp(-10, 0), behind = lamp(40), hazeless = lamp(-10);
  hazeless.userData.hazeless = true;
  assert.deepEqual([...pickLamps([behind, off, hazeless, near], eye, forward, 4)], [near]);
  assert.equal(near.userData.hazeFade, 1);

  const row = [lamp(-80), lamp(-20), lamp(-79.9), lamp(-40)];
  const picked = pickLamps(row, eye, forward, 3);
  assert.deepEqual([...picked], [row[1], row[3], row[2]]);
  assert.equal(row[1].userData.hazeFade, 1);
  assert.ok(row[2].userData.hazeFade < 0.02); // as weak as the one left out
});
