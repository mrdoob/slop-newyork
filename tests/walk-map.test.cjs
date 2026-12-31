const assert = require('node:assert/strict');
const test = require('node:test');
const { block, box, load } = require('./helpers/sidewalks.cjs');

const walkMap = (obstacles, plazas = [], blocks = [block(0, 60, 0, 40)]) => load('walk-map.js', {
  './city-config.js': { BLOCKS: blocks, getIslandBoundsAtZ: () => ({ westX: -1e4, eastX: 1e4 }) }
}).createWalkMap(obstacles, plazas);
const ring = (...points) => points.map(([x, z]) => ({ x, z }));

test('people can walk on the curb islands, but not on the road or through what stands there', () => {
  const map = walkMap([box(5, 55, 5, 35), { ...box(20, 21, 1, 2), pedestrianOnly: true }, { ...box(30, 40, 0, 5), trafficOnly: true }]);
  assert.equal(map.free(10, 2.5), true);
  assert.equal(map.free(10, -1), false, 'the road');
  assert.equal(map.free(30, 20), false, 'a building');
  assert.equal(map.free(20.5, 1.5), false, 'street furniture');
  assert.equal(map.free(20.5, 3), true, 'beside it');
  assert.equal(map.free(35, 2.5), true, 'what only stops traffic');
});

test('the bounds of concave buildings, courtyards and turned boxes stay open', () => {
  const concave = { outer: ring([6, 6], [30, 6], [30, 14], [14, 14], [14, 34], [6, 34]), holes: [] };
  const courtyard = { outer: ring([36, 6], [56, 6], [56, 34], [36, 34]), holes: [ring([42, 12], [50, 12], [50, 28], [42, 28])] };
  const turned = { cx: 22, cz: 26, hx: 5, hz: 0.5, cs: Math.SQRT1_2, sn: Math.SQRT1_2 };
  const map = walkMap([{ ...box(6, 30, 6, 34), polygon: concave }, { ...box(36, 56, 6, 34), polygon: courtyard }, { ...box(17, 27, 21, 31), obb: turned }]);
  assert.equal(map.free(10, 20), false);
  assert.equal(map.free(26, 18), true, 'the notch of an L');
  assert.equal(map.free(38, 20), false);
  assert.equal(map.free(46, 20), true, 'a courtyard');
  assert.equal(map.free(22, 26), false, 'a turned box');
  assert.equal(map.free(26, 30), true, 'the corners of its bounds');
});

test('a plaza joins the sidewalk it adjoins', () => {
  const map = walkMap([box(5, 55, 5, 35)], [ring([60.5, 0], [80, 0], [80, 40], [60.5, 40])]);
  assert.equal(map.free(70, 20), true);
  assert.equal(map.clear(58, 20, 65, 20), true, 'over the sliver between them');
});

test('a path leads round whatever stands between, and never through a closed sidewalk', () => {
  const map = walkMap([box(5, 55, 5, 35), box(20, 22, 0, 3)]);
  const path = map.path(15, 1.5, 27, 1.5);
  assert.ok(path.length > 2);
  for (let i = 1; i < path.length; i++) assert.ok(map.clear(path[i - 1].x, path[i - 1].z, path[i].x, path[i].z));
  assert.equal(walkMap([box(5, 55, 5, 35), box(20, 22, -1, 6)]).path(15, 2, 27, 2), null);
});
