const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const node = new Proxy(() => node, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : node) });
class DataTexture {
  constructor(data, width, height) { Object.assign(this, { image: { data, width, height }, mipmaps: [] }); }
}
const { createCityPlan } = loadModule(readFileSync(join(__dirname, '../js/building-reflections.js'), 'utf8'), {
  imports: {
    'three/webgpu': { DataTexture },
    'three/tsl': new Proxy({}, { get: () => node, has: () => true }),
    './tsl-materials.js': {},
    './city-config.js': { CENTRAL_PARK_BOUNDS: { minX: 300, maxX: 340, minZ: 0, maxZ: 40 }, getIslandBoundsAtZ: () => ({ westX: -40, eastX: 500 }) }
  }
});

const low = { minX: 0, maxX: 40, minZ: 0, maxZ: 40, minY: 0, maxY: 20 };
const tower = {
  minX: 20, maxX: 60, minZ: 20, maxZ: 60, minY: 0, maxY: 100, look: { facade: 2, seed: 7, storefronts: true },
  polygon: { outer: [{ x: 20, z: 20 }, { x: 60, z: 20 }, { x: 60, z: 60 }], holes: [] }
};
const map = { minX: -100, minZ: -100, cell: 4, width: 170, depth: 60 };
const plan = createCityPlan([low, { ...low, open: true }, tower], [{ minX: 80, maxX: 120, minZ: 0, maxZ: 40 }], map);
const indexAt = (x, z) => Math.floor((z - map.minZ) / map.cell) * plan.width + Math.floor((x - map.minX) / map.cell);
const cells = new Uint16Array(plan.cells.image.data.buffer);
const ownerAt = (x, z) => cells[indexAt(x, z) * 4 + 3];

test('reflections know which building or what ground is where', () => {
  assert.equal(plan.first, 2);
  assert.equal(ownerAt(10, 30), 0);
  assert.equal(ownerAt(30, 22), 1); // the taller of two
  assert.equal(ownerAt(30, 50), 2); // the road, beside the slanted wall
  assert.equal(ownerAt(100, 20), 3); // pavement
  assert.equal(ownerAt(320, 20), 4); // the park
  assert.equal(ownerAt(-60, 20), 5); // the river
  const { data } = plan.table.image;
  assert.deepEqual([...data.slice(8, 14)], [2 + 16, 7, 0, 100, 4, 3]); // style with shops, seed, foot, top, its walls after the other's four
  assert.deepEqual([...plan.walls.image.data.slice(4 * 4, 5 * 4)], [20, 20, 60, 20]);
});

test('the heights of blocks are those of the highest building in them, which rays pass over them by', () => {
  assert.equal(cells[indexAt(10, 30) * 4], 20 * 64);
  assert.equal(cells[indexAt(30, 22) * 4], 100 * 64);
  [4, 16].forEach((size, n) => {
    for (let z = 0; z < plan.depth; z += size) for (let x = 0; x < plan.width; x += size) {
      const inBlock = (pick) => Array.from({ length: size * size }, (_, i) => cells[((z + Math.floor(i / size)) * plan.width + x + i % size) * 4 + pick]);
      const highest = Math.max(...inBlock(0));
      assert.ok(inBlock(n + 1).every((height) => height === highest));
    }
  });
});
