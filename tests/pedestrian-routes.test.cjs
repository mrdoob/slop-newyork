const assert = require('node:assert/strict');
const test = require('node:test');
const { block, box, sidewalks, junction } = require('./helpers/sidewalks.cjs');

const length = (way) => { let sum = 0; for (let i = 1; i <= way.n; i++) sum += Math.hypot(way.x[i] - way.x[i - 1], way.z[i] - way.z[i - 1]); return sum; };

test('one way leads all the way round a block, down the middle of its sidewalk', () => {
  const b = block(0, 80, 0, 50), { routes, map, wayOf } = sidewalks({ blocks: [b], obstacles: [box(4, 76, 4, 46)] });
  assert.equal(routes.known(b).length, 1);
  const way = wayOf(b);
  assert.equal(way.closed, true);
  assert.ok(length(way) > 200 && length(way) < 250);
  for (let s = 0; s < way.len; s += 0.5) {
    const o = routes.at(way, s, {});
    assert.ok(map.free(o.x, o.z), 'on the sidewalk');
    assert.ok(o.left + o.right > 1.2, 'with room to spread across it');
    assert.ok(o.x < 4 || o.x > 76 || o.z < 4 || o.z > 46);
  }
});

test('ways weave between things on either side of the sidewalk', () => {
  const things = [box(30, 34, 0, 2.2), box(40, 44, 2, 4)];
  const b = block(0, 80, 0, 50), { routes, map, wayOf } = sidewalks({ blocks: [b], obstacles: [box(4, 76, 4, 46), ...things] });
  const way = wayOf(b);
  assert.equal(way.closed, true);
  for (let s = 0; s < way.len; s += 0.3) {
    const o = routes.at(way, s, {});
    // (it may cut a corner by a few centimetres, between two of its points)
    assert.ok([[0, 0], [0.25, 0], [-0.25, 0], [0, 0.25], [0, -0.25]].some(([x, z]) => map.free(o.x + x, o.z + z)), `clear at ${o.x.toFixed(1)}, ${o.z.toFixed(1)}`);
  }
});

test('a closed sidewalk ends the way: nobody is led into the road or through a lot', () => {
  const b = block(0, 80, 0, 50), { routes, wayOf } = sidewalks({ blocks: [b], obstacles: [box(4, 76, 4, 46), box(30, 34, -1, 5)] });
  const way = wayOf(b);
  assert.equal(way.closed, false);
  for (let s = 0; s <= way.len; s += 0.5) {
    const o = routes.at(way, s, {});
    assert.ok(!(o.z < 4 && o.x > 30 && o.x < 34));
  }
});

// Two blocks either side of a 10 m road along x, with crosswalks at x = 10 and x = 70
const street = () => {
  const north = block(0, 80, -55, -5), south = block(0, 80, 5, 55);
  const nodes = [junction(10, 5), junction(70, 5)];
  return { north, south, nodes, ...sidewalks({ blocks: [north, south], obstacles: [box(4, 76, -51, -9), box(4, 76, 9, 51)], nodes }) };
};

test('a crosswalk joins the sidewalks on either side of the road', () => {
  const { routes, wayOf, north, south } = street();
  assert.equal(wayOf(north).ports.length, 2);
  assert.equal(wayOf(south).ports.length, 2);
  const c = wayOf(north).ports[0].crossing;
  assert.ok(Math.abs(c.len - 14) < 0.5, 'from 2 m before one curb to 2 m past the other');
  assert.equal(c.ends[0].way, wayOf(north));
  assert.equal(c.ends[1].way, wayOf(south));
  assert.ok(routes.nearest(wayOf(north), c.ax, c.az).distance < 3);
});

test('the shortest way over the road is by the nearer crosswalk, or another if that one is red', () => {
  const { routes, wayOf, north, south, nodes } = street();
  const from = routes.nearest(wayOf(north), 14, -7), to = { way: wayOf(south), s: routes.nearest(wayOf(south), 44, 7).s };
  const legs = routes.plan(wayOf(north), from.s, to);
  assert.equal(legs.length, 3);
  assert.equal(legs[1].crossing.node, nodes[0]);
  assert.equal(legs[1].dir, 1);
  assert.equal(legs[0].way, wayOf(north));
  assert.equal(legs[2].way, wayOf(south));
  const walked = legs.reduce((sum, leg) => sum + (leg.crossing ? leg.crossing.len : Math.abs(leg.to - leg.from)), 0);
  assert.ok(walked < 70, `${walked.toFixed(0)} m`);
  const red = routes.plan(wayOf(north), from.s, { way: wayOf(south), s: routes.nearest(wayOf(south), 60, 7).s }, { red: (c) => c.node === nodes[0] });
  assert.equal(red[1].crossing.node, nodes[1]);
});

test('along the same sidewalk, the shorter way round', () => {
  const { routes, wayOf, north } = street(), way = wayOf(north);
  const legs = routes.plan(way, 2, { way, s: way.len - 5 });
  assert.equal(legs.length, 1);
  assert.ok(Math.abs(legs[0].to - legs[0].from + 7) < 1e-6, 'back over its start');
});
