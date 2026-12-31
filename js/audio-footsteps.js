// The sounds of someone on foot: shoes on concrete, asphalt & grass, clothes, and breath.

const TAU = Math.PI * 2;
const rise = (t, from, to) => { const x = Math.max(0, Math.min(1, (t - from) / (to - from))); return x * x * (3 - 2 * x); };

// What a rubber sole does on each ground: how much of the blow is a thump, a knock & a slap, then the scrape of its tread and
// the loose grains under it, and how long & bright those are
const GROUNDS = {
  concrete: { thump: 1, knock: 0.8, slap: 0.42, scrape: 0.13, grains: 16, grain: 0.2, tail: 0.05, bright: 1 },
  asphalt: { thump: 1, knock: 0.55, slap: 0.3, scrape: 0.2, grains: 34, grain: 0.26, tail: 0.075, bright: 0.72 },
  grass: { thump: 1.15, knock: 0.12, slap: 0.04, scrape: 0.36, grains: 26, grain: 0.12, tail: 0.11, bright: 0.5 }
};
const VARIANTS = 5;

// One step. Walking, the heel lands, the sole rolls down and the ball of the foot follows; running, it all lands at once, harder
function footstep(ctx, makeBuffer, random, ground, running) {
  const g = GROUNDS[ground], rate = ctx.sampleRate;
  const between = (a, b) => a + random() * (b - a);
  const roll = running ? between(0.012, 0.022) : between(0.085, 0.125);
  const contacts = running
    ? [{ at: 0.001, level: 0.6 }, { at: roll, level: 1 }]
    : [{ at: 0.001, level: 1 }, { at: roll, level: between(0.42, 0.62) }];
  // The shoe, foot & ground give at a few low, heavily damped notes, never quite the same
  const modes = [[between(82, 108), 0.02, g.thump * 0.5], [between(165, 230), 0.018, g.thump], [between(340, 470), 0.012, 0.4 + g.knock], [between(720, 1050), 0.0075, g.knock]];
  if (running) for (const mode of modes) mode[1] *= 1.25;
  const grains = Array.from({ length: Math.round(g.grains * (running ? 1.3 : 1)) }, () => ({
    at: contacts[random() < 0.45 ? 0 : 1].at + between(0, 1) ** 1.8 * (running ? 0.1 : 0.13),
    decay: between(0.0004, 0.0016), level: random() ** 2 * g.grain
  })).sort((a, b) => a.at - b.at);
  const low = 1 - Math.exp(-TAU * 420 / rate), high = 1 - Math.exp(-TAU * 2600 * g.bright / rate);
  const drag = 1 - Math.exp(-TAU * 800 / rate), fine = 1 - Math.exp(-TAU * 5200 * g.bright / rate);
  let a = 0, b = 0, c = 0, d = 0, e = 0, crackle = 0, next = 0, fall = 0;
  return makeBuffer(ctx, running ? 0.26 : 0.32, (t) => {
    const noise = random() * 2 - 1;
    a += (noise - a) * low;
    b += (noise - b) * high;
    c += (noise - c) * drag;
    d += (noise - d) * fine;
    e += (d - e) * fine;
    let out = 0;
    for (const contact of contacts) {
      const local = t - contact.at;
      if (local < 0) continue;
      for (const [frequency, decay, level] of modes) {
        if (local < decay * 9) out += Math.sin(TAU * frequency * local) * Math.exp(-local / decay) * level * contact.level * 0.5;
      }
      out += (b - a) * (1 - Math.exp(-local * 2600)) * Math.exp(-local / (running ? 0.011 : 0.007)) * g.slap * contact.level * 1.6;
    }
    // The tread scrapes as the sole rolls down, and again as the foot twists off
    const scrape = rise(t, 0.004, roll) * Math.exp(-Math.max(0, t - roll) / g.tail);
    out += (b - c) * scrape * g.scrape * (running ? 1.25 : 1);
    while (next < grains.length && grains[next].at <= t) { crackle += grains[next].level; fall = Math.exp(-1 / (rate * grains[next].decay)); next++; }
    crackle *= fall;
    return out + (e - c) * crackle;
  }, 0.6);
}

// Sleeve & trouser leg rubbing past
function swish(ctx, makeBuffer, random) {
  const low = 1 - Math.exp(-TAU * 700 / ctx.sampleRate), high = 1 - Math.exp(-TAU * 2300 / ctx.sampleRate);
  const length = 0.15 + random() * 0.05, peak = 0.35 + random() * 0.2;
  let a = 0, b = 0, c = 0, rough = 0;
  return makeBuffer(ctx, length, (t) => {
    const noise = random() * 2 - 1, x = t / length;
    a += (noise - a) * low;
    b += (noise - b) * high;
    c += (b - c) * high;
    rough += (random() - rough) * 0.02;
    return (c - a) * Math.sin(Math.PI * x ** (Math.log(0.5) / Math.log(peak))) ** 2 * (0.5 + rough);
  }, 0.5);
}

// Air through an open mouth: noise in the throat's resonances, higher breathing in
function breath(ctx, makeBuffer, random, inhale) {
  const rate = ctx.sampleRate, length = inhale ? 0.5 : 0.62, shift = 0.95 + random() * 0.1;
  const formants = (inhale ? [[1150, 420, 0.7], [2250, 600, 1], [3900, 1100, 0.45]] : [[620, 260, 1], [1350, 380, 0.8], [2700, 800, 0.4]])
    .map(([frequency, width, level]) => {
      const radius = Math.exp(-Math.PI * width / rate);
      return { a: 2 * radius * Math.cos(TAU * frequency * shift / rate), b: radius * radius, level: level * (1 - radius), y1: 0, y2: 0 };
    });
  const attack = inhale ? 0.24 : 0.07;
  return makeBuffer(ctx, length, (t) => {
    const noise = random() * 2 - 1;
    let out = 0;
    for (const f of formants) {
      const y = noise + f.a * f.y1 - f.b * f.y2;
      f.y2 = f.y1;
      f.y1 = y;
      out += y * f.level;
    }
    return out * rise(t, 0, attack) * (1 - rise(t, inhale ? 0.34 : 0.12, length));
  }, 0.5);
}

function createFootResources(ctx, makeBuffer, randomSource) {
  let seed = 1200;
  const several = (make) => Array.from({ length: VARIANTS }, () => make(randomSource(seed++)));
  return {
    steps: Object.fromEntries(Object.keys(GROUNDS).map((ground) => [ground, {
      walk: several((random) => footstep(ctx, makeBuffer, random, ground, false)),
      run: several((random) => footstep(ctx, makeBuffer, random, ground, true))
    }])),
    swishes: several((random) => swish(ctx, makeBuffer, random)),
    breaths: [true, false].map((inhale) => several((random) => breath(ctx, makeBuffer, random, inhale)))
  };
}

export { createFootResources };
