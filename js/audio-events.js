import { setControlRate } from './audio-synthesis.js';
import { squealSamples, struck } from './audio-vehicles.js';

const TAU = Math.PI * 2;
const finite = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, finite(value)));
const smoothstep = (value) => { const x = clamp(value); return x * x * (3 - 2 * x); };

function randomSource(seed) {
  let state = (finite(seed, 1) * 2654435761) >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x7feb352d);
  state = Math.imul(state ^ (state >>> 15), 0x846ca68b);
  state ^= state >>> 16;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeBuffer(ctx, duration, synthesize, peak = 0.6) {
  const buffer = ctx.createBuffer(1, Math.ceil(duration * ctx.sampleRate), ctx.sampleRate);
  const samples = buffer.getChannelData(0);
  let maximum = 0, mean = 0;
  for (let i = 0; i < samples.length; i++) {
    samples[i] = synthesize(i / ctx.sampleRate, i);
    mean += samples[i];
  }
  mean /= samples.length;
  for (let i = 0; i < samples.length; i++) {
    // A short endpoint fade removes clicks even when a pitched component ends between zero crossings.
    const fade = Math.min(1, i / (ctx.sampleRate * 0.002), (samples.length - 1 - i) / (ctx.sampleRate * 0.012));
    samples[i] = (samples[i] - mean) * fade;
    maximum = Math.max(maximum, Math.abs(samples[i]));
  }
  const scale = maximum > 0 ? peak / maximum : 0;
  for (let i = 0; i < samples.length; i++) samples[i] *= scale;
  return buffer;
}

function footstep(ctx, seed, soft = false) {
  const random = randomSource(seed);
  const soleTime = 0.024 + random() * 0.035;
  const scuffTime = soleTime + 0.025 + random() * 0.025;
  const contacts = Array.from({ length: 5 }, () => ({
    time: random() * 0.10, decay: 170 + random() * 300, level: 0.025 + random() * 0.075
  }));
  const coefficients = [180, 1050, 4600].map((frequency) => 1 - Math.exp(-TAU * frequency / ctx.sampleRate));
  const bands = [0, 0, 0];
  return makeBuffer(ctx, 0.23, (t) => {
    const noise = random() * 2 - 1;
    for (let i = 0; i < bands.length; i++) bands[i] += (noise - bands[i]) * coefficients[i];
    const body = bands[1] - bands[0], grit = bands[2] - bands[1];
    const heel = (1 - Math.exp(-t * 1900)) * Math.exp(-t * 105);
    const sole = Math.max(0, t - soleTime);
    const roll = (1 - Math.exp(-sole * 1100)) * Math.exp(-sole * 58);
    const scuff = Math.max(0, t - scuffTime);
    const drag = (1 - Math.exp(-scuff * 130)) * Math.exp(-scuff * 38);
    let fragments = 0;
    for (const contact of contacts) {
      if (t > contact.time) fragments += Math.exp(-(t - contact.time) * contact.decay) * contact.level;
    }
    // Park ground gives way: a dull thud and the rustle of grass, without the hard heel
    if (soft) return (bands[0] * 0.9 + body * 0.4) * heel + (bands[0] * 0.5 + body * 0.45) * roll + grit * drag * 0.3;
    // Short, differently coloured heel and sole contacts, followed by irregular concrete grit. No pitched kick.
    return (bands[0] * 0.25 + body * 0.9 + grit * 0.55) * heel
      + (bands[0] * 0.3 + body * 0.65 + grit * 0.15) * roll
      + (grit * 0.22 + (noise - bands[2]) * 0.035) * drag + grit * fragments;
  }, 0.55);
}

function speechFragment(ctx, speaker, seed) {
  const random = randomSource(seed);
  const vowels = [[600, 1170, 2380], [470, 1740, 2460], [340, 2010, 2650], [470, 890, 2300], [420, 1450, 2350]];
  const duration = 0.57 + random() * 0.28;
  const count = 2 + Math.floor(random() * 3);
  const segments = Array.from({ length: count }, () => ({
    vowel: vowels[Math.floor(random() * vowels.length)], weight: 0.65 + random() * 0.7,
    consonant: Math.floor(random() * 5), transition: 0.028 + random() * 0.038,
    stress: 0.62 + random() * 0.38, pitch: 0.96 + random() * 0.1
  }));
  const weight = segments.reduce((sum, segment) => sum + segment.weight, 0);
  let cursor = 0;
  for (const segment of segments) {
    segment.start = cursor;
    segment.duration = duration * segment.weight / weight;
    cursor += segment.duration;
  }
  const resonators = [95, 135, 190].map((bandwidth, i) => {
    const radius = Math.exp(-Math.PI * bandwidth / ctx.sampleRate);
    return {
      radius, a: 0, b: radius * radius, gain: (1 - radius) * [1, 0.8, 0.36][i],
      frequency: segments[0].vowel[i] * speaker.formants, y1: 0, y2: 0
    };
  });
  const pitchFall = 0.08 + random() * 0.10;
  const open = 0.52 + speaker.breath * 0.5, closing = 0.19;
  const breathCoefficient = 1 - Math.exp(-TAU * 1600 / ctx.sampleRate);
  const outputCoefficient = 1 - Math.exp(-TAU * 2900 / ctx.sampleRate);
  const formantSmoothing = 1 - Math.exp(-32 / (ctx.sampleRate * 0.022));
  const prosodySmoothing = 1 - Math.exp(-1 / (ctx.sampleRate * 0.025));
  const nasal = [250, 1180, 2250];
  let phase = random(), lastFlow = 0, breath = 0, low = 0, output = 0;
  let segmentIndex = 0, jitter = 1, shimmer = 1, pitch = speaker.pitch, stress = segments[0].stress;
  return makeBuffer(ctx, duration, (t, sample) => {
    while (segmentIndex + 1 < count && t >= segments[segmentIndex + 1].start) segmentIndex++;
    const segment = segments[segmentIndex], previous = segments[Math.max(0, segmentIndex - 1)];
    const local = t - segment.start;
    const articulation = smoothstep(local / segment.transition);
    const voiced = segment.consonant === 0 ? 0.35 + articulation * 0.65
      : segment.consonant === 1 ? 0.7 + articulation * 0.3 : articulation;
    if (sample % 32 === 0) {
      for (let i = 0; i < resonators.length; i++) {
        const r = resonators[i];
        const from = segment.consonant === 0 ? nasal[i] : previous.vowel[i];
        const target = (from + (segment.vowel[i] - from) * articulation) * speaker.formants;
        r.frequency += (target - r.frequency) * formantSmoothing;
        r.a = 2 * r.radius * Math.cos(TAU * r.frequency / ctx.sampleRate);
      }
    }
    const noise = random() * 2 - 1;
    breath += (noise - breath) * breathCoefficient;
    low += (noise - low) * 0.025;
    pitch += (speaker.pitch * segment.pitch * (1.06 - pitchFall * t / duration) - pitch) * prosodySmoothing;
    stress += (segment.stress - stress) * prosodySmoothing;
    const fundamental = pitch * jitter * (1 + 0.014 * Math.sin(t * 21) + 0.008 * Math.sin(t * 37));
    phase += fundamental / ctx.sampleRate;
    if (phase >= 1) {
      phase -= 1;
      jitter = 0.991 + random() * 0.018;
      shimmer = 0.94 + random() * 0.12;
    }
    // Asymmetric glottal flow, breath and small cycle variations avoid a steady oscillator-like vowel.
    const flow = phase < open ? 0.5 - 0.5 * Math.cos(Math.PI * phase / open)
      : phase < open + closing ? Math.cos(Math.PI * 0.5 * (phase - open) / closing) : 0;
    const pulse = (flow - lastFlow) * ctx.sampleRate / (speaker.pitch * 8);
    lastFlow = flow;
    const excitation = pulse * shimmer * voiced + breath * speaker.breath * voiced;
    let vowel = 0;
    for (const r of resonators) {
      const y = excitation + r.a * r.y1 - r.b * r.y2;
      r.y2 = r.y1;
      r.y1 = y;
      vowel += y * r.gain;
    }
    const fricative = segment.consonant === 2 ? (breath - low) * 0.10 * (1 - articulation)
      : segment.consonant === 3 ? (noise - breath) * 0.10 * Math.exp(-Math.max(0, local - 0.012) * 180)
      : segment.consonant === 4 ? breath * 0.055 * (1 - articulation) : 0;
    const envelope = smoothstep(t / 0.025) * smoothstep((duration - t) / 0.085);
    output += ((vowel * stress + fricative) * envelope - output) * outputCoefficient;
    return output;
  }, 0.5);
}

function horn(ctx, duration, seed) {
  const random = randomSource(seed);
  const frequencies = [365 + random() * 45, 465 + random() * 55];
  const phases = [random(), random()];
  const delay = 0.006 + random() * 0.009;
  const harmonics = [0.52, 1, 0.65, 0.37, 0.24, 0.14, 0.085];
  let flutter = 0, air = 0;
  return makeBuffer(ctx, duration, (t) => {
    const noise = random() * 2 - 1;
    flutter += (noise - flutter) * 0.008;
    air += (noise - air) * 0.24;
    let tone = 0;
    for (let reed = 0; reed < 2; reed++) {
      const local = Math.max(0, t - reed * delay);
      const attack = 1 - Math.exp(-local * (reed ? 160 : 230));
      const settling = 1 - 0.065 * Math.exp(-local * 65);
      phases[reed] += frequencies[reed] * (settling + flutter * 0.045 + Math.sin(local * 71 + reed) * 0.0025) / ctx.sampleRate;
      let buzz = 0;
      for (let i = 0; i < harmonics.length; i++) buzz += Math.sin(TAU * phases[reed] * (i + 1)) * harmonics[i];
      tone += buzz * attack * (reed ? 0.83 : 1);
    }
    const release = smoothstep((duration - t) / 0.045);
    const chatter = (noise - air) * Math.exp(-t * 55) * 0.6;
    return (tone * (0.95 + flutter * 0.6) + air * 0.17 + chatter) * release;
  }, 0.7);
}

// The compressed air a bus dumps as its brakes set
function airBrake(ctx, seed) {
  const random = randomSource(seed);
  const hold = 0.16 + random() * 0.14;
  const coefficient = 1 - Math.exp(-TAU * 1500 / ctx.sampleRate), top = 1 - Math.exp(-TAU * 7500 / ctx.sampleRate);
  let low = 0, air = 0;
  return makeBuffer(ctx, 0.95, (t) => {
    const noise = random() * 2 - 1;
    low += (noise - low) * coefficient;
    air += (noise - low - air) * top;
    const release = Math.max(0, t - hold);
    const valve = Math.exp(-t * 260) * 0.8;
    // The jet starves as the reservoir empties, so it loses its top before its body
    const dump = (1 - Math.exp(-t * 420)) * Math.exp(-release * 6.5);
    return air * (dump + valve) + low * dump * 0.18;
  }, 0.55);
}

// A driver's emergency stop: the tires bite, squeal and let go
function tireChirp(ctx, seed) {
  const random = randomSource(seed);
  const duration = 0.7 + random() * 0.35;
  const pitch = 760 + random() * 160;
  const squeal = squealSamples(ctx.sampleRate, duration + 0.1, [pitch, pitch * (1.2 + random() * 0.15)], 0.35 + random() * 0.4, seed);
  return makeBuffer(ctx, duration, (t, i) => squeal[i] * smoothstep(t / 0.04) * smoothstep((duration - t) / 0.25), 0.5);
}

function crashBody(ctx, seed) {
  const random = randomSource(seed);
  const coefficients = [35, 200 + random() * 60, 800].map((frequency) => 1 - Math.exp(-TAU * frequency / ctx.sampleRate));
  const bands = [0, 0, 0];
  const rebound = 0.022 + random() * 0.028;
  const decay = 0.055 + random() * 0.020;
  return makeBuffer(ctx, 0.42, (t) => {
    const noise = random() * 2 - 1;
    for (let i = 0; i < bands.length; i++) bands[i] += (noise - bands[i]) * coefficients[i];
    const contact = (1 - Math.exp(-t * 1600)) * Math.exp(-t / decay);
    const second = Math.max(0, t - rebound);
    const compression = (1 - Math.exp(-second * 700)) * Math.exp(-second / 0.045);
    // Broad chassis pressure lasts through the initial crunch; the rebound gives the impact weight without a tone.
    return (bands[1] - bands[0]) * (contact * 2.1 + compression * 0.8)
      + (bands[2] - bands[1]) * (contact * 0.75 + compression * 0.28);
  }, 0.7);
}

function crashMetal(ctx, seed) {
  const random = randomSource(seed);
  const creases = Array.from({ length: 10 }, () => ({
    time: 0.008 + random() ** 1.25 * 0.22,
    decay: 0.010 + random() * 0.026,
    level: 0.25 + random() * 0.65
  }));
  const modes = [180, 350, 650, 1050].map((frequency, i) => {
    const radius = Math.exp(-1 / (ctx.sampleRate * (0.004 + random() * 0.005)));
    const angle = TAU * frequency * (0.85 + random() * 0.3) / ctx.sampleRate;
    // Compensate for frequency so the lower, heavily damped modes do not become a hollow ringing note.
    return { a: 2 * radius * Math.cos(angle), b: radius * radius,
      gain: 2 * (1 - radius) * Math.sin(angle) * [1, 0.85, 0.6, 0.3][i], y1: 0, y2: 0 };
  });
  const lowCoefficient = 1 - Math.exp(-TAU * 140 / ctx.sampleRate);
  const highCoefficient = 1 - Math.exp(-TAU * 2400 / ctx.sampleRate);
  let low = 0, high = 0;
  return makeBuffer(ctx, 0.43, (t) => {
    const noise = random() * 2 - 1;
    low += (noise - low) * lowCoefficient;
    high += (noise - high) * highCoefficient;
    let pressure = (1 - Math.exp(-t * 1800)) * Math.exp(-t / 0.025);
    for (const crease of creases) {
      const local = t - crease.time;
      if (local > 0) pressure += (1 - Math.exp(-local * 2200)) * Math.exp(-local / crease.decay) * crease.level;
    }
    const excitation = noise * pressure;
    let panel = 0;
    for (const mode of modes) {
      const y = excitation + mode.a * mode.y1 - mode.b * mode.y2;
      mode.y2 = mode.y1;
      mode.y1 = y;
      panel += y * mode.gain;
    }
    // Uneven folds and short saturated noise bursts dominate; panel vibration is only a quiet undertone.
    return panel * 0.35 + Math.tanh((high - low) * 2.4) * pressure * 0.75;
  }, 0.65);
}

function crashDebris(ctx, seed) {
  const random = randomSource(seed);
  const grains = Array.from({ length: 14 }, () => {
    const time = 0.015 + random() ** 1.7 * 0.51;
    return { time, frequency: 1400 + random() * 4300, decay: 0.003 + random() * 0.010,
      level: (0.25 + random() * 0.75) * (1 - time * 0.9) };
  });
  const coefficient = 1 - Math.exp(-TAU * 1100 / ctx.sampleRate);
  let low = 0;
  return makeBuffer(ctx, 0.67, (t) => {
    const noise = random() * 2 - 1;
    low += (noise - low) * coefficient;
    let fragments = 0;
    for (const grain of grains) {
      const local = t - grain.time;
      if (local <= 0 || local > grain.decay * 7) continue;
      const envelope = (1 - Math.exp(-local * 3500)) * Math.exp(-local / grain.decay) * grain.level;
      const ring = Math.sin(TAU * grain.frequency * local) + Math.sin(TAU * grain.frequency * 1.71 * local) * 0.3;
      fragments += ((noise - low) * 0.7 + ring * 0.16) * envelope;
    }
    return fragments;
  }, 0.55);
}

// A thumb lever spins a small hammer against a brass dome: two strikes. Its shape is never quite round, so each of its
// notes is two close ones that beat.
function bicycleBell(ctx) {
  const random = randomSource(881);
  const modes = [[2140, 0.62, 1], [4720, 0.3, 0.55], [7830, 0.13, 0.3], [11300, 0.05, 0.16]].map(([frequency, decay, level], i) => (
    { frequency, decay, level, split: 1 + 0.0016 / (i + 1) + random() * 0.0008, phase: random() * TAU }));
  const strikes = [[0, 0.8], [0.13, 1]];
  return makeBuffer(ctx, 1.9, (t) => {
    let sound = 0;
    for (const [start, strength] of strikes) {
      const local = t - start;
      if (local < 0) continue;
      const attack = 1 - Math.exp(-local * 6000);
      for (const { frequency, decay, level, split, phase } of modes) {
        sound += (Math.sin(TAU * frequency * local) + Math.sin(TAU * frequency * split * local + phase) * 0.6) * level * strength * attack * Math.exp(-local / decay);
      }
      sound += (random() * 2 - 1) * Math.exp(-local * 900) * 0.5 * strength;
    }
    return sound;
  }, 0.6);
}

// Parts of the bicycle knocking together: [time (s), sound, level] each
function knocks(ctx, duration, hits, more = () => 0) {
  return makeBuffer(ctx, duration, (t, i) => {
    let sound = more(t);
    for (const [time, sample, level] of hits) sound += (sample[i - Math.round(time * ctx.sampleRate)] ?? 0) * level;
    return sound;
  });
}

// The lever clicks, and the chain rattles over to the next sprocket and drops onto it
function gearShift(ctx, seed) {
  const random = randomSource(seed), rate = ctx.sampleRate;
  const small = () => struck(rate, random, 1300, 7500, 0.0018, 40);
  const hits = [[0.002, small(), 0.35], [0.014 + random() * 0.006, small(), 0.2]];
  let time = 0.05 + random() * 0.03;
  for (let link = 0; link < 5; link++, time += 0.011 + random() * 0.009) hits.push([time, small(), 0.15 + random() * 0.3]);
  hits.push([time, struck(rate, random, 520, 5200, 0.006, 44), 1], [time + 0.017 + random() * 0.01, small(), 0.4]);
  return knocks(ctx, 0.3, hits);
}

// A wheel hits a curb: the tire's dull thump, then everything loose on the bicycle clatters
function bicycleBump(ctx, seed) {
  const random = randomSource(seed), rate = ctx.sampleRate;
  const hits = [[0.004, struck(rate, random, 260, 2600, 0.012, 40), 0.55]];
  let time = 0.02;
  for (let i = 0; i < 11; i++, time += 0.007 + random() * 0.022) {
    const fender = random() < 0.4;
    hits.push([time, fender ? struck(rate, random, 380, 3400, 0.008, 34) : struck(rate, random, 1100, 6500, 0.003, 34), (0.2 + random() * 0.4) * Math.exp(-i * 0.24)]);
  }
  const coefficient = 1 - Math.exp(-TAU * 260 / rate);
  let low = 0, thump = 0;
  return knocks(ctx, 0.42, hits, (t) => {
    low += (random() * 2 - 1 - low) * coefficient;
    thump += (low - thump) * coefficient;
    return ((Math.sin(TAU * (62 + 34 * Math.exp(-t / 0.018)) * t) * 0.85 + thump * 7) * Math.exp(-t / 0.032)) * (1 - Math.exp(-t * 700)) * 1.5;
  });
}

const AMBIENCE_RATE = 24000; // Nothing in these beds reaches 12 kHz, and they are the longest buffers.

// A stereo loop. `synthesize` returns a filter chain for one channel: its state runs through the end of the loop
// before it writes the start, so that the seam is an ordinary sample transition.
function ambienceLoop(ctx, duration, seed, synthesize, rms) {
  const buffer = ctx.createBuffer(2, duration * AMBIENCE_RATE, AMBIENCE_RATE);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel), random = randomSource(seed + channel * 57);
    const noise = Float32Array.from(data, () => random() * 2 - 1);
    const sample = synthesize(channel, random);
    for (let i = data.length - AMBIENCE_RATE / 4; i < data.length; i++) sample(noise[i], i / data.length);
    let energy = 0, peak = 0;
    for (let i = 0; i < data.length; i++) {
      data[i] = sample(noise[i], i / data.length);
      energy += data[i] * data[i];
      peak = Math.max(peak, Math.abs(data[i]));
    }
    const scale = Math.min(rms / Math.sqrt(energy / data.length), 0.95 / peak);
    for (let i = 0; i < data.length; i++) data[i] *= scale;
  }
  return buffer;
}

const onePole = (frequency) => 1 - Math.exp(-TAU * frequency / AMBIENCE_RATE);

// Smooth random curve through looping knots
function wander(random, count) {
  const knots = Array.from({ length: count }, () => random());
  return (phase) => {
    const position = phase * count, index = Math.floor(position), t = position - index;
    const a = knots[(index + count - 1) % count], b = knots[index % count];
    const c = knots[(index + 1) % count], d = knots[(index + 2) % count];
    return 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t);
  };
}

// Uneven overlapping gusts, different in each ear, rather than a sine LFO
function windLoop(ctx) {
  return ambienceLoop(ctx, 24, 349, (channel, random) => {
    const fast = wander(random, 48), slow = wander(random, 12);
    const high = onePole(80);
    let low = 0;
    return (noise, phase) => {
      low += (noise - low) * high;
      return (noise - low) * (0.38 + 0.54 * clamp(fast(phase) * 0.36 + slow(phase) * 0.64));
    };
  }, 0.15);
}

// The hum that never stops in Manhattan: engines and ventilation below 200 Hz, and tire wash from the avenues
// beyond the nearest cars, swelling as platoons leave the lights
function cityLoop(ctx) {
  return ambienceLoop(ctx, 17, 733, (channel, random) => {
    const platoons = wander(random, 7), cars = wander(random, 23), rumble = wander(random, 11);
    const a = onePole(45), b = onePole(170), c = onePole(420), d = onePole(1100);
    let sub = 0, low = 0, mid = 0, wash = 0;
    return (noise, phase) => {
      sub += (noise - sub) * a;
      low += (noise - sub - low) * b;
      mid += (noise - mid) * c;
      wash += (noise - mid - wash) * d;
      return low * (2.6 + rumble(phase) * 1.6) + wash * (0.12 + 0.62 * clamp(platoons(phase)) ** 2 + 0.16 * clamp(cars(phase)));
    };
  }, 0.15);
}

// Small waves slapping the bulkhead: each breaks fast and drains slowly
function waterLoop(ctx) {
  return ambienceLoop(ctx, 13, 911, (channel, random) => {
    const waves = Array.from({ length: 17 }, (_, i) => ({
      start: (i + random() * 0.8) / 17, attack: 0.10 + random() * 0.16, decay: 0.35 + random() * 0.5, level: 0.3 + random() * 0.7
    }));
    const a = onePole(240), b = onePole(1500), c = onePole(4500);
    let low = 0, body = 0, spray = 0;
    return (noise, phase) => {
      low += (noise - low) * a;
      body += (noise - low - body) * b;
      spray += (noise - body - spray) * c;
      let slap = 0;
      for (const wave of waves) {
        const t = ((phase - wave.start + 1) % 1) * 13;
        if (t < 3) slap += wave.level * (1 - Math.exp(-t / wave.attack)) * Math.exp(-t / wave.decay);
      }
      return low * 0.35 + body * (0.12 + slap * 0.9) + spray * slap * slap * 0.22;
    };
  }, 0.13);
}

// House sparrows chirp in uneven bouts; now and then a robin sings a slower, rounder phrase
function birdLoop(ctx) {
  const duration = 19, random = randomSource(1207);
  const buffer = ctx.createBuffer(2, duration * AMBIENCE_RATE, AMBIENCE_RATE);
  const channels = [buffer.getChannelData(0), buffer.getChannelData(1)];
  const note = (start, length, from, to, bend, level, pan, warble = 0) => {
    const count = Math.round(length * AMBIENCE_RATE), first = Math.round(start * AMBIENCE_RATE);
    const left = Math.cos((pan + 1) * Math.PI / 4) * level, right = Math.sin((pan + 1) * Math.PI / 4) * level;
    const delay = Math.round(pan * 12); // Up to half a millisecond between the ears
    let phase = 0;
    for (let i = 0; i < count; i++) {
      const t = i / count;
      phase += TAU * (from + (to - from) * t + bend * Math.sin(Math.PI * t) + warble * Math.sin(t * length * TAU * 38)) / AMBIENCE_RATE;
      const value = (Math.sin(phase) + 0.12 * Math.sin(phase * 2)) * Math.sin(Math.PI * t) ** 1.4;
      channels[0][(first + i + Math.max(0, delay)) % channels[0].length] += value * left;
      channels[1][(first + i + Math.max(0, -delay)) % channels[1].length] += value * right;
    }
  };
  for (let bird = 0; bird < 6; bird++) {
    const pan = random() * 1.8 - 0.9, level = 0.15 + random() ** 2 * 0.85, pitch = 3300 + random() * 1100;
    let time = random() * 4;
    while (time < duration) {
      for (let chirps = 1 + Math.floor(random() * 5); chirps > 0; chirps--) {
        const length = 0.055 + random() * 0.06;
        note(time, length, pitch * (0.92 + random() * 0.1), pitch * (0.78 + random() * 0.16), 900 + random() * 700, level * (0.7 + random() * 0.3), pan);
        time += length + 0.09 + random() * 0.24;
      }
      time += 1.2 + random() * 4.5;
    }
  }
  for (const [start, pan, level] of [[3.5, -0.5, 0.5], [12.2, 0.6, 0.35]]) {
    let time = start;
    for (let i = 0; i < 9; i++) {
      const pitch = 2100 + random() * 900, length = 0.13 + random() * 0.12;
      note(time, length, pitch, pitch * (0.85 + random() * 0.35), 250, level, pan, 60);
      time += length + (i % 3 === 2 ? 0.34 : 0.05);
    }
  }
  let peak = 0;
  for (const data of channels) for (const value of data) peak = Math.max(peak, Math.abs(value));
  for (const data of channels) for (let i = 0; i < data.length; i++) data[i] *= 0.6 / peak;
  return buffer;
}

function signal(ctx, walk) {
  const random = randomSource(84);
  // NYC's newer APS units use rapid percussive ticks for WALK, with a quiet locator pulse between phases.
  return makeBuffer(ctx, walk ? 0.5 : 0.09, (t) => {
    const local = walk ? t % 0.125 : t;
    if (local > 0.055) return 0;
    const attack = 1 - Math.exp(-local * 2500);
    const tone = Math.sin(TAU * 880 * local) + Math.sin(TAU * 1760 * local) * 0.27;
    return (tone * 0.8 + (random() * 2 - 1) * 0.15) * attack * Math.exp(-local * (walk ? 105 : 85));
  }, 0.45);
}

export function createEventResources(ctx, resources) {
  const speakers = [
    { pitch: 99, formants: 0.88, breath: 0.06 }, { pitch: 119, formants: 0.94, breath: 0.10 },
    { pitch: 143, formants: 1.00, breath: 0.08 }, { pitch: 166, formants: 1.04, breath: 0.12 },
    { pitch: 191, formants: 1.10, breath: 0.09 }, { pitch: 216, formants: 1.14, breath: 0.13 }
  ];
  return {
    ...resources,
    footsteps: Array.from({ length: 8 }, (_, i) => footstep(ctx, i + 1)),
    softFootsteps: Array.from({ length: 5 }, (_, i) => footstep(ctx, i + 41, true)),
    syllables: speakers.map((speaker, voice) => Array.from({ length: 4 }, (_, i) => speechFragment(ctx, speaker, i + voice * 4 + 20))),
    horns: [0.22, 0.37, 0.55].map((duration, i) => horn(ctx, duration, 17 + i)),
    crashes: {
      body: Array.from({ length: 3 }, (_, i) => crashBody(ctx, i + 301)),
      metal: Array.from({ length: 3 }, (_, i) => crashMetal(ctx, i + 401)),
      debris: Array.from({ length: 3 }, (_, i) => crashDebris(ctx, i + 501))
    },
    airBrakes: [0, 1].map((i) => airBrake(ctx, i + 601)),
    chirps: [0, 1, 2].map((i) => tireChirp(ctx, i + 701)),
    bell: bicycleBell(ctx),
    shifts: [0, 1, 2].map((i) => gearShift(ctx, i + 801)),
    bumps: [0, 1, 2].map((i) => bicycleBump(ctx, i + 851)),
    ambience: { wind: windLoop(ctx), city: cityLoop(ctx), water: waterLoop(ctx), birds: birdLoop(ctx) },
    signalTick: signal(ctx, false),
    signalWalk: signal(ctx, true)
  };
}

export function playEvent(ctx, resources, kind, output, options = {}) {
  const random = randomSource(options.seed);
  const start = Math.max(ctx.currentTime, finite(options.when, ctx.currentTime));
  const intensity = clamp(finite(options.intensity, 1));
  const levels = { footstep: 0.22, talk: 0.065, horn: 0.23, signal: 0.13, crash: 0.35, airbrake: 0.17, chirp: 0.2, bell: 0.22, shift: 0.13, bump: 0.8 };
  if (!Object.hasOwn(levels, kind) || intensity === 0) return { endTime: start, dispose() {} };
  const gain = ctx.createGain();
  gain.gain.value = intensity * levels[kind];
  gain.connect(output);
  const sources = new Map();
  let disposed = false;
  const release = (source) => {
    const envelope = sources.get(source);
    if (!envelope) return;
    source.onended = null;
    source.disconnect();
    envelope.disconnect();
    sources.delete(source);
    if (!sources.size) {
      disposed = true;
      gain.disconnect();
    }
  };
  const event = {
    endTime: start,
    dispose(immediate = false) {
      if (disposed) return;
      disposed = true;
      const now = ctx.currentTime;
      const fade = !immediate && ctx.state === 'running' ? 0.04 : 0;
      event.endTime = Math.min(event.endTime, now + fade);
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0, now, 0.008);
      for (const source of sources.keys()) source.stop(now + fade);
      // Suspended contexts may not dispatch ended until resumed; reset also releases future syllables now.
      if (!fade) for (const source of sources.keys()) release(source);
    }
  };
  const play = (buffer, when, rate = 1, volume = 1) => {
    const source = ctx.createBufferSource();
    const envelope = ctx.createGain();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    envelope.gain.value = volume;
    source.connect(envelope).connect(gain);
    sources.set(source, envelope);
    source.onended = () => release(source);
    const end = when + buffer.duration / rate;
    event.endTime = Math.max(event.endTime, end);
    source.start(when);
    source.stop(end);
    return end;
  };

  if (kind === 'footstep') {
    const speed = clamp(Math.abs(finite(options.speed)) / 8);
    const steps = options.soft ? resources.softFootsteps : resources.footsteps;
    play(steps[Math.floor(random() * steps.length)], start, 0.9 + random() * 0.17 + speed * 0.13);
  } else if (kind === 'talk') {
    const identity = randomSource(finite(options.voiceSeed, finite(options.seed, 1)));
    const voice = resources.syllables[Math.floor(identity() * resources.syllables.length)];
    const pitch = 0.95 + identity() * 0.1;
    const count = random() < 0.65 ? 2 : 1;
    let when = start;
    let variant = Math.floor(random() * voice.length);
    for (let i = 0; i < count; i++) {
      const buffer = voice[variant];
      const end = play(buffer, when, pitch * (0.985 + random() * 0.03), 0.78 + random() * 0.22);
      when = end + 0.065 + random() * 0.13;
      variant = (variant + 1 + Math.floor(random() * (voice.length - 1))) % voice.length;
    }
  } else if (kind === 'horn') {
    play(resources.horns[Math.floor(random() * resources.horns.length)], start,
      // A bus sounds a deeper pair of trumpets
      (0.94 + random() * 0.12) * (options.bus ? 0.74 : 1));
  } else if (kind === 'bell') {
    play(resources.bell, start);
  } else if (kind === 'shift' || kind === 'bump') {
    const buffers = kind === 'shift' ? resources.shifts : resources.bumps;
    play(buffers[Math.floor(random() * buffers.length)], start, 0.94 + random() * 0.12);
  } else if (kind === 'airbrake' || kind === 'chirp') {
    const buffers = kind === 'chirp' ? resources.chirps : resources.airBrakes;
    play(buffers[Math.floor(random() * buffers.length)], start, 0.92 + random() * 0.16);
  } else if (kind === 'crash') {
    const severity = clamp(finite(options.severity, intensity));
    const variant = Math.floor(random() * resources.crashes.body.length);
    const rate = (1.16 - severity * 0.24) * (0.96 + random() * 0.08);
    play(resources.crashes.body[variant], start, rate, 0.9 + severity * 0.1);
    play(resources.crashes.metal[variant], start + 0.003, rate, 0.04 + severity ** 1.4 * 0.56);
    if (severity > 0.6) {
      play(resources.crashes.debris[variant], start + 0.012, rate, (severity - 0.6) / 0.4 * 0.24);
    }
  } else {
    play(options.walk ? resources.signalWalk : resources.signalTick, start);
  }
  return event;
}

function smoothParameter(parameter, timeConstant, epsilon = 0.0001) {
  let target = NaN;
  return (value, now) => {
    if (Math.abs(value - target) < epsilon) return;
    parameter.cancelScheduledValues(now);
    parameter.setTargetAtTime(value, now, timeConstant);
    target = value;
  };
}

// The background: wind, city hum, water and birds. One stereo loop each, whose movement is in the samples; water and
// birds only run where they can be heard.
export function createAmbience(ctx, resources, output) {
  const master = ctx.createGain();
  master.gain.setValueAtTime(0, ctx.currentTime);
  master.gain.setTargetAtTime(1, ctx.currentTime, 0.8);
  master.connect(output);
  const layers = {};
  const start = (name, cutoff) => {
    const source = ctx.createBufferSource(), gain = ctx.createGain();
    source.buffer = resources[name];
    source.loop = true;
    gain.gain.value = 0;
    const layer = { source, gain, level: smoothParameter(gain.gain, 0.8), silent: NaN };
    if (cutoff) {
      const filter = layer.filter = ctx.createBiquadFilter();
      setControlRate(filter.frequency, filter.detune, filter.Q, filter.gain);
      filter.type = 'lowpass';
      filter.frequency.value = cutoff;
      filter.Q.value = 0.4;
      layer.cutoff = smoothParameter(filter.frequency, 0.8, 1);
      source.connect(filter).connect(gain);
    } else source.connect(gain);
    gain.connect(master);
    source.start(ctx.currentTime, Math.random() * source.buffer.duration);
    return layers[name] = layer;
  };
  const stop = (name) => {
    const { source, filter, gain } = layers[name];
    source.stop();
    for (const node of [source, filter, gain]) node?.disconnect();
    delete layers[name];
  };
  const optional = (name, level, now) => {
    let layer = layers[name];
    if (level < 0.001) {
      if (!layer) return;
      layer.level(0, now);
      if (!(now < layer.silent + 5)) {
        if (Number.isNaN(layer.silent)) layer.silent = now;
        else stop(name);
      }
      return;
    }
    layer ??= start(name);
    layer.silent = NaN;
    layer.level(level, now);
  };
  start('wind', 1550);
  start('city', 1600);
  return {
    update({ speed = 0, altitude = 0, night = 0, traffic = 0, enclosure = 0, park = 0, water = 0 }, now) {
      const motion = clamp(Math.abs(finite(speed)) / 55);
      const exposure = Math.sqrt(clamp(altitude / 300));
      const quiet = 1 - clamp(night) * 0.3;
      // Walls shelter ambient wind; the rush from riding or flying still follows the player's motion.
      const shelter = 1 - clamp(enclosure) * 0.65;
      layers.wind.level((0.020 * shelter + motion * 0.05 + exposure * 0.045) * quiet, now);
      layers.wind.cutoff(1550 + motion * 700 + exposure * 850, now);
      // Rooftops and helicopters hear the whole city, duller; the middle of the park is almost out of its reach.
      layers.city.level((0.035 + clamp(traffic) * 0.075) * quiet * (1 - clamp(park) * 0.55) * (1 - exposure * 0.35), now);
      layers.city.cutoff(1600 - exposure * 900 - clamp(park) * 700, now);
      const ground = 1 - clamp(altitude / 60);
      optional('water', clamp(water) * ground * 0.16, now);
      optional('birds', clamp(park) * ground * (1 - clamp(night)) * 0.07, now);
    },
    dispose() {
      for (const name of Object.keys(layers)) stop(name);
      master.disconnect();
    }
  };
}
