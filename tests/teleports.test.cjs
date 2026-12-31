const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (path) => readFileSync(join(__dirname, '..', path), 'utf8');
let TELEPORT_LOCATIONS, LANDMARK_SITES, blockAt, nearestRoads, getIslandBoundsAtZ;
test.before(async () => {
  ({ TELEPORT_LOCATIONS, LANDMARK_SITES, blockAt, nearestRoads, getIslandBoundsAtZ } = await import('../tools/local-fetch.mjs').then(() => import('../js/city-config.js')));
});

test('every teleport button has a destination on a real roadway inside Manhattan', () => {
  const buttons = [...read('index.html').matchAll(/data-teleport="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(Object.keys(TELEPORT_LOCATIONS).sort(), buttons.sort());
  for (const [name, point] of Object.entries(TELEPORT_LOCATIONS)) {
    assert.ok(Number.isFinite(point.heading), `${name} has a heading`);
    assert.equal(blockAt(point.x, point.z), null, `${name} lands outside building blocks`);
    const shore = getIslandBoundsAtZ(point.z);
    assert.ok(point.x > shore.westX + 8 && point.x < shore.eastX - 8, `${name} stays on the island`);
    const nearby = nearestRoads(point.x, point.z, 20);
    assert.ok(nearby.some(({ road, dist }) => dist < road.w / 2), `${name} lands within a street's width`);
  }
});

test('One World Trade Center arrives on Vesey Street facing the tower', () => {
  const point = TELEPORT_LOCATIONS.owtc;
  const tower = LANDMARK_SITES['One World Trade Center'];
  assert.ok(nearestRoads(point.x, point.z, 20).some(({ road, dist }) => road.name === 'Vesey St' && dist < 1));
  const distance = Math.hypot(tower.x - point.x, tower.z - point.z);
  assert.ok(distance > 100 && distance < 220, 'leave space for the tower view');
  const alignment = ((tower.x - point.x) * Math.sin(point.heading) + (tower.z - point.z) * Math.cos(point.heading)) / distance;
  assert.ok(alignment > 0.999, 'face the tower rather than the neighboring buildings');
});

test('picking a destination marks it, and teleporting there resets the arrival', () => {
  const source = read('js/interface.js');
  const start = source.indexOf('  function teleportTo(');
  const end = source.indexOf('  // The destination\'s name, whereabouts', start);
  assert.ok(start > 0 && end > start);
  const handlers = new Map();
  const calls = [];
  const landmark = { id: 'esb', short: 'Empire State', x: 10, z: 20 };
  const environment = {
    TELEPORT_LOCATIONS,
    TELEPORT_LANDMARKS: { empire: 'esb' },
    NYC_LANDMARKS: [landmark],
    controllerManager: { teleportActiveTo: (...args) => { calls.push(['teleport', ...args]); return { x: 0, z: 0 }; } },
    touchControls: { reset: () => calls.push(['touch']) },
    gamepadControls: { reset: () => calls.push(['gamepad']) },
    cameraSystem: { resetForTeleport: () => calls.push(['camera']) },
    selectCamera: (...args) => calls.push(['selectCamera', ...args]),
    closeMenu: () => calls.push(['close']),
    showPlace: () => {},
    byId: () => ({ focus() {} }),
    getLocationLabel: (x, z) => `${x}, ${z}`,
    allBlocks: [],
    NYCMapSystem: class {
      constructor({ onSelect }) { this.onSelect = onSelect; }
      centerOn() {}
    },
    teleportButtons: Object.keys(TELEPORT_LOCATIONS).map((key) => ({
      textContent: key,
      getAttribute: () => key,
      addEventListener: (_event, handler) => handlers.set(key, handler)
    }))
  };
  const { map, teleportToPlace } = vm.runInNewContext(
    `(() => {${source.slice(start, end)}; return { map: mapSystem, teleportToPlace }; })()`, environment);
  const arrival = (x, z, heading) => [
    ['teleport', x, z, heading], ['touch'], ['gamepad'], ['camera'], ['selectCamera', 'chase', true], ['close']
  ];
  for (const [name, point] of Object.entries(TELEPORT_LOCATIONS)) {
    calls.length = 0;
    handlers.get(name)();
    assert.deepEqual(calls, [], 'picking a destination does not move the player');
    assert.equal(map.waypoint.x, name === 'empire' ? landmark.x : point.x);
    teleportToPlace();
    assert.deepEqual(calls, arrival(point.x, point.z, point.heading));
    assert.equal(map.waypoint, null);
  }
  calls.length = 0;
  map.onSelect({ x: 100, z: 200, landmark: null });
  assert.equal(map.waypoint.name, '100, 200');
  teleportToPlace();
  assert.deepEqual(calls, arrival(100, 200, Math.PI));
  calls.length = 0;
  map.onSelect({ x: 10, z: 20, landmark });
  teleportToPlace();
  const { empire } = TELEPORT_LOCATIONS;
  assert.deepEqual(calls, arrival(empire.x, empire.z, empire.heading), 'a landmark on the map arrives on its preset street');
});
