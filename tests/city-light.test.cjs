const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const node = new Proxy(() => node, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : node) });
const tsl = new Proxy({}, { get: () => node, has: () => true });
const { createHeightMap, sweepShade } = loadModule(readFileSync(join(__dirname, '../js/city-light.js'), 'utf8'), {
  imports: {
    'three/webgpu': { Light: class {}, AnalyticLightNode: class {}, Vector3: class {}, DataUtils: { toHalfFloat: (v) => v } },
    'three/tsl': tsl,
    'three/addons/lights/SunLightNode.js': { SunLightNode: class {} },
    './soft-shadows.js': {}
  }
});

const square = (x0, z0, x1, z1) => [{ x: x0, z: z0 }, { x: x1, z: z0 }, { x: x1, z: z1 }, { x: x0, z: z1 }];
const tower = { minX: 0, maxX: 80, minZ: 0, maxZ: 80, minY: 0, maxY: 100, polygon: { outer: square(0, 0, 80, 80), holes: [square(20, 20, 60, 60)] } };

test('the height map holds the tallest building, open courtyards and nothing that floats', () => {
  const map = createHeightMap([tower, { minX: 0, maxX: 10, minZ: 0, maxZ: 80, maxY: 30 }, { minX: 100, maxX: 120, minZ: 0, maxZ: 20, minY: 40, maxY: 50 }]);
  assert.equal(map.at(6, 40), 100);
  assert.equal(map.at(40, 40), 0);
  assert.equal(map.at(110, 10), 0);
  assert.equal(map.at(1e6, 0), 0);
});

test('a tower that steps back is as tall as its tiers, not as its collider', () => {
  const box = { minX: 0, maxX: 80, minZ: 0, maxZ: 80, maxY: 100 };
  const map = createHeightMap([{ ...box, tiers: [{ ...box, maxY: 30 }, { minX: 20, maxX: 60, minZ: 20, maxZ: 60, maxY: 100 }] }]);
  assert.equal(map.at(6, 40), 30);
  assert.equal(map.at(40, 40), 100);
});

test('a building shades the ground away from the sun, up to the height that the sun clears', () => {
  const map = createHeightMap([tower]);
  const shadeFrom = (sun) => {
    const out = new Float32Array(map.width * map.depth);
    for (const _ of sweepShade(map, sun, out));
    return (x, z) => out[Math.floor((z - map.minZ) / 4) * map.width + Math.floor((x - map.minX) / 4)];
  };
  // 45 degrees high, from each side
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const at = shadeFrom({ x, y: 1, z });
    const shaded = at(40 - x * 90, 40 - z * 90); // 50 m behind the wall, through its middle
    assert.ok(Math.abs(shaded - 50) <= 4, `${x},${z}: ${shaded}`);
    assert.equal(at(40 - x * 160, 40 - z * 160), 0); // past the end of the shadow
    assert.equal(at(40 + x * 90, 40 + z * 90), 0); // in the sun
  }
});
