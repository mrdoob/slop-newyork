// Reads Central Park's survey, park-geodata.bin, which tools/build-park.py generates.
// Terrain: USGS 3DEP 1 m lidar (public domain), as height over the streets around the park. Paths, bridges, rocks, trees
// & furniture: © OpenStreetMap contributors (ODbL), through Overture Maps 2026-12-16.
import { load } from './city-data.js';

const { survey, points: vertices, index } = await load(new URL('./park-geodata.bin', import.meta.url));
const positions = new Float32Array(vertices.length);
for (let i = 0; i < vertices.length; i += 3) {
  positions[i] = vertices[i] * 0.1;
  positions[i + 1] = vertices[i + 2] * 0.02;
  positions[i + 2] = vertices[i + 1] * 0.1;
}

/** The terrain's triangles: positions [x, y, z, ...] & index, counter-clockwise from above */
export const PARK_TERRAIN = { positions, index: Uint32Array.from(index) };

/** Points [{ x, z }] of a delta-coded line or ring in decimetres, from its entry `start` on */
function points(flat, start = 0) {
  const out = [];
  for (let i = start, x = 0, z = 0; i < flat.length; i += 2) out.push({ x: (x += flat[i]) / 10, z: (z += flat[i + 1]) / 10 });
  return out;
}
const way = (w) => ({ kind: w[0], w: w[1] / 10, pts: points(w, 2) });
const sites = (flat) => {
  const out = [];
  for (let i = 0; i < flat.length; i += 2) out.push({ x: flat[i] / 10, z: flat[i + 1] / 10 });
  return out;
};
const named = (list) => list.map(([name, x, z]) => ({ name, x: x / 10, z: z / 10 }));

/** What a way is made of */
export const WAY = { road: 0, path: 1, dirt: 2, steps: 3 };

export const PARK = {
  water: survey.water.map(([name, level, ring]) => ({ name, level, pts: points(ring) })),
  streams: survey.streams.map((s) => points(s)),
  ways: survey.ways.map(way),
  steps: survey.steps.map((s) => points(s)),
  ...Object.fromEntries(['rock', 'sand', 'wood', 'shrubs', 'meadow', 'plaza', 'play', 'court', 'flowers']
    .map((k) => [k, survey[k].map((r) => points(r))])),
  // Ways under bridges & through tunnels. rows: [x, z, unit normal x, z, floor, roof height at -1, -0.5, 0, 0.5 & 1 of
  // (w / 2 + PASSAGE_MARGIN) along the normal]; over: the ways across the roof
  passages: survey.passages.map((p) => ({ ...p, w: p.w / 10, over: p.over.map(way) })),
  // Bridges with no way under them: the height of their two ends
  decks: survey.decks.map((d) => ({ ...d, w: d.w / 10, pts: points(d.pts) })),
  // species: 0 plane, 1 locust, 2 elm, 3 conifer, -1 unknown
  trees: Array.from({ length: survey.trees.length / 3 }, (_, i) => ({ x: survey.trees[i * 3] / 10, z: survey.trees[i * 3 + 1] / 10, species: survey.trees[i * 3 + 2] })),
  benches: sites(survey.benches),
  lamps: sites(survey.lamps),
  fountains: named(survey.fountains),
  statues: named(survey.statues)
};
export const PASSAGE_MARGIN = 4.5;
