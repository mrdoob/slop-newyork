import * as THREE from 'three/webgpu';
import { LANDMARK_SITES } from './city-config.js';
import { Mesher } from './park-mesher.js';

// The tall buildings & landmarks that OpenStreetMap has in parts (tower-geodata.js): the outline of every setback goes to the
// surveyed buildings' walls (building-footprints.js), and their domes, spires & steep roofs are built here

/** Facades of the landmarks (an index into buildings.js' `facades`), by their LANDMARK_SITES name */
const STYLES = {
  'Empire State Building': 5, 'Chrysler Building': 5, 'Woolworth Building': 5, 'Bank of America Tower': 4, 'MetLife Building': 5,
  'General Electric Building': 1, 'United Nations Secretariat Building': 2, 'Madison Square Garden': 5, 'Seagram Building': 3,
  'Citigroup Center': 4, 'One57': 2, '432 Park Avenue': 5, 'Central Park Tower': 4, '30 Hudson Yards': 2, 'Hearst Tower': 4,
  'Stephen A. Schwarzman Building': 5, 'Trump Tower': 3, 'Metropolitan Opera House': 5, 'One Vanderbilt': 4, 'Radio City Music Hall': 5,
  '7 World Trade Center': 4, 'New York Stock Exchange': 5, '10 Hudson Yards': 2, '35 Hudson Yards': 5, '30 Rockefeller Plaza': 5,
  'Flatiron Building': 5, 'Grand Central Terminal': 5, 'Carnegie Hall': 1, "Macy's": 5, 'Guggenheim Museum': 5, 'American Museum of Natural History': 5
};
/** Roof heights where the survey's is that of a statue or a skylight */
const HEIGHTS = { 'Grand Central Terminal': 33 };
/** The landmarks that are surveyed buildings: their name, facade & a point inside */
const TOWER_STYLES = Object.entries(STYLES).filter(([name]) => LANDMARK_SITES[name]).map(([name, facade]) => ({ name, facade, height: HEIGHTS[name], x: LANDMARK_SITES[name].x, z: LANDMARK_SITES[name].z }));

/** Landmarks whose crowns are models (landmarks.js), by the height that they start at */
const MODELLED = { 'Empire State Building': 330, 'Chrysler Building': 227 };

/** The records of a tower's walls for createBuildingFootprints: `name` if it is a landmark, `common` what they share */
function towerRecords(tower, name, common) {
  const records = tower.slabs.filter((slab) => slab.from < (MODELLED[name] ?? Infinity)).map(({ from, to, polygon }) => ({ ...common, polygons: [polygon], from, height: to }));
  for (const { shape, from, rise, direction, outer } of tower.roofs) {
    if (shape !== 'skillion') continue;
    const dx = Math.cos(direction * Math.PI / 180), dz = Math.sin(direction * Math.PI / 180);
    const falls = outer.map((p) => p.x * dx + p.z * dz), low = Math.max(...falls), run = low - Math.min(...falls) || 1;
    records.push({ ...common, polygons: [{ outer, holes: [] }], from, height: from + rise, storefronts: false,
      slope: (x, z) => from + rise * (low - x * dx - z * dz) / run });
  }
  return records;
}

// How a roof's outline shrinks on its way up: [along its long side, along its short side, height], 0..1
const ARC = Array.from({ length: 7 }, (_, i) => (i / 6) * Math.PI / 2);
const PROFILES = {
  pyramidal: () => [[1, 1, 0], [0, 0, 1]],
  hipped: (ratio) => [[1, 1, 0], [1 - ratio, 0, 1]],
  gabled: () => [[1, 1, 0], [1, 0, 1]],
  mansard: () => [[1, 1, 0], [0.8, 0.72, 0.8], [0.45, 0, 1]],
  round: () => ARC.map((a) => [1, Math.cos(a), Math.sin(a)]),
  dome: () => ARC.map((a) => [Math.cos(a), Math.cos(a), Math.sin(a)]),
  onion: () => [[0.8, 0.8, 0], [1.05, 1.05, 0.2], [0.95, 0.95, 0.4], [0.5, 0.5, 0.65], [0.16, 0.16, 0.8], [0, 0, 1]]
};

/** One roof that isn't flat, on its outline's longest side as an axis */
function roofFaces({ shape, from, rise, across, outer }, base, face) {
  let ux = 1, uz = 0, longest = 0;
  outer.forEach((a, i) => {
    const b = outer[(i + 1) % outer.length], l = Math.hypot(b.x - a.x, b.z - a.z);
    if (l > longest) [longest, ux, uz] = [l, (b.x - a.x) / l, (b.z - a.z) / l];
  });
  let local = outer.map((p) => [p.x * ux + p.z * uz, p.z * ux - p.x * uz]);
  const span = (k) => [Math.min(...local.map((p) => p[k])), Math.max(...local.map((p) => p[k]))];
  let [s0, s1] = span(0), [t0, t1] = span(1);
  if (t1 - t0 > (s1 - s0) * 1.02 !== across) {
    [ux, uz] = [-uz, ux];
    local = outer.map((p) => [p.x * ux + p.z * uz, p.z * ux - p.x * uz]);
    [s0, s1] = span(0);
    [t0, t1] = span(1);
  }
  const s = (s0 + s1) / 2, t = (t0 + t1) / 2, ratio = Math.min(1, (t1 - t0) / (s1 - s0));
  const rings = PROFILES[shape](ratio).map(([ks, kt, h]) => local.map((p) => {
    const a = s + (p[0] - s) * ks, b = t + (p[1] - t) * kt;
    return [a * ux - b * uz, base + from + rise * h, a * uz + b * ux];
  }));
  const cx = s * ux - t * uz, cz = s * uz + t * ux;
  for (let k = 1; k < rings.length; k++) {
    for (let i = 0; i < outer.length; i++) {
      const j = (i + 1) % outer.length, [a, b, c, d] = [rings[k - 1][i], rings[k - 1][j], rings[k][j], rings[k][i]];
      const toward = [(a[0] + b[0]) / 2 - cx, 0.3, (a[2] + b[2]) / 2 - cz];
      face([a, b, c], toward);
      face([a, c, d], toward);
    }
  }
}

/** Domes, spires & steep roofs of `towers` [{ tower, name, glass }] */
function buildTowerRoofs(towers) {
  const group = new THREE.Group();
  group.name = 'TowerRoofs';
  const metal = new THREE.MeshStandardNodeMaterial({ color: 0xa9b2b8, roughness: 0.32, metalness: 0.75 });
  const slate = new THREE.MeshStandardNodeMaterial({ color: 0x5b6267, roughness: 0.72 });
  const copper = new THREE.MeshStandardNodeMaterial({ color: 0x6f9c88, roughness: 0.68, metalness: 0.1 });
  const stone = new THREE.MeshStandardNodeMaterial({ color: 0xb9ae98, roughness: 0.8 });
  const gold = new THREE.MeshStandardNodeMaterial({ color: 0xd2a640, roughness: 0.32, metalness: 0.7 });
  const tile = new THREE.MeshStandardNodeMaterial({ color: 0x8d5443, roughness: 0.8 });
  const swatches = [[metal, 0xc4c8cb], [slate, 0x565d62], [copper, 0x7fae96], [stone, 0xc0b49a], [gold, 0xd8aa30], [tile, 0x94553f]]
    .map(([material, hex]) => [material, [hex >> 16, (hex >> 8) & 255, hex & 255]]);
  const nearest = (hex) => {
    let best = Infinity, found = slate;
    for (const [material, [r, g, b]] of swatches) {
      const d = (r - (hex >> 16)) ** 2 + (g - ((hex >> 8) & 255)) ** 2 + (b - (hex & 255)) ** 2;
      if (d < best) [best, found] = [d, material];
    }
    return found;
  };
  const mesher = new Mesher();
  for (const { tower, name, glass } of towers) {
    for (const roof of tower.roofs) {
      if (roof.shape === 'skillion' || roof.from >= (MODELLED[name] ?? Infinity)) continue;
      const width = Math.max(...roof.outer.map((p) => Math.hypot(p.x - roof.outer[0].x, p.z - roof.outer[0].z)));
      // Masts are steel, whatever they stand on
      const material = roof.rise > width * 4 ? metal : roof.color >= 0 ? nearest(roof.color) : glass ? metal : slate;
      roofFaces(roof, 0.22, (points, toward) => mesher.face(material, points, { toward }));
    }
  }
  mesher.build(group, 'TowerRoofs', { cell: 2500 });
  return group;
}

export { TOWER_STYLES, towerRecords, buildTowerRoofs };
