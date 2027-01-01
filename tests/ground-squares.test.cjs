const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const source = readFileSync(join(__dirname, '../js/city-grid.js'), 'utf8');
const start = source.indexOf('function cutIntoSquares(');
const code = source.slice(start, source.indexOf('\n}\n', start) + 3);

class Attribute {
  constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  getZ(i) { return this.array[i * this.itemSize + 2]; }
}
class BufferGeometry {
  attributes = {};
  setAttribute(name, attribute) { this.attributes[name] = attribute; }
  setIndex(index) { this.index = index; }
}
const cutIntoSquares = new Function('THREE', `${code}; return cutIntoSquares;`)({ BufferGeometry, Float32BufferAttribute: Attribute });

test('the road is cut into small triangles without gaps, overlaps or cracks', () => {
  // Two triangles kilometres long that share a slanted edge
  const a = [-1234.5, 0, 9876.5], b = [1600.25, 0, 7000.75], c = [1100.5, 0, -8123.25], d = [-1700.75, 0, -7000.5];
  const source = new BufferGeometry();
  source.setAttribute('position', new Attribute([...a, ...b, ...c, ...a, ...c, ...d], 3));
  source.setAttribute('normal', new Attribute(Array(6).fill([0, 1, 0]).flat(), 3));
  source.setAttribute('uv', new Attribute(Array(12).fill(0), 2));
  const { attributes: { position }, index } = cutIntoSquares(source, 200);
  const at = (i) => [position.getX(i), position.getZ(i)];
  const length = (i, j) => Math.hypot(at(i)[0] - at(j)[0], at(i)[1] - at(j)[1]);
  const twiceArea = ([x0, z0], [x1, z1], [x2, z2]) => (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);

  let area = 0;
  const edges = new Set();
  for (let i = 0; i < index.length; i += 3) {
    const t = index.slice(i, i + 3);
    area += twiceArea(...t.map(at));
    t.forEach((v, j) => {
      const w = t[(j + 1) % 3];
      assert.ok(length(v, w) < 283);
      assert.ok(!edges.has(`${v},${w}`), 'an edge belongs to one triangle on each side');
      edges.add(`${v},${w}`);
    });
  }
  const flat = ([x, , z]) => [x, z];
  const whole = twiceArea(flat(a), flat(b), flat(c)) + twiceArea(flat(a), flat(c), flat(d));
  assert.ok(Math.abs(area / whole - 1) < 1e-6);
  // Only the outline has no triangle on its other side
  let open = 0;
  for (const edge of edges) {
    const [v, w] = edge.split(',');
    if (!edges.has(`${w},${v}`)) open += length(v, w);
  }
  const outline = [[a, b], [b, c], [c, d], [d, a]].reduce((sum, [p, q]) => sum + Math.hypot(p[0] - q[0], p[2] - q[2]), 0);
  assert.ok(Math.abs(open - outline) < 0.01);
});
