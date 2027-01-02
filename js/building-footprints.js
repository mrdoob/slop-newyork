import * as THREE from 'three/webgpu';
import { WALL_KINDS } from './tsl-materials.js';
import { polygonContains } from './building-collision.js';
import { shopsAlong, shopAt } from './building-details.js';
import { PARAPET } from './building-massing.js';

function partyWallHeight(record, a, b, neighbours) {
  const dx = b.x - a.x, dz = b.y - a.y, length = Math.sqrt(dx * dx + dz * dz);
  let height = 0;
  // Sample along the wall so a single touching corner does not blank the entire facade.
  for (const t of [0.15, 0.5, 0.85]) {
    const x = a.x + dx * t - dz / length, z = a.y + dz * t + dx / length;
    let roof = 0;
    for (const n of neighbours) {
      if (n.polygons === record.polygons || n.height <= 0 ||
        x < n.x0 || x > n.x1 || z < n.z0 || z > n.z1) continue;
      if (n.polygons.some(p => polygonContains(p, x, z))) roof = Math.max(roof, n.height);
    }
    if (!roof) return 0;
    height = Math.max(height, roof);
  }
  return height;
}

/** A slope over `points` as a wall: its normal, its width across the fall & how far along that a point is (0..1) */
function slopeFrame(slope, points) {
  const { x, y } = points[0], h = slope(x, y);
  const gx = slope(x + 1, y) - h, gz = slope(x, y + 1) - h, fall = Math.hypot(gx, gz) || 1, l = Math.hypot(gx, gz, 1);
  const across = points.map((p) => (p.x * gz - p.y * gx) / fall);
  const from = Math.min(...across), width = Math.max(0.1, Math.max(...across) - from);
  return { normal: [-gx / l, 1 / l, -gz / l], width, along: (p) => ((p.x * gz - p.y * gx) / fall - from) / width };
}

/** The whole number that tells a building from the others of its facade style, the `index`-th of them (its looks: buildingLook(), tsl-materials.js) */
const facadeSeed = (record, index) => Math.floor(record.seed ?? index * 29) % 1000;

/**
 * The vertices & triangles of a mesh while it grows, in typed arrays: there are millions, which plain arrays take several times
 * as long for. `names`: of its four attributes, with 3, 3, 4 & 3 numbers.
 */
const SIZES = [3, 3, 4, 3];
class MeshBuilder {
  constructor(names) {
    this.names = names;
    this.arrays = SIZES.map((size) => new Float32Array(size * 4096));
    this.indices = new Uint32Array(8192);
    this.count = this.indexCount = 0;
  }

  vertex(x, y, z, nx, ny, nz, a, b, c, d, e, f, g) {
    const n = this.count;
    if (n * 3 === this.arrays[0].length) this.arrays = this.arrays.map(doubled);
    const [position, normal, four, three] = this.arrays;
    position[n * 3] = x; position[n * 3 + 1] = y; position[n * 3 + 2] = z;
    normal[n * 3] = nx; normal[n * 3 + 1] = ny; normal[n * 3 + 2] = nz;
    four[n * 4] = a; four[n * 4 + 1] = b; four[n * 4 + 2] = c; four[n * 4 + 3] = d;
    three[n * 3] = e; three[n * 3 + 1] = f; three[n * 3 + 2] = g;
    return this.count++;
  }

  triangle(a, b, c) {
    if (this.indexCount + 3 > this.indices.length) this.indices = doubled(this.indices);
    this.indices[this.indexCount++] = a;
    this.indices[this.indexCount++] = b;
    this.indices[this.indexCount++] = c;
  }

  /** The last four vertices: the ends of its foot, then those of its top */
  quad() {
    const n = this.count;
    this.triangle(n - 4, n - 3, n - 2);
    this.triangle(n - 2, n - 3, n - 1);
  }

  toGeometry() {
    const geometry = new THREE.BufferGeometry();
    this.names.forEach((name, i) => geometry.setAttribute(name, new THREE.BufferAttribute(this.arrays[i].slice(0, this.count * SIZES[i]), SIZES[i])));
    const Index = this.count > 65535 ? Uint32Array : Uint16Array;
    geometry.setIndex(new THREE.BufferAttribute(new Index(this.indices.subarray(0, this.indexCount)), 1));
    geometry.boundingSphere = boundingSphereOf(geometry.attributes.position.array);
    return geometry;
  }
}

/** What geometry.computeBoundingSphere() gives, several times as fast: around the middle of the bounds of `positions` */
function boundingSphereOf(positions) {
  const middle = [];
  for (let axis = 0; axis < 3; axis++) {
    let low = Infinity, high = -Infinity;
    for (let i = axis; i < positions.length; i += 3) {
      if (positions[i] < low) low = positions[i];
      if (positions[i] > high) high = positions[i];
    }
    middle.push((low + high) / 2);
  }
  const [x, y, z] = middle;
  let furthest = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i] - x, dy = positions[i + 1] - y, dz = positions[i + 2] - z;
    furthest = Math.max(furthest, dx * dx + dy * dy + dz * dz);
  }
  return new THREE.Sphere(new THREE.Vector3(x, y, z), Math.sqrt(furthest));
}

function doubled(array) {
  const larger = new array.constructor(array.length * 2);
  larger.set(array);
  return larger;
}

/** The inner side of a parapet, `ring`, and the rim between it & the walls `outer` (both Vector2s, the same way round), all solid */
function addParapet(cell, outer, ring, { top, height, seed }) {
  const n = ring.length, kind = WALL_KINDS.lotLine;
  // The quads of the walls face away from the building: taken backwards these face into it
  for (let i = 0; i < n; i++) {
    const a = ring[(i + 1) % n], b = ring[i], dx = b.x - a.x, dz = b.y - a.y, width = Math.sqrt(dx * dx + dz * dz);
    const nx = -dz / width, nz = dx / width;
    for (const y of [top - PARAPET, top]) {
      cell.vertex(a.x, y, a.y, nx, 0, nz, width, height, 0, seed, 0, top - y, kind);
      cell.vertex(b.x, y, b.y, nx, 0, nz, width, height, 0, seed, 1, top - y, kind);
    }
    cell.quad();
  }
  const o = cell.count, rim = (p) => cell.vertex(p.x, top, p.y, 0, 1, 0, 1, height, 0, seed, 0, 0, kind);
  outer.forEach(rim);
  ring.forEach(rim);
  if (outer.length === n) { // every wall has its own inner side
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      cell.triangle(o + i, o + j, o + n + i);
      cell.triangle(o + n + i, o + j, o + n + j);
    }
  } else for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(outer, [ring])) cell.triangle(o + a, o + c, o + b);
}

/** The triangles of an outline with its holes, which for most is a box */
function triangulate([outer, ...holes]) {
  if (outer.length === 4 && !holes.length) {
    const turn = outer.map((b, i) => {
      const a = outer[(i + 3) % 4], c = outer[(i + 1) % 4];
      return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    });
    if (turn.every((t) => t < 0)) return [[0, 2, 1], [0, 3, 2]];
  }
  return THREE.ShapeUtils.triangulateShape(outer, holes);
}

// One merged facade/roof mesh per facade material (`buckets`: { material, records, getNeighbours, groundFloor }) and
// 1 km cell. Explicit wall coordinates keep window bays metre-sized on any angle. With a `storefrontMaterial`, the
// ground floor of every shop wall (up to its bucket's `groundFloor` height) goes into one storefront mesh per cell
// instead, a quad per shop, so the facade shaders never run the shop fronts. Records list their `awnings`
// (building-details.js): the shops under them leave their names to the awnings. The slabs of a tower (towers.js) start `from`
// a height & have a `seed` in common; the roof of one may slope, `slope` giving its height over the foot at a point. A `parapet`
// (building-massing.js) is the ring inside the walls that the roof sinks behind, and `walls` the WALL_KINDS of all the walls.
function createBuildingFootprints(buckets, storefrontMaterial = null) {
  const group = new THREE.Group();
  group.name = 'SurveyedBuildings';
  const pipelines = new Map();
  const addChunk = (name, material, builder) => {
    const mesh = new THREE.Mesh(builder.toGeometry(), material);
    mesh.name = name;
    mesh.castShadow = mesh.receiveShadow = true;
    // Most cells are too small for scene-culling.js to pick them as big casters on its own: opt in to its stand-ins.
    mesh.userData.shadowStandIn = true;
    if (pipelines.has(material)) mesh.userData.sharesPipelineWith = pipelines.get(material);
    else pipelines.set(material, mesh);
    group.add(mesh);
    return mesh;
  };
  const cellKey = record => Math.floor(record.cx / 1000) + ',' + Math.floor(record.cz / 1000);
  const shopCells = new Map();

  for (const { material, records, getNeighbours, groundFloor = Infinity } of buckets) {
    const cells = new Map();
    records.forEach((record, index) => {
      if (!(record.height > 0)) return;
      const key = cellKey(record);
      let cell = cells.get(key);
      if (!cell) cells.set(key, (cell = new MeshBuilder(['position', 'normal', 'box', 'facadeWall'])));
      const height = record.height, foot = 0.22 + (record.base ?? 0), top = height + foot;
      const seed = facadeSeed(record, index) + 0.1 + 0.8 * (record.tone ?? 0.5);
      const neighbours = getNeighbours && height <= 60 && record.from === undefined ? getNeighbours(record) : [];
      const awningShops = new Set((record.awnings ?? []).map(a => a.shop));

      for (const polygon of record.polygons) {
        const toRing = (ring, i) => {
          const points = ring.map(p => new THREE.Vector2(p.x, p.z));
          if (points.length > 1 && points[0].equals(points[points.length - 1])) points.pop();
          // Clockwise outer walls face away from the building; courtyard walls face into their holes.
          if (THREE.ShapeUtils.isClockWise(points) !== (i === 0)) points.reverse();
          return points;
        };
        const rings = [polygon.outer, ...(polygon.holes || [])].map(toRing);
        if (rings[0].length < 3) continue;
        rings.forEach((ring, i) => {
          for (let j = 0; j < ring.length; j++) {
            const a = ring[j], b = ring[(j + 1) % ring.length];
            const dx = b.x - a.x, dz = b.y - a.y, width = Math.sqrt(dx * dx + dz * dz);
            if (width === 0) continue;
            const nx = -dz / width, nz = dx / width;
            const adjacentHeight = !i && neighbours.length ? partyWallHeight(record, a, b, neighbours) : 0;
            const kind = record.walls ?? (i ? WALL_KINDS.rear : adjacentHeight ? WALL_KINDS.lotLine
              : record.storefronts ? WALL_KINDS.shop : WALL_KINDS.front);
            const exposedHeight = adjacentHeight ? Math.max(0, top - adjacentHeight) : height;
            // Match the positive-world-axis tangent used by the shared interior-map view ray.
            const reverse = (Math.abs(dz) >= Math.abs(dx) ? dz : dx) < 0;
            const shopFront = storefrontMaterial && kind === WALL_KINDS.shop && top > groundFloor && !record.from;
            const bottom = shopFront ? groundFloor : foot + (record.from ?? 0);
            const topA = record.slope ? foot + record.slope(a.x, a.y) : top, topB = record.slope ? foot + record.slope(b.x, b.y) : top;
            if (topA - bottom < 0.05 && topB - bottom < 0.05) continue;
            // Footprint walls use the box's unused depth for the exposed height above adjoining roofs, where a painted sign may go.
            const signs = record.walls === undefined ? exposedHeight : 0, from = reverse ? 1 : 0, to = 1 - from;
            cell.vertex(a.x, bottom, a.y, nx, 0, nz, width, height, signs, seed, from, top - bottom, kind);
            cell.vertex(b.x, bottom, b.y, nx, 0, nz, width, height, signs, seed, to, top - bottom, kind);
            cell.vertex(a.x, topA, a.y, nx, 0, nz, width, height, signs, seed, from, top - topA, kind);
            cell.vertex(b.x, topB, b.y, nx, 0, nz, width, height, signs, seed, to, top - topB, kind);
            cell.quad();
            if (shopFront) {
              let shop = shopCells.get(key);
              if (!shop) shopCells.set(key, (shop = new MeshBuilder(['position', 'normal', 'shop', 'shopWall'])));
              // One quad per shop, from a to b: left to right seen from the street
              const units = shopsAlong(width), shopWidth = width / units;
              for (let u = 0; u < units; u++) {
                const x0 = a.x + dx * u / units, z0 = a.y + dz * u / units;
                const x1 = a.x + dx * (u + 1) / units, z1 = a.y + dz * (u + 1) / units;
                const { shop: id, seed: shopSeed, namePick, lit } = shopAt((x0 + x1) / 2, (z0 + z1) / 2);
                const awning = awningShops.has(id) ? 1 : 0, open = lit ? 1 : 0;
                // Who keeps it; metres from the shop's left end, its width and the top of its front
                for (const y of [0.22, bottom]) {
                  shop.vertex(x0, y, z0, nx, 0, nz, shopSeed, namePick, open, awning, 0, shopWidth, bottom);
                  shop.vertex(x1, y, z1, nx, 0, nz, shopSeed, namePick, open, awning, shopWidth, shopWidth, bottom);
                }
                shop.quad();
              }
            }
          }
        });
        let roof = top, roofRings = rings;
        if (record.parapet) {
          roof -= PARAPET;
          roofRings = [toRing(record.parapet, 0)];
          addParapet(cell, rings[0], roofRings[0], { top, height, seed });
        }
        const points = roofRings.length > 1 ? roofRings.flat() : roofRings[0], offset = cell.count;
        const slope = record.slope && slopeFrame(record.slope, points);
        const [nx, ny, nz] = slope ? slope.normal : [0, 1, 0];
        for (const p of points) {
          const y = slope ? foot + record.slope(p.x, p.y) : roof;
          cell.vertex(p.x, y, p.y, nx, ny, nz, slope ? slope.width : 1, height, height, seed, slope ? slope.along(p) : 0, top - y, WALL_KINDS.front);
        }
        for (const [a, b, c] of triangulate(roofRings)) cell.triangle(offset + a, offset + c, offset + b);
      }
    });
    for (const cell of cells.values()) if (cell.count) addChunk('SurveyedBuildingChunk', material, cell);
  }

  for (const shop of shopCells.values()) {
    const mesh = addChunk('SurveyedStorefrontChunk', storefrontMaterial, shop);
    // Shop floors line every street at eye level: drawn before the rest, they hide the walls behind them early
    mesh.renderOrder = -1;
  }
  return group;
}

export { createBuildingFootprints, facadeSeed, partyWallHeight };
