const assert = require('node:assert/strict');
const test = require('node:test');
const { block, box, sidewalks, apart } = require('./helpers/sidewalks.cjs');

// A 200 m block whose sidewalk along z = 0 (the road is at z < 0) is `width` m wide; `along(x)` is the place there
function sidewalk({ width = 4, obstacles = [], ...more } = {}) {
  const b = block(0, 200, 0, 60);
  const f = sidewalks({ blocks: [b], obstacles: [box(width, 200 - width, width, 60 - width), ...obstacles], ...more });
  const way = f.wayOf(b), along = (x) => f.routes.nearest(way, x, width / 2).s;
  const east = Math.sign(along(110) - along(100)); // which way along it x grows
  return { ...f, way, along, walker: (i, x, dir = 1, options = {}) => f.place(i, way, along(x), dir * east, options) };
}
const watch = (list) => {
  const seen = { closest: Infinity };
  seen.each = () => { for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) seen.closest = Math.min(seen.closest, apart(list[i], list[j])); };
  return seen;
};
const standStill = (p) => {
  p.mode = 4;
  p.vx = p.vz = p.v = 0;
  p.party.stop = { x: p.x, z: p.z, until: Infinity, time: 0 };
  return p;
};

test('walkers meeting on one line each step aside and pass without bumping', () => {
  const { walker, advance } = sidewalk();
  const a = walker(0, 90), b = walker(1, 110, -1), seen = watch([a, b]);
  advance(20, { x: 100, each: seen.each });
  assert.ok(seen.closest > 0.5, `they kept ${seen.closest.toFixed(2)} m apart`);
  assert.ok(a.x > 105 && b.x < 95, 'both walked on past each other');
});

test('a walker steps round someone standing in its way and carries on', () => {
  const { walker, advance } = sidewalk();
  const a = walker(0, 90), b = standStill(walker(1, 97)), seen = watch([a, b]);
  advance(14, { x: 100, each: seen.each });
  assert.ok(seen.closest > 0.5, `kept ${seen.closest.toFixed(2)} m from them`);
  assert.ok(a.x > 101, 'walked on past');
  assert.ok(Math.abs(b.x - 97) < 0.2, 'who stayed where they were');
});

test('a faster walker overtakes a slower one where there is room, and follows them where there is none', () => {
  for (const [width, passes] of [[4, true], [1.1, false]]) {
    const { walker, advance } = sidewalk({ width });
    const a = walker(0, 90, 1, { speed: 1.6 }), b = walker(1, 93, 1, { speed: 0.8 }), seen = watch([a, b]);
    advance(15, { x: 100, each: seen.each });
    assert.ok(seen.closest > 0.45, `kept ${seen.closest.toFixed(2)} m apart`);
    assert.equal(a.x > b.x, passes);
    if (!passes) assert.ok(a.v < 1, `followed at ${a.v.toFixed(2)} m/s`);
  }
});

test('friends walk side by side, and close up to get past something', () => {
  const { walker, advance, map } = sidewalk({ obstacles: [box(118, 120, 0, 2.2)] });
  const a = walker(0, 90, 1, { lane: 0.35, speed: 1.4 }), b = walker(1, 90, 1, { lane: 0.65, party: a.party });
  advance(10, { x: 100 });
  assert.ok(Math.abs(a.x - b.x) < 0.5 && Math.abs(a.z - b.z) > 0.55, 'abreast');
  let off = 0;
  advance(25, { x: 110, each: () => { if (!map.free(a.x, a.z) || !map.free(b.x, b.z)) off++; } });
  assert.ok(a.x > 121 && b.x > 121, 'past it');
  assert.ok(apart(a, b) < 2.5, 'still together');
  assert.equal(off, 0, 'neither stepped off the sidewalk');
});

test('walkers go round the player standing on the sidewalk', () => {
  const player = { active: true, x: 100, z: 2, vx: 0, vz: 0, fx: 0, fz: 1, halfW: 0.32, halfL: 0.32 };
  const { walker, advance } = sidewalk({ player });
  const a = walker(0, 92);
  let closest = Infinity;
  advance(14, { x: 100, each: () => { closest = Math.min(closest, apart(a, player)); } });
  assert.ok(closest > 0.5, `kept ${closest.toFixed(2)} m from the player`);
  assert.ok(a.x > 102, 'walked on past');
});

const taxi = (x, z, vx = 0, vz = 0) => ({ active: true, entity: { position: { y: 0 } }, x, z, vx, vz, fx: 1, fz: 0, halfW: 0.93, halfL: 2.7 });

test('a car parked on the sidewalk is walked round where there is room', () => {
  const player = taxi(100, 1);
  const { walker, advance } = sidewalk({ player });
  const a = walker(0, 90, 1, { lane: 0.3, speed: 1.4 });
  let inside = 0;
  advance(20, { x: 100, mode: 'car', each: () => { if (Math.abs(a.x - player.x) < player.halfL + 0.15 && Math.abs(a.z - player.z) < player.halfW + 0.15) inside++; } });
  assert.equal(inside, 0, 'never walked into the car');
  assert.ok(a.x > 104, `walked round it (x ${a.x.toFixed(1)})`);
});

test('people run from the player driving along the sidewalk, out of its way', () => {
  const player = taxi(60, 1.2, 9);
  const { walker, advance } = sidewalk({ player });
  const people = [0, 1, 2, 3, 4, 5].map((i) => walker(i, 95 + i * 5, i % 2 ? 1 : -1, { lane: 0.25 }));
  for (const p of people) p.alert = 1.2;
  let ran = 0, hit = 0;
  advance(7, { x: 100, mode: 'car', each: (dt) => {
    player.x += player.vx * dt;
    for (const p of people) {
      if (p.v > 2.5) ran++;
      if (Math.abs(p.x - player.x) < player.halfL && Math.abs(p.z - player.z) < player.halfW) hit++;
    }
  } });
  assert.ok(ran > 0, 'some ran');
  assert.equal(hit, 0, 'nobody was run over');
  player.x = 300;
  player.vx = 0;
  const before = people.map((p) => p.x);
  advance(6, { x: 100, mode: 'car' });
  assert.ok(people.every((p, i) => Math.abs(p.x - before[i]) > 3 && p.v < 2), 'then they walked on');
});

test('a crowd fills the sidewalks and keeps to them', () => {
  const blocks = [block(0, 100, 0, 60), block(0, 100, 72, 132)];
  const { system, map, advance } = sidewalks({ blocks, crowd: true, obstacles: [box(5, 95, 5, 55), box(5, 95, 77, 127)] });
  let off = 0, near = 0, samples = 0;
  const out = () => system.peds.filter((p) => p.placed);
  advance(3, { x: 50, z: 66 });
  advance(25, { x: 50, z: 66, step: 1 / 20, each: () => {
    if (++samples % 20) return;
    const list = out();
    for (const p of list) if (!map.free(p.x, p.z)) off++;
    for (let i = 0; i < list.length; i++) for (let j = 0; j < i; j++) if (apart(list[i], list[j]) < 0.3) near++;
  } });
  const list = out();
  assert.ok(list.length > 100, `${list.length} people out`);
  assert.equal(off, 0, 'nobody off the sidewalk');
  assert.ok(near / samples < 0.5, 'hardly anybody walks through somebody');
  assert.ok(list.filter((p) => p.v > 0.5).length > list.length * 0.4, 'most are walking');
  assert.ok(list.some((p) => p.party.members.length > 1), 'some together');
});
