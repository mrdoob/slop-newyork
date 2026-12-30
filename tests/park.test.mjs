import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The survey loads with fetch, which Node lacks for files
const network = globalThis.fetch;
globalThis.fetch = async (url) => (String(url).startsWith('file:') ? new Response(await readFile(fileURLToPath(url))) : network(url));
const { PARK, PARK_TERRAIN, WAY } = await import('../js/park-geodata.js');
const { parkGroundHeight, parkTerrainHeight } = await import('../js/park-ground.js');

test('the park has its hills, lakes and ways', () => {
  assert.equal(parkGroundHeight(-960, -3000, 0), null, 'Central Park West is not in it');
  const castle = parkTerrainHeight(-517, -3000), lake = PARK.water.find((w) => w.name === 'The Lake' || w.name === 'Central Park Lake') ?? PARK.water[0];
  assert.ok(castle > 10, `Vista Rock rises over the city's streets (${castle})`);
  assert.ok(lake.level < castle - 10, 'the lakes lie far below it');
  assert.ok(PARK.ways.length > 1000 && PARK.trees.length > 1000);
  assert.ok(PARK_TERRAIN);
});

test('ways pass under the bridges, and others over them', () => {
  let checked = 0;
  for (const p of PARK.passages) {
    const [x, z, , , floor] = p.rows[p.rows.length >> 1];
    const under = parkGroundHeight(x, z, floor), over = parkGroundHeight(x, z);
    assert.ok(Math.abs(under - floor) < 0.8, `${p.name}: the way through is at its floor (${under}, ${floor})`);
    assert.ok(over > floor + 1.9, `${p.name}: the way over it is above (${over}, ${floor})`);
    checked++;
  }
  assert.ok(checked > 30);
});

test('nobody falls or trips along a way', () => {
  for (const way of PARK.ways.filter((w) => w.kind === WAY.road)) {
    let steps = 0, jumps = 0;
    for (let i = 1; i < way.pts.length; i++) {
      const a = way.pts[i - 1], b = way.pts[i], n = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z));
      let y;
      for (let k = 0; k <= n; k++) {
        const h = parkGroundHeight(a.x + ((b.x - a.x) * k) / n, a.z + ((b.z - a.z) * k) / n, y);
        if (h === null) continue;
        if (y !== undefined && Math.abs(h - y) > 0.8) jumps++;
        y = h;
        steps++;
      }
    }
    assert.ok(jumps <= 1 + steps * 0.01, `a drive jumps ${jumps} times in ${steps} m near ${way.pts[0].x}, ${way.pts[0].z}`);
  }
});
