const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { loadModule } = require('./module.cjs');

const load = (file, imports = {}) => loadModule(readFileSync(join(__dirname, '../../js', file), 'utf8'), { imports, globals: { performance } });
const random = load('random.js');
const steering = load('pedestrian-steering.js');

// A curb island of the test city: x0..x1 by z0..z1
function block(x0, x1, z0, z1) {
  return { minX: x0, maxX: x1, minZ: z0, maxZ: z1, poly: [{ x: x0, z: z0 }, { x: x1, z: z0 }, { x: x1, z: z1 }, { x: x0, z: z1 }] };
}
const box = (minX, maxX, minZ, maxZ) => ({ minX, maxX, minZ, maxZ });

// The real walk map, ways and people on a few blocks, without the city, a GPU or anyone but those a test puts there
// (`crowd`: let the system fill the sidewalks). `nodes` are junctions, see junction()
function sidewalks({ blocks, obstacles = [], plazas = [], nodes = [], crowd = false, player = { active: false }, movers, pedestrians, ragdoll, ...traffic }) {
  const blockAt = (x, z) => blocks.find((b) => x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ) || null;
  const { createWalkMap } = load('walk-map.js', { './city-config.js': { BLOCKS: blocks, getIslandBoundsAtZ: () => ({ westX: -1e4, eastX: 1e4 }) } });
  const routesModule = load('pedestrian-routes.js', { './road-network.js': { CROSSWALK: 3.35 } });
  const map = createWalkMap(obstacles, plazas);
  let routes = null; // the system's own
  const { createPedestrianSystem } = load('pedestrian-system.js', {
    './random.js': random,
    './city-config.js': { blockAt, BLOCKS: crowd ? blocks : [] },
    './pedestrian-steering.js': steering,
    './pedestrian-routes.js': { ...routesModule, createPedestrianRoutes: (...args) => (routes = routesModule.createPedestrianRoutes(...args)) },
    './ragdoll.js': ragdoll || { Ragdoll: class {}, RAGDOLL_POINTS: {}, moverLocal: () => {} },
    './pedestrians.js': pedestrians || {
      PersonRig: class { update() {} },
      PersonCrowd: class { meshes = []; begin() {} add() {} end() {} }
    }
  });
  const system = createPedestrianSystem({ nodes }, {
    player, map, plazas, movers, mayCross: () => true, walkOn: () => true, visible: () => false, nearView: () => false, ...traffic
  });
  for (const b of blocks) routes.around(b);

  // Puts person i on a way at s, going `dir`, `lane` (0 left to 1 right) across it, alone or with others (`party`)
  const place = (i, way, s, dir, { lane = 0.5, legs = null, party = null, speed = null } = {}) => {
    const p = system.peds[i], at = routes.at(way, s, {});
    const l = dir > 0 ? at.left : at.right, r = dir > 0 ? at.right : at.left, lat = -l + (l + r) * lane;
    const ux = at.ux * dir, uz = at.uz * dir;
    if (speed) p.speed = speed;
    if (!party) {
      party = {
        members: [], place: { plaza: false }, legs: legs || [{ way, from: s, to: s + dir * 1000, crossing: null, dir: 0 }], goal: null, lane,
        speed: p.speed, walkDelay: p.walkDelay, stop: null, stopAt: Infinity, looked: null, taste: 0
      };
    }
    p.place = party.members.length;
    party.members.push(p);
    Object.assign(p, { placed: true, party, s, leg: 0, x: at.x - uz * lat, z: at.z + ux * lat, vx: ux * party.speed, vz: uz * party.speed, v: party.speed, yaw: Math.atan2(ux, uz) });
    p.wishX = p.vx;
    p.wishZ = p.vz;
    return p;
  };
  let clock = 0;
  const advance = (seconds, { mode = 'person', x = 0, z = 0, step = 1 / 30, each = null } = {}) => {
    for (let t = 0; t < seconds; t += step) {
      clock += step;
      system.update(step, clock, x, z, clock === step, true, mode);
      if (each) each(step);
    }
  };
  return { system, map, routes, blockAt, place, advance, wayOf: (b) => routes.known(b)[0] };
}

// A junction with one crosswalk, over the road running along x at z = 0 between z = -half and half
function junction(x, half, signal = true) {
  const n = { x, z: 0, shape: null, signal, walkers: [], crossing: [0], approach: [null], arms: [{ side: 0, group: 0 }] };
  n.road = [{ from: n, len: 100, sx: x, sz: 0, dx: 1, dz: 0, clx: 0, clz: 1, half }];
  return n;
}

const apart = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

module.exports = { block, box, sidewalks, junction, apart, load };
