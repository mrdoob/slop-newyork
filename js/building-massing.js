import { polygonContains } from './building-collision.js';
import { polygonArea } from './polygon.js';

// The survey gives every building one outline & one height. Here the tall ones that OpenStreetMap has no parts of (towers.js)
// get the shape that their age suggests: the stepped tops of the 1916 zoning law, the terraces of the white-brick apartment
// houses, the podiums of glass towers. Flat roofs sink behind parapets & carry the screens around their machines.

const PARAPET = 0.9; // m, of wall above the roof
const RIM = 0.45; // m, its thickness
const PARAPETS_FROM = 30; // m: lower buildings keep their plain roofs, as there are some 30,000 of them
const FOOT = 0.22; // m, of the walls over the road: heights count from it, storeys from the road

const cross = (a, b) => a.x * b.z - a.z * b.x;

function selfIntersects(ring) {
  const n = ring.length;
  const side = (a, b, p) => (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x);
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = ring[j], d = ring[(j + 1) % n];
      if (side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0) return true;
    }
  }
  return false;
}

/**
 * `ring` with every wall moved in by `distance( a, b, nx, nz )` metres (its ends & the way it faces), or null where it doesn't
 * fit. Walls that shrink to nothing on the way drop out.
 */
function insetRing(ring, distance) {
  const points = polygonArea(ring) > 0 ? ring : [...ring].reverse();
  let edges = [];
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length], length = Math.sqrt((b.x - a.x) ** 2 + (b.z - a.z) ** 2);
    if (length < 0.01) return;
    const x = (b.x - a.x) / length, z = (b.z - a.z) / length, by = distance(a, b, z, -x);
    const last = edges[edges.length - 1];
    if (last && cross(last, { x, z }) ** 2 < 1e-4 && last.x * x + last.z * z > 0) last.by = Math.max(last.by, by); // goes on in line
    else edges.push({ a, x, z, by });
  });
  const first = edges[0], final = edges[edges.length - 1];
  if (edges.length > 3 && cross(final, first) ** 2 < 1e-4 && final.x * first.x + final.z * first.z > 0) {
    edges[0] = { ...first, a: final.a, by: Math.max(first.by, final.by) };
    edges.pop();
  }
  while (edges.length >= 3) {
    const corners = edges.map((e, i) => {
      const d = edges[(i + edges.length - 1) % edges.length], turn = cross(d, e);
      if (Math.abs(turn) < 0.01) return null;
      // Where the two lines, moved in, meet
      const p = { x: d.a.x - d.z * d.by, z: d.a.z + d.x * d.by }, q = { x: e.a.x - e.z * e.by, z: e.a.z + e.x * e.by };
      const t = cross({ x: q.x - p.x, z: q.z - p.z }, e) / turn;
      return { x: p.x + d.x * t, z: p.z + d.z * t };
    });
    if (corners.includes(null)) return null;
    const lengths = edges.map((e, i) => {
      const a = corners[i], b = corners[(i + 1) % corners.length];
      return (b.x - a.x) * e.x + (b.z - a.z) * e.z;
    });
    const shortest = Math.min(...lengths);
    if (shortest > 0.2) {
      const polygon = { outer: points, holes: [] };
      return !selfIntersects(corners) && corners.every(({ x, z }) => polygonContains(polygon, x, z)) ? corners : null;
    }
    edges = edges.filter((e, i) => lengths[i] !== shortest);
  }
  return null;
}

/** The inside of a parapet around the flat roof on `polygon`, or undefined where there is no room for one */
function parapetOf(polygon) {
  if (polygon.holes.length) return undefined;
  return insetRing(polygon.outer, () => RIM) ?? undefined;
}

/** The heights of the setbacks of a building & how far its walls step back at each: [{ height, front, side }] */
function setbacks({ height, year, area }, { masonry, storey, rand }) {
  // Up to the parapet of the terrace, which lies on a whole number of storeys
  const at = (storeys) => storeys * storey + PARAPET - FOOT;
  const top = Math.floor(height / storey), steps = [];
  if (masonry && year >= 1920 && year < 1945) {
    if (height < 40 || rand() > 0.85) return steps;
    let n = Math.max(7, Math.round(top * (0.5 + rand() * 0.25)));
    const front = 2.4 + rand() * 1.4, rise = 2 + Math.floor(rand() * 3);
    for (; n <= top - 2 && steps.length < 4; n += rise + (steps.length ? 0 : 1)) steps.push({ height: at(n), front, side: 1.2 });
  } else if (masonry && year >= 1945) {
    if (height < 36 || rand() > 0.6) return steps;
    const count = 1 + Math.floor(rand() * 3), rise = 1 + Math.floor(rand() * 2);
    for (let i = count; i > 0; i--) steps.push({ height: at(top - i * rise), front: 2.4, side: 1 });
  } else if (!masonry && height >= 45) {
    const kind = rand();
    if (kind < 0.4 && area > 600) steps.push({ height: at(3 + Math.floor(rand() * 4)), front: 3.5 + rand() * 2.5, side: 2.5 });
    if (kind > 0.25 && kind < 0.7) steps.push({ height: at(Math.round(top * (0.6 + rand() * 0.25))), front: 2.5 + rand() * 2, side: kind < 0.5 ? 1.5 : 3 });
  }
  return steps;
}

/**
 * The tiers that a surveyed building `b` of one polygon rises in: [{ polygon, from, height, parapet }], with the last up to its
 * own height. `isStreet( x, z )`: whether a point outside is open ground. `straight`: without setbacks.
 */
function buildTiers(b, { masonry, storey, isStreet, rand, straight = false }) {
  let polygon = b.polygons[0];
  const tiers = [];
  let from;
  if (!polygon.holes.length && b.height > PARAPETS_FROM) {
    const area = Math.abs(polygonArea(polygon.outer));
    const steps = straight ? [] : setbacks({ height: b.height, year: b.year, area }, { masonry, storey, rand });
    for (const { height, front, side } of steps) {
      if (height < 12 || height > b.height - storey * 1.5) continue;
      const outer = insetRing(polygon.outer, (p, q, nx, nz) => isStreet((p.x + q.x) / 2 + nx * 5, (p.z + q.z) / 2 + nz * 5) ? front : side);
      const parapet = parapetOf(polygon);
      if (!outer || !parapet) break;
      const left = Math.abs(polygonArea(outer));
      if (left < 160 || left < Math.abs(polygonArea(polygon.outer)) * 0.5) break;
      tiers.push({ polygon, from, height, parapet });
      polygon = { outer, holes: [] };
      from = height - PARAPET; // down to the terrace
    }
  }
  tiers.push({ polygon, from, height: b.height, parapet: b.height > PARAPETS_FROM ? parapetOf(polygon) : undefined });
  return tiers;
}

/** The screen around the machines on the roof of a modern building, set back from its edge, or null */
function roofScreen({ polygon, height, parapet }, rand) {
  if (!parapet) return null;
  const back = 3 + rand() * 3.5, rise = 3.4 + rand() * 3.6;
  const outer = insetRing(polygon.outer, () => back);
  if (!outer || Math.abs(polygonArea(outer)) < 70) return null;
  const screen = { outer, holes: [] };
  return { polygon: screen, from: height - PARAPET, height: height - PARAPET + rise, parapet: parapetOf(screen) };
}

/** The slabs of a tower (towers.js) that have a flat roof with nothing on it */
function openSlabs({ slabs, roofs }) {
  const inside = (ring, polygon) => {
    const x = ring.reduce((sum, p) => sum + p.x, 0) / ring.length, z = ring.reduce((sum, p) => sum + p.z, 0) / ring.length;
    return polygonContains(polygon, x, z) || ring.some((p) => polygonContains(polygon, p.x + (x - p.x) * 0.05, p.z + (z - p.z) * 0.05));
  };
  const above = [...slabs.map(({ from, polygon }) => ({ from, outer: polygon.outer })), ...roofs];
  return slabs.filter((slab) => !above.some(({ from, outer }) => from > slab.from && from < slab.to + 1
    && (inside(outer, slab.polygon) || inside(slab.polygon.outer, { outer, holes: [] }))));
}

export { PARAPET, insetRing, parapetOf, buildTiers, roofScreen, openSlabs };
