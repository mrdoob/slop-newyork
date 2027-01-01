import assert from 'node:assert/strict';
import test from 'node:test';
import '../tools/local-fetch.mjs';

const { insetRing, buildTiers, roofScreen, openSlabs, PARAPET } = await import('../js/building-massing.js');
const { polygonContains } = await import('../js/building-collision.js');
const { polygonArea } = await import('../js/polygon.js');
const { mulberry32 } = await import('../js/random.js');
const { REAL_BUILDINGS } = await import('../js/building-geodata.js');
const { TOWERS } = await import('../js/tower-geodata.js');

const ring = (points) => points.map(([x, z]) => ({ x, z }));
const area = (points) => Math.abs(polygonArea(points));
const within = (inner, polygon) => inner.every(({ x, z }) => polygonContains(polygon, x, z));
const square = ring([[0, 0], [20, 0], [20, 20], [0, 20]]);

test('walls move in by their own distance, whichever way the outline goes round', () => {
  for (const outline of [square, [...square].reverse(), ring([[0, 0], [10, 0], [20, 0], [20, 20], [0, 20], [0, 10]])]) {
    assert.ok(Math.abs(area(insetRing(outline, () => 2)) - 256) < 1e-9);
    const north = insetRing(outline, (a, b, nx, nz) => nz < -0.5 ? 5 : 1);
    assert.ok(Math.abs(area(north) - 18 * 14) < 1e-9);
    assert.equal(Math.min(...north.map((p) => p.z)), 5);
  }
});

test('notches narrow with the walls around them, small walls drop out & what does not fit is refused', () => {
  const ell = ring([[0, 0], [30, 0], [30, 12], [12, 12], [12, 30], [0, 30]]);
  assert.ok(Math.abs(area(insetRing(ell, () => 2)) - (26 * 8 + 8 * 18)) < 1e-9);
  const cut = ring([[1, 0], [20, 0], [20, 20], [0, 20], [0, 1]]); // a corner cut by 1 m
  assert.equal(insetRing(cut, () => 4).length, 4);
  assert.equal(insetRing(square, () => 11), null);
});

const tiersOf = (b, options) => buildTiers(b, { masonry: true, storey: 3.5, isStreet: () => true, rand: mulberry32(Math.round(b.cx * 31 + b.cz * 17)), ...options });

test('surveyed buildings step back within their outline, and keep their height', () => {
  let stepped = 0;
  for (const b of REAL_BUILDINGS.filter((b) => b.height > 30)) {
    for (const masonry of [true, false]) {
      const tiers = tiersOf(b, { masonry });
      assert.equal(tiers[0].polygon, b.polygons[0]);
      assert.equal(tiers.at(-1).height, b.height);
      if (tiers.length > 1) stepped++;
      for (let i = 1; i < tiers.length; i++) {
        const below = tiers[i - 1], { polygon, from, height } = tiers[i];
        assert.ok(within(polygon.outer, { outer: below.parapet, holes: [] }), 'stands inside the parapet of the one below');
        assert.ok(Math.abs(from - below.height + PARAPET) < 1e-9 && height > below.height);
        assert.ok(Math.abs((from + 0.22) / 3.5 - Math.round((from + 0.22) / 3.5)) < 1e-6, 'terraces lie on a whole storey');
      }
      const screen = roofScreen(tiers.at(-1), () => 0.5);
      if (screen) assert.ok(within(screen.polygon.outer, tiers.at(-1).polygon));
    }
  }
  assert.ok(stepped > 800, `${stepped} step back`);
});

test('the zoning law of 1916 shapes what was built under it', () => {
  const b = (year) => ({ polygons: [{ outer: ring([[0, 0], [40, 0], [40, 40], [0, 40]]), holes: [] }], height: 90, year, cx: 20, cz: 20 });
  const share = (year, options) => Array.from({ length: 50 }, (_, i) => tiersOf(b(year), { rand: mulberry32(i), ...options }).length > 1).filter(Boolean).length / 50;
  assert.equal(share(1900), 0);
  assert.ok(share(1920) > 0.7);
  assert.equal(share(1920, { straight: true }), 0);
});

test('only the slabs of towers that nothing stands on get a parapet', () => {
  for (const tower of TOWERS) {
    for (const slab of openSlabs(tower)) {
      for (const other of tower.slabs) {
        if (other.from < slab.to - 0.05 || other.from > slab.to + 0.9) continue;
        const [a, b, c] = other.polygon.outer, x = (a.x + b.x + c.x) / 3, z = (a.z + b.z + c.z) / 3;
        if (polygonContains(other.polygon, x, z)) assert.ok(!polygonContains(slab.polygon, x, z));
      }
    }
  }
});
