import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventResources } from '../js/audio-events.js';
import { engineBanks, tireBuffers, sirenBuffers, bicycleBuffers, helicopterBuffers } from '../js/audio-vehicles.js';

const rate = 44100;
const context = {
  sampleRate: rate,
  createBuffer(count, length) {
    const channels = Array.from({ length: count }, () => new Float32Array(length));
    return { length, channels, getChannelData: (i) => channels[i] };
  }
};

// Strength of one frequency in part of a sound
function tone(data, frequency, from = 0, to = data.length) {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i - from) / (to - from));
    re += data[i] * window * Math.cos(2 * Math.PI * frequency * i / rate);
    im += data[i] * window * Math.sin(2 * Math.PI * frequency * i / rate);
  }
  return Math.hypot(re, im) / (to - from);
}

function pitch(data, from, to, low, high) {
  let best = 0, strongest = 0;
  for (let f = low; f <= high; f += 10) {
    const level = tone(data, f, from, to);
    if (level > strongest) { strongest = level; best = f; }
  }
  return best;
}

function assertLoop(data, name) {
  let peak = 0, step = 0;
  for (let i = 0; i < data.length; i++) {
    assert.ok(Number.isFinite(data[i]), `${name} is finite`);
    peak = Math.max(peak, Math.abs(data[i]));
    if (i) step = Math.max(step, Math.abs(data[i] - data[i - 1]));
  }
  assert.ok(peak > 0.2 && peak <= 0.95, `${name} peaks at ${peak}`);
  assert.ok(Math.abs(data[0] - data[data.length - 1]) <= step, `${name} loops without a click`);
}

test('engine loops hold whole cycles, so that they blend in step, and fire at their speed', () => {
  for (const { rpm, buffer } of engineBanks(context, 'v8', [650, 2200, 5200], 0.6, 1)) {
    const cycles = buffer.length / (120 * rate / rpm);
    assert.ok(Math.abs(cycles - Math.round(cycles)) < 1e-6);
    buffer.channels.forEach((data, i) => assertLoop(data, `${rpm} rpm ${i}`));
    // Eight cylinders fire four times a revolution
    const firing = tone(buffer.channels[0], rpm / 15);
    assert.ok(firing > 3 * tone(buffer.channels[0], rpm / 15 * 1.07), `${rpm} rpm fires`);
  }
});

test('tires and sirens loop without a click', () => {
  for (const [name, buffer] of Object.entries({ ...tireBuffers(context), ...sirenBuffers(context) })) assertLoop(buffer.channels[0], name);
});

test('the freewheel clicks at each speed in the same tone, and loops without a click of its own', () => {
  const { freewheel, ...loops } = bicycleBuffers(context);
  for (const [name, buffer] of Object.entries(loops)) assertLoop(buffer.channels[0], name);
  for (const { rate: clicks, buffer } of freewheel) {
    const data = buffer.channels[0];
    assertLoop(data, `${clicks} clicks a second`);
    const teeth = data.length / rate * clicks;
    assert.ok(Math.abs(teeth / 24 - Math.round(teeth / 24)) < 1e-6, 'whole turns of the hub, so that neighbours blend in step');
  }
});

test('the siren wails up and down between 690 and 1720 Hz every five seconds', () => {
  const data = sirenBuffers(context).wail.channels[0];
  assert.equal(data.length, 5 * rate);
  const at = (t) => pitch(data, Math.round((t - 0.03) * rate), Math.round((t + 0.03) * rate), 500, 2000);
  assert.ok(Math.abs(at(0.04) - 710) < 60);
  assert.ok(Math.abs(at(2.08) - 1700) < 60);
  assert.ok(at(1) > at(0.3) && at(4.5) < at(3));
});

test('the helicopter\'s rotors loop without a click at the speeds they turn', () => {
  const { rotor, fan, turbine } = helicopterBuffers(context);
  for (const [name, buffer] of Object.entries({ rotor, fan, turbine })) buffer.channels.forEach((data, i) => assertLoop(data, `${name} ${i}`));
  // Three blades at 6.5 turns a second: energy at multiples of 19.5 Hz, not between them
  const beat = rotor.channels[0];
  assert.ok(tone(beat, 97.5) > 4 * tone(beat, 104));
  // Ten blades at 59.5 turns a second, spaced unevenly: 595 Hz & the turns' multiples around it
  assert.ok(tone(fan.channels[0], 595) > 4 * tone(fan.channels[0], 565));
  assert.ok(tone(fan.channels[0], 714) > 4 * tone(fan.channels[0], 740));
});

test('steps differ by what is underfoot, and are thuds rather than hiss', () => {
  const { steps } = createEventResources(context, {});
  const level = (data, low, high) => { let sum = 0; for (let f = low; f < high; f *= 1.07) sum += tone(data, f) ** 2; return sum; };
  const knock = {};
  for (const ground of ['concrete', 'asphalt', 'grass']) {
    for (const pace of ['walk', 'run']) {
      for (const buffer of steps[ground][pace]) {
        const data = buffer.getChannelData(0);
        assert.ok(data.every(Number.isFinite), `${ground} ${pace} is finite`);
        assert.ok(level(data, 80, 1000) > 4 * level(data, 5000, 16000), `${ground} ${pace} has a body`);
      }
    }
    const data = steps[ground].walk[0].getChannelData(0);
    knock[ground] = level(data, 600, 1200) / level(data, 80, 300);
  }
  assert.ok(knock.grass < knock.asphalt && knock.asphalt < knock.concrete, 'grass is dull, concrete hard');
});
