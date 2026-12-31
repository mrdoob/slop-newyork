import assert from 'node:assert/strict';
import test from 'node:test';
import { pack } from '../tools/pack.mjs';
import { unpack } from '../js/unpack.js';

test('JSON survives packing', () => {
  const value = { names: ['Broadway', '東京', ''], line: [-2083.6, -7090, -2087.1, -7050.25, 0, 0.0001], mixed: [null, true, false, 'x', [[]], {}, 1e9, -1e9], nested: [{ a: 1, b: [2] }, { a: 3 }] };
  assert.deepEqual(unpack(pack('json', value)), value);
  assert.throws(() => pack('json', [1e-9]), /Round/);
});

test('trees keep their places, far from the origin & alone too', () => {
  for (const points of [[], [[-8192, 127]], [[-8192, 127], [16385, -16385], [0, 0], [-1, 1], [0, 1]]]) {
    const flat = unpack(pack('trees', points)), out = [];
    for (let i = 0; i < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
    assert.deepEqual(out.sort(), [...points].sort());
  }
  assert.throws(() => pack('trees', [[0, 0], [70000, 0]]), /32 km/);
});

test('damaged and cut files are refused', () => {
  const bytes = pack('json', [1, 2, 3, 'four']);
  for (let i = 0; i < bytes.length; i++) {
    const bad = bytes.slice();
    bad[i] ^= 4;
    assert.throws(() => unpack(bad), /Damaged data/);
  }
  assert.throws(() => unpack(bytes.subarray(0, bytes.length - 1)), /Damaged data/);
  assert.throws(() => unpack(new Uint8Array(3)), /Damaged data/);
});
