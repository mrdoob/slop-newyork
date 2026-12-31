// The sounds of vehicles, synthesized once into loops: engines breathing through their exhaust, sliding tires, sirens.
// Runs in audio-worker.js, so `context` only needs a sampleRate and createBuffer().

const TAU = Math.PI * 2;
const SPEED_OF_SOUND = 520; // m/s, in hot exhaust gas

export function randomSequence(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function normalize(data, rms, ceiling) {
  let mean = 0;
  for (let i = 0; i < data.length; i++) mean += data[i];
  mean /= data.length;
  let energy = 0, peak = 0;
  for (let i = 0; i < data.length; i++) {
    data[i] -= mean;
    energy += data[i] * data[i];
    peak = Math.max(peak, Math.abs(data[i]));
  }
  const scale = Math.min(ceiling / Math.max(peak, 0.0001), rms / Math.max(Math.sqrt(energy / data.length), 0.0001));
  for (let i = 0; i < data.length; i++) data[i] *= scale;
}

export function normalizeLoop(buffer, rms, ceiling = 0.9) {
  normalize(buffer.getChannelData(0), rms, ceiling);
  return buffer;
}

function lowpass(frequency, rate) {
  const a = 1 - Math.exp(-TAU * frequency / rate);
  let y = 0;
  return (x) => y += (x - y) * a;
}

function resonator(frequency, bandwidth, rate) {
  const radius = Math.exp(-Math.PI * bandwidth / rate);
  const a = 2 * radius * Math.cos(TAU * frequency / rate), b = radius * radius;
  const gain = (1 - radius) * 2 * Math.sin(TAU * frequency / rate);
  let y1 = 0, y2 = 0;
  return (x) => {
    const y = x * gain + a * y1 - b * y2;
    y2 = y1;
    return y1 = y;
  };
}

// A pipe: pressure waves run down to its far end and back. `near` and `far` are how much each end reflects (an open
// end turns the wave over), and the walls and the ends lose the high frequencies first.
function pipe(length, near, far, loss, rate) {
  const size = Math.max(2, Math.round(length / SPEED_OF_SOUND * rate));
  const down = new Float32Array(size), up = new Float32Array(size);
  const damp = lowpass(loss, rate);
  let i = 0;
  return (x) => {
    const out = down[i], back = up[i];
    down[i] = x + back * near;
    up[i] = damp(out) * far;
    if (++i === size) i = 0;
    return out * (1 - Math.abs(far));
  };
}

// Crank angle (in 90 degree steps) and bank of each firing. Both exhaust pipes of the cross-plane V8 of American sedans
// get their pulses in uneven steps, which is what makes it burble.
const ENGINES = {
  v8: { firings: [[0, 0], [1, 0], [2, 1], [3, 0], [4, 1], [5, 1], [6, 0], [7, 1]], pipe: 2.1, tail: 1.5, muffler: 900, decay: 0.0042, crosstalk: 0.55, intake: [165, 390], uneven: 0.16 },
  four: { firings: [[0, 0], [2, 0], [4, 0], [6, 0]], pipe: 1.9, tail: 1.2, muffler: 760, decay: 0.0034, crosstalk: 0, intake: [230, 520], uneven: 0.1 },
  v6: { firings: [[0, 0], [4 / 3, 1], [8 / 3, 0], [4, 1], [16 / 3, 0], [20 / 3, 1]], pipe: 1.8, tail: 1.6, muffler: 820, decay: 0.0036, crosstalk: 0.7, intake: [195, 450], uneven: 0.12 },
  diesel: { firings: [[0, 0], [4 / 3, 0], [8 / 3, 0], [4, 0], [16 / 3, 0], [20 / 3, 0]], pipe: 2.6, tail: 1.1, muffler: 700, decay: 0.006, crosstalk: 0, intake: [120, 300], uneven: 0.12 }
};

// `cycles` four-stroke cycles at a steady speed. `load` is 1 at full throttle and 0 when the wheels drive the engine:
// then little burns, and the pistons only push the gas out.
function engineLoop(rate, name, rpm, load, cycles, seed) {
  const engine = ENGINES[name];
  const cylinders = engine.firings.length;
  const random = randomSequence(seed);
  const samplesPerCycle = Math.round(120 / rpm * rate);
  const length = samplesPerCycle * cycles;
  const data = new Float32Array(length);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  // No two cylinders are alike, and no two cycles of one: more so when little burns, and near idle
  const lope = 0.3 + 0.7 * Math.max(0, Math.min(1, 1.6 - rpm / 1500));
  const strength = Array.from({ length: cylinders }, () => 1 + (random() - 0.5) * 2 * engine.uneven * lope);
  const header = Array.from({ length: cylinders }, () => Math.round((0.4 + random() * 0.3) / SPEED_OF_SOUND * rate));
  const spread = (0.14 + 0.2 * (1 - load)) * lope;
  const burns = Float32Array.from({ length: cycles * cylinders }, () => 1 + (random() - 0.5) * 2 * spread);
  const starts = engine.firings.map(([step], i) => Math.round(step / 8 * samplesPerCycle) + header[i]);
  const open = 0.34 * samplesPerCycle; // The exhaust valve is open for about 245 degrees of the cycle's 720
  const decay = engine.decay * rate, rise = (0.0011 - 0.0007 * load) * rate;
  const blowdown = 0.1 + 0.9 * load, push = 0.16 + 0.1 * Math.min(1, rpm / 4000);

  // The burnt gas bursts out as a valve cracks open, then the piston pushes out the rest and draws in air
  const burst = new Float32Array(Math.ceil(open)), sweep = new Float32Array(Math.ceil(open));
  for (let t = 0; t < open; t++) {
    const closing = Math.min(1, (open - t) / (open * 0.2));
    burst[t] = (1 - Math.exp(-t / rise)) * Math.exp(-t / decay) * blowdown * closing;
    sweep[t] = Math.sin(Math.PI * t / open);
  }

  const banks = [0, 1].map((bank) => ({
    // Lengths differ a little left to right, as they do under a car
    front: pipe(engine.pipe * (1 + bank * 0.07), 0.55, -0.42, 2600, rate),
    chamber: pipe(0.46 + bank * 0.05, 0.5, 0.35, 1800, rate),
    soak: lowpass(engine.muffler * (0.75 + 0.6 * load), rate),
    soak2: lowpass(engine.muffler * 2.4, rate),
    tail: pipe(engine.tail * (1 + bank * 0.05), -0.35, -0.62, 3400, rate)
  }));
  const twin = engine.firings.some(([, bank]) => bank === 1);
  const intakes = engine.intake.map((frequency, i) => resonator(frequency, 70 + i * 60, rate));
  const hissLow = lowpass(500, rate), hissHigh = lowpass(3200, rate), gulpNoise = lowpass(1400, rate);
  let previous = 0, body = 0;

  // The pipes ring for a while: start with the end of the loop, so that its seam is like any other sample
  for (let n = -Math.min(length, Math.round(rate * 0.25)); n < length; n++) {
    const i = (n + length) % length;
    const cycle = Math.floor(i / samplesPerCycle), at = i % samplesPerCycle;
    let near = 0, far = 0, suction = 0;
    for (let c = 0; c < cylinders; c++) {
      let t = at - starts[c], turn = cycle;
      if (t < 0) { t += samplesPerCycle; turn = (cycle + cycles - 1) % cycles; }
      if (t < burst.length) {
        const pulse = burst[t] * strength[c] * burns[turn * cylinders + c] + sweep[t] * push;
        if (engine.firings[c][1]) far += pulse;
        else near += pulse;
      } else if (t < burst.length * 2) suction += sweep[t - burst.length] * strength[c];
    }
    let out = 0;
    for (let b = 0; b < (twin ? 2 : 1); b++) {
      const bank = banks[b];
      const p = bank.front(b ? far + near * engine.crosstalk : near + far * engine.crosstalk);
      // Through the muffler: most of the sound is soaked up, some gets past
      const muffled = bank.soak2(bank.soak(p + bank.chamber(p) * 0.8)) + p * (0.09 + 0.17 * load);
      out += bank.tail(muffled);
    }
    // What leaves a small opening is heard as the change of its flow
    body += (out - body) * 0.025;
    const radiated = (out - previous) * rate / 9000 + (out - body) * 0.55;
    previous = out;
    // The gas tears at the tailpipe's rim, and the engine's gulps of air roar behind the throttle
    const hiss = hissHigh(noise[i] - hissLow(noise[i])) * Math.max(0, out) * (0.004 + 0.062 * load);
    const gulp = suction * (1 + gulpNoise(noise[(i + 977) % length]) * 0.6);
    const roar = (intakes[0](gulp) + intakes[1](gulp) * 0.7) * load * 0.22;
    if (n >= 0) data[i] = radiated + hiss + roar;
  }
  return data;
}

// Loops of one engine at several speeds, each with full load on one channel and none on the other. Their firings stay in
// step when they start at the same cycle and play at proportional rates, so neighbours can be blended.
export function engineBanks(context, name, speeds, seconds, seed) {
  const rate = context.sampleRate;
  return speeds.map((rpm) => {
    const cycles = Math.max(8, Math.round(seconds * rpm / 120));
    const samples = Math.round(120 / rpm * rate);
    const buffer = context.createBuffer(2, samples * cycles, rate);
    [1, 0].forEach((load, channel) => {
      const data = buffer.getChannelData(channel);
      data.set(engineLoop(rate, name, rpm, load, cycles, seed));
      normalize(data, 0.25, 0.92);
    });
    return { rpm: 120 * rate / samples, buffer };
  });
}

// One loop of an engine heard from outside, for traffic
export function engineCruise(context, name, rpm, load, seconds, seed) {
  const cycles = Math.round(seconds * rpm / 120);
  const buffer = context.createBuffer(1, Math.round(120 / rpm * context.sampleRate) * cycles, context.sampleRate);
  buffer.getChannelData(0).set(engineLoop(context.sampleRate, name, rpm, load, cycles, seed));
  return normalizeLoop(buffer, 0.3);
}

// Smooth noise through random knots, wrapping after `length` samples; about -1 to 1
function wandering(random, length, knots) {
  const values = Array.from({ length: knots }, () => random() * 2 - 1);
  return (i) => {
    const position = (i % length) / length * knots, k = Math.floor(position), t = position - k;
    const a = values[k], b = values[(k + 1) % knots];
    return a + (b - a) * t * t * (3 - 2 * t);
  };
}

// Rubber sings as its tread blocks stick to the road, stretch and let go, hundreds of times a second: a sawtooth-like
// wave. Its pitch and strength never settle, because the load on the tread, its heat and the asphalt keep changing.
// `rough` goes from a tire at the limit of its grip, almost a clean note, to one dragged sideways, tearing.
export function squealSamples(rate, seconds, pitches, rough, seed) {
  const length = Math.round(rate * seconds);
  const data = new Float32Array(length), random = randomSequence(seed);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const knots = (hertz) => Math.max(2, Math.round(hertz * seconds));
  const scratch = lowpass(170, rate), grain = lowpass(2600, rate), grainLow = lowpass(420, rate);
  const cavity = resonator(pitches[0] * 0.93, 260, rate), tread = resonator(pitches[0] * 2.3, 700, rate), edge = resonator(3900, 1800, rate);
  const tires = pitches.map((pitch, i) => {
    const slow = wandering(random, length, knots(1.7 + i * 0.4)), quick = wandering(random, length, knots(9)), jitter = wandering(random, length, knots(70));
    const steps = new Float32Array(length);
    let total = 0;
    for (let n = 0; n < length; n++) {
      total += steps[n] = pitch * (1 + slow(n) * 0.085 + quick(n) * 0.022 * (1 + rough) + jitter(n) * (0.006 + 0.022 * rough)) / rate;
    }
    const fit = Math.round(total) / total; // Whole periods, so that the loop closes
    for (let n = 0; n < length; n++) steps[n] *= fit;
    return { steps, phase: 0, level: 1 / (1 + i * 0.45), grip: wandering(random, length, knots(2.6)), chatter: wandering(random, length, knots(38)) };
  });
  const warm = Math.round(rate * 0.1);
  for (const tire of tires) for (let n = length - warm; n < length; n++) tire.phase -= tire.steps[n];
  for (let n = -warm; n < length; n++) {
    const i = (n + length) % length;
    const white = noise[i];
    const flutter = scratch(white) * 7;
    let sing = 0, tear = 0;
    for (const tire of tires) {
      tire.phase += tire.steps[i];
      const phase = (tire.phase + flutter * 0.05 * rough) % 1, p = phase < 0 ? phase + 1 : phase;
      // Stretching for most of the period, then snapping back
      const snap = 0.24;
      const wave = p < 1 - snap ? 2 * p / (1 - snap) - 1 : 1 - 2 * (0.5 - 0.5 * Math.cos(Math.PI * (p - 1 + snap) / snap));
      const grip = Math.min(1, Math.max(0, 0.72 + tire.grip(i) * (0.4 + 0.25 * rough)));
      const level = tire.level * grip * (1 + tire.chatter(i) * (0.12 + 0.5 * rough) + flutter * 0.5 * rough);
      sing += wave * level;
      tear += (1 - p) * tire.level * (1.25 - grip); // The tread scrapes most right after it lets go
    }
    const scrape = grain(white) - grainLow(white);
    const source = sing + scrape * tear * (0.35 + 1.5 * rough);
    const value = source * 0.16 + cavity(source) * 0.8 + tread(source) * 1.3 + edge(source) * 1.1;
    if (n >= 0) data[n] = Math.tanh(value * (0.8 + rough * 0.5));
  }
  return data;
}

// Rubber dragged over asphalt without singing: a coarse, uneven rush
function scrubBuffer(context) {
  const rate = context.sampleRate, seconds = 3.7;
  const buffer = context.createBuffer(1, Math.round(rate * seconds), rate);
  const data = buffer.getChannelData(0), random = randomSequence(0x73637275);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const low = lowpass(260, rate), high = lowpass(2300, rate), top = lowpass(5200, rate), rumble = lowpass(120, rate);
  const coarse = wandering(random, data.length, Math.round(140 * seconds)), gusts = wandering(random, data.length, Math.round(5 * seconds));
  for (let n = -4000; n < data.length; n++) {
    const i = (n + data.length) % data.length, white = noise[i];
    const value = top(high(white - low(white))) * (1 + coarse(i) * 0.55) * (1 + gusts(i) * 0.25) + rumble(white) * 1.4;
    if (n >= 0) data[n] = value;
  }
  return normalizeLoop(buffer, 0.2, 0.9);
}

export function tireBuffers(context) {
  const rate = context.sampleRate;
  const buffer = (seconds, pitches, rough, seed) => {
    const samples = squealSamples(rate, seconds, pitches, rough, seed);
    const loop = context.createBuffer(1, samples.length, rate);
    loop.getChannelData(0).set(samples);
    return normalizeLoop(loop, 0.25);
  };
  return {
    scrub: scrubBuffer(context),
    howl: buffer(5.3, [810, 1015], 0.18, 0x686f776c),
    screech: buffer(4.1, [690, 905, 1190], 1, 0x73637265)
  };
}

// The tones of a police siren amplifier (Federal Signal's PA300 for the rates: wail 12, yelp 180, priority 370 cycles a
// minute): a square wave whose pitch charges up and runs down like the capacitor that used to set it, through a horn
// loudspeaker behind the grille. With yelp and priority, a second amplifier shakes the traffic ahead two octaves lower.
const SIREN_LOW = 690, SIREN_HIGH = 1720;

function hornSpeaker(rate) {
  const low = lowpass(430, rate), low2 = lowpass(330, rate), high = lowpass(3300, rate), high2 = lowpass(5200, rate);
  const throat = resonator(980, 420, rate), flare = resonator(2350, 800, rate);
  // The hood reflects the horn a moment later: which pitches that favours changes along the sweep
  const hood = new Float32Array(Math.round(0.00125 * rate));
  let h = 0;
  return (x) => {
    const a = x - low(x), b = a - low2(a);
    const y = high2(high(b * 0.75 + throat(b) * 0.55 + flare(b) * 0.7));
    const late = hood[h];
    hood[h] = y;
    if (++h === hood.length) h = 0;
    return Math.tanh((y + late * 0.34) * 1.25);
  };
}

// Band-limited pulse wave, one period long; an uneven duty cycle lets the even harmonics in
function pulseWave(harmonics, duty) {
  const size = 4096;
  const table = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    for (let h = 1; h <= harmonics; h++) table[i] += Math.sin(Math.PI * h * duty) / h * Math.cos(TAU * h * i / size) * 1.27;
  }
  return (phase) => table[Math.floor((phase - Math.floor(phase)) * size)];
}

function sirenLoop(context, period, repeats, rise, rumble) {
  const rate = context.sampleRate;
  const cycle = Math.round(period * rate), length = cycle * repeats;
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const curve = (t) => (1 - Math.exp(-1.35 * t)) / (1 - Math.exp(-1.35));
  const steps = new Float32Array(cycle);
  let total = 0;
  for (let i = 0; i < cycle; i++) {
    const t = i / cycle;
    const level = t < rise ? curve(t / rise) : 1 - curve((t - rise) / (1 - rise));
    total += steps[i] = (SIREN_LOW + (SIREN_HIGH - SIREN_LOW) * level) / rate;
  }
  // Whole periods of the low tone too, four of the siren's
  const fit = Math.round(total * repeats / 4) * 4 / (total * repeats);
  for (let i = 0; i < cycle; i++) steps[i] *= fit;
  const speaker = hornSpeaker(rate), woofer = lowpass(420, rate), woofer2 = lowpass(700, rate);
  const tone = pulseWave(11, 0.47), low = pulseWave(7, 0.5);
  const warm = Math.round(rate * 0.05);
  let phase = 0;
  for (let i = cycle - warm; i < cycle; i++) phase -= steps[i];
  for (let n = -warm; n < length; n++) {
    phase += steps[(n + cycle) % cycle];
    const value = speaker(tone(phase))
      + (rumble ? woofer2(woofer(low(phase / 4))) * rumble : 0);
    if (n >= 0) data[n] = value;
  }
  return normalizeLoop(buffer, 0.3);
}

// The siren amplifier's imitation of a truck's air horn, a harsh buzz over a 185 Hz tone
function airHornLoop(context) {
  const rate = context.sampleRate, length = rate; // One second, so that whole frequencies close the loop
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const speaker = hornSpeaker(rate), random = randomSequence(0x686f6e6b);
  const waver = wandering(random, length, 60), tone = pulseWave(24, 0.23);
  for (let n = -2000; n < length; n++) {
    const i = (n + length) % length, t = i / rate;
    const beat = 1 + waver(i) * 0.14;
    const value = speaker((tone(185 * t) + tone(233 * t) * 0.6) * 1.5 * beat);
    if (n >= 0) data[n] = value;
  }
  return normalizeLoop(buffer, 0.3);
}

export function sirenBuffers(context) {
  return {
    wail: sirenLoop(context, 5, 1, 0.42, 0),
    yelp: sirenLoop(context, 1 / 3, 6, 0.44, 0.35),
    priority: sirenLoop(context, 60 / 370, 8, 0.14, 0.35),
    horn: airHornLoop(context)
  };
}

// A bicycle's rear hub: while it freewheels, spring-loaded pawls drop from tooth to tooth of a ratchet, and the hub, the
// spokes and the rim they pull on ring with every click
export const HUB_TEETH = 24;

function freewheelLoop(context, clicksPerSecond) {
  const rate = context.sampleRate;
  const turns = Math.max(2, Math.round(1.5 * clicksPerSecond / HUB_TEETH)), teeth = turns * HUB_TEETH;
  const length = Math.round(teeth / clicksPerSecond * rate);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  // The teeth are the same at every speed, no two of them alike
  const wear = randomSequence(0x7061776c), random = randomSequence(0x636c6963);
  const pawls = Array.from({ length: HUB_TEETH }, () => ({ late: (wear() - 0.5) * 0.12, level: 0.72 + wear() * 0.28, second: 0.0011 + wear() * 0.0006, pitch: 0.94 + wear() * 0.12 }));
  const modes = [[1730, 0.0026, 0.35], [2870, 0.0019, 0.6], [4310, 0.0013, 0.75], [6650, 0.0008, 0.5]];
  for (let tooth = 0; tooth < teeth; tooth++) {
    const pawl = pawls[tooth % HUB_TEETH], level = pawl.level * (0.9 + random() * 0.2);
    let index = (Math.round((tooth + 0.3 + pawl.late) / teeth * length)) % length;
    for (let i = 0; i < rate * 0.014; i++) {
      const t = i / rate, late = t - pawl.second;
      let ring = 0;
      for (const [frequency, decay, strength] of modes) {
        ring += Math.sin(TAU * frequency * pawl.pitch * t) * Math.exp(-t / decay) * strength;
        // The other pawls land a moment later
        if (late > 0) ring += Math.sin(TAU * frequency * 1.04 * pawl.pitch * late) * Math.exp(-late / decay) * strength * 0.45;
      }
      const tick = (random() * 2 - 1) * Math.exp(-t / 0.00035);
      data[index] += level * (ring * (1 - Math.exp(-t / 0.00006)) + tick * 1.6);
      if (++index === length) index = 0;
    }
  }
  // Every click as loud, only a little less so when they run into a buzz
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(data[i]));
  const scale = 0.85 * Math.pow(12 / Math.max(12, clicksPerSecond), 0.18) / peak;
  for (let i = 0; i < length; i++) data[i] *= scale;
  return { rate: teeth * rate / length, buffer };
}

// Two turns of the cranks at one a second: links settle onto the chainring's 44 teeth with a soft tick, tighter as
// each leg pushes, over the whirr of the chain and its little pulleys
function chainLoop(context) {
  const rate = context.sampleRate, turns = 2, teeth = 44 * turns, length = rate * turns;
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x63686169);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const push = (turn) => 0.62 - Math.cos(turn * TAU * 2) * 0.32 + Math.sin(turn * TAU) * 0.06;
  const low = lowpass(1500, rate), high = lowpass(4200, rate);
  const flutter = wandering(random, length, 60);
  for (let n = -2000; n < length; n++) {
    const i = (n + length) % length, white = noise[i];
    const whirr = high(white - low(white)) * (0.5 + 0.5 * Math.sin(TAU * 11 * teeth / 44 / turns * i / rate) ** 2);
    if (n >= 0) data[n] = whirr * 0.2 * push(n / rate) * (1 + flutter(n) * 0.5);
  }
  for (let tooth = 0; tooth < teeth; tooth++) {
    const level = push(tooth / 44) * (tooth % 2 ? 0.8 : 1) * (0.75 + random() * 0.5);
    let index = Math.round((tooth + 0.5 + (random() - 0.5) * 0.16) / teeth * length);
    const pitch = 0.94 + random() * 0.12;
    for (let i = 0; i < rate * 0.016; i++) {
      const t = i / rate;
      const ring = Math.sin(TAU * 1180 * pitch * t) * Math.exp(-t / 0.0034) * 0.5 + Math.sin(TAU * 2650 * pitch * t) * Math.exp(-t / 0.002) * 0.45;
      data[index] += level * (1 - Math.exp(-t / 0.0002)) * (ring + (random() * 2 - 1) * Math.exp(-t / 0.0012) * 0.5);
      if (++index === length) index = 0;
    }
  }
  return normalizeLoop(buffer, 0.15, 0.9);
}

export function bicycleBuffers(context) {
  return { freewheel: [14, 22, 35, 55, 87, 138, 215].map((clicks) => freewheelLoop(context, clicks)), chain: chainLoop(context) };
}
