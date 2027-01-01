const assert = require('node:assert/strict');
const test = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { block, box, load } = require('./helpers/sidewalks.cjs');
const { loadModule } = require('./helpers/module.cjs');

const collision = loadModule(readFileSync(join(__dirname, '../js/building-collision.js'), 'utf8'));
const STOREFRONTS = ['CAFE', 'DELI', 'FLOWERS', 'BANK'].map((blade) => ({ blade }));
const BAY = { length: 2.44, depth: 3, clear: 2.75, top: 4.05 };

// A block of 120 x 60 m with a building 5 m in from the curb, in the busiest neighbourhood
function city({ standing = [], details = [], ...more } = {}) {
  const b = { ...block(0, 120, 0, 60), id: 3, park: 0, median: false, rect: true, district: 'midtown' };
  const blockAt = (x, z) => (x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ ? b : null);
  const entrances = load('subway-entrances.js', {
    './city-config.js': { BLOCKS: [b], blockAt }, './city-grid.js': { getStreetGroundHeight: () => 0.22 }, './subway-geodata.js': { SUBWAY_ENTRANCES: [] }, './building-collision.js': collision
  });
  const sites = load('sidewalk-sites.js', {
    './random.js': load('random.js'), './tsl-materials.js': { STOREFRONTS }, './subway-entrances.js': entrances, './sidewalk-models.js': { BAY, BAGS: 3 }
  });
  const building = { ...box(5, 115, 5, 55), minY: 0, maxY: 40 };
  return { b, building, ...sites, ...entrances, placed: sites.placeSidewalkObjects({ blocks: [b], blockAt, standing: [building, ...standing], details, ...more }) };
}
// Shops all along the front at z = 5, facing the street at z < 0
const shops = (namePick, more) => Array.from({ length: 10 }, (_, i) => ({ x: 15 + i * 9, z: 4.9, w: 0.2, d: 8, ry: Math.PI / 2, lit: true, seed: 100 + i * 37, namePick, ...more }));
const boxOf = ({ obb }, entrances) => entrances.box(obb.cx, obb.cz, obb.hx, obb.hz, obb.cs, obb.sn);

test('things stand on the sidewalk, clear of the building and of each other', () => {
  const c = city({ details: [{ awnings: shops(0.1), scaffoldSheds: [] }] });
  const boxes = c.placed.footprints.map((f) => boxOf(f, c));
  assert.ok(boxes.length > 30, `${boxes.length} things`);
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.minX >= 0 && a.maxX <= 120 && a.minZ >= 0 && a.maxZ <= 60, 'on the block');
    assert.ok(!c.overlaps(a, c.box(60, 30, 55, 25)), 'not in the building');
    for (const b of boxes.slice(i + 1)) assert.ok(!c.overlaps(a, b), 'not in one another');
  }
});

test('whatever is put down leaves room to walk past it', () => {
  const c = city({ details: [{ awnings: shops(0.1), scaffoldSheds: [] }] });
  for (const s of c.placed.sites) {
    const nx = Math.sin(s.yaw), nz = Math.cos(s.yaw), { obb } = s.collider;
    // 1.9 m in front of it, free of everything else
    const way = c.box(obb.cx + nx * (obb.hz + 0.95), obb.cz + nz * (obb.hz + 0.95), obb.hx * 0.98, 0.94, nz, nx);
    for (const o of c.placed.sites) if (o !== s) assert.ok(!c.overlaps(way, boxOf(o.collider, c)), `${o.kind} in front of a ${s.kind}`);
    assert.ok(!c.overlaps(way, c.box(60, 30, 55, 25)), `a building in front of a ${s.kind}`);
  }
});

test('nothing takes the place of what stood there, nor where it is kept free', () => {
  const tree = { ...box(28, 31, 0.5, 2.5), pedestrianOnly: true };
  const c = city({ standing: [tree], keepFree: [{ x: 60, z: 2, r: 4 }], plazas: [box(80, 120, 55, 60)] });
  for (const f of c.placed.footprints) {
    const a = boxOf(f, c);
    assert.ok(!c.overlaps(a, c.box(29.5, 1.5, 1.5, 1)));
    assert.ok(!c.overlaps(a, c.box(60, 2, 4, 4)));
    assert.ok(!c.overlaps(a, c.box(100, 57.5, 20, 2.5)));
  }
});

test('cafés put out tables, grocers their fruit, florists their flowers', () => {
  for (const [namePick, kind] of [[0.1, 'tables'], [0.3, 'produce'], [0.6, 'flowers']]) {
    const c = city({ details: [{ awnings: shops(namePick), scaffoldSheds: [] }] });
    const own = c.placed.sites.filter((s) => s.kind === kind);
    assert.ok(own.length > 0, kind);
    for (const s of own) assert.ok(s.z > 3 && Math.cos(s.yaw) < -0.99, `${kind} by the wall, facing the street`);
  }
});

test('people can walk under a shed, between its legs', () => {
  const c = city({ details: [{ awnings: [], scaffoldSheds: [{ x: 60, z: 4.9, w: 0.2, d: 20, ry: Math.PI / 2 }] }] });
  const shed = c.placed.sites.find((s) => s.kind === 'shed');
  assert.ok(shed);
  const way = c.box(60, 3, 9, 0.9);
  assert.ok(!c.placed.footprints.some((f) => c.overlaps(way, boxOf(f, c))));
  assert.ok(c.placed.colliders.some((k) => k.thin), 'it has legs');
  for (const k of c.placed.colliders) if (!k.thin && k.minY > 1) assert.ok(k.minY > 2.5, 'its deck is overhead');
});

test('a site is always made of the same things, standing within it', () => {
  const c = city({ details: [{ awnings: shops(0.1), scaffoldSheds: [] }] });
  for (const s of c.placed.sites) {
    const parts = c.partsOf(s);
    assert.ok(parts.length > 0);
    assert.deepEqual(parts, c.partsOf(s));
    const { obb } = s.collider;
    for (const p of parts) {
      const dx = p.x - obb.cx, dz = p.z - obb.cz;
      assert.ok(Math.abs(dx * obb.cs - dz * obb.sn) <= obb.hx + 0.1 && Math.abs(dx * obb.sn + dz * obb.cs) <= obb.hz + 0.1, `${p.model} of a ${s.kind}`);
    }
  }
});
