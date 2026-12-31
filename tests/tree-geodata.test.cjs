const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const test = require('node:test');

const load = (name) => import('../tools/local-fetch.mjs').then(() => import(`../js/${name}.js`));

test('survey tree locations are unique, quantized and inside the detailed map', async () => {
  const { REAL_TREES } = await load('tree-geodata');
  assert.ok(REAL_TREES instanceof Float32Array);
  assert.equal(REAL_TREES.length, 70680 * 2);
  const ring = (await load('nyc-geodata')).GEO.manhattan;
  function inside(x, z) {
    let hit = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      if ((ring[i + 1] > z) !== (ring[j + 1] > z) &&
        x < (ring[j] - ring[i]) * (z - ring[i + 1]) / (ring[j + 1] - ring[i + 1]) + ring[i]) hit = !hit;
    }
    return hit;
  }
  const seen = new Set();
  for (let i = 0; i < REAL_TREES.length; i += 2) {
    const x = REAL_TREES[i], z = REAL_TREES[i + 1];
    assert.ok(Number.isInteger(x * 2) && Number.isInteger(z * 2));
    const key = `${x},${z}`;
    assert.ok(!seen.has(key), 'Quantized locations must not create duplicate trees.');
    seen.add(key);
    // Boundary locations may move up to 0.25 m on each axis when rounded.
    assert.ok(inside(x, z) || [-0.25, 0.25].some(dx => [-0.25, 0.25].some(dz => inside(x + dx, z + dz))));
  }
  for (const key of ['-35.5,57.5', '549.5,5512', '459,-4232.5']) {
    assert.ok(seen.has(key), 'Sampled Midtown, Lower Manhattan and Upper East Side trees retain their positions.');
  }
});

test('tree generator filters and deduplicates locations', () => {
  execFileSync('python3', ['-B', '-c', `
import runpy, sys
sys.path.insert(0, 'tools')
m = runpy.run_path('tools/build-trees.py')
m['prepare'].__globals__['load_frame'] = lambda: (lambda x, z: (x, z), [(0, 0), (100, 0), (100, 100), (0, 100)])
def row(x, z, structure='Full', condition='Good'):
    return {'location': {'coordinates': [x, z]}, 'tpstructure': structure, 'tpcondition': condition}
points = m['prepare']([row(1.1, 2.1), row(1.2, 2.2), row(90, 80), row(3, 4, condition='Dead'),
    row(5, 6, structure='Stump'), row(-10, 5), row(float('nan'), 1)])
assert set(points) == {(2, 4), (180, 160)}
`], { cwd: join(__dirname, '..') });
});
