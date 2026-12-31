// Reads the city's data, which tools/pack.mjs writes: an adaptive arithmetic coder and what it expects of each kind of
// data. Every yes or no of a number is coded with the probability that several contexts give it, mixed by a small network
// that learns as it goes. The writer runs these same functions with the values it wants to write.
// Only +, -, *, / and sqrt are used on fractions: these give the same bits in every browser, Math.exp & co. may not.

const TABLE_BITS = 22;
const LEARNING_RATE = 0.01;
const COUNT_LIMIT = 60;
const RANGE = 12; // logits are kept within ±RANGE
const STEP = 2048 / RANGE;

const exp = (x) => {
  let y = 1 + x / 4096;
  for (let i = 0; i < 12; i++) y *= y;
  return y;
};
const SQUASH = Float64Array.from({ length: 4097 }, (_, i) => 1 / (1 + exp((2048 - i) / STEP)));
const STRETCH = Float64Array.from({ length: 4096 }, (_, i) => {
  let low = -RANGE, high = RANGE;
  for (let k = 0; k < 40; k++) {
    const middle = (low + high) / 2;
    if (1 / (1 + exp(-middle)) < Math.max(i, 0.5) / 4096) low = middle; else high = middle;
  }
  return low;
});
const RATE = Float64Array.from({ length: COUNT_LIMIT + 1 }, (_, i) => 1 / (i + 1.6));

export const hash = (a, b) => {
  let h = Math.imul(a ^ (b + 0x7f4a7c15), 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return h ^ (h >>> 13);
};
/** A signed number's sign & count of bits */
const magnitude = (v) => (v < 0 ? Math.clz32(-v) - 32 : 32 - Math.clz32(v));
const clamp = (v, limit) => Math.max(-limit, Math.min(limit, v));

export class Reader {
  constructor(data) {
    this.data = data;
    this.cursor = 0;
    this.low = 0;
    this.high = 0xffffffff;
    this.value = 0;
    this.table = new Uint32Array(1 << TABLE_BITS).fill(0x80000000); // 22 bits of probability, 10 of how often it was used
    this.weights = new Float64Array(1 << 18).fill(0.25);
    this.slots = new Int32Array(16);
    this.inputs = new Float64Array(16);
    this.hashes = new Int32Array(16);
    this.count = 0;
    if (data) for (let i = 0; i < 4; i++) this.shift();
  }

  /** The contexts of the next number */
  context(...values) {
    this.count = values.length;
    for (let i = 0; i < values.length; i++) this.hashes[i] = hash(values[i], i);
  }

  shift() {
    this.value = ((this.value << 8) | (this.data[this.cursor++] | 0)) >>> 0;
  }

  /** Whether the next bit is set, where `split` is the highest value for which it is */
  decide(bit, split) {
    return this.value <= split ? 1 : 0;
  }

  /** The next bit: `node` tells the bits of one number apart, `set` chooses the weights */
  bit(bit, node, set) {
    const { table, weights, slots, inputs, hashes, count } = this;
    const block = Math.imul((node >> 4) + 1, 0x2545f491), first = set * 16;
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const h = Math.imul(hashes[i] ^ block, 0x9e3779b1);
      const slot = slots[i] = (((h ^ (h >>> 15)) << 4) | (node & 15)) & ((1 << TABLE_BITS) - 1);
      const state = table[slot];
      sum += weights[first + i] * (inputs[i] = state & 1023 ? STRETCH[state >>> 20] : 0);
    }
    const at = clamp(sum, RANGE - 0.01) * STEP + 2048, floor = at | 0;
    const probability = SQUASH[floor] + (SQUASH[floor + 1] - SQUASH[floor]) * (at - floor);
    const chance = Math.max(24, Math.min(65512, (probability * 65536) | 0));
    const split = this.low + Math.floor((this.high - this.low) * chance / 65536);
    bit = this.decide(bit, split, chance / 65536);
    if (bit) this.high = split; else this.low = split + 1;
    while (((this.low ^ this.high) >>> 24) === 0) {
      this.shift();
      this.low = (this.low << 8) >>> 0;
      this.high = ((this.high << 8) | 255) >>> 0;
    }
    const error = (bit - probability) * LEARNING_RATE, target = bit ? 0x3fffff : 0;
    for (let i = 0; i < count; i++) {
      weights[first + i] += error * inputs[i];
      const state = table[slots[i]], uses = state & 1023, p = state >>> 10;
      table[slots[i]] = ((p + (target - p) * RATE[uses]) << 10) | Math.min(uses + 1, COUNT_LIMIT);
    }
    return bit;
  }

  /** The next whole number from 0 on: how many bits it has, then those below the highest one */
  uint(value, set, branch = 0) {
    const target = value + 1, size = 31 - Math.clz32(target);
    let bits = 0, out = 1;
    while (this.bit(bits < size ? 1 : 0, 2 + bits, set * 64 + bits)) if (++bits > 30) throw new Error('Damaged data.');
    for (let i = bits - 1; i >= 0; i--) {
      const depth = bits - 1 - i;
      out = out * 2 + this.bit((target >> i) & 1, branch + (depth < 3 ? 64 + bits * 8 + out : 512 + bits * 32 + i), set * 64 + 32 + Math.min(depth, 15));
    }
    return out - 1;
  }

  int(value, set) {
    if (!this.bit(value ? 1 : 0, 0, set * 64 + 63)) return 0;
    const negative = this.bit(value < 0 ? 1 : 0, 1, set * 64 + 62);
    const size = this.uint(Math.abs(value) - 1, set, negative * 2048) + 1;
    return negative ? -size : size;
  }
}

// ---- JSON -------------------------------------------------------------------------------------------------------------

const typeOf = (v) => (typeof v === 'number' ? 0 : Array.isArray(v) ? 1 : typeof v === 'string' ? 2 : v === null ? 4 : v === true ? 5 : v === false ? 6 : 3);

/**
 * Any JSON value. The numbers at each place of its structure ('.streets[].segs[][]') are whole numbers of 10^-digits,
 * told as the difference from another number: `layout` gives { place: [digits, which] }.
 */
export function json(coder, layout, value) {
  const places = new Map(); // what was last seen at each place
  const after = new Map(); // the number that followed others
  let last = 0; // number read

  function text(value, seed) {
    const bytes = value === undefined ? null : new TextEncoder().encode(value), out = [];
    let a = 0, b = 0, c = 0, word = seed;
    for (;;) {
      const next = bytes ? bytes[out.length] | 0 : 0, near = b * 256 + a;
      coder.context(seed, a, near, c * 65536 + near, hash(hash(c >> 8, c), near), word);
      let byte = 1;
      for (let k = 7; k >= 0; k--) byte = byte * 2 + coder.bit((next >> k) & 1, byte, out.length ? 35 : 34);
      byte &= 255;
      if (!byte) return new TextDecoder().decode(new Uint8Array(out));
      out.push(byte);
      c = (c << 8) | b;
      b = a;
      a = byte;
      word = hash(word, byte);
    }
  }

  function number(value, place, list, i, length, sibling) {
    const [digits, base] = place.layout, unit = 10 ** digits, odd = i & 1;
    const whole = (v) => (typeof v === 'number' ? Math.round(v * unit) : 0);
    const [p1, p2, p3, p4, p5, p6] = [1, 2, 3, 4, 5, 6].map((k) => whole(list[i - k]));
    const beside = typeof sibling?.[i] === 'number' ? whole(sibling[i]) : place.last;
    const from = [0, p1, i > 1 ? p2 : place.ends[odd], beside, i > 3 ? p4 : beside, place.last][base];
    const pair = hash(place.id, hash(p1, p2)), single = hash(77, last), seed = hash(place.id, base);
    coder.context(
      hash(seed, Math.min(i, 12)),
      hash(hash(seed, 2), hash(odd, magnitude(p2 - p4)) + magnitude(p1 - p3) * 64),
      hash(hash(seed, 3), hash(p2 - p4, odd)),
      hash(hash(seed, 4), hash(beside - from, Math.min(i, 12))),
      hash(hash(seed, 5), (after.get(pair) ?? 1e9) - from),
      hash(hash(seed, 6), (after.get(single) ?? 1e9) - from),
      hash(hash(seed, 7), hash(p1 - p3, odd)),
      hash(hash(seed, 8), hash(Math.min(length - i, 8) * 2 + (i < 4 ? 1 : 0), whole(list[odd]) - from))
    );
    const out = coder.int(value === undefined ? 0 : whole(value) - from, (place.id % 128) + 40) + from;
    place.last = place.ends[odd] = last = out;
    after.set(pair, out).set(single, out);
    return out / unit;
  }

  function any(value, path, list, i, length, sibling) {
    let place = places.get(path);
    if (!place) places.set(path, (place = { id: places.size, layout: layout[path] || [0, 0], last: 0, ends: [0, 0], size: 0, previous: undefined }));
    const { id } = place, slot = Math.min(i, 12);
    coder.context(hash(id, slot), hash(id, (i ? typeOf(list[i - 1]) : 9) + 100), hash(id, (i & 1) + 200));
    const wanted = value === undefined ? 0 : typeOf(value);
    let type = 1;
    for (let k = 2; k >= 0; k--) type = type * 2 + coder.bit((wanted >> k) & 1, type, 33);
    type &= 7;
    if (type === 0) return number(value, place, list, i, length, sibling);
    if (type === 2) return text(value, id);
    if (type > 3) return type === 4 ? null : type === 5;
    const { previous } = place, out = type === 1 ? [] : {};
    if (type === 1) {
      coder.context(hash(id, place.size), id, hash(id, hash(slot, length)));
      place.size = coder.uint(value?.length, 20);
      for (let k = 0; k < place.size; k++) out.push(any(value?.[k], path + '[]', out, k, place.size, previous));
    } else {
      const keys = value && Object.keys(value);
      let seed = hash(id, 3);
      for (let k = 0; ; k++) {
        const key = text(keys && (keys[k] ?? ''), seed);
        if (!key) break;
        seed = hash(seed, key.length * 31 + key.charCodeAt(0));
        out[key] = any(value?.[key], `${path}.${key}`, [], 0, 1, previous && [previous[key]]);
      }
    }
    place.previous = out;
    return out;
  }
  return any(value, '', [], 0, 1);
}

/** A JSON value with its layout before it */
export const readJSON = (coder) => json(coder, json(coder, {}));

// ---- Buildings ----------------------------------------------------------------------------------------------------------

/** The numbers met lately with each key */
class Lately {
  map = new Map();
  add(key, value) {
    let list = this.map.get(key);
    if (!list) this.map.set(key, (list = []));
    list.push(value);
    if (list.length > 24) list.shift();
  }
  /** How far the last one & the nearest other one are from `value` */
  around(key, value) {
    const list = this.map.get(key);
    if (!list) return [9999, 9999];
    let nearest = 9999;
    for (const v of list) if (v !== value && Math.abs(v - value) < Math.abs(nearest)) nearest = v - value;
    return [clamp(nearest, 600), clamp(list[list.length - 1] - value, 600)];
  }
}
const hashes = (...values) => values.reduce(hash, 0);

/** [[height, decade, [[outer ring, ...holes], ...]], ...], rings of [x, z] in whole numbers */
export function buildings(coder, value) {
  const atX = new Lately(), atZ = new Lately(), out = [];
  let ring = [[0, 0]], before = ring, box = [0, 0, 0, 0], height = 0, height2 = 0, decade = 0;

  function corner(point, points, i, count) {
    const start = points[0] ?? ring[0];
    const p1 = points[i - 1] ?? ring[0], p2 = points[i - 2] ?? p1, p3 = points[i - 3] ?? p2, p4 = points[i - 4] ?? p3;
    const left = Math.min(count - i, 5), shape = (Math.min(i, 8) * 8 + Math.min(count, 5)) * 8 + left;
    const width = box[1] - box[0], depth = box[3] - box[2];
    const a1 = p1[0] - p2[0], b1 = p1[1] - p2[1]; // the edge before
    let bends = 1; // which way the last edges went
    for (let k = Math.max(1, i - 5); k < i; k++) bends = bends * 4 + (points[k][0] === points[k - 1][0] ? 0 : points[k][1] === points[k - 1][1] ? 1 : 2);
    const out = [0, 0];
    for (let axis = 0; axis < 2; axis++) {
      const dx = axis ? out[0] - p1[0] : 9999, way = axis ? magnitude(dx) : 99;
      const [near, latest] = axis ? atX.around(out[0], p1[1]) : atZ.around(p1[1], p1[0]);
      if (i === 0) {
        const beside = axis ? clamp(out[0] - box[1], 40) : clamp(box[1] - p1[0], 500);
        coder.context(axis ? beside : 99, axis ? near : width, axis ? hash(near, beside) : hash(width, depth), dx,
          axis ? hash(way, depth) : beside, axis ? hash(dx, depth) : decade);
      } else {
        // Most corners finish a parallelogram, go back to the start's x or z, or meet a corner of a neighbour
        const parallel = p3[axis] - p2[axis], close = start[axis] - p1[axis];
        coder.context(
          hashes(shape, clamp(a1, 6), clamp(b1, 6), clamp(dx, 7)),
          hashes(parallel, left, way, magnitude(axis ? b1 : a1)),
          hashes(close, left, way),
          hashes(near, way, magnitude(axis ? b1 : a1)),
          hashes(magnitude(a1), magnitude(b1), way, magnitude(-parallel), magnitude(close)),
          hashes(near, latest, left === 1 ? close : parallel),
          hashes(bends, left, way),
          hashes(i === 1 ? width : i === 2 ? depth : 0, i === 1 ? depth : 0, Math.min(i, 8), way)
        );
      }
      const set = i ? (8 + axis) * 16 + Math.min(i, 3) * 4 + Math.min(left, 3) : 6 + axis;
      out[axis] = p1[axis] + coder.int(point ? point[axis] - p1[axis] : 0, set);
    }
    return out;
  }

  coder.context(0);
  const total = coder.uint(value?.length, 1);
  for (let n = 0; n < total; n++) {
    const wanted = value?.[n];
    coder.context(height, hash(height, height2), decade, hash(decade, height), -1);
    const h = coder.uint(wanted?.[0], 1);
    height2 = height;
    height = h;
    coder.context(decade, hash(decade, h), h, -1);
    decade = coder.uint(wanted?.[1], 2);
    coder.context(0);
    const polygons = Array(coder.uint(wanted?.[2].length, 3)), bounds = [1e9, -1e9, 1e9, -1e9];
    for (let p = 0; p < polygons.length; p++) {
      coder.context(0, h >> 3);
      const rings = polygons[p] = Array(coder.uint(wanted?.[2][p].length, 4));
      for (let r = 0; r < rings.length; r++) {
        const source = wanted?.[2][p][r], points = [];
        coder.context(ring.length, h >> 2, decade, hash(ring.length, before.length), -1);
        const count = coder.uint(source && source.length - 3, 5) + 3;
        for (let i = 0; i < count; i++) points.push(corner(source?.[i], points, i, count));
        for (const [x, z] of points) {
          atX.add(x, z);
          atZ.add(z, x);
          bounds[0] = Math.min(bounds[0], x);
          bounds[1] = Math.max(bounds[1], x);
          bounds[2] = Math.min(bounds[2], z);
          bounds[3] = Math.max(bounds[3], z);
        }
        before = ring;
        rings[r] = ring = points;
      }
    }
    box = bounds;
    out.push([h, decade, polygons]);
  }
  return out;
}

// ---- Trees --------------------------------------------------------------------------------------------------------------

/** Distinct points [x, z, ...] in whole numbers, in Morton order (z's bits before x's) from `origin` on, less than 2^16 from
 *  it: halves of halves of the city, each with how many of its points lie in its first half */
export function trees(coder, value, origin) {
  const at = (i, axis) => value[i * 2 + axis] - start[axis];
  coder.context(0);
  const start = [coder.int(origin?.[0], 6), coder.int(origin?.[1], 6)];
  const total = coder.uint(value && value.length / 2, 1), out = [];
  const seen = Array.from({ length: 9 }, () => new Map()); // how many points each square of 2^level has so far
  let counted = 0;

  // The points so far in the six squares nearest to the one to divide, and in four a bit farther
  const around = [[-1, 0, -1, 1, 0, -1, 1, -1], [-1, -1, -1, 2, 0, -2, 1, -2], [2, -1, -2, 0, -2, 1]];
  function neighbours(x, z, level, axis) {
    if (level > 8) return [0, 0, 0];
    for (; counted < out.length; counted += 2) {
      seen.forEach((map, l) => {
        const key = (out[counted] >> l) * 65536 + (out[counted + 1] >> l);
        map.set(key, (map.get(key) || 0) + 1);
      });
    }
    return around.map((list) => {
      let sum = 0;
      for (let i = 0; i < list.length; i += 2) {
        const a = (x >> level) + list[i + 1 - axis], b = (z >> level) + list[i + axis];
        sum = sum * 3 + Math.min(seen[level].get(a * 65536 + b) || 0, 2);
      }
      return sum;
    });
  }
  const offset = (x, z, level, back) => (out.length < back * 2 ? 99
    : clamp((out[out.length - back * 2] >> level) - (x >> level), 3) + clamp((out[out.length - back * 2 + 1] >> level) - (z >> level), 3) * 7);

  function divide(first, count, x, z, bits) {
    if (bits === 0) {
      if (count > 1) throw new Error('Points must differ.');
      out.push(x, z);
      return;
    }
    const axis = bits & 1 ? 0 : 1, level = ((bits + 1) >> 1) - 1;
    let wanted = 0;
    if (value) while (wanted < count && !((at(first + wanted, axis) >> level) & 1)) wanted++;
    const place = (axis ? z : x) >> level, size = Math.min(count, 12), seed = hash(bits, size);
    const [near, next, far] = neighbours(x, z, level, axis), last = offset(x, z, level, 1);
    coder.context(hash(hash(bits, place), size), hash(seed, hash(last, offset(x, z, level, 2)) | 1), hash(seed, last), hash(seed, near), hash(seed, next), hash(hash(seed, far), near));
    let low = 0, high = count, node = 1;
    while (low < high) {
      const middle = (low + high) >> 1, more = coder.bit(wanted > middle ? 1 : 0, count > 12 ? 0 : node, count > 1 ? 64 * 5 + bits : 64 * 4 + bits);
      if (more) low = middle + 1; else high = middle;
      node = node * 2 + more;
    }
    if (low) divide(first, low, x, z, bits - 1);
    if (count > low) divide(first + low, count - low, axis ? x : x + 2 ** level, axis ? z + 2 ** level : z, bits - 1);
  }
  if (total) divide(0, total, 0, 0, 32);
  return out.map((v, i) => v + start[i & 1]);
}

// ---- Terrain ------------------------------------------------------------------------------------------------------------

/** Points in the squares of grids of several sizes */
class Buckets {
  squares = new Map();
  constructor(sizes) { this.sizes = sizes; }
  key(size, x, z) { return (size * 4096 + z) * 4096 + x; }
  add(x, z, height) {
    for (const size of this.sizes) {
      const key = this.key(size, x >> size, z >> size), list = this.squares.get(key);
      if (list) list.push(x, z, height); else this.squares.set(key, [x, z, height]);
    }
  }
  count(size, x, z) { return (this.squares.get(this.key(size, x >> size, z >> size))?.length ?? 0) / 3; }
  /** The eight points nearest to (x, z), or fewer: [squared distance, dx, dz, height] */
  nearest(x, z) {
    let found = [];
    for (const size of this.sizes) {
      found = [];
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const list = this.squares.get(this.key(size, (x >> size) + i, (z >> size) + j)) ?? [];
        for (let k = 0; k < list.length; k += 3) {
          const dx = list[k] - x, dz = list[k + 1] - z;
          found.push([dx * dx + dz * dz, dx, dz, list[k + 2]]);
        }
      }
      if (found.length >= 6) break;
    }
    return found.sort((a, b) => a[0] - b[0]).slice(0, 8);
  }
}

/**
 * A terrain's vertices: the points of a grid that it uses, coarse grids before fine ones, then their heights, each told
 * from the plane through its neighbours. `frame` has the grid's columns & rows and the border's vertices [x, z, ...] in
 * units of its cells, whose height is `edge`; value[row * columns + column] is a height or undefined.
 */
function vertices(coder, { columns, rows, border, edge }, value) {
  const used = new Uint8Array(columns * rows), order = [], counts = new Buckets([2, 3, 4]), known = new Buckets([2, 3, 4, 5]);
  const has = (x, z) => (x >= 0 && x < columns && z >= 0 && z < rows ? used[z * columns + x] : 0);
  const near = [-1, 0, 0, -1, -1, -1, 1, -1, 1, 0, 0, 1, 1, 1, -1, 1];
  const far = [-2, 0, 0, -2, -2, -1, -1, -2, 1, -2, 2, -1, -2, -2, 2, -2, 2, 0, 0, 2];
  for (let step = 16, scale = 4; step; step >>= 1, scale--) {
    for (let z = 0; z < rows; z += step) for (let x = 0; x < columns; x += step) {
      const kind = ((x / step) & 1) + ((z / step) & 1) * 2;
      if (step < 16 && kind === 0) continue; // the coarser grid's
      let a = 0, b = 0, sum = 0;
      for (let i = 0; i < near.length; i += 2) if (has(x + near[i] * step, z + near[i + 1] * step)) { a |= 1 << (i / 2); sum++; }
      for (let i = 0; i < far.length; i += 2) if (has(x + far[i] * step, z + far[i + 1] * step)) { b |= 1 << (i / 2); sum++; }
      const seed = hash(kind, step), crowd = Math.min(counts.count(Math.max(2, Math.min(scale + 2, 4)), x, z), 12);
      coder.context(hash(seed, a), hash(hash(seed, a), b), hash(seed, sum + 1000), hash(seed, b + 5000), hash(hash(seed, a), (b & 15) - 99), hash(seed, crowd - 50), hash(hash(seed, a), crowd - 50));
      const i = z * columns + x;
      if (coder.bit(value?.[i] === undefined ? 0 : 1, 0, 180 * 64 + scale * 4 + kind)) {
        used[i] = 1;
        order.push(i);
        counts.add(x, z, 0);
      }
    }
  }
  for (let i = 0; i < border.length; i += 2) known.add(border[i], border[i + 1], edge);
  const out = [];
  let e1 = 0, e2 = 0; // the last two errors
  for (const i of order) {
    const x = i % columns, z = (i - x) / columns, points = known.nearest(x, z);
    let total = 0, mean = 0, low = Infinity, high = -Infinity;
    let n = 0, sx = 0, sz = 0, sh = 0, xx = 0, xz = 0, zz = 0, xh = 0, zh = 0;
    for (const [d, dx, dz, h] of points) {
      const w = 1 / (d * d + 0.1), v = 1 / (d + 0.5);
      total += w; mean += w * h;
      low = Math.min(low, h); high = Math.max(high, h);
      n += v; sx += v * dx; sz += v * dz; sh += v * h;
      xx += v * dx * dx; xz += v * dx * dz; zz += v * dz * dz; xh += v * dx * h; zh += v * dz * h;
    }
    mean = points.length ? Math.round(mean / total) : 0;
    let plane = mean;
    if (points.length > 3) {
      const mx = sx / n, mz = sz / n, mh = sh / n;
      const a = xx / n - mx * mx + 0.3, b = xz / n - mx * mz, c = zz / n - mz * mz + 0.3, d = xh / n - mx * mh, e = zh / n - mz * mh;
      const det = a * c - b * b;
      plane = mh - (d * c - e * b) / det * mx - (e * a - d * b) / det * mz;
      plane = Math.round(Math.max(low * 2 - high, Math.min(high * 2 - low, plane)));
    }
    const reach = points.length ? magnitude(points[0][0]) : 31, range = magnitude(points.length ? high - low : 0), seed = hash(range, reach);
    const nearest = (points[0]?.[3] ?? 0) - plane;
    coder.context(seed, hash(magnitude(e1), magnitude(e2)), hash(range, magnitude(plane - mean) + 99), hash(clamp(plane, 1000), 7777),
      hash(seed, magnitude(e1)), hash(clamp(nearest, 40), 8888), hash(reach, magnitude((mean - plane) >> 2) + 999));
    e2 = e1;
    e1 = coder.int(value ? value[i] - plane : 0, 170 + Math.min(reach, 6));
    known.add(x, z, plane + e1);
    out.push(x, z, plane + e1);
  }
  return out;
}

/**
 * The Delaunay triangulation of points: from each edge on to the point beyond it whose circle through the edge holds no
 * other. The file only tells which one where several lie on that circle, and which edges between points of the border end the
 * terrain. wanted: Map from edge a * count + b to its triangle's third vertex.
 */
function triangles(coder, xs, zs, border, wanted) {
  const count = xs.length, CELL = 160;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    minX = Math.min(minX, xs[i]);
    maxX = Math.max(maxX, xs[i]);
    minZ = Math.min(minZ, zs[i]);
    maxZ = Math.max(maxZ, zs[i]);
  }
  const columns = Math.floor((maxX - minX) / CELL) + 1, rows = Math.floor((maxZ - minZ) / CELL) + 1;
  const cells = Array.from({ length: columns * rows }, () => []);
  for (let i = 0; i < count; i++) cells[Math.floor((zs[i] - minZ) / CELL) * columns + Math.floor((xs[i] - minX) / CELL)].push(i);

  function beyond(a, b) {
    const ax = xs[a], az = zs[a], bx = xs[b], bz = zs[b], dx = bx - ax, dz = bz - az;
    let found = [], dot = 0, cross = 1; // the cotangent of the angle over the edge, dot / cross, is the smallest at the point to find
    let reach = Math.max(Math.abs(dx), Math.abs(dz)) / 2 + 1, x = (ax + bx) / 2, z = (az + bz) / 2;
    for (;;) {
      const x0 = Math.max(0, Math.floor((x - reach - minX) / CELL)), x1 = Math.min(columns - 1, Math.floor((x + reach - minX) / CELL));
      const z0 = Math.max(0, Math.floor((z - reach - minZ) / CELL)), z1 = Math.min(rows - 1, Math.floor((z + reach - minZ) / CELL));
      found = [];
      for (let j = z0; j <= z1; j++) for (let i = x0; i <= x1; i++) for (const p of cells[j * columns + i]) {
        const ux = ax - xs[p], uz = az - zs[p], vx = bx - xs[p], vz = bz - zs[p], c = uz * vx - ux * vz;
        if (c <= 0) continue;
        const d = ux * vx + uz * vz, order = found.length ? d * cross - dot * c : -1;
        if (order < 0) {
          found = [p];
          dot = d;
          cross = c;
        } else if (order === 0) found.push(p);
      }
      const all = x0 === 0 && z0 === 0 && x1 === columns - 1 && z1 === rows - 1;
      if (all) return found.sort((p, q) => p - q);
      if (!found.length) {
        reach = reach * 2 + CELL;
        continue;
      }
      // Done once the search covered the whole circle
      const cx = (ax + bx) / 2 + dz * dot / cross / 2, cz = (az + bz) / 2 - dx * dot / cross / 2;
      const radius = Math.sqrt((cx - ax) ** 2 + (cz - az) ** 2) + 1;
      const inside = (x0 === 0 || minX + x0 * CELL <= cx - radius) && (x1 === columns - 1 || minX + (x1 + 1) * CELL >= cx + radius)
        && (z0 === 0 || minZ + z0 * CELL <= cz - radius) && (z1 === rows - 1 || minZ + (z1 + 1) * CELL >= cz + radius);
      if (inside) return found.sort((p, q) => p - q);
      x = cx;
      z = cz;
      reach = radius;
    }
  }

  const done = new Set(), out = [];
  coder.context(1);
  const start = wanted ? wanted.keys().next().value : 0;
  const queue = [[coder.uint(Math.floor(start / count), 0), coder.uint(start % count, 0)]];
  while (queue.length) {
    const [a, b] = queue.pop();
    if (done.has(a * count + b)) continue;
    const third = wanted?.get(a * count + b);
    if (a >= border && b >= border) {
      coder.context(0);
      if (!coder.bit(third === undefined ? 0 : 1, 0, 1)) continue;
    }
    const choice = beyond(a, b).filter((p) => !done.has(b * count + p) && !done.has(p * count + a));
    let k = 0;
    for (; k < choice.length - 1; k++) {
      const p = choice[k], sides = (done.has(p * count + b) ? 2 : 0) + (done.has(a * count + p) ? 1 : 0), left = choice.length * 8 + k;
      const edge = hash(xs[b] - xs[a], zs[b] - zs[a]), side = hash(xs[p] - xs[a], zs[p] - zs[a]);
      coder.context(hash(left, sides), hash(edge, side), hash(hash(edge, side), hash(xs[a] & 63, zs[a] & 63)));
      if (coder.bit(p === third ? 1 : 0, 0, 2)) break;
    }
    const p = choice[k];
    if (p === undefined || (wanted && p !== third)) throw new Error('The terrain must be a Delaunay triangulation.');
    out.push(a, b, p);
    done.add(a * count + b).add(b * count + p).add(p * count + a);
    queue.push([b, a], [a, p], [p, b]);
  }
  return out;
}

/** The park: its survey, and its terrain's vertices [x, z, height, ...] & triangles. survey.terrain gives the grid. */
export function park(coder, value) {
  const survey = value ? json(coder, json(coder, {}, value.layout), value.survey) : readJSON(coder);
  const { x, z, cell, columns, rows, edge, border } = survey.terrain;
  const inCells = border.map((v, i) => (v - (i & 1 ? z : x)) / cell);
  const flat = vertices(coder, { columns, rows, edge, border: inCells }, value?.heights), points = [];
  for (let i = 0; i < flat.length; i += 3) points.push(flat[i] * cell + x, flat[i + 1] * cell + z, flat[i + 2]);
  const inner = points.length / 3;
  for (let i = 0; i < border.length; i += 2) points.push(border[i], border[i + 1], edge);
  const xs = points.filter((_, i) => i % 3 === 0), zs = points.filter((_, i) => i % 3 === 1);
  return { survey, points, index: triangles(coder, xs, zs, inner, value?.thirds(points)) };
}

// ---- Files --------------------------------------------------------------------------------------------------------------

export const KINDS = { json: 0, buildings: 1, trees: 2, park: 3 };

export function checksum(bytes) {
  let sum = 0;
  for (let i = 4; i < bytes.length; i++) sum = Math.imul(sum ^ bytes[i], 0x01000193) + i;
  return sum >>> 0;
}

/** What a .bin file of tools/pack.mjs holds: four bytes of checksum, one of its kind, then the coded values */
export function unpack(bytes) {
  if (bytes.length < 9 || new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) !== checksum(bytes)) throw new Error('Damaged data.');
  return [readJSON, buildings, trees, park][bytes[4]](new Reader(bytes.subarray(5)));
}

// js/city-data.js runs this file in workers. Text is the fastest way out of one: copying many small arrays takes longer.
if (typeof WorkerGlobalScope !== 'undefined') {
  globalThis.onmessage = ({ data }) => {
    let message;
    try {
      message = { text: JSON.stringify(unpack(data)) };
    } catch (error) {
      message = { error: error.message };
    }
    postMessage(message);
  };
}
