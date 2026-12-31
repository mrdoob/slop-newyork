import { blockAt, BLOCKS } from './city-config.js';
import { createPedestrianRoutes, CURB } from './pedestrian-routes.js';
import { steer } from './pedestrian-steering.js';
import { PersonCrowd, PersonRig, PRONE_RISE, SUPINE_RISE, RISE_BLEND } from './pedestrians.js';
import { Ragdoll, RAGDOLL_POINTS, moverLocal } from './ragdoll.js';
import { prand } from './random.js';

// The people on the sidewalks. They come alone, in pairs or in small groups (a `party`), which walk from one place to
// another by the shortest way, side by side where there is room: across the whole width of the sidewalk, keeping right,
// each picking their own way through the others (pedestrian-steering.js). They gather at the curb until they may cross,
// stop by the buildings or the curb, out of the way, to look about or talk, and mill about the plazas. They run from a
// vehicle bearing down on them, and anyone hit goes limp (a ragdoll), lies a moment, gets up and walks on.
// Traffic supplies crossing permissions, view checks and the vehicles around (`movers`, see ragdoll.js).
const NUM_PEDS = 480; // the pool: how many are out depends on how busy the area is, PED_BASE around an ordinary one
const PED_BASE = 340;
const PED_RADIUS = 320;
const NEAR_RADIUS = 350;
const PED_SPAWN_DISTANCE = 150;
const JUMP_RADIUS = 160;
const LAYOUT_TIME = 1; // ms a frame for the ways of the blocks further on
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// How busy the sidewalks are around (x, z), relative to an ordinary midtown block (5th Ave is x = 0, 42nd St z = 0,
// north is -z): the places crowds gather, as segments [x0, z0, x1, z1, reach (m), weight], over a level that falls
// off uptown, towards the rivers and below the Midtown core. Spawning, people's destinations and how often they stop
// all follow it, so a crowd builds up where it should and stays there.
const HOTSPOTS = [
  [-532, 0, -630, -402, 140, 3.2], // Times Square & Duffy Square, 42nd to 47th St
  [-357, 556, -288, 726, 150, 2.2], // Herald Square
  [-760, 700, -700, 860, 140, 1.9], // Penn Station & Madison Square Garden
  [311, -67, 311, -67, 200, 1.9], // Grand Central
  [-310, 82, -83, 82, 140, 1.5], // Bryant Park & the Library
  [0, -560, 0, -1180, 90, 1.8], // Fifth Avenue's shops, Rockefeller Center to the Plaza
  [-300, -560, -130, -640, 140, 1.6], // Rockefeller Center
  [-860, -1375, -860, -1375, 160, 1.4], // Columbus Circle
  [-1135, 0, 470, 0, 45, 1.3], // 42nd St
  [-860, 641, 155, 641, 45, 1.3], // 34th St
  [180, 1990, 300, 2210, 170, 1.9], // Union Square
  [29, 1566, 29, 1566, 170, 1.3], // Madison Square & the Flatiron
  [-20, 2870, -20, 2870, 170, 1.4], // Washington Square
  [345, 3300, 305, 3950, 90, 1.7], // Broadway through SoHo
  [-100, 3550, 400, 3700, 220, 1.3], // SoHo
  [-100, 4080, 1050, 4225, 60, 1.4], // Canal St
  [650, 4250, 650, 4250, 220, 1.5], // Chinatown
  [300, 5300, 300, 5300, 200, 1.3], // Fulton St & the Oculus
  [-204, 5255, -204, 5255, 180, 1.3], // the World Trade Center
  [265, 5753, 265, 5753, 220, 1.4], // Wall St
  [-900, -6723, 470, -6723, 50, 1.5] // 125th St
];
function crowdDensity(x, z) {
  let level = z < -5300 ? 0.7 : z < -1300 ? 0.75 : z > 750 ? 0.95 : 1.15; // Harlem, uptown, downtown, Midtown
  if (x < -1250 || x > 900) level *= 0.85; // out towards the rivers
  let boost = 0;
  for (const [x0, z0, x1, z1, reach, weight] of HOTSPOTS) {
    const sx = x1 - x0, sz = z1 - z0;
    const t = sx || sz ? clamp(((x - x0) * sx + (z - z0) * sz) / (sx * sx + sz * sz), 0, 1) : 0;
    const dx = x - x0 - sx * t, dz = z - z0 - sz * t;
    const u = 1 - (dx * dx + dz * dz) / (reach * reach);
    if (u > 0) boost = Math.max(boost, (weight - 1) * u * u);
  }
  return level * (1 + boost);
}
// Falls: how fast a vehicle must be going (against the person) to knock them down, how long they lie before getting up
// (longer after a harder hit) and how long at most before they do anyway
const KNOCK_SPEED = 1.8;
const LIE_MIN = 1.2, LIE_MAX = 6, LIE_LIMIT = 14;
const RAGDOLL_RANGE = 160; // m from the focus: further off, a fallen person is just left lying (or respawned)

// What someone is up to
const WALK = 0; // along a way
const CURB_SIDE = 1; // at a crosswalk, until they step off the curb
const CROSS = 2; // over it
const TO_SPOT = 3; // to where they are going to stand
const STAND = 4;

const ACCEL = 1.6, BRAKE = 2.8; // m/s^2
const SHOULDER = 0.74; // m between people walking abreast
const KERB = CURB - 0.4; // m along a crosswalk's track where the first ones wait (the curb is CURB along)
const AT_CURB = 7; // m before a crosswalk where people see to crossing it
const ESCAPE_SPEED = 5, ESCAPE_ACCEL = 9, ESCAPE_BRAKE = 6;
const LOOKAHEAD = 1.5; // s
const SLOW_PLAYER = 1.5; // m/s: a player vehicle slower than this is walked round, not run from

function createPedestrianSystem(network, { player, map, plazas = [], mayCross, walkOn, visible, nearView, movers = [] }) {
  let clock = 0;
  let focusX = 0, focusZ = 140;
  let hasView = false;
  let pedRange = 0;
  let pedCursor = 0;
  let mode = '';

  for (const n of network.nodes) n.walkers = []; // pedestrians on its crosswalks

  // One mesh per level of detail; every pedestrian has a PersonRig that plants its footsteps on the
  // sidewalk (no sliding), with their own look, height and gait
  const pedCrowd = new PersonCrowd(NUM_PEDS);
  const peds = [];
  for (let i = 0; i < NUM_PEDS; i++) {
    const female = prand(i, 1) < 0.48;
    const rush = prand(i, 5);
    peds.push({
      index: i,
      type: 'pedestrian',
      placed: false,
      party: null,
      place: 0, // which of its party
      mode: WALK,
      x: 0,
      z: 0,
      vx: 0,
      vz: 0,
      v: 0,
      wishX: 0, // the velocity it is after
      wishZ: 0,
      thinkAt: 0,
      turn: 0, // off the straight way to its aim, last time it chose
      yaw: 0, // where it faces, standing
      leg: 0, // of its party's route, and where along it
      s: 0,
      stuck: 0, // seconds it has got nowhere
      spot: null, // where it stands or will: { x, z, yaw }
      slot: null, // its place in the crowd at a curb
      // The crosswalk it is at or on, as traffic.js reads it: its track (the curbs are CURB from either end), its
      // direction over it, how far along it and where across the road it is
      node: null,
      crossing: null,
      side: 0,
      ax: 0,
      az: 0,
      ux: 0,
      uz: 1,
      len: 1,
      t: 0,
      dir: 1,
      coord: 0,
      waiting: false,
      going: false, // may step off
      level: 0.22, // the ground's height around it
      busy: 1, // how busy it is there
      walkAt: -1,
      alert: LOOKAHEAD * (0.2 + 0.7 * prand(i, 13)), // how long before it is hit it sees a vehicle coming
      walkDelay: 0.2 + prand(i, 8) * 1.3,
      // most people walk at 1.1 to 1.5 m/s, a few amble or hurry
      speed: rush < 0.08 ? 0.85 + prand(i, 3) * 0.15 : rush > 0.88 ? 1.6 + prand(i, 3) * 0.25 : 1.12 + prand(i, 3) * 0.4,
      avoidUntil: 0, // running from a vehicle
      avoidCheck: 0,
      avoidSpeed: 0,
      fall: null, // knocked down: see knockDown()
      ragdoll: null,
      rig: new PersonRig({
        seed: i * 1.6180339 + 0.13,
        female,
        scale: (female ? 0.91 : 0.97) + prand(i, 4) * 0.1,
        armSwing: 0.75 + prand(i, 6) * 0.5,
        stride: 0.94 + prand(i, 7) * 0.12,
        extras: true,
        slouch: 0.06 * prand(i, 9) ** 2,
        hips: (female ? 1.1 : 0.7) + 0.5 * prand(i, 10)
      })
    });
  }

  const routes = createPedestrianRoutes(network.nodes, map, blockAt);
  const spotAt = { x: 0, z: 0, ux: 0, uz: 1, left: 0, right: 0 };
  const aim = { x: 0, z: 0, ux: 0, uz: 1, left: 0, right: 0 };

  // ---- Who is near ----------------------------------------------------------------------------------------------
  // Everyone placed sits in a 5 m grid around the focus (linked lists in typed arrays), rebuilt every frame
  const GRID = 5;
  const GRID_N = 150; // cells a side: everyone within NEAR_RADIUS (and some) of the focus
  const gridHead = new Int32Array(GRID_N * GRID_N); // first person in each cell, -1 for none
  const gridNext = new Int32Array(NUM_PEDS); // the next person in the same cell
  let gridX0 = 0, gridZ0 = 0; // the grid's corner
  function gridAdd(p) {
    const cx = Math.floor((p.x - gridX0) / GRID), cz = Math.floor((p.z - gridZ0) / GRID);
    if (cx < 0 || cz < 0 || cx >= GRID_N || cz >= GRID_N) return;
    const c = cz * GRID_N + cx;
    gridNext[p.index] = gridHead[c];
    gridHead[c] = p.index;
  }
  function gridRemove(p) {
    const cx = Math.floor((p.x - gridX0) / GRID), cz = Math.floor((p.z - gridZ0) / GRID);
    if (cx < 0 || cz < 0 || cx >= GRID_N || cz >= GRID_N) return;
    const c = cz * GRID_N + cx;
    if (gridHead[c] === p.index) gridHead[c] = gridNext[p.index];
    else for (let k = gridHead[c]; k >= 0; k = gridNext[k]) if (gridNext[k] === p.index) gridNext[k] = gridNext[p.index];
  }
  function rebuildGrid() {
    gridX0 = focusX - GRID_N * GRID * 0.5;
    gridZ0 = focusZ - GRID_N * GRID * 0.5;
    gridHead.fill(-1);
    for (let i = 0; i < peds.length; i++) if (peds[i].placed) gridAdd(peds[i]);
  }
  /** Fills `out` with everyone within r (up to GRID m) of (x, z) but p, and gives their number */
  const around = [];
  function gather(p, x, z, r, out = around) {
    let count = 0;
    const cx = Math.floor((x - gridX0) / GRID), cz = Math.floor((z - gridZ0) / GRID);
    for (let gz = Math.max(0, cz - 1); gz <= Math.min(GRID_N - 1, cz + 1); gz++) {
      for (let gx = Math.max(0, cx - 1); gx <= Math.min(GRID_N - 1, cx + 1); gx++) {
        for (let k = gridHead[gz * GRID_N + gx]; k >= 0; k = gridNext[k]) {
          const q = peds[k];
          if (q !== p && (q.x - x) * (q.x - x) + (q.z - z) * (q.z - z) < r * r) out[count++] = q;
        }
      }
    }
    out.length = count;
    return count;
  }

  // ---- Where people are -----------------------------------------------------------------------------------------
  // The blocks and plazas around the focus, by how many people belong there: the length of their sidewalks (or a share
  // of their floor) near the focus times how busy it is
  const plazaPlaces = plazas.map((ring) => {
    let area = 0, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
      area += (ring[k].x * ring[i].z - ring[i].x * ring[k].z) / 2;
      minX = Math.min(minX, ring[i].x); maxX = Math.max(maxX, ring[i].x);
      minZ = Math.min(minZ, ring[i].z); maxZ = Math.max(maxZ, ring[i].z);
    }
    return { block: null, plaza: true, area: Math.abs(area), minX, maxX, minZ, maxZ, weight: 0, y: NaN };
  }).filter((p) => p.area > 40);
  const blockPlaces = BLOCKS.filter((b) => !b.median)
    .map((b) => ({ block: b, plaza: false, area: 0, minX: b.minX, maxX: b.maxX, minZ: b.minZ, maxZ: b.maxZ, weight: 0, peak: 1, y: NaN }));
  const nearPlaces = [];
  const unbuilt = []; // blocks around whose ways aren't laid out yet, the nearest last
  let placesX = Infinity, placesZ = Infinity, totalWeight = 0;
  let pedTarget = PED_BASE; // how many people are out: more where it's busier on the whole, fewer where it's quiet
  function refreshPlaces() {
    if ((focusX - placesX) ** 2 + (focusZ - placesZ) ** 2 < 1600) return;
    placesX = focusX;
    placesZ = focusZ;
    nearPlaces.length = 0;
    unbuilt.length = totalWeight = 0;
    let length = 0;
    for (const list of [blockPlaces, plazaPlaces]) {
      for (const place of list) {
        if (place.minX > focusX + NEAR_RADIUS || place.maxX < focusX - NEAR_RADIUS || place.minZ > focusZ + NEAR_RADIUS || place.maxZ < focusZ - NEAR_RADIUS) continue;
        place.weight = 0;
        place.peak = 0;
        const count = (x, z, m) => {
          if ((x - focusX) * (x - focusX) + (z - focusZ) * (z - focusZ) > NEAR_RADIUS * NEAR_RADIUS) return;
          const busy = crowdDensity(x, z);
          place.weight += m * busy;
          place.peak = Math.max(place.peak, busy);
          length += m;
        };
        if (place.plaza) {
          count((place.minX + place.maxX) / 2, (place.minZ + place.maxZ) / 2, Math.min(place.area / 6, 200));
        } else {
          const poly = place.block.poly;
          for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) {
            const a = poly[k], b = poly[i], len = Math.hypot(b.x - a.x, b.z - a.z), n = Math.ceil(len / 40);
            for (let j = 0; j < n; j++) count(a.x + ((b.x - a.x) * (j + 0.5)) / n, a.z + ((b.z - a.z) * (j + 0.5)) / n, len / n);
          }
        }
        if (!place.weight) continue;
        totalWeight += place.weight;
        nearPlaces.push(place);
        if (place.block && !routes.known(place.block)) unbuilt.push(place);
      }
    }
    const off = ({ minX, maxX, minZ, maxZ }) => Math.max(minX - focusX, focusX - maxX, 0) ** 2 + Math.max(minZ - focusZ, focusZ - maxZ, 0) ** 2;
    unbuilt.sort((a, b) => off(b) - off(a));
    pedTarget = Math.round(PED_BASE * clamp(totalWeight / Math.max(length, 1) / 1.06, 0.65, NUM_PEDS / PED_BASE));
  }

  // Lays out the ways of the blocks around ahead of time, a little every frame, and all those up to `radius` m away
  function layOut(radius = 0) {
    const until = performance.now() + LAYOUT_TIME;
    while (unbuilt.length) {
      const place = unbuilt[unbuilt.length - 1];
      const near = place.minX < focusX + radius && place.maxX > focusX - radius && place.minZ < focusZ + radius && place.maxZ > focusZ - radius;
      if (!routes.layOut(place.block, near ? Infinity : until)) return;
      unbuilt.pop();
      if (performance.now() > until && !near) return;
    }
  }

  // Somewhere people go, busy places more likely: { place, way, s } on a sidewalk or { place, x, z } on a plaza, at most
  // `reach` m from (x, z)
  function somewhere(x = 0, z = 0, reach = Infinity) {
    for (let k = 0; k < 12; k++) {
      let r = Math.random() * totalWeight, i = 0;
      while (i < nearPlaces.length - 1 && (r -= nearPlaces[i].weight) > 0) i++;
      const place = nearPlaces[i];
      if (!place) return null;
      if (reach < Infinity && (place.minX > x + reach || place.maxX < x - reach || place.minZ > z + reach || place.maxZ < z - reach)) continue;
      if (place.plaza) {
        const px = place.minX + Math.random() * (place.maxX - place.minX), pz = place.minZ + Math.random() * (place.maxZ - place.minZ);
        if (map.free(px, pz)) return { place, way: null, s: 0, x: px, z: pz };
        continue;
      }
      const ways = routes.known(place.block);
      if (!ways?.length) continue;
      let way = ways[0];
      if (ways.length > 1) {
        let m = Math.random() * ways.reduce((sum, w) => sum + w.len, 0);
        for (way of ways) if ((m -= way.len) <= 0) break;
      }
      const s = Math.random() * way.len, o = routes.at(way, s, spotAt);
      if ((o.x - x) * (o.x - x) + (o.z - z) * (o.z - z) > reach * reach) continue;
      // busier stretches, and wider sidewalks, more than others
      if (Math.random() * place.peak * 1.3 > crowdDensity(o.x, o.z) * clamp((o.left + o.right) / 5, 0.35, 1.3)) continue;
      return { place, way, s, x: o.x, z: o.z };
    }
    return null;
  }

  // ---- Parties --------------------------------------------------------------------------------------------------
  const partySize = () => {
    const r = Math.random();
    return r < 0.62 ? 1 : r < 0.9 ? 2 : r < 0.97 ? 3 : 4;
  };
  function leaveParty(p) {
    releaseSlot(p);
    const party = p.party;
    p.party = null;
    if (!party) return;
    party.members.splice(party.members.indexOf(p), 1);
    party.members.forEach((q, i) => { q.place = i; });
  }
  function takeAway(p) {
    gridRemove(p);
    leaveParty(p);
    p.placed = false;
    p.rig.placed = false;
    p.node = null;
  }

  function putDown(p, x, z, yaw) {
    p.x = x;
    p.z = z;
    p.yaw = yaw;
    p.vx = p.vz = p.v = p.wishX = p.wishZ = 0;
    p.mode = WALK;
    p.node = p.crossing = p.slot = p.spot = null;
    p.waiting = p.going = false;
    p.stuck = p.turn = 0;
    p.leg = 0;
    p.avoidUntil = 0;
    p.fall = null;
    p.thinkAt = clock + Math.random() * 0.1;
    p.avoidCheck = clock + Math.random() * 0.12;
    p.rig.placed = false; // stands afresh where it now is
    p.placed = true;
    gridAdd(p);
  }

  // Puts p and whoever comes with it (from `spare`) somewhere between rMin and rMax from the focus
  const company = [];
  function spawn(p, rMin, rMax, protectView) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const at = somewhere(focusX, focusZ, rMax);
      if (!at) continue;
      const dx = at.x - focusX, dz = at.z - focusZ;
      if (dx * dx + dz * dz < rMin * rMin || (protectView && nearView(at.x, at.z, 2, PED_SPAWN_DISTANCE))) continue;
      if (player.active && (at.x - player.x) ** 2 + (at.z - player.z) ** 2 < 100) continue;
      company.length = 0;
      company.push(p);
      const size = partySize();
      for (let k = 1; k < 40 && company.length < size; k++) {
        const q = peds[(p.index + k) % NUM_PEDS];
        if (!q.placed && q.index < pedTarget) company.push(q);
      }
      const n = company.length;
      const party = {
        members: [], place: at.place, legs: [], goal: null, lane: clamp(0.64 + (Math.random() - 0.5) * 0.7, 0.05, 1),
        speed: company.reduce((sum, q) => sum + q.speed, 0) / n * (n > 1 ? 0.93 : 1), walkDelay: p.walkDelay,
        stop: null, stopAt: 0, looked: null, taste: Math.random()
      };
      // where each of them starts: abreast, around the party's place across the sidewalk
      const o = at.way ? routes.at(at.way, at.s, spotAt) : null;
      const dir = Math.random() < 0.5 ? 1 : -1, heading = Math.random() * Math.PI * 2;
      const fx = o ? o.ux * dir : Math.sin(heading), fz = o ? o.uz * dir : Math.cos(heading);
      const l = o ? (dir > 0 ? o.left : o.right) : 0, r = o ? (dir > 0 ? o.right : o.left) : 0;
      let ok = true;
      const spots = [];
      for (let k = 0; k < n && ok; k++) {
        const lat = (o ? -l + (l + r) * party.lane : 0) + (k - (n - 1) / 2) * SHOULDER;
        const x = at.x - fz * lat, z = at.z + fx * lat;
        ok = map.free(x, z) && !gather(null, x, z, 0.8);
        spots.push([x, z]);
      }
      if (!ok) continue;
      for (let k = 0; k < n; k++) {
        const q = company[k];
        putDown(q, spots[k][0], spots[k][1], Math.atan2(fx, fz));
        q.party = party;
        q.place = k;
        q.s = at.s;
        q.vx = q.wishX = fx * party.speed;
        q.vz = q.wishZ = fz * party.speed;
        q.v = party.speed;
        party.members.push(q);
      }
      const busy = crowdDensity(at.x, at.z);
      party.stopAt = clock + (10 + Math.random() * 190) / Math.sqrt(busy);
      if (at.way) {
        party.legs.push({ way: at.way, from: at.s, to: at.way.closed ? at.s + dir * 14 : clamp(at.s + dir * 14, 0, at.way.len), crossing: null, dir: 0 }); // until it knows better
        // some stand about already
        if (Math.random() < 0.12 * Math.min(2, busy)) party.stopAt = clock;
      } else {
        if (Math.random() > 0.6 || !stopAround(party, at.x, at.z, true)) stroll(party, p);
      }
      return true;
    }
    return false;
  }

  // ---- Where a party goes ---------------------------------------------------------------------------------------
  // The sidewalk nearest (x, z), if one can walk straight to it: { way, s, path }
  function sidewalkNear(x, z) {
    let best = null;
    for (const place of nearPlaces) {
      if (!place.block || place.minX > x + 20 || place.maxX < x - 20 || place.minZ > z + 20 || place.maxZ < z - 20) continue;
      for (const way of routes.known(place.block) || []) {
        const near = routes.nearest(way, x, z);
        if (near.distance < 25 && (!best || near.distance < best.distance)) best = { way, ...near };
      }
    }
    if (!best) return null;
    const o = routes.at(best.way, best.s, spotAt);
    const path = map.path(o.x, o.z, x, z);
    return path && { way: best.way, s: best.s, path };
  }
  const pathLeg = (path) => {
    const way = routes.makeWay(path);
    return { way, from: 0, to: way.len, crossing: null, dir: 0 };
  };

  const redLight = (c) => c.node.signal && !walkOn(c);

  // Adds the way to somewhere new to a party's legs, from where they now end (or from p, its first member)
  function setOut(party, p) {
    const last = party.legs[party.legs.length - 1];
    let way = last.way, s = last.to;
    const heading = Math.sign(last.to - last.from);
    if (!way.block) {
      // off a plaza: to the nearest sidewalk first
      const at = sidewalkNear(p.x, p.z);
      if (!at) return stroll(party, p);
      party.legs.push(pathLeg([...at.path].reverse()));
      way = at.way;
      s = at.s;
    }
    const o = routes.at(way, s, spotAt), x = o.x, z = o.z, busy = crowdDensity(x, z);
    // Where it's busy, people mostly mill about: somewhere else within a block or two
    const reach = busy > 1.4 && Math.random() > 1.2 / busy ? 150 : 400;
    let legs = null;
    for (let k = 0; k < 4; k++) {
      const goal = somewhere(x, z, reach);
      if (!goal) continue;
      const entry = goal.way ? goal : sidewalkNear(goal.x, goal.z);
      if (!entry) continue;
      const found = routes.plan(way, s, entry, { red: redLight, taste: party.taste });
      if (!found) continue;
      legs = found;
      if (!goal.way) legs.push(pathLeg(entry.path));
      party.goal = entry;
      party.place = goal.place;
      const first = found[0];
      // (nobody turns on their heel for no reason)
      if (!heading || !first.way || Math.sign(first.to - first.from) !== -heading) break;
    }
    if (!legs) { // nowhere to go: on around the block, or back
      const on = way.closed || (heading > 0 ? way.len - s : s) > 5 ? heading || 1 : -heading;
      legs = [{ way, from: s, to: way.closed ? s + on * 40 : on > 0 ? way.len : 0, crossing: null, dir: 0 }];
      party.goal = null;
    }
    for (const leg of legs) party.legs.push(leg);
  }

  // Around a plaza, now and then away from it
  function stroll(party, p) {
    if (party.legs.length && party.place.plaza && Math.random() < 0.3) {
      const at = sidewalkNear(p.x, p.z);
      if (at) {
        party.place = nearPlaces[0];
        party.legs.push(pathLeg([...at.path].reverse()));
        return;
      }
    }
    const { minX, maxX, minZ, maxZ } = party.place;
    for (let k = 0; k < 8; k++) {
      const x = clamp(p.x + (Math.random() - 0.5) * 36, minX, maxX), z = clamp(p.z + (Math.random() - 0.5) * 36, minZ, maxZ);
      if (Math.hypot(x - p.x, z - p.z) < 5) continue;
      const path = map.path(p.x, p.z, x, z);
      if (path) {
        party.legs.push(pathLeg(path));
        return;
      }
    }
    party.legs.push(pathLeg([{ x: p.x, z: p.z }, { x: p.x + 0.1, z: p.z }]));
  }

  // Coming up to a crosswalk that is red, another way that is green may do as well
  function lookAgain(party, p, leg) {
    if (party.looked === leg || !party.goal) return;
    party.looked = leg;
    const rest = party.legs.length - p.leg;
    if (rest < 4 || party.members.some((q) => q.leg !== p.leg || q.mode !== WALK) || !redLight(party.legs[p.leg + 1].crossing)) return;
    const found = routes.plan(leg.way, p.s, party.goal, { red: redLight, taste: party.taste });
    if (!found || found.length < 2 || found[1].crossing === party.legs[p.leg + 1].crossing) return;
    const tail = party.legs[party.legs.length - 1]; // (onto a plaza)
    party.legs.length = p.leg;
    for (const l of found) party.legs.push(l);
    if (!tail.crossing && !tail.way.block) party.legs.push(tail);
    party.looked = party.legs[p.leg];
    for (const q of party.members) q.s = clamp(q.s, Math.min(found[0].from, found[0].to) - 3, Math.max(found[0].from, found[0].to) + 3);
  }

  // The leg p is on, planning the next ones as it comes to the end of them
  function nextLeg(p) {
    const party = p.party;
    p.leg++;
    if (p.leg >= party.legs.length) {
      if (party.place.plaza && !party.legs[party.legs.length - 1].way.block) stroll(party, p);
      else setOut(party, p);
    }
    // forget the legs everyone is done with
    let done = Infinity;
    for (const q of party.members) done = Math.min(done, q.leg);
    if (done > 8) {
      party.legs.splice(0, done);
      for (const q of party.members) q.leg -= done;
    }
    const leg = party.legs[p.leg];
    p.s = leg.from;
    p.mode = WALK;
    p.node = p.crossing = null;
    p.stuck = 0;
    if (leg.crossing) comeToCrossing(p, leg);
  }

  // ---- Stopping -------------------------------------------------------------------------------------------------
  // Where people stop to look about, wait for someone or talk: beside the buildings or the curb, or where they are on a
  // plaza. One faces the street or a shop window; more stand in a circle
  function stopAround(party, x, z, now = false, side = 0, ux = 0, uz = 1) {
    const n = party.members.length, spots = [];
    const radius = n === 1 ? 0 : n === 2 ? 0.42 : 0.4 + n * 0.09, start = Math.random() * Math.PI * 2;
    const out = side ? Math.atan2(uz * side, -ux * side) : start; // (side: which side of the way (ux, uz) it stands on, 1 right)
    for (let k = 0; k < n; k++) {
      const a = start + (k / n) * Math.PI * 2;
      const sx = x + Math.sin(a) * radius, sz = z + Math.cos(a) * radius;
      if (!map.free(sx, sz)) return false;
      const count = gather(null, sx, sz, 0.75);
      for (let i = 0; i < count; i++) if (around[i].party !== party) return false;
      spots.push({ x: sx, z: sz, yaw: n > 1 ? a + Math.PI : Math.random() < 0.7 ? out + (Math.random() - 0.5) * 1.6 : out + Math.PI + (Math.random() - 0.5) * 0.5 });
    }
    const busy = crowdDensity(x, z);
    party.stop = { x, z, until: 0, time: (n > 1 ? 10 + Math.random() * 30 : 5 + Math.random() * 20) * (party.place.plaza ? 2 : 1) * Math.min(1.5, Math.sqrt(busy)) };
    party.members.forEach((p, k) => {
      p.spot = spots[k];
      p.mode = TO_SPOT;
      p.stuck = 0;
      if (!now) return;
      p.x = spots[k].x;
      p.z = spots[k].z;
      p.yaw = spots[k].yaw;
      p.vx = p.vz = p.v = p.wishX = p.wishZ = 0;
      p.mode = STAND;
    });
    if (now) party.stop.time *= Math.random();
    return true;
  }
  function considerStopping(party, p, leg) {
    const busy = crowdDensity(p.x, p.z);
    party.stopAt = clock + (60 + Math.random() * 160) / Math.sqrt(busy);
    for (const q of party.members) if (q.leg !== p.leg || q.mode !== WALK || q.fall || Math.hypot(q.x - p.x, q.z - p.z) > 4) return;
    const dir = Math.sign(leg.to - leg.from), left = (leg.to - p.s) * dir;
    if (left < 9) return;
    for (let k = 0; k < 4; k++) {
      const o = routes.at(leg.way, p.s + dir * (3 + Math.random() * Math.min(9, left - 6)), spotAt);
      const side = Math.random() < 0.72 ? 1 : -1; // (the buildings are on the right of the ways round the blocks)
      const room = (side > 0 ? o.right : o.left) - (party.members.length > 1 ? 0.55 : 0.05);
      // not where it would close the sidewalk, nor at a crosswalk
      if (o.left + o.right < 1.9 || leg.way.ports.some((port) => Math.abs(routes.span(leg.way, port.s, p.s)) < 16 && Math.abs(port.crossing.ax - o.x) + Math.abs(port.crossing.az - o.z) < 7)) continue;
      if (stopAround(party, o.x - o.uz * side * room, o.z + o.ux * side * room, false, side, o.ux, o.uz)) return;
    }
  }
  function moveOn(party) {
    party.stop = null;
    party.stopAt = clock + (60 + Math.random() * 160) / Math.sqrt(crowdDensity(party.members[0].x, party.members[0].z));
    for (const p of party.members) {
      p.spot = null;
      if (p.mode === STAND || p.mode === TO_SPOT) p.mode = WALK;
      p.thinkAt = clock + p.place * 0.25 + Math.random() * 0.3;
    }
    if (party.place.plaza && party.members.every((p) => p.leg >= party.legs.length)) stroll(party, party.members[0]);
  }

  // ---- At a crosswalk -------------------------------------------------------------------------------------------
  // Places to stand at either end of a crosswalk, in rows back from the curb. People take one near the way they came,
  // so a crowd gathers there instead of a queue
  function slotsOf(crossing, dir) {
    const slots = crossing.slots || (crossing.slots = [null, null]), end = dir > 0 ? 0 : 1;
    if (slots[end]) return slots[end];
    const list = (slots[end] = []);
    for (let row = 0; row < 5; row++) {
      for (let k = -3; k <= 3; k++) {
        const jitter = prand(crossing.ax + row, crossing.az + k, end);
        const across = (k + (row % 2 ? 0.5 : 0)) * 0.72 + (jitter - 0.5) * 0.24, back = KERB - row * 0.7 - prand(k, crossing.az, row) * 0.22;
        const t = dir > 0 ? back : crossing.len - back;
        const x = crossing.ax + crossing.ux * t - crossing.uz * across, z = crossing.az + crossing.uz * t + crossing.ux * across;
        if (map.free(x, z)) list.push({ x, z, across, row, who: null });
      }
    }
    return list;
  }
  function takeSlot(p) {
    let best = null, bestCost = Infinity;
    for (const slot of slotsOf(p.crossing, p.dir)) {
      if (slot.who) continue;
      let cost = Math.hypot(slot.x - p.x, slot.z - p.z) + slot.row * 0.5 + Math.abs(slot.across) * 0.3;
      for (const q of p.party.members) if (q !== p && q.slot) cost += Math.hypot(slot.x - q.slot.x, slot.z - q.slot.z) * 1.5;
      if (cost < bestCost) { bestCost = cost; best = slot; }
    }
    p.slot = best;
    if (best) best.who = p;
  }
  function releaseSlot(p) {
    if (p.slot) p.slot.who = null;
    p.slot = null;
  }
  const curbProgress = (p) => (p.dir > 0 ? p.t : p.len - p.t); // m along its way over (the curb is CURB along)
  function comeToCrossing(p, leg) {
    const c = leg.crossing;
    p.mode = CURB_SIDE;
    p.crossing = c;
    p.node = c.node;
    p.side = c.side;
    p.ax = c.ax;
    p.az = c.az;
    p.ux = c.ux;
    p.uz = c.uz;
    p.len = c.len;
    p.dir = leg.dir;
    p.t = (p.x - p.ax) * p.ux + (p.z - p.az) * p.uz;
    p.walkAt = walkOn(p) ? clock : -1; // (nobody hesitates walking up to a WALK)
    p.waiting = p.going = false;
  }

  // Is the player's vehicle about to drive over p's crosswalk? Nobody steps off in front of it, even on the WALK: its
  // centre line crosses the crosswalk's within the next 4 s, anywhere between the curbs
  function playerComing(p) {
    if (!pedRange) return false;
    const vx = player.vx, vz = player.vz;
    if (vx * vx + vz * vz < 4) return false;
    const denom = vx * p.uz - vz * p.ux;
    if (Math.abs(denom) < 1e-6) return false;
    const ox = p.ax - player.x, oz = p.az - player.z;
    const time = (ox * p.uz - oz * p.ux) / denom; // when the vehicle reaches the crosswalk's line
    const along = (ox * vz - vx * oz) / denom; // where along the track it crosses it
    return time > -0.5 && time < 4 && along > -player.halfL - 1 && along < p.len + player.halfL + 1;
  }

  // ---- Walking --------------------------------------------------------------------------------------------------
  // The ground open to whoever is deciding where to step: the sidewalk, and the crosswalk they are on
  const ground = { p: null, half: 0 };
  function open(x, z) {
    if (map.free(x, z)) return true;
    const p = ground.p;
    if (!p.node || p.mode === WALK) return false;
    const dx = x - p.ax, dz = z - p.az, t = dx * p.ux + dz * p.uz;
    if (t < CURB - 0.6 || t > p.len - CURB + 0.6) return false;
    if (p.mode === CURB_SIDE && !p.going) return false;
    return Math.abs(dz * p.ux - dx * p.uz) < ground.half;
  }

  // Vehicles standing in the way, as boxes: the player's, and on a crosswalk whatever stopped on it
  const boxes = [];
  const boxPool = [];
  function gatherBoxes(p) {
    boxes.length = 0;
    const add = (x, z, fx, fz, halfW, front, rear) => {
      if (Math.abs(x - p.x) > 9 || Math.abs(z - p.z) > 9) return;
      const b = boxPool[boxes.length] || (boxPool[boxes.length] = {});
      b.x = x; b.z = z; b.fx = fx; b.fz = fz; b.halfW = halfW; b.front = front; b.rear = rear;
      boxes.push(b);
    };
    if (player.active && mode !== 'person' && player.vx * player.vx + player.vz * player.vz < SLOW_PLAYER * SLOW_PLAYER) add(player.x, player.z, player.fx, player.fz, player.halfW, player.halfL, -player.halfL);
    if (p.mode === CROSS) {
      for (const m of movers) {
        if (m.vx * m.vx + m.vz * m.vz < 1 && m.shape) add(m.x, m.z, Math.sin(m.heading), Math.cos(m.heading), m.shape.xHalf, m.shape.zFront, m.shape.zRear);
      }
    }
    return boxes;
  }

  // The player, walking about as one of them
  const onFoot = { x: 0, z: 0, vx: 0, vz: 0, fall: null, party: null };
  const onFootNear = (p, r) => player.active && mode === 'person' && Math.abs(onFoot.x - p.x) < r && Math.abs(onFoot.z - p.z) < r;
  const choice = { x: 0, z: 0, turn: 0 };

  // Chooses the velocity p goes for next: towards (tx, tz) at up to `pace`, round everyone in the way
  function headFor(p, tx, tz, pace) {
    const dx = tx - p.x, dz = tz - p.z, d = Math.hypot(dx, dz);
    if (d < 0.02 || pace < 0.02) { p.wishX = p.wishZ = p.turn = 0; return; }
    let count = gather(p, p.x, p.z, GRID);
    if (onFootNear(p, GRID)) around[count++] = onFoot;
    gatherBoxes(p);
    ground.p = p;
    ground.half = p.crossing ? (boxes.length ? 4 : p.crossing.width / 2 + 0.35) : 0;
    steer(p, dx / d, dz / d, d, pace, around, count, boxes, open, p.stuck > 1.5, choice);
    p.wishX = choice.x;
    p.wishZ = choice.z;
    p.turn = choice.turn;
  }

  // How much faster or slower p goes to keep up with its party, (ex, ez) being its way
  function keepUp(p, ex, ez) {
    const members = p.party.members;
    if (members.length < 2) return 1;
    let ahead = 0, n = 0;
    for (const q of members) {
      if (q === p) continue;
      const row = members.length > 3 ? (Math.floor(p.place / 2) - Math.floor(q.place / 2)) * 0.95 : 0;
      ahead += (p.x - q.x) * ex + (p.z - q.z) * ez + row;
      n++;
    }
    ahead /= n;
    return ahead > 5 ? 0 : ahead > 0 ? Math.max(0.3, 1 - ahead * 0.35) : Math.min(1.3, 1 - ahead * 0.25);
  }

  // p's place across a way with `l` & `r` m of room to its left & right: its party's lane, its place in it, and no
  // further out than the room allows
  function across(p, l, r) {
    const party = p.party, n = party.members.length, abreast = n > 3 ? 2 : n;
    let offset = 0;
    if (n > 1) {
      const k = n > 3 ? p.place % 2 : p.place;
      offset = (k - (abreast - 1) / 2) * Math.min(SHOULDER, Math.max(0, (l + r - 0.5) / abreast));
    }
    const edge = Math.min(0.15, (l + r) * 0.2);
    const reach = Math.max(0, l + r - edge * 2 - (abreast - 1) * SHOULDER);
    const lane = -l + edge + reach * party.lane + Math.min((abreast - 1) * SHOULDER, l + r - edge * 2) / 2;
    return clamp(lane + offset, -l, r);
  }

  function decide(p) {
    const party = p.party;
    if (clock < p.avoidUntil) return;
    if (p.mode === STAND) { p.wishX = p.wishZ = 0; return; }
    if (p.mode === TO_SPOT) {
      const d = Math.hypot(p.spot.x - p.x, p.spot.z - p.z);
      if (d < 0.12 || (p.stuck > 2 && d < 1.2) || p.stuck > 6) {
        if (d < 1.2) {
          p.mode = STAND;
          p.yaw = p.spot.yaw;
        } else {
          moveOn(party);
        }
        p.wishX = p.wishZ = 0;
        return;
      }
      headFor(p, p.spot.x, p.spot.z, Math.min(party.speed, d * 1.1 + 0.12));
      return;
    }
    if (p.mode === WALK) {
      const leg = party.legs[p.leg];
      const dir = Math.sign(leg.to - leg.from) || 1, left = (leg.to - p.s) * dir;
      const next = party.legs[p.leg + 1];
      if (leg.way.block && clock >= party.stopAt && !party.stop) {
        considerStopping(party, p, leg);
        if (p.mode !== WALK) return decide(p);
      }
      if (next?.crossing && left < 14) lookAgain(party, p, leg);
      let ahead = clamp(1.4 + p.v * 1.1, 1.6, 3.2), tx = 0, tz = 0;
      for (const most = Math.min(ahead + 7, Math.max(left, 0)); ; ahead += 1) {
        routes.at(leg.way, p.s + dir * Math.min(ahead, most), aim);
        const lat = across(p, dir > 0 ? aim.left : aim.right, dir > 0 ? aim.right : aim.left) * dir;
        tx = aim.x - aim.uz * lat;
        tz = aim.z + aim.ux * lat;
        // (on the inside of a corner, the place beside a point just round it lies behind: further on, then)
        if (ahead >= most || ((tx - p.x) * aim.ux + (tz - p.z) * aim.uz) * dir > 1) break;
      }
      const d = Math.hypot(tx - p.x, tz - p.z) || 1;
      headFor(p, tx, tz, party.speed * easy(p) * keepUp(p, (tx - p.x) / d, (tz - p.z) / d));
      return;
    }
    // at a crosswalk or on it
    if (p.mode === CURB_SIDE && !p.going) {
      if (!p.slot) takeSlot(p);
      if (!p.slot) { // the corner is full: wait behind them
        p.wishX = p.wishZ = 0;
        return;
      }
      const d = Math.hypot(p.slot.x - p.x, p.slot.z - p.z);
      if (d < 0.15 || (p.stuck > 1.5 && d < 2.5)) p.wishX = p.wishZ = 0;
      else headFor(p, p.slot.x, p.slot.z, Math.min(party.speed, d * 1.1 + 0.12));
      return;
    }
    const c = p.crossing, half = c.width / 2 - 0.25, n = party.members.length;
    // keeping right, each party in its own lane
    const lane = clamp((party.lane - 0.5) * 2 * half + (n > 1 ? (p.place % 2 - 0.5) * SHOULDER : 0), -half, half) * p.dir;
    const t = clamp(p.t + p.dir * 2.6, 0, p.len);
    const hurry = walkOn(p) ? 1.05 : 1.25;
    headFor(p, p.ax + p.ux * t - p.uz * lane, p.az + p.uz * t + p.ux * lane, party.speed * hurry * Math.max(0.75, keepUp(p, p.ux * p.dir, p.uz * p.dir)));
  }
  // (an easier pace where it's busy)
  const easy = (p) => clamp(1.08 - 0.07 * p.busy, 0.82, 1);

  // How far p has got along its way: the point of it beside them
  function follow(p) {
    const party = p.party;
    const leg = party.legs[p.leg];
    const dir = Math.sign(leg.to - leg.from) || 1;
    const o = routes.at(leg.way, p.s, aim);
    const off = (p.x - o.x) * (p.x - o.x) + (p.z - o.z) * (p.z - o.z);
    p.s += clamp((p.x - o.x) * o.ux + (p.z - o.z) * o.uz, -0.6, 0.6);
    if (off > 0.5) {
      // cutting a corner, the way beyond it may be nearer already
      for (let d = 1.5, nearest = off; d <= 6; d += 0.75) {
        if ((leg.to - p.s) * dir < d) break;
        routes.at(leg.way, p.s + dir * d, aim);
        const sq = (p.x - aim.x) * (p.x - aim.x) + (p.z - aim.z) * (p.z - aim.z);
        if (sq < nearest) { p.s += dir * d; break; }
      }
    }
    const left = (leg.to - p.s) * dir, next = party.legs[p.leg + 1];
    if (left < (next?.crossing ? AT_CURB : leg.way.block ? 3 : 0.6)) {
      nextLeg(p);
      // at the end of a stroll they stop for a while
      if (party.place.plaza && !party.legs[p.leg].way?.block && p.place === 0 && !party.stop && party.members.every((q) => q.mode === WALK && !q.fall)) stopAround(party, p.x, p.z);
    }
  }

  const walkedNodes = [];
  function walk(p, dt) {
    const party = p.party, avoiding = clock < p.avoidUntil;
    // what has changed since the last frame
    if (p.node) {
      p.t = (p.x - p.ax) * p.ux + (p.z - p.az) * p.uz;
      const s = curbProgress(p);
      if (p.mode === CURB_SIDE) {
        const go = walkOn(p);
        if (!go) p.walkAt = -1;
        else if (p.walkAt < 0) p.walkAt = clock + party.walkDelay * (0.7 + 0.6 * prand(p.index, 11));
        // React to WALK independently of the vehicles still clearing the crossing.
        const going = go && (avoiding || clock >= p.walkAt) && mayCross(p) && !playerComing(p);
        if (going !== p.going) {
          p.going = going;
          p.thinkAt = clock;
          p.stuck = 0;
          if (going) releaseSlot(p);
        }
        if (s > KERB + 0.25 && (going || avoiding)) {
          p.mode = CROSS;
          releaseSlot(p);
        }
      } else if (s > p.len - 1.1) {
        nextLeg(p);
        p.thinkAt = clock;
      }
    }
    if (p.mode === STAND && party.stop) {
      if (!party.stop.until) {
        if (party.members.every((q) => q.mode === STAND || q.fall)) party.stop.until = clock + party.stop.time;
      } else if (clock >= party.stop.until) {
        moveOn(party);
      }
    }

    const fdx = p.x - focusX, fdz = p.z - focusZ, distSq = fdx * fdx + fdz * fdz;
    if (clock >= p.thinkAt) {
      p.thinkAt = clock + (distSq < 1600 ? 0.1 : distSq < 14400 ? 0.18 : 0.32) * (0.85 + Math.random() * 0.3);
      p.busy = crowdDensity(p.x, p.z);
      if (p.mode === WALK) follow(p);
      unmix(p);
      decide(p);
    }

    // towards the velocity it chose, no faster than legs allow
    const wish = Math.sqrt(p.wishX * p.wishX + p.wishZ * p.wishZ);
    const most = (avoiding ? (wish < p.v ? ESCAPE_BRAKE : ESCAPE_ACCEL) : wish < p.v ? BRAKE : ACCEL) * dt;
    const ax = p.wishX - p.vx, az = p.wishZ - p.vz, change = Math.sqrt(ax * ax + az * az);
    const k = change > most ? most / change : 1;
    p.vx += ax * k;
    p.vz += az * k;
    if (wish === 0 && p.vx * p.vx + p.vz * p.vz < 0.0025) p.vx = p.vz = 0;
    let nx = p.x + p.vx * dt, nz = p.z + p.vz * dt;
    ground.p = p;
    ground.half = p.crossing ? (avoiding || boxes.length ? 4 : p.crossing.width / 2 + 0.6) : 0;
    if (!open(nx, nz) && open(p.x, p.z)) {
      // along whatever is in the way
      if (open(nx, p.z)) { nz = p.z; p.vz = 0; }
      else if (open(p.x, nz)) { nx = p.x; p.vx = 0; }
      else { nx = p.x; nz = p.z; p.vx = p.vz = 0; }
    }
    p.x = nx;
    p.z = nz;
    p.v = Math.sqrt(p.vx * p.vx + p.vz * p.vz);
    p.stuck = p.v < 0.2 && p.mode !== STAND && !(p.mode === CURB_SIDE && !p.going && (!p.slot || Math.hypot(p.slot.x - p.x, p.slot.z - p.z) < 0.2)) ? p.stuck + dt : Math.max(0, p.stuck - dt * 2);
    if (p.stuck > 9 && p.mode === WALK) {
      // no way through: somewhere else, starting back the way it came
      p.stuck = 0;
      const leg = party.legs[p.leg];
      if (leg.way.block && party.members.length === 1) {
        const back = -Math.sign(leg.to - leg.from) || 1;
        party.legs.length = p.leg;
        party.legs.push({ way: leg.way, from: p.s, to: leg.way.closed ? p.s + back * 20 : back > 0 ? leg.way.len : 0, crossing: null, dir: 0 });
        party.goal = null;
      } else if (party.members.length > 1) {
        goAlone(p, leg);
      } else {
        party.legs.length = p.leg;
        stroll(party, p);
        p.s = 0;
      }
    }

    p.waiting = p.mode === CURB_SIDE && !p.going && p.v < 0.3;
    if (p.node && (p.mode === CROSS || (p.waiting && p.node.signal && walkOn(p)))) {
      p.coord = p.x * p.ux + p.z * p.uz;
      if (!p.node.walkers.length) walkedNodes.push(p.node);
      p.node.walkers.push(p);
    }
  }

  // p gives up on its party (it can't get to them)
  function goAlone(p, leg) {
    const old = p.party;
    leaveParty(p);
    p.party = { ...old, members: [p], legs: old.legs.slice(p.leg), stop: null, looked: null, goal: old.goal };
    p.place = 0;
    p.leg = 0;
    if (!p.party.legs.length) p.party.legs.push(leg);
  }

  // Two walking into each other all the same give way a little, whatever they are doing (as people do for the player)
  function unmix(p) {
    let count = gather(p, p.x, p.z, 0.45);
    if (onFootNear(p, 0.45)) around[count++] = onFoot;
    for (let i = 0; i < count; i++) {
      const q = around[i];
      if (q.fall) continue;
      let dx = p.x - q.x, dz = p.z - q.z;
      const d = Math.hypot(dx, dz) || 1e-3;
      if (d < 1e-2) { dx = p.index - (q.index ?? -1); dz = 0.1; }
      const push = Math.min(0.06, (0.45 - d) * 0.5) / Math.max(d, 0.05);
      const nx = p.x + dx * push, nz = p.z + dz * push;
      ground.p = p;
      if (open(nx, nz)) { p.x = nx; p.z = nz; }
    }
  }

  // ---- Out of the way of the player's vehicle -------------------------------------------------------------------
  // When the vehicle, going on as it does, would touch p walking at (vx, vz): seconds, or Infinity if not within
  // LOOKAHEAD. It speeds up to that first, and stops after `room` m
  function contactTime(p, vx, vz, room, accel) {
    const halfW = player.halfW + 0.45, halfL = player.halfL + 0.45, step = 0.25;
    let x = (p.x - player.x) * player.fz - (p.z - player.z) * player.fx, z = (p.x - player.x) * player.fx + (p.z - player.z) * player.fz;
    const px = player.vx * player.fz - player.vz * player.fx, pz = player.vx * player.fx + player.vz * player.fz;
    let cx = p.vx, cz = p.vz, moved = 0;
    for (let time = 0; time < LOOKAHEAD; time += step) {
      const ax = vx - cx, az = vz - cz, change = Math.hypot(ax, az), k = change > accel * step ? (accel * step) / change : 1;
      const mx = cx + ax * k * 0.5, mz = cz + az * k * 0.5;
      cx += ax * k;
      cz += az * k;
      const go = moved < room ? step : 0;
      moved += Math.hypot(mx, mz) * step;
      const sx = (mx * player.fz - mz * player.fx) * go - px * step, sz = (mx * player.fx + mz * player.fz) * go - pz * step;
      let enter = 0, exit = 1;
      for (let axis = 0; axis < 2; axis++) {
        const pos = axis ? z : x, delta = axis ? sz : sx, extent = axis ? halfL : halfW;
        if (Math.abs(delta) < 1e-6) {
          if (Math.abs(pos) > extent) { exit = -1; break; }
        } else {
          const a = (-extent - pos) / delta, b = (extent - pos) / delta;
          enter = Math.max(enter, Math.min(a, b));
          exit = Math.min(exit, Math.max(a, b));
        }
      }
      if (enter <= exit) return time + enter * step;
      x += sx;
      z += sz;
    }
    return Infinity;
  }

  function avoidPlayer(p) {
    if (!pedRange) { p.avoidUntil = 0; return; }
    const dx = p.x - player.x, dz = p.z - player.z;
    if (dx * dx + dz * dz > pedRange * pedRange || clock < p.avoidCheck) return;
    p.avoidCheck = clock + 0.12;
    const speedSq = player.vx * player.vx + player.vz * player.vz;
    // A standing or creeping vehicle is walked round (steer), not run from
    if (clock >= p.avoidUntil && speedSq < SLOW_PLAYER * SLOW_PLAYER) return;
    // (some notice late, most of all with their back to it)
    const running = clock < p.avoidUntil, behind = dx * Math.sin(p.yaw) + dz * Math.cos(p.yaw) > 0;
    if (contactTime(p, p.wishX, p.wishZ, Infinity, running ? ESCAPE_ACCEL : ACCEL) > (running ? LOOKAHEAD : p.alert * (behind ? 0.6 : 1))) return;
    // The way out that keeps clear of it longest, standing still included; of those as good, the one straight away
    // from its path
    ground.p = p;
    ground.half = 4;
    const side = Math.sign(dx * player.vz - dz * player.vx) || 1, speed = Math.sqrt(speedSq) || 1;
    const outX = (side * player.vz) / speed, outZ = (-side * player.vx) / speed;
    let best = contactTime(p, 0, 0, Infinity, ESCAPE_BRAKE), bestX = 0, bestZ = 0;
    if (best < Infinity || p.mode === CROSS) {
      let bestScore = Math.min(best, LOOKAHEAD) - 0.4;
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2, ux = outX * Math.cos(a) - outZ * Math.sin(a), uz = outX * Math.sin(a) + outZ * Math.cos(a);
        let room = 0;
        while (room < 5 && open(p.x + ux * (room + 0.4), p.z + uz * (room + 0.4))) room += 0.4;
        if (room < 0.4) continue;
        const time = contactTime(p, ux * ESCAPE_SPEED, uz * ESCAPE_SPEED, room, ESCAPE_ACCEL);
        const score = Math.min(time, LOOKAHEAD) + 0.15 * Math.cos(a) + 0.02 * room;
        if (score > bestScore) { bestScore = score; best = time; bestX = ux * ESCAPE_SPEED; bestZ = uz * ESCAPE_SPEED; }
      }
    }
    if (p.party.stop) moveOn(p.party);
    releaseSlot(p);
    p.wishX = bestX;
    p.wishZ = bestZ;
    p.avoidSpeed = Math.hypot(bestX, bestZ);
    p.avoidUntil = clock + 0.6;
    p.thinkAt = p.avoidUntil;
  }

  // ---- Drawing them ---------------------------------------------------------------------------------------------
  // Walking surface around a pedestrian: the sidewalk they are on, and the road between the curbs of a crosswalk
  // (the rig steps down and up the curbs)
  const SIDEWALK_Y = 0.22;
  const CROSSWALK_Y = 0.012;
  function levelOf(place, x, z) {
    if (!(place.y === place.y)) place.y = clamp(world.ground(x, z), SIDEWALK_Y, 0.5);
    return place.y;
  }
  function pedGround(p, x, z) {
    if (p.node) {
      const t = (x - p.ax) * p.ux + (z - p.az) * p.uz;
      return t > CURB && t < p.len - CURB ? CROSSWALK_Y : SIDEWALK_Y;
    }
    return p.level;
  }

  // Visible people (and hidden ones within footstep range) advance their gait; only those the camera may see
  // solve their bone transforms and are drawn, the far ones with the light LOD.
  function renderPed(p, dt) {
    const draw = !hasView || visible(p.x, p.z, 7);
    const dx = p.x - focusX, dz = p.z - focusZ;
    const distSq = dx * dx + dz * dz;
    if (!draw && distSq > 2500) {
      p.rig.placed = false;
      return;
    }
    const party = p.party, leg = party.legs[p.leg];
    p.level = leg?.way?.block ? (leg.way.y === leg.way.y ? leg.way.y : (leg.way.y = levelOf({ y: NaN }, p.x, p.z))) : party.place.plaza ? levelOf(party.place, p.x, p.z) : SIDEWALK_Y;
    let heading = p.yaw;
    if (p.v > 0.22) heading = p.yaw = Math.atan2(p.vx, p.vz);
    else if (p.mode === CURB_SIDE && !p.going) heading = p.yaw = Math.atan2(p.ux * p.dir, p.uz * p.dir) + (prand(p.index, 12) - 0.5) * 0.7;
    // Stood together they take turns to speak, a few seconds each
    const n = party.members.length, talk = n > 1 && p.mode === STAND && party.stop;
    p.rig.talking = talk ? (Math.floor((clock + party.taste * 9) / 2.8) % n === p.place ? 1 : 0) : -1;
    p.rig.waiting = p.v < 0.2;
    p.rig.update(dt, p.x, p.z, heading, pedGround, p, 0, draw);
    if (draw) pedCrowd.add(p.rig, Math.sqrt(distSq));
  }

  function update(dt, elapsed, x, z, jump, view, activeMode) {
    clock = elapsed;
    focusX = x;
    focusZ = z;
    hasView = view;
    mode = activeMode;
    pedRange = player.active && (activeMode === 'car' || activeMode === 'cyclist') && player.entity.position.y > -1
      ? Math.sqrt(player.vx * player.vx + player.vz * player.vz) * LOOKAHEAD + player.halfL + 6 : 0;
    onFoot.x = player.x;
    onFoot.z = player.z;
    onFoot.vx = player.vx;
    onFoot.vz = player.vz;
    rebuildGrid();
    refreshPlaces();
    layOut(jump ? JUMP_RADIUS : 0);

    for (const n of walkedNodes) n.walkers.length = 0;
    walkedNodes.length = 0;
    // (arriving somewhere, the people around are there at once, those further off within a second or two)
    let budget = jump ? Math.round(pedTarget * 0.28) : 6;
    const keepRadius = jump ? NEAR_RADIUS : PED_RADIUS;
    for (let scanned = 0; scanned < NUM_PEDS && budget > 0; scanned++) {
      const p = peds[pedCursor];
      pedCursor = (pedCursor + 1) % NUM_PEDS;
      const dx = p.x - focusX, dz = p.z - focusZ, distSq = dx * dx + dz * dz;
      if (p.placed && distSq > keepRadius * keepRadius) takeAway(p);
      if (p.index >= pedTarget) {
        // a quieter area has fewer people out: the spares leave where nobody sees them go
        if (p.placed && (jump || distSq > PED_SPAWN_DISTANCE * PED_SPAWN_DISTANCE || (hasView && !visible(p.x, p.z, 7)))) takeAway(p);
        continue;
      }
      if (p.placed) continue;
      budget--;
      spawn(p, jump ? 0 : 60, jump ? JUMP_RADIUS : PED_RADIUS - 10, !jump);
    }
    fallen.length = 0;
    for (let i = 0; i < NUM_PEDS; i++) {
      const p = peds[i];
      if (!p.placed) continue;
      if (p.fall) fallen.push(p);
      else avoidPlayer(p);
    }
    for (let m = 0; m < movers.length; m++) movers[m].dt = dt;
    pedCrowd.begin();
    for (let i = 0; i < NUM_PEDS; i++) {
      const p = peds[i];
      if (!p.placed) continue;
      if (p.fall) {
        updateFall(p, dt);
        continue;
      }
      walk(p, dt);
      const hit = movers.length ? struck(p) : null;
      if (hit) {
        knockDown(p, hit);
        updateFall(p, dt);
        continue;
      }
      renderPed(p, dt);
    }
    pedCrowd.end();
  }

  // =========================================================================
  // FALLS
  // =========================================================================
  // The world a ragdoll lands in (traffic.js passes the game's: the ground's height, and the buildings & street
  // furniture to bounce off), by default just the curb islands
  let world = {
    ground: (x, z) => (blockAt(x, z) ? SIDEWALK_Y : 0),
    colliders: null,
    contact: () => false
  };
  const fallen = []; // who is down (or getting up, or walking back) this frame: traffic stops for them
  const _points = new Float64Array(17 * 3);
  const _bind = new Float64Array(17 * 3);
  const _local = { x: 0, y: 0, z: 0 };
  const worldGround = (owner, x, z) => world.ground(x, z);
  let onHit = null; // told who was knocked down by which vehicle (for the thud)

  // The vehicle (if any) driving into p hard enough to knock it down: one of its joints inside the vehicle's body
  function struck(p) {
    const rig = p.rig;
    if (!rig.placed) return null;
    let posed = false;
    for (let m = 0; m < movers.length; m++) {
      const mv = movers[m];
      if (!mv.knocks) continue;
      const dx = p.x - mv.x, dz = p.z - mv.z, reach = mv.shape.reach + 0.6;
      if (dx * dx + dz * dz > reach * reach) continue;
      // within arm's reach of its footprint
      moverLocal(mv, 1, p.x, 1, p.z, _local);
      const shape = mv.shape;
      if (Math.abs(_local.x) > shape.xHalf + 0.9 || _local.z > shape.zFront + 0.9 || _local.z < shape.zRear - 0.9) continue;
      const rvx = mv.vx + mv.yawRate * dz - rig.vx, rvz = mv.vz - mv.yawRate * dx - rig.vz;
      if (rvx * rvx + rvz * rvz < KNOCK_SPEED * KNOCK_SPEED) continue;
      if (!posed) {
        // the pose is the last one drawn: one out of view (still stepping its feet) is posed now
        if (hasView && !visible(p.x, p.z, 7)) {
          if (p.fall) return null;
          rig.solve();
        }
        rig.ragdollPoints(_points);
        posed = true;
      }
      for (let k = 0; k < 17; k++) {
        moverLocal(mv, 1, _points[k * 3], _points[k * 3 + 1], _points[k * 3 + 2], _local);
        if (mv.shape.inside(_local.x, _local.y, _local.z, k === RAGDOLL_POINTS.HEAD ? 0.1 : 0.06)) return mv;
      }
    }
    return null;
  }

  // p goes limp where it stands (or gets up), as it moves; the vehicle does the rest
  function knockDown(p, mover) {
    if (p.party.stop) moveOn(p.party);
    releaseSlot(p);
    const rig = p.rig;
    const ragdoll = p.ragdoll || (p.ragdoll = new Ragdoll());
    if (!p.fall || p.fall.mode !== 'tumble') {
      rig.ragdollPoints(_points);
      const vx = p.fall ? 0 : rig.vx, vz = p.fall ? 0 : rig.vz;
      ragdoll.start(_points, rig.ragdollBind(_bind), rig.s, vx, 0, vz);
      // the blow flings the limbs: legs swept along, arms thrown back
      ragdoll.kick(mover.vx - vx, mover.vz - vz, Math.hypot(mover.vx - vx, mover.vz - vz));
    }
    ragdoll.wake();
    const f = p.fall || (p.fall = p.fallState || (p.fallState = { mode: '', time: 0, lie: 0, start: 0, x: 0, z: 0, yaw: 0, ground: 0, rise: null, pose: null }));
    f.mode = 'tumble';
    f.time = 0;
    f.lie = 0;
    p.v = p.vx = p.vz = 0;
    p.waiting = p.going = false;
    p.walkAt = -1;
    if (onHit) onHit(p, mover);
  }

  function updateFall(p, dt) {
    if (p.fall.mode !== 'tumble' && movers.length) {
      // getting up, or on its way back: it can be knocked down again
      const hit = struck(p);
      if (hit) knockDown(p, hit);
    }
    const f = p.fall, rig = p.rig, ragdoll = p.ragdoll;
    const dx = p.x - focusX, dz = p.z - focusZ;
    const distSq = dx * dx + dz * dz;
    const draw = !hasView || visible(p.x, p.z, 7);
    f.time += dt;
    if (f.mode === 'tumble') {
      if (distSq < RAGDOLL_RANGE * RAGDOLL_RANGE) ragdoll.step(dt, world, movers);
      p.x = ragdoll.pelvisX;
      p.z = ragdoll.pelvisZ;
      if (draw) rig.fromRagdoll(ragdoll.x);
      // lie still a while (not on top of a car, nor under one), then get up
      f.lie = ragdoll.asleep ? f.lie + dt : 0;
      const wait = Math.min(LIE_MAX, LIE_MIN + ragdoll.impact * 0.22);
      if ((f.lie > wait || f.time > LIE_LIMIT) && !ragdoll.contact.includes(2) && !ragdoll.covered(movers)) startRise(p);
    } else if (f.mode === 'rise') {
      const t = clock - f.start;
      const rise = f.rise;
      if (t >= rise.duration) {
        // standing: where it got up, a little ahead of where it lay
        const ahead = rise.forward * rig.s;
        p.x = f.x + Math.sin(f.yaw) * ahead;
        p.z = f.z + Math.cos(f.yaw) * ahead;
        f.mode = 'return';
        f.time = 0;
        wayBack(p, f);
        rig.update(dt, p.x, p.z, f.yaw, worldGround, p, 0, draw);
      } else {
        rig.rise(t, f.x, f.z, f.yaw, f.ground, rise);
        if (t < RISE_BLEND) rig.blendPose(f.pose, 1 - smoothstep(t / RISE_BLEND));
      }
    } else {
      // off the road first, or whatever they landed on, then on their way
      const ox = f.toX - p.x, oz = f.toZ - p.z, d = Math.hypot(ox, oz);
      ground.p = p;
      ground.half = p.crossing ? p.crossing.width / 2 : 0;
      if (open(p.x, p.z) || d < 0.1 || f.time > 20) {
        p.fall = null;
        p.vx = p.vz = p.v = p.wishX = p.wishZ = 0;
        p.stuck = 0;
        p.avoidUntil = 0;
        p.thinkAt = clock + 0.4;
      } else {
        const step = Math.min(d, 1.05 * Math.min(1, f.time / 0.6) * dt);
        p.x += (ox / d) * step;
        p.z += (oz / d) * step;
      }
      rig.update(dt, p.x, p.z, d > 0.05 ? Math.atan2(ox, oz) : rig.yaw, worldGround, p, 0, draw);
    }
    if (draw) pedCrowd.add(rig, Math.sqrt(distSq));
  }

  // Where someone back on their feet gets onto their way again
  function wayBack(p, f) {
    const leg = p.party.legs[p.leg];
    if (leg.way) {
      p.s = routes.nearest(leg.way, p.x, p.z).s;
      const o = routes.at(leg.way, p.s, spotAt);
      f.toX = o.x;
      f.toZ = o.z;
      return;
    }
    const t = clamp((p.x - p.ax) * p.ux + (p.z - p.az) * p.uz, CURB, p.len - CURB);
    if (curbProgress(p) > CURB) p.mode = CROSS;
    f.toX = p.ax + p.ux * t;
    f.toZ = p.az + p.uz * t;
  }

  // From however the ragdoll lies: face down, pushing up off the ground (head first); face up, sitting up (feet first)
  function startRise(p) {
    const f = p.fall, rig = p.rig, ragdoll = p.ragdoll;
    rig.fromRagdoll(ragdoll.x);
    f.pose = f.pose || new Float32Array(rig.pose.length);
    f.pose.set(rig.pose);
    const prone = ragdoll.prone;
    const n = RAGDOLL_POINTS.NECK * 3;
    f.x = ragdoll.pelvisX;
    f.z = ragdoll.pelvisZ;
    const hx = ragdoll.x[n] - f.x, hz = ragdoll.x[n + 2] - f.z;
    f.yaw = prone ? Math.atan2(hx, hz) : Math.atan2(-hx, -hz);
    f.ground = world.ground(f.x, f.z);
    f.rise = prone ? PRONE_RISE : SUPINE_RISE;
    f.mode = 'rise';
    f.start = clock;
    f.time = 0;
  }

  const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

  return {
    peds, meshes: pedCrowd.meshes, update, fallen,
    setWorld(w) { world = w; },
    setHitListener(listener) { onHit = listener; }
  };
}

export { createPedestrianSystem };
