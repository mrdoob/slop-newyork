import { blockAt } from './city-config.js';
import { LANE } from './road-network.js';
import { mulberry32 } from './random.js';

// Cars parked along the curbs: bumper to bumper where the lanes leave room for them, clear of corners, hydrants &
// whatever else stands at the curb. Every street has the same ones on each visit, laid out when the player first nears it.
// A car that is hit slides and spins until its locked tyres stop it; it is back in its place once it is out of range.

const REACH = 400; // m from the camera that streets are parked up to
const KEEP = 460; // ...and up to which they stay so
const ROOM = 3; // m from the middle of the outer lane to the curb, roughly: less than this and no car fits
const CORNER_IN = 8, CORNER_OUT = 7; // m kept clear past one stop line and before the next
const HYDRANT = 4.5; // m kept clear on either side of a hydrant (15 ft)
const PASSING = 1.5; // m from the middle of a lane to the cars parked beside it, at least
const CELL = 8; // m

/**
 * The sides of edge e (1 right, -1 left) with room for a row between the outer lane and the curb. `oneWay`: no traffic
 * comes the other way, so there are two curbs to park at
 */
function parkingSides(e, oneWay) {
  return (oneWay ? [1, -1] : [1]).filter((side) => {
    const lane = side > 0 ? e.lanes[e.lanes.length - 1] : -e.lanes[0];
    return e.half - lane >= ROOM && !hasBikeLane(e, oneWay, side);
  });
}

/** Wide one-way avenues have a green bike lane on the side where the lanes leave room for it (road-paint.js) */
function hasBikeLane(e, oneWay, side) {
  const edge = (side > 0 ? e.lanes[e.lanes.length - 1] : -e.lanes[0]) + LANE / 2;
  return oneWay && e.axis === 'ave' && e.lanes.length >= 4 && e.half - edge >= 3.5;
}

/**
 * @param network - buildRoadNetwork()'s
 * @param kinds - { kind: { share, half, halfWidth, halfL, mass, engine, paints } }: what is parked, and how much of it
 * @param hydrants - [[x, z], ...]
 */
function createParkedCars(network, kinds, hydrants = []) {
  const { edges } = network;
  const rows = new Map(); // edge -> its cars, once they've been laid out
  const active = []; // the cars in range
  const near = new Set(); // the edges in range
  const sliding = []; // cars on the move after a knock
  const strays = []; // cars knocked out of their row, which traffic has to mind
  const cells = new Map(); // CELL cells -> the cars in range whose middle is in them

  const pairs = new Set(edges.map((e) => e.from.id * 65536 + e.to.id));
  const oneWay = (e) => !pairs.has(e.to.id * 65536 + e.from.id);

  const key = (x, z) => Math.floor(x / CELL) * 100000 + Math.floor(z / CELL);
  const put = (map, k, value) => { const list = map.get(k); if (list) list.push(value); else map.set(k, [value]); };
  const drop = (list, value) => { const i = list.indexOf(value); if (i >= 0) list.splice(i, 1); };

  // Edges by the 32 m cells they pass, to keep off the lanes of the other roads around
  const roads = new Map(), roadKey = (x, z) => Math.floor(x / 32) * 100000 + Math.floor(z / 32);
  for (const e of edges) {
    let last = null;
    for (let s = 0; s <= e.len + 8; s += 8) {
      const k = roadKey(e.sx + e.dx * Math.min(s, e.len), e.sz + e.dz * Math.min(s, e.len));
      if (k !== last) put(roads, (last = k), e);
    }
  }
  const pumps = new Map();
  for (const h of hydrants) put(pumps, roadKey(h[0], h[1]), h);
  function around(map, x, z, fn) {
    for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (const o of map.get(roadKey(x + i * 32, z + j * 32)) ?? []) if (fn(o)) return true;
    return false;
  }

  // How far the curb is from the centre line of e, s metres along it, beyond the outer lane (0: there is none)
  function curbAt(e, s, side, lane) {
    const x = e.sx + e.dx * s, z = e.sz + e.dz * s;
    const at = (o) => blockAt(x + e.rx * o * side, z + e.rz * o * side);
    let o = lane + 1.5, block = at(o);
    if (block) return 0;
    for (; !block && o < e.half + 3; o += 0.5) block = at(o + 0.5);
    if (!block || block.median) return 0;
    let clear = o - 0.5, curb = o;
    for (let i = 0; i < 5; i++) {
      const mid = (clear + curb) / 2;
      if (at(mid)) curb = mid; else clear = mid;
    }
    return clear;
  }

  const shares = Object.entries(kinds), total = shares.reduce((n, [, k]) => n + k.share, 0);
  function pick(r) {
    r *= total;
    for (const [name, kind] of shares) if ((r -= kind.share) < 0) return [name, kind];
    return shares[0];
  }

  // A car of a kind with its middle s metres along e, or null if it can't stand there
  function park(e, side, s, name, kind, rand) {
    const lane = side > 0 ? e.lanes[e.lanes.length - 1] : -e.lanes[0];
    const reach = kind.half * 0.8, front = curbAt(e, s + reach, side, lane), rear = front && curbAt(e, s - reach, side, lane);
    if (!rear) return null;
    const tilt = (front - rear) / (2 * reach);
    if (Math.abs(tilt) > 0.12) return null;
    const o = (front + rear) / 2 - kind.halfWidth - 0.14 - 0.22 * rand() ** 2;
    if (o - kind.halfWidth - lane < PASSING) return null;
    const x = e.sx + e.dx * s + e.rx * o * side, z = e.sz + e.dz * s + e.rz * o * side;
    const slant = (tilt + (rand() - 0.5) * 0.02) * side;
    const yaw = Math.atan2(e.dx + e.rx * slant, e.dz + e.rz * slant);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    for (const a of [-1, 0, 1]) if (!network.isRoadClear(x + fx * a * kind.half, z + fz * a * kind.half, 0.5)) return null;
    if (around(pumps, x, z, ([hx, hz]) => Math.hypot(hx - x, hz - z) < kind.half + HYDRANT)) return null;
    if (around(roads, x, z, (r) => {
      if (r === e || (r.from === e.to && r.to === e.from)) return false;
      const px = x - r.sx, pz = z - r.sz, along = px * r.dx + pz * r.dz;
      if (along < -6 || along > r.len + 6) return false;
      const c = Math.abs(fx * r.dx + fz * r.dz), k = Math.abs(fx * r.rx + fz * r.rz);
      const across = px * r.rx + pz * r.rz, wide = kind.halfWidth * c + kind.half * k + PASSING;
      return across > r.lanes[0] - wide && across < r.lanes[r.lanes.length - 1] + wide;
    })) return null;
    const paint = kind.paints[Math.floor(rand() * kind.paints.length)];
    return {
      parked: true, bodyType: name, half: kind.half, halfWidth: kind.halfWidth, halfL: kind.halfL, mass: kind.mass, engine: kind.engine, paint,
      dirt: 0.1 + 0.6 * rand() ** 1.5, steer: rand() < 0.3 ? (rand() - 0.5) * 0.9 : 0, wheelSpin: rand() * 6, blinkPhase: rand() * 0.8,
      edge: e, tx: e.dx, tz: e.dz, home: { x, z, yaw }, x, z, prevX: x, prevZ: z, yaw, yawOffset: 0, yawRate: 0, yawVel: 0, speed: 0, vx: 0, vz: 0,
      pitch: 0, pitchVel: 0, roll: 0, rollVel: 0, impactTime: 0, shaken: 0, cell: 0, away: false
    };
  }

  function layOut(e) {
    const cars = [], rand = mulberry32(Math.imul(Math.round(e.sx * 8), 73856093) ^ Math.imul(Math.round(e.sz * 8), 19349663) ^ Math.round(Math.atan2(e.dx, e.dz) * 8));
    for (const side of parkingSides(e, oneWay(e))) {
      const end = e.len - (e.to.shape ? 2 : CORNER_OUT);
      let s = e.from.shape ? 2 : CORNER_IN;
      s += rand() * 2;
      const full = 0.8 + 0.17 * rand(); // (some blocks are fuller than others)
      while (s < end) {
        const [name, kind] = pick(rand());
        if (s + 2 * kind.half > end) break;
        const car = rand() < full ? park(e, side, s + kind.half, name, kind, rand) : null;
        if (car) cars.push(car);
        // (past something at the curb, in small steps to start again right behind it)
        s += car ? 2 * kind.half + 0.45 + 0.9 * rand() : 2.5;
      }
    }
    return cars;
  }

  function enter(car) {
    Object.assign(car, car.home, { vx: 0, vz: 0, yawVel: 0, pitch: 0, pitchVel: 0, roll: 0, rollVel: 0, shaken: 0, away: false });
    car.prevX = car.x;
    car.prevZ = car.z;
    car.cell = key(car.x, car.z);
    put(cells, car.cell, car);
    active.push(car);
  }
  function leave(car) {
    drop(cells.get(car.cell), car);
    drop(sliding, car);
    drop(strays, car);
  }

  let lastX = Infinity, lastZ = Infinity;
  /** Parks the streets around (x, z). `keepOff` ({ x, z, r }): where no car may appear, the player's own place */
  function update(x, z, keepOff = null) {
    if (Math.hypot(x - lastX, z - lastZ) < 25) return;
    const jump = Math.hypot(x - lastX, z - lastZ) > 140;
    lastX = x;
    lastZ = z;
    const clear = (c, { x, z } = c) => !keepOff || Math.hypot(x - keepOff.x, z - keepOff.z) > c.half + keepOff.r;
    const gone = new Set();
    for (const e of edges) {
      const s = Math.max(0, Math.min(e.len, (x - e.sx) * e.dx + (z - e.sz) * e.dz));
      const dx = e.sx + e.dx * s - x, dz = e.sz + e.dz * s - z, d2 = dx * dx + dz * dz;
      if (near.has(e)) {
        if (d2 > KEEP * KEEP) { near.delete(e); gone.add(e); }
      } else if (d2 < REACH * REACH) {
        near.add(e);
        if (!rows.has(e)) rows.set(e, layOut(e));
        for (const car of rows.get(e)) if (clear(car, car.home)) enter(car);
      }
    }
    if (!gone.size && !jump) return;
    let n = 0;
    for (const car of active) {
      if (gone.has(car.edge) || (jump && !clear(car))) leave(car);
      else active[n++] = car;
    }
    active.length = n;
  }

  /** Calls fn for each car whose middle is within about r metres of (x, z), until it returns true */
  function nearby(x, z, r, fn) {
    for (let i = Math.floor((x - r) / CELL); i <= Math.floor((x + r) / CELL); i++) {
      for (let j = Math.floor((z - r) / CELL); j <= Math.floor((z + r) / CELL); j++) {
        const list = cells.get(i * 100000 + j);
        if (list) for (let k = list.length - 1; k >= 0; k--) if (fn(list[k])) return true;
      }
    }
    return false;
  }

  /** Is (x, z) at least `clear` metres from every parked car? */
  const isClear = (x, z, clear = 0) => !nearby(x, z, 3 + clear, (c) => {
    const dx = x - c.x, dz = z - c.z, sin = Math.sin(c.yaw), cos = Math.cos(c.yaw);
    return Math.abs(dx * sin + dz * cos) < c.half + clear && Math.abs(dx * cos - dz * sin) < c.halfWidth + clear;
  });

  // Would the car stand on the roadway there? (near enough: its corners may overhang the curb a little)
  function fits(c, x, z, yaw) {
    const sin = Math.sin(yaw), cos = Math.cos(yaw), l = c.half * 0.88, w = c.halfWidth * 0.9;
    for (const a of [-l, l]) for (const b of [-w, w]) if (blockAt(x + sin * a + cos * b, z + cos * a - sin * b)) return false;
    return true;
  }

  /** Moves a car by (dx, dz) as far as the curb allows. Returns whether the curb stopped it */
  function shove(c, dx, dz) {
    const along = dx * c.tx + dz * c.tz;
    let blocked = false;
    if (fits(c, c.x + dx, c.z + dz, c.yaw)) {
      c.x += dx;
      c.z += dz;
    } else {
      blocked = true;
      if (!fits(c, c.x + along * c.tx, c.z + along * c.tz, c.yaw)) return blocked;
      c.x += along * c.tx;
      c.z += along * c.tz;
    }
    const k = key(c.x, c.z);
    if (k !== c.cell) {
      drop(cells.get(c.cell), c);
      put(cells, (c.cell = k), c);
    }
    wake(c);
    return blocked;
  }

  function wake(c) {
    if (!sliding.includes(c)) sliding.push(c);
    if (!c.away && Math.hypot(c.x - c.home.x, c.z - c.home.z) > 0.3) {
      c.away = true;
      strays.push(c);
    }
  }

  /** The cars knocked about slide, spin & rock on their springs. slide, spin: the tyres' grip (m/s², rad/s²) */
  function step(dt, slide, spin) {
    for (let i = sliding.length - 1; i >= 0; i--) {
      const c = sliding[i];
      c.prevX = c.x;
      c.prevZ = c.z;
      if ((c.vx || c.vz) && shove(c, c.vx * dt, c.vz * dt)) {
        const along = c.vx * c.tx + c.vz * c.tz;
        c.vx = c.tx * along;
        c.vz = c.tz * along;
      }
      if (c.yawVel) {
        if (fits(c, c.x, c.z, c.yaw + c.yawVel * dt)) c.yaw += c.yawVel * dt;
        else c.yawVel = 0;
      }
      const v = Math.hypot(c.vx, c.vz), keep = v ? Math.max(0, v - slide * dt) / v : 0;
      c.vx *= keep;
      c.vz *= keep;
      c.yawVel -= Math.sign(c.yawVel) * Math.min(Math.abs(c.yawVel), spin * dt);
      c.pitchVel -= (c.pitch * 68 + c.pitchVel * 7) * dt;
      c.rollVel -= (c.roll * 68 + c.rollVel * 7) * dt;
      c.pitch = Math.max(-0.1, Math.min(0.1, c.pitch + c.pitchVel * dt));
      c.roll = Math.max(-0.12, Math.min(0.12, c.roll + c.rollVel * dt));
      if (!c.vx && !c.vz && !c.yawVel && Math.abs(c.pitch) + Math.abs(c.roll) + Math.abs(c.pitchVel) + Math.abs(c.rollVel) < 0.004) {
        c.pitch = c.roll = c.pitchVel = c.rollVel = 0;
        c.prevX = c.x;
        c.prevZ = c.z;
        sliding.splice(i, 1);
      }
    }
  }

  return { active, sliding, strays, update, nearby, isClear, shove, wake, step, layOut };
}

export { createParkedCars, parkingSides };
