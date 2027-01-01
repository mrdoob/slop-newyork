// NYC Open Data. Generated with tools/build-setbacks.py.
// OTI footprints SHA-256 527b7e216dcacf923470cf021bf8c3c5ee192bc622f8d9a1a429ebccf3ddda06
// CityGML SHA-256 5df2790e32b9f95fa8d8ed09b726bd37c3b378f246fdef9d481d20622b5d3365
import { load } from './city-data.js';

// Identify the exact footprint order, including holes and roof heights. A
// stale companion file or a different city must never reshape another lot.
export function signature(buildings) {
  let hash = 0;
  const add = (n) => { hash = Math.imul(hash ^ n, 16777619); };
  for (const b of buildings) {
    add(b.height);
    add(b.polygons.length);
    for (const p of b.polygons) {
      add(p.holes.length);
      for (const ring of [p.outer, ...p.holes]) {
        add(ring.length);
        for (const point of ring) { add(point.x * 2); add(point.z * 2); }
      }
    }
  }
  return hash & 0x7fffffff;
}

export function decodeSetbacks(buildings, [version, rows]) {
  if (signature(buildings) !== version) throw new Error('The survey and the building pack do not match.');
  const result = new Map();
  let index = -1;
  for (const [delta, base, levels] of rows) {
    const building = buildings[index += delta];
    if (!building || delta < 1 || base < 7 || !levels.length) throw new Error('Invalid survey building.');
    const origin = building.polygons[0].outer[0];
    function ring(offsets) {
      if (offsets.length < 6 || offsets.length % 2) throw new Error('Invalid survey ring.');
      const points = [];
      let { x, z } = origin;
      for (let i = 0; i < offsets.length; i += 2) {
        x += offsets[i] / 2;
        z += offsets[i + 1] / 2;
        if (!(x >= building.minX - 1 && x <= building.maxX + 1 && z >= building.minZ - 1 && z <= building.maxZ + 1)) {
          throw new Error('Survey point outside its lot.');
        }
        points.push({ x, z });
      }
      return points;
    }
    let from = base;
    const upper = [];
    for (const [height, parts] of levels) {
      if (!(height > from) || !parts.length) throw new Error('Invalid survey level.');
      const polygons = parts.map(([outer, ...holes]) => ({ outer: ring(outer), holes: holes.map(ring) }));
      // Only the last few metres of shallow steps may drop out in the distance.
      upper.push({ polygons, from, height, nearOnly: building.height - from <= 8 });
      from = height;
    }
    if (from !== building.height) throw new Error('Survey roof height mismatch.');
    result.set(building, { base, upper });
  }
  return result;
}

export async function loadSetbacks(buildings, onDownload) {
  return decodeSetbacks(buildings, await load('./setbacks.bin', onDownload));
}
