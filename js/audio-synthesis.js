// Shared procedural audio and continuously running, mono vehicle voices. Spatial placement and overall mixing
// belong to the caller; every source and processing node created by a voice is released by dispose().

import { randomSequence, normalizeLoop, engineBanks, engineCruise, tireBuffers, sirenBuffers } from './audio-vehicles.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const smoothstep = (value) => { const x = clamp(value, 0, 1); return x * x * (3 - 2 * x); };

// Movement and tone controls only need one value per audio block. Set every parameter on these nodes:
// even an unused a-rate parameter can make the browser recalculate spatial/filter math for every sample.
// Oscillator modulation and gain envelopes keep their default audio rate.
export function setControlRate(...parameters) {
  for (const parameter of parameters) {
    if (parameter?.automationRate !== undefined) parameter.automationRate = 'k-rate';
  }
}

// Turns what audio-worker.js synthesized into AudioBuffers of this context.
export function hydrateResources(context, value) {
  if (value === null || typeof value !== 'object') return value;
  if (value.channels) {
    const buffer = context.createBuffer(value.channels.length, value.length, value.sampleRate);
    value.channels.forEach((samples, i) => buffer.copyToChannel(samples, i));
    return buffer;
  }
  if (Array.isArray(value)) return value.map((item) => hydrateResources(context, item));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hydrateResources(context, item)]));
}

// Injectors, valves and tappets ticking under the hood: twenty engine cycles at 1200 rpm
const MECHANICAL_RPM = 1200;
function mechanicalBuffer(context, cylinders, diesel, seed) {
  const rate = context.sampleRate, cycles = 20;
  const buffer = context.createBuffer(1, Math.round(cycles * 120 / MECHANICAL_RPM * rate), rate);
  const data = buffer.getChannelData(0), random = randomSequence(seed);
  const strengths = Array.from({ length: cylinders }, () => 0.83 + random() * 0.34);
  const interval = data.length / (cycles * cylinders), duration = Math.round(rate * 0.03);
  for (let firing = 0; firing < cycles * cylinders; firing++) {
    const strength = strengths[firing % cylinders] * (0.92 + random() * 0.16);
    let index = (Math.round((firing + (random() - 0.5) * 0.03) * interval) + data.length) % data.length;
    for (let i = 0; i < duration; i++) {
      const t = i / rate, white = random() * 2 - 1;
      // Impacts contain much more noise than ringing, with a separate delayed tappet click
      const valveTime = t - 0.009;
      const valve = valveTime > 0 ? Math.exp(-valveTime / 0.0016) * (white * 0.65 + Math.sin(valveTime * 14900) * 0.12) : 0;
      data[index] += strength * (white * (1 - Math.exp(-t / 0.00065)) * Math.exp(-t / (diesel ? 0.0036 : 0.0022)) + valve * 0.35);
      if (++index === data.length) index = 0;
    }
  }
  return normalizeLoop(buffer, diesel ? 0.22 : 0.18, 0.85);
}

function rotorBuffers(context) {
  const rate = context.sampleRate;
  const revolutions = 16, blades = 4, revolutionsPerSecond = 5.2;
  const length = Math.round(rate * revolutions / revolutionsPerSecond);
  const rotor = context.createBuffer(1, length, rate);
  const envelope = context.createBuffer(1, length, rate);
  const data = rotor.getChannelData(0), modulation = envelope.getChannelData(0);
  const random = randomSequence(0x726f746f);
  const strengths = [1, 0.73, 0.96, 0.76];
  const interval = length / (revolutions * blades);
  for (let blade = 0; blade < revolutions * blades; blade++) {
    let index = Math.round((blade + (random() - 0.5) * 0.012) * interval);
    index = (index + length) % length;
    const strength = strengths[blade % blades] * (0.94 + random() * 0.12);
    let turbulence = 0;
    for (let i = 0; i < rate * 0.085; i++) {
      const t = i / rate;
      turbulence += (random() * 2 - 1 - turbulence) * 0.24;
      const attack = 1 - Math.exp(-t / 0.0003);
      const pressure = (1 - t / 0.0032) * Math.exp(-t / 0.0032);
      const body = Math.sin(t * 2 * Math.PI * 52) * Math.exp(-t / 0.021) * 0.32;
      // A compact pressure pulse and low body give each blade weight; most wash is a separate modulated layer.
      const slapTime = t - 0.005;
      const slap = slapTime > 0 ? (1 - slapTime / 0.0008) * Math.exp(-slapTime / 0.0008) * 0.24 : 0;
      const wash = attack * Math.exp(-t / 0.016);
      data[index] += strength * (pressure * attack + body + slap + turbulence * wash * 0.42);
      modulation[index] += strength * wash;
      if (++index === length) index = 0;
    }
  }
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, modulation[i]);
  for (let i = 0; i < length; i++) modulation[i] /= peak;
  return { rotor: normalizeLoop(rotor, 0.29), envelope };
}

function turbineBuffer(context) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, Math.round(rate * 2), rate);
  const data = buffer.getChannelData(0), random = randomSequence(0x74757262);
  let lowNoise = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / rate;
    const white = random() * 2 - 1;
    lowNoise += (white - lowNoise) * 0.18;
    // Two close turbine tones beat gently above the gearbox. Integer cycles and periodic phase modulation
    // wrap continuously; baking them once avoids a stack of oscillators for every helicopter voice.
    const flutter = Math.sin(2 * Math.PI * 23 * t) * 0.12;
    data[i] = Math.sin(2 * Math.PI * 1580 * t + flutter) * 0.30
      + Math.sin(2 * Math.PI * 1593 * t - flutter) * 0.24
      + Math.sin(2 * Math.PI * 3160 * t + flutter * 2) * 0.12
      + Math.sin(2 * Math.PI * 790 * t) * 0.08 + (white - lowNoise) * 0.25;
  }
  return normalizeLoop(buffer, 0.22, 0.8);
}

function ratchetBuffer(context) {
  const rate = context.sampleRate;
  const length = Math.round(rate * 2);
  const buffer = context.createBuffer(1, length, rate);
  const data = buffer.getChannelData(0);
  const random = randomSequence(0x7061776c);
  const teeth = 120; // Reference: sixty pawl contacts per second.
  for (let tooth = 0; tooth < teeth; tooth++) {
    let index = Math.round((tooth + (random() - 0.5) * 0.18) / teeth * length);
    index = (index + length) % length;
    const strength = 0.65 + random() * 0.35;
    const decay = 0.00035 + random() * 0.0002;
    let previous = 0;
    for (let i = 0; i < rate * 0.0024; i++) {
      const t = i / rate;
      const noise = random() * 2 - 1;
      // Each pawl makes a dry, slightly different impact rather than a repeating pressure pulse.
      const click = noise - previous * 0.8;
      previous = noise;
      data[index] += click * strength * (1 - Math.exp(-t / 0.00004)) * Math.exp(-t / decay);
      if (++index === length) index = 0;
    }
  }
  return normalizeLoop(buffer, 0.15, 0.85);
}

function chainBuffer(context) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, rate, rate); // One crank revolution at 60 rpm.
  const data = buffer.getChannelData(0);
  const random = randomSequence(0x63686169);
  const teeth = 48;
  for (let tooth = 0; tooth < teeth; tooth++) {
    // Alternating links, with two gentle, slightly unequal power strokes per crank revolution.
    const phase = tooth / teeth * Math.PI * 2;
    const effort = 0.72 - Math.cos(phase * 2) * 0.18 + Math.sin(phase) * 0.06;
    const strength = effort * (tooth % 2 ? 0.88 : 1) * (0.92 + random() * 0.16);
    let index = Math.round((tooth + (random() - 0.5) * 0.1) / teeth * data.length);
    index = (index + data.length) % data.length;
    let previous = 0;
    for (let i = 0; i < rate * 0.003; i++) {
      const t = i / rate;
      const noise = random() * 2 - 1;
      const friction = noise - previous * 0.65;
      previous = noise;
      data[index] += friction * strength * (1 - Math.exp(-t / 0.00006)) * Math.exp(-t / 0.00045);
      if (++index === data.length) index = 0;
    }
  }
  return normalizeLoop(buffer, 0.16, 0.8);
}

function roadBuffer(context) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, Math.round(rate * 3), rate);
  const data = buffer.getChannelData(0), random = randomSequence(0x726f6164);
  const pole = (frequency) => 1 - Math.exp(-2 * Math.PI * frequency / rate);
  const a = pole(330), b = pole(900), c = pole(2200);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  let low = 0, body = 0, top = 0;
  // Rolling tires are loudest around 1 kHz. Baking the band in saves every voice two filters.
  for (let i = -4000; i < data.length; i++) {
    low += (noise[(i + data.length) % data.length] - low) * a;
    body += (noise[(i + data.length) % data.length] - low - body) * b;
    top += (body - top) * c;
    if (i >= 0) data[i] = top + low * 0.12;
  }
  return normalizeLoop(buffer, 0.15, 0.9);
}

const CRUISE_RPM = 1700; // The traffic's engines stay between idle and 3000 rpm: one loop each will do

export function createSynthResources(context) {
  const sampleRate = context.sampleRate;
  const noise = context.createBuffer(1, Math.round(sampleRate * 2), sampleRate);
  const samples = noise.getChannelData(0);
  const random = randomSequence(0x6e796361);
  for (let i = 0; i < samples.length; i++) samples[i] = random() * 2 - 1;

  // Warm each filter with one complete cycle before writing. Its state then wraps with the buffer, so the loop
  // boundary is an ordinary noise sample transition rather than a restart of the filter or an amplitude fade.
  const coefficient = Math.exp(-2 * Math.PI * 7000 / sampleRate);
  for (let pass = 0; pass < 2; pass++) {
    let previous = 0;
    for (let i = 0; i < samples.length; i++) previous += (samples[i] - previous) * (1 - coefficient);
    for (let i = 0; i < samples.length; i++) {
      previous += (samples[i] - previous) * (1 - coefficient);
      samples[i] = previous;
    }
  }
  normalizeLoop(noise, 0.30, 0.95);

  // Facades answer a street sound with a few distinct slaps, then a tail that takes about a second to die.
  const impulse = context.createBuffer(2, Math.round(sampleRate * 0.9), sampleRate);
  const reflections = [0.017, 0.034, 0.061, 0.097, 0.153, 0.231];
  for (let channel = 0; channel < 2; channel++) {
    const data = impulse.getChannelData(channel);
    const rand = randomSequence(0x626c6f63 + channel * 7919);
    let filtered = 0;
    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      filtered += (rand() * 2 - 1 - filtered) * 0.35;
      const fadeIn = clamp((t - 0.012) / 0.035, 0, 1);
      const fadeOut = Math.min(1, (data.length - 1 - i) / (sampleRate * 0.15));
      data[i] = filtered * Math.exp(-t / 0.18) * fadeIn * fadeOut * 0.010;
    }
    for (let tap = 0; tap < reflections.length; tap++) {
      const start = Math.round((reflections[tap] + channel * (tap % 2 ? -0.0011 : 0.0017)) * sampleRate);
      const width = Math.round(sampleRate * (0.0008 + tap * 0.0002));
      const amplitude = 0.30 * Math.exp(-tap * 0.48);
      for (let i = 0; i < width; i++) {
        data[start + i] += (rand() * 2 - 1) * Math.sin(Math.PI * i / width) * amplitude;
      }
    }
  }

  const helicopter = rotorBuffers(context);
  return {
    noise,
    impulse,
    engines: {
      taxi: engineBanks(context, 'v8', [650, 1250, 2200, 3500, 5200], 1.8, 0x74617869),
      bus: engineBanks(context, 'diesel', [650, 1250, 2300], 1.8, 0x64696573),
      sedan: engineCruise(context, 'four', CRUISE_RPM, 0.6, 1.8, 0x73656461),
      suv: engineCruise(context, 'v6', CRUISE_RPM, 0.6, 1.8, 0x73757631),
      v8: engineCruise(context, 'v8', CRUISE_RPM, 0.9, 1.8, 0x6e797064)
    },
    mechanical: { taxi: mechanicalBuffer(context, 8, false, 0x74617869), bus: mechanicalBuffer(context, 6, true, 0x64696573) },
    rotor: helicopter.rotor,
    rotorEnvelope: helicopter.envelope,
    turbine: turbineBuffer(context),
    ratchet: ratchetBuffer(context),
    chain: chainBuffer(context),
    road: roadBuffer(context),
    tires: tireBuffers(context),
    siren: sirenBuffers(context),
    voiceSerial: 0
  };
}

// Keep only meaningful target changes. Replacing future events bounds the scheduling horizon; setTargetAtTime
// starts from the value reached by the preceding ramp, including when an update interrupts that ramp.
// Bring a future target forward even if its value is unchanged (for example, when a shift is interrupted).
function smoothParameter(parameter, timeConstant = 0.07, epsilon = 0.0001, snapInitial = false) {
  let target = NaN, scheduledTime = -Infinity;
  return (value, now, smoothing = timeConstant) => {
    if (Math.abs(value - target) < epsilon && now >= scheduledTime) return;
    parameter.cancelScheduledValues(now);
    if (snapInitial && Number.isNaN(target)) parameter.setValueAtTime(value, now);
    else parameter.setTargetAtTime(value, now, smoothing);
    target = value;
    scheduledTime = now;
  };
}

// `detailed` is the player's own vehicle, heard from a few metres: traffic drops the layers its tires and the
// distance would mask.
export function createMotorVoice(context, resources, kind, output, detailed = false) {
  if (!['sedan', 'suv', 'v8', 'bus', 'helicopter', 'cyclist', 'siren'].includes(kind)) {
    throw new RangeError(`Unknown motor voice: ${kind}`);
  }
  const nodes = [];
  const sources = [];
  const serial = resources.voiceSerial = (resources.voiceSerial || 0) + 1;
  let disposed = false;
  let lastSeed = NaN;
  let variation = 0.5;
  const own = (node) => { nodes.push(node); return node; };
  const gain = (value = 0) => {
    const node = own(context.createGain());
    node.gain.value = value;
    return node;
  };
  const filter = (type, frequency, q = 0.7) => {
    const node = own(context.createBiquadFilter());
    setControlRate(node.frequency, node.detune, node.Q, node.gain);
    node.type = type;
    node.frequency.value = Math.min(frequency, context.sampleRate * 0.45);
    node.Q.value = q;
    return node;
  };
  const loop = (buffer = resources.noise, offset = ((serial * 0.61803398875) % 1) * buffer.duration) => {
    const node = own(context.createBufferSource());
    node.buffer = buffer;
    node.loop = true;
    sources.push([node, offset]);
    return node;
  };
  const mix = gain();
  mix.channelCount = 1;
  mix.channelCountMode = 'explicit';
  mix.connect(output);
  let render;

  if (kind === 'sedan' || kind === 'suv' || kind === 'v8' || kind === 'bus') {
    const bus = kind === 'bus';
    const suv = kind === 'suv';
    const layered = detailed || bus;
    const name = detailed && !bus ? 'taxi' : kind;
    // Above some 35 km/h the tires of a modern car drown its engine; only the player's keeps its engine in front, and
    // the V8 of a police car in a hurry.
    const tireLevel = bus ? 0.16 : detailed ? 0.13 : 0.24;
    const idle = bus ? 620 : suv ? 710 : detailed ? 680 : 780;
    const redline = bus ? 2700 : 5600;
    // Engine speed (rpm) per m/s in each gear
    const ratios = bus ? [320, 205, 145, 108, 82] : detailed ? [400, 255, 175, 128] : [500, 325, 230, 170, 130];
    let gear = 0, rpm = idle, throttle = 0, previousTime = -1, gearLock = 0, shiftUntil = 0;
    let banks, engine, mechanics, skid;
    if (layered) {
      // Neighbouring loops blend by engine speed, and the two channels of each by throttle: full and closed
      const split = own(context.createChannelSplitter(2));
      const power = gain(), coast = gain();
      const powerFilter = filter('lowpass', 2000, 0.6);
      split.connect(powerFilter, 0).connect(power).connect(mix);
      split.connect(coast, 1).connect(mix);
      const cycle = Math.floor(((serial * 0.61803398875) % 1) * 8);
      banks = resources.engines[name].map((bank) => {
        const source = loop(bank.buffer, cycle * 120 / bank.rpm); // All start with the same firing
        const level = gain();
        source.connect(level).connect(split);
        return { rpm: bank.rpm, rate: source.playbackRate, level: smoothParameter(level.gain, 0.04, 0.001, true) };
      });
      engine = {
        rpm: NaN,
        power: smoothParameter(power.gain, 0.045),
        coast: smoothParameter(coast.gain, 0.07),
        brightness: smoothParameter(powerFilter.frequency, 0.05, 5)
      };
      const mechanism = loop(resources.mechanical[name]);
      const mechanismFilter = filter('bandpass', bus ? 1400 : 1700, 0.45);
      const mechanismGain = gain();
      mechanism.connect(mechanismFilter).connect(mechanismGain).connect(mix);
      mechanics = {
        rate: smoothParameter(mechanism.playbackRate, 0.035, 0.0005, true),
        frequency: smoothParameter(mechanismFilter.frequency, 0.12, 1),
        level: smoothParameter(mechanismGain.gain, 0.09)
      };
    } else {
      const exhaust = loop(resources.engines[name]);
      const exhaustFilter = filter('lowpass', 500, 0.65);
      const exhaustGain = gain();
      exhaust.connect(exhaustFilter).connect(exhaustGain).connect(mix);
      engine = {
        rate: smoothParameter(exhaust.playbackRate, 0.035, 0.0005, true),
        cutoff: smoothParameter(exhaustFilter.frequency, 0.07, 1),
        level: smoothParameter(exhaustGain.gain, 0.055)
      };
    }
    if (detailed) {
      const layer = (buffer) => {
        const source = loop(buffer);
        const level = gain();
        source.connect(level).connect(mix);
        return { rate: smoothParameter(source.playbackRate, 0.06, 0.002), level: smoothParameter(level.gain, 0.035) };
      };
      skid = { scrub: layer(resources.tires.scrub), howl: layer(resources.tires.howl), screech: layer(resources.tires.screech) };
    }
    const road = loop(resources.road);
    const roadGain = gain();
    road.connect(roadGain).connect(mix);
    const roadLevel = smoothParameter(roadGain.gain, 0.18);
    const noiseRate = smoothParameter(road.playbackRate, 0.12, 0.001);
    render = (speed, load, doppler, now, verticalSpeed, { sliding = 0, slideSpeed = 0, locked = 0 }) => {
      const first = previousTime < 0;
      const dt = first ? 0.1 : clamp(now - previousTime, 0, 0.5);
      previousTime = now;
      throttle = first ? load : throttle + (load - throttle) * (1 - Math.exp(-dt / (load > throttle ? 0.1 : 0.16)));
      const shiftRPM = bus ? 1700 + throttle * 950 : 2500 + throttle * (detailed ? 2800 : 2900);
      if (speed < 0.6) {
        // A fresh launch starts in first immediately, even after a hard stop from top gear.
        gear = 0;
        gearLock = shiftUntil = 0;
      } else if (first) {
        while (gear < ratios.length - 1 && speed * ratios[gear] > shiftRPM) gear++;
      } else if (now >= gearLock) {
        const oldGear = gear;
        const gearRPM = speed * ratios[gear];
        if (gear < ratios.length - 1 && gearRPM > shiftRPM) gear++;
        else if (gear > 0 && speed * ratios[gear - 1] < shiftRPM * 0.82
          && (gearRPM < (bus ? 1000 : 1600) || (throttle > 0.65 && gearRPM < shiftRPM * 0.55))) gear--;
        if (gear !== oldGear) {
          gearLock = now + 0.65;
          if (gear > oldGear) shiftUntil = now + 0.18;
        }
      }
      // Wheel-coupled RPM, with torque-converter slip at low speed. Coasting retains engine braking rather than
      // dropping straight to idle; hysteresis and a minimum gear dwell prevent hunting around a shift boundary.
      // The handbrake stops the driven wheels, and the engine with them; sliding under power, they spin faster.
      const wheels = speed * (1 - locked) + sliding * throttle * 2.5 * (1 - locked);
      const slip = throttle * (bus ? 600 : 1500) * Math.max(0.12, 1 - wheels / 16);
      const hunting = (Math.sin(now * 5.3 + variation * 6) + Math.sin(now * 8.9)) * 9 * (1 - throttle);
      const targetRPM = clamp(Math.max(idle + hunting, wheels * ratios[gear]) + slip, idle - 20, redline);
      rpm = first ? targetRPM : rpm + (targetRPM - rpm) * (1 - Math.exp(-dt / (targetRPM > rpm ? 0.12 : 0.09)));
      const pitch = (0.97 + variation * 0.06) * doppler;
      const effort = Math.min(1, throttle + speed * 0.005);
      const revs = clamp((rpm - idle) / (redline - idle), 0, 1);
      const rolling = Math.min(1.35, speed / 28);
      // The converter unloads the engine while an upshift is under way. Scheduled on the audio clock, as traffic only
      // updates ten times a second.
      const shifting = now < shiftUntil;
      const loadTime = shifting ? shiftUntil : now;
      const recovery = shifting ? 0.045 : undefined;
      if (banks) {
        if (!(Math.abs(rpm * pitch - engine.rpm) < 0.5)) {
          // One decision for all the loops, so that they never fall out of step
          for (const { rate, rpm: reference } of banks) {
            rate.cancelScheduledValues(now);
            if (first) rate.setValueAtTime(rpm * pitch / reference, now);
            else rate.setTargetAtTime(rpm * pitch / reference, now, 0.03);
          }
          engine.rpm = rpm * pitch;
        }
        for (let i = 0; i < banks.length; i++) {
          const { rpm: reference, level } = banks[i];
          const neighbour = banks[clamp(rpm < reference ? i - 1 : i + 1, 0, banks.length - 1)].rpm;
          const distance = neighbour === reference ? 0 : clamp(Math.log(rpm / reference) / Math.log(neighbour / reference), 0, 1);
          level(Math.cos(distance * Math.PI / 2), now);
        }
        const loudness = bus ? 0.8 : 1;
        const pull = Math.sin(Math.pow(effort, 0.8) * Math.PI / 2);
        const powerLevel = pull * (0.27 + 0.2 * revs) * loudness, coastLevel = (0.2 + 0.1 * revs) * (1 - 0.8 * pull) * loudness;
        const brightness = (bus ? 700 : 900) + effort * (bus ? 1600 : 2400) + revs * 2500;
        if (shifting) {
          engine.power(powerLevel * 0.3, now, 0.015);
          engine.coast(0.2 * loudness, now, 0.02);
        }
        engine.power(powerLevel, loadTime, recovery);
        engine.coast(coastLevel, loadTime, recovery);
        engine.brightness(brightness, now);
        mechanics.rate(rpm / MECHANICAL_RPM * pitch, now);
        mechanics.frequency(((bus ? 1050 : 1250) + rpm * 0.12) * doppler, now);
        mechanics.level((bus ? 0.10 : 0.02) + effort * (bus ? 0.15 : 0.05), loadTime, recovery);
      } else {
        const cutoff = 650 + rpm * 0.24, loudness = kind === 'v8' ? 1 : 0.6;
        const idleLevel = suv ? 0.13 : 0.11;
        if (shifting) {
          engine.cutoff(cutoff, now, 0.012);
          engine.level(idleLevel * loudness, now, 0.012);
        }
        engine.rate(rpm / CRUISE_RPM * pitch, now);
        engine.cutoff(cutoff + effort * 1800, loadTime, recovery);
        engine.level((idleLevel + effort * 0.26) * loudness, loadTime, recovery);
      }
      // Keep tire noise low and soft; its level follows road speed, not throttle release.
      roadLevel(Math.pow(rolling, 1.25) * tireLevel, now);
      noiseRate((0.72 + Math.min(1, rolling) * 0.5 + variation * 0.08) * (bus ? 0.8 : 1) * doppler, now);
      if (skid) {
        // A tire that starts to slide scrubs, then howls, and screeches once it is dragged along. The faster it slides
        // the higher it sings, so the pitch falls as the car comes to a stop.
        const pace = Math.min(1, slideSpeed / 16), moving = smoothstep(slideSpeed / 3.5);
        const torn = smoothstep((sliding - 0.35) / 0.6);
        skid.scrub.level(Math.sqrt(sliding) * moving * (0.09 + 0.16 * pace), now);
        skid.scrub.rate(0.7 + pace * 0.5, now);
        skid.howl.level(smoothstep(sliding / 0.3) * (1 - 0.65 * torn) * moving * 0.2, now);
        skid.howl.rate(0.84 + pace * 0.2 + sliding * 0.06, now);
        skid.screech.level(torn * moving * (0.17 + 0.09 * pace), now);
        skid.screech.rate(0.76 + pace * 0.34, now);
      }
    };
  } else if (kind === 'helicopter') {
    const rotor = loop(resources.rotor);
    const rotorFilter = filter('lowpass', 1500, 0.5);
    const rotorGain = gain();
    rotor.connect(rotorFilter).connect(rotorGain).connect(mix);
    const air = loop();
    const washFilter = filter('lowpass', 1400, 0.5);
    const washGain = gain();
    air.connect(washFilter).connect(washGain).connect(mix);
    const bladeEnvelope = loop(resources.rotorEnvelope);
    const bladeDepth = gain();
    bladeEnvelope.connect(bladeDepth).connect(washGain.gain);
    const turbine = loop(resources.turbine);
    const turbineFilter = filter('bandpass', 2400, 0.55);
    const turbineGain = gain();
    turbine.connect(turbineFilter).connect(turbineGain).connect(mix);
    const rotorRate = smoothParameter(rotor.playbackRate, 0.30, 0.0004, true);
    const envelopeRate = smoothParameter(bladeEnvelope.playbackRate, 0.30, 0.0004, true);
    const rotorLevel = smoothParameter(rotorGain.gain, 0.22);
    const rotorCutoff = smoothParameter(rotorFilter.frequency, 0.22, 1);
    const washLevel = smoothParameter(washGain.gain, 0.22);
    const bladeLevel = smoothParameter(bladeDepth.gain, 0.22);
    const washCutoff = smoothParameter(washFilter.frequency, 0.25, 1);
    const turbineFrequency = smoothParameter(turbineFilter.frequency, 0.25, 1);
    const turbineLevel = smoothParameter(turbineGain.gain, 0.22);
    const turbineRate = smoothParameter(turbine.playbackRate, 0.4, 0.0005, true);
    const noiseRate = smoothParameter(air.playbackRate, 0.15, 0.001);
    render = (speed, load, doppler, now, verticalSpeed) => {
      const flight = Math.min(1, speed / 40);
      const descent = clamp(-verticalSpeed / 10, 0, 1) * Math.min(1, speed / 10) * (1 - flight * 0.6);
      // A governed rotor changes speed very little: collective/forward flight primarily strengthen the blade slap
      // and turbulent wash. The pressure loop and its noise envelope share the same phase and playback rate.
      const rate = (0.994 + variation * 0.012 - load * 0.012 + flight * 0.004) * doppler;
      rotorRate(rate, now);
      envelopeRate(rate, now);
      rotorLevel(0.32 + load * 0.18 + descent * 0.12 + flight * 0.025, now);
      rotorCutoff((1150 + load * 700 + descent * 1800) * doppler, now);
      washLevel(0.022 + load * 0.025, now);
      bladeLevel(0.18 + load * 0.25 + descent * 0.25, now);
      washCutoff((800 + load * 650 + flight * 900) * doppler, now);
      turbineFrequency((2000 + load * 900) * doppler, now);
      turbineLevel(0.055 + load * 0.055, now);
      turbineRate((0.92 + load * 0.16) * doppler, now);
      noiseRate(doppler, now);
    };
  } else if (kind === 'cyclist') {
    const road = loop();
    const tireHighpass = filter('highpass', 80, 0.6);
    const tireFilter = filter('lowpass', 650, 0.65);
    const tireGain = gain();
    road.connect(tireHighpass).connect(tireFilter).connect(tireGain).connect(mix);
    const ratchet = loop(resources.ratchet);
    const ratchetFilter = filter('bandpass', 3500, 0.5);
    const ratchetGain = gain();
    ratchet.connect(ratchetFilter).connect(ratchetGain).connect(mix);
    const chain = loop(resources.chain);
    const chainFilter = filter('bandpass', 2800, 0.5);
    const chainGain = gain();
    chain.connect(chainFilter).connect(chainGain).connect(mix);
    const tireLevel = smoothParameter(tireGain.gain, 0.15);
    const tireFrequency = smoothParameter(tireFilter.frequency, 0.15, 1);
    const ratchetLevel = smoothParameter(ratchetGain.gain, 0.035);
    const ratchetRate = smoothParameter(ratchet.playbackRate, 0.05, 0.001, true);
    const ratchetFrequency = smoothParameter(ratchetFilter.frequency, 0.15, 1);
    const chainLevel = smoothParameter(chainGain.gain, 0.05);
    const chainRate = smoothParameter(chain.playbackRate, 0.05, 0.001, true);
    const chainFrequency = smoothParameter(chainFilter.frequency, 0.15, 1);
    const noiseRate = smoothParameter(road.playbackRate, 0.12, 0.001);
    render = (speed, load, doppler, now) => {
      const movement = Math.min(1.25, speed / 12);
      const rolling = Math.min(1, speed / 2);
      const pedaling = load > 0 ? 1 : 0;
      tireLevel(Math.pow(movement, 1.35) * 0.015, now);
      tireFrequency((250 + Math.min(1, movement) * 400) * doppler, now);
      // Even light pedaling engages the freewheel. Coasting clicks stand out above the quieter loaded chain.
      ratchetLevel(rolling * (1 - pedaling) * 0.26, now);
      ratchetRate(Math.max(0.01, speed * 18 / (2 * Math.PI * 0.35 * 60)) * doppler, now);
      ratchetFrequency(3500 * (0.97 + variation * 0.06) * doppler, now);
      chainLevel(rolling * pedaling * (0.012 + Math.sqrt(load) * 0.025), now);
      // Match the controller's 35 cm wheels and 3.2 wheel revolutions per crank revolution.
      chainRate(Math.max(0.01, speed / (2 * Math.PI * 0.35 * 3.2)) * doppler, now);
      chainFrequency((2500 + load * 600) * doppler, now);
      noiseRate((0.9 + Math.min(1, movement) * 0.2) * doppler, now);
    };
  } else {
    // One loudspeaker, one tone at a time
    const tones = {};
    for (const tone of ['wail', 'yelp', 'priority', 'horn']) {
      const source = loop(resources.siren[tone]);
      const level = gain();
      source.connect(level).connect(mix);
      tones[tone] = { rate: smoothParameter(source.playbackRate, 0.09, 0.0005, true), level: level.gain };
    }
    const LEVEL = 0.4, SWITCH = 0.006;
    let playing = null, tone = 'wail', toneUntil = 0, clearSince = -1, nextHorn = 0, hornUntil = 0, blasts = 0, blastLength = 0;
    render = (speed, load, doppler, now, verticalSpeed, { blocked = false, acceleration = 0 }) => {
      if (clearSince < 0) nextHorn = now + 1 + variation * 5;
      // On the open road the officer leaves it wailing. Stuck behind traffic or slowing for a crossing they switch to
      // the quicker tones, and lean on the air horn.
      const busy = blocked || speed < 2.5 || acceleration < -1.8;
      if (busy || clearSince < 0) clearSince = now;
      if (now >= toneUntil) {
        const next = busy ? (tone === 'yelp' ? 'priority' : 'yelp')
          : now - clearSince < 1.5 && tone !== 'wail' ? tone
          : (now + variation * 24) % 24 >= 20 ? 'yelp' : 'wail';
        if (next !== tone) toneUntil = now + (next === 'wail' ? 2.5 : next === 'yelp' ? 3.2 : 1.8) * (0.8 + variation * 0.5);
        else if (busy) toneUntil = now + 1;
        tone = next;
      }
      if (now >= nextHorn && (busy || blasts)) {
        // One long blast, or two or three short ones
        if (!blasts) {
          blastLength = Math.sin(now * 37.7) > 0.3 ? 0.65 : 0.2;
          blasts = blastLength > 0.5 ? 1 : 2 + (Math.sin(now * 91.3) > 0);
        }
        hornUntil = now + blastLength;
        nextHorn = --blasts ? hornUntil + 0.16 : now + 4 + variation * 4 + 3 * Math.abs(Math.sin(now * 12.9));
      }
      const current = now < hornUntil ? 'horn' : tone;
      if (current !== playing) {
        for (const [name, { level }] of Object.entries(tones)) {
          level.cancelScheduledValues(now);
          level.setTargetAtTime(name === current ? LEVEL : 0, now, SWITCH);
        }
        playing = current;
      }
      for (const { rate } of Object.values(tones)) rate((0.985 + variation * 0.03) * doppler, now);
    };
  }

  function update(params = {}, now = context.currentTime) {
    if (disposed) return;
    const { speed = 0, load = 0, doppler = 1, seed = 0, verticalSpeed = 0 } = params;
    const safeSeed = Number.isFinite(seed) ? seed : 0;
    if (safeSeed !== lastSeed) {
      const hash = Math.sin((safeSeed % 1048576) * 12.9898 + 78.233) * 43758.5453;
      variation = hash - Math.floor(hash);
      lastSeed = safeSeed;
    }
    const time = Math.max(context.currentTime, Number.isFinite(now) ? now : context.currentTime);
    render(
      Number.isFinite(speed) ? Math.min(Math.abs(speed), 100) : 0,
      Number.isFinite(load) ? clamp(load, 0, 1) : 0,
      Number.isFinite(doppler) ? clamp(doppler, 0.5, 2) : 1,
      time,
      Number.isFinite(verticalSpeed) ? clamp(verticalSpeed, -30, 30) : 0,
      params
    );
  }

  const startTime = context.currentTime;
  mix.gain.setTargetAtTime(1, startTime, 0.04);
  for (const [source, offset] of sources) source.start(startTime, offset);

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [source] of sources) source.stop();
    for (const node of nodes) node.disconnect();
  }

  return { update, dispose };
}
