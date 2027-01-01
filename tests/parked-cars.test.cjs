const assert = require('node:assert/strict');
const test = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { load } = require('./helpers/sidewalks.cjs');

const { mulberry32 } = load('random.js', {});

// A one-way street 200 m long towards +z with its curbs at x = -4.5 and 4.5, its two lanes moved over to the left
// (right of it is -x), as road-network.js lays them out
const KINDS = { sedan: { share: 1, half: 2.4, halfWidth: 0.86, halfL: 2.34, mass: 1600, paints: [[1, 1, 1]] } };
function street({ lanes = [-2.6, 0.7], half = 4.5, hydrants = [], blocked = () => false, axis = 'st' } = {}) {
  const { createParkedCars, parkingSides } = load('parked-cars.js', {
    './city-config.js': { blockAt: (x) => (Math.abs(x) > 4.5 ? { median: false } : null) },
    './road-network.js': { LANE: 3.3 },
    './random.js': { mulberry32 }
  });
  const from = { id: 1 }, to = { id: 2 };
  const edge = { from, to, axis, sx: 0, sz: 0, dx: 0, dz: 1, rx: -1, rz: 0, len: 200, half, lanes };
  const parked = createParkedCars({ edges: [edge], isRoadClear: (x, z) => !blocked(x, z) }, KINDS, hydrants);
  return { parked, edge, parkingSides };
}

test('a narrow one-way street has a row along its right curb, clear of the lanes and the corners', () => {
  const { parked } = street();
  parked.update(0, 100);
  const cars = [...parked.active].sort((a, b) => a.z - b.z);
  assert.ok(cars.length > 20 && cars.length < 34, `${cars.length} cars`);
  for (const c of cars) {
    assert.ok(c.x - 0.86 > -4.5 && c.x + 0.86 < -0.7 - 1, `between the curb and the lane (${c.x})`);
    assert.ok(Math.abs(c.yaw) < 0.05, 'facing the way the traffic goes');
    assert.ok(c.z > 8 && c.z < 193, 'away from the corners');
  }
  for (let i = 1; i < cars.length; i++) assert.ok(cars[i].z - cars[i - 1].z > 4.8 + 0.4, 'room between the bumpers');
});

test('the same cars stand there on every visit', () => {
  const places = (parked) => parked.active.map((c) => `${c.x} ${c.z} ${c.dirt}`);
  const { parked } = street();
  parked.update(0, 100);
  const before = places(parked);
  const [c] = parked.active;
  parked.shove(c, 1.5, 0);
  assert.equal(parked.strays.length, 1, 'pushed out into the road, traffic minds it');
  parked.update(0, 5000);
  assert.equal(parked.active.length, 0);
  assert.equal(parked.strays.length, 0);
  parked.update(0, 100);
  assert.deepEqual(places(parked), before);
  assert.deepEqual(places(street().parked).length, 0, 'none before the player is near');
});

test('nobody parks at a hydrant, on an obstacle, or where the player stands', () => {
  const { parked } = street({ hydrants: [[-5.3, 100]], blocked: (x, z) => z > 40 && z < 60 });
  parked.update(0, 100, { x: -3, z: 150, r: 3.7 });
  assert.ok(parked.active.length > 10);
  for (const c of parked.active) {
    assert.ok(Math.abs(c.z - 100) > 2.4 + 3.5, `a hydrant's length away (${c.z})`);
    assert.ok(c.z + 2.4 <= 40 || c.z - 2.4 >= 60, `off the obstacle (${c.z})`);
    assert.ok(Math.abs(c.z - 150) > 4, `not on the player (${c.z})`);
  }
});

test('no row where the lanes or a bike lane need the room', () => {
  assert.equal(street({ lanes: [-1.65, 1.65] }).parked.layOut(street({ lanes: [-1.65, 1.65] }).edge).length, 0);
  const { parkingSides } = street();
  const avenue = (half, lanes) => ({ axis: 'ave', half, lanes });
  assert.deepEqual([...parkingSides(avenue(9, [-4.95, -1.65, 1.65, 4.95]), true)], [1, -1]);
  assert.deepEqual([...parkingSides(avenue(9, [1.65, 4.95]), false)], [1], 'two-way: on the right only');
  assert.deepEqual([...parkingSides(avenue(10.5, [-3.3, 0, 3.3, 6.6]), true)], [1], 'a bike lane on the left');
});

test('a knocked car slides to a stop, and no further than the curb', () => {
  const { parked } = street();
  parked.update(0, 100);
  const c = parked.active[5], { x, z } = c;
  Object.assign(c, { vx: -6, vz: 5 }); // towards the curb
  parked.wake(c);
  for (let i = 0; i < 120; i++) parked.step(1 / 60, 7.5, 6);
  assert.equal(parked.sliding.length, 0);
  assert.ok(Math.abs(c.x) + 0.86 < 4.7, `on the road (${c.x})`);
  assert.ok(c.x <= x && c.z > z + 1 && c.z < z + 3, `slid on along the curb (${c.z - z})`);
  assert.equal(parked.isClear(c.x, c.z), false, 'found where it is now');
  assert.equal(parked.isClear(0.5, c.z), true);
});

test('the lanes of narrow one-way streets leave room for the row', () => {
  const source = readFileSync(join(__dirname, '../js/road-network.js'), 'utf8');
  const row = Number(source.match(/const CURB_ROW = ([\d.]+);/)[1]), lane = Number(source.match(/const LANE = ([\d.]+);/)[1]);
  // curb, gap, car, and the mirror of whoever drives by
  assert.ok(4.5 - (lane / 2 - row) >= 0.3 + 2 * 0.96 + 0.96 + 0.3, 'on the right');
  assert.ok(4.5 - (lane / 2 + row) >= 1.2, 'on the left');
});
