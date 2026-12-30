import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const network = globalThis.fetch;
globalThis.fetch = async (url) => (String(url).startsWith('file:') ? new Response(await readFile(fileURLToPath(url))) : network(url));
const { TOWERS } = await import('../js/tower-geodata.js');
const { polygonContains } = await import('../js/building-collision.js');
const { GEO } = await import('../js/nyc-geodata.js');

const area = (ring) => Math.abs(ring.reduce((sum, p, i) => {
  const q = ring[(i + 1) % ring.length];
  return sum + p.x * q.z - q.x * p.z;
}, 0)) / 2;
const towerAt = (name) => {
  const { x, z } = GEO.landmarks[name];
  return TOWERS.find((t) => t.slabs.some((s) => polygonContains(s.polygon, x, z)));
};

test('the Empire State Building steps back to its real heights', () => {
  const { slabs, roofs } = towerAt('Empire State Building');
  const at = (y) => slabs.filter((s) => s.from <= y && s.to > y).reduce((sum, s) => sum + area(s.polygon.outer), 0);
  assert.ok(at(5) > 6500 && at(5) < 8500, `fills its lot (${at(5)} m2)`);
  for (const [low, high] of [[5, 50], [50, 100], [100, 200], [200, 270], [270, 300], [300, 315]]) assert.ok(at(low) > at(high), `narrower at ${high} m than at ${low} m`);
  assert.equal(Math.max(...slabs.map((s) => s.to)), 330);
  assert.equal(Math.round(Math.max(...roofs.map((r) => r.from + r.rise))), 443);
});

test('slabs stand on each other and never share a place', () => {
  for (const t of TOWERS) {
    for (const s of t.slabs) {
      assert.ok(s.to > s.from && s.polygon.outer.length >= 3);
      // Its middle belongs to one slab at that height alone
      const [a, b, c] = s.polygon.outer, x = (a.x + b.x + c.x) / 3, z = (a.z + b.z + c.z) / 3, y = (s.from + s.to) / 2;
      assert.ok(t.slabs.filter((o) => o.from < y && o.to > y && polygonContains(o.polygon, x, z)).length <= 1, `overlap at ${x}, ${z}`);
    }
    assert.ok(t.slabs.some((s) => s.from === 0) || t.roofs.length);
  }
});
