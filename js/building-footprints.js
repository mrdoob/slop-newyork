import * as THREE from 'three/webgpu';
import { WALL_KINDS } from './tsl-materials.js';
import { polygonContains } from './building-collision.js';
import { shopsAlong, shopAt } from './building-details.js';
import { PARAPET } from './building-massing.js';

function partyWallHeight(record, a, b, neighbours) {
  const dx = b.x - a.x, dz = b.y - a.y, length = Math.hypot(dx, dz);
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

/** The inner side of a parapet, `inner` [{ x, z }], and the rim between it & the walls `outer` (Vector2s), both solid */
function addParapet(cell, outer, inner, { top, height, seed }) {
  const ring = inner.map((p) => new THREE.Vector2(p.x, p.z));
  // The same way round as the walls, whose quads face away from the building: taken backwards these face into it
  if (THREE.ShapeUtils.isClockWise(ring) !== THREE.ShapeUtils.isClockWise(outer)) ring.reverse();
  const vertex = (x, y, z, normal, width, along) => {
    cell.positions.push(x, y, z);
    cell.normals.push(...normal);
    cell.boxes.push(width, height, 0, seed);
    cell.walls.push(along, top - y, WALL_KINDS.lotLine);
  };
  ring.forEach((b, i) => {
    const a = ring[(i + 1) % ring.length], dx = b.x - a.x, dz = b.y - a.y, width = Math.hypot(dx, dz);
    const normal = [-dz / width, 0, dx / width], o = cell.positions.length / 3;
    for (const y of [top - PARAPET, top]) {
      vertex(a.x, y, a.y, normal, width, 0);
      vertex(b.x, y, b.y, normal, width, 1);
    }
    cell.indices.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
  });
  const o = cell.positions.length / 3;
  for (const p of [...outer, ...ring]) vertex(p.x, top, p.y, [0, 1, 0], 1, 0);
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(outer, [ring])) cell.indices.push(o + a, o + c, o + b);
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
  const addChunk = (name, material, attributes, indices) => {
    const geometry = new THREE.BufferGeometry();
    for (const [key, [array, size]] of Object.entries(attributes)) {
      geometry.setAttribute(key, new THREE.Float32BufferAttribute(array, size));
    }
    geometry.setIndex(indices);
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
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
      if (!cell) cells.set(key, (cell = { positions: [], normals: [], indices: [], boxes: [], walls: [] }));
      const height = record.height, foot = 0.22 + (record.base ?? 0), top = height + foot;
      const seed = Math.floor(record.seed ?? index * 29) % 1000 + 0.1 + 0.8 * (record.tone ?? 0.5);
      const neighbours = getNeighbours && height <= 60 && record.from === undefined ? getNeighbours(record) : [];
      const awningShops = new Set((record.awnings ?? []).map(a => a.shop));

      for (const polygon of record.polygons) {
        const rings = [polygon.outer, ...(polygon.holes || [])].map((ring, i) => {
          const points = ring.map(p => new THREE.Vector2(p.x, p.z));
          if (points.length > 1 && points[0].equals(points[points.length - 1])) points.pop();
          // Clockwise outer walls face away from the building; courtyard walls face into their holes.
          if (THREE.ShapeUtils.isClockWise(points) !== (i === 0)) points.reverse();
          return points;
        });
        if (rings[0].length < 3) continue;
        rings.forEach((ring, i) => {
          for (let j = 0; j < ring.length; j++) {
            const a = ring[j], b = ring[(j + 1) % ring.length];
            const dx = b.x - a.x, dz = b.y - a.y, width = Math.hypot(dx, dz);
            if (width === 0) continue;
            const nx = -dz / width, nz = dx / width;
            const offset = cell.positions.length / 3;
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
            cell.positions.push(a.x, bottom, a.y, b.x, bottom, b.y, a.x, topA, a.y, b.x, topB, b.y);
            for (let k = 0; k < 4; k++) {
              cell.normals.push(nx, 0, nz);
              // Footprint walls use the box's unused depth for the exposed height above adjoining roofs.
              cell.boxes.push(width, height, record.walls === undefined ? exposedHeight : 0, seed); // (none for a painted sign)
              cell.walls.push(reverse ? 1 - k % 2 : k % 2, k < 2 ? top - bottom : top - (k === 2 ? topA : topB), kind);
            }
            cell.indices.push(offset, offset + 1, offset + 2, offset + 2, offset + 1, offset + 3);
            if (shopFront) {
              let shop = shopCells.get(key);
              if (!shop) shopCells.set(key, (shop = { positions: [], normals: [], indices: [], walls: [], shops: [] }));
              // One quad per shop, from a to b: left to right seen from the street
              const units = shopsAlong(width), shopWidth = width / units;
              for (let u = 0; u < units; u++) {
                const x0 = a.x + dx * u / units, z0 = a.y + dz * u / units;
                const x1 = a.x + dx * (u + 1) / units, z1 = a.y + dz * (u + 1) / units;
                const { shop: id, seed: shopSeed, namePick, lit } = shopAt((x0 + x1) / 2, (z0 + z1) / 2);
                const o = shop.positions.length / 3;
                shop.positions.push(x0, 0.22, z0, x1, 0.22, z1, x0, bottom, z0, x1, bottom, z1);
                for (let k = 0; k < 4; k++) {
                  shop.normals.push(nx, 0, nz);
                  // Metres from the shop's left end, its width and the top of its front; who keeps it
                  shop.walls.push(k % 2 ? shopWidth : 0, shopWidth, bottom);
                  shop.shops.push(shopSeed, namePick, lit ? 1 : 0, awningShops.has(id) ? 1 : 0);
                }
                shop.indices.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
              }
            }
          }
        });
        if (record.parapet) addParapet(cell, rings[0], record.parapet, { top, height, seed });
        const roofRings = record.parapet ? [record.parapet.map(p => new THREE.Vector2(p.x, p.z))] : rings;
        const roof = record.parapet ? top - PARAPET : top;
        const triangles = THREE.ShapeUtils.triangulateShape(roofRings[0], roofRings.slice(1));
        const points = roofRings.flat(), offset = cell.positions.length / 3;
        const slope = record.slope && slopeFrame(record.slope, points);
        for (const p of points) {
          const y = slope ? foot + record.slope(p.x, p.y) : roof;
          cell.positions.push(p.x, y, p.y);
          cell.normals.push(...(slope ? slope.normal : [0, 1, 0]));
          cell.boxes.push(slope ? slope.width : 1, height, height, seed);
          cell.walls.push(slope ? slope.along(p) : 0, top - y, WALL_KINDS.front);
        }
        for (const [a, b, c] of triangles) cell.indices.push(offset + a, offset + c, offset + b);
      }
    });
    for (const cell of cells.values()) {
      if (!cell.indices.length) continue;
      addChunk('SurveyedBuildingChunk', material, { position: [cell.positions, 3], normal: [cell.normals, 3],
        box: [cell.boxes, 4], facadeWall: [cell.walls, 3] }, cell.indices);
    }
  }

  for (const shop of shopCells.values()) {
    const mesh = addChunk('SurveyedStorefrontChunk', storefrontMaterial, { position: [shop.positions, 3],
      normal: [shop.normals, 3], shopWall: [shop.walls, 3], shop: [shop.shops, 4] }, shop.indices);
    // Shop floors line every street at eye level: drawn before the rest, they hide the walls behind them early
    mesh.renderOrder = -1;
  }
  return group;
}

export { createBuildingFootprints, partyWallHeight };
