#!/usr/bin/env node
// tools/pack.mjs — writes the .bin files that js/unpack.js reads. The generators of the data use it:
//   from JavaScript: writeData('js/tree-geodata.js', 'trees', value, ['a line for the header', ...])
//   from Python:     node tools/pack.mjs <kind> <js/name.js>, with { "header": [lines], "value": value } on its input
// Kinds & values:
//   json       anything
//   buildings  [{ height, year, polygons: [[outer ring, ...holes], ...] }, ...], rings of [x, z] in half metres
//   trees      [[x, z], ...] in half metres
//   park       { survey, vertices: [[x, z, height], ...], triangles: [[a, b, c], ...], grid: { x, z, cell, columns, rows } }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Reader, KINDS, buildings, checksum, json, park, trees } from '../js/unpack.js';

/** Runs the reader's functions the other way: tells them each bit, and notes down what they expected */
class Writer extends Reader {
  constructor() {
    super(null);
    this.bytes = [];
    this.bits = {}; // spent on each place of a JSON value, once layoutOf sets `place`
  }
  decide(bit, split, chance) {
    if (this.place !== undefined) this.bits[this.place] = (this.bits[this.place] ?? 0) - Math.log2(bit ? chance : 1 - chance);
    return bit;
  }
  shift() {
    this.bytes.push(this.high >>> 24);
  }
  finish(kind) {
    for (let i = 24; i >= 0; i -= 8) this.bytes.push((this.high >>> i) & 255);
    const out = Uint8Array.from([0, 0, 0, 0, KINDS[kind], ...this.bytes]);
    new DataView(out.buffer).setUint32(0, checksum(out));
    return out;
  }
}

const decimals = (v) => {
  const text = String(v), dot = text.indexOf('.');
  if (text.includes('e')) throw new Error(`Round ${v} first.`);
  return dot < 0 ? 0 : text.length - dot - 1;
};

/** How json() in js/unpack.js tells the numbers of each place best: [digits, which number they are told from] */
function layoutOf(value) {
  const digits = {}, best = {}, layout = {};
  (function look(v, path) {
    if (typeof v === 'number') digits[path] = Math.max(digits[path] ?? 0, decimals(v));
    else if (Array.isArray(v)) for (const item of v) look(item, `${path}[]`);
    else if (v && typeof v === 'object') for (const key in v) look(v[key], `${path}.${key}`);
  })(value, '');
  for (let from = 0; from < 6; from++) {
    const writer = new Writer(), trial = {};
    for (const path in digits) {
      trial[path] = [digits[path], from];
      // json() looks each number's layout up right before it, once
      Object.defineProperty(trial[path], 0, { get() { writer.place = path; return digits[path]; } });
    }
    json(writer, trial, value);
    for (const path in digits) {
      if (writer.bits[path] < (best[path] ?? Infinity)) {
        best[path] = writer.bits[path];
        layout[path] = [digits[path], from];
      }
    }
  }
  return layout;
}

const write = {
  json(writer, value) {
    json(writer, json(writer, {}, layoutOf(value)), value);
  },
  buildings(writer, value) {
    buildings(writer, value.map((b) => [b.height, b.year ? b.year / 10 - 159 : 0, b.polygons]));
  },
  trees(writer, value) {
    const x = value.reduce((m, p) => Math.min(m, p[0]), Infinity), z = value.reduce((m, p) => Math.min(m, p[1]), Infinity);
    const order = ([x, z]) => {
      let code = 0;
      for (let i = 15; i >= 0; i--) code = code * 4 + ((z >> i) & 1) * 2 + ((x >> i) & 1);
      return code;
    };
    const points = value.map((p) => [p, order([p[0] - x, p[1] - z])]).sort((a, b) => a[1] - b[1]).map(([p]) => p);
    if (points.some((p) => p[0] - x > 65535 || p[1] - z > 65535)) throw new Error('The trees must lie within 32 km.');
    trees(writer, points.flat(), [x, z]);
  },
  park(writer, { survey, vertices, triangles, grid }) {
    const onGrid = ([x, z]) => (x - grid.x) % grid.cell === 0 && (z - grid.z) % grid.cell === 0;
    const neighbours = new Map(), key = (x, z) => `${x},${z}`;
    for (const t of triangles) for (let k = 0; k < 3; k++) neighbours.set(key(t[k], t[(k + 1) % 3]), true);
    const next = new Map(); // around the border
    for (const t of triangles) for (let k = 0; k < 3; k++) if (!neighbours.has(key(t[(k + 1) % 3], t[k]))) next.set(t[k], t[(k + 1) % 3]);
    const border = new Set();
    for (const start of next.keys()) for (let v = start; v !== undefined && !border.has(v); v = next.get(v)) border.add(v);
    const heights = [];
    vertices.forEach((v, i) => {
      if (!onGrid(v)) border.add(i);
      else if (!border.has(i)) heights[(v[1] - grid.z) / grid.cell * grid.columns + (v[0] - grid.x) / grid.cell] = v[2];
    });
    const ring = [...border].map((i) => vertices[i]), edge = ring[0][2];
    if (ring.some((v) => v[2] !== edge)) throw new Error('The border must be level.');
    const whole = { ...survey, terrain: { ...grid, edge, border: ring.flatMap(([x, z]) => [x, z]) } };
    const thirds = (points) => {
      const at = new Map(), out = new Map(), count = points.length / 3;
      for (let i = 0; i < count; i++) at.set(key(points[i * 3], points[i * 3 + 1]), i);
      for (const t of triangles) {
        const v = t.map((i) => at.get(key(...vertices[i])));
        for (let k = 0; k < 3; k++) out.set(v[k] * count + v[(k + 1) % 3], v[(k + 2) % 3]);
      }
      return out;
    };
    park(writer, { survey: whole, layout: layoutOf(whole), heights, thirds });
  }
};

export function pack(kind, value) {
  const writer = new Writer();
  write[kind](writer, value);
  return writer.finish(kind);
}

/** Writes a data file next to the module `file` that loads it, and what it is to that module's first lines */
export function writeData(file, kind, value, header) {
  const bytes = pack(kind, value), source = new URL(`../js/${path.basename(file)}`, import.meta.url);
  const code = fs.readFileSync(source, 'utf8').replace(/^(\/\/.*\n)*/, '');
  fs.writeFileSync(file.replace(/\.js$/, '.bin'), bytes);
  fs.writeFileSync(file, header.map((line) => `// ${line}\n`).join('') + code);
  return bytes.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [kind, file] = process.argv.slice(2);
  const { header, value } = JSON.parse(fs.readFileSync(0, 'utf8'));
  console.log(writeData(path.resolve(file), kind, value, header));
}
