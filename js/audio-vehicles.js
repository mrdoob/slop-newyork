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

// The sounds of an Airbus H130 in flight, at the rotor speeds of helicopter.js: loops of two seconds, each a whole number of
// turns. Three layers in step on the channels of `rotor`, for the main rotor:
//   0: the beat of the blades passing, low & round; 1: the slap when a blade cuts through the eddies left by the one before
//   it, as it descends or turns; 2: the rush of air, which swells with every blade
// `fan`: the tail rotor in its duct. Its ten blades are spaced unevenly, which spreads its howl over many tones, one for each
// multiple of its 59.5 turns a second. `turbine`: 0: the whine of its compressor & gears, 1: the roar of its exhaust.
const ROTOR_TURNS = 6.5, ROTOR_BLADES = 3, FAN_TURNS = 59.5, FAN_BLADES = 10;

function mainRotorLoop(context, seconds) {
  const rate = context.sampleRate, length = Math.round(rate * seconds);
  const buffer = context.createBuffer(3, length, rate);
  const [beat, slap, wash] = [0, 1, 2].map((channel) => buffer.getChannelData(channel));
  const random = randomSequence(0x726f746f);
  const passes = Math.round(ROTOR_TURNS * ROTOR_BLADES * seconds), interval = length / passes;
  // No blade tracks quite like the others, and gusts change every pass
  const blades = Array.from({ length: ROTOR_BLADES }, () => 0.9 + random() * 0.2);
  const swell = new Float32Array(length);
  for (let pass = 0; pass < passes; pass++) {
    const blade = pass % ROTOR_BLADES, strength = blades[blade] * (0.93 + random() * 0.14);
    const start = Math.round((pass + (random() - 0.5) * 0.016) * interval);
    const put = (data, t0, duration, wave) => {
      const from = start + Math.round(t0 * rate);
      for (let i = 0; i < duration * rate; i++) data[(from + i + length) % length] += wave(i / rate) * strength;
    };
    // The pressure rises as a blade comes, drops as it passes overhead, and the air rings after it
    put(beat, -0.012, 0.075, (t) => {
      const x = (t - 0.012) / 0.0015;
      const pulse = -x * Math.exp(0.5 - x * x / 2);
      const ring = t > 0.012 ? (Math.sin(TAU * 92 * (t - 0.012)) * 0.6 + Math.sin(TAU * 171 * (t - 0.012)) * 0.35) * Math.exp(-(t - 0.012) / 0.012) : 0;
      return pulse + ring;
    });
    // Two or three eddies in quick succession, each a sharp crack
    const eddies = 2 + (random() > 0.5 ? 1 : 0);
    let at = 0.004;
    for (let k = 0; k < eddies; k++) {
      const crack = (k === 0 ? 1 : 0.3 + random() * 0.45) * (0.75 + random() * 0.5), width = 0.00042 + random() * 0.0004;
      put(slap, at, 0.012, (t) => {
        const x = (t - 0.003) / width;
        return crack * ((1 - x * x) * Math.exp(-x * x / 2) + (t > 0.003 ? Math.sin(TAU * 310 * (t - 0.003)) * Math.exp(-(t - 0.003) / 0.0026) * 0.35 : 0));
      });
      at += 0.0035 + random() * 0.005;
    }
    put(swell, -0.01, 0.05, (t) => Math.pow(Math.sin(Math.PI * Math.min(1, t / 0.05)), 2) * (0.85 + random() * 0.02));
  }
  const noise = Float32Array.from(wash, () => random() * 2 - 1);
  const low = lowpass(150, rate), high = lowpass(850, rate), top = lowpass(2600, rate);
  const gusts = wandering(random, length, Math.round(7 * seconds));
  for (let n = -4000; n < length; n++) {
    const i = (n + length) % length, white = noise[i];
    const air = top(high(white - low(white)));
    if (n >= 0) wash[n] = air * (0.16 + swell[n]) * (1 + gusts(n) * 0.18);
  }
  normalize(beat, 0.24, 0.92);
  normalize(slap, 0.12, 0.92);
  normalize(wash, 0.2, 0.92);
  return buffer;
}

function ductedFanLoop(context, seconds) {
  const rate = context.sampleRate, length = Math.round(rate * seconds);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x66656e65);
  const turn = length / (FAN_TURNS * seconds), turns = Math.round(FAN_TURNS * seconds);
  const spacing = Array.from({ length: FAN_BLADES }, (_, k) => k / FAN_BLADES + Math.sin(TAU * 2 * k / FAN_BLADES) * 0.021);
  const loads = spacing.map(() => 0.9 + random() * 0.2);
  const width = 0.00034 * rate, reach = Math.ceil(width * 4);
  for (let n = 0; n < turns; n++) {
    for (let k = 0; k < FAN_BLADES; k++) {
      const at = (n + spacing[k]) * turn, first = Math.floor(at) - reach;
      const strength = loads[k] * (0.94 + random() * 0.12);
      for (let i = 0; i <= reach * 2; i++) {
        const x = (first + i - at) / width;
        data[(first + i + length) % length] -= x * Math.exp(0.5 - x * x / 2) * strength;
      }
    }
  }
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const duct = resonator(1150, 900, rate), low = lowpass(420, rate), soft = lowpass(3400, rate);
  const surge = wandering(random, length, Math.round(5 * seconds));
  const tones = Float32Array.from(data);
  for (let n = -4000; n < length; n++) {
    const i = (n + length) % length;
    const hiss = noise[i] - low(noise[i]);
    const value = soft(tones[i] * (1 + surge(i) * 0.22) * 0.55 + duct(hiss) * 1.5 + hiss * 0.16);
    if (n >= 0) data[n] = value;
  }
  return normalizeLoop(buffer, 0.22, 0.9);
}

function turbineLoop(context, seconds) {
  const rate = context.sampleRate, length = Math.round(rate * seconds);
  const buffer = context.createBuffer(2, length, rate);
  const whine = buffer.getChannelData(0), roar = buffer.getChannelData(1);
  const random = randomSequence(0x74757262);
  const drift = wandering(random, length, Math.round(3 * seconds)), rough = wandering(random, length, Math.round(45 * seconds));
  // The gears' teeth meshing, the shaft of the gas generator and what is left of its compressor's scream
  const tones = [[866, 0.1], [1733, 0.16], [2140, 0.3], [2154, 0.2], [4280, 0.1], [5196, 0.13], [6930, 0.05]].map(([f, level]) =>
    [Math.round(f * seconds) / seconds, level, random() * TAU]);
  const noise = Float32Array.from(whine, () => random() * 2 - 1);
  const breath = resonator(3300, 1500, rate);
  const rumble = lowpass(110, rate), body = lowpass(420, rate), edge = lowpass(1100, rate), throat = resonator(235, 130, rate);
  for (let n = -4000; n < length; n++) {
    const i = (n + length) % length, t = i / rate, white = noise[i];
    let value = breath(white) * 0.5;
    for (const [f, level, phase] of tones) value += Math.sin(TAU * f * t + phase + drift(i) * f / 900) * level * (1 + rough(i) * 0.15);
    const exhaust = edge(body(white - rumble(white))) + throat(white) * 0.8;
    if (n < 0) continue;
    whine[n] = value;
    roar[n] = exhaust * (1 + rough(i) * 0.3);
  }
  normalize(whine, 0.2, 0.9);
  normalize(roar, 0.22, 0.9);
  return buffer;
}

export function helicopterBuffers(context) {
  return { rotor: mainRotorLoop(context, 2), fan: ductedFanLoop(context, 2), turbine: turbineLoop(context, 2) };
}


// A small, light metal part struck once. It has dozens of modes that are not in tune with each other and die within
// milliseconds, so it makes a tick with a color rather than a note. `ring` (s) is how long the lowest of them last.
export function struck(rate, random, low, high, ring, count = 48) {
  const data = new Float32Array(Math.ceil(rate * ring * 7));
  for (let mode = 0; mode < count; mode++) {
    const frequency = low * Math.pow(high / low, (mode + random()) / count);
    const decay = ring * Math.pow(low / frequency, 0.65) * (0.45 + random() * 1.1);
    const level = (random() * 2 - 1) * Math.pow(low / frequency, 0.15), phase = random() * TAU;
    const n = Math.min(data.length, Math.ceil(rate * decay * 7));
    for (let i = 0; i < n; i++) data[i] += Math.sin(TAU * frequency * i / rate + phase) * Math.exp(-i / rate / decay) * level;
  }
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    data[i] *= 1 - Math.exp(-i / rate / 0.00012);
    peak = Math.max(peak, Math.abs(data[i]));
  }
  for (let i = 0; i < data.length; i++) data[i] /= peak;
  return data;
}

function add(data, sound, position, level) {
  let index = ((Math.round(position) % data.length) + data.length) % data.length;
  for (let i = 0; i < sound.length; i++) {
    data[index] += sound[i] * level;
    if (++index === data.length) index = 0;
  }
}

// A bicycle's rear hub: while it freewheels, spring-loaded pawls scrape up each tooth of a ratchet and drop off it
export const HUB_TEETH = 24;

function freewheelLoop(context, clicksPerSecond) {
  const rate = context.sampleRate;
  const turns = Math.max(2, Math.round(2 * clicksPerSecond / HUB_TEETH)), teeth = turns * HUB_TEETH;
  const length = Math.round(teeth / clicksPerSecond * rate);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  // The same hub at every speed, no two of its teeth alike
  const wear = randomSequence(0x7061776c), random = randomSequence(0x636c6963);
  const drops = Array.from({ length: 12 }, () => struck(rate, wear, 1500, 9500, 0.0016));
  const spokes = Array.from({ length: 4 }, () => struck(rate, wear, 620, 3800, 0.007, 30));
  const pawls = Array.from({ length: HUB_TEETH }, () => ({
    late: (wear() - 0.5) * 0.09, level: 0.5 + wear() * 0.5, drop: Math.floor(wear() * drops.length), second: 0.0004 + wear() * 0.0021 }));
  for (let tooth = 0; tooth < teeth; tooth++) {
    const pawl = pawls[tooth % HUB_TEETH], level = pawl.level * (0.65 + random() * 0.35);
    const position = (tooth + 0.3 + pawl.late + (random() - 0.5) * 0.03) / teeth * length;
    add(data, drops[pawl.drop], position, level);
    // The hub's other pawls land a moment later, and the wheel answers quietly
    add(data, drops[(pawl.drop + 1 + Math.floor(random() * 11)) % drops.length], position + pawl.second * rate, level * (0.25 + random() * 0.4));
    add(data, spokes[tooth % spokes.length], position, level * 0.16);
  }
  const top = lowpass(6500, rate);
  for (let i = length - 200; i < length; i++) top(data[i]);
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(data[i] = top(data[i])));
  // Every click as loud, only a little less so when they run into a buzz
  const scale = 0.85 * Math.pow(12 / Math.max(12, clicksPerSecond), 0.3) / peak;
  for (let i = 0; i < length; i++) data[i] *= scale;
  return { rate: teeth * rate / length, buffer };
}

// Three turns of the cranks at one a second. An oiled chain mostly whirrs: its links settle onto the teeth with a
// tick each, too soft and uneven to count, tighter as each leg pushes.
function chainLoop(context) {
  const rate = context.sampleRate, turns = 3, teeth = 44 * turns, length = rate * turns;
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x63686169);
  const push = (turn) => 0.55 - Math.cos(turn * TAU * 2) * 0.33 + Math.sin(turn * TAU) * 0.09;
  const links = Array.from({ length: 24 }, () => struck(rate, random, 900, 6500, 0.0021, 36));
  const pick = () => links[Math.floor(random() * links.length)];
  for (let tooth = 0; tooth < teeth; tooth++) {
    const position = (tooth + 0.5 + (random() - 0.5) * 0.3) / teeth * length, level = push(tooth / 44) * (0.25 + random() ** 2 * 0.75);
    add(data, pick(), position, level); // onto the chainring
    // and, a fraction of a link apart, over the sprocket and the two pulleys behind it
    for (let wheel = 0; wheel < 3; wheel++) add(data, pick(), position + (0.2 + wheel * 0.27 + random() * 0.12) / teeth * length, 0.1 + random() * 0.22);
  }
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const low = lowpass(1100, rate), high = lowpass(3600, rate), uneven = wandering(random, length, 150);
  for (let n = -2000; n < length; n++) {
    const i = (n + length) % length, whirr = high(noise[i] - low(noise[i]));
    if (n >= 0) data[n] += whirr * push(n / rate) * (0.32 + uneven(n) * 0.2);
  }
  return normalizeLoop(buffer, 0.15, 0.92);
}

// Narrow tires on asphalt, heard through the frame as much as the air: a dull rumble that never holds still, a thin
// hiss, and grit that cracks under the rubber
function bicycleTireLoop(context) {
  const rate = context.sampleRate, length = Math.round(rate * 6.1);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x74697265);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const floor = lowpass(70, rate), a = lowpass(240, rate), a2 = lowpass(420, rate), b = lowpass(1300, rate), c = lowpass(2600, rate), d = lowpass(6000, rate);
  const patches = wandering(random, length, 13), stones = wandering(random, length, 150), bumps = wandering(random, length, 60);
  for (let n = -4000; n < length; n++) {
    const i = (n + length) % length, white = noise[i];
    const rumble = a2(a(white - floor(white))), body = b(white) - rumble * 0.6, hiss = d(white - c(white));
    if (n >= 0) data[n] = (rumble * 1.7 * (1 + bumps(n) * 0.6) + body * 0.42 * (1 + stones(n) * 0.35) + hiss * 0.055) * (1 + patches(n) * 0.28);
  }
  for (let grit = 0; grit < 85; grit++) {
    add(data, struck(rate, random, 1300 + random() * 1500, 8000, 0.0006 + random() * 0.0012, 20), random() * length, 0.05 + random() ** 4 * 0.4);
  }
  return normalizeLoop(buffer, 0.15, 0.92);
}

// What is loose on a bicycle: fenders, cables and the chain tap against the frame as the road shakes it
function rattleLoop(context) {
  const rate = context.sampleRate, length = Math.round(rate * 7.3);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x72617474);
  const parts = [
    ...Array.from({ length: 5 }, () => struck(rate, random, 380, 3200, 0.009, 34)), // fender
    ...Array.from({ length: 5 }, () => struck(rate, random, 1100, 6000, 0.003, 34)) // chain & cables
  ];
  for (let shake = 0; shake < 26; shake++) {
    let position = random() * length;
    const strength = 0.12 + random() ** 3 * 0.88, kind = random() < 0.4 ? 0 : 5;
    // Each time it bounces a few times, closer and weaker
    for (let bounce = 0, gap = 0.02 + random() * 0.035; bounce < 2 + random() * 4; bounce++, gap *= 0.6 + random() * 0.3) {
      add(data, parts[kind + Math.floor(random() * 5)], position, strength * Math.pow(0.6, bounce));
      position += gap * rate;
    }
  }
  return normalizeLoop(buffer, 0.1, 0.92);
}

// Rubber pads dragged along an aluminium rim: dry and airy, never quite even as the rim is not quite true
function brakePadLoop(context) {
  const rate = context.sampleRate, length = Math.round(rate * 3.3);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x72756262);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const low = lowpass(900, rate), low2 = lowpass(700, rate), high = lowpass(4200, rate), high2 = lowpass(7000, rate), rim = resonator(1150, 900, rate);
  const wobble = wandering(random, length, 16), grain = wandering(random, length, 700);
  for (let n = -2000; n < length; n++) {
    const i = (n + length) % length, x = noise[i] - low(noise[i]);
    const rub = high2(high(x - low2(x))) + rim(noise[i]) * 0.5;
    if (n >= 0) data[n] = rub * (1 + wobble(n) * 0.35) * (1 + grain(n) * 0.5);
  }
  return normalizeLoop(buffer, 0.15, 0.92);
}

// The locked rear tire: too narrow and lightly loaded to sing like a car's, it stutters over the asphalt, tearing at it
function bicycleSkidLoop(context) {
  const rate = context.sampleRate, length = Math.round(rate * 2.9);
  const buffer = context.createBuffer(1, length, rate), data = buffer.getChannelData(0);
  const random = randomSequence(0x736b6964);
  const noise = Float32Array.from(data, () => random() * 2 - 1);
  const low = lowpass(230, rate), high = lowpass(1900, rate), high2 = lowpass(3800, rate), carcass = resonator(410, 260, rate), tread = resonator(930, 520, rate);
  const stutter = wandering(random, length, Math.round(75 * 2.9)), hops = wandering(random, length, Math.round(17 * 2.9)), tearing = wandering(random, length, 2600);
  for (let n = -3000; n < length; n++) {
    const i = (n + length) % length, white = noise[i];
    const grip = Math.max(0.2, 0.62 + stutter(i) * 0.5 + hops(i) * 0.2);
    const torn = white * grip * (0.6 + 0.8 * Math.max(0, tearing(i)));
    const value = high2(high(torn - low(torn))) + carcass(torn) * 1.1 + tread(torn) * 0.9;
    if (n >= 0) data[n] = Math.tanh(value * 1.6);
  }
  return normalizeLoop(buffer, 0.2, 0.92);
}

export function bicycleBuffers(context) {
  return {
    freewheel: [14, 22, 35, 55, 87, 138, 215].map((clicks) => freewheelLoop(context, clicks)),
    chain: chainLoop(context),
    tires: bicycleTireLoop(context),
    rattle: rattleLoop(context),
    pads: brakePadLoop(context),
    skid: bicycleSkidLoop(context)
  };
}
