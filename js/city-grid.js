import * as THREE from 'three/webgpu';
import {
  float,
  vec2,
  vec3,
  color,
  uv,
  texture,
  positionWorld,
  normalWorldGeometry,
  fract,
  floor,
  mod,
  sin,
  dot,
  abs,
  min,
  max,
  mix,
  step,
  smoothstep,
  clamp,
  fwidth,
  length,
  screenCoordinate
} from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  ISLAND_BOUNDS,
  MANHATTAN_COASTLINE,
  BLOCKS,
  blockAt,
  nearestRoads
} from './city-config.js';
import {
  createRoadSurfaceMaterial,
  createSidewalkMaterial,
  createCurbMaterial,
  createWaterMaterial,
  createParkLawnMaterial,
  cityUniforms,
  createParkPavingMaterial,
  createIronFenceMaterial,
  createParkLampGlobeMaterial,
  createTktsStepMaterial,
  createMarbleAshlarMaterial,
  createParkWallMaterial,
  createParkLampPoolMaterial,
  createTunnelShadeMaterial
} from './tsl-materials.js';
import { createRoadPaintChunkBuilder } from './road-paint.js';
import { GEO } from './mumbai-geodata.js';
import { pointInPolygon, polygonArea, polygonBounds } from './polygon.js';
import { prand, minStdRandom } from './random.js';
import { batchStaticGroupMeshes, geometryFromArrays } from './batching.js';

// Live construction data consumed by the building and street-detail builders after buildCityGrid().
let centralParkClearings;
let parkTreeSites;
let parkLampSites;
let pavedPlazaRects;
let sidewalkBlocks;
let fdrViaduct;
let streetGroundSurfaces = [];
// Lot rects sit one footpath width inside the curb (GEO.frame.sidewalk): grown back by a little less, they stand in for
// irregular curb islands without reaching into the roadway
const LOT_TO_CURB = GEO.frame.sidewalk * 0.7; // (square erosion leaves diagonal property lines nearer the curb)

function addStreetGround(poly, height) {
  streetGroundSurfaces.push({ poly, height, ...polygonBounds(poly) });
}

function getStreetGroundHeight(x, z) {
  let height = 0.22;
  for (const s of streetGroundSurfaces) {
    if (s.height > height && x >= s.minX && x <= s.maxX && z >= s.minZ && z <= s.maxZ
      && pointInPolygon(s.poly, x, z)) height = s.height;
  }
  return height;
}

// Manhattan's coastline, raised sidewalks, parks, waterfront piers and shore highways.
// Boroughs, harbor islands and major river bridges are built in surroundings.js.

/**
 * Builds a multi-part vaulted stone-arch park bridge (Gapstow Bridge & Bow Bridge)
 * with stone abutments, segmented arch ring, cambered walkway deck, and parapet walls.
 */
function addStoneArchBridge(parent, cx, cz, rotY, span, width, archRise, wallMat, deckMat) {
  const bGroup = new THREE.Group();
  bGroup.position.set(cx, 1.22, cz);
  bGroup.rotation.y = rotY;

  const numSegs = 9;
  const segLen = span / numSegs;
  for (let i = 0; i < numSegs; i++) {
    const u = ((i + 0.5) / numSegs) * 2.0 - 1.0; // -1 .. +1
    const archY = Math.max(0.15, (1.0 - u * u) * archRise);
    const xPos = u * (span * 0.48);
    const tiltZ = -2.0 * u * (archRise / (span * 0.55));

    // Segmented stone arch & spandrel wall
    const spandrelH = 0.55 + (1.0 - Math.abs(u) * 0.35) * 0.45;
    const archSeg = new THREE.Mesh(new THREE.BoxGeometry(segLen * 1.08, spandrelH, width), wallMat);
    archSeg.position.set(xPos, archY + spandrelH * 0.35, 0);
    archSeg.rotation.z = tiltZ * 0.65;
    archSeg.castShadow = true;
    archSeg.receiveShadow = true;
    bGroup.add(archSeg);

    // Cambered gravel/bluestone pedestrian deck
    const deckSeg = new THREE.Mesh(new THREE.BoxGeometry(segLen * 1.08, 0.22, width - 0.7), deckMat);
    deckSeg.position.set(xPos, archY + spandrelH * 0.78, 0);
    deckSeg.rotation.z = tiltZ * 0.65;
    deckSeg.receiveShadow = true;
    bGroup.add(deckSeg);

    // Left & right stone parapet railings
    for (const side of [-1, 1]) {
      const parapet = new THREE.Mesh(new THREE.BoxGeometry(segLen * 1.06, 0.78, 0.38), wallMat);
      parapet.position.set(xPos, archY + spandrelH * 0.78 + 0.44, side * (width * 0.5 - 0.20));
      parapet.rotation.z = tiltZ * 0.65;
      parapet.castShadow = true;
      parapet.receiveShadow = true;
      bGroup.add(parapet);
    }
  }

  // Heavy rusticated stone end abutments anchored into both banks
  for (const endSign of [-1, 1]) {
    const pier = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.35, width + 1.0), wallMat);
    pier.position.set(endSign * (span * 0.49), 0.52, 0);
    pier.castShadow = true;
    pier.receiveShadow = true;
    bGroup.add(pier);
  }

  parent.add(bGroup);
}

/**
 * Builds a flat-faceted, glacially striated Manhattan Schist bedrock outcrop geometry
 * (non-indexed with crisp per-facet surface normals).
 */
function buildManhattanSchistGeometry() {
  const base = new THREE.DodecahedronGeometry(5.6, 1);
  const nonIndexed = base.index ? base.toNonIndexed() : base;
  const pos = nonIndexed.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let vx = pos.getX(i);
    let vy = pos.getY(i);
    let vz = pos.getZ(i);

    // Flatten sub-surface base and sculpt stepped glacial striation ridges along NE-SW axis
    if (vy < -0.6) {
      vy = -0.6;
    } else {
      const ridge = Math.sin(vx * 0.55 + vz * 0.35) * 0.65 + Math.cos(vx * 0.9 - vz * 0.7) * 0.35;
      const stepShelf = Math.round((vy + ridge * 0.4) * 1.25) / 1.25;
      vy = vy * 0.55 + stepShelf * 0.45;
      vx += Math.sin(vz * 0.6 + vy * 0.4) * 0.55;
      vz += Math.cos(vx * 0.5 - vy * 0.3) * 0.45;
    }
    pos.setXYZ(i, vx, vy, vz);
  }
  nonIndexed.computeVertexNormals();
  return nonIndexed;
}

/**
 * Helper to convert an array of world {x, z} polygon vertices into a horizontal THREE.Shape
 * in (x, -z) space so that rotating by rotateX(-Math.PI / 2) maps (x, -z, 0) -> (x, 0, z)
 * with an upward (+Y) surface normal.
 */
function createWorldXZShape(pts) {
  const shape = new THREE.Shape();
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (i === 0) shape.moveTo(p.x, -p.z);
    else shape.lineTo(p.x, -p.z);
  }
  shape.closePath();
  return shape;
}

function createExtrudedPolygonMesh(pts, bottomY, height, material, receiveShadow = true, castShadow = false) {
  const shape = createWorldXZShape(pts);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: false,
    curveSegments: 1
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, bottomY, 0);
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = receiveShadow;
  mesh.castShadow = castShadow;
  return mesh;
}

function createFlatPolygonMesh(pts, y, material, receiveShadow = true, holes = []) {
  const shape = createWorldXZShape(pts);
  for (const h of holes) {
    const path = new THREE.Path();
    h.forEach((p, i) => (i ? path.lineTo(p.x, -p.z) : path.moveTo(p.x, -p.z)));
    path.closePath();
    shape.holes.push(path);
  }
  const geo = new THREE.ShapeGeometry(shape, 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, y, 0);
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = receiveShadow;
  return mesh;
}

/**
 * Sutherland-Hodgman clip of polygon [{x, z}] to the half-plane nx * x + nz * z >= c.
 */
function clipPolygonHalfPlane(pts, nx, nz, c) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const da = nx * a.x + nz * a.z - c;
    const db = nx * b.x + nz * b.z - c;
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) {
      const t = da / (da - db);
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

function rectPolygon(minX, maxX, minZ, maxZ) {
  return [{ x: minX, z: minZ }, { x: maxX, z: minZ }, { x: maxX, z: maxZ }, { x: minX, z: maxZ }];
}

/**
 * Clips polygon [{x, z}] (may be concave, e.g. MANHATTAN_COASTLINE) to the inside of a convex polygon (either winding).
 * The part inside must be connected.
 */
function clipPolygonToConvex(pts, convex) {
  const s = polygonArea(convex) > 0 ? 1 : -1;
  let out = pts;
  for (let i = 0; i < convex.length && out.length; i++) {
    const a = convex[i];
    const b = convex[(i + 1) % convex.length];
    const nx = -s * (b.z - a.z);
    const nz = s * (b.x - a.x);
    out = clipPolygonHalfPlane(out, nx, nz, nx * a.x + nz * a.z);
  }
  return out;
}

/** Area centroid {x, z} of a simple polygon [{x, z}]. */
function polygonCentroid(pts) {
  let a = 0, cx = 0, cz = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    const f = p.x * q.z - q.x * p.z;
    a += f;
    cx += (p.x + q.x) * f;
    cz += (p.z + q.z) * f;
  }
  return Math.abs(a) < 1e-9 ? { x: pts[0].x, z: pts[0].z } : { x: cx / (3 * a), z: cz / (3 * a) };
}

/**
 * Offsets a convex polygon outward (d > 0) or inward (d < 0) by moving each vertex along its corner bisector.
 */
function offsetConvexPolygon(pts, d) {
  const src = pts.filter((p, i) => {
    const q = pts[(i + 1) % pts.length];
    return Math.hypot(q.x - p.x, q.z - p.z) > 0.05;
  });
  const n = src.length;
  const s = polygonArea(src) > 0 ? 1 : -1;
  const out = [];
  for (let i = 0; i < n; i++) {
    const p0 = src[(i + n - 1) % n];
    const p1 = src[i];
    const p2 = src[(i + 1) % n];
    const l1 = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const l2 = Math.hypot(p2.x - p1.x, p2.z - p1.z);
    const n1x = (s * (p1.z - p0.z)) / l1;
    const n1z = (-s * (p1.x - p0.x)) / l1;
    const n2x = (s * (p2.z - p1.z)) / l2;
    const n2z = (-s * (p2.x - p1.x)) / l2;
    let bx = n1x + n2x;
    let bz = n1z + n2z;
    const bl = Math.hypot(bx, bz) || 1;
    bx /= bl;
    bz /= bl;
    const cosHalf = Math.max(0.3, bx * n1x + bz * n1z);
    out.push({ x: p1.x + (bx * d) / cosHalf, z: p1.z + (bz * d) / cosHalf });
  }
  return out;
}

/**
 * Tags every vertex of a mesh using the shared park paving material with its paving style (uv.x, see
 * createParkPavingMaterial: 0 hex asphalt pavers, 1 light granite plaza pavers, 2 bluestone slabs).
 */
/**
 * A simple polygon ([{x, z}], either winding, convex or not) offset inward by d with mitred corners (miters clamped
 * to 3d); null if it collapses
 */
function offsetPolygonInward(pts, d) {
  const n = pts.length;
  if (n < 3) return null;
  const area = polygonArea(pts);
  const s = area > 0 ? 1 : -1; // positive area: the inside lies left of each edge, i.e. along (-dz, dx)
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pts[(i + n - 1) % n];
    const q = pts[i];
    const r = pts[(i + 1) % n];
    let ax = q.x - p.x, az = q.z - p.z;
    let bx = r.x - q.x, bz = r.z - q.z;
    const la = Math.hypot(ax, az) || 1e-9;
    const lb = Math.hypot(bx, bz) || 1e-9;
    ax /= la; az /= la; bx /= lb; bz /= lb;
    const n1x = -az * s, n1z = ax * s; // inward normals of the two edges
    const n2x = -bz * s, n2z = bx * s;
    let mx = n1x + n2x, mz = n1z + n2z;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-6) { out.push({ x: q.x + n1x * d, z: q.z + n1z * d }); continue; }
    mx /= ml; mz /= ml;
    const cos = mx * n1x + mz * n1z; // miter length = d / cos(half angle)
    const len = Math.min(3 * d, d / Math.max(1e-3, cos));
    out.push({ x: q.x + mx * len, z: q.z + mz * len });
  }
  const a2 = polygonArea(out);
  return a2 * area > 0 && Math.abs(a2) < Math.abs(area) ? out : null;
}


/** Polygon offset by d (d > 0 inward, d < 0 outward), mitred corners clamped to 3|d|; null if it degenerates */
function offsetPolygon(pts, d) {
  if (d > 0) return offsetPolygonInward(pts, d);
  const n = pts.length;
  if (n < 3) return null;
  const s = polygonArea(pts) > 0 ? -1 : 1; // outward normal side
  const D = -d;
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pts[(i + n - 1) % n], q = pts[i], r = pts[(i + 1) % n];
    let ax = q.x - p.x, az = q.z - p.z, bx = r.x - q.x, bz = r.z - q.z;
    const la = Math.hypot(ax, az) || 1e-9, lb = Math.hypot(bx, bz) || 1e-9;
    ax /= la; az /= la; bx /= lb; bz /= lb;
    const n1x = -az * s, n1z = ax * s, n2x = -bz * s, n2z = bx * s;
    let mx = n1x + n2x, mz = n1z + n2z;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-6) { out.push({ x: q.x + n1x * D, z: q.z + n1z * D }); continue; }
    mx /= ml; mz /= ml;
    const len = Math.min(3 * D, D / Math.max(1e-3, mx * n1x + mz * n1z));
    out.push({ x: q.x + mx * len, z: q.z + mz * len });
  }
  return out;
}

function setPavingStyle(geo, style) {
  const uvAttr = geo.attributes.uv;
  for (let i = 0; i < uvAttr.count; i++) uvAttr.setXY(i, style, 0);
  uvAttr.needsUpdate = true;
  return geo;
}

/**
 * Vertical alpha-tested iron fence strips (createIronFenceMaterial) along segments [[x1, z1, x2, z2], ...]:
 * uv.x = metres along the run, uv.y = 0 (bottom) .. 1 (top).
 */
function buildFenceStripGeometry(segments, y0, h) {
  const pos = [];
  const nor = [];
  const uvs = [];
  for (const [x1, z1, x2, z2] of segments) {
    const len = Math.hypot(x2 - x1, z2 - z1);
    if (len < 0.4) continue;
    const nx = -(z2 - z1) / len;
    const nz = (x2 - x1) / len;
    const corners = [[x1, z1, 0, 0], [x2, z2, len, 0], [x2, z2, len, 1], [x1, z1, 0, 0], [x2, z2, len, 1], [x1, z1, 0, 1]];
    for (const [x, z, u, v] of corners) {
      pos.push(x, y0 + v * h, z);
      nor.push(nx, 0, nz);
      uvs.push(u, v);
    }
  }
  return geometryFromArrays(pos, nor, uvs);
}

// A mesh in `group` from accumulated { pos, nor, uv } arrays (none if they are empty), receiving shadows
function addArrayMesh(group, A, material, castShadow = false, name = '') {
  if (!A.pos.length) return null;
  const mesh = new THREE.Mesh(geometryFromArrays(A.pos, A.nor, A.uv), material);
  // The geometry holds its own (typed) copies: release the accumulator's arrays, which closures may keep alive
  A.pos.length = A.nor.length = A.uv.length = 0;
  mesh.name = name;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  group.add(mesh);
  return mesh;
}

/**
 * Closed polygon outline -> fence segments, skipping the stretches within `gapR` of any gate point {x, z}.
 */
function polygonFenceSegments(pts, gates = [], gapR = 2.0, step = 1.0) {
  const segs = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.round(len / step));
    let runStart = null;
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      const open = gates.some((g) => Math.hypot(g.x - x, g.z - z) < gapR);
      if (!open && runStart === null) runStart = { x, z };
      if ((open || k === n) && runStart !== null) {
        if (Math.hypot(x - runStart.x, z - runStart.z) > 0.4) segs.push([runStart.x, runStart.z, x, z]);
        runStart = null;
      }
    }
  }
  return segs;
}

/**
 * South Mumbai's ground: the Arabian Sea, Back Bay & Mumbai Harbour water plane, the peninsula's sea wall and asphalt
 * deck, every real curb island's raised footpath (city-config.js BLOCKS), the maidans (Oval, Cross, Azad...) as open
 * grass behind low railings under rows of rain trees, and the shared park furniture. Returns the curbs the road
 * network is bounded by and the footprints traffic & pedestrians keep clear of.
 */
function buildCityGrid(scene) {
  streetGroundSurfaces = [];
  const group = new THREE.Group();
  group.name = 'MumbaiCityGround';

  const dummy = new THREE.Object3D();
  const unitBox = new THREE.BoxGeometry(1, 1, 1);

  // Ground footprints that traffic and pedestrians must keep clear of (medians, maidans, monuments)
  const footprints = [];
  const addFootprint = (x, z, w, d) => footprints.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });

  // =========================================================================
  // 1. ARABIAN SEA, BACK BAY & MUMBAI HARBOUR WATER PLANE
  // =========================================================================
  const waterMat = createWaterMaterial();
  // The sea stops at the shore: no water under the city, where the Coastal Road's cuttings & tunnels dip below
  // sea level (a 60 km square with the peninsula cut out of it; the sea wall covers the seam)
  const seaShape = new THREE.Shape();
  seaShape.moveTo(-30000, 30000); seaShape.lineTo(30000, 30000); seaShape.lineTo(30000, -30000); seaShape.lineTo(-30000, -30000);
  seaShape.closePath();
  {
    const hole = new THREE.Path();
    MANHATTAN_COASTLINE.forEach((p, i) => (i ? hole.lineTo(p.x, -p.z - 50) : hole.moveTo(p.x, -p.z - 50)));
    hole.closePath();
    seaShape.holes.push(hole);
  }
  const harborWaterGeo = new THREE.ShapeGeometry(seaShape, 1);
  harborWaterGeo.rotateX(-Math.PI / 2);
  const harborWaterMesh = new THREE.Mesh(harborWaterGeo, waterMat);
  harborWaterMesh.position.set(0, ISLAND_BOUNDS.waterLevel, -50);
  group.add(harborWaterMesh);

  // =========================================================================
  // 2. THE PENINSULA: BASALT SEA WALL & ASPHALT DECK (everything between the curb islands is roadway)
  // =========================================================================
  const seawallMat = new THREE.MeshStandardNodeMaterial({ color: 0x4a4844, roughness: 0.86, metalness: 0.05 });
  group.add(createExtrudedPolygonMesh(MANHATTAN_COASTLINE, -2.35, 2.31, seawallMat, true, false));
  const roadMat = createRoadSurfaceMaterial();
  // (with openings over the Coastal Road tunnels' approach cuttings, structures.js)
  const cuttingHoles = (GEO.cuttings || []).map((r) => {
    const pts = [];
    for (let i = 0; i < r.length; i += 2) pts.push({ x: r[i], z: r[i + 1] });
    return pts;
  });
  group.add(createFlatPolygonMesh(MANHATTAN_COASTLINE, 0.0, roadMat, true, cuttingHoles));
  // Sand on the beaches: Juhu, Girgaon Chowpatty, Dadar & Mahim
  if (GEO.beaches && GEO.beaches.length) {
    const sandMat = new THREE.MeshStandardNodeMaterial({ color: 0xcdb48a, roughness: 0.95 });
    for (const b of GEO.beaches) {
      const pts = [];
      for (let i = 0; i < b.ring.length; i += 2) pts.push({ x: b.ring[i], z: b.ring[i + 1] });
      group.add(createFlatPolygonMesh(pts, 0.05, sandMat, true));
    }
  }

  // Lawn materials: tended garden grass & the maidans' sun-bleached cricket turf
  const cpLawnMat = createParkLawnMaterial(false);
  const cpMeadowMat = createParkLawnMaterial(true);

  // =========================================================================
  // 3. RAISED FOOTPATHS & BASALT CURBSTONES: every real curb island (city-config.js BLOCKS)
  // =========================================================================
  const sidewalkMat = createSidewalkMaterial();
  const curbMat = createCurbMaterial();
  const medianHedgeMat = new THREE.MeshStandardNodeMaterial({ color: 0x366e3b, roughness: 0.82 });
  const blockSidewalks = []; // { cx, cz, w, d, block } axis-aligned slabs (irregular islands: their lot cover)
  const roadSidewalks = []; // the curbs road-network.js bounds the roads with (medians go in as footprints)
  const slabGeos = [];
  const curbGeos = [];
  const hedgeGeos = [];
  const SW_TOP = 0.22;
  for (const b of BLOCKS) {
    if (b.rect) {
      const slab = { cx: (b.minX + b.maxX) * 0.5, cz: (b.minZ + b.maxZ) * 0.5, w: b.maxX - b.minX, d: b.maxZ - b.minZ, block: b };
      blockSidewalks.push(slab);
      if (b.median) addFootprint(slab.cx, slab.cz, slab.w, slab.d);
      else roadSidewalks.push({ minX: b.minX, maxX: b.maxX, minZ: b.minZ, maxZ: b.maxZ });
    } else {
      // curb (granite) ring under a sidewalk slab inset by 0.25 m, like the instanced pair below
      const curb = createExtrudedPolygonMesh(b.poly, 0.0, 0.18, curbMat).geometry;
      curbGeos.push(curb);
      const inner = offsetPolygonInward(b.poly, 0.25);
      if (inner) slabGeos.push(createExtrudedPolygonMesh(inner, 0.03, SW_TOP - 0.03, sidewalkMat).geometry);
      // rect cover for the consumers that work on rectangles: the lot rects grown back out to the curb
      for (const [x0, x1, z0, z1] of b.rects) {
        const r = { minX: x0 - LOT_TO_CURB, maxX: x1 + LOT_TO_CURB, minZ: z0 - LOT_TO_CURB, maxZ: z1 + LOT_TO_CURB };
        blockSidewalks.push({ cx: (r.minX + r.maxX) * 0.5, cz: (r.minZ + r.maxZ) * 0.5, w: r.maxX - r.minX, d: r.maxZ - r.minZ, block: b, cover: true });
        if (!b.median) roadSidewalks.push(r);
      }
      if (b.median) addFootprint((b.minX + b.maxX) * 0.5, (b.minZ + b.maxZ) * 0.5, b.maxX - b.minX, b.maxZ - b.minZ);
    }
    // Planted malls down the middle of Park Ave, Broadway (Upper West Side), Allen St...: a clipped hedge on the slab
    if (b.median && Math.min(b.maxX - b.minX, b.maxZ - b.minZ) > 2.2) {
      const hedge = offsetPolygonInward(b.poly, 1.0);
      if (hedge) {
        hedgeGeos.push(createExtrudedPolygonMesh(hedge, SW_TOP, 0.55, medianHedgeMat).geometry);
        addStreetGround(hedge, SW_TOP + 0.55);
      }
    }
  }
  const mergeInto = (geos, mat, cast = false) => {
    for (let i = 0; i < geos.length; i += 400) {
      const m = new THREE.Mesh(mergeGeometries(geos.slice(i, i + 400), false), mat);
      m.receiveShadow = true;
      m.castShadow = cast;
      group.add(m);
    }
  };
  mergeInto(curbGeos, curbMat, false);
  mergeInto(slabGeos, sidewalkMat);
  mergeInto(hedgeGeos, medianHedgeMat, true);

  const rectSlabs = blockSidewalks.filter((s) => !s.cover);
  const swInstanced = new THREE.InstancedMesh(unitBox, sidewalkMat, rectSlabs.length);
  const curbInstanced = new THREE.InstancedMesh(unitBox, curbMat, rectSlabs.length);
  swInstanced.receiveShadow = true;
  curbInstanced.receiveShadow = true;
  curbInstanced.castShadow = false;

  rectSlabs.forEach((blk, i) => {
    dummy.rotation.set(0, 0, 0);
    dummy.position.set(blk.cx, 0.125, blk.cz);
    dummy.scale.set(blk.w - 0.5, 0.19, blk.d - 0.5);
    dummy.updateMatrix();
    swInstanced.setMatrixAt(i, dummy.matrix);

    dummy.position.set(blk.cx, 0.095, blk.cz);
    dummy.scale.set(blk.w, 0.17, blk.d);
    dummy.updateMatrix();
    curbInstanced.setMatrixAt(i, dummy.matrix);
  });
  swInstanced.instanceMatrix.needsUpdate = true;
  curbInstanced.instanceMatrix.needsUpdate = true;
  group.add(swInstanced, curbInstanced);

  // Shared park & plaza furniture (benches, lamps, planters) and the sites of park trees street-details.js plants
  const pavingMat = createParkPavingMaterial();
  const graniteMat = new THREE.MeshStandardNodeMaterial({ color: 0x86837c, roughness: 0.8 }); // benches, planters, copings
  const benchMatrices = []; // NYC Parks "World's Fair" slatted benches
  const lampMatrices = []; // NYC Parks cast-iron lampposts with glass globes
  const treeSites = []; // { x, y, z, scale, species } park & plaza trees planted by street-details.js (section 7)
  const PLAZA_Y = 0.24;
  const pavedRects = []; // plaza & park slab bounds, exported so street trees (street-details.js) stay off them

  function addPavedPlaza(pts, style, topY = PLAZA_Y) {
    group.add(createExtrudedPolygonMesh(pts, 0.0, topY - 0.04, curbMat, true, false));
    const topPoly = offsetConvexPolygon(pts, -0.3);
    const top = createExtrudedPolygonMesh(topPoly, 0.0, topY, pavingMat, true, false);
    setPavingStyle(top.geometry, style);
    group.add(top);
    addStreetGround(topPoly, topY);
    pavedRects.push(polygonBounds(pts));
  }
  function addBox(mat, x, y, z, w, h, d, rotY = 0, cast = true) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y + h * 0.5, z);
    m.rotation.y = rotY;
    m.castShadow = cast;
    m.receiveShadow = true;
    group.add(m);
    return m;
  }
  function addPlanter(x, z, w, d, baseY = PLAZA_Y) {
    addBox(graniteMat, x, baseY, z, w, 0.55, d);
    addBox(medianHedgeMat, x, baseY + 0.55, z, w - 0.35, 0.3, d - 0.35, 0, false);
  }
  function addPlanterTree(x, z, species = 1, scale = 0.85) {
    addPlanter(x, z, 2.4, 2.4);
    treeSites.push({ x, y: PLAZA_Y + 0.55, z, scale, species });
  }
  function addBench(x, y, z, rotY) {
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    benchMatrices.push(dummy.matrix.clone());
  }
  function addLamp(x, y, z) {
    lampMatrices.push(new THREE.Matrix4().makeTranslation(x, y, z));
  }
  const parkLawnGeos = [];
  const parkFenceGeos = [];

  // =========================================================================
  // 4. MAIDANS & GARDENS: Oval, Cross & Azad Maidan, the Bombay Gymkhana's ground, Horniman Circle...
  //    Open grass a step up from the footpath ring, a low iron railing with gates, rain trees & gulmohars around
  // =========================================================================
  const LAWN_Y = 0.34;
  for (const b of BLOCKS) {
    if (!(b.park > 0.6) || b.median || b.area < 600) continue;
    const lawn = offsetPolygonInward(b.poly, 3.4);
    if (!lawn) continue;
    const big = b.area > 20000; // a maidan rather than a garden
    group.add(createExtrudedPolygonMesh(lawn, 0.2, LAWN_Y - 0.2, big ? cpMeadowMat : cpLawnMat, true, false));
    addStreetGround(lawn, LAWN_Y);
    pavedRects.push(polygonBounds(b.poly));
    // railing just inside the footpath, with a gate every ~80 m
    const rail = offsetPolygonInward(b.poly, 3.0);
    if (rail) {
      const gates = [];
      let run = 0;
      for (let i = 0; i < rail.length; i++) {
        const a = rail[i], c = rail[(i + 1) % rail.length];
        const len = Math.hypot(c.x - a.x, c.z - a.z);
        for (let t = 80 - run; t < len; t += 80) gates.push({ x: a.x + ((c.x - a.x) * t) / len, z: a.z + ((c.z - a.z) * t) / len });
        run = (run + len) % 80;
      }
      parkFenceGeos.push(buildFenceStripGeometry(polygonFenceSegments(rail, gates, 2.4), LAWN_Y - 0.12, big ? 0.9 : 1.1));
    }
    // trees & lamps along the footpath ring
    const row = offsetPolygonInward(b.poly, 1.5);
    if (!row) continue;
    let k = 0;
    for (let i = 0; i < row.length; i++) {
      const a = row[i], c = row[(i + 1) % row.length];
      const len = Math.hypot(c.x - a.x, c.z - a.z);
      for (let t = 4; t < len - 4; t += 9, k++) {
        const px = a.x + ((c.x - a.x) * t) / len, pz = a.z + ((c.z - a.z) * t) / len;
        if (k % 4 === 2) addLamp(px, 0.22, pz);
        else treeSites.push({ x: px, y: 0.22, z: pz, scale: 1.0 + prand(px, pz, 4) * 0.35, species: prand(pz, px, 5) < 0.6 ? 2 : 0 });
      }
    }
    // a few big shade trees out on the smaller gardens' lawns
    if (!big) {
      const bb = polygonBounds(lawn);
      for (let x = bb.minX + 10; x < bb.maxX - 6; x += 18) {
        for (let z = bb.minZ + 10; z < bb.maxZ - 6; z += 18) {
          if (pointInPolygon(offsetPolygonInward(lawn, 4) || lawn, x, z) && prand(x, z, 6) < 0.55) treeSites.push({ x, y: LAWN_Y, z, scale: 1.1 + prand(z, x, 7) * 0.3, species: 2 });
        }
      }
    }
  }

  // =========================================================================
  // 5. MARINE DRIVE'S SEA-FACE PROMENADE: lamps along the sea wall wherever a road runs beside Back Bay
  // =========================================================================
  {
    const C = MANHATTAN_COASTLINE;
    const signA = polygonArea(C);
    let k = 0;
    for (let i = 0; i < C.length; i++) {
      const a = C[i], c = C[(i + 1) % C.length];
      const len = Math.hypot(c.x - a.x, c.z - a.z);
      if (len < 6) continue;
      const s0 = signA > 0 ? 1 : -1;
      const o = { x: (s0 * (c.z - a.z)) / len, z: (-s0 * (c.x - a.x)) / len }; // outward (toward the sea)
      for (let t = 3; t < len - 3; t += 12, k++) {
        const px = a.x + ((c.x - a.x) * t) / len - o.x * 1.2, pz = a.z + ((c.z - a.z) * t) / len - o.z * 1.2;
        // only where the sea wall meets an open roadside (not behind buildings or port land)
        if (blockAt(px, pz)) continue;
        if (!nearestRoads(px, pz, 22).length) continue;
        if (k % 2 === 0) addLamp(px, 0.0, pz);
      }
    }
  }

  // One merged lawn mesh & one alpha-tested iron fence mesh for every small park
  if (parkLawnGeos.length) {
    const parkLawnMesh = new THREE.Mesh(mergeGeometries(parkLawnGeos, false), cpLawnMat);
    parkLawnMesh.receiveShadow = true;
    group.add(parkLawnMesh);
  }
  if (parkFenceGeos.length) {
    group.add(new THREE.Mesh(mergeGeometries(parkFenceGeos, false), createIronFenceMaterial()));
  }
  // Instanced plaza & park furniture: NYC Parks slatted benches (seat facing +z) & cast-iron lampposts with globes
  if (benchMatrices.length) {
    const benchGeo = mergeGeometries([
      new THREE.BoxGeometry(1.9, 0.06, 0.46).translate(0, 0.45, 0.02),
      new THREE.BoxGeometry(1.9, 0.34, 0.05).rotateX(-0.22).translate(0, 0.74, -0.22),
      new THREE.BoxGeometry(0.07, 0.45, 0.52).translate(-0.86, 0.225, 0),
      new THREE.BoxGeometry(0.07, 0.45, 0.52).translate(0.86, 0.225, 0),
      new THREE.BoxGeometry(0.06, 0.06, 0.5).translate(-0.9, 0.62, 0.02),
      new THREE.BoxGeometry(0.06, 0.06, 0.5).translate(0.9, 0.62, 0.02)
    ]);
    const benchMat = new THREE.MeshStandardNodeMaterial({ color: 0x34503a, roughness: 0.66, metalness: 0.15 });
    const benchInst = new THREE.InstancedMesh(benchGeo, benchMat, benchMatrices.length);
    benchMatrices.forEach((m, i) => benchInst.setMatrixAt(i, m));
    benchInst.instanceMatrix.needsUpdate = true;
    benchInst.castShadow = true;
    benchInst.receiveShadow = true;
    benchInst.computeBoundingSphere();
    group.add(benchInst);
  }
  if (lampMatrices.length) {
    const poleGeo = mergeGeometries([
      new THREE.CylinderGeometry(0.15, 0.2, 0.7, 8).translate(0, 0.35, 0),
      new THREE.CylinderGeometry(0.055, 0.085, 3.1, 8).translate(0, 2.25, 0),
      new THREE.CylinderGeometry(0.13, 0.07, 0.2, 8).translate(0, 3.85, 0)
    ]);
    const poleMat = new THREE.MeshStandardNodeMaterial({ color: 0x1c201d, roughness: 0.45, metalness: 0.6 });
    const globeGeo = new THREE.SphereGeometry(0.27, 12, 8).translate(0, 4.17, 0);
    const poleInst = new THREE.InstancedMesh(poleGeo, poleMat, lampMatrices.length);
    const globeInst = new THREE.InstancedMesh(globeGeo, createParkLampGlobeMaterial(), lampMatrices.length);
    lampMatrices.forEach((m, i) => {
      poleInst.setMatrixAt(i, m);
      globeInst.setMatrixAt(i, m);
    });
    poleInst.instanceMatrix.needsUpdate = true;
    globeInst.instanceMatrix.needsUpdate = true;
    poleInst.castShadow = true;
    poleInst.computeBoundingSphere();
    globeInst.computeBoundingSphere();
    group.add(poleInst, globeInst);

    // Warm pools of lamplight on the walks & bed copings after dusk (additive decal, black by day)
    const poolInst = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), createParkLampPoolMaterial(), lampMatrices.length);
    const poolM = new THREE.Matrix4();
    lampMatrices.forEach((m, i) => {
      poolInst.setMatrixAt(i, poolM.makeScale(14, 1, 14).setPosition(m.elements[12], m.elements[13] + 0.17, m.elements[14]));
    });
    poolInst.instanceMatrix.needsUpdate = true;
    poolInst.computeBoundingSphere();
    group.add(poolInst);
  }

  // Park & plaza tree and lamp sites, read by street-details.js after the city grid is built
  parkTreeSites = treeSites;
  parkLampSites = lampMatrices.map((m) => ({ x: m.elements[12], y: m.elements[13] + 4.17, z: m.elements[14] }));
  pavedPlazaRects = pavedRects;
  sidewalkBlocks = blockSidewalks; // { cx, cz, w, d } raised footpath slabs
  centralParkClearings = null;
  fdrViaduct = null;

  const roadPaint = createRoadPaintChunkBuilder('RoadMarkings');

  // Batch static sub-meshes by material to reduce per-frame WebGPU draw calls
  batchStaticGroupMeshes(group, new Set([waterMat, roadMat, cpLawnMat, cpMeadowMat]));
  scene.add(group);

  // Raised footpath blocks bound the roads; no elevated highways or shore highway lanes in the detailed map
  return { group, sidewalks: roadSidewalks, footprints, highwayLanes: [], colliders: [], roadPaint };
}

export {
  buildCityGrid,
  getStreetGroundHeight,
  centralParkClearings,
  parkTreeSites,
  parkLampSites,
  pavedPlazaRects,
  sidewalkBlocks,
  fdrViaduct
};
