import { CENTRAL_PARK_BOUNDS, getIslandBoundsAtZ, signalPhase, walkSignal } from './city-config.js';
import { parkGroundHeight } from './park-ground.js';
import { coverDistance } from './park-fields.js';

const MOTOR_RANGE = 180; // Counted as traffic; the city ambience stands for what is beyond the voices' own range
const VOICE_RANGE = 125;
const SIREN_RANGE = 220;
const PEOPLE_RANGE = 45;
const SIGNAL_RANGE = 35;
const unit = (value) => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
const seedAt = (index) => ((Math.imul(index + 1, 2654435761) >>> 0) / 4294967296);

function driveLoad(keys, speed) {
  // Match the controller's forward priority, and distinguish propulsion from braking.
  const throttle = unit(+keys.forward) || -unit(+keys.backward);
  if (speed * throttle < 0) return 0;
  return Math.abs(throttle);
}

function helicopterVerticalSpeed(entity) {
  const speed = Number.isFinite(entity.verticalSpeed) ? entity.verticalSpeed : 0;
  // The controller clamps altitude without clearing its stored vertical velocity.
  return (entity.position.y <= 0.25 && speed < 0) || (entity.position.y >= 380 && speed > 0) ? 0 : speed;
}

function helicopterLoad(entity, keys, verticalSpeed) {
  const forward = unit(+keys.forward) || -unit(+keys.backward);
  const collective = unit(+keys.up) || -unit(+keys.down);
  const grounded = entity.position.y <= 0.35 && verticalSpeed <= 0.03;
  return unit((grounded ? 0.12 : 0.45)
    + 0.28 * Math.max(collective, 0) - 0.16 * Math.max(-collective, 0)
    + 0.15 * unit(verticalSpeed / 16) - 0.08 * unit(-verticalSpeed / 16)
    + 0.1 * Math.abs(forward) + 0.12 * unit(Math.abs(entity.speed) / 52));
}

function roadLoad(speed, acceleration, maxAcceleration) {
  // Constant speed still needs power against rolling resistance and air drag.
  return unit(acceleration / maxAcceleration + unit(speed / 2) * (0.12 + 0.28 * unit(speed / 30) ** 2));
}

// What the player's car is doing, for its voice. The driving physics works out how much the tires slide (0 to 1).
function writeDrive(item, car, keys) {
  const handbrake = unit(+keys.up);
  const throttle = unit(+keys.forward) || -unit(+keys.backward);
  const forward = Math.abs(car.speed) || 0;
  const braking = car.speed * throttle < 0 ? Math.abs(throttle) * unit((forward - 5) / 10) : 0;
  item.speed = forward;
  item.load = driveLoad(keys, car.speed);
  item.locked = handbrake;
  // Braking hard, the tires are kept just short of locking
  item.sliding = Math.max(unit(car.skid), braking * 0.2);
  item.slideSpeed = Math.max(Math.hypot(car.vx, car.vz, handbrake * forward) || 0, braking * forward * 0.2);
}

// ...and the bicycle, whose controller works out how it is ridden
function writeRide(item, bike) {
  item.speed = Math.abs(bike.speed) || 0;
  item.load = unit(bike.effort);
  item.cadence = bike.cadence || 0;
  item.braking = unit(bike.braking);
  item.sliding = unit(bike.skid);
}

function writeMotor(item, id, kind, x, y, z, speed, load, heading, player, seed, blocked, gain, range, verticalSpeed = 0, acceleration = 0) {
  item.id = id;
  item.kind = kind;
  item.x = x;
  item.y = y;
  item.z = z;
  item.speed = Number.isFinite(speed) ? Math.abs(speed) : 0;
  item.load = unit(load);
  item.verticalSpeed = Number.isFinite(verticalSpeed) ? verticalSpeed : 0;
  item.heading = heading;
  item.player = player;
  item.seed = seed;
  item.blocked = blocked;
  item.warning = false;
  item.acceleration = acceleration;
  item.sliding = item.slideSpeed = item.locked = item.cadence = item.braking = 0;
  item.soft = false;
  item.gain = gain;
  item.range = range;
}

// Bounded insertion keeps only nearby candidates. Records and the public array are reused across collections.
class NearestSources {
  constructor(limit) {
    this.pool = Array.from({ length: limit }, () => ({}));
    this.items = [];
    this.scores = new Float64Array(limit);
  }

  take(score) {
    let i = this.items.length;
    let item;
    if (i < this.pool.length) item = this.pool[i];
    else {
      if (score >= this.scores[i - 1]) return null;
      item = this.items[--i];
    }
    while (i > 0 && score < this.scores[i - 1]) {
      this.items[i] = this.items[i - 1];
      this.scores[i] = this.scores[i - 1];
      i--;
    }
    this.items[i] = item;
    this.scores[i] = score;
    return item;
  }
}

// Read at audio's control rate (10 Hz), after simulation updates. Snapshots remain valid until the next collect().
// IDs are the simulation objects, independent of pooled record order, so voices survive ranking changes/recycling.
class CityAudioSources {
  constructor({ controllerManager, trafficSystem, highwayTraffic, streetDetails }) {
    this.controllers = controllerManager;
    this.players = Object.values(controllerManager.entities);
    this.cars = trafficSystem.cars;
    this.buses = trafficSystem.buses;
    this.peds = trafficSystem.peds;
    this.highwayCars = highwayTraffic.cars;
    this.signalSites = streetDetails.audioSignals;
    this.motors = new NearestSources(10);
    this.sirens = new NearestSources(2);
    this.people = new NearestSources(6);
    this.signals = new NearestSources(2);
    this.driven = {};
    this.snapshot = {
      motors: this.motors.items, sirens: this.sirens.items,
      people: this.people.items, signals: this.signals.items, traffic: 0, motion: 0, park: 0, water: 0, city: 1
    };
  }

  distanceSq(x, y, z) {
    const dx = x - this.listener.x;
    const dy = y - this.listener.y;
    const dz = z - this.listener.z;
    return dx * dx + dy * dy + dz * dz;
  }

  motor(id, kind, x, y, z, speed, load, heading, police, player, seed, blocked, gain = 1, range = kind === 'helicopter' ? 500 : VOICE_RANGE, verticalSpeed = 0, acceleration = 0) {
    const d2 = this.distanceSq(x, y, z);
    if (!Number.isFinite(d2)) return;
    if (police && d2 <= SIREN_RANGE * SIREN_RANGE) {
      const siren = this.sirens.take(d2);
      if (siren) writeMotor(siren, id, 'siren', x, y, z, speed, load, heading, player, seed, blocked, 1, 200, 0, acceleration);
    }
    if (d2 > range * range) return;
    // Voices go to the loudest vehicles: a bus carries farther than a car, and a waiting car is easily masked
    const loudness = (kind === 'bus' ? 1.6 : 1) * (speed < 0.5 ? 0.7 : 1);
    const item = this.motors.take(player ? -1 : d2 / (loudness * loudness));
    if (!item) return;
    writeMotor(item, id, kind, x, y, z, speed, load, heading, player, seed, blocked, gain, range, verticalSpeed, acceleration);
    return item;
  }

  person(id, x, y, z, speed, grounded, rig, player = false, priority = player) {
    const d2 = this.distanceSq(x, y, z);
    if (!Number.isFinite(d2) || d2 > PEOPLE_RANGE * PEOPLE_RANGE) return;
    const item = this.people.take(priority ? -1 : d2);
    if (!item) return;
    item.id = id;
    item.x = x;
    item.y = y;
    item.z = z;
    item.speed = Number.isFinite(speed) ? Math.abs(speed) : 0;
    item.grounded = grounded;
    item.seed = rig.seed;
    item.phase = rig.phase;
    item.player = player;
    item.conversation = player ? null : id.conversation || null;
    const left = rig.feet[0], right = rig.feet[1];
    item.leftX = left.px; item.leftY = left.py; item.leftZ = left.pz;
    item.rightX = right.px; item.rightY = right.py; item.rightZ = right.pz;
  }

  // Central Park's lawns & woods
  onGrass(x, z) {
    return this.snapshot.park > 0 && !['road', 'path', 'plaza', 'court', 'rock'].some((c) => coverDistance(c, x, z) > 0);
  }

  // What is underfoot: lawns & woods give way, streets & the park's roads are asphalt
  ground(x, z) {
    if (this.onGrass(x, z)) return 'grass';
    if (this.snapshot.park > 0) return ['road', 'path'].some((c) => coverDistance(c, x, z) > 0) ? 'asphalt' : 'concrete';
    return this.controllers.isPointOnSidewalk?.(x, z) === false ? 'asphalt' : 'concrete';
  }

  streetVehicles(vehicles, elapsed, seedOffset) {
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v.edge) continue;
      const d2 = this.distanceSq(v.x, 0.7, v.z);
      const range = v.isPolice ? SIREN_RANGE : MOTOR_RANGE;
      if (!Number.isFinite(d2) || d2 > range * range) continue;
      if (d2 <= MOTOR_RANGE * MOTOR_RANGE) {
        this.snapshot.traffic += (1 - d2 / (MOTOR_RANGE * MOTOR_RANGE)) * (0.2 + 0.8 * unit(v.speed / 12));
      }
      const green = !v.edge.to.signal || signalPhase(elapsed, v.edge.axisIndex === 0) === 'green';
      const blocked = v.wait > 2 && v.speed < 0.5 && v.gap < 8 && v.leaderSpeed < 0.5 && green && !v.conn && !v.yielding;
      const item = this.motor(v, v.bus ? 'bus' : v.isPolice ? 'v8' : v.engine, v.x, 0.7, v.z,
        v.speed, roadLoad(v.speed, v.acc, v.driver.a), v.yaw + v.yawOffset, !!v.isPolice, false, seedAt(seedOffset + i), blocked, 1, VOICE_RANGE, 0, v.acc);
      // (a driver dodging the player, see traffic.js react)
      if (item) item.warning = !!v.warning;
    }
  }

  // The state of the car or bicycle the player rides, between collections: its sounds answer at once
  drive() {
    const entity = this.controllers.getActiveEntity();
    if (entity.type === 'car') writeDrive(this.driven, entity, this.controllers.keys);
    else if (entity.type === 'cyclist') writeRide(this.driven, entity);
    else return null;
    this.driven.id = entity;
    return this.driven;
  }

  // How deep into Central Park and how close to the rivers the listener is
  surroundings({ x, z }) {
    const cp = CENTRAL_PARK_BOUNDS;
    this.snapshot.park = unit(Math.min(x - cp.minX, cp.maxX - x, z - cp.minZ, cp.maxZ - z) / 120);
    const { westX, eastX } = getIslandBoundsAtZ(z);
    const inland = Math.min(x - westX, eastX - x);
    this.snapshot.water = 1 - unit(inland / 70);
    this.snapshot.city = unit((inland + 400) / 400); // Fades out over the harbor
  }

  collect(listenerPosition, elapsed) {
    this.listener = listenerPosition;
    this.motors.items.length = this.sirens.items.length = this.people.items.length = this.signals.items.length = 0;
    this.snapshot.traffic = 0;
    this.surroundings(listenerPosition);
    const active = this.controllers.getActiveEntity();
    const keys = this.controllers.keys;
    this.snapshot.motion = active.type === 'person' ? active.rig.speed
      : active.type === 'cyclist' ? active.speed * 1.8 // (nothing between the rider's ears and the wind)
      : Math.hypot(active.speed, active.type === 'helicopter' ? helicopterVerticalSpeed(active) : 0);

    for (let i = 0; i < this.players.length; i++) {
      const entity = this.players[i];
      if (entity.mesh.visible === false || entity.position.y < (parkGroundHeight(entity.position.x, entity.position.z, entity.position.y) ?? 0) - 0.1) continue;
      const { x, y, z } = entity.position;
      const player = entity === active;
      if (entity.type === 'person') {
        const ground = this.controllers.getGroundHeight(x, z, 'person', y);
        const grounded = y <= ground + 0.03 && Math.abs(entity.verticalVel) < 0.1;
        this.person(entity, x, y, z, entity.rig.speed, grounded, entity.rig, true, player);
      } else {
        // Inactive bicycles stop updating and are silent, even if their stored speed is left over from riding.
        if (!player && entity.type === 'cyclist') continue;
        if (entity.rotor <= 0.02) continue; // A helicopter whose engine has stopped
        const kind = entity.type === 'car' ? 'v8' : entity.type;
        const helicopter = kind === 'helicopter';
        const verticalSpeed = player && helicopter ? helicopterVerticalSpeed(entity) : 0;
        const load = player ? helicopter ? helicopterLoad(entity, keys, verticalSpeed) : driveLoad(keys, entity.speed) : 0;
        const gain = player ? 1 : helicopter ? 0.22 : 0.5;
        const range = helicopter ? (player ? 500 : 200) : VOICE_RANGE;
        const item = this.motor(entity, kind, x, y + (helicopter ? 2.95 : 0.7), z, player ? entity.speed : 0, load, entity.heading,
          false, player, seedAt(i), false, gain, range, verticalSpeed);
        if (item && player && kind === 'v8') writeDrive(item, entity, keys);
        if (item && helicopter) {
          item.rotor = entity.rotor;
          item.bank = Math.abs(entity.rollAngle);
        }
        if (item && kind === 'cyclist') {
          writeRide(item, entity);
          item.soft = this.driven.soft = this.onGrass(x, z);
        }
      }
    }

    this.streetVehicles(this.cars, elapsed, 100);
    this.streetVehicles(this.buses, elapsed, 1000);
    for (let i = 0; i < this.highwayCars.length; i++) {
      const car = this.highwayCars[i];
      // Lane ends sink into the road and the Battery tunnel is underground; neither should sound above ground.
      if (!car.placed || car.y < -0.05) continue;
      const d2 = this.distanceSq(car.x, car.y + 0.7, car.z);
      if (!Number.isFinite(d2) || d2 > MOTOR_RANGE * MOTOR_RANGE) continue;
      this.snapshot.traffic += (1 - d2 / (MOTOR_RANGE * MOTOR_RANGE)) * (0.2 + 0.8 * unit(car.v / 12));
      this.motor(car, car.engine, car.x, car.y + 0.7, car.z,
        car.v, roadLoad(car.v, car.acc, 1.6), car.yaw, false, false, seedAt(2000 + i), car.v < 0.5);
    }
    this.snapshot.traffic = unit(this.snapshot.traffic / 16);

    for (let i = 0; i < this.peds.length; i++) {
      const ped = this.peds[i];
      if (!ped.placed) continue;
      const t = (ped.x - ped.ax) * ped.ux + (ped.z - ped.az) * ped.uz;
      const y = ped.node && t > 2 && t < ped.len - 2 ? 0.012 : 0.22;
      this.person(ped, ped.x, y, ped.z, ped.v, true, ped.rig);
    }
    for (let i = 0; i < this.signalSites.length; i++) {
      const site = this.signalSites[i];
      const d2 = this.distanceSq(site.x, site.y, site.z);
      if (!Number.isFinite(d2) || d2 > SIGNAL_RANGE * SIGNAL_RANGE) continue;
      const item = this.signals.take(d2);
      if (!item) continue;
      item.id = site;
      item.x = site.x;
      item.y = site.y;
      item.z = site.z;
      item.walk = walkSignal(elapsed, site.isAvenue);
      item.seed = seedAt(10000 + i);
    }
    return this.snapshot;
  }
}

export { CityAudioSources };
