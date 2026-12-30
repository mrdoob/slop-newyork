// Reads Central Park's survey, park-geodata.bin.gz, which tools/build-park.py generates.
// Terrain: USGS 3DEP 1 m lidar (public domain), as height over the streets around the park. Paths, bridges, rocks, trees
// & furniture: © OpenStreetMap contributors (ODbL), through Overture Maps 2026-12-16.
const response = await fetch(new URL('./park-geodata.bin.gz', import.meta.url));
if (!response.ok) throw new Error(`Park data request failed: ${response.status}`);
// Servers that send .gz files as Content-Encoding: gzip hand over bytes the browser has already inflated
const body = new Uint8Array(await response.arrayBuffer());
const data = body[0] === 0x1f && body[1] === 0x8b
  ? new Uint8Array(await new Response(new Response(body).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
  : body;
const header = new DataView(data.buffer, data.byteOffset);
if (data.length < 16 || header.getUint32(0, true) !== 0x314b5250) throw new Error('Invalid park data.');
const [textLength, vertexCount, triangleCount] = [4, 8, 12].map((o) => header.getUint32(o, true));
if (data.length !== 16 + textLength + vertexCount * 12 + triangleCount * 12) throw new Error('Invalid park data.');

// Signed 32-bit integers as four byte planes
let cursor = 16 + textLength;
function integers(count) {
  const out = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = data[cursor + i] | data[cursor + count + i] << 8 | data[cursor + 2 * count + i] << 16 | data[cursor + 3 * count + i] << 24;
  }
  cursor += count * 4;
  return out;
}

const positions = new Float32Array(vertexCount * 3);
for (const [axis, scale] of [[0, 0.1], [2, 0.1], [1, 0.02]]) {
  const deltas = integers(vertexCount);
  for (let i = 0, v = 0; i < vertexCount; i++) positions[i * 3 + axis] = (v += deltas[i]) * scale;
}
const index = new Uint32Array(triangleCount * 3);
const codes = integers(triangleCount * 3);
for (let i = 0, next = 0; i < index.length; i++) {
  index[i] = next - codes[i];
  if (codes[i] === 0) next++;
}

/** The terrain's triangles: positions [x, y, z, ...] & index, counter-clockwise from above */
export const PARK_TERRAIN = { positions, index };

const survey = JSON.parse(new TextDecoder().decode(data.subarray(16, 16 + textLength)));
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
