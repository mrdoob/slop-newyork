const assert = require('node:assert/strict');
const test = require('node:test');

let bearingOf, turnTo, formatDistance;
test.before(async () => {
  ({ bearingOf, turnTo, formatDistance } = await import('../tools/local-fetch.mjs').then(() => import('../js/compass.js')));
});

test('bearings are true: the grid runs 29 degrees east of north', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 0.5, `${a} should be about ${b}`);
  close(bearingOf(0, -1), 29); // uptown
  close(bearingOf(1, 0), 119); // crosstown, east
  close(bearingOf(0, 1), 209); // downtown
  close(bearingOf(-1, 0), 299); // crosstown, west
});

test('turns take the short way round', () => {
  assert.equal(turnTo(350, 10), 20);
  assert.equal(turnTo(10, 350), -20);
  assert.equal(turnTo(90, 180), 90);
});

test('distances read in feet nearby and in miles beyond', () => {
  assert.equal(formatDistance(100), '350 ft');
  assert.equal(formatDistance(1064), '0.7 mi');
});
