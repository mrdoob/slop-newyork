const assert = require('node:assert/strict');
const test = require('node:test');
const { block, box, sidewalks, junction, apart } = require('./helpers/sidewalks.cjs');

const CURB = 5; // the road's half width: it runs along x, between two blocks
// `count` people, each alone, on their way over the crosswalk at x = 40 from the north side (or the south: `back`)
function crossing(count = 2, { back = false, ...more } = {}) {
  const north = block(0, 80, -65, -CURB), south = block(0, 80, CURB, 65), node = junction(40, CURB);
  const state = { walk: false, clear: true };
  const f = sidewalks({
    blocks: [north, south], obstacles: [box(4, 76, -61, -9), box(4, 76, 9, 61)], nodes: [node],
    mayCross: () => state.walk && state.clear, walkOn: () => state.walk, ...more
  });
  const way = f.wayOf(back ? south : north), far = f.wayOf(back ? north : south), c = f.wayOf(north).ports[0].crossing;
  const port = way.ports[0].s, on = far.ports[0].s;
  const people = Array.from({ length: count }, (_, i) => {
    const side = i % 2 ? 1 : -1, from = port + side * (8 + i * 0.8);
    const p = f.place(i, way, from, -side, { legs: [
      { way, from, to: port, crossing: null, dir: 0 },
      { way: null, from: 0, to: 0, crossing: c, dir: back ? -1 : 1 },
      { way: far, from: on, to: on + side * 60, crossing: null, dir: 0 }
    ] });
    p.party.walkDelay = 0.2 + i;
    return p;
  });
  const over = (p) => (back ? -p.z : p.z) > CURB;
  const waits = (p) => (back ? p.z : -p.z) > CURB;
  return { ...f, people, state, node, over, waits, advance: (seconds, options) => f.advance(seconds, { x: 40, ...options }) };
}

for (const back of [false, true]) {
  test(`people gather at the curb until the WALK, then cross (${back ? 'northwards' : 'southwards'})`, () => {
    const { people, state, advance, over, waits, map, node } = crossing(6, { back });
    advance(15);
    assert.ok(people.every((p) => waits(p) && p.waiting && map.free(p.x, p.z)), 'all wait on the sidewalk');
    for (let i = 0; i < people.length; i++) for (let j = 0; j < i; j++) assert.ok(apart(people[i], people[j]) > 0.45, 'each with a place of their own');
    assert.ok(new Set(people.map((p) => p.x.toFixed(1))).size > 3, 'not in a queue');
    for (const p of people) p.party.walkDelay = 0.3;
    state.walk = true;
    let onRoad = 0;
    advance(5, { each: () => { onRoad = Math.max(onRoad, node.walkers.length); } });
    assert.equal(onRoad, 6, 'traffic is told of all of them');
    state.walk = false;
    advance(12);
    assert.ok(people.every(over), 'all got over, also after the WALK had ended');
    assert.equal(node.walkers.length, 0);
  });
}

test('people waiting for the WALK set off each in their own time', () => {
  const { people, state, advance } = crossing(2);
  advance(15);
  state.walk = true;
  advance(0.8);
  assert.ok(people[0].going && !people[1].going);
  advance(1);
  assert.ok(people[1].going);
});

test('a new WALK starts the reaction again', () => {
  const { people, state, advance } = crossing(2);
  advance(15);
  state.walk = true;
  advance(0.2);
  state.walk = false;
  advance(0.1);
  assert.equal(people[1].walkAt, -1);
  state.walk = true;
  advance(0.6);
  assert.equal(people[1].going, false);
  advance(1.2);
  assert.equal(people[1].going, true);
});

test('nobody steps off while a vehicle is still crossing, but all are ready once it has gone', () => {
  const { people, state, advance, waits } = crossing(2);
  state.walk = true;
  state.clear = false;
  advance(15);
  assert.ok(people.every((p) => waits(p) && p.waiting));
  state.clear = true;
  advance(0.1);
  assert.ok(people.every((p) => p.going));
});

test('nobody steps off the curb in front of the player driving up to the crosswalk', () => {
  const player = { active: true, entity: { position: { y: 0 } }, x: -400, z: 0, vx: 12, vz: 0, fx: 1, fz: 0, halfW: 0.93, halfL: 2.7 };
  const { people, state, advance, waits, over } = crossing(2, { player });
  advance(15, { mode: 'car' });
  player.x = 0;
  state.walk = true;
  advance(3, { mode: 'car', each: (dt) => {
    player.x += player.vx * dt;
    if (player.x < 40) assert.ok(people.every(waits), `they waited while the car came (at x ${player.x.toFixed(1)})`);
  } });
  player.vx = 0;
  player.x = 300;
  advance(14, { mode: 'car' });
  assert.ok(people.every(over), 'and crossed once it had gone');
});
