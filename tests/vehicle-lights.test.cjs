const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
  copy({ x, y, z }) { return this.set(x, y, z); }
  applyMatrix4({ elements: e }) {
    const { x, y, z } = this;
    return this.set(e[0] * x + e[4] * y + e[8] * z + e[12],
      e[1] * x + e[5] * y + e[9] * z + e[13],
      e[2] * x + e[6] * y + e[10] * z + e[14]);
  }
}
class Color {
  setHex(hex) { this.hex = hex; return this; }
  lerp() { return this; }
  setRGB(r, g, b) { Object.assign(this, { r, g, b }); return this; }
}
class SpotLight {
  constructor(color, intensity, distance, angle, penumbra, decay) {
    Object.assign(this, { intensity, distance, angle, penumbra, decay, color: new Color(), castShadow: false });
    this.position = new Vector3();
    this.target = { position: new Vector3() };
  }
}

// Just enough of TSL to run the pattern on numbers and arrays of 3
const vector = (v) => Object.assign([...v], {
  dot: (o) => number(v[0] * o[0] + v[1] * o[1] + v[2] * o[2]),
  toConst() { return this; }
});
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const number = (n) => ({
  valueOf: () => n, toConst() { return this; }, abs: () => number(Math.abs(n)), pow2: () => number(n * n),
  add: (o) => number(n + o), sub: (o) => number(n - o), mul: (o) => number(n * o), div: (o) => number(n / o), pow: (o) => number(n ** o)
});
const cross = (a, b) => vector([a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]);
const normalize = (v) => { const l = Math.hypot(...v); return vector(v.map((x) => x / l)); };
const tsl = {
  float: number, cross, normalize, exp: (x) => number(Math.exp(x)), max: (a, b) => number(Math.max(a, b)),
  smoothstep: (a, b, x) => number(smooth(a, b, x))
};

const { LOW_BEAM, VehicleLights, lowBeam, lampScale } = loadModule(readFileSync(join(__dirname, '../js/vehicle-lights.js'), 'utf8'), {
  imports: {
    'three/webgpu': { SpotLight, Color, Vector3 }, 'three/tsl': tsl,
    'three/addons/lighting/ClusteredLighting.js': { ClusteredLighting: class {} },
    'three/addons/tsl/lighting/ClusteredLightsNode.js': { default: class {} }
  }
});
// As in js/cars.js: x, y, and the half-width & half-height of the lamp
const sedan = { headlight: [0.56, 0.705, 0.25, 0.06], taillight: [0.6, 0.85, 0.27, 0.05], zFront: 2.25, zRear: -2.3 };
const identity = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
const group = () => ({ add() {} });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} should equal ${b}`);

test('a low beam is cut off above the horizon, reaches further on the kerb side and lights the road evenly', () => {
  const forward = vector([0, 0, 1]), up = vector([0, 1, 0]); // the right-hand side is -x
  const beam = (x, y) => Number(lowBeam(normalize([x, y, 1]), forward, up));
  const strongest = beam(0, -0.03);
  assert.ok(strongest > 0.5 && strongest <= 1.01, `${strongest}`);
  assert.ok(beam(0, 0.03) < strongest * 0.02, 'hardly any above the horizon');
  assert.ok(beam(0, 0.03) > 0, 'but some, which shows from afar');
  assert.ok(beam(-0.08, -0.008) > 2 * beam(0.08, -0.008), 'higher towards the kerb');
  assert.ok(beam(0.4, -0.04) > 0.05 && beam(-0.4, -0.04) > 0.05, 'wide');
  assert.equal(beam(0.8, -0.04), 0);
  assert.equal(beam(0.3, -0.04) > 0 && Number(lowBeam(normalize([0, -0.1, -1]), forward, up)), 0);
  // The light on the road from lamps 0.7 m above it
  const road = (z) => beam(0, -0.7 / z) * 0.7 / z ** 3;
  assert.ok(road(3) / road(25) < 60, `${road(3) / road(25)}`); // it would be 580 times as much if the lamp shone evenly
});

test('the nearest vehicles get a light for each headlamp, the others one as strong as both', () => {
  const lights = new VehicleLights(group(), 3, 1);
  const lamps = [0, 0, 0];
  lights.begin();
  lights.add(sedan, identity, 1, { lamps });
  lights.add(sedan, identity, 0.5, { lamps });
  assert.equal(lights.full, false);
  lights.end();
  const [left, right, both, off] = lights.beams;
  close(left.position.x, -sedan.headlight[0]);
  close(right.position.x, sedan.headlight[0]);
  close(right.position.y, sedan.headlight[1]);
  assert.ok(right.position.z > sedan.zFront);
  close(both.position.x, 0);
  assert.equal(left.intensity + right.intensity, 2 * LOW_BEAM.intensity);
  assert.equal(both.intensity, LOW_BEAM.intensity);
  assert.equal(off.intensity, 0);
  assert.equal(lights.tails[2].intensity, 0);
  lights.add(sedan, identity, 1, { lamps });
  assert.equal(lights.full, true);
  lights.add(sedan, identity, 1, { lamps }); // no room: ignored
});

test('lamps follow the yaw and slope of the body and reuse starts afresh', () => {
  const pitch = -Math.atan(0.1), s = Math.sin(pitch), c = Math.cos(pitch);
  const matrix = { elements: [0, 0, -1, 0, s, c, 0, 0, c, -s, 0, 0, 30, 7.6, -10, 1] };
  const lights = new VehicleLights(group(), 1, 0);
  const place = (m) => { lights.begin(); lights.add(sedan, m, 1, { lamps: [0, 0, 0] }); lights.end(); return lights.beams[0]; };
  for (let i = 0; i < 2; i++) {
    const beam = place(matrix);
    const slope = (beam.target.position.y - beam.position.y) / (beam.target.position.x - beam.position.x);
    close(slope, 0.1); // as steep as the road
    assert.ok(beam.position.x > 32 && beam.position.y > 7.6);
  }
  const beam = place(null); // in a group that is the body itself
  close(beam.target.position.y, beam.position.y);
});

test('brakes make the light behind a car stronger, and turn signals move it to their side and towards amber', () => {
  const lights = new VehicleLights(group(), 1, 0);
  const tail = (lamps) => {
    lights.begin();
    lights.add(sedan, null, 1, { lamps });
    const { position, color, intensity } = lights.tails[0];
    return { x: position.x, z: position.z, green: color.g / color.r, intensity };
  };
  const driving = tail([0, 0, 0]), braking = tail([1, 0, 0]), left = tail([0, 1, 0]), right = tail([0, 0, 1]), hazards = tail([0, 1, 1]);
  assert.ok(driving.z < sedan.zRear);
  assert.ok(braking.intensity > 3 * driving.intensity);
  close(braking.green, driving.green);
  assert.ok(left.x > 0.2 && right.x < -0.2);
  close(hazards.x, 0);
  assert.ok(left.green > 5 * driving.green);
});

test('the lamps light the city from dusk on only', () => {
  assert.equal(lampScale(0.24), 0);
  assert.equal(lampScale(0.48), 0);
  assert.ok(lampScale(1.25) > 0.5 && lampScale(1.55) > lampScale(1.25));
});
