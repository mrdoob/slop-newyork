const assert = require('node:assert/strict');
const test = require('node:test');
const { load } = require('./helpers/sidewalks.cjs');

const { avenueSign, streetSign } = load('street-lights.js', {
  'three/webgpu': {}, 'three/tsl': {}, 'three/addons/utils/BufferGeometryUtils.js': {}, './tsl-materials.js': {}, './modelling.js': { stuff: () => ({}) }, './sidewalk-models.js': {},
  './city-config.js': { SIGNAL_TIMING: {}, CENTRAL_PARK_BOUNDS: { minZ: -5000, maxZ: -1000 } }
});
const SOUTH = 2700; // 14th Street

test('an avenue goes by its local name', () => {
  const eighth = { id: '8', name: '8th Ave / Central Park W' }, york = { id: 'york', name: 'York Ave / Ave A' };
  assert.deepEqual([-6000, -3000, 500].map((z) => avenueSign(eighth, z, SOUTH)), ['F Douglass Blvd', 'Central Pk W', '8 Av']);
  assert.deepEqual([-2000, 3500].map((z) => avenueSign(york, z, SOUTH)), ['York Av', 'Av A']);
  assert.equal(avenueSign({ id: 'lex', name: 'Lexington Ave' }, 0, SOUTH), 'Lexington Av');
  assert.equal(avenueSign({ id: '7', name: '7th Ave / Broadway' }, 0, SOUTH), '7 Av');
});

test('a numbered street is East or West of 5th Avenue', () => {
  const street = { number: 42, name: '42nd St' };
  assert.deepEqual([streetSign(street, false), streetSign(street, true)], ['W 42 St', 'E 42 St']);
  assert.equal(streetSign({ name: 'Canal St (Holland Tunnel)' }, true), 'Canal St');
});
