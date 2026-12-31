import { createSynthResources, hydrateResources, createMotorVoice, setControlRate } from './audio-synthesis.js';
import { createEventResources, playEvent, createAmbience } from './audio-events.js';
import { CityAudioSources } from './audio-sources.js';
import { CityAcoustics } from './audio-acoustics.js';

const HRTF_RANGE = 40; // Beyond it, front and back are hard to tell apart in a street anyway
const HRTF_MOTORS = 3;
const HRTF_GAIN = 1.22; // An HRTF panner is this much louder than an equal-power one
const ROLLOFF = 1.15;
// Positions step at the 10 Hz control rate: a glide about as long as the step keeps near passes from fluttering.
// The listener glides alike, so that what moves with the camera stays put.
const GLIDE = 0.09;

// Reference distance and range (m) of the one-shot sounds
const EVENT_REACH = {
  crash: [4, 50], horn: [8, 140], chirp: [6, 110], airbrake: [4, 45], talk: [2, 30], footstep: [1.8, 22], breath: [2, 14], signal: [1.8, 35],
  bell: [5, 70], shift: [4, 20], bump: [4, 35]
};

// Felt under the rider or right behind them: panning them in detail would add nothing
const PLAIN_EVENTS = new Set(['footstep', 'breath', 'signal', 'shift', 'bump']);
// What the player's vehicle does, from audio-sources.js to its voice
const DRIVE_PARAMS = ['speed', 'load', 'sliding', 'slideSpeed', 'locked', 'cadence', 'braking', 'soft'];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const smooth = (param, value, now, time = 0.035, immediate = false) => {
  param.cancelScheduledValues(now);
  if (immediate) param.setValueAtTime(value, now);
  else param.setTargetAtTime(value, now, time);
};

// Schedules only the changes that can be heard: most of the parameters hold still most of the time.
class Control {
  constructor(param, epsilon) {
    this.param = param;
    this.epsilon = epsilon;
    this.target = NaN;
  }

  set(value, now, time, immediate = false) {
    if (Math.abs(value - this.target) < this.epsilon) return;
    smooth(this.param, value, now, time, immediate);
    this.target = value;
  }
}

// Direct sound is muffled behind buildings; the shared reflection path keeps some diffuse sound around corners.
// All voices share one short convolution and the existing collision grid, with no mesh traversal or per-voice reverb.
class SpatialEmitter {
  constructor(context, dry, reflections, acoustics, refDistance, { height = 0, directional = false, hrtf = true } = {}) {
    this.context = context;
    this.height = height;
    this.acoustics = acoustics;
    this.refDistance = refDistance;
    this.directional = directional;
    this.nextObstruction = 0;
    this.obstruction = 0;
    this.input = context.createGain();
    this.input.gain.value = 0;
    this.level = new Control(this.input.gain, 0.002);
    this.filter = context.createBiquadFilter();
    setControlRate(this.filter.frequency, this.filter.detune, this.filter.Q, this.filter.gain);
    this.filter.type = 'lowpass';
    this.filter.Q.value = 0.5;
    this.cutoff = new Control(this.filter.frequency, 20);
    this.dry = dry;
    this.send = context.createGain();
    setControlRate(this.send.gain);
    this.send.gain.value = 0;
    this.sendLevel = new Control(this.send.gain, 0.002);
    this.input.connect(this.filter);
    this.filter.connect(this.send).connect(reflections);
    this.path = this.createPath(hrtf);
    this.fading = null;
  }

  createPath(hrtf) {
    const panner = this.context.createPanner();
    setControlRate(
      panner.positionX, panner.positionY, panner.positionZ,
      panner.orientationX, panner.orientationY, panner.orientationZ
    );
    panner.panningModel = hrtf ? 'HRTF' : 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = this.refDistance;
    panner.rolloffFactor = ROLLOFF;
    panner.maxDistance = 500;
    if (this.directional) {
      panner.coneInnerAngle = 120;
      panner.coneOuterAngle = 260;
      panner.coneOuterGain = 0.6;
    }
    const gain = this.context.createGain();
    gain.gain.value = 0;
    setControlRate(gain.gain);
    this.filter.connect(panner).connect(gain).connect(this.dry);
    return { hrtf, panner, gain, end: 0, fresh: true, level: new Control(gain.gain, 0.004), x: new Control(panner.positionX, 0.01), y: new Control(panner.positionY, 0.01),
      z: new Control(panner.positionZ, 0.01), headingX: new Control(panner.orientationX, 0.02), headingZ: new Control(panner.orientationZ, 0.02) };
  }

  // HRTF panning costs several times the rest of a voice, so only the nearest ones get it. Crossfade, as switching the
  // model of a playing panner clicks.
  setHRTF(hrtf, now) {
    if (hrtf === this.path.hrtf || this.fading) return;
    this.fading = this.path;
    this.fading.end = now + 0.3;
    this.fading.level.set(0, now, 0.05);
    this.path = this.createPath(hrtf); // Silent until the next update, which fades it in
  }

  removePath(path) {
    this.filter.disconnect(path.panner);
    path.panner.disconnect();
    path.gain.disconnect();
  }

  update(source, listener, now, range = 160, snap = false, immediate = false) {
    if (this.fading && now >= this.fading.end) {
      this.removePath(this.fading);
      this.fading = null;
    }
    const y = source.y + this.height;
    const distance = Math.hypot(source.x - listener.x, y - listener.y, source.z - listener.z);
    const { path } = this;
    const jump = snap || path.fresh;
    path.fresh = false;
    path.x.set(source.x, now, GLIDE, jump);
    path.y.set(y, now, GLIDE, jump);
    path.z.set(source.z, now, GLIDE, jump);
    if (this.directional && Number.isFinite(source.heading)) {
      path.headingX.set(Math.sin(source.heading), now, GLIDE, jump);
      path.headingZ.set(Math.cos(source.heading), now, GLIDE, jump);
    }
    if (snap || now >= this.nextObstruction) {
      this.obstruction = this.acoustics.obstruction(source, listener, this.height);
      this.nextObstruction = now + 0.28 + (Math.abs(source.seed || 0) % 1) * 0.12;
    }
    const fade = clamp((range - distance) / (range * 0.3), 0, 1);
    this.level.set((source.gain ?? 1) * fade * fade * (3 - 2 * fade), now, 0.035, immediate);
    path.level.set((1 - this.obstruction * 0.78) * (path.hrtf ? 1 : HRTF_GAIN), now, jump ? 0.05 : 0.12, immediate);
    // A street reflects sound from everywhere, so reflections fade slower than the direct sound: the farther
    // something is, the more of it reaches the listener by way of the walls.
    const attenuation = this.refDistance / (this.refDistance + ROLLOFF * Math.max(0, distance - this.refDistance));
    this.sendLevel.set(Math.pow(attenuation, 0.65), now, 0.12, immediate);
    const airCutoff = 1800 + 14000 * Math.exp(-distance / 70);
    this.cutoff.set(airCutoff * Math.pow(0.065, this.obstruction), now, 0.12, immediate);
    return distance;
  }

  dispose() {
    if (this.fading) this.removePath(this.fading);
    this.removePath(this.path);
    this.input.disconnect();
    this.filter.disconnect();
    this.send.disconnect();
  }
}

class CityAudioSystem {
  constructor(simulation, { onStateChange = () => {} } = {}) {
    this.sources = new CityAudioSources(simulation);
    this.acoustics = new CityAcoustics(simulation.controllerManager);
    this.onStateChange = onStateChange;
    this.context = null;
    this.ready = false;
    this.disposed = false;
    this.supported = !!(globalThis.AudioContext || globalThis.webkitAudioContext);
    this.enabled = true;
    try { this.enabled = localStorage.getItem('nyc-sound') !== 'off'; } catch { /* Private browsing. */ }
    const smallDevice = navigator.hardwareConcurrency <= 4 || matchMedia('(pointer: coarse)').matches;
    this.limits = smallDevice ? { motors: 6, sirens: 1, events: 5 } : { motors: 8, sirens: 2, events: 8 };
    this.motors = new Map();
    this.sirens = new Map();
    this.events = [];
    this.states = new WeakMap();
    this.conversations = new WeakMap();
    this.listener = { x: 0, y: 0, z: 0 };
    this.haveListener = false;
    this.accumulator = 0;
    this.lastHorn = this.lastBell = -Infinity;
    this.driveTime = 0;
    this.collisionPairs = new WeakMap();
    this.collisionSequence = 0;
    this.collisionSystems = [simulation.controllerManager, simulation.trafficSystem];
    this.onCollision = (impact) => this.crash(impact);
    for (const system of this.collisionSystems) system.setCollisionListener?.(this.onCollision);
    this.motorParams = { speed: 0, load: 0, verticalSpeed: 0, doppler: 1, seed: 0, sliding: 0, slideSpeed: 0, locked: 0, cadence: 0, braking: 0, soft: false, blocked: false, acceleration: 0, rotor: 1, bank: 0, inside: false };
    this.ambienceParams = { speed: 0, altitude: 0, night: 0, traffic: 0, enclosure: 0, park: 0, water: 0 };
    this.nextFarHorn = 0;
    this.footPosition = { x: 0, y: 0, z: 0, seed: 0 };
    this.onGesture = (event) => {
      if (event.type === 'keydown' && (event.repeat || event.metaKey || event.ctrlKey || /INPUT|TEXTAREA|SELECT/.test(event.target?.tagName))) return;
      if (this.enabled) this.unlock();
    };
    this.onVisibility = () => {
      this.reset();
      if (document.hidden) this.suspend();
      else if (this.enabled && this.context) this.unlock();
    };
    // Keep gesture handlers: iOS can interrupt a previously running context, and resuming may need another tap.
    document.addEventListener('pointerdown', this.onGesture, { passive: true });
    document.addEventListener('keydown', this.onGesture);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  unlock() {
    if (!this.supported || !this.enabled || this.disposed || document.hidden) return;
    try {
      if (!this.context) this.initialize();
      if (this.context.state !== 'running') {
        this.context.resume().then(() => {
          if (!this.enabled || document.hidden || this.disposed) return this.suspend();
          this.onStateChange();
        }).catch(() => {}); // A later user gesture can retry autoplay/interruption failures.
      }
    } catch (error) {
      console.warn('[audio] Unable to initialize sound', error);
      this.supported = false;
      this.context?.close().catch(() => {});
      this.onStateChange();
    }
  }

  initialize() {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    const context = this.context = new Context({ latencyHint: 'balanced' });
    const listener = context.listener;
    setControlRate(
      listener.positionX, listener.positionY, listener.positionZ,
      listener.forwardX, listener.forwardY, listener.forwardZ,
      listener.upX, listener.upY, listener.upZ
    );
    this.mix = context.createGain();
    this.compressor = context.createDynamicsCompressor();
    this.compressor.threshold.value = -16;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 6;
    this.compressor.attack.value = 0.005;
    this.compressor.release.value = 0.22;
    this.master = context.createGain();
    this.master.gain.value = 0;
    this.mix.connect(this.compressor).connect(this.master).connect(context.destination);
    this.reflections = context.createGain();
    this.reflections.gain.value = 0.015;
    this.reflections.channelCount = 1; // One mono input, two different responses
    this.reflections.channelCountMode = 'explicit';
    this.reverb = context.createConvolver();
    this.reverb.normalize = false;
    this.reflectionFilter = context.createBiquadFilter();
    setControlRate(this.reflectionFilter.frequency, this.reflectionFilter.detune, this.reflectionFilter.Q, this.reflectionFilter.gain);
    this.reflectionFilter.type = 'lowpass';
    this.reflectionFilter.frequency.value = 2400;
    this.reflectionFilter.Q.value = 0.5;
    this.reflections.connect(this.reverb).connect(this.reflectionFilter).connect(this.mix);
    context.onstatechange = () => this.onStateChange();
    this.loading = this.load();
  }

  // The sounds take about half a second to synthesize, so a worker does it while the game keeps running
  async load() {
    const { context } = this;
    let resources;
    try {
      this.worker = new Worker(new URL('./audio-worker.js', import.meta.url), { type: 'module' });
      const samples = await new Promise((resolve, reject) => {
        this.worker.onmessage = (event) => resolve(event.data);
        this.worker.onerror = reject;
        this.worker.postMessage(context.sampleRate);
      });
      if (this.disposed) return;
      resources = hydrateResources(context, samples);
    } catch (error) {
      if (this.disposed) return;
      console.warn('[audio] Synthesizing sounds on the main thread', error);
      resources = createEventResources(context, createSynthResources(context));
    }
    this.worker?.terminate();
    this.worker = null;
    this.reverb.buffer = resources.impulse;
    this.ambience = createAmbience(context, resources.ambience, this.mix);
    this.resources = resources;
  }

  get playing() {
    return this.ready && this.enabled && !!this.resources && this.context.state === 'running' && !document.hidden;
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    try { localStorage.setItem('nyc-sound', this.enabled ? 'on' : 'off'); } catch { /* Storage is optional. */ }
    if (this.enabled) this.unlock();
    else {
      this.reset();
      this.suspend();
    }
    this.onStateChange();
  }

  suspend() {
    if (!this.context || this.context.state === 'closed') return;
    // Visibility/mute can change again while suspend is pending. Reconcile after it settles so a rapid unmute
    // cannot leave an enabled system suspended merely because resume saw the old 'running' state.
    return this.context.suspend().then(() => {
      if (this.enabled && !document.hidden && !this.disposed) this.unlock();
    }).catch(() => {});
  }

  reset() {
    for (const pool of [this.motors, this.sirens]) {
      for (const slot of pool.values()) { slot.voice.dispose(); slot.emitter.dispose(); }
      pool.clear();
    }
    for (const event of this.events) { event.voice.dispose(true); event.emitter.dispose(); }
    this.events.length = 0;
    this.conversations = new WeakMap();
    this.states = new WeakMap();
    this.collisionPairs = new WeakMap();
    this.haveListener = false;
    this.accumulator = 0;
    if (this.master) {
      this.master.gain.cancelScheduledValues(this.context.currentTime);
      this.master.gain.setValueAtTime(0, this.context.currentTime);
    }
  }

  state(source, now) {
    let state = this.states.get(source.id);
    if (!state) {
      const hash = Math.sin(source.seed * 127.1 + 311.7) * 43758.5453;
      const variation = hash - Math.floor(hash);
      state = { variation, phase: source.phase, grounded: source.grounded, x: source.x, z: source.z,
        signal: now + variation, horn: now + 8 + variation * 13, stopped: 0, stepSequence: 0, warning: false, warned: -Infinity };
      this.states.set(source.id, state);
    }
    return state;
  }

  updateConversations(people, now) {
    // Only the nearby pair's first member schedules speech. Shared turn state prevents overlapping replies.
    for (const source of people) {
      const pair = source.conversation;
      if (!pair || pair.a !== source.id || pair.a.conversation !== pair || pair.b.conversation !== pair) continue;
      const partner = people.find(person => person.id === pair.b && person.conversation === pair);
      if (!partner || source.speed > 0.15 || partner.speed > 0.15) continue;
      let state = this.conversations.get(pair);
      if (!state) {
        state = { reply: false, sequence: 0, next: now + 0.3 };
        this.conversations.set(pair, state);
      }
      if (now < state.next) continue;
      const speaker = state.reply ? partner : source;
      if (this.emit('talk', speaker, { intensity: 0.3, seed: speaker.seed + state.sequence, voiceSeed: speaker.seed })) {
        const voice = this.events[this.events.length - 1].voice;
        const pause = 0.35 + (Math.sin(speaker.seed * 53 + state.sequence * 17.13) * 0.5 + 0.5) * 0.75;
        state.next = voice.endTime + pause;
        state.reply = !state.reply;
        state.sequence++;
      } else {
        state.next = now + 0.5;
      }
    }
  }

  updatePool(pool, candidates, limit, now, dt, siren = false) {
    for (const slot of pool.values()) slot.selected = false;
    let count = 0, hrtfCount = 0;
    for (const source of candidates) {
      if (++count > limit) break;
      let slot = pool.get(source.id);
      // Getting in or out of a vehicle changes its voice: retire the old one first
      if (slot && slot.player !== source.player) continue;
      if (!slot) {
        // Retiring voices count against the budget, so rapid source changes cannot temporarily double the graph.
        if (pool.size >= limit) continue;
        const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics,
          siren ? 12 : source.kind === 'helicopter' ? 12 : 4, { height: siren ? 0.9 : 0, directional: siren, hrtf: siren });
        slot = { emitter, voice: createMotorVoice(this.context, this.resources, siren ? 'siren' : source.kind, emitter.input, source.player),
          player: source.player, distance: 0, x: source.x, y: source.y, z: source.z, fresh: true };
        pool.set(source.id, slot);
      }
      slot.selected = true;
      slot.retire = 0;
      const jumped = Math.hypot(source.x - slot.x, source.y - slot.y, source.z - slot.z) > 35;
      const range = source.range;
      // The camera sits behind the player's own vehicle, where equal-power panning sounds the same
      if (!siren && !source.player && !slot.fresh) {
        const hrtf = hrtfCount < HRTF_MOTORS && slot.distance < HRTF_RANGE * (slot.emitter.path.hrtf ? 1.25 : 1);
        if (hrtf) hrtfCount++;
        slot.emitter.setHRTF(hrtf, now);
      }
      const distance = slot.emitter.update(source, this.listener, now, range, slot.fresh || jumped);
      // Nor should a moving camera bend the pitch of the player's engine
      const radial = slot.fresh || jumped || source.player ? 0 : clamp((distance - slot.distance) / dt, -60, 60);
      const params = this.motorParams;
      for (const name of DRIVE_PARAMS) params[name] = source[name];
      params.verticalSpeed = source.verticalSpeed;
      params.seed = source.seed;
      params.blocked = source.blocked;
      params.acceleration = source.acceleration;
      if (source.kind === 'helicopter') {
        params.rotor = source.rotor;
        params.bank = source.bank;
        params.inside = source.player && distance < 3; // The cockpit camera is that close to the mast
      }
      params.doppler = clamp(343 / (343 + radial), 0.85, 1.18);
      slot.voice.update(params, now);
      if (source.player) this.driveTime = now;
      slot.distance = distance;
      slot.seed = source.seed;
      slot.x = source.x; slot.y = source.y; slot.z = source.z;
      slot.fresh = false;
    }
    for (const [id, slot] of pool) {
      if (slot.selected) continue;
      if (!slot.retire) {
        smooth(slot.emitter.input.gain, 0, now, 0.025);
        slot.retire = now + 0.12;
      } else if (now >= slot.retire) {
        slot.voice.dispose(); slot.emitter.dispose(); pool.delete(id);
      }
    }
  }

  removeEvent(index) {
    const event = this.events[index];
    event.voice.dispose(true);
    event.emitter.dispose();
    this.events.splice(index, 1);
  }

  emit(kind, source, options = {}) {
    const now = this.context.currentTime;
    const crash = kind === 'crash';
    const severity = clamp(options.severity ?? options.intensity ?? 1, 0, 1);
    let [ref, range] = EVENT_REACH[kind];
    if (crash) {
      ref += severity * 8;
      range += severity * 110;
    } else if (kind === 'footstep') {
      range -= 13 * this.sources.snapshot.traffic; // Traffic drowns out the steps of the people farther away
    }
    if (options.priority === 'own') ref = 5; // The player's own body is heard as from beside it, not from the camera behind
    if (Math.hypot(source.x - this.listener.x, source.y - this.listener.y, source.z - this.listener.z) > range) return false;
    if (crash || options.priority) {
      // Impacts are immediate, between the 10 Hz ambience updates. Reclaim finished events first, then let
      // a strong impact displace a quieter crash or background event without increasing the voice budget.
      for (let i = this.events.length - 1; i >= 0; i--) {
        if (now >= this.events[i].voice.endTime) this.removeEvent(i);
      }
      let crashes = 0, weakest = -1;
      for (let i = 0; i < this.events.length; i++) {
        const event = this.events[i];
        if (event.kind !== 'crash') continue;
        crashes++;
        if (weakest < 0 || event.severity < this.events[weakest].severity) weakest = i;
      }
      if (crash && crashes >= Math.min(3, this.limits.events)) {
        if (severity <= this.events[weakest].severity) return false;
        this.removeEvent(weakest);
      }
      if (this.events.length >= this.limits.events) {
        let background = this.events.findIndex(event => event.kind !== 'crash' && event.kind !== 'horn');
        // A struck driver's reaction must still play when the ambience or a pile-up fills the pool.
        if (background < 0 && options.priority === true) background = 0;
        if (background < 0) return false;
        this.removeEvent(background);
      }
    }
    if (this.events.length >= this.limits.events) return false;
    const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics,
      ref, { height: kind === 'talk' || kind === 'breath' ? 1.5 : 0, directional: kind === 'horn', hrtf: !PLAIN_EVENTS.has(kind) });
    // Do not fade away the first few milliseconds of a crash: its spatial gain and filtering are ready at onset.
    emitter.update(source, this.listener, now, range, true, crash);
    const voice = playEvent(this.context, this.resources, kind, emitter.input, { seed: source.seed, ...options });
    this.events.push({ kind, voice, emitter, id: source.id, range, severity, position: { ...source }, follow: kind === 'talk' || kind === 'horn' || kind === 'chirp' || kind === 'bell' });
    return true;
  }

  crash(impact) {
    if (!this.playing || !this.haveListener) return false;
    const { a, b, x, y, z, speed } = impact;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || a === b
      || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(speed) || speed <= 0.5) return false;
    if (Math.hypot(x - this.listener.x, y - this.listener.y, z - this.listener.z) > 160) return false;
    const now = this.context.currentTime;
    let contacts = this.collisionPairs.get(a);
    if (!contacts) this.collisionPairs.set(a, contacts = new WeakMap());
    let contact = contacts.get(b);
    if (!contact) {
      contact = { last: -Infinity, played: -Infinity, horn: -Infinity, speed: 0 };
      contacts.set(b, contact);
      let reverse = this.collisionPairs.get(b);
      if (!reverse) this.collisionPairs.set(b, reverse = new WeakMap());
      reverse.set(a, contact);
    }
    const separated = now - contact.last > 0.3;
    contact.last = now;
    const player = this.sources.controllers.getActiveEntity();
    const vehicle = impact.kind === 'vehicle' ? a === player ? b : b === player ? a : null : null;
    let honked = false;
    if (vehicle && separated && now - contact.horn > 1.5) {
      honked = this.emit('horn', { id: vehicle, x: vehicle.x, y: 0.7, z: vehicle.z,
        heading: vehicle.yaw + vehicle.yawOffset, seed: ++this.collisionSequence },
      { intensity: 0.8, when: now + 0.12, priority: true, bus: !!vehicle.bus });
      if (honked) contact.horn = this.lastHorn = now;
    }
    // Both pair orders share the gate. Sustained rubbing stays quiet, but a substantially stronger second hit
    // or a new impact after separation can sound again; muting/reset discards this history rather than queuing it.
    if (speed < 0.8 || now - contact.played < 0.18
      || (!separated && contact.speed > 0 && speed <= Math.max(4, contact.speed * 1.8))) return honked;
    const light = a.type === 'cyclist' || b.type === 'cyclist';
    // a person hit is mostly the body's thump, hardly any metal
    const soft = impact.kind === 'pedestrian';
    const severity = clamp((speed - 0.8) / 22, 0, 1) * (soft ? 0.3 : light ? 0.65 : 1);
    const intensity = (0.12 + 0.88 * Math.sqrt(severity)) * (soft ? 0.85 : light ? 0.7 : 1);
    // The physics record is reused. emit() copies this position so the crash remains at the contact point.
    if (!this.emit('crash', { id: a, x, y, z, seed: ++this.collisionSequence }, { severity, intensity })) return honked;
    contact.played = now;
    contact.speed = speed;
    return true;
  }

  honk(entity) {
    if (!this.playing || (entity?.type !== 'car' && entity?.type !== 'cyclist')) return;
    const now = this.context.currentTime;
    if (entity.type === 'cyclist') {
      const { x, y, z } = entity.position;
      if (now - this.lastBell > 0.2 && this.emit('bell', { id: entity, x, y: y + 0.95, z, seed: 5 }, { priority: true })) this.lastBell = now;
      return;
    }
    if (now - this.lastHorn < 0.8) return;
    if (this.emit('horn', { id: entity, ...entity.position, heading: entity.heading, seed: 4 }, { intensity: 0.7 })) this.lastHorn = now;
  }

  // Somewhere blocks away a driver leans on the horn: no direct sound, only what the streets carry
  farHorn(now) {
    const gain = this.context.createGain();
    gain.gain.value = 0.1 + Math.random() * 0.14;
    const filter = this.context.createBiquadFilter();
    setControlRate(filter.frequency, filter.detune, filter.Q, filter.gain);
    filter.type = 'lowpass';
    filter.frequency.value = 700 + Math.random() * 500;
    filter.connect(gain).connect(this.reverb);
    const options = { seed: Math.random() * 1000, bus: Math.random() < 0.2 };
    playEvent(this.context, this.resources, 'horn', filter, options);
    if (Math.random() < 0.35) playEvent(this.context, this.resources, 'horn', filter, { ...options, when: now + 0.6 + Math.random() * 0.3 });
    this.farHornNodes?.forEach((node) => node.disconnect());
    this.farHornNodes = [filter, gain];
  }

  // The bicycle's gears change with a clack, and curbs thump and rattle it, first one wheel and then the other
  updateRide() {
    const bike = this.sources.controllers.getActiveEntity();
    if (bike.type !== 'cyclist' || !this.haveListener) return;
    const { x, y, z } = bike.position;
    const { gear = 0, bumps = 0 } = bike;
    const known = this.ride?.bike === bike;
    const ride = this.ride ??= {};
    if (known && gear !== ride.gear && bike.effort > 0 && bike.speed > 1) this.emit('shift', { id: bike, x, y: y + 0.35, z, seed: gear + 1 });
    if (known && bumps !== ride.bumps) {
      const intensity = clamp(0.25 + (bike.bumpSpeed || 0) / 14, 0.3, 1);
      this.emit('bump', { id: bike, x, y: y + 0.3, z, seed: bumps }, { intensity, priority: true });
    }
    Object.assign(ride, { bike, gear, bumps });
  }

  // Ten updates a second are too slow for the throttle and the slides of the car or bicycle the player rides
  updateDrive() {
    const now = this.context.currentTime;
    if (now - this.driveTime < 0.024) return;
    const drive = this.sources.drive();
    const slot = drive && this.motors.get(drive.id);
    if (!slot?.selected || !slot.player) return;
    const params = this.motorParams;
    for (const name of DRIVE_PARAMS) params[name] = drive[name];
    params.seed = slot.seed;
    params.verticalSpeed = 0;
    params.doppler = 1;
    slot.voice.update(params, now);
    this.driveTime = now;
  }

  // The player's own steps are heard as each foot lands, and breath as the chest moves. Ten updates a second would have them stumble
  updateWalk() {
    const person = this.sources.controllers.getActiveEntity();
    const walk = this.walk ??= { person: null, down: [true, true], jumping: false, breath: 0, count: 0 };
    if (person.type !== 'person' || !this.haveListener || !person.rig?.feet[0]) {
      walk.person = null;
      return;
    }
    const { rig } = person, { x, y, z } = person.position;
    const fresh = walk.person !== person;
    walk.person = person;
    const step = (foot, intensity, heavy = false) => {
      const position = this.footPosition;
      position.x = foot.px; position.y = foot.py; position.z = foot.pz;
      position.seed = rig.seed + walk.count++;
      this.emit('footstep', position, { priority: 'own', intensity, heavy, speed: heavy ? 5 : rig.speed, ground: this.sources.ground(foot.px, foot.pz),
        clothes: rig.speed > 1 ? Math.min(0.1, rig.speed * 0.016) : 0 });
    };
    const landed = walk.jumping && !person.jumping;
    walk.jumping = person.jumping;
    for (let i = 0; i < 2; i++) {
      const down = !rig.feet[i].swing && !person.jumping;
      if (!fresh && !landed && down && !walk.down[i]) step(rig.feet[i], Math.min(0.95, 0.3 + rig.speed * 0.1));
      walk.down[i] = down;
    }
    if (landed && !fresh) step(rig.feet[0], 1, true);
    // The chest fills over the first half of a breath
    const breathing = rig.breath ?? 0, effort = person.exertion ?? 0;
    const inhale = breathing < walk.breath, exhale = walk.breath < Math.PI && breathing >= Math.PI;
    walk.breath = breathing;
    if (!fresh && effort > 0.12 && (inhale || exhale)) {
      const position = this.footPosition;
      position.x = x; position.y = y; position.z = z;
      position.seed = rig.seed + walk.count++;
      this.emit('breath', position, { priority: 'own', intensity: Math.min(1, effort * 1.15), inhale, rate: 0.82 + effort * 0.25 });
    }
  }

  update(dt, elapsed, camera, night = false) {
    if (!this.playing) return;
    this.updateWalk();
    this.updateRide();
    this.accumulator += dt;
    if (this.accumulator < 0.1) return this.updateDrive();
    dt = Math.min(this.accumulator, 0.25);
    this.accumulator %= 0.1;
    const now = this.context.currentTime;
    const position = camera.position;
    if (this.haveListener && Math.hypot(position.x - this.listener.x, position.y - this.listener.y, position.z - this.listener.z) > 60) this.reset();
    this.listener.x = position.x; this.listener.y = position.y; this.listener.z = position.z;
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const listener = this.context.listener;
    if (listener.positionX) {
      const values = [position.x, position.y, position.z, -m[8], -m[9], -m[10], m[4], m[5], m[6]];
      const params = [listener.positionX, listener.positionY, listener.positionZ, listener.forwardX, listener.forwardY,
        listener.forwardZ, listener.upX, listener.upY, listener.upZ];
      for (let i = 0; i < params.length; i++) {
        if (this.haveListener) smooth(params[i], values[i], now, GLIDE);
        else params[i].setValueAtTime(values[i], now);
      }
    } else {
      listener.setPosition(position.x, position.y, position.z);
      listener.setOrientation(-m[8], -m[9], -m[10], m[4], m[5], m[6]);
    }
    this.haveListener = true;
    this.acoustics.update(this.listener, now);
    const enclosure = this.acoustics.enclosure;
    smooth(this.reflections.gain, 0.015 + enclosure * 0.16, now, 0.4);
    smooth(this.reflectionFilter.frequency, 2400 + enclosure * 3400, now, 0.4);
    smooth(this.master.gain, 0.8, now, 0.12);
    const sources = this.sources.collect(this.listener, elapsed);
    for (let i = this.events.length - 1; i >= 0; i--) {
      const event = this.events[i];
      if (now >= event.voice.endTime) {
        this.removeEvent(i);
      } else {
        const pair = event.position.conversation;
        if (pair && (pair.a.conversation !== pair || pair.b.conversation !== pair)) {
          event.voice.dispose();
          event.follow = false; // Fade at the old position if the meeting ended or a pedestrian was recycled.
        }
        const source = event.follow && (sources.motors.find(s => s.id === event.id) || sources.people.find(s => s.id === event.id));
        if (source) Object.assign(event.position, source);
        else if (event.kind === 'horn' && event.id.edge) {
          // Collision horns can belong to traffic outside the nearest motor voices.
          event.position.x = event.id.x;
          event.position.z = event.id.z;
          event.position.heading = event.id.yaw + event.id.yawOffset;
        }
        event.emitter.update(event.position, this.listener, now, event.range);
      }
    }
    this.updatePool(this.motors, sources.motors, this.limits.motors, now, dt);
    this.updatePool(this.sirens, sources.sirens, this.limits.sirens, now, dt, true);
    for (const source of sources.people) {
      const state = this.state(source, now);
      const moved = Math.hypot(source.x - state.x, source.z - state.z);
      if (!source.player && source.grounded && moved < 3 && Number.isFinite(state.phase)) {
        for (let foot = 0; foot < 2; foot++) {
          // The rig plants each foot when its phase wraps, including different stride lengths and running gaits.
          const offset = foot * 0.5;
          const planted = (source.phase + offset) % 1 < (state.phase + offset) % 1;
          if ((planted && source.speed > 0.2) || (!state.grounded && foot === 0)) {
            const position = this.footPosition;
            position.x = foot ? source.rightX : source.leftX;
            position.y = foot ? source.rightY : source.leftY;
            position.z = foot ? source.rightZ : source.leftZ;
            position.seed = source.seed;
            this.emit('footstep', position, { intensity: source.speed > 3 ? 0.65 : 0.4,
              seed: source.seed + state.stepSequence++, speed: source.speed });
          }
        }
      }
      state.phase = source.phase; state.grounded = source.grounded;
      state.x = source.x; state.z = source.z;
    }
    this.updateConversations(sources.people, now);
    for (const source of sources.signals) {
      const state = this.state(source, now);
      if (state.walk !== source.walk) {
        if (state.walk !== undefined) {
          for (let i = this.events.length - 1; i >= 0; i--) {
            const event = this.events[i];
            if (event.kind !== 'signal' || event.id !== source.id) continue;
            this.removeEvent(i);
          }
        }
        state.walk = source.walk;
        state.signal = now;
      }
      if (now + 0.12 >= state.signal) {
        const when = Math.max(now, state.signal);
        this.emit('signal', source, { walk: source.walk, intensity: 0.28, when });
        state.signal = when + (source.walk ? 0.5 : 1);
      }
    }
    for (const source of sources.motors) {
      if (source.player || source.kind === 'helicopter' || source.kind === 'cyclist') continue;
      const state = this.state(source, now);
      // a driver who sees the player about to hit it leans on the horn as it reacts
      if (source.warning && !state.warning && now - state.warned > 2) {
        if (this.emit('horn', source, { intensity: 0.8, priority: true, bus: source.kind === 'bus' })) state.warned = this.lastHorn = now;
      }
      state.warning = source.warning;
      if (source.acceleration < -5.5 && source.speed > 3 && !(now - state.chirped < 3)) {
        if (this.emit('chirp', source, { intensity: 0.7, priority: true })) state.chirped = now;
      }
      // Buses set their brakes with a burst of air once they have stopped
      if (source.speed > 1.5) state.rolling = true;
      else if (state.rolling && source.speed < 0.15) {
        state.rolling = false;
        if (source.kind === 'bus') this.emit('airbrake', source, { intensity: 0.8, when: now + 0.1 + state.variation * 0.4 });
      }
      state.stopped = source.blocked ? state.stopped + dt : 0;
      if (state.stopped > 4 && now > state.horn && now - this.lastHorn > 3) {
        if (this.emit('horn', source, { intensity: 0.55, bus: source.kind === 'bus' })) {
          state.horn = now + 18 + state.variation * 15;
          this.lastHorn = now;
        }
      }
    }
    if (now >= this.nextFarHorn) {
      if (this.nextFarHorn && sources.city > 0.3 && Math.random() < sources.city) this.farHorn(now);
      this.nextFarHorn = now + (night ? 16 : 7) + Math.random() * 16;
    }
    Object.assign(this.ambienceParams, { speed: Math.min(sources.motion, 50), altitude: position.y, traffic: sources.traffic, night: night ? 1 : 0, enclosure,
      park: sources.park, water: sources.water });
    this.ambience.update(this.ambienceParams, now);
  }

  dispose() {
    this.disposed = true;
    for (const system of this.collisionSystems) system.setCollisionListener?.(null);
    document.removeEventListener('pointerdown', this.onGesture);
    document.removeEventListener('keydown', this.onGesture);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reset();
    this.worker?.terminate();
    this.ambience?.dispose();
    for (const node of [this.mix, this.compressor, this.master, this.reflections, this.reverb, this.reflectionFilter]) node?.disconnect();
    if (this.context) {
      this.context.onstatechange = null;
      this.context.close().catch(() => {});
    }
  }
}

export { CityAudioSystem };
