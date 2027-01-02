import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createFireEscapes } from './fire-escapes.js';
import { addBuildingDetails, buildingCornices } from './building-details.js';
import { PARAPET, parapetOf, buildTiers, roofScreen, openSlabs } from './building-massing.js';
import { createStorefrontDetails } from './storefront-details.js';
import {
  Fn,
  vec2,
  color,
  uv,
  normalWorldGeometry,
  abs,
  fract,
  step,
  smoothstep,
  fwidth,
  max,
  min,
  mix,
  length
} from 'three/tsl';
import {
  ALL_AVENUES,
  CENTRAL_PARK_BOUNDS,
  ISLAND_BOUNDS,
  LANDMARK_SITES,
  streetZ,
  avenueX
} from './city-config.js';
import {
  createWeatheredStoneMaterial,
  createPreWarBuildingMaterial,
  createCurtainWallMaterial,
  createStorefrontMaterial,
  WALL_KINDS,
  filteredPulse
} from './tsl-materials.js';
import { GEO } from './nyc-geodata.js';
import { REAL_BUILDINGS } from './building-geodata.js';
import { createBuildingFootprints, facadeSeed, partyWallHeight } from './building-footprints.js';
import { polygonContains, polygonBoxOverlaps } from './building-collision.js';
import { pavedPlazaRects, parkTreeSites, sidewalkBlocks } from './city-grid.js';
import { mulberry32 } from './random.js';
import { polygonBounds } from './polygon.js';
import { parkTerrainHeight, PARK_TERRAIN_BOUNDS } from './park-ground.js';
import { PARK_MODELS } from './park-landmarks.js';
import { TOWERS } from './tower-geodata.js';
import { TOWER_STYLES, towerRecords, buildTowerRoofs } from './towers.js';
import { BillboardBuilder, coverWall } from './billboards.js';
import { flagRange } from './batching.js';

// Surveyed footprints define buildings and collisions; architectural details stream around the player.


/**
 * Spatial 2D quadtree for range queries around the active player/camera position.
 */
class Quadtree {
  constructor(bounds, capacity = 6, maxDepth = 6, depth = 0) {
    this.bounds = bounds; // { minX, maxX, minZ, maxZ }
    this.capacity = capacity;
    this.maxDepth = maxDepth;
    this.depth = depth;
    this.items = [];
    this.divided = false;
    this.nw = null;
    this.ne = null;
    this.sw = null;
    this.se = null;
  }

  containsPoint(x, z) {
    const b = this.bounds;
    return x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
  }

  intersectsCircle(cx, cz, radius) {
    const b = this.bounds;
    const closestX = Math.max(b.minX, Math.min(cx, b.maxX));
    const closestZ = Math.max(b.minZ, Math.min(cz, b.maxZ));
    const dx = cx - closestX;
    const dz = cz - closestZ;
    return (dx * dx + dz * dz) <= (radius * radius);
  }

  subdivide() {
    const b = this.bounds;
    const midX = (b.minX + b.maxX) * 0.5;
    const midZ = (b.minZ + b.maxZ) * 0.5;
    const nextDepth = this.depth + 1;

    this.nw = new Quadtree({ minX: b.minX, maxX: midX, minZ: b.minZ, maxZ: midZ }, this.capacity, this.maxDepth, nextDepth);
    this.ne = new Quadtree({ minX: midX, maxX: b.maxX, minZ: b.minZ, maxZ: midZ }, this.capacity, this.maxDepth, nextDepth);
    this.sw = new Quadtree({ minX: b.minX, maxX: midX, minZ: midZ, maxZ: b.maxZ }, this.capacity, this.maxDepth, nextDepth);
    this.se = new Quadtree({ minX: midX, maxX: b.maxX, minZ: midZ, maxZ: b.maxZ }, this.capacity, this.maxDepth, nextDepth);
    this.divided = true;

    for (const item of this.items) {
      this._insertIntoChildren(item);
    }
    this.items.length = 0;
  }

  _insertIntoChildren(item) {
    if (this.nw.containsPoint(item.cx, item.cz)) return this.nw.insert(item);
    if (this.ne.containsPoint(item.cx, item.cz)) return this.ne.insert(item);
    if (this.sw.containsPoint(item.cx, item.cz)) return this.sw.insert(item);
    if (this.se.containsPoint(item.cx, item.cz)) return this.se.insert(item);
    return false;
  }

  insert(item) {
    if (!this.containsPoint(item.cx, item.cz)) return false;

    if (!this.divided) {
      if (this.items.length < this.capacity || this.depth >= this.maxDepth) {
        this.items.push(item);
        return true;
      }
      this.subdivide();
    }
    return this._insertIntoChildren(item);
  }

  queryRange(cx, cz, radius, found = []) {
    if (!this.intersectsCircle(cx, cz, radius)) return found;

    const rSq = radius * radius;
    if (!this.divided) {
      for (let i = 0; i < this.items.length; i++) {
        const item = this.items[i];
        const dx = item.cx - cx;
        const dz = item.cz - cz;
        if (dx * dx + dz * dz <= rSq) {
          found.push(item);
        }
      }
      return found;
    }

    this.nw.queryRange(cx, cz, radius, found);
    this.ne.queryRange(cx, cz, radius, found);
    this.sw.queryRange(cx, cz, radius, found);
    this.se.queryRange(cx, cz, radius, found);
    return found;
  }
}

function buildCityBlocks(scene, landmarkColliders = []) {
  const group = new THREE.Group();
  group.name = 'ManhattanCityBlocks';
  const colliders = [];

  // Stream nearby architectural details.
  const quadtree = new Quadtree({
    minX: ISLAND_BOUNDS.minX - 50,
    maxX: ISLAND_BOUNDS.maxX + 50,
    minZ: ISLAND_BOUNDS.minZ - 50,
    maxZ: ISLAND_BOUNDS.maxZ + 50
  }, 6, 9);
  const allBlocks = [];

  const facades = [
    // 0: Pre-War Limestone & Buff Brick (5th Ave / Madison Ave / Upper East Side style)
    [createPreWarBuildingMaterial, {
      brickShare: 0.55,
      stoneColor: 0xd8cdb8,
      trimColor: 0x9e937f,
      windowGlassColor: 0x1a2836,
      windowWidth: 2.6,
      floorHeight: 3.7,
      litProbability: 0.54,
      warmth: 0.80,
      seed: 12.4
    }],
    // 1: Historic Warm Red/Terracotta Brick (Garment District / Chelsea / SoHo / Upper West Side)
    [createPreWarBuildingMaterial, {
      brickShare: 1.0,
      stoneColor: 0xa45a45,
      trimColor: 0xcab9a0,
      windowGlassColor: 0x16222e,
      windowWidth: 2.4,
      floorHeight: 3.5,
      litProbability: 0.56,
      warmth: 0.86,
      seed: 27.8
    }],
    // 2: Blue-Teal Curtain-Wall Glass (Park Ave / 6th Ave / Financial District modernism)
    [createCurtainWallMaterial, {
      glassTint: 0x1a3a52,
      frameTint: 0x3b4c5b,
      windowWidth: 2.7,
      floorHeight: 3.9,
      litProbability: 0.60,
      warmth: 0.52,
      reflectivity: 0.92,
      seed: 63.5
    }],
    // 3: Dark Bronze / Charcoal Miesian Glass (Avenue of the Americas / Midtown West)
    [createCurtainWallMaterial, {
      glassTint: 0x242220,
      frameTint: 0x3c3631,
      windowWidth: 2.5,
      floorHeight: 3.8,
      litProbability: 0.64,
      warmth: 0.72,
      reflectivity: 0.88,
      seed: 81.9
    }],
    // 4: Silver / Ice-Blue Contemporary Supertall Glass (Billionaires' Row / Hudson Yards / WTC)
    [createCurtainWallMaterial, {
      glassTint: 0x264664,
      frameTint: 0xb0bcc8,
      windowWidth: 2.9,
      floorHeight: 4.1,
      litProbability: 0.58,
      warmth: 0.48,
      reflectivity: 0.95,
      seed: 94.3
    }],
    // 5: Limestone, granite & pale concrete alone (the landmarks)
    [createPreWarBuildingMaterial, {
      stoneColor: 0xdad0bc,
      trimColor: 0xa89e8a,
      windowGlassColor: 0x1a2836,
      windowWidth: 2.5,
      floorHeight: 3.6,
      litProbability: 0.58,
      warmth: 0.82,
      seed: 19.31
    }]
  ];
  const materials = facades.map(([create, opts]) => create({ ...opts, footprintLocal: true }));
  const storeys = facades.map(([, opts]) => opts.floorHeight);

  const LANDMARK_TONE = 0.1385; // picks the even grid & own frame of the glass styles (tsl-materials.js createCurtainWallMaterial)
  const SCREENS_FROM = 7.5; // m, above the storefronts

  // Times Square's billboard-facing walls look onto Broadway and 7th Avenue between 42nd and 47th St.
  const TS = (() => {
    const def = (GEO.plazas || []).find((d) => d.name === 'Times Square');
    const ave7 = ALL_AVENUES.find((a) => a.id === '7');
    if (!def || !ave7) return null;
    const [ax, az] = def.a;
    const [bx, bz] = def.b;
    return {
      zN: streetZ(47) - 6,
      zS: streetZ(42) + 6,
      x7: ave7.x,
      half7: ave7.width * 0.5 + 1,
      halfB: def.w * 0.5 + 1,
      xAt: (z) => ax + ((z - az) / (bz - az)) * (bx - ax)
    };
  })();
  const nearBowtie = (b) => !!TS && b.maxZ > TS.zN - 40 && b.minZ < TS.zS + 40 && Math.abs(b.cx - TS.x7) <= 280;
  const inBowtie = (x, z) => !!TS && z > TS.zN && z < TS.zS && (Math.abs(x - TS.xAt(z)) < TS.halfB || Math.abs(x - TS.x7) < TS.half7);

  // Keep authored landmarks clear of surveyed buildings and architectural details.
  const LANDMARK_RESERVE = [
    ['One Times Square'], ['One World Trade Center']
  ].map(([name]) => {
    const t = LANDMARK_SITES[name];
    if (!t) return null;
    return { height: Infinity, x: t.x, z: t.z, x0: t.x - t.w / 2 - 3, x1: t.x + t.w / 2 + 3, z0: t.z - t.d / 2 - 3, z1: t.z + t.d / 2 + 3 };
  }).filter(Boolean);
  const holds = (b, { x, z }) => x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ && b.polygons.some((p) => polygonContains(p, x, z));
  // Keep the authored landmark models; the survey supplies the surrounding buildings.
  const surveyedBuildings = REAL_BUILDINGS.filter((b) => !PARK_MODELS.some((m) => holds(b, m))
    && !LANDMARK_RESERVE.some((h) => h.x > b.minX && h.x < b.maxX && h.z > b.minZ && h.z < b.maxZ
      && b.polygons.some((p) => polygonContains({ outer: p.outer, holes: [] }, h.x, h.z)))
    && !landmarkColliders.some((c) => b.minX < c.maxX && b.maxX > c.minX && b.minZ < c.maxZ && b.maxZ > c.minZ
      && b.polygons.some((p) => polygonBoxOverlaps(p, (c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2,
        (c.maxX - c.minX) / 2, (c.maxZ - c.minZ) / 2))));
  const landmarkReserves = [...LANDMARK_RESERVE, ...landmarkColliders.map((c) =>
    ({ x0: c.minX, x1: c.maxX, z0: c.minZ, z1: c.maxZ, height: c.maxY ?? Infinity }))];
  const hitR = (a, x0, x1, z0, z1) => a.x0 < x1 && a.x1 > x0 && a.z0 < z1 && a.z1 > z0;
  const reserveCells = new Map();
  const reserveRange = (from, to, visit) => { // cells of 48 m
    for (let ix = Math.floor(from.x / 48); ix <= Math.floor(to.x / 48); ix++) {
      for (let iz = Math.floor(from.z / 48); iz <= Math.floor(to.z / 48); iz++) visit(ix * 100000 + iz);
    }
  };
  function addReserve(r) {
    r.found = 0; // the last search that came across it
    reserveRange({ x: r.x0, z: r.z0 }, { x: r.x1, z: r.z1 }, (key) => {
      const cell = reserveCells.get(key);
      if (cell) cell.push(r);
      else reserveCells.set(key, [r]);
    });
  }
  for (const b of surveyedBuildings) addReserve({
    x0: b.minX, x1: b.maxX, z0: b.minZ, z1: b.maxZ, height: b.height + 0.22, polygons: b.polygons
  });
  let searches = 0;
  function nearbyReserves(b, padding = 0) {
    const minX = b.minX - padding, maxX = b.maxX + padding;
    const minZ = b.minZ - padding, maxZ = b.maxZ + padding;
    const found = [], search = ++searches;
    reserveRange({ x: minX, z: minZ }, { x: maxX, z: maxZ }, (key) => {
      for (const r of reserveCells.get(key) || []) {
        if (r.found === search || !hitR(r, minX, maxX, minZ, maxZ)) continue;
        r.found = search;
        found.push(r);
      }
    });
    return found;
  }
  function overlapsParkOrLandmark(minX, maxX, minZ, maxZ) {
    const cp = CENTRAL_PARK_BOUNDS;
    if (maxX > cp.minX && minX < cp.maxX && maxZ > cp.minZ && minZ < cp.maxZ) return true;
    return LANDMARK_RESERVE.some((h) => hitR(h, minX, maxX, minZ, maxZ));
  }

  for (const r of landmarkReserves) {
    addReserve({ ...r, polygons: [{ outer: [
      { x: r.x0, z: r.z0 }, { x: r.x1, z: r.z0 }, { x: r.x1, z: r.z1 }, { x: r.x0, z: r.z1 }
    ], holes: [] }] });
  }
  function reserveFireEscape(fe) {
    const cs = Math.cos(fe.facing), sn = Math.sin(fe.facing);
    const h = fe.width / 2;
    const outer = [[-h, -0.55], [h, -0.55], [h, 0.65], [-h, 0.65]].map(([x, z]) =>
      ({ x: fe.x + x * cs + z * sn, z: fe.z - x * sn + z * cs }));
    const xs = outer.map((p) => p.x), zs = outer.map((p) => p.z);
    const r = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs),
      height: 0, polygons: [{ outer, holes: [] }] };
    addReserve(r);
    return r;
  }

  function addSurveyedFireEscapes(b, detail, { floorHeight: storey, windowWidth }, neighbours, seed) {
    if (!b.year || b.year >= 1945 || b.height > 30) return;
    const floors = Math.floor((b.height + 0.22) / storey);
    if (floors < 3) return;
    const landings = Math.min(floors - 1, 7), rand = mulberry32(seed ^ 0x46495245);
    // Those of a building are alike, and their ladders reach the roof on most
    const style = rand(), climb = rand() < 0.7 ? b.height + 0.12 - landings * storey : 0;
    for (const polygon of b.polygons) {
      for (const ring of [polygon.outer, ...polygon.holes]) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i], c = ring[(i + 1) % ring.length];
          const dx = c.x - a.x, dz = c.z - a.z, length = Math.sqrt(dx * dx + dz * dz);
          if (length < 4.6) continue;
          const nx = dz / length, nz = -dx / length;
          // Not on the blank walls against a neighbour
          if (ring === polygon.outer && partyWallHeight(b, { x: c.x, y: c.z }, { x: a.x, y: a.z }, neighbours)) continue;
          // The balconies hang across two windows, or before the only one: the bays of tsl-materials.js facadeCell()
          const pier = Math.min(1.2, length * 0.2), inner = length - pier * 2;
          const bays = Math.max(Math.floor(inner / windowWidth + 0.497), 1), bay = inner / bays;
          const width = bays > 1 ? Math.min(5, Math.max(3.4, bay * 1.62)) : 3.4;
          const count = length >= 15 ? 2 : 1;
          for (let k = 0; k < count; k++) {
            const middle = Math.min(bays - 1, Math.max(1, Math.round(((k + 0.5) / count * length - pier) / bay)));
            const t = bays > 1 ? (pier + middle * bay) / length : 0.5, x = a.x + dx * t, z = a.z + dz * t;
            // The clearance box starts just outside the wall, including on concave footprints.
            const bx = x + nx * 0.75, bz = z + nz * 0.75;
            if (neighbours.some((r) => hitR(r, bx - 2.8, bx + 2.8, bz - 2.8, bz + 2.8) && r.polygons.some((p) =>
              polygonBoxOverlaps(p, bx, bz, width / 2 + 0.2, 0.65, nz, nx)))) continue;
            const fe = {
              x: x + nx * 0.55, y: storey + 0.1, z: z + nz * 0.55, storey, landings, climb, width, seed: style,
              facing: Math.atan2(nx, nz)
            };
            detail.fireEscapes.push(fe);
            neighbours.push(reserveFireEscape(fe));
            if (detail.fireEscapes.length === 4) return;
          }
        }
      }
    }
  }

  // Central Park's buildings stand on its hills: `base` is how far their foot is raised or lowered, to the lowest ground around
  // them, from which they rise to their height over its mean
  const parkGrade = (b) => {
    if (b.maxX < PARK_TERRAIN_BOUNDS.minX || b.minX > PARK_TERRAIN_BOUNDS.maxX || b.maxZ < PARK_TERRAIN_BOUNDS.minZ || b.minZ > PARK_TERRAIN_BOUNDS.maxZ) return null;
    const grades = b.polygons.flatMap((p) => p.outer.map(({ x, z }) => parkTerrainHeight(x, z))).filter((h) => h !== null);
    if (!grades.length) return null;
    const base = Math.min(...grades) - 0.22, mean = grades.reduce((sum, h) => sum + h, 0) / grades.length;
    return { ...b, base, height: b.height + mean - base - 0.22 };
  };
  // The landmark that a surveyed building is, and its parts if it is one of those that have them (towers.js)
  const finderOf = (list) => { // (by cells of 100 m)
    const cells = Map.groupBy(list, ({ x, z }) => Math.floor(x / 100) * 100000 + Math.floor(z / 100));
    return (b) => {
      for (let ix = Math.floor(b.minX / 100); ix <= Math.floor(b.maxX / 100); ix++) for (let iz = Math.floor(b.minZ / 100); iz <= Math.floor(b.maxZ / 100); iz++) {
        const found = cells.get(ix * 100000 + iz)?.find((t) => holds(b, t));
        if (found) return found;
      }
      return undefined;
    };
  };
  const landmarkOf = finderOf(TOWER_STYLES), towerOf = finderOf(TOWERS);
  const towers = [];
  const surveyedBuckets = materials.map(() => []);
  // What stands on the buildings, apart as the walls of those without a seed of their own follow from their place in the list
  const upperBuckets = materials.map(() => []);
  const detailsToPlace = [];
  // A part of a building over its ground: a tier, the screen around its machines or a bulkhead
  function addUpper({ cx, cz }, look, { polygon, from, height, parapet }, walls) {
    upperBuckets[look.facade].push({ cx, cz, tone: look.tone, seed: look.seed, polygons: [polygon], from, height, parapet, walls });
    if (walls === WALL_KINDS.lotLine) return; // (too small to bump into)
    colliders.push({ ...polygonBounds(polygon.outer), minY: 0, maxY: height + 0.22 - (parapet ? PARAPET : 0), polygon, look });
  }
  for (const surveyed of surveyedBuildings) {
    const inPark = parkGrade(surveyed), b = inPark ?? surveyed;
    const seed = Math.round(b.cx * 31 + b.cz * 17);
    const rand = mulberry32(seed);
    let tone = rand();
    // The undated ones in the park are old
    const landmark = landmarkOf(b), tower = towerOf(b);
    const mat = landmark ? landmark.facade : tower?.material === 'stone' ? 5 : tower?.material === 'brick' ? 1
      : tower?.material === 'glass' ? (b.year && b.year < 1980 ? 3 : tone < 0.6 ? 2 : 4)
        : (b.year || inPark) && b.year < 1945 ? (tone < 0.8 ? 0 : 1)
          : b.year && b.year < 1980 ? (tone < 0.55 ? 0 : 3)
            : tone < 0.6 ? 2 : 4;
    if (landmark && mat > 1) tone = LANDMARK_TONE;
    // The survey has no building-use data; choose retail independently of facade style and roof details.
    const storefronts = !inPark && !landmark && b.height >= 6 && mulberry32(seed ^ 0x53544f52)() < 0.55;
    if (tower) {
      const look = { facade: mat, seed: facadeSeed({ seed }), storefronts, tone };
      surveyedBuckets[mat].push(...towerRecords(tower, landmark?.name, { cx: b.cx, cz: b.cz, year: b.year, tone, storefronts, seed }));
      const sunk = new Set(); // the slabs whose roof lies behind a parapet
      if (!landmark) {
        for (const slab of openSlabs(tower)) {
          const record = surveyedBuckets[mat].findLast((r) => r.polygons[0] === slab.polygon && r.height === slab.to);
          record.parapet = parapetOf(slab.polygon);
          if (record.parapet) sunk.add(slab);
          const screen = slab.to >= 45 && roofScreen({ ...record, polygon: slab.polygon }, rand);
          if (screen) addUpper(record, look, screen, WALL_KINDS.screen);
        }
      }
      towers.push({ tower, name: landmark?.name, glass: mat > 1 && mat < 5 });
      const footprints = [];
      for (const slab of tower.slabs) {
        const { to, from, overhang, polygon } = slab;
        colliders.push({ ...polygonBounds(polygon.outer), minY: overhang ? from : 0, maxY: to + 0.22 - (sunk.has(slab) ? PARAPET : 0), polygon, look });
        if (!from) footprints.push({ h: to + 0.22, pts: polygon.outer, holes: polygon.holes });
      }
      const bare = { cx: b.cx, cz: b.cz, minX: b.minX, maxX: b.maxX, minZ: b.minZ, maxZ: b.maxZ,
        cornices: [], waterTowers: [], hvacUnits: [], fireEscapes: [], awnings: [], scaffoldSheds: [], footprints };
      allBlocks.push(bare);
      quadtree.insert(bare);
      continue;
    }
    const record = { ...b, tone, storefronts, ...(landmark?.height && { height: landmark.height }) };
    const look = { facade: mat, seed: facadeSeed(record, surveyedBuckets[mat].length), storefronts, tone }; // for reflections of it
    surveyedBuckets[mat].push(record);
    if (inPark) {
      for (const polygon of b.polygons) {
        colliders.push({ ...polygonBounds(polygon.outer), minY: b.base, maxY: b.base + b.height + 0.22, polygon, look });
      }
      continue;
    }
    const detail = {
      cx: b.cx, cz: b.cz, minX: b.minX, maxX: b.maxX, minZ: b.minZ, maxZ: b.maxZ,
      cornices: [], waterTowers: [], hvacUnits: [], fireEscapes: [], awnings: [], scaffoldSheds: [], footprints: []
    };
    // Filled by addBuildingDetails below: shops under an awning leave the name to it (createBuildingFootprints)
    record.awnings = detail.awnings;
    const neighbours = nearbyReserves(b, 6);
    let tiers;
    if (!landmark && b.height > 30 && b.polygons.length === 1) {
      const massRand = mulberry32(seed ^ 0x4d415353), masonry = mat < 2;
      // Times Square's screens (below) hang on walls that go straight up
      const isStreet = (x, z) => !neighbours.some((r) => r.polygons !== b.polygons && r.height > 9 && x > r.x0 && x < r.x1 && z > r.z0 && z < r.z1
        && r.polygons.some((p) => polygonContains(p, x, z)));
      tiers = buildTiers(b, { masonry, storey: storeys[mat], isStreet, rand: massRand, straight: nearBowtie(b) });
      const [ground, ...upper] = tiers, last = tiers[tiers.length - 1];
      Object.assign(record, { height: ground.height, parapet: ground.parapet });
      for (const tier of upper) addUpper(record, look, tier);
      if (b.height >= 45 && (!masonry || b.year >= 1945)) last.screen = roofScreen(last, massRand);
      if (last.screen) addUpper(record, look, last.screen, WALL_KINDS.screen);
    }
    const top = (tiers?.[0].height ?? b.height) + 0.22 - (record.parapet ? PARAPET : 0);
    for (const polygon of b.polygons) {
      const xs = polygon.outer.map((p) => p.x), zs = polygon.outer.map((p) => p.z);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
      colliders.push({ minX, maxX, minZ, maxZ, minY: 0, maxY: top, polygon, look });
      detail.footprints.push({ h: b.height + 0.22, pts: polygon.outer, holes: polygon.holes });
    }
    addSurveyedFireEscapes(b, detail, facades[mat][1], neighbours, seed);
    detailsToPlace.push({ b: tiers ? { ...record, height: b.height } : record, detail, masonry: mat < 2, rand, tiers, roofRand: mulberry32(seed ^ 0x524f4f46), groundFloor: storeys[mat], look });
    allBlocks.push(detail);
  }
  const withoutCornices = [];
  // Reserve every fire escape before placing storefronts on neighbouring buildings.
  for (const { b, detail, look, ...options } of detailsToPlace) {
    const bulkheads = [];
    const neighbours = nearbyReserves(b, 6);
    for (const reserve of addBuildingDetails(b, detail, { ...options, neighbours, bulkheads })) addReserve(reserve);
    for (const part of bulkheads) addUpper(b, look, part, WALL_KINDS.lotLine);
    // There are some 140,000, of which update() shows those nearby: made as it gets to them, or a few a frame before that
    if (options.masonry) {
      detail.makeCornices = () => {
        detail.cornices = buildingCornices(b, { ...options, neighbours: nearbyReserves(b, 6), belt: look.tone % 0.1 < 0.06 });
        detail.makeCornices = null;
      };
      withoutCornices.push(detail);
    }
    quadtree.insert(detail);
  }
  group.add(buildTowerRoofs(towers));
  // Shop walls draw their ground floor with the storefront material, at each facade's own storey height
  group.add(createBuildingFootprints(surveyedBuckets.map((records, i) => ({ material: materials[i], records: [...records, ...upperBuckets[i]],
    getNeighbours: i < 2 ? b => nearbyReserves(b, 2) : undefined, groundFloor: storeys[i] })), createStorefrontMaterial()));

  // Narrow empty lots become sitting areas with trees.
  {
    const plazas = pavedPlazaRects || [];
    const sites = parkTreeSites;
    const hit = (r, x0, x1, z0, z1) => r.minX < x1 && r.maxX > x0 && r.minZ < z1 && r.maxZ > z0;
    for (const s of (sites && sidewalkBlocks) || []) {
      const x0 = s.cx - s.w / 2;
      const x1 = s.cx + s.w / 2;
      const z0 = s.cz - s.d / 2;
      const z1 = s.cz + s.d / 2;
      if (s.cover || (s.block && (s.block.median || s.block.park > 0.6))) continue;
      const narrow = Math.min(s.w, s.d);
      if (narrow < 8 || narrow > 26 || Math.max(s.w, s.d) < 20) continue;
      if (allBlocks.some((b) => hit(b, x0 + 2, x1 - 2, z0 + 2, z1 - 2)) || plazas.some((r) => hit(r, x0, x1, z0, z1))) continue;
      if (overlapsParkOrLandmark(x0, x1, z0, z1)) continue;
      const alongX = s.w > s.d;
      const len = alongX ? s.w : s.d;
      const n = Math.max(1, Math.floor((len - 6) / 8));
      const lanes = narrow >= 15 ? [-narrow / 4, narrow / 4] : [0];
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n - 0.5;
        for (const [j, o] of lanes.entries()) {
          const u = (len - 6) * t + (j % 2) * 2;
          const x = alongX ? s.cx + u : s.cx + o;
          const z = alongX ? s.cz + o : s.cz + u;
          const h = Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1;
          sites.push({ x, y: 0.22, z, scale: 0.8 + h * 0.3, species: h < 0.55 ? 1 : 0, tier: 1 });
        }
      }
    }
  }

  // Times Square: advertising screens up every street wall that looks onto the bowtie (podiums and the tower shafts set
  // back above them alike), from above the storefront marquees to ~62 m (billboards.js)
  if (TS) {
    const random = mulberry32(1904); // when Longacre Square became Times Square
    const builder = new BillboardBuilder();
    for (const b of surveyedBuildings) {
      if (!nearBowtie(b)) continue;
      const top = Math.min(b.height + 0.22 - 2, 62);
      for (const { outer } of b.polygons) {
        for (let i = 0; i < outer.length; i++) {
          const a = outer[i], c = outer[(i + 1) % outer.length];
          const dx = c.x - a.x, dz = c.z - a.z, length = Math.hypot(dx, dz);
          if (length < 8 || top < SCREENS_FROM + 8) continue;
          const at = { x: (a.x + c.x) / 2, z: (a.z + c.z) / 2, nx: dz / length, nz: -dx / length };
          const seen = [0.2, 0.5, 0.8].some((t) => [6, 12, 20, 30].some((d) => {
            const u = (t - 0.5) * length;
            return inBowtie(at.x + at.nx * d - at.nz * u, at.z + at.nz * d + at.nx * u);
          }));
          if (seen) coverWall(builder, at, length, SCREENS_FROM, top, random);
        }
      }
    }
    group.add(builder.build('TimesSquare'));
  }

  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const dummy = new THREE.Object3D();

  // ============================================================================
  // STREAMED ARCHITECTURAL DETAILS
  // ============================================================================
  const MAX_CORNICES = 7000;
  const MAX_WATER_TOWERS = 1400;
  const MAX_FAR_TANKS = 1600;
  const MAX_HVAC = 1600;
  const MAX_AWNINGS = 1800;
  const MAX_SHEDS = 300;

  // 1. Projecting horizontal stone cornices & parapet ledges
  const corniceMat = createWeatheredStoneMaterial(0xbfb39d);
  const corniceInst = new THREE.InstancedMesh(unitBox, corniceMat, MAX_CORNICES);
  corniceInst.castShadow = true;
  corniceInst.receiveShadow = true;
  corniceInst.frustumCulled = false;
  group.add(corniceInst);

  // 2. 3-part rooftop cedar water towers with steel hoop bands & open 4-leg steel trestle
  const woodMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.78 });
  woodMat.colorNode = Fn(() => {
    const u = uv();
    // Preserve the average width of seams and hoops when they become smaller than a pixel.
    const staveCoord = u.x.mul(28.0);
    const staveSeam = filteredPulse(fract(staveCoord), 0.46, 0.54, fwidth(staveCoord));
    const staveTone = mix(color(0x8e6343), color(0x5c3e26), staveSeam.mul(0.55));
    const bandCoord = u.y.mul(5.0);
    const isHoop = filteredPulse(fract(bandCoord), 0.42, 0.58, fwidth(bandCoord));
    return mix(staveTone, color(0x1f2328), isHoop);
  })();
  const roofCapMat = new THREE.MeshStandardNodeMaterial({ color: 0x3b4045, roughness: 0.65, metalness: 0.3 });
  const legMat = new THREE.MeshStandardNodeMaterial({ color: 0x262b30, roughness: 0.45, metalness: 0.68 });
  const barrelGeo = new THREE.CylinderGeometry(1.65, 1.75, 3.6, 12);
  const coneGeo = new THREE.ConeGeometry(1.9, 1.5, 12);

  // Open 4-leg structural steel trestle with cross-bracing and top chime deck
  const trestleParts = [];
  const legPostGeo = new THREE.BoxGeometry(0.24, 2.75, 0.24);
  const legPositions = [
    [-1.05, 0, -1.05],
    [1.05, 0, -1.05],
    [-1.05, 0, 1.05],
    [1.05, 0, 1.05],
  ];
  for (const [lx, ly, lz] of legPositions) {
    const g = legPostGeo.clone();
    g.rotateZ(lx > 0 ? 0.08 : -0.08);
    g.rotateX(lz > 0 ? -0.08 : 0.08);
    g.translate(lx, ly, lz);
    trestleParts.push(g);
  }
  const deckRingGeo = new THREE.CylinderGeometry(1.88, 1.88, 0.22, 12);
  deckRingGeo.translate(0, 1.22, 0);
  trestleParts.push(deckRingGeo);
  const braceX1 = new THREE.BoxGeometry(2.15, 0.14, 0.14);
  braceX1.translate(0, 0.2, -1.02);
  trestleParts.push(braceX1);
  const braceX2 = new THREE.BoxGeometry(2.15, 0.14, 0.14);
  braceX2.translate(0, 0.2, 1.02);
  trestleParts.push(braceX2);
  const braceZ1 = new THREE.BoxGeometry(0.14, 0.14, 2.15);
  braceZ1.translate(-1.02, -0.45, 0);
  trestleParts.push(braceZ1);
  const braceZ2 = new THREE.BoxGeometry(0.14, 0.14, 2.15);
  braceZ2.translate(1.02, -0.45, 0);
  trestleParts.push(braceZ2);
  const riserPipe = new THREE.CylinderGeometry(0.24, 0.24, 2.6, 8);
  trestleParts.push(riserPipe);
  const legsGeo = mergeGeometries(trestleParts, false);

  const barrelInst = new THREE.InstancedMesh(barrelGeo, woodMat, MAX_WATER_TOWERS);
  const coneInst = new THREE.InstancedMesh(coneGeo, roofCapMat, MAX_WATER_TOWERS);
  const legsInst = new THREE.InstancedMesh(legsGeo, legMat, MAX_WATER_TOWERS);
  barrelInst.castShadow = barrelInst.receiveShadow = true;
  coneInst.castShadow = coneInst.receiveShadow = true;
  legsInst.castShadow = legsInst.receiveShadow = true;
  barrelInst.frustumCulled = coneInst.frustumCulled = legsInst.frustumCulled = false;
  group.add(legsInst, barrelInst, coneInst);

  // Further away, as they stand out against the sky, the same in a few triangles
  const tint = (geometry, hex) => {
    const c = new THREE.Color(hex), n = geometry.attributes.position.count;
    return geometry.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: n }, () => [c.r, c.g, c.b]).flat(), 3));
  };
  const farTankGeo = mergeGeometries([
    tint(new THREE.CylinderGeometry(1.65, 1.75, 3.6, 8, 1, true).translate(0, 4.2, 0), 0x775135),
    tint(new THREE.ConeGeometry(1.9, 1.5, 8, 1, true).translate(0, 6.7, 0), 0x3b4045),
    ...legPositions.map(([x, , z]) => tint(new THREE.CylinderGeometry(0.16, 0.16, 2.6, 3, 1, true).translate(x, 1.2, z), 0x262b30))
  ], false);
  const farTankInst = new THREE.InstancedMesh(farTankGeo, new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.78 }), MAX_FAR_TANKS);
  farTankInst.frustumCulled = false;
  group.add(farTankInst);
  const tankBlocks = allBlocks.filter((blk) => blk.waterTowers.length);

  // 3. Rooftop mechanical penthouses & HVAC chillers with top exhaust fans & side louvers
  const hvacMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.52, metalness: 0.45 });
  hvacMat.colorNode = Fn(() => {
    const u = uv();
    const isTop = step(0.7, normalWorldGeometry.y);
    const fan1 = length(u.sub(vec2(0.3, 0.5)));
    const fan2 = length(u.sub(vec2(0.7, 0.5)));
    const fanDist = min(fan1, fan2);
    const inFanWell = smoothstep(0.19, 0.17, fanDist);
    // Average subpixel slats and fan rings instead of letting them shimmer at a distance.
    const fanCoord = fanDist.mul(16.0);
    const fanRing = filteredPulse(fract(fanCoord), 0.4835, 0.5165, fwidth(fanCoord)).mul(inFanWell);
    const topCol = mix(color(0x889098), color(0x1b2026), inFanWell.mul(0.82).sub(fanRing.mul(0.45)));

    const inLouverBox = step(0.12, u.x).mul(step(u.x, 0.88)).mul(step(0.18, u.y)).mul(step(u.y, 0.82));
    const slatCoord = u.y.mul(14.0);
    const louverSlat = filteredPulse(fract(slatCoord), 0.45, 1.0, fwidth(slatCoord)).mul(inLouverBox);
    const panelSeam = smoothstep(0.03, 0.0, abs(fract(u.x.mul(3.0)).sub(0.5)));
    const sideCol = mix(color(0x7c848c), color(0x282e36), max(louverSlat.mul(0.72), panelSeam.mul(0.35)));
    return mix(sideCol, topCol, isTop);
  })();
  const hvacInst = new THREE.InstancedMesh(unitBox, hvacMat, MAX_HVAC);
  hvacInst.castShadow = hvacInst.receiveShadow = true;
  hvacInst.frustumCulled = false;
  group.add(hvacInst);

  // 4. Instanced fire escapes: real ironwork nearby, planes in the distance.
  const fireEscapeSystem = createFireEscapes(group);

  // 5. Ground-floor shop awnings and projecting blade signs, hung on the shops the storefront material paints, and the
  //    lights under the nearest awnings
  const storefrontDetails = createStorefrontDetails(group, scene, MAX_AWNINGS);

  // 6. Sidewalk construction scaffolding sheds
  const shedMat = new THREE.MeshStandardNodeMaterial({ color: 0x214f37, roughness: 0.6, metalness: 0.25 });
  const shedInst = new THREE.InstancedMesh(unitBox, shedMat, MAX_SHEDS);
  shedInst.castShadow = shedInst.receiveShadow = true;
  shedInst.frustumCulled = false;
  group.add(shedInst);

  // ============================================================================
  // STREAMING AROUND THE PLAYER / CAMERA
  // ============================================================================
  let lastStreamX = Infinity;
  let lastStreamZ = Infinity;
  const STREAM_RADIUS = 560; // High-detail architectural radius around player in meters
  const FAR_TANK_RADIUS = 1400;

  function update(focusX, focusZ, force = false) {
    const dx = focusX - lastStreamX;
    const dz = focusZ - lastStreamZ;
    if (!force && (dx * dx + dz * dz) < 324) {
      // Player moved less than 18m since last Quadtree stream update
      for (let i = 0; i < 20 && withoutCornices.length; i++) withoutCornices.pop().makeCornices?.();
      return;
    }
    lastStreamX = focusX;
    lastStreamZ = focusZ;

    const nearbyBlocks = quadtree.queryRange(focusX, focusZ, STREAM_RADIUS);
    // Sort closest blocks first so if any pool hits capacity, closest blocks around the player always win
    nearbyBlocks.sort((a, b) => {
      const da = (a.cx - focusX) * (a.cx - focusX) + (a.cz - focusZ) * (a.cz - focusZ);
      const db = (b.cx - focusX) * (b.cx - focusX) + (b.cz - focusZ) * (b.cz - focusZ);
      return da - db;
    });

    let corniceCount = 0;
    let wtCount = 0;
    let hvacCount = 0;
    fireEscapeSystem.begin(focusX, focusZ);
    let awningBlocks = 0;
    let shedCount = 0;
    storefrontDetails.begin();

    for (const blk of nearbyBlocks) {
      const collectNearLights = blk.awnings.length > 0 && awningBlocks++ < 20;

      // 1. Stone cornices & setback ledges, hung just below their roof line (top 0.1h under it, so no two ledges or
      //    roofs share a plane) so roofs & terraces keep their own roofing instead of a stone lid
      blk.makeCornices?.();
      for (let i = 0; i < blk.cornices.length && corniceCount < MAX_CORNICES; i++) {
        const c = blk.cornices[i];
        dummy.rotation.set(0, c.ry || 0, 0);
        dummy.position.set(c.x, c.y - c.h * 0.6, c.z);
        dummy.scale.set(c.w, c.h, c.d);
        dummy.updateMatrix();
        corniceInst.setMatrixAt(corniceCount++, dummy.matrix);
      }

      // 2. Rooftop cedar water towers
      for (let i = 0; i < blk.waterTowers.length && wtCount < MAX_WATER_TOWERS; i++) {
        const wt = blk.waterTowers[i];
        dummy.rotation.set(0, wt.ry || 0, 0);
        dummy.scale.set(1, 1, 1);

        dummy.position.set(wt.x, wt.y + 1.3, wt.z);
        dummy.updateMatrix();
        legsInst.setMatrixAt(wtCount, dummy.matrix);

        dummy.position.set(wt.x, wt.y + 4.2, wt.z);
        dummy.updateMatrix();
        barrelInst.setMatrixAt(wtCount, dummy.matrix);

        dummy.position.set(wt.x, wt.y + 6.7, wt.z);
        dummy.updateMatrix();
        coneInst.setMatrixAt(wtCount, dummy.matrix);
        wtCount++;
      }

      // 3. Rooftop HVAC & mechanical bulkheads
      for (let i = 0; i < blk.hvacUnits.length && hvacCount < MAX_HVAC; i++) {
        const u = blk.hvacUnits[i];
        dummy.rotation.set(0, u.ry || 0, 0);
        dummy.position.set(u.x, u.y + u.h * 0.5, u.z);
        dummy.scale.set(u.w, u.h, u.d);
        dummy.updateMatrix();
        hvacInst.setMatrixAt(hvacCount++, dummy.matrix);
      }

      // 4. Wrought-iron fire escapes
      for (const fe of blk.fireEscapes) fireEscapeSystem.add(fe);

      // 5. Shop awnings & blade signs
      for (let i = 0; i < blk.awnings.length; i++) {
        if (!storefrontDetails.add(blk.awnings[i], collectNearLights)) break;
      }

      // 6. Sidewalk construction sheds
      for (let i = 0; i < blk.scaffoldSheds.length && shedCount < MAX_SHEDS; i++) {
        const s = blk.scaffoldSheds[i];
        dummy.rotation.set(0, s.ry || 0, 0);
        dummy.position.set(s.x, s.y + 3.6, s.z);
        dummy.scale.set(s.w, 0.85, s.d);
        dummy.updateMatrix();
        shedInst.setMatrixAt(shedCount++, dummy.matrix);
      }
    }
    dummy.rotation.set(0, 0, 0);

    corniceInst.count = corniceCount;
    flagRange(corniceInst.instanceMatrix, corniceCount);

    legsInst.count = wtCount;
    barrelInst.count = wtCount;
    coneInst.count = wtCount;
    flagRange(legsInst.instanceMatrix, wtCount);
    flagRange(barrelInst.instanceMatrix, wtCount);
    flagRange(coneInst.instanceMatrix, wtCount);

    let farTankCount = 0;
    for (const { cx, cz, waterTowers } of tankBlocks) {
      const away = (cx - focusX) ** 2 + (cz - focusZ) ** 2;
      if (away <= STREAM_RADIUS ** 2 || away > FAR_TANK_RADIUS ** 2) continue;
      for (const { x, y, z, ry } of waterTowers) {
        if (farTankCount === MAX_FAR_TANKS) break;
        dummy.rotation.set(0, ry || 0, 0);
        dummy.scale.set(1, 1, 1);
        dummy.position.set(x, y, z);
        dummy.updateMatrix();
        farTankInst.setMatrixAt(farTankCount++, dummy.matrix);
      }
    }
    farTankInst.count = farTankCount;
    flagRange(farTankInst.instanceMatrix, farTankCount);

    hvacInst.count = hvacCount;
    flagRange(hvacInst.instanceMatrix, hvacCount);

    fireEscapeSystem.end();

    storefrontDetails.end();

    shedInst.count = shedCount;
    flagRange(shedInst.instanceMatrix, shedCount);
  }

  // Initial Quadtree stream centered at Midtown 5th Ave & 42nd St
  update(0, 62, true);

  scene.add(group);
  return {
    group,
    colliders,
    facades: facades.map(([create, opts]) => ({ glass: create === createCurtainWallMaterial, ...opts })),
    allBlocks,
    update,
    updateLights: storefrontDetails.updateLights
  };
}

export { buildCityBlocks };
