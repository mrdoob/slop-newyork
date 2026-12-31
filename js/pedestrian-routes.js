import { CROSSWALK } from './road-network.js';

// The ways people walk: along the sidewalk around each block (a line down its clear width, which is measured to either
// side of it, so people can spread across all of it), over the crosswalks between them, and by the shortest way from
// one place to another. Everything is laid out the first time somebody needs it.
const STEP = 1.5; // m between a way's points
const REACH = 5; // m measured to either side of a way at most
const DEPTH = 14; // m from the curb searched for the sidewalk's clear width
const CURB = 2; // m of sidewalk at either end of a crosswalk's track
const WAIT_COST = 12; // m of walking a crossing is worth avoiding...
const RED_COST = 30; // ... and more when it's red just now

// Laying out a big park's ways takes a while, so that is done by generators, which stop every so often to let others go on
function finish(work) {
  for (;;) {
    const { done, value } = work.next();
    if (done) return value;
  }
}

function createPedestrianRoutes(nodes, map, blockAt) {
  /** A line to walk, resampled every STEP m or so: points, their distance along it, and the room to its left & right */
  function* measure(points, { block = null, closed = false } = {}) {
    if (closed) points = [...points, points[0]];
    let len = 0;
    const at = [0];
    for (let i = 1; i < points.length; i++) at.push(len += Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
    const n = Math.max(1, Math.round(len / STEP)), step = len / n;
    const x = new Float32Array(n + 1), z = new Float32Array(n + 1), left = new Float32Array(n + 1), right = new Float32Array(n + 1);
    for (let i = 0, k = 1; i <= n; i++) {
      const s = i * step;
      while (k < points.length - 1 && at[k] < s) k++;
      const t = Math.min(1, (s - at[k - 1]) / (at[k] - at[k - 1] || 1));
      x[i] = points[k - 1].x + (points[k].x - points[k - 1].x) * t;
      z[i] = points[k - 1].z + (points[k].z - points[k - 1].z) * t;
    }
    const way = { block, closed, len, n, step, x, z, left, right, ports: [], y: NaN };
    const l = new Float32Array(n + 1), r = new Float32Array(n + 1);
    for (let i = 0; i <= n; i++) {
      if (i % 64 === 63) yield;
      const a = closed ? (i + n - 1) % n : Math.max(0, i - 1), b = closed ? (i + 1) % n : Math.min(n, i + 1);
      const dx = x[b] - x[a], dz = z[b] - z[a], d = Math.hypot(dx, dz) || 1;
      l[i] = map.reach(x[i], z[i], dz / d, -dx / d, REACH);
      r[i] = map.reach(x[i], z[i], -dz / d, dx / d, REACH);
    }
    // the least room around each point: whatever narrows the sidewalk is kept clear of in good time
    for (let i = 0; i <= n; i++) {
      left[i] = right[i] = Infinity;
      for (let k = i - 1; k <= i + 1; k++) {
        const j = closed ? (k + n) % n : Math.max(0, Math.min(n, k));
        left[i] = Math.min(left[i], l[j]);
        right[i] = Math.min(right[i], r[j]);
      }
    }
    return way;
  }

  const makeWay = (points, options) => finish(measure(points, options));

  /** The place s m along a way: x, z, the way's direction there (ux, uz) and the room to its left & right */
  function at(way, s, out) {
    s = way.closed ? ((s % way.len) + way.len) % way.len : Math.max(0, Math.min(way.len, s));
    const f = s / way.step, i = Math.min(way.n - 1, Math.floor(f)), t = f - i;
    const dx = way.x[i + 1] - way.x[i], dz = way.z[i + 1] - way.z[i], d = Math.hypot(dx, dz) || 1;
    out.x = way.x[i] + dx * t;
    out.z = way.z[i] + dz * t;
    out.ux = dx / d;
    out.uz = dz / d;
    out.left = way.left[i] + (way.left[i + 1] - way.left[i]) * t;
    out.right = way.right[i] + (way.right[i + 1] - way.right[i]) * t;
    return out;
  }

  /** Where along a way the point nearest (x, z) is, and how far off it lies */
  function nearest(way, x, z) {
    let best = 0, bestSq = Infinity;
    for (let i = 0; i < way.n; i++) {
      const dx = way.x[i + 1] - way.x[i], dz = way.z[i + 1] - way.z[i];
      const t = Math.max(0, Math.min(1, ((x - way.x[i]) * dx + (z - way.z[i]) * dz) / (dx * dx + dz * dz || 1)));
      const ex = way.x[i] + dx * t - x, ez = way.z[i] + dz * t - z, sq = ex * ex + ez * ez;
      if (sq < bestSq) { bestSq = sq; best = (i + t) * way.step; }
    }
    return { s: best, distance: Math.sqrt(bestSq) };
  }

  // ---- Around the blocks ----
  // Is any side of the block less than d m from (x, z)?
  function borderWithin(poly, x, z, d) {
    for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) {
      const a = poly[k], b = poly[i], dx = b.x - a.x, dz = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
      const ex = x - a.x - dx * t, ez = z - a.z - dz * t;
      if (ex * ex + ez * ez < d * d) return true;
    }
    return false;
  }

  // The middle of the sidewalk's clear width every metre or so around the block (its buildings are on the way's right)
  function* middles(block) {
    let area = 0;
    const poly = block.poly;
    for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) area += poly[k].x * poly[i].z - poly[i].x * poly[k].z;
    const ring = area > 0 ? poly : [...poly].reverse();
    const samples = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], len = Math.hypot(b.x - a.x, b.z - a.z);
      if (len < 0.05) continue;
      const ux = (b.x - a.x) / len, uz = (b.z - a.z) / len, count = Math.max(1, Math.round(len));
      for (let k = 0; k < count; k++) {
        if (samples.length % 32 === 31) yield;
        const s = ((k + 0.5) / count) * len, x = a.x + ux * s, z = a.z + uz * s;
        let best = 0, middle = NaN;
        for (let d = 0.4, start = -1; d <= DEPTH + 0.4; d += 0.4) {
          const open = d <= DEPTH && map.free(x - uz * d, z + ux * d);
          if (open && start < 0) start = d;
          if (open || start < 0) continue;
          const width = Math.min(d - 0.4 - start, 6);
          if (width > best + (start > 4 ? 1.5 : 0)) { best = width; middle = start + width / 2; }
          start = -1;
        }
        samples.push({ x, z, nx: -uz, nz: ux, middle });
      }
    }
    const n = samples.length, points = [];
    for (let i = 0; i < n; i++) {
      if (i % 32 === 31) yield;
      const s = samples[i];
      if (!(s.middle > 0)) { points.push(null); continue; }
      let sum = 0, weight = 0;
      for (let k = -4; k <= 4; k++) {
        const m = samples[(i + k + n) % n].middle;
        if (m > 0 && Math.abs(m - s.middle) < 1.5) { sum += m; weight++; }
      }
      const d = sum / weight, x = s.x + s.nx * d, z = s.z + s.nz * d;
      // (past a corner the line folds back over itself: nearer the next side of the block than its own)
      if (d > 0.4 && borderWithin(poly, x, z, d - 0.4)) continue;
      points.push(map.free(x, z) ? { x, z } : map.free(s.x + s.nx * s.middle, s.z + s.nz * s.middle) ? { x: s.x + s.nx * s.middle, z: s.z + s.nz * s.middle } : null);
    }
    return points;
  }

  // Cuts the corners off a line that goes out of its way within a few metres (round both sides of something)
  function* unloop(points) {
    const out = [];
    for (let i = 0; i < points.length; i++) {
      if (out.push(points[i]) % 64 === 0) yield;
      let len = 0, next = i;
      for (let j = i + 1; j < points.length && len < 30; j++) {
        const lx = points[j].x - points[j - 1].x, lz = points[j].z - points[j - 1].z;
        len += Math.sqrt(lx * lx + lz * lz);
        const dx = points[j].x - points[i].x, dz = points[j].z - points[i].z;
        if (len > 3 && dx * dx + dz * dz < len * len * 0.3 && map.clear(points[i].x, points[i].z, points[j].x, points[j].z)) next = j - 1;
      }
      i = next;
    }
    return out;
  }

  const ways = new Map(); // block -> the ways around it (one, all the way round, unless something closes the sidewalk)
  const begun = new Map(); // block -> its ways being laid out
  function around(block) {
    while (!layOut(block, Infinity));
    return ways.get(block);
  }
  /** Goes on laying out the ways around a block until `time` (performance.now()): are they ready? */
  function layOut(block, time) {
    if (ways.has(block)) return true;
    let work = begun.get(block);
    if (!work) begun.set(block, (work = trace(block)));
    do {
      const { done, value } = work.next();
      if (!done) continue;
      begun.delete(block);
      ways.set(block, value);
      return true;
    } while (performance.now() < time);
    return false;
  }
  function* trace(block) {
    const list = [];
    if (block.median) return list;
    const points = (yield* middles(block)).filter(Boolean);
    if (points.length < 4) return list;
    // join them up, round whatever stands in between
    const runs = [];
    let run = [points[0]];
    for (let i = 1; i <= points.length; i++) {
      if (i % 32 === 31) yield;
      const a = points[i - 1], b = points[i % points.length];
      const gap = Math.hypot(b.x - a.x, b.z - a.z);
      const join = gap < 0.01 ? [a, b] : gap < 45 ? map.path(a.x, a.z, b.x, b.z) : null;
      if (join) {
        for (let k = 1; k < join.length; k++) run.push(join[k]);
      } else {
        runs.push(run);
        run = [b];
      }
    }
    const closed = !runs.length;
    if (closed) {
      run.pop(); // (its first point again)
      runs.push(run);
    } else {
      runs[0] = [...run, ...runs[0].slice(1)]; // the last run leads into the first
    }
    for (const r of runs) {
      const line = map.tighten(yield* unloop(closed ? [...r, r[0]] : r), 0.45);
      if (closed) line.pop();
      let len = 0;
      for (let i = 1; i < line.length; i++) len += Math.hypot(line[i].x - line[i - 1].x, line[i].z - line[i - 1].z);
      if (len < 12) continue;
      const way = yield* measure(line, { block, closed });
      list.push(way);
    }
    if (list.length) attach(block, list);
    return list;
  }

  // ---- Crosswalks: where road-paint.js paints them, at every junction that isn't just a bend ----
  const junctions = new Map(); // 64 m cells -> nodes
  const cellOf = (x, z) => Math.floor(x / 64) * 100000 + Math.floor(z / 64);
  for (const n of nodes) {
    if (n.shape || !n.road) continue;
    const k = cellOf(n.x, n.z);
    if (!junctions.has(k)) junctions.set(k, []);
    junctions.get(k).push(n);
  }

  const crosswalks = new Map();
  function across(n) {
    let list = crosswalks.get(n);
    if (list) return list;
    crosswalks.set(n, (list = []));
    for (let side = 0; side < n.road.length; side++) {
      const e = n.road[side];
      if (!e) continue;
      const s = e.from === n ? -CROSSWALK / 2 : e.len + CROSSWALK / 2;
      const cx = e.sx + e.dx * s, cz = e.sz + e.dz * s, ux = e.clx, uz = e.clz;
      // out from the middle of the road to the curbs either way (none over a median)
      const curbs = [-1, 1].map((sign) => {
        for (let d = 0; d < e.half + 7; d += d < e.half - 1.5 ? 0.7 : 0.1) {
          const b = blockAt(cx + ux * sign * d, cz + uz * sign * d);
          if (b) return b.median || d < e.half - 1.5 ? null : { d, block: b };
        }
        return null;
      });
      if (!curbs[0] || !curbs[1] || curbs[0].block === curbs[1].block) continue;
      const len = curbs[0].d + curbs[1].d + CURB * 2;
      list.push({
        node: n, side, len, ux, uz, ax: cx - ux * (curbs[0].d + CURB), az: cz - uz * (curbs[0].d + CURB),
        group: n.arms?.find((a) => a.side === side)?.group ?? (side >= 2 ? 0 : 1),
        blocks: [curbs[0].block, curbs[1].block], ends: [null, null], width: CROSSWALK - 0.4
      });
    }
    return list;
  }

  // Joins the crosswalks reaching a block to its ways: ports { way, s, crossing, end }
  function attach(block, list) {
    for (let ix = Math.floor((block.minX - 30) / 64); ix <= Math.floor((block.maxX + 30) / 64); ix++) {
      for (let iz = Math.floor((block.minZ - 30) / 64); iz <= Math.floor((block.maxZ + 30) / 64); iz++) {
        for (const n of junctions.get(ix * 100000 + iz) || []) {
          for (const c of across(n)) {
            for (const end of [0, 1]) {
              if (c.blocks[end] !== block) continue;
              const t = end ? c.len - CURB + 0.6 : CURB - 0.6;
              const x = c.ax + c.ux * t, z = c.az + c.uz * t;
              let best = null;
              for (const way of list) {
                const near = nearest(way, x, z);
                if (near.distance < 12 && (!best || near.distance < best.distance)) best = { way, ...near };
              }
              if (!best) continue;
              const port = { way: best.way, s: best.s, crossing: c, end };
              c.ends[end] = port;
              best.way.ports.push(port);
            }
          }
        }
      }
    }
  }

  // ---- From one place to another ----
  // Signed distance along a way from s0 to s1, the shorter way round
  function span(way, s0, s1) {
    let d = s1 - s0;
    if (way.closed) {
      d = ((d % way.len) + way.len) % way.len;
      if (d > way.len / 2) d -= way.len;
    }
    return d;
  }

  const other = (port) => {
    const c = port.crossing, end = 1 - port.end;
    return c.ends[end]; // (null until that block's ways are laid out)
  };

  /**
   * The shortest way from (way, s) to (goal.way, goal.s), as legs: { way, from, to } along a way (`to` may be past its
   * ends where it goes all the way round) and { crossing, dir }. `red(crossing)` tells which crossings near the start
   * have to be waited for; people differ in what they think is short (`taste`, a number)
   */
  function plan(way, s, goal, { red = null, taste = 0, limit = 90 } = {}) {
    const open = [], seen = new Map();
    const at0 = { x: 0, z: 0 }, target = { x: 0, z: 0 };
    at(goal.way, goal.s, target);
    const remaining = (w, p) => { at(w, p, at0); return Math.hypot(at0.x - target.x, at0.z - target.z); };
    const visit = (w, p, g, previous, port) => open.push({ way: w, s: p, g, f: g + remaining(w, p), previous, port });
    visit(way, s, 0, null, null);
    for (let k = 0; open.length && k < limit; k++) {
      let b = 0;
      for (let i = 1; i < open.length; i++) if (open[i].f < open[b].f) b = i;
      const here = open[b];
      open[b] = open[open.length - 1];
      open.pop();
      if (here.done) {
        const legs = [];
        const stops = [];
        for (let h = here; h; h = h.previous) stops.push(h);
        stops.reverse();
        for (let i = 1; i < stops.length; i++) {
          const p = stops[i - 1], q = stops[i];
          const end = q.port ? q.port.s : q.s; // where it leaves p's way
          legs.push({ way: p.way, from: p.s, to: p.s + span(p.way, p.s, end), crossing: null, dir: 0 });
          if (q.port) legs.push({ way: null, from: 0, to: 0, crossing: q.port.crossing, dir: q.port.end ? -1 : 1 });
        }
        return legs;
      }
      if (here.port) {
        if (seen.has(here.port)) continue;
        seen.set(here.port, true);
      }
      if (here.way === goal.way) {
        const d = here.g + Math.abs(span(here.way, here.s, goal.s));
        open.push({ way: goal.way, s: goal.s, g: d, f: d, previous: here, port: null, done: true });
      }
      for (const port of here.way.ports) {
        if (seen.has(port)) continue;
        const far = other(port);
        if (!far) continue;
        const walk = Math.abs(span(here.way, here.s, port.s));
        const c = port.crossing;
        const whim = 14 * (Math.sin(taste * 57 + c.ax * 1.7 + c.az * 2.3) * 0.5 + 0.5);
        visit(far.way, far.s, here.g + walk + c.len + WAIT_COST + whim + (red && !here.previous && walk < 25 && red(c) ? RED_COST : 0), here, port);
      }
    }
    return null;
  }

  const known = (block) => ways.get(block);

  return { around, layOut, known, at, nearest, plan, span, makeWay };
}

export { createPedestrianRoutes, CURB };
