import assert from 'node:assert/strict';
import test from 'node:test';
import { modelCar, BODY_SPECS } from '../js/car-models.js';

// The most triangles a body with its four wheels & glass may have at each level of detail
const BUDGET = [130000, 48000, 14000, 3000];

for (const kind of Object.keys(BODY_SPECS)) {
  test(`${kind}: every level of detail is a whole vehicle within its budget`, () => {
    const spec = BODY_SPECS[kind];
    for (let level = 0; level < 4; level++) {
      const { body, glass, wheel } = modelCar(kind, level);
      const triangles = body.triangles + (glass?.triangles ?? 0) + wheel.triangles * 4;
      assert.ok(triangles < BUDGET[level], `level ${level} has ${triangles} triangles`);
      assert.equal(!!glass, level < 2, 'the near levels have clear glass');
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (const b of [body, glass, wheel]) {
        if (!b) continue;
        assert.ok(b.position.every(Number.isFinite) && b.normal.every(Number.isFinite), `level ${level} has only finite vertices`);
        assert.ok(b.tint.every((v) => v >= 0 && v <= 1) && b.finish.every((v) => v >= 0 && v <= 1), `level ${level}'s materials fit in bytes`);
      }
      body.position.forEach((v, i) => { min[i % 3] = Math.min(min[i % 3], v); max[i % 3] = Math.max(max[i % 3], v); });
      assert.ok(min[1] > 0.02, 'nothing touches the road but the tyres');
      assert.ok(Math.abs(max[2] - spec.zFront) < 0.25 && Math.abs(min[2] - spec.zRear) < 0.12, `level ${level} is as long as its spec: ${min[2]} to ${max[2]}`);
      assert.ok(Math.abs(max[0] + min[0]) < 0.05, 'it is as wide on the left as on the right');
      const reach = wheel.position.reduce((r, v, i) => (i % 3 === 1 ? Math.max(r, Math.abs(v)) : r), 0);
      assert.ok(Math.abs(reach - spec.wheelRadius) < spec.wheelRadius * 0.08, 'its tyres reach the road');
    }
  });

  test(`${kind}: its skin faces outwards`, () => {
    const { body: { position: P, normal: N, index } } = modelCar(kind, 2);
    let wrong = 0;
    for (let i = 0; i < index.length; i += 3) {
      const [a, b, c] = [index[i] * 3, index[i + 1] * 3, index[i + 2] * 3];
      const u = [0, 1, 2].map((k) => P[b + k] - P[a + k]), v = [0, 1, 2].map((k) => P[c + k] - P[a + k]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (n[0] * N[a] + n[1] * N[a + 1] + n[2] * N[a + 2] < -1e-6) wrong++;
    }
    assert.ok(wrong < (index.length / 3) * 0.02, `${wrong} of ${index.length / 3} triangles face against their normals`);
  });
}
