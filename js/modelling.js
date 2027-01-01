// A small modelling kit: smooth surfaces given by a function, cut along curves into panels, windows and
// lamps that can be sunk in, raised or taken out, and a builder that merges everything into one geometry whose vertices say
// what they are made of.

const { PI, abs, cos, hypot, max, min, sin, sqrt } = Math;
const clamp = (x, a, b) => max(a, min(b, x));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** Monotone cubic through [x, y] points (in either order), level beyond the ends */
function curve(points) {
  const p = [...points].sort((a, b) => a[0] - b[0]);
  const n = p.length;
  if (n === 1) return () => p[0][1];
  const d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d.push((p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i]);
  return (x) => {
    if (x <= p[0][0]) return p[0][1];
    if (x >= p[n - 1][0]) return p[n - 1][1];
    let i = 0;
    while (p[i + 1][0] < x) i++;
    const h = p[i + 1][0] - p[i][0], t = (x - p[i][0]) / h, t2 = t * t, t3 = t2 * t;
    return p[i][1] * (2 * t3 - 3 * t2 + 1) + m[i] * h * (t3 - 2 * t2 + t) + p[i + 1][1] * (3 * t2 - 2 * t3) + m[i + 1] * h * (t3 - t2);
  };
}

/** The greater of two distances, rounded where they meet: a fillet of radius r, a little fuller than a circle */
function blend(a, b, r) {
  if (a <= -r || b <= -r) return max(a, b);
  const u = (a + r) / r, v = (b + r) / r;
  return r * ((u * u * sqrt(max(u, 0)) + v * v * sqrt(max(v, 0))) ** 0.4 - 1);
}

// ---- Outlines: signed distance (negative inside) to closed shapes in a plane ------------------------------------------

/** A polygon [[x, y, corner radius], ...] with its corners rounded, as a dense polyline */
function rounded(points, radius = 0) {
  const out = [], n = points.length;
  for (let i = 0; i < n; i++) {
    const [px, py] = points[(i + n - 1) % n], [x, y, own] = points[i], [qx, qy] = points[(i + 1) % n];
    let ax = px - x, ay = py - y, bx = qx - x, by = qy - y;
    const la = hypot(ax, ay), lb = hypot(bx, by);
    ax /= la; ay /= la; bx /= lb; by /= lb;
    const half = Math.acos(clamp(ax * bx + ay * by, -1, 1)) / 2;
    const cut = min((own ?? radius) / Math.tan(half), la * 0.49, lb * 0.49);
    if (!(cut > 1e-4)) { out.push([x, y]); continue; }
    const steps = max(2, Math.ceil((PI - 2 * half) / 0.35));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps, s = 1 - t;
      out.push([x + ax * cut * s * s + bx * cut * t * t, y + ay * cut * s * s + by * cut * t * t]);
    }
  }
  return out;
}

function polygonDistance(points) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of points) { x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y); }
  const p = new Float64Array(points.flatMap(([x, y]) => [x, y])), n = p.length;
  return (x, y) => {
    const far = max(x0 - x, x - x1, y0 - y, y - y1);
    if (far > 0.12) return far;
    let d = Infinity, inside = false;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      const ax = p[j], ay = p[j + 1], bx = p[i], by = p[i + 1];
      const ex = bx - ax, ey = by - ay, wx = x - ax, wy = y - ay;
      const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey || 1), 0, 1);
      d = min(d, (wx - ex * t) ** 2 + (wy - ey * t) ** 2);
      if ((ay > y) !== (by > y) && x < (ex * (y - ay)) / ey + ax) inside = !inside;
    }
    return inside ? -sqrt(d) : sqrt(d);
  };
}

/** Distance to an open polyline */
function lineDistance(points) {
  return (x, y) => {
    let d = Infinity;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1], [bx, by] = points[i];
      const ex = bx - ax, ey = by - ay, wx = x - ax, wy = y - ay;
      const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey || 1), 0, 1);
      d = min(d, (wx - ex * t) ** 2 + (wy - ey * t) ** 2);
    }
    return sqrt(d);
  };
}

const shape = (points, radius) => polygonDistance(rounded(points, radius));

// ---- Surfaces: where a function of (x, y, z) is zero (negative inside), as a mesh of triangles to be cut up -----------

/** The unit normal of f at a point */
function gradient(f, x, y, z, out = [0, 0, 0]) {
  // four corners of a cube
  const e = 1e-3;
  const a = f(x + e, y + e, z + e), b = f(x - e, y - e, z + e), c = f(x + e, y - e, z - e), d = f(x - e, y + e, z - e);
  const gx = a - b + c - d, gy = a - b - c + d, gz = a + b - c - d;
  const l = hypot(gx, gy, gz) || 1;
  out[0] = gx / l; out[1] = gy / l; out[2] = gz / l;
  return out;
}

class Surface {
  constructor(f) {
    this.f = f;
    this.P = []; // positions, flat
    this.T = []; // triangles, flat
    this.R = []; // each triangle's region
    this.N = []; // normals, as they are asked for
  }

  /** The surface's normal at vertex k */
  normal(k) {
    return (this.N[k] ??= gradient(this.f, this.P[k * 3], this.P[k * 3 + 1], this.P[k * 3 + 2]));
  }

  copy() {
    const s = new Surface(this.f);
    s.P = this.P.slice(); s.T = this.T.slice(); s.R = this.R.slice(); s.N = this.N.slice();
    return s;
  }

  /** Where a ray from inside leaves the shape */
  hit(ox, oy, oz, dx, dy, dz) {
    const { f } = this;
    let a = 0, b = 4, fa = f(ox, oy, oz), fb = f(ox + dx * b, oy + dy * b, oz + dz * b);
    for (let k = 0; k < 40 && b - a > 1e-5; k++) {
      let t = k % 3 === 2 ? (a + b) / 2 : a + ((b - a) * -fa) / (fb - fa);
      if (!(t > a && t < b)) t = (a + b) / 2;
      const v = f(ox + dx * t, oy + dy * t, oz + dz * t);
      if (v < 0) { a = t; fa = v; } else { b = t; fb = v; }
      if (abs(v) < 1e-6) a = b = t;
    }
    return [ox + dx * b, oy + dy * b, oz + dz * b];
  }

  /** A sheet of nu x nv cells: the points where rays from `from(u, v)` along `along(u, v)` leave the shape */
  sheet(nu, nv, ray) {
    const { P, T, R } = this;
    const base = P.length / 3;
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i <= nu; i++) {
        const [ox, oy, oz, dx, dy, dz] = ray(i / nu, j / nv);
        P.push(...this.hit(ox, oy, oz, dx, dy, dz));
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
        // the shorter diagonal
        const len = (m, n) => hypot(P[m * 3] - P[n * 3], P[m * 3 + 1] - P[n * 3 + 1], P[m * 3 + 2] - P[n * 3 + 2]);
        const t = len(a, d) < len(b, c) ? [a, b, d, a, d, c] : [a, b, c, b, d, c];
        for (let k = 0; k < 6; k += 3) {
          if (len(t[k], t[k + 1]) < 1e-5 || len(t[k + 1], t[k + 2]) < 1e-5 || len(t[k], t[k + 2]) < 1e-5) continue;
          T.push(t[k], t[k + 1], t[k + 2]);
          R.push(0);
        }
      }
    }
    return this;
  }

  /** Makes one vertex of those at the same place, and turns every triangle to face outwards */
  weld() {
    const seen = new Map(), to = [], P = [];
    for (let i = 0; i < this.P.length; i += 3) {
      const key = `${Math.round(this.P[i] * 5e3)},${Math.round(this.P[i + 1] * 5e3)},${Math.round(this.P[i + 2] * 5e3)}`;
      let k = seen.get(key);
      if (k === undefined) { seen.set(key, (k = P.length / 3)); P.push(this.P[i], this.P[i + 1], this.P[i + 2]); }
      to.push(k);
    }
    const T = [], R = [], g = [0, 0, 0];
    for (let t = 0; t < this.T.length; t += 3) {
      const a = to[this.T[t]], b = to[this.T[t + 1]], c = to[this.T[t + 2]];
      if (a === b || b === c || a === c) continue;
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = [a, b, c].flatMap((k) => [P[k * 3], P[k * 3 + 1], P[k * 3 + 2]]);
      const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay), ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az), nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      gradient(this.f, (ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3, g);
      if (nx * g[0] + ny * g[1] + nz * g[2] >= 0) T.push(a, b, c); else T.push(a, c, b);
      R.push(this.R[t / 3]);
    }
    this.P = P; this.T = T; this.R = R; this.N = [];
    return this;
  }

  // The vertex in the middle (or at t) of an edge, put back on the surface
  split(cache, a, b, t = 0.5) {
    const key = a < b ? a * 1e6 + b : b * 1e6 + a;
    let v = cache.get(key);
    if (v === undefined) {
      const { P, f } = this;
      if (a > b) { [a, b] = [b, a]; t = 1 - t; }
      let x = lerp(P[a * 3], P[b * 3], t), y = lerp(P[a * 3 + 1], P[b * 3 + 1], t), z = lerp(P[a * 3 + 2], P[b * 3 + 2], t);
      for (let i = 0; i < 4; i++) {
        const d = clamp(f(x, y, z), -0.08, 0.08);
        if (abs(d) < 2e-4) break;
        const g = gradient(f, x, y, z, _g);
        if (x > 1e-6) x -= g[0] * d;
        y -= g[1] * d; z -= g[2] * d;
      }
      v = P.length / 3;
      P.push(x, y, z);
      cache.set(key, v);
    }
    return v;
  }

  /**
   * Splits edges longer than size(x, y, z) metres, or that bend by more than `bend` (radians) & are longer than `least`,
   * `rounds` times over
   */
  refine(size, rounds = 4, { bend = 0, least = 0.01 } = {}) {
    const flat = cos(bend);
    const limit = new Map();
    for (let r = 0; r < rounds; r++) {
      const { P, T, R } = this;
      const cache = new Map();
      const long = (a, b) => {
        const key = a < b ? a * 1e6 + b : b * 1e6 + a;
        let l = limit.get(key);
        if (l === undefined) {
          const d = hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
          l = d > size((P[a * 3] + P[b * 3]) / 2, (P[a * 3 + 1] + P[b * 3 + 1]) / 2, (P[a * 3 + 2] + P[b * 3 + 2]) / 2, d);
          if (!l && bend && d > least) {
            const m = this.normal(a), n = this.normal(b);
            l = m[0] * n[0] + m[1] * n[1] + m[2] * n[2] < flat;
          }
          limit.set(key, l);
        }
        return l;
      };
      const T2 = [], R2 = [];
      const put = (a, b, c, region) => { T2.push(a, b, c); R2.push(region); };
      let any = false;
      for (let t = 0; t < T.length; t += 3) {
        let a = T[t], b = T[t + 1], c = T[t + 2];
        const region = R[t / 3];
        let ab = long(a, b), bc = long(b, c), ca = long(c, a);
        const n = ab + bc + ca;
        if (!n) { put(a, b, c, region); continue; }
        any = true;
        while (!(n === 3 || (n === 1 && ab) || (n === 2 && !ca))) { [a, b, c] = [b, c, a]; [ab, bc, ca] = [bc, ca, ab]; }
        const m = this.split(cache, a, b);
        if (n === 1) { put(a, m, c, region); put(m, b, c, region); continue; }
        const k = this.split(cache, b, c);
        if (n === 2) { put(m, b, k, region); put(a, m, k, region); put(a, k, c, region); continue; }
        const l = this.split(cache, c, a);
        put(a, m, l, region); put(m, b, k, region); put(l, k, c, region); put(m, k, l, region);
      }
      this.T = T2; this.R = R2;
      if (!any) break;
    }
    return this;
  }

  /** Cuts the triangles of `within` (regions; all by default) along g = 0, and makes a region of what lies where g < 0 */
  cut(g, region, within = null) {
    const { P, T, R } = this;
    const cache = new Map(), value = [];
    const at = (k) => {
      let v = value[k];
      if (v === undefined) {
        v = g(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
        value[k] = v = abs(v) < 2e-4 ? 0 : v;
      }
      return v;
    };
    const cross = (a, b) => this.split(cache, a, b, at(a) / (at(a) - at(b)));
    const count = T.length;
    for (let t = 0; t < count; t += 3) {
      const own = R[t / 3];
      if (own === null || (within && !within.includes(own))) continue;
      let a = T[t], b = T[t + 1], c = T[t + 2], free = true;
      const va = at(a), vb = at(b), vc = at(c);
      if (va >= 0 && vb >= 0 && vc >= 0) continue;
      if (va <= 0 && vb <= 0 && vc <= 0) { R[t / 3] = region ?? own; continue; }
      // the first piece takes the triangle's place
      const put = (i, j, k, inside) => {
        if (free) { T[t] = i; T[t + 1] = j; T[t + 2] = k; R[t / 3] = inside ? region ?? own : own; free = false; }
        else { T.push(i, j, k); R.push(inside ? region ?? own : own); }
      };
      // turn it so that a is alone on its side, or on the line with b and c either side of it
      const s = (k) => Math.sign(at(k));
      while (!((s(a) === 0 && s(b) * s(c) < 0) || (s(a) !== 0 && s(b) !== s(a) && s(c) !== s(a)))) [a, b, c] = [b, c, a];
      if (s(a) === 0) {
        const m = cross(b, c);
        put(a, b, m, s(b) < 0); put(a, m, c, s(c) < 0);
      } else {
        const m = s(b) === 0 ? b : cross(a, b), n = s(c) === 0 ? c : cross(a, c);
        put(a, m, n, s(a) < 0);
        if (m !== b) put(m, b, n, s(a) > 0);
        if (n !== c) put(b, c, n, s(a) > 0);
      }
    }
    return this;
  }
}
const _g = [0, 0, 0];

// ---- Builder ----------------------------------------------------------------------------------------------------------

const srgb = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * What something is made of. `paint`: 1 takes the vehicle's own colour (times this one). `glow`: which lamp it is, see
 * GLOW, its strength in `power`. Colours are sRGB hex.
 */
function stuff(hex, rough, { metal = 0, paint = 0, glow = 0, power = 1 } = {}) {
  const c = [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255].map((v) => srgb(v / 255));
  return { tint: [...c, paint], finish: [rough, metal, glow / 15, power] };
}

/** What a lamp does. 0: nothing */
const GLOW = { HEAD: 1, RUN: 2, TURN: 3, TAIL: 4, BRAKE: 5, REVERSE: 6, SIGN: 7, RED: 8, BLUE: 9, DASH: 10, WHITE: 11, LIT: 12, SEAM: 13 };

class Builder {
  constructor() {
    this.position = []; this.normal = []; this.tint = []; this.finish = []; this.uv = []; this.index = [];
  }

  get triangles() { return this.index.length / 3; }

  vertex(x, y, z, nx, ny, nz, m, u = 0, v = 0) {
    this.position.push(x, y, z);
    this.normal.push(nx, ny, nz);
    const { tint: t, finish: f } = m;
    this.tint.push(t[0], t[1], t[2], t[3]);
    this.finish.push(f[0], f[1], f[2], f[3]);
    this.uv.push(u, v);
    return this.position.length / 3 - 1;
  }

  /** Mirrors everything from vertex & index `from` on to the other side (x -> -x) */
  mirror([v0, i0]) {
    const n = this.position.length / 3, i1 = this.index.length;
    for (let i = v0; i < n; i++) {
      this.position.push(-this.position[i * 3], this.position[i * 3 + 1], this.position[i * 3 + 2]);
      this.normal.push(-this.normal[i * 3], this.normal[i * 3 + 1], this.normal[i * 3 + 2]);
      for (let k = 0; k < 4; k++) { this.tint.push(this.tint[i * 4 + k]); this.finish.push(this.finish[i * 4 + k]); }
      this.uv.push(this.uv[i * 2], this.uv[i * 2 + 1]);
    }
    for (let i = i0; i < i1; i += 3) {
      const [a, b, c] = [this.index[i], this.index[i + 1], this.index[i + 2]].map((k) => (k >= v0 ? k - v0 + n : k));
      this.index.push(a, c, b);
    }
  }

  /** Turns what was added since a mark over to the other side (x -> -x) */
  turnOver([v0, i0]) {
    for (let i = v0; i < this.position.length / 3; i++) { this.position[i * 3] *= -1; this.normal[i * 3] *= -1; }
    for (let i = i0; i < this.index.length; i += 3) [this.index[i], this.index[i + 1]] = [this.index[i + 1], this.index[i]];
  }

  mark() { return [this.position.length / 3, this.index.length]; }

  /** Moves everything added since a mark */
  move([v0], fn) {
    const p = [0, 0, 0], q = [0, 0, 0];
    for (let i = v0; i < this.position.length / 3; i++) {
      for (let k = 0; k < 3; k++) { p[k] = this.position[i * 3 + k]; q[k] = this.normal[i * 3 + k]; }
      const [a, b] = fn(p, q);
      const l = hypot(...b) || 1;
      for (let k = 0; k < 3; k++) { this.position[i * 3 + k] = a[k]; this.normal[i * 3 + k] = b[k] / l; }
    }
  }

  /**
   * Adds the regions of a cut-up surface. `regions`: per region name null (left out) or { m, sink, wall, wallDepth, inside }:
   * its stuff, how far it lies below the surface, the stuff of the walls down to it from its neighbours (its own by
   * default), and, for openings (`open`), only those walls. m may be a function of (x, y, z, normal).
   */
  surface(s, regions, { inside = false } = {}) {
    const { P, T, R } = s;
    const from = this.mark(), side = inside ? -1 : 1;
    const normalOf = (k) => s.normal(k);
    const made = new Map();
    const put = (k, name, r) => {
      let ids = made.get(name);
      if (!ids) made.set(name, (ids = new Map()));
      let id = ids.get(k);
      if (id === undefined) {
        const n = normalOf(k), d = r.sink ? (typeof r.sink === 'function' ? r.sink(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]) : r.sink) : 0;
        const x = P[k * 3], y = P[k * 3 + 1], z = P[k * 3 + 2];
        const m = typeof r.m === 'function' ? r.m(x, y, z, n) : r.m;
        ids.set(k, (id = this.vertex(x - n[0] * d, y - n[1] * d, z - n[2] * d, n[0] * side, n[1] * side, n[2] * side, m)));
      }
      return id;
    };
    const depth = (name, k) => {
      const r = regions[name];
      if (!r) return 0;
      return r.open || !r.sink ? r.open || 0 : typeof r.sink === 'function' ? r.sink(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]) : r.sink;
    };
    // Which vertices lie between two regions: only edges between two of those can have a wall
    const first = [], between = [];
    for (let t = 0; t < T.length; t++) {
      const k = T[t], name = R[(t / 3) | 0];
      if (first[k] === undefined) first[k] = name; else if (first[k] !== name) between[k] = true;
    }
    const edges = new Map();
    for (let t = 0; t < T.length; t += 3) {
      const name = R[t / 3], r = regions[name];
      if (r && !r.open) this.index.push(put(T[t], name, r), put(T[t + 1], name, r), put(T[t + 2], name, r));
      for (let e = 0; e < 3; e++) {
        const a = T[t + e], b = T[t + ((e + 1) % 3)];
        if (!between[a] || !between[b]) continue;
        const key = a < b ? a * 1e6 + b : b * 1e6 + a;
        const other = edges.get(key);
        if (other === undefined) edges.set(key, [name, a, b]);
        else if (other[0] !== name) this.wall(s, regions, other, [name, a, b], normalOf, depth);
      }
    }
    if (inside) for (let i = from[1]; i < this.index.length; i += 3) [this.index[i], this.index[i + 1]] = [this.index[i + 1], this.index[i]];
  }

  // The step between two regions that lie at different depths, along their common edge
  wall({ P }, regions, one, two, normalOf, depth) {
    // (a -> b runs the way round of the triangle on the higher side)
    const higher = depth(one[0], one[1]) <= depth(two[0], one[1]) ? one : two;
    const lower = higher === one ? two : one;
    const [hi, a, b] = higher, r = regions[lower[0]];
    if (!r || (!r.sink && !r.open) || r.noWall) return;
    const m = r.wall ?? r.m;
    const at = (k) => [P[k * 3], P[k * 3 + 1], P[k * 3 + 2]];
    const A = at(a), B = at(b), na = normalOf(a), nb = normalOf(b);
    // faces the lower side: along the surface, away from the higher triangle
    const e = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
    const n = [e[1] * na[2] - e[2] * na[1], e[2] * na[0] - e[0] * na[2], e[0] * na[1] - e[1] * na[0]];
    const l = hypot(...n) || 1;
    for (let k = 0; k < 3; k++) n[k] /= l;
    const v = (p, q, d) => this.vertex(p[0] - q[0] * d, p[1] - q[1] * d, p[2] - q[2] * d, ...n, typeof m === 'function' ? m(p[0], p[1], p[2], q) : m);
    const i = v(A, na, depth(hi, a)), j = v(B, nb, depth(hi, b)), k = v(B, nb, depth(lower[0], b)), q = v(A, na, depth(lower[0], a));
    this.index.push(j, i, q, j, q, k);
  }

  /** A grid of points[row][column] = [x, y, z], smooth unless `angle` (degrees) says where it creases along its rows & columns */
  grid(points, m, { closeU = false, closeV = false, flip = false, flat = false, uv = null } = {}) {
    const nv = points.length, nu = points[0].length;
    if (flat) {
      for (let j = 0; j < nv - (closeV ? 0 : 1); j++) {
        for (let i = 0; i < nu - (closeU ? 0 : 1); i++) {
          const a = points[j][i], b = points[j][(i + 1) % nu], c = points[(j + 1) % nv][(i + 1) % nu], d = points[(j + 1) % nv][i];
          this.quad(flip ? [d, c, b, a] : [a, b, c, d], m);
        }
      }
      return this;
    }
    const ids = [];
    for (let j = 0; j < nv; j++) {
      const row = [];
      for (let i = 0; i < nu; i++) {
        const [l, r] = closeU ? [points[j][(i + nu - 1) % nu], points[j][(i + 1) % nu]] : [points[j][max(i - 1, 0)], points[j][min(i + 1, nu - 1)]];
        const [d, u] = closeV ? [points[(j + nv - 1) % nv][i], points[(j + 1) % nv][i]] : [points[max(j - 1, 0)][i], points[min(j + 1, nv - 1)][i]];
        let ax = r[0] - l[0], ay = r[1] - l[1], az = r[2] - l[2], bx = u[0] - d[0], by = u[1] - d[1], bz = u[2] - d[2];
        if (hypot(ax, ay, az) < 1e-7) { // a pole: the ring next to it says how it lies
          const ring = points[j === 0 ? 1 : nv - 2], h = nu >> 1;
          const s = ring[(i + (nu >> 2)) % nu], o = ring[(i + h + (nu >> 2)) % nu];
          ax = s[0] - o[0]; ay = s[1] - o[1]; az = s[2] - o[2];
        }
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const len = (hypot(nx, ny, nz) || 1) * (flip ? -1 : 1);
        nx /= len; ny /= len; nz /= len;
        const p = points[j][i];
        const st = uv ? uv(i / (nu - 1), j / (nv - 1)) : [0, 0];
        row.push(this.vertex(p[0], p[1], p[2], nx, ny, nz, typeof m === 'function' ? m(p, j, i) : m, st[0], st[1]));
      }
      ids.push(row);
    }
    for (let j = 0; j < nv - (closeV ? 0 : 1); j++) {
      for (let i = 0; i < nu - (closeU ? 0 : 1); i++) {
        const a = ids[j][i], b = ids[j][(i + 1) % nu], c = ids[(j + 1) % nv][(i + 1) % nu], d = ids[(j + 1) % nv][i];
        if (flip) this.index.push(a, c, b, a, d, c); else this.index.push(a, b, c, a, c, d);
      }
    }
    return this;
  }

  /** Four corners, counter-clockwise from outside */
  quad([a, b, c, d], m, uvs = null) {
    let nx = (b[1] - a[1]) * (d[2] - a[2]) - (b[2] - a[2]) * (d[1] - a[1]), ny = (b[2] - a[2]) * (d[0] - a[0]) - (b[0] - a[0]) * (d[2] - a[2]), nz = (b[0] - a[0]) * (d[1] - a[1]) - (b[1] - a[1]) * (d[0] - a[0]);
    const l = hypot(nx, ny, nz);
    if (l < 1e-12) return this;
    nx /= l; ny /= l; nz /= l;
    const [i, j, k, q] = [a, b, c, d].map((p, n) => this.vertex(p[0], p[1], p[2], nx, ny, nz, m, uvs ? uvs[n][0] : 0, uvs ? uvs[n][1] : 0));
    this.index.push(i, j, k, i, k, q);
    return this;
  }

  /** A box with rounded edges: centre, half sizes, radius */
  box([cx, cy, cz], [hx, hy, hz], m, r = 0, steps = 1) {
    if (r <= 0) {
      const p = (x, y, z) => [cx + x * hx, cy + y * hy, cz + z * hz];
      this.quad([p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1)], m);
      this.quad([p(1, -1, -1), p(-1, -1, -1), p(-1, 1, -1), p(1, 1, -1)], m);
      this.quad([p(1, -1, 1), p(1, -1, -1), p(1, 1, -1), p(1, 1, 1)], m);
      this.quad([p(-1, -1, -1), p(-1, -1, 1), p(-1, 1, 1), p(-1, 1, -1)], m);
      this.quad([p(-1, 1, 1), p(1, 1, 1), p(1, 1, -1), p(-1, 1, -1)], m);
      this.quad([p(-1, -1, -1), p(1, -1, -1), p(1, -1, 1), p(-1, -1, 1)], m);
      return this;
    }
    r = min(r, hx, hy, hz);
    // rings of a rounded rectangle in xy, one after the other along z
    const n = steps + 1, rows = [];
    const ring = (inset, z) => {
      const pts = [], q = max(r - inset, 1e-5);
      for (const [sx, sy, a0] of [[1, 1, 0], [-1, 1, PI / 2], [-1, -1, PI], [1, -1, PI * 1.5]]) {
        for (let k = 0; k <= n; k++) { const a = a0 + (k / n) * (PI / 2); pts.push([cx + sx * (hx - r) + cos(a) * q, cy + sy * (hy - r) + sin(a) * q, cz + z]); }
      }
      return pts;
    };
    rows.push(ring(r, -hz));
    for (let k = 0; k <= steps; k++) { const a = (k / max(steps, 1)) * (PI / 2); rows.push(ring(r * (1 - sin(a)), -hz + r * (1 - cos(a)))); }
    for (let k = steps; k >= 0; k--) { const a = (k / max(steps, 1)) * (PI / 2); rows.push(ring(r * (1 - sin(a)), hz - r * (1 - cos(a)))); }
    rows.push(ring(r, hz));
    const start = this.mark();
    this.grid(rows.slice(1, -1), m, { closeU: true });
    // the flat ends
    for (const [row, s] of [[rows[1], -1], [rows[rows.length - 2], 1]]) {
      const c = this.vertex(cx, cy, cz + s * hz, 0, 0, s, m), ids = row.map((p) => this.vertex(p[0], p[1], p[2], 0, 0, s, m));
      for (let i = 0; i < ids.length; i++) { const a = ids[i], b = ids[(i + 1) % ids.length]; this.index.push(c, ...(s > 0 ? [a, b] : [b, a])); }
    }
    return start && this;
  }

  /** A profile [[radius, along], ...] turned about an axis through `at`: 'x', 'y' or 'z'. Outwards along +axis, then back, is outside */
  lathe(profile, segments, m, { at = [0, 0, 0], axis = 'x', flip = false, from = 0, arc = PI * 2 } = {}) {
    const whole = arc > PI * 2 - 1e-6;
    const rows = profile.map(([r, h]) => Array.from({ length: whole ? segments : segments + 1 }, (_, i) => {
      const a = from + (i / segments) * arc, c = cos(a) * r, s = sin(a) * r;
      const p = axis === 'x' ? [h, s, c] : axis === 'y' ? [c, h, s] : [s, c, h];
      return [p[0] + at[0], p[1] + at[1], p[2] + at[2]];
    }));
    return this.grid(rows, m, { closeU: whole, flip });
  }

  /** A tube of a (round or [half-width, half-height]) section along points; `up` is the way its height goes */
  tube(points, radius, segments, m, { up = [0, 1, 0], caps = true, close = false } = {}) {
    const n = points.length;
    const rows = points.map((p, i) => {
      const a = points[close ? (i + n - 1) % n : max(i - 1, 0)], b = points[close ? (i + 1) % n : min(i + 1, n - 1)];
      let t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const l = hypot(...t) || 1;
      t = t.map((v) => v / l);
      let s = [t[1] * up[2] - t[2] * up[1], t[2] * up[0] - t[0] * up[2], t[0] * up[1] - t[1] * up[0]];
      const ls = hypot(...s);
      s = ls < 1e-5 ? [1, 0, 0] : s.map((v) => v / ls);
      const u = [s[1] * t[2] - s[2] * t[1], s[2] * t[0] - s[0] * t[2], s[0] * t[1] - s[1] * t[0]];
      const r = typeof radius === 'function' ? radius(i / (n - 1)) : radius;
      const [rs, ru] = Array.isArray(r) ? r : [r, r];
      return Array.from({ length: segments }, (_, k) => {
        const g = (k / segments) * PI * 2 + (segments === 4 ? PI / 4 : 0), q = segments === 4 ? Math.SQRT2 : 1;
        return [0, 1, 2].map((e) => p[e] + s[e] * cos(g) * rs * q + u[e] * sin(g) * ru * q);
      });
    });
    this.grid(rows, m, { closeU: true, closeV: close, flat: segments === 4, flip: true });
    if (caps && !close) {
      for (const end of [0, n - 1]) {
        const p = points[end], q = points[end ? n - 2 : 1], d = [p[0] - q[0], p[1] - q[1], p[2] - q[2]], l = hypot(...d) || 1;
        const nn = d.map((v) => v / l), c = this.vertex(...p, ...nn, m), ids = rows[end].map((w) => this.vertex(...w, ...nn, m));
        for (let i = 0; i < segments; i++) this.index.push(c, ...(end ? [ids[(i + 1) % segments], ids[i]] : [ids[i], ids[(i + 1) % segments]]));
      }
    }
    return this;
  }
}

// ---- Bodies: distances that melt together ------------------------------------------------------------------------------

/** The lesser of two distances, melting into each other within k */
const melt = (a, b, k) => { const h = max(k - abs(a - b), 0) / k; return min(a, b) - h * h * k * 0.25; };

/** Distance to a stick from a to b with round ends, ra thick at one & rb at the other */
function stick(x, y, z, ax, ay, az, bx, by, bz, ra, rb) {
  const ux = bx - ax, uy = by - ay, uz = bz - az, px = x - ax, py = y - ay, pz = z - az;
  const t = clamp((px * ux + py * uy + pz * uz) / (ux * ux + uy * uy + uz * uz), 0, 1);
  const dx = px - ux * t, dy = py - uy * t, dz = pz - uz * t;
  return sqrt(dx * dx + dy * dy + dz * dz) - ra - (rb - ra) * t;
}

export { PI, clamp, lerp, ease, curve, melt, stick, blend, rounded, shape, polygonDistance, lineDistance, gradient, Surface, Builder, stuff, GLOW };
