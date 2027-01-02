import { polygonContains, polygonBoxOverlaps } from './building-collision.js';

// Shop walls split into equal shops of about 7.5 m: building-footprints.js draws each with the storefront material,
// and the awnings hang on the same shops
const shopsAlong = (wallLength) => Math.max(Math.round(wallLength / 7.5), 1);
// How far an awning reaches out over the sidewalk
const AWNING_PROJECTION = 1.4;

// Who keeps the shop centred at x, z on its wall, so that its storefront (building-footprints.js) and the awning hung
// on it (storefront-details.js) agree. `shop` tells shops apart (their middles on a quarter-metre grid), `namePick`
// (0..1) chooses the name, `seed` (0..999) the rest of the look, and lit shops keep their lights on day and night while
// the others pull their roll-down gates in the evening. `namePick` sits in the middle of one of 4096 bins, so the
// shader's float maths picks the same name as JS.
function shopAt(x, z) {
  const ix = Math.round(x * 4), iz = Math.round(z * 4);
  let h = Math.imul(ix, 0x9e3779b1) ^ Math.imul(iz, 0x85ebca77);
  const next = () => {
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
  return { shop: ix + ',' + iz, namePick: (Math.floor(next() * 4096) + 0.5) / 4096, seed: Math.floor(next() * 1000),
    lit: next() < 0.72 };
}

function boxCorners(x, z, w, d, cs, sn) {
  return [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([u, v]) =>
    ({ x: x + u * cs + v * sn, z: z - u * sn + v * cs }));
}

// Corners alone miss concave notches and holes enclosed by the rectangle.
function containsBox(polygon, x, z, w, d, cs, sn) {
  if (!boxCorners(x, z, w, d, cs, sn).every((p) => polygonContains(polygon, p.x, p.z))) return false;
  const hx = w / 2, hz = d / 2;
  for (const ring of [polygon.outer, ...polygon.holes]) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const ax = (a.x - x) * cs - (a.z - z) * sn, az = (a.x - x) * sn + (a.z - z) * cs;
      const bx = (b.x - x) * cs - (b.z - z) * sn, bz = (b.x - x) * sn + (b.z - z) * cs;
      if (Math.abs(ax) < hx && Math.abs(az) < hz) return false;
      for (const u of [-hx, hx]) {
        const t = (u - ax) / (bx - ax);
        if (t >= 0 && t <= 1 && Math.abs(az + (bz - az) * t) < hz) return false;
      }
      for (const v of [-hz, hz]) {
        const t = (v - az) / (bz - az);
        if (t >= 0 && t <= 1 && Math.abs(ax + (bx - ax) * t) < hx) return false;
      }
    }
  }
  return true;
}

// `groundFloor`: the height of the building's shop fronts, the top of its storefronts
function addBuildingDetails(b, detail, { masonry, rand, neighbours, groundFloor }) {
  const roofY = b.height + 0.22;
  const streetReserves = [];
  const edges = b.polygons.flatMap((polygon) => polygon.outer.map((a, i, ring) => {
    const c = ring[(i + 1) % ring.length], dx = c.x - a.x, dz = c.z - a.z;
    const length = Math.hypot(dx, dz);
    return { x: (a.x + c.x) / 2, z: (a.z + c.z) / 2, nx: dz / length, nz: -dx / length, length, polygon };
  })).filter((edge) => edge.length >= 4).sort((a, b) => b.length - a.length);
  if (!edges.length || b.height < 6) return streetReserves;

  function blocked(x, z, w, d, cs, sn, roof = false) {
    // The bounds of the box, a little enlarged, spare most neighbours the exact test
    const hx = (w * Math.abs(cs) + d * Math.abs(sn)) / 2 + 0.01, hz = (w * Math.abs(sn) + d * Math.abs(cs)) / 2 + 0.01;
    return neighbours.some((r) => r.x0 < x + hx && r.x1 > x - hx && r.z0 < z + hz && r.z1 > z - hz && (!roof || (r.polygons !== b.polygons && (r.height ?? Infinity) > roofY - 0.1))
      && r.polygons.some((p) => polygonBoxOverlaps(p, x, z, w / 2, d / 2, cs, sn)));
  }

  if (masonry) {
    for (const e of edges.slice(0, 16)) {
      const x = e.x - e.nx * 0.1, z = e.z - e.nz * 0.1;
      const cs = -e.nz, sn = -e.nx;
      if (blocked(x, z, e.length - 0.1, 0.65, cs, sn, true)) continue;
      detail.cornices.push({ x, y: roofY, z, w: e.length - 0.1, h: 0.55, d: 0.65, ry: Math.atan2(sn, cs) });
    }
  }

  const ringArea = (ring) => Math.abs(ring.reduce((n, a, i) => {
    const c = ring[(i + 1) % ring.length];
    return n + a.x * c.z - c.x * a.z;
  }, 0));
  const area = (p) => ringArea(p.outer) - p.holes.reduce((n, ring) => n + ringArea(ring), 0);
  const polygon = b.polygons.reduce((a, c) => area(a) > area(c) ? a : c);
  const edge = edges.find((e) => e.polygon === polygon);
  if (edge) {
    const cs = -edge.nz, sn = -edge.nx, ry = Math.atan2(sn, cs);
    const us = polygon.outer.map((p) => (p.x - b.cx) * cs - (p.z - b.cz) * sn);
    const vs = polygon.outer.map((p) => (p.x - b.cx) * sn + (p.z - b.cz) * cs);
    const minU = Math.min(...us), maxU = Math.max(...us), minV = Math.min(...vs), maxV = Math.max(...vs);
    const occupied = [];
    function roofSpot(w, d) {
      if (maxU - minU < w + 1 || maxV - minV < d + 1) return null;
      for (let i = 0; i < 8; i++) {
        const u = minU + w / 2 + 0.5 + rand() * (maxU - minU - w - 1);
        const v = minV + d / 2 + 0.5 + rand() * (maxV - minV - d - 1);
        const x = b.cx + u * cs + v * sn, z = b.cz - u * sn + v * cs;
        if (!containsBox(polygon, x, z, w + 0.6, d + 0.6, cs, sn) || blocked(x, z, w, d, cs, sn, true)
          || occupied.some((p) => polygonBoxOverlaps(p, x, z, w / 2 + 0.3, d / 2 + 0.3, cs, sn))) continue;
        occupied.push({ outer: boxCorners(x, z, w, d, cs, sn), holes: [] });
        return { x, y: roofY, z, ry };
      }
      return null;
    }
    if (masonry && b.height >= 14 && rand() < 0.25) {
      const spot = roofSpot(4, 4);
      if (spot) detail.waterTowers.push(spot);
    }
    if (rand() < 0.35) {
      const w = 2.4 + rand() * 2.6, d = 2.4 + rand() * 2.6, spot = roofSpot(w, d);
      if (spot) detail.hvacUnits.push({ ...spot, w, d, h: masonry ? 2.4 : 3.4 });
    }
  }

  let count = 0;
  for (const e of edges) {
    const units = shopsAlong(e.length), unit = e.length / units;
    for (let i = 0; i < units && count < 4; i++) {
      if (rand() > 0.3) continue;
      const u = (i + 0.5) * unit - e.length / 2, d = Math.min(8.5, unit - 0.5);
      const x = e.x - e.nz * u, z = e.z + e.nx * u, cs = e.nx, sn = -e.nz;
      // Keep storefronts out of courtyards and away from neighbouring walls or fire escapes.
      if (blocked(x + e.nx * 2.65, z + e.nz * 2.65, 5.2, d + 0.4, cs, sn)) continue;
      const ry = Math.atan2(sn, cs);
      let item;
      if (!detail.scaffoldSheds.length && rand() < 0.06) {
        // Along as much of the front as nothing stands in front of
        const open = (k) => k >= 0 && k < units && !blocked(e.x - e.nz * ((k + 0.5) * unit - e.length / 2) + e.nx * 2.65, e.z + e.nx * ((k + 0.5) * unit - e.length / 2) + e.nz * 2.65, 5.2, unit, cs, sn);
        let first = i, last = i;
        while (open(first - 1)) first--;
        while (open(last + 1)) last++;
        const middle = ((first + last + 1) / 2) * unit - e.length / 2;
        item = { x: e.x - e.nz * middle + e.nx * 2, y: 0.22, z: e.z + e.nx * middle + e.nz * 2, w: 3.8, d: first === last ? d : (last - first + 1) * unit - 0.5, ry };
        detail.scaffoldSheds.push(item);
      } else {
        if (!b.storefronts) continue;
        // A shed awning hung at the top of the shop front, as wide as the shop; x/z is the centre of its footprint
        const w = AWNING_PROJECTION;
        item = {
          x: x + e.nx * w / 2, y: groundFloor - 0.05, z: z + e.nz * w / 2, w, d, ry, ...shopAt(x, z),
          colorIdx: Math.floor(rand() * 8), stripes: rand() < 0.25, backlit: rand() < 0.35,
          // Half of them also hang a projecting blade sign at one end of the shop
          blade: rand() < 0.5 ? (rand() < 0.5 ? -1 : 1) : 0
        };
        detail.awnings.push(item);
      }
      const outer = boxCorners(item.x, item.z, item.w, item.d, cs, sn);
      const xs = outer.map((p) => p.x), zs = outer.map((p) => p.z);
      const reserve = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs),
        height: 0, polygons: [{ outer, holes: [] }] };
      streetReserves.push(reserve);
      neighbours.push(reserve);
      count++;
    }
    if (count === 4) break;
  }
  return streetReserves;
}

export { addBuildingDetails, shopsAlong, shopAt, AWNING_PROJECTION };
