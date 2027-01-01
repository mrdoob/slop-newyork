import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import '../tools/local-fetch.mjs';
import { REAL_BUILDINGS } from '../js/building-geodata.js';
import { decodeSetbacks, loadSetbacks, signature } from '../js/setbacks.js';

test('the survey fits the shipping city and has a small separate payload', async () => {
  let downloads = 0;
  const survey = await loadSetbacks(REAL_BUILDINGS, () => { downloads++; });
  assert.equal(downloads, 1);
  assert.ok(survey.size > 5000);
  assert.ok(statSync(new URL('../js/setbacks.bin', import.meta.url)).size < 90000);
  let deep = 0, shallow = 0;
  for (const [lot, { base, upper }] of survey) {
    let y = base, nearOnly = false;
    for (const step of upper) {
      assert.equal(step.from, y);
      assert.ok(step.height > y);
      if (nearOnly) assert.ok(step.nearOnly, 'LOD must always remove a suffix of a tower');
      nearOnly = step.nearOnly;
      if (nearOnly) shallow++; else deep++;
      for (const p of step.polygons) {
        for (const ring of [p.outer, ...p.holes]) {
          let twiceArea = 0;
          for (const [i, point] of ring.entries()) {
            const next = ring[(i + 1) % ring.length];
            assert.ok(Number.isInteger(point.x * 2) && Number.isInteger(point.z * 2));
            assert.ok(next.x !== point.x || next.z !== point.z);
            twiceArea += point.x * next.z - next.x * point.z;
          }
          assert.ok(Math.abs(twiceArea) > 0);
        }
      }
      y = step.height;
    }
    assert.equal(y, lot.height);
  }
  assert.ok(deep > 1000 && shallow > 4000);
});

test('reject changed footprints, holes, heights, bad offsets and incomplete levels', () => {
  const ring = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }];
  const lots = [{ polygons: [{ outer: ring, holes: [] }], height: 20, minX: 0, maxX: 10, minZ: 0, maxZ: 10 }];
  const version = signature(lots);
  const row = (delta = 1, base = 10, top = 20, offsets = [2, 2, 6, 0, 0, 6]) => [delta, base, [[top, [[offsets]]]]];
  const good = [version, [row()]];
  assert.equal(decodeSetbacks(lots, good).size, 1);
  for (const invalid of [row(0), row(2), row(1, 20), row(1, 5), row(1, 10, 19),
    row(1, 10, 20, [2, 4]), row(1, 10, 20, [99, 1, 0, 1, 1, 0])]) {
    assert.throws(() => decodeSetbacks(lots, [version, [invalid]]));
  }
  for (const mutation of [{ height: 21 }, { polygons: [{ outer: ring, holes: [ring] }] },
    { polygons: [{ outer: ring.slice().reverse(), holes: [] }] }]) {
    assert.throws(() => decodeSetbacks([{ ...lots[0], ...mutation }], good), /do not match/);
  }
});
