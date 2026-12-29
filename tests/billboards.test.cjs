const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const node = new Proxy(() => node, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : node) });
const { coverWall } = loadModule(readFileSync(join(__dirname, '../js/billboards.js'), 'utf8'), {
  imports: {
    'three/webgpu': {},
    'three/tsl': new Proxy({}, { get: () => node, has: () => true }),
    'three/addons/utils/BufferGeometryUtils.js': {},
    './billboard-ads.js': {},
    './tsl-materials.js': {}
  }
});

test('screens stay on their wall, apart from each other, and neighbours show different channels', () => {
  let seed = 1;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const [length, top] of [[8, 16], [16, 60], [24, 62], [61, 30], [140, 62]]) {
    const placed = [];
    const builder = {
      shown: new Array(12).fill(0),
      addScreen(at, w, h, channel) { this.shown[channel]++; placed.push({ u: at.x - 100, y: at.y, w, h, channel }); },
      addRibbon(at, w) { placed.push({ u: at.x - 100, y: at.y, w, h: 1.15, channel: -1 }); }
    };
    coverWall(builder, { x: 100, z: 50, nx: 0, nz: 1 }, length, 7.5, top, random); // facing +z, so along x
    assert.ok(placed.length > 0, `${length} x ${top}`);
    placed.forEach((a, i) => {
      assert.ok(Math.abs(a.u) + a.w / 2 <= length / 2 + 1e-6 && a.y - a.h / 2 >= 7.5 && a.y + a.h / 2 <= top + 1e-6, JSON.stringify(a));
      for (const b of placed.slice(i + 1)) {
        const apart = Math.max(Math.abs(a.u - b.u) - (a.w + b.w) / 2, Math.abs(a.y - b.y) - (a.h + b.h) / 2);
        assert.ok(apart > 0.05, `${JSON.stringify(a)} ${JSON.stringify(b)}`);
        if (Math.abs(a.u - b.u) < 0.01 && apart < 0.6) assert.notEqual(a.channel, b.channel);
      }
    });
  }
});
