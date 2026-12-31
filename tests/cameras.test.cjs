const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

const source = readFileSync(join(__dirname, '../js/cameras.js'), 'utf8');

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { return this.set(v.x, v.y, v.z); }
  add(v) { return this.set(this.x + v.x, this.y + v.y, this.z + v.z); }
  sub(v) { return this.set(this.x - v.x, this.y - v.y, this.z - v.z); }
  subVectors(a, b) { return this.copy(a).sub(b); }
  lerp(v, t) { return this.set(this.x + (v.x - this.x) * t, this.y + (v.y - this.y) * t, this.z + (v.z - this.z) * t); }
}

class PerspectiveCamera {
  constructor(fov, aspect) {
    this.fov = fov;
    this.aspect = aspect;
    this.position = new Vector3();
    this.target = new Vector3();
  }
  updateProjectionMatrix() {}
  lookAt(v) { this.target.copy(v); }
}

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    dispatch(type, event = {}) {
      for (const listener of listeners.get(type) || []) listener(event);
    }
  };
}

function cameraHarness(entity = {
  position: new Vector3(0, 0, 100), heading: 0, speed: 0, type: 'car',
  chaseDistance: 6.9, chaseHeight: 2.12, cameraTargetOffset: new Vector3(0, 1, 0)
}) {
  const window = eventTarget();
  const document = { ...eventTarget(), hidden: false };
  const canvas = { ...eventTarget(), style: {} };
  const controls = eventTarget();
  const captured = new Set();
  canvas.setPointerCapture = (id) => captured.add(id);
  canvas.hasPointerCapture = (id) => captured.has(id);
  canvas.releasePointerCapture = (id) => {
    captured.delete(id);
    canvas.dispatch('lostpointercapture', { pointerId: id });
  };
  window.innerWidth = 1600;
  window.innerHeight = 900;
  const { CameraSystem } = loadModule(source, {
    globals: { window, document },
    imports: { 'three/webgpu': { Vector3, PerspectiveCamera }, './landmarks.js': {}, './park-ground.js': { parkTerrainHeight: () => null, parkGroundHeight: () => null } }
  });
  const camera = new CameraSystem(canvas, { getActiveEntity: () => entity });
  return {
    camera, canvas, controls, window, document, captured, entity,
    pointer(target, type, id, x, y = 0, pointerType = 'touch', button = 0) {
      const event = {
        pointerId: id, clientX: x, clientY: y, pointerType, button,
        prevented: false, preventDefault() { this.prevented = true; }
      };
      // Captured pointers keep reaching the canvas after moving over the controls.
      (captured.has(id) ? canvas : target).dispatch(type, event);
      window.dispatch(type, event);
      return event;
    }
  };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should equal ${expected}`);
}

test('UI touches neither move nor release an active canvas orbit', () => {
  const h = cameraHarness();
  assert.equal(h.canvas.style.touchAction, 'none');
  h.pointer(h.controls, 'pointerdown', 1, 20);
  h.pointer(h.canvas, 'pointerdown', 2, 100);
  assert.equal(h.captured.has(1), false);
  assert.equal(h.captured.has(2), true);

  h.pointer(h.controls, 'pointermove', 1, 300);
  close(h.camera.orbitYawOffset, 0);
  h.pointer(h.controls, 'pointerup', 1, 300);
  assert.equal(h.camera.isDragging, true);
  h.pointer(h.controls, 'pointermove', 2, 110);
  close(h.camera.orbitYawOffset, -0.065);
  h.pointer(h.controls, 'pointerup', 2, 110);
  assert.equal(h.camera.isDragging, false);
});

test('two canvas touches pinch without orbiting and one remaining touch resumes smoothly', () => {
  const h = cameraHarness();
  h.pointer(h.canvas, 'pointerdown', 1, 0);
  h.pointer(h.canvas, 'pointerdown', 2, 100);
  h.pointer(h.canvas, 'pointermove', 2, 200);
  close(h.camera.zoomMultiplier, 0.5);
  close(h.camera.orbitYawOffset, 0);
  close(h.camera.orbitPitchOffset, 0.09);
  h.pointer(h.canvas, 'pointermove', 1, 100);
  close(h.camera.zoomMultiplier, 1);
  h.pointer(h.canvas, 'pointerup', 2, 200);
  h.pointer(h.canvas, 'pointermove', 1, 110);
  close(h.camera.orbitYawOffset, -0.065);
  close(h.camera.zoomMultiplier, 1);
});

test('extra fingers are ignored and coincident pinch points keep zoom finite', () => {
  const h = cameraHarness();
  h.pointer(h.canvas, 'pointerdown', 1, 0);
  h.pointer(h.canvas, 'pointerdown', 2, 100);
  h.pointer(h.canvas, 'pointerdown', 3, 300);
  h.pointer(h.canvas, 'pointermove', 3, 500);
  close(h.camera.zoomMultiplier, 1);
  h.pointer(h.canvas, 'pointermove', 2, 0);
  h.pointer(h.canvas, 'pointermove', 2, 10);
  assert.equal(Number.isFinite(h.camera.zoomMultiplier), true);
  h.pointer(h.canvas, 'pointerup', 3, 500);
  assert.equal(h.camera.isDragging, true);
});

for (const interruption of ['pointercancel', 'lostpointercapture', 'blur', 'hidden']) {
  test(`${interruption} ends capture without a stuck drag or jump on the next gesture`, () => {
    const h = cameraHarness();
    h.pointer(h.canvas, 'pointerdown', 1, 0);
    h.pointer(h.canvas, 'pointermove', 1, 10);
    if (interruption === 'blur' || interruption === 'hidden') h.pointer(h.canvas, 'pointerdown', 3, 100);
    if (interruption === 'blur') h.window.dispatch('blur');
    else if (interruption === 'hidden') {
      h.document.hidden = true;
      h.document.dispatch('visibilitychange');
    } else if (interruption === 'lostpointercapture') h.canvas.releasePointerCapture(1);
    else h.pointer(h.canvas, interruption, 1, 10);
    assert.equal(h.camera.isDragging, false);
    assert.equal(h.captured.size, 0);
    h.pointer(h.canvas, 'pointermove', 1, 500);
    close(h.camera.orbitYawOffset, -0.065);
    h.pointer(h.canvas, 'pointerdown', 2, 600);
    h.pointer(h.canvas, 'pointermove', 2, 610);
    close(h.camera.orbitYawOffset, -0.13);
  });
}

test('cancelling one pinch pointer leaves the other ready for orbit', () => {
  const h = cameraHarness();
  h.pointer(h.canvas, 'pointerdown', 1, 0);
  h.pointer(h.canvas, 'pointerdown', 2, 100);
  h.pointer(h.canvas, 'pointermove', 1, 20);
  h.pointer(h.canvas, 'pointercancel', 2, 100);
  assert.equal(h.camera.isDragging, true);
  h.pointer(h.canvas, 'pointermove', 1, 30);
  close(h.camera.orbitYawOffset, -0.065);
});

test('mouse orbit and wheel zoom retain their behavior and bounds', () => {
  const h = cameraHarness();
  h.pointer(h.canvas, 'pointerdown', 1, 0, 0, 'mouse', 2);
  assert.equal(h.camera.isDragging, false);
  const down = h.pointer(h.canvas, 'pointerdown', 1, 0, 0, 'mouse');
  assert.equal(down.prevented, false);
  h.pointer(h.canvas, 'pointermove', 1, 10, 20, 'mouse');
  close(h.camera.orbitYawOffset, -0.065);
  close(h.camera.orbitPitchOffset, 0.19);
  h.pointer(h.canvas, 'pointerup', 1, 10, 20, 'mouse');
  let prevented = false;
  h.canvas.dispatch('wheel', { deltaY: 100, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  close(h.camera.zoomMultiplier, 1.1);
  h.canvas.dispatch('wheel', { deltaY: -10000, preventDefault() {} });
  close(h.camera.zoomMultiplier, 0.45);
  h.canvas.dispatch('wheel', { deltaY: 10000, preventDefault() {} });
  close(h.camera.zoomMultiplier, 2.4);
});

for (const preset of ['chase', 'observatory', 'drone']) {
  test(`teleport after driving, orbiting and ${preset} snaps to a fresh chase view`, () => {
    const h = cameraHarness();
    h.entity.speed = 45;
    for (let i = 0; i < 180; i++) h.camera.update(1 / 60, i / 60);
    assert.ok(h.camera.smoothedSpeed > 44);
    h.pointer(h.canvas, 'pointerdown', 1, 0);
    h.pointer(h.canvas, 'pointermove', 1, 200, 80);
    h.pointer(h.canvas, 'pointerup', 1, 200, 80);
    h.canvas.dispatch('wheel', { deltaY: 1000, preventDefault() {} });
    h.camera.setCameraPreset(preset, true);
    h.camera.update(1 / 60, 4);

    h.entity.position.set(-200, 20, 5300);
    h.entity.heading = -Math.PI / 2;
    h.entity.speed = 0;
    h.camera.resetForTeleport();
    const fresh = cameraHarness(h.entity).camera;
    assert.equal(h.camera.activePresetId, 'chase');
    assert.equal(h.camera.camera.fov, fresh.camera.fov);
    // Compare arrival, follow re-anchoring, and movement after arrival, including a change in height.
    for (let i = 0; i < 3; i++) {
      if (i === 2) h.entity.position.set(-205, 23, 5304);
      h.camera.update(1 / 60, 5 + i / 60);
      fresh.update(1 / 60, 5 + i / 60);
      for (const field of ['currentPos', 'currentLookAt']) {
        for (const axis of ['x', 'y', 'z']) close(h.camera[field][axis], fresh[field][axis]);
      }
      for (const axis of ['x', 'y', 'z']) {
        close(h.camera.camera.position[axis], fresh.camera.position[axis]);
        close(h.camera.camera.target[axis], fresh.camera.target[axis]);
      }
    }
  });
}

test('teleport releases every camera pointer and ignores old gestures before accepting a new drag', () => {
  const h = cameraHarness();
  h.pointer(h.canvas, 'pointerdown', 1, 0);
  h.pointer(h.canvas, 'pointermove', 1, 20, 40);
  h.pointer(h.canvas, 'pointerdown', 2, 100);
  h.pointer(h.canvas, 'pointermove', 2, 200);
  assert.equal(h.captured.size, 2);
  h.camera.resetForTeleport();
  assert.equal(h.captured.size, 0);
  assert.equal(h.camera.isDragging, false);
  assert.equal(h.camera.userOrbitTimer, 0);
  for (const id of [1, 2]) {
    h.pointer(h.canvas, 'pointermove', id, 500, 500);
    h.pointer(h.canvas, 'pointerup', id, 500, 500);
  }
  close(h.camera.orbitYawOffset, 0);
  close(h.camera.orbitPitchOffset, 0.09);
  close(h.camera.zoomMultiplier, 1);
  h.pointer(h.canvas, 'pointerdown', 3, 600);
  h.pointer(h.canvas, 'pointermove', 3, 610);
  close(h.camera.orbitYawOffset, -0.065);
  assert.equal(h.camera.isDragging, true);
});

test('the chase camera keeps the entity centred as it orbits around it', () => {
  for (const type of ['person', 'car', 'cyclist', 'helicopter']) {
    for (const heading of [0, 1.1, -2.4]) {
      for (const yaw of [0, 0.7, Math.PI / 2, 2.6, Math.PI, -1.9]) {
        const h = cameraHarness({
          position: new Vector3(40, 3, 100), heading, speed: 0, type,
          chaseDistance: 6.9, chaseHeight: 2.12, cameraTargetOffset: new Vector3(0, 1, 0)
        });
        h.camera.orbitYawOffset = yaw;
        for (let i = 0; i < 300; i++) h.camera.update(1 / 60, i / 60);
        const cam = h.camera.camera.position;
        const target = h.camera.camera.target;
        const p = h.entity.position;
        // seen from above, the entity lies on the line of sight, between the camera and the point it looks at
        const ex = p.x - cam.x, ez = p.z - cam.z, tx = target.x - cam.x, tz = target.z - cam.z;
        assert.ok(Math.abs(ex * tz - ez * tx) < 1e-6 * Math.hypot(ex, ez) * Math.hypot(tx, tz), `${type} heading ${heading} orbit ${yaw}: entity off the line of sight`);
        assert.ok(ex * tx + ez * tz > 0 && Math.hypot(tx, tz) > Math.hypot(ex, ez), `${type} heading ${heading} orbit ${yaw}: looks past the entity`);
      }
    }
  }
});

test('the follow cameras keep their distance at speed and widen their field of view instead', () => {
  for (const preset of ['chase', 'action']) {
    const h = cameraHarness();
    h.camera.setCameraPreset(preset, true);
    const behind = () => Math.hypot(h.camera.camera.position.x - h.entity.position.x, h.camera.camera.position.z - h.entity.position.z);
    for (let i = 0; i < 120; i++) h.camera.update(1 / 60, i / 60);
    const restDistance = behind();
    assert.equal(h.camera.camera.fov, preset === 'chase' ? 56 : 60);
    h.entity.speed = 30;
    for (let i = 0; i < 300; i++) {
      h.entity.position.z += 30 / 60;
      h.camera.update(1 / 60, 2 + i / 60);
    }
    close(behind(), restDistance);
    assert.ok(Math.abs(h.camera.camera.fov - ((preset === 'chase' ? 56 : 60) + 30 * 0.35)) < 0.05, `${preset} fov ${h.camera.camera.fov}`);
    // a scenic camera keeps its own field of view whatever the speed
    h.camera.setCameraPreset('drone');
    h.camera.update(1 / 60, 8);
    assert.equal(h.camera.camera.fov, 50);
  }
});

test('on foot the whole person is in view, and a building behind them brings the camera closer', () => {
  const person = { position: new Vector3(0, 0, 100), heading: 0, speed: 0, type: 'person', chaseDistance: 4.2, chaseHeight: 1.55, cameraTargetOffset: new Vector3(0, 1.55, 0) };
  const h = cameraHarness(person);
  for (let i = 0; i < 60; i++) h.camera.update(1 / 60, i / 60);
  const { position, target, fov } = h.camera.camera;
  const pitch = (y, z) => Math.atan2(y - position.y, z - position.z) * 180 / Math.PI, axis = pitch(target.y, target.z);
  for (const [name, y] of [['feet', 0], ['head', 1.8]]) assert.ok(Math.abs(pitch(y, 100) - axis) < fov / 2 - 2, `the ${name} are in the picture`);

  const free = 100 - position.z;
  h.camera.controllerManager.clearWay = () => 0.5;
  h.camera.update(1 / 60, 1);
  assert.ok(100 - position.z < free * 0.55, 'the camera is in front of the wall at once');
  h.camera.controllerManager.clearWay = () => 1;
  for (let i = 0; i < 240; i++) h.camera.update(1 / 60, 1 + i / 60);
  assert.ok(Math.abs(100 - position.z - free) < 0.02, 'and goes back once the way is clear');
});

test('the follow cameras fit a taxi on a phone held upright and leave wide screens alone', () => {
  const view = (preset, width, height) => {
    const h = cameraHarness();
    h.camera.setCameraPreset(preset, true);
    h.camera.onResize(width, height);
    for (let i = 0; i < 120; i++) h.camera.update(1 / 60, i / 60);
    const { position, target, fov, aspect } = h.camera.camera;
    // how far across the view (1 is its edge) the corners of the rear bumper are
    const yaw = Math.atan2(target.x - position.x, target.z - position.z);
    const across = [-1, 1].map((side) => {
      const x = side - position.x, z = h.entity.position.z - 2.91 - position.z;
      const right = x * Math.cos(yaw) - z * Math.sin(yaw), depth = x * Math.sin(yaw) + z * Math.cos(yaw);
      return Math.abs(right / depth) / (Math.tan(fov * Math.PI / 360) * aspect);
    });
    return { fov, across: Math.max(...across) };
  };
  assert.ok(view('chase', 390, 844).across < 0.7);
  for (const [width, height] of [[844, 390], [1600, 900], [800, 800]]) {
    assert.equal(view('chase', width, height).fov, 56);
    assert.equal(view('action', width, height).fov, 60);
  }
  assert.equal(view('drone', 390, 844).fov, 50);
});
