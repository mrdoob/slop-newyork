import * as THREE from 'three/webgpu';
import { attribute, color, float, select, vec3 } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { part, roundedBox } from './vehicles.js';

// The player's bicycle: a city bike with a lugged steel frame, merged into one mesh per part that moves (the frame, the fork & bars,
// each wheel, the two cranks and the pedals), all with one material that tells paint, metal & rubber apart by part id.
const BIKE_PARTS = { PAINT: 0, METAL: 1, RUBBER: 2, TAIL_LAMP: 3, HEAD_LAMP: 4 };
const WHEEL = { radius: 0.326, tyre: 0.018, rim: 0.304, spokes: 28 }; // 700 x 35C
const AXLE_Y = 0.344;
const AXLE_Z = 0.58;
const HEAD_TOP = new THREE.Vector3(0, 0.844, 0.415), HEAD_BOTTOM = new THREE.Vector3(0, 0.704, 0.455);
// What the front turns about
const STEERING = { point: HEAD_TOP, axis: HEAD_TOP.clone().sub(HEAD_BOTTOM).normalize() };

const at = (x, y, z) => new THREE.Vector3(x, y, z);

function tube(from, to, radius, id, endRadius = radius, segments = 10) {
  const axis = to.clone().sub(from);
  const g = new THREE.CylinderGeometry(endRadius, radius, axis.length(), segments, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(at(0, 1, 0), axis.normalize()));
  return part(g.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2), id);
}

function disc(radius, width, x, y, z, id, segments = 24) {
  return part(new THREE.CylinderGeometry(radius, radius, width, segments).rotateZ(Math.PI / 2).translate(x, y, z), id);
}

// A fender: an arc round a wheel from angle `a0` to `a1` (0: forward, a quarter turn: up)
function fender(z, a0, a1) {
  const g = new THREE.CylinderGeometry(0.356, 0.356, 0.055, 14, 1, true, a0, a1 - a0);
  const inside = g.clone();
  inside.index.array.reverse();
  inside.attributes.normal.array.forEach((v, i, normals) => { normals[i] = -v; });
  // the cylinder's angle runs from +z towards +x: turned onto the wheel's axle, from +z up
  return [g, inside].map((s) => part(s.rotateZ(Math.PI / 2).translate(0, AXLE_Y, z), BIKE_PARTS.PAINT));
}

/** Everything that doesn't turn. `frame` = { seat, bracket }: where the rider sits and pedals. */
function buildBicycleFrameGeometry({ seat, bracket }) {
  const { PAINT, METAL, RUBBER, TAIL_LAMP } = BIKE_PARTS;
  const seatCluster = at(0, 0.744, -0.235);
  const parts = [
    tube(seatCluster, HEAD_TOP.clone().lerp(HEAD_BOTTOM, 0.2), 0.016, PAINT),
    tube(bracket, HEAD_BOTTOM.clone().lerp(HEAD_TOP, 0.2), 0.02, PAINT),
    tube(bracket, seatCluster, 0.017, PAINT),
    tube(HEAD_BOTTOM, HEAD_TOP, 0.022, PAINT),
    // seat post, saddle & its nose
    tube(seatCluster, at(0, seat.y - 0.06, seat.z), 0.0135, METAL),
    part(roundedBox(0.07, 0.022, 0.13, 0.02, 0.012).translate(0, seat.y - 0.035, seat.z - 0.05), RUBBER),
    part(roundedBox(0.026, 0.018, 0.17, 0.016, 0.01).translate(0, seat.y - 0.035, seat.z + 0.08), RUBBER),
    // bottom bracket, chainring, sprocket & chain on the right (-x)
    disc(0.024, 0.075, 0, bracket.y, bracket.z, PAINT, 14),
    disc(0.088, 0.004, -0.045, bracket.y, bracket.z, METAL, 28),
    disc(0.04, 0.012, -0.045, AXLE_Y, -AXLE_Z, METAL, 16),
    tube(at(-0.045, bracket.y + 0.087, bracket.z), at(-0.045, AXLE_Y + 0.039, -AXLE_Z), 0.0045, METAL, 0.0045, 4),
    tube(at(-0.045, bracket.y - 0.087, bracket.z), at(-0.045, AXLE_Y - 0.039, -AXLE_Z), 0.0045, METAL, 0.0045, 4),
    ...fender(-AXLE_Z, 0.95, 3.3),
    part(roundedBox(0.022, 0.016, 0.03, 0.01, 0.005).translate(0, 0.829, seatCluster.z - 0.055), TAIL_LAMP)
  ];
  for (const side of [-1, 1]) {
    const axle = side * 0.055;
    parts.push(
      tube(at(side * 0.02, bracket.y, bracket.z), at(axle, AXLE_Y, -AXLE_Z), 0.011, PAINT, 0.008),
      tube(at(side * 0.014, seatCluster.y - 0.02, seatCluster.z), at(axle, AXLE_Y, -AXLE_Z), 0.009, PAINT, 0.007)
    );
  }
  return mergeGeometries(parts);
}

/** What turns with the bars, except for the wheel. `frame` = { bars, gripHalf }: where the rider holds on. */
function buildBicycleFrontGeometry({ bars, gripHalf }) {
  const { PAINT, METAL, RUBBER, HEAD_LAMP } = BIKE_PARTS;
  const parts = [
    // stem & bars, swept back to the grips
    tube(HEAD_TOP, at(0, bars.y, bars.z), 0.014, METAL),
    tube(at(-0.09, bars.y, bars.z + 0.03), at(0.09, bars.y, bars.z + 0.03), 0.012, METAL),
    tube(at(0, bars.y, bars.z), at(0, bars.y, bars.z + 0.03), 0.016, METAL),
    ...fender(AXLE_Z, 0.75, 2.6),
    part(roundedBox(0.026, 0.022, 0.05, 0.012, 0.006).translate(0, 0.824, 0.47), HEAD_LAMP)
  ];
  for (const side of [-1, 1]) {
    const axle = side * 0.055;
    const crown = at(side * 0.036, 0.699, 0.458);
    parts.push(
      // fork blade, raked forward
      tube(HEAD_BOTTOM, crown, 0.014, PAINT),
      tube(crown, at(axle, 0.484, 0.525), 0.013, PAINT, 0.011),
      tube(at(axle, 0.484, 0.525), at(axle, AXLE_Y, AXLE_Z), 0.011, PAINT, 0.008),
      tube(at(side * 0.09, bars.y, bars.z + 0.03), at(side * (gripHalf - 0.05), bars.y + 0.004, bars.z), 0.011, METAL),
      tube(at(side * (gripHalf - 0.05), bars.y + 0.004, bars.z), at(side * (gripHalf + 0.06), bars.y, bars.z - 0.035), 0.0165, RUBBER),
      // brake lever
      tube(at(side * (gripHalf - 0.05), bars.y - 0.012, bars.z + 0.02), at(side * (gripHalf + 0.03), bars.y - 0.02, bars.z + 0.025), 0.005, METAL, 0.004, 6)
    );
  }
  return mergeGeometries(parts);
}

/** A wheel centred on the origin, turning about x: tyre, rim, hub & spokes, which cross on their way from flange to rim */
function buildBicycleWheelGeometry() {
  const { METAL, RUBBER } = BIKE_PARTS;
  const parts = [
    part(new THREE.TorusGeometry(WHEEL.radius, WHEEL.tyre, 10, 48).rotateY(Math.PI / 2), RUBBER),
    part(new THREE.TorusGeometry(WHEEL.rim, 0.011, 6, 48).scale(1, 1, 1.25).rotateY(Math.PI / 2), METAL),
    disc(0.016, 0.1, 0, 0, 0, METAL, 12)
  ];
  for (let i = 0; i < WHEEL.spokes; i++) {
    const side = i % 2 ? 1 : -1;
    const rim = (i / WHEEL.spokes) * Math.PI * 2;
    const hub = rim + (i % 4 < 2 ? 1 : -1) * 1.1;
    parts.push(tube(
      at(side * 0.03, Math.sin(hub) * 0.026, Math.cos(hub) * 0.026),
      at(0, Math.sin(rim) * (WHEEL.rim - 0.008), Math.cos(rim) * (WHEEL.rim - 0.008)),
      0.0014, METAL, 0.0014, 3
    ));
  }
  return mergeGeometries(parts);
}

/** Both cranks, turning about the bottom bracket at the origin */
function buildBicycleCrankGeometry(length) {
  return mergeGeometries([1, -1].flatMap((side) => [
    tube(at(side * 0.055, 0, 0), at(side * 0.066, -side * length, 0), 0.013, BIKE_PARTS.METAL, 0.01, 8),
    tube(at(side * 0.06, -side * length, 0), at(side * 0.14, -side * length, 0), 0.006, BIKE_PARTS.METAL, 0.006, 6)
  ]));
}

function buildBicyclePedalGeometry() {
  return part(roundedBox(0.045, 0.011, 0.085, 0.009, 0.004), BIKE_PARTS.RUBBER);
}

let _bicycleMat = null;

function createBicycleMaterial(paint = 0x0a4fb8) {
  if (_bicycleMat) return _bicycleMat;
  const id = attribute('partId', 'float');
  const { PAINT, METAL, TAIL_LAMP, HEAD_LAMP } = BIKE_PARTS;
  const pick = (values, other) => values.reduce((rest, [part, value]) => select(id.sub(part).abs().lessThan(0.25), value, rest), other);
  const mat = new THREE.MeshStandardNodeMaterial();
  mat.colorNode = pick([[PAINT, color(paint)], [METAL, color(0xb9bdc1)], [TAIL_LAMP, color(0x8a0c14)], [HEAD_LAMP, color(0xe8edf2)]], color(0x1a1b1d));
  mat.roughnessNode = pick([[PAINT, float(0.12)], [METAL, float(0.24)], [TAIL_LAMP, float(0.1)], [HEAD_LAMP, float(0.1)]], float(0.72));
  // (paint is a clear coat, see FINISH in cars.js)
  mat.metalnessNode = pick([[PAINT, float(0.004)], [METAL, float(1.0)]], float(0.0));
  mat.emissiveNode = pick([[TAIL_LAMP, color(0xff1e26).mul(2.2)], [HEAD_LAMP, vec3(1.6, 1.65, 1.7)]], vec3(0.0));
  _bicycleMat = mat;
  return mat;
}

export {
  STEERING,
  buildBicycleFrameGeometry,
  buildBicycleFrontGeometry,
  buildBicycleWheelGeometry,
  buildBicycleCrankGeometry,
  buildBicyclePedalGeometry,
  createBicycleMaterial
};
