import * as THREE from 'three/webgpu';
import {
  ISLAND_BOUNDS,
  getIslandBoundsAtZ,
  isTypingInField,
  blockAt,
  streetZ
} from './city-config.js';
import { parkGroundHeight } from './park-ground.js';
import { cityUniforms, createContactShadowMaterial } from './tsl-materials.js';
import {
  BODY_SPECS,
  buildCarGeometry,
  buildCarSidePatch,
  buildSteerableWheelGeo,
  carTipZ,
  createCarWheelMaterial,
  createLoftedCarMaterial
} from './cars.js';
import {
  STEERING,
  buildBicycleFrameGeometry,
  buildBicycleFrontGeometry,
  buildBicycleWheelGeometry,
  buildBicycleCrankGeometry,
  buildBicyclePedalGeometry,
  createBicycleMaterial
} from './bicycle.js';
import {
  MAST,
  FAN,
  MAIN_ROTOR,
  TAIL_ROTOR,
  LANDING_LIGHT,
  crewSeating,
  buildHelicopterBodyGeometry,
  buildHelicopterCabinGeometry,
  buildHelicopterGlassGeometry,
  buildHelicopterMainRotorGeometry,
  buildHelicopterTailRotorGeometry,
  createHelicopterMaterial,
  createHelicopterGlassMaterial,
  createRotorDisc
} from './helicopter.js';
import { PersonCrowd, PersonRig } from './pedestrians.js';
import { VehicleLights, lampScale } from './vehicle-lights.js';
import { bryantParkLawn } from './landmarks.js';
import { polygonContact } from './building-collision.js';
import { resolveVehicleContact } from './vehicle-physics.js';

// Player models, animation and movement for walking, driving, cycling and flying.

// Spawn on 5th Ave at 37th St, facing south down the avenue toward the Empire State Building (34th St)
const SPAWN_Z = streetZ(37);
const groundCollider = { type: 'ground' };

const CAR_DRIVE = {
  speed: 36, reverseSpeed: 10.5, acceleration: 4.5,
  powerSpeed: 14.5, // Above 52 km/h, engine power limits acceleration.
  rolling: 0.18, drag: 0.0012, coast: 0.6, brake: 9,
  wheelbase: 3.07, mass: 1700, grip: 9.5, cornering: 10.5, // Wheelbase (m), tire and steering acceleration limits (m/s²).
  lock: 0.6, // rad: how far the front wheels turn
  // The angle between where a tire points and where it goes at which it grips most (rad), and what is left of its grip
  // sliding well past that
  slipPeak: 0.12, sliding: 0.82,
  // Extra steering for the front tires' slip (rad), and how much more the rear tires grip than the front ones: past the
  // limit road cars run wide rather than spin
  steerSlip: 0.03, balance: 0.06,
  loadShift: 0.18 // height of the center of mass over the wheelbase: how much weight braking moves onto the front wheels
};

// On foot (m/s): what the keys give by themselves & with the walk or sprint key held
const ON_FOOT = {
  walk: 1.45, run: 4.2, sprint: 6.6, back: 1.7,
  // Speeding up is quickest off the mark and slowest near full speed; stopping takes a few steps (m/s²)
  start: 5.5, topUp: 1.6, stop: 7,
  turnRate: 2.6, // rad/s, unless the feet could not hold that at the speed...
  grip: 9, // ...within this sideways pull (m/s²)
  jump: 3.6, gravity: 11 // off the ground at 3.6 m/s: some 0.6 m high
};

// Share of its grip a tire turns into sideways force at slip angle `slip` (rad): rising to all of it at slipPeak,
// then falling off as it slides
function tireForce(slip) {
  const x = Math.abs(slip) / CAR_DRIVE.slipPeak;
  const f = (2 * x) / (1 + x * x);
  return x > 1 ? Math.max(CAR_DRIVE.sliding, f) : f;
}
const BICYCLE_DRIVE = {
  speed: 19, reverseSpeed: 1.6, acceleration: 4.4,
  powerSpeed: 6, // Above 22 km/h the rider's power limits acceleration, and air drag the speed, at some 65 km/h.
  rolling: 0.08, drag: 0.004, coast: 0.2, brake: 10,
  steering: 6, // 1/s: how quickly the rider leans into a turn
  turn: 0.6, // 1/m: the tightest turn, at walking pace
  cornering: 6, // m/s²: the hardest turn at speed
  lean: 0.8, // share of the balancing lean the bicycle takes, 25 degrees at most: the rider's weight does the rest
  // m/s²: what the tires hold sideways, rolling and with the rear one locked, and how hard that one slows down
  grip: 14, sliding: 4.5, skid: 5.5,
  broadside: 0.75, // rad: how far the tail slides round
  gears: [3.2, 4.5, 6.1, 8, 10.2] // m a turn of the cranks
};

function driveSpeed(speed, throttle, dt, drive) {
  // Turning can project tiny sideways motion back into speed after braking to zero.
  // Treat a crawl as stopped when changing direction, so this cannot hold the brakes forever.
  if (speed * throttle < 0 && Math.abs(speed) < 0.05) speed = 0;
  const braking = speed * throttle < 0;
  const magnitude = Math.abs(speed);
  // Extra resistance on release gives a stronger slowdown while coasting.
  const deceleration = drive.rolling + (!throttle ? drive.coast : braking ? Math.abs(throttle) * drive.brake : 0);
  // Constant rolling resistance and quadratic air drag, without crossing zero or large-dt instability.
  const coasting = Math.max(0, magnitude - deceleration * dt) / (1 + drive.drag * magnitude * dt);
  if (!throttle || braking) return Math.sign(speed) * coasting;

  const limit = throttle < 0 ? drive.reverseSpeed : drive.speed;
  let acceleration = drive.acceleration;
  if (drive.powerSpeed) acceleration *= drive.powerSpeed / Math.max(drive.powerSpeed, magnitude);
  // Collision momentum above the powered limit decays naturally instead of being clamped.
  return Math.sign(throttle) * Math.min(Math.max(limit, coasting), coasting + Math.abs(throttle) * acceleration * dt);
}

// Helicopter: speeds in m/s, accelerations in m/s², and its centre of gravity from the ground under the skids
const HELICOPTER_CENTRE = { y: 1.6, z: -0.35 };
const HELICOPTER_FLIGHT = {
  speed: 52, reverse: 0.5, acceleration: 18, coast: 0.75, climb: 16, lift: 20, sink: 3, turn: 1.4, fastTurn: 0.72, grip: 1.3,
  spoolUp: 0.34, spoolDown: 0.07, lowest: 0.25
};
const CREW_DISTANCE = 150; // m, beyond which nobody can see who is on board

// Walking surface for the player's pedestrian (its rig samples it around its feet)
const personGround = (controllers, x, z) => controllers.getGroundHeight(x, z, 'person', controllers.entities.person?.position.y);

function collisionBody(mode, radius, heading, margin = 0) {
  const car = mode === 'car';
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const hx = 0.93 + margin, hz = 2.7 + margin;
  return {
    car, sin, cos, hx, hz, radius: radius + margin,
    extX: car ? Math.abs(cos) * hx + Math.abs(sin) * hz : radius + margin,
    extZ: car ? Math.abs(sin) * hx + Math.abs(cos) * hz : radius + margin,
    bottom: mode === 'helicopter' ? -0.25 : 0,
    top: mode === 'helicopter' ? 3.2 : car ? 1.8 : 1.9
  };
}

// Movement and teleports share exact footprint checks after rejecting distant bounds.
// Walking/cycling/flying use circles; cars use oriented rectangles.
function buildingContact(c, x, y, z, body, contact) {
  if (y + body.bottom >= c.maxY || y + body.top <= (c.minY ?? 0)) return false;
  if (x + body.extX <= c.minX || x - body.extX >= c.maxX || z + body.extZ <= c.minZ || z - body.extZ >= c.maxZ) return false;
  if (c.polygon) return polygonContact(c.polygon, x, z, body, contact);
  const o = c.obb;
  const cs = o ? o.cs : 1, sn = o ? o.sn : 0;
  const hx = o ? o.hx : (c.maxX - c.minX) * 0.5;
  const hz = o ? o.hz : (c.maxZ - c.minZ) * 0.5;
  const dx = x - (o ? o.cx : (c.minX + c.maxX) * 0.5);
  const dz = z - (o ? o.cz : (c.minZ + c.maxZ) * 0.5);
  const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
  let nx = 0, nz = 0, depth = Infinity;
  if (body.car) {
    const ls = body.sin * cs - body.cos * sn, lc = body.sin * sn + body.cos * cs;
    for (let axis = 0; axis < 4; axis++) {
      const ax = axis === 0 ? 1 : axis === 1 ? 0 : axis === 2 ? lc : ls;
      const az = axis === 0 ? 0 : axis === 1 ? 1 : axis === 2 ? -ls : lc;
      const distance = lx * ax + lz * az;
      const overlap = hx * Math.abs(ax) + hz * Math.abs(az)
        + body.hx * Math.abs(ax * lc - az * ls) + body.hz * Math.abs(ax * ls + az * lc) - Math.abs(distance);
      if (overlap <= 0) return false;
      if (overlap < depth) {
        depth = overlap;
        const sign = distance <= 0 ? -1 : 1;
        nx = ax * sign; nz = az * sign;
      }
    }
  } else {
    const qx = lx - Math.max(-hx, Math.min(hx, lx));
    const qz = lz - Math.max(-hz, Math.min(hz, lz));
    const distance = Math.hypot(qx, qz);
    if (distance >= body.radius) return false;
    if (distance > 0) {
      nx = qx / distance; nz = qz / distance;
      depth = body.radius - distance;
    } else if (hx - Math.abs(lx) <= hz - Math.abs(lz)) {
      nx = lx <= 0 ? -1 : 1;
      depth = hx - Math.abs(lx) + body.radius;
    } else {
      nz = lz <= 0 ? -1 : 1;
      depth = hz - Math.abs(lz) + body.radius;
    }
  }
  if (contact) {
    contact.nx = nx * cs + nz * sn;
    contact.nz = -nx * sn + nz * cs;
    contact.depth = depth;
  }
  return true;
}

function createTaxiDoorDecalTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffbe14';
  ctx.fillRect(0, 0, 256, 128);
  // Black T&LC circle emblem
  ctx.fillStyle = '#111317';
  ctx.beginPath();
  ctx.arc(58, 64, 42, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffbe14';
  ctx.font = '900 32px Inter, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('T', 58, 66);
  // NYC TAXI typography & Fare Rate
  ctx.fillStyle = '#111317';
  ctx.textAlign = 'left';
  ctx.font = '900 26px Inter, Arial, sans-serif';
  ctx.fillText('NYC TAXI', 112, 42);
  ctx.font = '700 15px JetBrains Mono, monospace';
  ctx.fillText('7Y48 · MEDALLION', 112, 68);
  ctx.font = '600 13px Inter, Arial, sans-serif';
  ctx.fillText('$3.00 INITIAL FARE', 112, 90);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  // The decals are mostly seen at grazing angles from the chase camera
  tex.anisotropy = 16;
  return tex;
}

function createNYLicensePlateTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffb81c';
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#0d2244';
  ctx.fillRect(6, 6, 244, 24);
  ctx.fillStyle = '#ffb81c';
  ctx.font = '800 15px Inter, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('NEW YORK', 128, 23);
  ctx.fillStyle = '#0d2244';
  ctx.font = '900 48px JetBrains Mono, monospace';
  ctx.fillText('7Y48', 128, 82); // the cab's medallion number: a digit, a letter & two digits
  ctx.font = '700 13px Inter, Arial, sans-serif';
  ctx.fillText('NYC T&LC', 128, 114);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  return tex;
}

class ThirdPersonControllerManager {
  constructor(scene, colliders = []) {
    this.scene = scene;
    this.colliders = colliders;
    this._colliderCells = null; // built on first use, see nearColliders()
    this.activeMode = 'car'; // 'person' | 'car' | 'cyclist' | 'helicopter'

    this.keys = {
      forward: false,
      backward: false,
      left: false,
      right: false,
      up: false,
      down: false,
      sprint: false
    };

    this.entities = {
      person: this.createPersonEntity(),
      car: this.createCarEntity(),
      cyclist: this.createCyclistEntity(),
      helicopter: this.createHelicopterEntity()
    };

    Object.values(this.entities).forEach((ent) => {
      if (ent.mesh) {
        ent.mesh.traverse((child) => {
          if (
            child.isMesh &&
            !child.material?.isMeshBasicNodeMaterial &&
            child.material?.type !== 'MeshBasicNodeMaterial' &&
            !child.material?.transparent
          ) {
            child.castShadow = true;
            child.receiveShadow = true;
          }
        });
      }
    });

    this.bindKeyboard();
  }

  setCollisionListener(listener) {
    this._collisionListener = typeof listener === 'function' ? listener : null;
    this._collisionEvent ??= { a: null, b: null, kind: '', x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, speed: 0 };
  }

  // Reuse one synchronous event; consumers must copy retained fields. Normal points from b toward a.
  reportCollision(a, b, kind, x, y, z, nx, ny, nz, speed) {
    if (!this._collisionListener || speed <= 0.5) return;
    const event = this._collisionEvent;
    event.a = a; event.b = b; event.kind = kind;
    event.x = x; event.y = y; event.z = z;
    event.nx = nx; event.ny = ny; event.nz = nz; event.speed = speed;
    this._collisionListener(event);
  }

  bindKeyboard() {
    const bindings = {
      forward: ['KeyW', 'ArrowUp'],
      backward: ['KeyS', 'ArrowDown'],
      left: ['KeyA', 'ArrowLeft'],
      right: ['KeyD', 'ArrowRight'],
      up: ['Space', 'KeyE'],
      down: ['KeyQ', 'KeyC'],
      sprint: ['ShiftLeft', 'ShiftRight']
    };
    const actionsByCode = new Map(Object.entries(bindings).flatMap(([action, codes]) => codes.map((code) => [code, action])));
    this._pressedCodes = new Set();
    this._keyboardKeys = {};
    this._touchKeys = {};
    this._gamepadKeys = {};

    const onKey = (e, isDown) => {
      const action = actionsByCode.get(e.code);
      if (!action || (isDown && isTypingInField(e))) return;
      if (isDown) this._pressedCodes.add(e.code);
      else this._pressedCodes.delete(e.code);
      // Releasing one binding must not cancel another key held for the same action.
      this._keyboardKeys[action] = bindings[action].some((code) => this._pressedCodes.has(code));
      this._blendInput(action);
    };

    window.addEventListener('keydown', (e) => onKey(e, true));
    window.addEventListener('keyup', (e) => onKey(e, false));
    window.addEventListener('blur', () => this.resetInput());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.resetInput();
    });
  }

  _blendInput(action) {
    const keyboard = this._keyboardKeys[action] || false;
    const touch = this._touchKeys[action] || false;
    const gamepad = this._gamepadKeys[action] || false;
    const strength = Math.max(keyboard, touch, gamepad);
    // Preserve digital button values while allowing either analog source to be strongest.
    this.keys[action] = keyboard === true || touch === true || gamepad === true ? true : strength || false;
  }

  _setAnalogInput(source, action, value) {
    if (!Object.hasOwn(this.keys, action)) return;
    const strength = Number(value);
    source[action] = typeof value === 'boolean' ? value : Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0;
    this._blendInput(action);
  }

  setTouchInput(action, value) {
    this._setAnalogInput(this._touchKeys, action, value);
  }

  setGamepadInput(action, value) {
    this._setAnalogInput(this._gamepadKeys, action, value);
  }

  clearTouchInput() {
    this._touchKeys = {};
    for (const action of Object.keys(this.keys)) this._blendInput(action);
  }

  clearGamepadInput() {
    this._gamepadKeys = {};
    for (const action of Object.keys(this.keys)) this._blendInput(action);
  }

  resetInput() {
    this._pressedCodes.clear();
    this._keyboardKeys = {};
    this._touchKeys = {};
    this._gamepadKeys = {};
    for (const action of Object.keys(this.keys)) this.keys[action] = false;
  }

  setMode(mode) {
    if (!this.entities[mode]) return;
    this.activeMode = mode;
    const active = this.entities[mode];
    if (active.mesh) active.mesh.visible = true;
    if (active.helmet) active.helmet.visible = true;
    if (mode === 'person') active._charHidden = false;
    else if (mode === 'cyclist') {
      active._riderHidden = false;
      active._posedX = NaN;
    }
    const car = this.entities.car;
    if (mode !== 'car' && car?.carState) car.carState.value.x = car.carState.value.w = 0;
  }

  getActiveEntity() {
    return this.entities[this.activeMode];
  }

  teleportActiveTo(x, z, heading = Math.PI, savedAltitude = null) {
    const ent = this.getActiveEntity();
    this.resetInput();
    if (!Number.isFinite(heading)) heading = ent.heading;
    const heli = this.activeMode === 'helicopter';
    const altitude = heli ? Math.max(0.25, Math.min(380, savedAltitude ?? Math.max(92, ent.position.y))) : 0;
    const destination = this.findTeleportPosition(x, z, heading, altitude);
    if (destination) {
      ent.position.x = destination.x;
      ent.position.z = destination.z;
      ent.heading = heading;
      ent.position.y = heli ? altitude : this.getGroundHeight(destination.x, destination.z, this.activeMode);
    }
    ent.speed = 0;
    if (this.activeMode === 'person') {
      ent.verticalVel = 0;
      ent.jumping = false;
      ent.jumpPrep = 0;
      ent.prevX = ent.position.x;
      ent.prevZ = ent.position.z;
      if (ent.shadow) {
        ent.shadow.position.y = 0.02;
        ent.shadow.scale.set(1, 1, 1);
      }
      ent._charHidden = false;
      if (ent.mesh) ent.mesh.visible = true;
      ent.rig.reset(ent.position.x, ent.position.z, ent.heading, personGround, this);
      ent.crowd.begin();
      ent.crowd.add(ent.rig, 0);
      ent.crowd.end();
    } else if (this.activeMode === 'car') {
      ent.prevX = ent.position.x;
      ent.prevZ = ent.position.z;
      ent.vx = ent.vz = ent.angularVel = ent.steerAngle = 0;
      ent.pitchVel = ent.rollVel = ent.heaveY = ent.heaveVel = 0;
      ent.chassisPivot.rotation.x = ent.chassisPivot.rotation.z = 0;
      ent.chassisPivot.position.y = 0;
      ent.lastCollisionSpark = null;
      for (const wheel of ent.wheels) {
        if (wheel.isFront) wheel.steerPivot.rotation.y = 0;
        wheel.ground = undefined; // (stands on the ground where it arrives)
      }
      if (ent.carState) ent.carState.value.x = ent.carState.value.w = 0;
    } else if (this.activeMode === 'cyclist') {
      ent.leanAngle = ent.leanPivot.rotation.z = ent.leanPivot.rotation.x = 0;
      ent.vx = ent.vz = ent.steer = ent.steerAngle = ent.cadence = 0;
      ent.steerPivot?.quaternion.identity();
      ent.frontY = ent.rearY = undefined; // (stands on the ground where it arrives)
      ent._brakeHold = 0;
      ent._riderHidden = false;
      ent._posedX = NaN;
      if (ent.helmet) ent.helmet.visible = true;
    } else if (heli) {
      ent.verticalSpeed = ent.pitchAngle = ent.rollAngle = ent.yawRate = ent.slip = ent.vx = ent.vz = 0;
      this.tiltHelicopter(ent);
    }
    ent.mesh.position.copy(ent.position);
    ent.mesh.rotation.y = ent.heading;
    return { x: ent.position.x, z: ent.position.z };
  }

  // Find a fully clear arrival before moving the player. Sequential collision pushes can leave a player trapped
  // between overlapping buildings, so test whole candidate footprints instead; retain the old position if none fits.
  findTeleportPosition(x, z, heading, altitude) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const heli = this.activeMode === 'helicopter';
    const radius = heli ? 4.5 : this.activeMode === 'person' ? 0.48 : 0.65;
    const sinH = Math.sin(heading), cosH = Math.cos(heading);
    const shape = collisionBody(this.activeMode, radius, heading, 0.1);
    const reach = Math.max(shape.extX, shape.extZ);
    const margin = heli ? 6000 : 0;
    const entity = this.getActiveEntity();
    // Conservative body cylinders, including the taxi's corners, bicycle wheels and helicopter tail/rotor.
    const body = { person: [0.48, 1.9], car: [2.4, 1.9], cyclist: [1.0, 1.9], helicopter: [7.4, 3.4] };
    const others = Object.values(this.entities).filter(e => e !== entity).map(e => ({
      x: e.position.x, z: e.position.z, radius: body[e.type][0],
      bottom: e.position.y - (e.type === 'helicopter' ? 0.7 : 0), top: e.position.y + body[e.type][1]
    }));
    const cameraBack = Math.cos(0.09) * entity.chaseDistance;
    const cameraUp = entity.chaseHeight + Math.sin(0.09) * entity.chaseDistance * 0.85;
    const clampPoint = (px, pz) => {
      pz = Math.max(ISLAND_BOUNDS.minZ + (heli ? -6000 : 30), Math.min(ISLAND_BOUNDS.maxZ + margin, pz));
      px = Math.max(ISLAND_BOUNDS.minX - margin, Math.min(ISLAND_BOUNDS.maxX + margin, px));
      if (!heli && getIslandBoundsAtZ) {
        const shore = getIslandBoundsAtZ(pz);
        const west = shore.westX + 8, east = shore.eastX - 8;
        if (west > east) return null;
        px = Math.max(west, Math.min(east, px));
      }
      return { x: px, z: pz };
    };
    const clear = (p) => {
      if (!p) return false;
      const baseY = heli ? altitude : this.getGroundHeight(p.x, p.z, this.activeMode);
      // Keep other player models out of both the arrival and its default chase view. A corridor also prevents a
      // parked car between camera and character from hiding the character even when the camera itself is outside it.
      const viewTop = baseY + Math.max(body[entity.type][1], cameraUp);
      for (const other of others) {
        if (other.bottom > viewTop + 0.3 || other.top < baseY - (heli ? 0.7 : 0) - 0.3) continue;
        const dx = other.x - p.x, dz = other.z - p.z;
        const back = Math.max(0, Math.min(cameraBack, -dx * sinH - dz * cosH));
        if (Math.hypot(dx + sinH * back, dz + cosH * back) < other.radius + Math.max(body[entity.type][0], 0.5) + 0.1) return false;
      }
      for (const c of this.nearColliders(p.x, p.z, reach)) {
        if (buildingContact(c, p.x, baseY, p.z, shape)) return false;
      }
      return true;
    };
    const origin = clampPoint(x, z);
    if (clear(origin)) return origin;
    // Four-metre rings cover nearby streets and courtyards, with bounded work even for a click inside a large block.
    const cx = origin ? origin.x : Math.max(ISLAND_BOUNDS.minX, Math.min(ISLAND_BOUNDS.maxX, x));
    const cz = origin ? origin.z : Math.max(ISLAND_BOUNDS.minZ + 30, Math.min(ISLAND_BOUNDS.maxZ, z));
    for (let distance = 4; distance <= 256; distance += 4) {
      for (let i = 0; i < 32; i++) {
        const angle = i * Math.PI / 16;
        const p = clampPoint(cx + Math.cos(angle) * distance, cz + Math.sin(angle) * distance);
        if (clear(p)) return p;
      }
    }
    return null;
  }

  // =========================================================================
  // 1. PERSON (SKINNED NYC PEDESTRIAN WITH PLANTED-FOOTSTEP IK GAIT, see pedestrians.js)
  // =========================================================================
  createPersonEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerPerson';

    // One skinned person, posed in world space every frame by its rig (walk, run, turn, jump)
    const crowd = new PersonCrowd(1, { farDistance: Infinity });
    crowd.meshes.forEach((m) => this.scene.add(m));
    const rig = new PersonRig({ seed: 4.2, model: 'Male_Adult_12', athletic: true, jump: ON_FOOT.jump });

    // Soft Under-Foot Contact Shadow (AO)
    const shadowGeo = new THREE.PlaneGeometry(0.95, 0.95);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const pedShadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial({ person: true }));
    pedShadow.position.y = 0.02;
    pedShadow.renderOrder = 998;
    root.add(pedShadow);

    this.scene.add(root);

    return {
      type: 'person',
      label: 'Pedestrian',
      mesh: root,
      shadow: pedShadow,
      crowd,
      rig,
      position: new THREE.Vector3(-11.6, ISLAND_BOUNDS.sidewalkHeight, SPAWN_Z + 12),
      prevX: -11.6,
      prevZ: SPAWN_Z + 12,
      heading: 0,
      speed: 0,
      verticalVel: 0,
      jumping: false,
      jumpPrep: 0,
      turning: 0, // rad/s
      exertion: 0, // how far out of breath (0 to 1)
      eyes: new THREE.Vector3(0, 1.68, 0), // from the ground under the person, as the body moves them
      cameraTargetOffset: new THREE.Vector3(0, 1.55, 0),
      // Head to toe in view, at eye level or a little over it
      chaseDistance: 4.2,
      chaseHeight: 1.55
    };
  }

  // =========================================================================
  // 2. CAR (3D LOFTED SCULPTED NYC MEDALLION YELLOW TAXI SEDAN)
  // =========================================================================
  createCarEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerTaxiCar';

    const chassisPivot = new THREE.Group();
    root.add(chassisPivot);

    const spec = BODY_SPECS.taxi;
    const taxiLoftMat = createLoftedCarMaterial(spec, 0xffbe14);

    // 1. 3D Lofted Taxi Body + Curved Windscreens + Crowned Roof + Side Mirrors + Roof Sign
    const carBodyGeo = buildCarGeometry(spec, false);
    const carBodyMesh = new THREE.Mesh(carBodyGeo, taxiLoftMat);
    carBodyMesh.castShadow = true;
    carBodyMesh.receiveShadow = true;
    chassisPivot.add(carBodyMesh);

    // 2. Authentic NYC Taxi Side Door T&LC Medallion & Fare Tariff Emblem Decals, hugging the curved front doors
    const doorDecalTex = createTaxiDoorDecalTexture();
    const doorDecalMat = new THREE.MeshStandardNodeMaterial({
      map: doorDecalTex,
      roughness: 0.24,
      metalness: 0.34,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    });
    const doorMid = (spec.doors[0] + spec.doors[1]) / 2;
    for (const side of [-1, 1]) {
      const decal = new THREE.Mesh(buildCarSidePatch(spec, side, doorMid - 0.36, doorMid + 0.36, 0.53, 0.81, 0.003), doorDecalMat);
      chassisPivot.add(decal);
    }

    // 3. High-Detail NY Empire Gold License Plates on the raked bumpers, tilted to follow the fascias
    const nyPlateTex = createNYLicensePlateTexture();
    const nyPlateMat = new THREE.MeshStandardNodeMaterial({ map: nyPlateTex, roughness: 0.28 });
    for (const front of [true, false]) {
      const y = spec.plates[front ? 0 : 1];
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.008), nyPlateMat);
      plate.position.set(0, y, carTipZ(spec, y, front) + (front ? 0.003 : -0.003));
      plate.rotation.x = Math.atan((carTipZ(spec, y + 0.07, front) - carTipZ(spec, y - 0.07, front)) / 0.14);
      chassisPivot.add(plate);
    }

    // 3b. Brake, reverse & turn lights are lit by the taxi material from its carState uniform (see updateCar)
    const carState = taxiLoftMat.userData.carState;

    // 4. Steerable & Spinning 3D LatheGeometry Tyres + Recessed 5-Spoke Alloy Wheels
    const leftWheelGeo = buildSteerableWheelGeo(spec, -1);
    const rightWheelGeo = buildSteerableWheelGeo(spec, 1);
    const taxiWheelMat = createCarWheelMaterial({ wheelRadius: spec.wheelRadius });

    const wheels = [];
    const wheelCoords = [
      { side: -1, z: spec.wheelZ, isFront: true },
      { side: 1, z: spec.wheelZ, isFront: true },
      { side: -1, z: -spec.wheelZ, isFront: false },
      { side: 1, z: -spec.wheelZ, isFront: false }
    ];
    for (const wc of wheelCoords) {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(wc.side * spec.wheelX, spec.wheelRadius, wc.z);
      const tire = new THREE.Mesh(wc.side < 0 ? leftWheelGeo : rightWheelGeo, taxiWheelMat);
      tire.castShadow = true;
      tire.receiveShadow = true;
      steerPivot.add(tire);
      root.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: wc.isFront });
    }

    // 5. Ground contact shadow and the light of the lamps
    const carShadowGeo = new THREE.PlaneGeometry(2.38, 6.1);
    carShadowGeo.rotateX(-Math.PI * 0.5);
    const carShadow = new THREE.Mesh(carShadowGeo, createContactShadowMaterial());
    carShadow.position.set(0, 0.02, (spec.zFront + spec.zRear) / 2);
    carShadow.renderOrder = 998;
    root.add(carShadow);

    const lights = new VehicleLights(chassisPivot, 1, 1);

    this.scene.add(root);

    return {
      type: 'car',
      label: 'NYC Yellow Taxi',
      mesh: root,
      chassisPivot,
      carState,
      spec,
      lights,
      wheels,
      wheelBlur: taxiWheelMat.userData.wheelBlur,
      position: new THREE.Vector3(3.3, 0.0, SPAWN_Z + 12),
      prevX: 3.3,
      prevZ: SPAWN_Z + 12,
      heading: 0,
      speed: 0,
      vx: 0,
      vz: 0,
      angularVel: 0,
      pitchVel: 0,
      rollVel: 0,
      heaveY: 0,
      heaveVel: 0,
      lastCollisionSpark: null,
      steerAngle: 0,
      wheelSpin: 0,
      cameraTargetOffset: new THREE.Vector3(0, 0.96, 0),
      chaseDistance: 6.6,
      chaseHeight: 2.2
    };
  }

  // =========================================================================
  // 3. CYCLIST (3D LOFTED RIDER + ROAD/CITI BICYCLE)
  // =========================================================================
  createCyclistEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerCyclist';

    const leanPivot = new THREE.Group();
    root.add(leanPivot);

    const helmetMat = new THREE.MeshStandardNodeMaterial({
      color: 0xf4f7fb,
      emissive: 0x181c22,
      roughness: 0.22,
      metalness: 0.25
    });

    // Where the rider sits, holds on & pedals
    const bikeFrame = {
      seat: new THREE.Vector3(0, 0.944, -0.28),
      bars: new THREE.Vector3(0, 0.944, 0.4),
      gripHalf: 0.22,
      bracket: new THREE.Vector3(0, 0.304, -0.145),
      crankLength: 0.17,
      steering: STEERING
    };
    const bikeMat = createBicycleMaterial();
    leanPivot.add(new THREE.Mesh(buildBicycleFrameGeometry(bikeFrame), bikeMat));

    // Fork, bars & front wheel turn about the head tube
    const steerPivot = new THREE.Group();
    steerPivot.position.copy(STEERING.point);
    const { x: pivotX, y: pivotY, z: pivotZ } = STEERING.point;
    steerPivot.add(new THREE.Mesh(buildBicycleFrontGeometry(bikeFrame).translate(-pivotX, -pivotY, -pivotZ), bikeMat));
    leanPivot.add(steerPivot);

    const wheelGeo = buildBicycleWheelGeometry();
    const [frontWheel, rearWheel] = [0.58, -0.58].map((z) => {
      const wheel = new THREE.Mesh(wheelGeo, bikeMat);
      wheel.position.set(0, 0.344, z);
      if (z > 0) steerPivot.add(wheel);
      else leanPivot.add(wheel);
      return wheel;
    });
    frontWheel.position.sub(STEERING.point);

    // Cranks at the bottom bracket (they turn with the pedal phase, the pedals stay level)
    const crankPivot = new THREE.Mesh(buildBicycleCrankGeometry(bikeFrame.crankLength), bikeMat);
    crankPivot.position.copy(bikeFrame.bracket);
    const pedalGeo = buildBicyclePedalGeometry();
    const pedals = [1, -1].map((side) => {
      const pedal = new THREE.Mesh(pedalGeo, bikeMat);
      pedal.position.set(side * 0.1, -side * bikeFrame.crankLength, 0);
      crankPivot.add(pedal);
      return pedal;
    });
    leanPivot.add(crankPivot);

    // Skinned rider (see pedestrians.js), posed every frame with its hands on the grips and feet on the pedals; the
    // helmet rides on its head
    const riderCrowd = new PersonCrowd(1, { farDistance: Infinity });
    riderCrowd.meshes.forEach((m) => this.scene.add(m));
    const riderRig = new PersonRig({ seed: 12.8, model: 'Male_Adult_16' });
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.125, 20, 10, 0, Math.PI * 2, 0, Math.PI * 0.56), helmetMat);
    helmet.scale.set(0.82, 0.88, 1.06);
    this.scene.add(helmet);

    const bikeShadowGeo = new THREE.PlaneGeometry(0.85, 2.25);
    bikeShadowGeo.rotateX(-Math.PI * 0.5);
    const bikeShadow = new THREE.Mesh(bikeShadowGeo, createContactShadowMaterial());
    bikeShadow.position.set(0, 0.02, 0.0);
    bikeShadow.renderOrder = 998;
    root.add(bikeShadow);

    const headLight = new THREE.SpotLight(0xf2f7ff, 0, 20, 0.34, 0.76, 1.25);
    headLight.position.set(0, 1.32, 0.62).sub(STEERING.point);
    headLight.target.position.set(0, 0.0, 7.6).sub(STEERING.point);
    steerPivot.add(headLight, headLight.target);

    this.scene.add(root);

    return {
      type: 'cyclist',
      label: 'NYC Bike Lane Cyclist',
      mesh: root,
      leanPivot,
      steerPivot,
      frontWheel,
      rearWheel,
      crankPivot,
      pedals,
      bikeFrame,
      riderCrowd,
      riderRig,
      helmet,
      headLight,
      position: new THREE.Vector3(5.2, 0.0, SPAWN_Z - 8),
      heading: 0,
      speed: 0,
      vx: 0,
      vz: 0,
      steer: 0,
      steerAngle: 0,
      leanAngle: 0,
      pedalPhase: 0,
      cadence: 0,
      gear: 0,
      bumps: 0,
      cameraTargetOffset: new THREE.Vector3(0, 1.35, 0),
      chaseDistance: 4.8,
      chaseHeight: 2.05
    };
  }

  // =========================================================================
  // 4. HELICOPTER (a sightseeing Airbus H130, see helicopter.js)
  // =========================================================================
  createHelicopterEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerHelicopter';

    // It tilts about its centre of gravity, under the mast. The skids stand 0.25 m below the entity's position.
    const centre = new THREE.Group();
    centre.position.set(0, HELICOPTER_CENTRE.y - HELICOPTER_FLIGHT.lowest, HELICOPTER_CENTRE.z);
    root.add(centre);
    const tiltPivot = new THREE.Group();
    centre.add(tiltPivot);
    const airframe = new THREE.Group();
    tiltPivot.add(airframe);
    airframe.position.set(0, -HELICOPTER_CENTRE.y, -HELICOPTER_CENTRE.z);

    const material = createHelicopterMaterial();
    const add = (geometry, parent = airframe, mat = material) => {
      const mesh = new THREE.Mesh(geometry, mat);
      mesh.castShadow = mesh.receiveShadow = !mat.transparent;
      parent.add(mesh);
      return mesh;
    };
    add(buildHelicopterBodyGeometry());
    add(buildHelicopterGlassGeometry(), airframe, createHelicopterGlassMaterial());

    // The pilot & passengers. They never move in their seats, so their headsets are part of the cabin.
    const crew = new PersonCrowd(crewSeating().length, { farDistance: Infinity, castShadow: false });
    crew.meshes.forEach((m) => this.scene.add(m));
    const cabinSpace = new THREE.Object3D();
    const crewRigs = crewSeating().map((seating, i) => {
      const rig = new PersonRig({ seed: 3.1 + i, model: seating.model });
      rig.sit(cabinSpace, seating);
      return { rig, seating };
    });
    const heads = crewRigs.map(({ rig }) => ({ position: rig.headPosition.clone(), quaternion: rig.headQuaternion.clone() }));
    const cabin = add(buildHelicopterCabinGeometry(heads));
    cabin.castShadow = false; // the hull's shadow is all that shows of it
    // The pilot's eyes, for the cockpit camera
    const cockpit = new THREE.Object3D();
    cockpit.position.copy(heads[0].position).add(new THREE.Vector3(-0.05, 0.165, 0.13));
    airframe.add(cockpit);

    // The main rotor leans the way it pulls. Its blades are motion-blurred.
    const rotorHead = new THREE.Group();
    rotorHead.position.copy(MAST);
    airframe.add(rotorHead);
    const mainRotorPivot = new THREE.Group();
    rotorHead.add(mainRotorPivot);
    add(buildHelicopterMainRotorGeometry(), mainRotorPivot);
    const mainRotorDisc = createRotorDisc(MAIN_ROTOR);
    mainRotorPivot.add(mainRotorDisc.mesh);

    const tailRotorPivot = new THREE.Group();
    tailRotorPivot.position.copy(FAN);
    airframe.add(tailRotorPivot);
    add(buildHelicopterTailRotorGeometry(), tailRotorPivot).castShadow = false;
    const tailRotorDisc = createRotorDisc(TAIL_ROTOR);
    tailRotorDisc.mesh.rotation.z = -Math.PI / 2; // the disc turns about its +y, the tail rotor about +x
    tailRotorPivot.add(tailRotorDisc.mesh);

    // The landing light: a narrow beam at the ground ahead
    const landingLight = new THREE.SpotLight(0xfff4e2, 0, 190, 0.17, 0.7, 2);
    landingLight.position.copy(LANDING_LIGHT);
    landingLight.target.position.set(0, -34, 62);
    airframe.add(landingLight, landingLight.target);

    this.scene.add(root);

    return {
      type: 'helicopter',
      label: 'Sightseeing Helicopter',
      mesh: root,
      tiltPivot,
      airframe,
      cabin,
      cockpit,
      crew,
      crewRigs,
      crewPlace: new THREE.Matrix4(),
      rotorHead,
      mainRotorPivot,
      tailRotorPivot,
      mainRotorDisc,
      tailRotorDisc,
      lights: material.userData,
      landingLight,
      position: new THREE.Vector3(-110, 96, SPAWN_Z - 60),
      heading: 0.62,
      speed: 0, // along the heading...
      slip: 0, // ... and to the left of it
      vx: 0, // (the slip in the world, for collisions)
      vz: 0,
      yawRate: 0,
      verticalSpeed: 0,
      pitchAngle: 0,
      rollAngle: 0,
      rotor: 1, // the rotors' speed, 1 in flight
      cameraTargetOffset: new THREE.Vector3(0, 1.55, 0),
      chaseDistance: 14.5,
      chaseHeight: 4.4
    };
  }

  // On a raised curb island (city-config.js BLOCKS: the real blocks, malls & plazas) or Central Park's sidewalk, not in a park
  isPointOnSidewalk(x, z) {
    const b = blockAt(x, z);
    return !!b && (!(b.park > 0.6 && !b.median) || b.parkName === 'Central Park');
  }

  // Height of the ground at (x, z) for someone at height y (their feet), who may be under one of Central Park's bridges;
  // without y, that of the highest ground
  getGroundHeight(x, z, mode = 'person', y = undefined) {
    const park = parkGroundHeight(x, z, y);
    if (park !== null) return park;
    // Inside Bryant Park's Great Lawn (west of the New York Public Library, 40th-42nd St)
    const lawn = bryantParkLawn;
    if (lawn && x > lawn.minX && x < lawn.maxX && z > lawn.minZ && z < lawn.maxZ) {
      return lawn.top;
    }
    if (mode !== 'helicopter') {
      return this.isPointOnSidewalk(x, z) ? ISLAND_BOUNDS.sidewalkHeight : 0.0;
    }
    return 0.0;
  }

  // Static colliders within `r` of (x, z), kept in their original order and indexed once into 48 m cells.
  nearColliders(x, z, r) {
    const CELL = 48;
    const key = (ix, iz) => (ix + 4096) * 8192 + (iz + 4096);
    if (!this._colliderCells) {
      this._colliderCells = new Map();
      this.colliders.forEach((c, i) => {
        c._order = i;
        for (let ix = Math.floor(c.minX / CELL); ix <= Math.floor(c.maxX / CELL); ix++) {
          for (let iz = Math.floor(c.minZ / CELL); iz <= Math.floor(c.maxZ / CELL); iz++) {
            const k = key(ix, iz);
            let list = this._colliderCells.get(k);
            if (!list) this._colliderCells.set(k, (list = []));
            list.push(c);
          }
        }
      });
      this._nearList = [];
      this._nearStamp = 0;
    }
    const out = this._nearList;
    out.length = 0;
    const stamp = ++this._nearStamp;
    for (let ix = Math.floor((x - r) / CELL); ix <= Math.floor((x + r) / CELL); ix++) {
      for (let iz = Math.floor((z - r) / CELL); iz <= Math.floor((z + r) / CELL); iz++) {
        const list = this._colliderCells.get(key(ix, iz));
        if (!list) continue;
        for (const c of list) {
          if (c._seen === stamp) continue;
          c._seen = stamp;
          out.push(c);
        }
      }
    }
    if (out.length > 1) out.sort((a, b) => a._order - b._order);
    return out;
  }

  // A ball of radius r at (x, y, z) against static collider c (from nearColliders): the push out of it in `out`
  // (nx, nz, depth). Ragdolls bounce off buildings & street furniture with it.
  sphereContact(c, x, y, z, r, out) {
    const body = this._sphereBody ??= { car: false, sin: 0, cos: 1, hx: 0, hz: 0, radius: 0, extX: 0, extZ: 0, bottom: 0, top: 0 };
    body.radius = body.extX = body.extZ = body.top = r;
    body.bottom = -r;
    return buildingContact(c, x, y, z, body, out);
  }

  // How far (0 to 1) a ball of radius r gets from (x, y, z) towards `to` before a building or street furniture
  clearWay(x, y, z, to, r) {
    const dx = to.x - x, dy = to.y - y, dz = to.z - z, length = Math.hypot(dx, dy, dz);
    const near = this.nearColliders(x + dx * 0.5, z + dz * 0.5, length * 0.5 + r);
    if (!near.length) return 1;
    const contact = this._clearContact ??= { nx: 0, nz: 0, depth: 0 };
    const steps = Math.ceil(length / 0.15);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      for (const c of near) if (this.sphereContact(c, x + dx * t, y + dy * t, z + dz * t, r, contact)) return (i - 1) / steps;
    }
    return 1;
  }

  resolveHorizontalCollision(pos, radius, carEntity = null, entity = carEntity) {
    // The detailed island (the helicopter may roam out over the harbour & the boroughs)
    const mode = entity?.type || this.activeMode;
    const heli = mode === 'helicopter';
    const m = heli ? 6000 : 0;
    pos.x = Math.max(ISLAND_BOUNDS.minX - m, Math.min(ISLAND_BOUNDS.maxX + m, pos.x));
    pos.z = Math.max(ISLAND_BOUNDS.minZ + (heli ? -6000 : 30), Math.min(ISLAND_BOUNDS.maxZ + m, pos.z));
    if (!heli && getIslandBoundsAtZ) {
      const shore = getIslandBoundsAtZ(pos.z);
      const minShoreX = shore.westX + 8.0;
      const maxShoreX = shore.eastX - 8.0;
      if (pos.x < minShoreX) {
        pos.x = minShoreX;
        if (carEntity) this.hitWall(carEntity, pos, 1, 0);
      } else if (pos.x > maxShoreX) {
        pos.x = maxShoreX;
        if (carEntity) this.hitWall(carEntity, pos, -1, 0);
      }
    }

    const body = collisionBody(mode, radius, carEntity ? carEntity.heading : 0);
    const { sin: sinH, cos: cosH, extX, extZ } = body;
    const contact = this._buildingContact ??= { nx: 0, nz: 0, depth: 0 };

    const reach = Math.max(extX, extZ) + 6;
    let gx = pos.x;
    let gz = pos.z;
    let near = this.nearColliders(gx, gz, reach);
    for (let i = 0; i < near.length; i++) {
      const c = near[i];
      if (buildingContact(c, pos.x, pos.y, pos.z, body, contact)) {
        const { nx, nz, depth } = contact;
        pos.x += nx * depth;
        pos.z += nz * depth;

        if (this._collisionListener && entity && entity.type !== 'person') {
          const sin = carEntity ? sinH : Math.sin(entity.heading);
          const cos = carEntity ? cosH : Math.cos(entity.heading);
          const approachSpeed = -((sin * entity.speed + (entity.vx || 0)) * nx + (cos * entity.speed + (entity.vz || 0)) * nz);
          const support = carEntity ? Math.abs(nx * cos - nz * sin) * 0.93 + Math.abs(nx * sin + nz * cos) * 2.7 : radius;
          this.reportCollision(entity, c, 'building', pos.x - nx * support, pos.y + (heli ? 1.1 : 0.56), pos.z - nz * support,
            nx, 0, nz, approachSpeed);
        }

        if (carEntity) this.hitWall(carEntity, pos, nx, nz);

        // A push that carried it far from where the candidates were gathered (dropped inside a building): gather
        // them again around where it is now, carrying on in the same order
        if (Math.abs(pos.x - gx) > 5 || Math.abs(pos.z - gz) > 5) {
          gx = pos.x;
          gz = pos.z;
          const order = c._order;
          near = this.nearColliders(gx, gz, reach);
          i = -1;
          while (i + 1 < near.length && near[i + 1]._order <= order) i++;
        }
      }
    }
  }

  // The car against something that doesn't move, its surface facing (nx, nz): it loses the speed it hits it with (all
  // but a little rebound), scrapes along it, and turns about the corner it hits it with
  hitWall(car, pos, nx, nz) {
    const sin = Math.sin(car.heading), cos = Math.cos(car.heading);
    const a = this._wallBody ??= {}, b = this._wall ??= { mass: 0, vx: 0, vz: 0, angularVel: 0, halfW: 1, halfL: 1 };
    const hit = this._wallHit ??= {};
    // where it touches: the corner furthest into the wall or, flush against it, the middle of the side
    let deepest = -Infinity;
    for (let k = 0; k < 4; k++) {
      const x = k & 1 ? 0.93 : -0.93, z = k & 2 ? 2.7 : -2.7;
      deepest = Math.max(deepest, -((x * cos + z * sin) * nx + (z * cos - x * sin) * nz));
    }
    let cx = 0, cz = 0, total = 0;
    for (let k = 0; k < 4; k++) {
      const x = k & 1 ? 0.93 : -0.93, z = k & 2 ? 2.7 : -2.7;
      const wx = x * cos + z * sin, wz = z * cos - x * sin;
      const weight = Math.max(0, 1 - (deepest + wx * nx + wz * nz) / 0.08);
      cx += wx * weight; cz += wz * weight; total += weight;
    }
    a.x = pos.x; a.z = pos.z;
    a.mass = CAR_DRIVE.mass; a.halfW = 0.93; a.halfL = 2.7;
    a.vx = sin * car.speed + (car.vx || 0);
    a.vz = cos * car.speed + (car.vz || 0);
    a.angularVel = car.angularVel || 0;
    hit.x = b.x = pos.x + cx / total; hit.z = b.z = pos.z + cz / total;
    hit.nx = nx; hit.nz = nz;
    const speed = resolveVehicleContact(a, b, hit);
    if (speed <= 0) return;
    car.speed = a.vx * sin + a.vz * cos;
    car.vx = a.vx - sin * car.speed;
    car.vz = a.vz - cos * car.speed;
    car.angularVel = a.angularVel;
    if (speed < 0.5) return;
    const kick = Math.min(14, hit.impulse / a.mass);
    car.pitchVel = (car.pitchVel || 0) + (sin * nx + cos * nz) * kick * 0.16;
    car.rollVel = (car.rollVel || 0) - (cos * nx - sin * nz) * kick * 0.22;
    car.heaveVel = (car.heaveVel || 0) + Math.min(1.4, kick * 0.11);
    if (speed > 2.2) car.lastCollisionSpark = { x: hit.x, y: pos.y + 0.56, z: hit.z, nx, nz, speed };
  }

  // Pose the skinned characters once every entity has moved: the pedestrian's rig walks (or runs, turns, jumps) it to
  // where it now is, planting its feet on the ground; the cyclist sits on the bike, hands on the grips, feet on the
  // pedals, helmet on its head
  poseCharacters(dt, focusPos = null) {
    const focus = focusPos || this.getActiveEntity()?.position;
    const maxDistSq = 320 * 320;

    const p = this.entities.person;
    if (p) {
      const dx = focus ? p.position.x - focus.x : 0;
      const dz = focus ? p.position.z - focus.z : 0;
      if (this.activeMode === 'person' || dx * dx + dz * dz <= maxDistSq) {
        p._charHidden = false;
        if (p.mesh) p.mesh.visible = true;
        const groundY = this.getGroundHeight(p.position.x, p.position.z, 'person', p.position.y);
        const air = p.position.y - groundY;
        const jumpAir = p.jumping ? Math.max(0.006, air) : p.jumpPrep > 0 ? -(1 - p.jumpPrep / 0.12) : air > 0.3 ? air : 0;
        if (p.shadow) {
          p.shadow.position.y = groundY - p.position.y + 0.02;
          const sScale = Math.max(0.45, 1 - Math.max(0, jumpAir) * 0.35);
          p.shadow.scale.set(sScale, sScale, 1);
        }
        p.rig.exertion = p.exertion;
        p.rig.update(dt, p.position.x, p.position.z, p.heading, personGround, this, jumpAir);
        p.rig.eyes?.(p.eyes);
        p.eyes?.sub(p.position);
        p.crowd.begin();
        p.crowd.add(p.rig, 0);
        p.crowd.end();
      } else if (!p._charHidden) {
        p.rig.placed = false;
        p.crowd.begin();
        p.crowd.end();
        if (p.crowd.updates > 2) {
          if (p.mesh) p.mesh.visible = false;
          p._charHidden = true;
        }
      }
    }

    const b = this.entities.cyclist;
    if (b) {
      const dx = focus ? b.position.x - focus.x : 0;
      const dz = focus ? b.position.z - focus.z : 0;
      if (this.activeMode === 'cyclist' || dx * dx + dz * dz <= maxDistSq) {
        if (b.helmet) b.helmet.visible = true;
        const moved =
          this.activeMode === 'cyclist' ||
          b._riderHidden ||
          b._posedX !== b.position.x ||
          b._posedY !== b.position.y ||
          b._posedZ !== b.position.z ||
          b._posedH !== b.heading ||
          b._posedLean !== b.leanAngle ||
          b._posedPedal !== b.pedalPhase;
        b._riderHidden = false;
        if (moved) {
          b.riderRig.ride(b.leanPivot, b.pedalPhase, b.bikeFrame, b.steerAngle);
          b.riderCrowd.begin();
          b.riderCrowd.add(b.riderRig, 0);
          b.riderCrowd.end();
          b.helmet.quaternion.copy(b.riderRig.headQuaternion);
          b.helmet.position.set(0, 0.2, 0.04).applyQuaternion(b.helmet.quaternion).add(b.riderRig.headPosition);
          b._posedX = b.position.x;
          b._posedY = b.position.y;
          b._posedZ = b.position.z;
          b._posedH = b.heading;
          b._posedLean = b.leanAngle;
          b._posedPedal = b.pedalPhase;
        }
      } else if (!b._riderHidden) {
        b.riderCrowd.begin();
        b.riderCrowd.end();
        if (b.riderCrowd.updates > 2) {
          if (b.helmet) b.helmet.visible = false;
          b._riderHidden = true;
          b._posedX = NaN;
        }
      }
    }
  }

  update(dt, elapsed, focusPos = null) {
    this.updateRotors(dt);

    if (this.activeMode === 'person') {
      this.updatePerson(dt, elapsed);
    } else {
      // Keep the sidewalk pedestrian walking naturally on the ground when not actively controlled
      const p = this.entities.person;
      const walkSpeed = 1.48;
      p.prevX = p.position.x;
      p.prevZ = p.position.z;
      p.speed = walkSpeed;
      p.jumping = false;
      p.jumpPrep = 0;
      p.verticalVel = 0;
      p.position.x += Math.sin(p.heading) * walkSpeed * dt;
      p.position.z += Math.cos(p.heading) * walkSpeed * dt;
      this.resolveHorizontalCollision(p.position, 0.48, null, p);
      p.position.y = this.getGroundHeight(p.position.x, p.position.z, 'person', p.position.y);
      if (p.position.z < -340) p.heading = 0;
      else if (p.position.z > 340) p.heading = Math.PI;
    }

    if (this.activeMode === 'car') {
      this.updateCar(dt, elapsed);
    } else if (this.activeMode === 'cyclist') {
      this.updateCyclist(dt, elapsed);
    } else if (this.activeMode === 'helicopter') {
      this.updateHelicopter(dt, elapsed);
    }

    for (const key of Object.keys(this.entities)) {
      const e = this.entities[key];
      e.mesh.position.copy(e.position);
      e.mesh.rotation.y = e.heading;
    }

    // Modulate clustered vehicle & bike lights by time of day (off during Midday & Golden Hour; fade in at Dusk & Night)
    const glow = cityUniforms && cityUniforms.uInteriorGlow ? cityUniforms.uInteriorGlow.value : 0.48;
    const beamScale = lampScale(glow);
    const car = this.entities.car;
    if (car.lights) {
      car.lights.begin();
      if (beamScale > 0.001) car.lights.add(car.spec, null, beamScale, { lamps: this.carLamps() });
      car.lights.end();
    }
    const bike = this.entities.cyclist;
    if (bike.headLight) {
      const bikeActive = this.activeMode === 'cyclist';
      bike.headLight.intensity = bikeActive ? 115 * beamScale : 0;
    }

    this.updateHelicopterDetails(elapsed, beamScale, focusPos);

    this.poseCharacters(dt, focusPos);
  }

  // The engine is started when the player gets in and stopped once the helicopter is left on the ground. Left in the air, it
  // hovers.
  updateRotors(dt) {
    const h = this.entities.helicopter;
    const active = this.activeMode === 'helicopter';
    if (active || h.position.y > HELICOPTER_FLIGHT.lowest + (parkGroundHeight(h.position.x, h.position.z) ?? 0) + 0.5) {
      h.rotor = Math.min(1, h.rotor + HELICOPTER_FLIGHT.spoolUp * dt);
    } else h.rotor = Math.max(0, h.rotor - HELICOPTER_FLIGHT.spoolDown * dt);
    if (!active && (h.pitchAngle || h.rollAngle)) {
      const k = Math.exp(-dt * 2);
      h.pitchAngle = Math.abs(h.pitchAngle) < 1e-4 ? 0 : h.pitchAngle * k;
      h.rollAngle = Math.abs(h.rollAngle) < 1e-4 ? 0 : h.rollAngle * k;
      this.tiltHelicopter(h);
    }
    const main = MAIN_ROTOR.rate * h.rotor * dt, tail = TAIL_ROTOR.rate * h.rotor * dt;
    h.mainRotorPivot.rotation.y = (h.mainRotorPivot.rotation.y + main * MAIN_ROTOR.direction) % (Math.PI * 2);
    h.tailRotorPivot.rotation.x = (h.tailRotorPivot.rotation.x + tail) % (Math.PI * 2);
    // The blades blur over the angle they turn while a camera's shutter is open: half the frame (a 180° shutter)
    h.mainRotorDisc.sweep.value = main * 0.5;
    h.tailRotorDisc.sweep.value = tail * 0.5;
    h.mainRotorDisc.mesh.scale.y = Math.max(0.05, h.rotor * h.rotor); // they cone up as they lift
  }

  tiltHelicopter(h, sway = 0) {
    h.tiltPivot.rotation.x = h.pitchAngle;
    h.tiltPivot.rotation.z = h.rollAngle;
    h.tiltPivot.position.y = sway;
  }

  // Its lamps, and the people in it
  updateHelicopterDetails(elapsed, night, focusPos) {
    const h = this.entities.helicopter;
    const on = h.rotor > 0.02 ? 1 : 0;
    const flash = (period, at, length) => ((elapsed + period - at) % period < length ? 1 : 0);
    const active = this.activeMode === 'helicopter';
    h.lights.lamps.set(
      on * (1.3 - night * 0.75),
      on * (1.6 + night * 3),
      on * flash(1.25, 0, 0.16) * 14, // the red beacons
      on * Math.max(flash(1.25, 0.6, 0.05), flash(1.25, 0.76, 0.05)) * 40 // the white strobe
    );
    h.lights.landing.value = active ? night * 22 : 0;
    h.lights.cabin.value = on * night * 0.16;
    h.lights.city.value = night * 0.03;
    h.landingLight.intensity = active ? 42000 * night : 0;

    const eye = focusPos || this.getActiveEntity().position;
    const near = Math.hypot(eye.x - h.position.x, eye.y - h.position.y, eye.z - h.position.z) < CREW_DISTANCE;
    h.cabin.visible = near;
    if (near) {
      h.mesh.position.copy(h.position);
      h.mesh.rotation.y = h.heading;
      h.airframe.updateWorldMatrix(true, false);
      if (h.crewShown && h.crewPlace.equals(h.airframe.matrixWorld)) return;
      h.crewPlace.copy(h.airframe.matrixWorld);
      h.crew.begin();
      for (const { rig, seating } of h.crewRigs) {
        rig.sit(h.airframe, seating);
        h.crew.add(rig, 0);
      }
      h.crew.end();
      h.crewShown = h.crew.updates > 2;
    } else if (h.crewShown !== false) {
      h.crew.begin();
      h.crew.end();
      if (h.crew.updates > 2) h.crewShown = false; // (until then it draws one, to compile)
    }
  }

  /** The state of the player's car's lamps: brake, left & right turn */
  carLamps() {
    const state = this.entities.car.carState?.value;
    return [state?.x || 0, 0, 0];
  }

  /** Adds the lamps of the player's car to the LampGlare. Once it is where it is drawn. */
  addLampGlare(glare) {
    const { spec, chassisPivot } = this.entities.car;
    glare.add(spec, chassisPivot.matrixWorld, this.carLamps());
  }

  updatePerson(dt) {
    if (dt <= 0) return;
    const p = this.entities.person;
    const { walk, run, sprint } = ON_FOOT;

    // Sticks go from a walk, halfway out, to a run
    const push = +this.keys.forward || 0;
    let targetSpeed = 0;
    if (push) targetSpeed = this.keys.sprint ? sprint : this.keys.down ? walk * push
      : push < 0.5 ? walk * push * 2 : walk + (run - walk) * (push - 0.5) * 2;
    else if (this.keys.backward) targetSpeed = -ON_FOOT.back * this.keys.backward;

    const turnRate = Math.min(ON_FOOT.turnRate, ON_FOOT.grip / Math.max(1, Math.abs(p.speed)));
    const turn = turnRate * ((+this.keys.left || 0) - (+this.keys.right || 0));
    p.turning = (p.turning || 0) + (turn - (p.turning || 0)) * (1 - Math.exp(-dt * 14));
    p.heading += p.turning * dt;

    const accelerating = Math.abs(targetSpeed) > Math.abs(p.speed) && p.speed * targetSpeed >= 0;
    const acceleration = accelerating
      ? (ON_FOOT.start + (ON_FOOT.topUp - ON_FOOT.start) * Math.min(1, Math.abs(p.speed) / sprint))
        * Math.min(1, Math.max(0.3, Math.abs(targetSpeed) / run)) // (nobody lunges into a stroll)
      : ON_FOOT.stop;
    p.speed += Math.max(-acceleration * dt, Math.min(acceleration * dt, targetSpeed - p.speed));

    const prevX = p.position.x;
    const prevZ = p.position.z;
    p.prevX = prevX;
    p.prevZ = prevZ;
    const sinH = Math.sin(p.heading);
    const cosH = Math.cos(p.heading);
    const nextX = prevX + sinH * p.speed * dt;
    const nextZ = prevZ + cosH * p.speed * dt;
    p.position.x = nextX;
    p.position.z = nextZ;
    this.resolveHorizontalCollision(p.position, 0.48, null, p);

    // Prevent phantom speed buildup when blocked head-on by a building or shoreline boundary
    if (Math.abs(p.position.x - nextX) > 1e-6 || Math.abs(p.position.z - nextZ) > 1e-6) {
      const actualFwd = ((p.position.x - prevX) * sinH + (p.position.z - prevZ) * cosH) / dt;
      if (p.speed > 0 && actualFwd < p.speed) p.speed = Math.max(0, actualFwd);
      else if (p.speed < 0 && actualFwd > p.speed) p.speed = Math.min(0, actualFwd);
    }

    // Out of breath within a quarter of a minute of sprinting, and over it again in half a minute
    const effort = Math.max(0, Math.min(1, (Math.abs(p.speed) - 2.4) / (sprint - 2.4)));
    p.exertion = (p.exertion || 0) + (effort - (p.exertion || 0)) * (1 - Math.exp(-dt / (effort > (p.exertion || 0) ? 9 : 13)));

    const groundY = this.getGroundHeight(p.position.x, p.position.z, 'person', p.position.y);
    const JumpLeadTime = 0.12;
    if (this.keys.up && p.position.y <= groundY + 0.02 && !p.jumping && !(p.jumpPrep > 0)) {
      p.jumpPrep = JumpLeadTime;
    }
    if (p.jumpPrep > 0) {
      p.jumpPrep = Math.max(0, p.jumpPrep - dt);
      p.position.y += (groundY - p.position.y) * (1 - Math.exp(-dt * 18));
      if (Math.abs(groundY - p.position.y) < 1e-3) p.position.y = groundY;
      if (p.jumpPrep === 0) {
        p.verticalVel = ON_FOOT.jump;
        p.jumping = true;
      }
    }
    if (p.jumping || p.position.y > groundY + 0.3) {
      if (p.position.y > groundY + 0.3) {
        p.jumping = true;
        p.jumpPrep = 0;
      }
      p.verticalVel -= ON_FOOT.gravity * dt;
      p.position.y += p.verticalVel * dt;
      if (p.position.y <= groundY) {
        p.position.y = groundY;
        p.verticalVel = 0;
        p.jumping = false;
      }
    } else if (!(p.jumpPrep > 0)) {
      // Stepping up or down ordinary 0.22 m curbs stays grounded so the IK footsteps carry the body smoothly
      p.position.y += (groundY - p.position.y) * (1 - Math.exp(-dt * 18));
      if (Math.abs(groundY - p.position.y) < 1e-3) p.position.y = groundY;
      p.verticalVel = 0;
      p.jumping = false;
    }
  }

  updateCar(dt) {
    if (dt <= 0) return;
    const c = this.entities.car;

    let throttle = 0;
    if (this.keys.forward) throttle = this.keys.forward;
    else if (this.keys.backward) throttle = -this.keys.backward;

    const braking = c.speed * throttle < 0;

    let steerInput = 0;
    if (this.keys.left) steerInput = this.keys.left;
    if (this.keys.right) steerInput = -this.keys.right;

    const prevX = c.position.x;
    const prevZ = c.position.z;
    c.prevX = prevX;
    c.prevZ = prevZ;
    // Handbrake: the rear wheels lock, and slide
    const handbrake = +this.keys.up || 0;
    if (handbrake > 0.5 && throttle * c.speed >= 0) throttle = 0;
    const half = CAR_DRIVE.wheelbase / 2; // the center of mass is halfway between the axles
    const { grip } = CAR_DRIVE;
    let skid = 0;
    // Short steps keep grip, impacts and suspension consistent at different display rates.
    const steps = Math.ceil(dt * 120);
    const step = dt / steps;
    const steerResponse = 1 - Math.exp(-10 * step);
    for (let i = 0; i < steps; i++) {
      const sin = Math.sin(c.heading), cos = Math.cos(c.heading);
      const vx = sin * c.speed + c.vx, vz = cos * c.speed + c.vz;
      let forward = vx * sin + vz * cos;
      let sideways = vx * cos - vz * sin; // to the left
      let yaw = c.angularVel;
      const rolling = Math.abs(forward);
      const speed = driveSpeed(forward, throttle, step, CAR_DRIVE);
      let acceleration = (speed - forward) / step;
      const drag = CAR_DRIVE.drag * forward * rolling; // (air resistance does not use the tires' grip)
      const slowing = acceleration * forward < 0;

      // Steering: full lock at parking speeds, at road speeds as much as turns the car at the limit of its grip (the
      // front tires' slip included). Sliding, the front wheels swing towards where the car is going, as the steering
      // does by itself and as a driver catches a slide.
      const turn = CAR_DRIVE.wheelbase * CAR_DRIVE.cornering;
      const maxSteer = Math.min(CAR_DRIVE.lock, Math.atan(turn / Math.max(rolling * rolling, 1)) + CAR_DRIVE.steerSlip * Math.min(1, rolling / 12));
      const rearSlide = sideways - half * yaw;
      const caught = forward > 3 ? 0.6 * Math.atan2(rearSlide, forward) : 0;
      const targetSteer = Math.max(-CAR_DRIVE.lock, Math.min(CAR_DRIVE.lock, steerInput * maxSteer + caught));
      c.steerAngle += (targetSteer - c.steerAngle) * steerResponse;

      // Braking (or driving off) and cornering share each axle's grip, which goes with the weight on it: braking shifts
      // it forwards. ABS gives up some braking to keep the car steerable.
      const pull = acceleration + drag;
      const shift = Math.max(-0.3, Math.min(0.3, (CAR_DRIVE.loadShift * pull) / 9.81));
      const cornering = Math.sqrt(Math.max(slowing ? (0.75 * grip) ** 2 : 0, grip * grip - pull * pull));
      const rearGrip = cornering * (0.5 + shift) * (1 + CAR_DRIVE.balance);
      // (stability control: the nose never pulls round harder than the lightened tail can follow)
      const frontGrip = Math.min(cornering * (0.5 - shift) * (1 - CAR_DRIVE.balance), rearGrip * (1 - 2 * CAR_DRIVE.balance));

      // Each axle pushes back against its sideways slide, by its slip angle; never more than stops it within the step,
      // so at a crawl the wheels simply roll where they point. (An axle carries half the car, turning about the other.)
      const steerSin = Math.sin(c.steerAngle), steerCos = Math.cos(c.steerAngle);
      const frontSide = sideways + half * yaw;
      const frontSlide = frontSide * steerCos - forward * steerSin;
      const frontRoll = Math.abs(forward * steerCos + frontSide * steerSin);
      const frontSlip = Math.atan2(Math.abs(frontSlide), frontRoll);
      const rearSlip = Math.atan2(Math.abs(rearSlide), rolling);
      const stop = 0.5 / step;
      const front = -Math.sign(frontSlide) * Math.min(frontGrip * tireForce(frontSlip), Math.abs(frontSlide) * stop);
      let rear = -Math.sign(rearSlide) * Math.min(rearGrip * tireForce(rearSlip), Math.abs(rearSlide) * stop) * (1 - handbrake);
      if (handbrake > 0) {
        // Locked wheels drag straight against their motion, whichever way they point
        const moving = Math.hypot(forward, rearSlide);
        const locked = handbrake * Math.min(CAR_DRIVE.sliding * grip * (0.5 + shift), moving * stop);
        if (moving > 1e-6) {
          rear -= (locked * rearSlide) / moving;
          acceleration -= (locked * forward) / moving;
        }
      }
      const used = Math.min(grip, Math.abs(front) + Math.abs(rear));
      if (slowing) acceleration = Math.sign(acceleration) * Math.min(Math.abs(acceleration), Math.sqrt(grip * grip - used * used) + Math.abs(drag));
      const sliding = (slip) => Math.min(1, Math.max(0, slip / CAR_DRIVE.slipPeak - 1));
      skid = Math.max(skid, Math.max(sliding(frontSlip), sliding(rearSlip), handbrake) * Math.min(1, Math.hypot(forward, sideways) / 4));

      const before = forward;
      forward += (acceleration - front * steerSin) * step;
      if (before * forward < 0 && !throttle) forward = 0;
      sideways += (front * steerCos + rear) * step;
      yaw += ((front * steerCos - rear) / half) * step;
      c.angularVel = yaw;
      c.heading += yaw * step;

      // Turning the chassis does not turn its momentum: only the tires do.
      const worldX = sin * forward + cos * sideways, worldZ = cos * forward - sin * sideways;
      const nextSin = Math.sin(c.heading), nextCos = Math.cos(c.heading);
      c.speed = worldX * nextSin + worldZ * nextCos;
      const slip = worldX * nextCos - worldZ * nextSin;
      c.vx = nextCos * slip;
      c.vz = -nextSin * slip;
      c.position.x += worldX * step;
      c.position.z += worldZ * step;
      this.resolveHorizontalCollision(c.position, 1.35, c);
      const lift = this.rideGround(c, step);

      const targetPitch = -Math.max(-1, Math.min(1, acceleration / CAR_DRIVE.acceleration)) * 0.026 - lift.pitch;
      const targetRoll = Math.max(-0.09, Math.min(0.09, (front + rear) * 0.012)) + lift.roll;
      c.pitchVel += ((targetPitch - c.chassisPivot.rotation.x) * 68 - c.pitchVel * 11.2) * step;
      c.rollVel += ((targetRoll - c.chassisPivot.rotation.z) * 68 - c.rollVel * 11.2) * step;
      c.chassisPivot.rotation.x = Math.max(-0.22, Math.min(0.22, c.chassisPivot.rotation.x + c.pitchVel * step));
      c.chassisPivot.rotation.z = Math.max(-0.26, Math.min(0.26, c.chassisPivot.rotation.z + c.rollVel * step));
      c.heaveVel += (-c.heaveY * 85 - c.heaveVel * 12) * step;
      c.heaveY = Math.max(-0.08, Math.min(0.14, c.heaveY + c.heaveVel * step));
    }
    c.skid = skid; // how much its tires slide (0 to 1)
    c.chassisPivot.position.y = c.heaveY;

    if (c.carState) {
      c.carState.value.x = braking ? 1 : 0;
      c.carState.value.w = c.speed < -0.2 ? 1 : 0;
    }

    const forwardDist = (c.position.x - prevX) * Math.sin(c.heading) + (c.position.z - prevZ) * Math.cos(c.heading);
    const rawWheelStep = forwardDist / 0.35;
    const wheelStep = Math.sign(rawWheelStep) * Math.min(Math.abs(rawWheelStep), 0.48);
    c.wheelSpin = (c.wheelSpin + wheelStep) % (Math.PI * 2);
    c.rearSpin = ((c.rearSpin ?? 0.55) + wheelStep * (1 - handbrake)) % (Math.PI * 2);
    for (const w of c.wheels) {
      w.tire.rotation.x = w.isFront ? c.wheelSpin : c.rearSpin;
      if (w.isFront) {
        w.steerPivot.rotation.y = c.steerAngle;
      }
    }
    if (c.wheelBlur) c.wheelBlur.value = Math.abs(wheelStep);
  }

  // The car's wheels follow the ground, each up and down curbs by itself (as fast as a tire rolls over an edge), and
  // its body rides on them: returns how far they tilt it, nose up & left side up (rad). The body's springs take up
  // the step: it rises after its wheels.
  rideGround(c, step) {
    const lift = this._lift ??= { pitch: 0, roll: 0 };
    lift.pitch = lift.roll = 0;
    if (!c.wheels.length) {
      c.position.y = this.getGroundHeight(c.position.x, c.position.z, 'car', c.position.y);
      return lift;
    }
    const sin = Math.sin(c.heading), cos = Math.cos(c.heading);
    const climb = Math.max(1.5, 1.2 * Math.abs(c.speed)) * step;
    let mean = 0;
    for (const w of c.wheels) {
      const { x, z } = w.steerPivot.position;
      const ground = this.getGroundHeight(c.position.x + x * cos + z * sin, c.position.z - x * sin + z * cos, 'car', c.position.y);
      w.ground = w.ground === undefined ? ground : w.ground + Math.max(-climb, Math.min(climb, ground - w.ground));
      mean += w.ground / c.wheels.length;
      lift.pitch += (Math.sign(z) * w.ground) / (2 * CAR_DRIVE.wheelbase);
      lift.roll += (Math.sign(x) * w.ground) / (4 * Math.abs(x));
    }
    for (const w of c.wheels) w.steerPivot.position.y = 0.35 + w.ground - mean;
    c.heaveY = Math.max(-0.08, Math.min(0.14, c.heaveY - (mean - c.position.y)));
    c.position.y = mean;
    return lift;
  }

  // The rider leans the bicycle into a turn, and it turns as sharply as it leans: tightly at walking pace, wide at speed.
  // S brakes with both brakes. Space locks the rear wheel, which slides: steering then swings the tail out.
  updateCyclist(dt) {
    if (dt <= 0) return;
    const b = this.entities.cyclist;
    const drive = BICYCLE_DRIVE;

    const lock = +this.keys.up || 0;
    let throttle = 0;
    if (this.keys.forward && !lock) throttle = +this.keys.forward;
    else if (this.keys.backward && (b.speed > 0 || !lock)) throttle = -this.keys.backward;
    // Pause briefly at zero after braking from forward travel so holding S stops cleanly before backing up
    if (b._brakeHold > 0 && throttle < 0) {
      b._brakeHold = Math.max(0, b._brakeHold - dt);
      throttle = 0;
    } else b._brakeHold = 0;

    let steerInput = 0;
    if (this.keys.left) steerInput = +this.keys.left;
    if (this.keys.right) steerInput = -this.keys.right;

    const prevX = b.position.x, prevZ = b.position.z;
    const downhill = 9.81 * Math.sin(b.leanPivot.rotation.x || 0);
    const steps = Math.ceil(dt * 120);
    const step = dt / steps;
    const steerResponse = 1 - Math.exp(-drive.steering * step);
    let turn = 0, slip = 0;
    for (let i = 0; i < steps; i++) {
      const sin = Math.sin(b.heading), cos = Math.cos(b.heading);
      const before = b.speed;
      const pace = Math.abs(before);
      const locked = before > 0 ? lock : 0;
      let sideways = (b.vx || 0) * cos - (b.vz || 0) * sin; // to the left

      // Steering: how far it turns per metre, by the angle of the bars at walking pace and by the lean at speed
      b.steer = (b.steer || 0) + (steerInput - (b.steer || 0)) * steerResponse;
      turn = (b.steer * drive.turn) / Math.cbrt(1 + ((drive.turn * pace * pace) / drive.cornering) ** 3);
      let yaw = turn * before;
      slip = pace > 1 ? Math.atan2(sideways, pace) : 0;
      const sliding = locked * Math.min(1, pace / 4);
      // The tail comes round, until the bicycle is nearly broadside
      if (sliding) yaw *= 1 + sliding * (1.7 - Math.min(2.7, Math.max(0, (-slip * Math.sign(yaw)) / drive.broadside) * 2.7));

      // Tires that hold the bicycle in a turn have less grip left to brake
      const cornering = Math.min(1, Math.abs(turn * before * before) / (drive.cornering * 1.25));
      const effort = before > 0 && throttle < 0 ? throttle * Math.sqrt(1 - cornering * cornering) : throttle;
      let speed = driveSpeed(before, effort, step, drive);
      if (pace > 0.5) speed += downhill * step;
      if (locked) speed = Math.max(0, speed - locked * drive.skid * step);
      if (before > 0 && (speed < 0 || (throttle < 0 && speed < 0.05))) {
        speed = 0;
        if (!lock) b._brakeHold = 0.25;
        throttle = 0;
      }

      b.heading += yaw * step;
      const worldX = sin * speed + cos * sideways, worldZ = cos * speed - sin * sideways;
      const nextSin = Math.sin(b.heading), nextCos = Math.cos(b.heading);
      // The tires push it back in line with its wheels
      b.speed = worldX * nextSin + worldZ * nextCos;
      sideways = worldX * nextCos - worldZ * nextSin;
      sideways -= Math.sign(sideways) * Math.min(Math.abs(sideways), (drive.grip + (drive.sliding - drive.grip) * sliding) * step);
      b.vx = nextCos * sideways;
      b.vz = -nextSin * sideways;
      b.position.x += (nextSin * b.speed + b.vx) * step;
      b.position.z += (nextCos * b.speed + b.vz) * step;
    }

    const nextX = b.position.x, nextZ = b.position.z;
    const sinH = Math.sin(b.heading), cosH = Math.cos(b.heading);
    this.resolveHorizontalCollision(b.position, 0.65, null, b);

    // Prevent phantom speed buildup when blocked head-on by a building or shoreline boundary
    if (Math.abs(b.position.x - nextX) > 1e-6 || Math.abs(b.position.z - nextZ) > 1e-6) {
      const actualFwd = ((b.position.x - prevX) * sinH + (b.position.z - prevZ) * cosH) / dt;
      if (b.speed > 0 && actualFwd < b.speed) b.speed = Math.max(0, actualFwd);
      else if (b.speed < 0 && actualFwd > b.speed) b.speed = Math.min(0, actualFwd);
      b.vx = b.vz = 0;
    }
    const pace = Math.abs(b.speed);
    const sliding = b.speed > 0 ? lock * Math.min(1, pace / 2) : 0;

    // Each wheel follows the ground, up and down curbs as fast as it rolls over them
    const climb = Math.max(1.5, 0.8 * pace) * dt;
    const wheelbase = 1.16;
    const follow = (height, along) => {
      const ground = this.getGroundHeight(b.position.x + sinH * along, b.position.z + cosH * along, 'cyclist', b.position.y);
      const from = height ?? ground, rise = ground - from;
      // (a curb, not a slope: heard by audio-system.js)
      if (Math.abs(rise) > 0.1 && pace > 0.8 && !(b._bumpTime > 0)) {
        b.bumps = (b.bumps || 0) + 1;
        b.bumpSpeed = pace * (rise > 0 ? 1 : 0.7);
        b._bumpTime = Math.min(0.2, (0.6 * wheelbase) / pace); // (the other wheel is still to come)
      }
      return from + Math.max(-climb, Math.min(climb, rise));
    };
    b._bumpTime = Math.max(0, (b._bumpTime || 0) - dt);
    b.frontY = follow(b.frontY, wheelbase / 2);
    b.rearY = follow(b.rearY, -wheelbase / 2);
    b.position.y = (b.frontY + b.rearY) / 2;
    const pitch = -Math.atan2(Math.max(-0.6, Math.min(0.6, b.frontY - b.rearY)), wheelbase);
    b.leanPivot.rotation.x += (pitch - b.leanPivot.rotation.x) * (1 - Math.exp(-14 * dt));

    const targetLean = -Math.atan((turn * b.speed * pace) / 9.81) * drive.lean;
    b.leanAngle += (targetLean - b.leanAngle) * (1 - Math.exp(-10 * dt));
    b.leanPivot.rotation.z = b.leanAngle;
    // Sliding, the front wheel keeps pointing where the bicycle goes
    b.steerAngle = Math.max(-0.7, Math.min(0.7, Math.atan(turn * wheelbase) + slip));
    if (b.steerPivot) b.steerPivot.quaternion.setFromAxisAngle(b.bikeFrame.steering.axis, b.steerAngle);

    const wheelDelta = (b.speed / 0.344) * dt;
    b.frontWheel.rotation.x += wheelDelta;
    b.rearWheel.rotation.x += wheelDelta * (1 - lock);

    this.pedal(b, Math.max(0, throttle), dt);
    b.braking = b.speed > 0 ? Math.max(0, -throttle) : 0;
    b.skid = sliding;
  }

  // The rider changes gear to keep the cranks at 60 to 95 turns a minute, and freewheels with the pedals level. The
  // rider's feet follow the pedals (see poseCharacters).
  pedal(b, effort, dt) {
    const { gears } = BICYCLE_DRIVE;
    const speed = Math.max(0, b.speed);
    b.gear = b.gear || 0;
    b._shiftTime = Math.max(0, (b._shiftTime || 0) - dt);
    if (speed < 0.5) b.gear = 0;
    else if (b._shiftTime === 0) {
      const cadence = speed / gears[b.gear];
      const gear = b.gear + (effort > 0 && cadence > 1.3 + 0.3 * effort && b.gear < gears.length - 1 ? 1 : cadence < 1 && b.gear > 0 ? -1 : 0);
      if (gear !== b.gear) b._shiftTime = 0.3;
      b.gear = gear;
    }
    b.effort = effort;
    let cadence = effort > 0 ? speed / gears[b.gear] : 0; // turns a second
    if (!effort && speed > 0.5) {
      const level = Math.PI - ((((b.pedalPhase - Math.PI / 2) % Math.PI) + Math.PI) % Math.PI); // left until they are level
      if (level < Math.PI - 0.35) cadence = Math.min(speed / gears[b.gear], 0.25 + level * 0.3);
    }
    b.cadence = (b.cadence || 0) + (cadence - (b.cadence || 0)) * (1 - Math.exp(-14 * dt));
    b.pedalPhase += b.cadence * Math.PI * 2 * dt;
    b.crankPivot.rotation.x = b.pedalPhase;
    for (const pedal of b.pedals) pedal.rotation.x = -b.pedalPhase;
  }

  updateHelicopter(dt, elapsed) {
    const h = this.entities.helicopter;
    const F = HELICOPTER_FLIGHT;
    const forward = this.keys.forward || -this.keys.backward || 0;
    const yaw = this.keys.left || -this.keys.right || 0;
    let collective = this.keys.up || -this.keys.down || 0;

    const lowest = F.lowest + (parkGroundHeight(h.position.x, h.position.z) ?? 0);
    const landed = h.position.y <= lowest + 0.02 && !(h.verticalSpeed > 0.2);
    // Nothing happens before the rotor is up to speed. To fly off along the ground, it lifts a little first.
    const lift = Math.max(0, Math.min(1, ((h.rotor ?? 1) - 0.7) / 0.25));
    if (landed && !collective && forward) collective = 0.35 * Math.abs(forward);

    // The rotor pulls it along as it tilts, against the drag of the air that holds it at its top speed
    const limit = forward < 0 ? F.speed * F.reverse : F.speed;
    const pull = forward * F.acceleration * lift * (landed ? 0.2 : 1);
    const before = h.speed;
    h.speed += pull * dt;
    h.speed *= Math.exp(-dt * (forward ? F.acceleration / F.speed * Math.abs(before) / limit : F.coast));
    if (landed) h.speed *= Math.exp(-dt * 6);
    h.speed = Math.max(-F.speed * F.reverse, Math.min(F.speed, h.speed));
    const acceleration = dt > 0 ? (h.speed - before) / dt : 0;

    h.verticalSpeed += collective * F.lift * lift * dt;
    if (!collective) h.verticalSpeed *= Math.exp(-dt * F.sink);
    h.verticalSpeed = Math.max(-F.climb, Math.min(F.climb, h.verticalSpeed));

    // The nose turns at once, but the helicopter flies on the way it was going until the bank pulls it round
    const fast = Math.min(1, Math.abs(before) / F.speed);
    const turn = yaw * (F.turn + (F.fastTurn - F.turn) * fast) * lift * (landed ? 0 : 1);
    h.yawRate = (h.yawRate || 0) + (turn - (h.yawRate || 0)) * Math.min(1, dt * 4.5);
    const angle = h.yawRate * dt;
    h.heading += angle;
    const total = Math.hypot(h.speed, h.slip || 0);
    const slip = ((h.slip || 0) * Math.cos(angle) - h.speed * Math.sin(angle)) * Math.exp(-dt * (landed ? 6 : F.grip));
    if (h.slip || angle) h.speed = Math.sign(h.speed) * Math.sqrt(Math.max(0, total * total - slip * slip));
    h.slip = slip;

    const sin = Math.sin(h.heading), cos = Math.cos(h.heading);
    h.vx = cos * h.slip;
    h.vz = -sin * h.slip;
    h.position.x += (sin * h.speed + h.vx) * dt;
    h.position.z += (cos * h.speed + h.vz) * dt;
    h.position.y += h.verticalSpeed * dt;

    if (h.position.y < lowest) {
      this.reportCollision(h, groundCollider, 'ground', h.position.x, lowest, h.position.z, 0, 1, 0, -h.verticalSpeed);
      h.verticalSpeed = Math.max(0, h.verticalSpeed);
    }
    h.position.y = Math.max(lowest, Math.min(380, h.position.y));
    this.resolveHorizontalCollision(h.position, 4.5, null, h);

    // Nose down to speed up & up to slow down, banked into turns, level near the ground
    const height = Math.min(1, Math.max(0, h.position.y - lowest) / 4);
    const pitch = Math.max(-0.3, Math.min(0.36, h.speed / F.speed * 0.13 + acceleration * 0.014)) * height;
    const roll = -Math.max(-0.62, Math.min(0.62, h.yawRate * (0.06 + Math.abs(h.speed) * 0.02))) * height;
    h.pitchAngle += (pitch - h.pitchAngle) * Math.min(1, dt * 2.8);
    h.rollAngle += (roll - h.rollAngle) * Math.min(1, dt * 3.4);
    // In a hover it is never quite still
    const hover = height * (1 - fast);
    this.tiltHelicopter(h, (Math.sin(elapsed * 1.3) + Math.sin(elapsed * 2.17) * 0.5) * 0.06 * hover);
    h.tiltPivot.rotation.x += (Math.sin(elapsed * 0.9) + Math.sin(elapsed * 1.63)) * 0.006 * hover;
    h.tiltPivot.rotation.z += (Math.sin(elapsed * 1.1) + Math.sin(elapsed * 1.87)) * 0.006 * hover;
    if (h.rotorHead) {
      const k = Math.min(1, dt * 6);
      h.rotorHead.rotation.x += (forward * 0.05 * lift - h.rotorHead.rotation.x) * k;
      h.rotorHead.rotation.z += (-yaw * 0.035 * lift - h.rotorHead.rotation.z) * k;
    }
  }
}

export { ThirdPersonControllerManager };
