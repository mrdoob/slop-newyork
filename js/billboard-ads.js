import * as THREE from 'three/webgpu';
import {
  Fn, float, vec2, vec3, vec4, uniform, uv, texture, positionGeometry, color, mix, step, smoothstep, clamp, min, max, abs, sign, floor, fract, mod,
  sin, cos, atan, asin, sqrt, pow, exp, log2, dot, length, normalize, fwidth
} from 'three/tsl';

// The spots that the city's advertising screens play (billboards.js): short motion graphics for made-up brands, drawn by
// one small shader each. Their lettering comes from a single texture, drawn on a canvas when the city is built.
//
// A spot is a function of
//   p       the place on the screen: x to the right, y up, (0, 0) in the centre and 1 from bottom to top
//   aspect  the screen's width over its height (0.5 to 2), so x goes from -aspect / 2 to aspect / 2
//   t       seconds since the spot began
//   seed    0 to 1, different each time that it plays
// and returns the linear colour there. They lay themselves out for wide and tall screens: `wide` is 1 on the former.

const SPOT_SECONDS = 9;

// ---- Lettering ------------------------------------------------------------------------------------------------------

const SHEET = 2048;
const SANS = '"Helvetica Neue", Helvetica, Inter, Arial, sans-serif';
const SERIF = 'Didot, "Bodoni MT", "Playfair Display", Georgia, serif';
const SCRIPT = '"Snell Roundhand", "Brush Script MT", "Segoe Script", Georgia, serif';
const HEAVY = 'Impact, "Arial Black", Inter, "Helvetica Neue", Arial, sans-serif';

// name: [text, font (without its size), height of the row in px, letter spacing in em]
const LETTERING = {
  cola: ['Gotham Cola', `italic 700 # ${SCRIPT}`, 220, 0],
  colaLine: ['Taste the skyline', `italic 500 # ${SERIF}`, 88, 0],
  watch: ['CHRONO GENÈVE', `400 # ${SERIF}`, 130, 0.12],
  watchLine: ['MANUFACTURE  ·  SINCE 1884', `500 # ${SANS}`, 60, 0.22],
  perfume: ['Soirée', `italic 400 # ${SERIF}`, 240, 0],
  perfumeLine: ['THE NEW FRAGRANCE', `400 # ${SANS}`, 60, 0.36],
  gilded: ['THE GILDED', `700 # ${SERIF}`, 170, 0.04],
  hour: ['HOUR', `700 # ${SERIF}`, 240, 0.1],
  musicalLine: ['A NEW MUSICAL  ·  NOW ON BROADWAY', `600 # ${SANS}`, 64, 0.1],
  airline: ['aero north', `700 # ${SANS}`, 190, -0.03],
  airlineLine: ['New York to everywhere.', `500 # ${SANS}`, 92, 0],
  phone: ['orbit 12', `600 # ${SANS}`, 190, -0.03],
  phoneLine: ['See everything.', `500 # ${SANS}`, 92, 0],
  phoneClock: ['10:08', `600 # ${SANS}`, 130, 0],
  move: ['MOVE LOUDER', `900 # ${HEAVY}`, 220, -0.01],
  moveBrand: ['NORTH & CO', `800 # ${SANS}`, 120, 0.02],
  index: ['HUDSON 500', `700 # ${SANS}`, 110, 0.02],
  quote0: ['7,482.16  +1.24%', `600 # ${SANS}`, 130, 0],
  quote1: ['7,484.03  +1.27%', `600 # ${SANS}`, 130, 0],
  quote2: ['7,481.57  +1.23%', `600 # ${SANS}`, 130, 0],
  series: ['NIGHTFALL', `800 # ${SANS}`, 190, 0.26],
  seriesLine: ['NEW SEASON  ·  FRIDAY', `600 # ${SANS}`, 72, 0.2],
  candy: ['popz!', `900 # ${HEAVY}`, 260, -0.02],
  candyLine: ['Life is short. Eat the red one.', `700 # ${SANS}`, 84, 0]
};

let _sheet = null;
/** White letters on black, one lockup after another in rows, and where each of them is */
function letteringSheet() {
  if (_sheet) return _sheet;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SHEET;
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, SHEET, SHEET);
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  const PAD = 8;
  const places = {};
  let x = 0, y = 0, rowHeight = 0;
  for (const [name, [text, font, height, spacing]] of Object.entries(LETTERING).sort((a, b) => b[1][2] - a[1][2])) {
    let size = height * 0.74;
    const measure = () => {
      ctx.font = font.replace('#', `${size}px`);
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${spacing * size}px`;
      return Math.ceil(ctx.measureText(text).width + size * 0.3); // slanted letters reach past their width
    };
    let width = measure();
    if (width > SHEET - 2 * PAD) {
      size *= (SHEET - 2 * PAD) / width;
      width = measure();
    }
    if (x + width + 2 * PAD > SHEET) {
      x = 0;
      y += rowHeight;
      rowHeight = 0;
    }
    ctx.fillText(text, x + PAD + size * 0.12, y + PAD + height * 0.52);
    places[name] = { x: x + PAD, y: y + PAD, width, height };
    x += width + 2 * PAD;
    rowHeight = Math.max(rowHeight, height + 2 * PAD);
  }
  if (y + rowHeight > SHEET) console.warn(`[billboards] the lettering needs ${y + rowHeight} px of ${SHEET}`);
  const map = new THREE.CanvasTexture(canvas);
  map.anisotropy = 4;
  return (_sheet = { map, places });
}

/**
 * How much of `p` a lockup covers, centred on `center`, as large as fits in `maxWidth` x `maxHeight`. `pixel`: the size of a
 * pixel in `p`, for a `p` that jumps
 */
function letters(name, p, center, maxWidth, maxHeight, pixel = null) {
  const { map, places } = letteringSheet();
  const { x, y, width, height } = places[name];
  const h = min(float(maxHeight), float(maxWidth).mul(height / width)).toConst();
  const q = p.sub(center).div(vec2(h.mul(width / height), h)).add(0.5).toConst();
  const inside = step(abs(q.x.sub(0.5)), 0.5).mul(step(abs(q.y.sub(0.5)), 0.5));
  const at = vec2(q.x.mul(width).add(x), q.y.oneMinus().mul(height).add(y)).div(SHEET);
  const sampled = texture(map, vec2(at.x, at.y.oneMinus()));
  return (pixel ? sampled.level(log2(pixel.div(h).mul(height)).max(0)) : sampled).r.mul(inside);
}

// ---- Helpers --------------------------------------------------------------------------------------------------------

const TAU = Math.PI * 2;
const hash = (n) => fract(sin(n).mul(43758.5453));
const hash2 = (p) => hash(dot(p, vec2(12.9898, 78.233)));
const turn = (p, a) => vec2(p.x.mul(cos(a)).sub(p.y.mul(sin(a))), p.x.mul(sin(a)).add(p.y.mul(cos(a))));
const saturate = (x) => clamp(x, 0, 1);
const easeOut = (x) => pow(saturate(x).oneMinus(), 3).oneMinus();
/** 0 to 1 while t goes from `from` to `from + seconds` */
const enter = (t, from, seconds) => easeOut(t.sub(from).div(seconds));
/** 1 inside a shape whose distance is `d`, over about a pixel of the picture */
const PIXEL = 1 / 512;
const fill = (d, soft = PIXEL) => smoothstep(soft, -soft, d);
const boxDistance = (p, half, radius = 0) => {
  const q = abs(p).sub(half).add(radius);
  return length(max(q, 0)).add(min(max(q.x, q.y), 0)).sub(radius);
};
const segment = (p, a, b) => {
  const pa = p.sub(a), ba = b.sub(a);
  return length(pa.sub(ba.mul(saturate(dot(pa, ba).div(dot(ba, ba))))));
};
const smoothNoise = Fn(([p]) => {
  const i = floor(p).toConst(), f = fract(p).toConst();
  const u = f.mul(f).mul(f.mul(-2).add(3)).toConst();
  return mix(mix(hash2(i), hash2(i.add(vec2(1, 0))), u.x), mix(hash2(i.add(vec2(0, 1))), hash2(i.add(1)), u.x), u.y);
}).setLayout({ name: 'spotNoise', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });
const fbm = (p, octaves = 4) => {
  let sum = float(0), q = p, gain = 0.5;
  for (let i = 0; i < octaves; i++, gain *= 0.5) {
    sum = sum.add(smoothNoise(q).mul(gain));
    q = turn(q, float(0.6)).mul(2.03).add(17.3);
  }
  return sum;
};
/** One of a few colours, by a whole number */
const pick = (index, colors) => colors.slice(1).reduce((c, hex, i) => mix(c, color(hex), step(i + 0.5, index)), color(colors[0]));

// ---- Spots ----------------------------------------------------------------------------------------------------------

/** A cold bottle turning in front of rising bubbles */
function cola({ p, aspect, t, wide }) {
  const col = mix(color(0xe3101f), color(0x5e0009), smoothstep(0.1, 1.05, length(p.sub(vec2(aspect.mul(-0.2).mul(wide), 0))))).toVar();
  // Bubbles in two sizes, rising
  for (const [size, speed, light] of [[7, 0.09, 0.1], [13, 0.15, 0.07]]) {
    const q = vec2(p.x, p.y.sub(t.mul(speed))).mul(size).toConst();
    const cell = floor(q).toConst();
    const r = hash2(cell.add(size)).mul(0.26).add(0.08).toConst();
    const wobble = sin(t.mul(2).add(hash2(cell).mul(TAU))).mul(0.08);
    const d = fract(q).sub(0.5).sub(vec2(hash2(cell.add(3.1)).sub(0.5).mul(0.35).add(wobble), 0)).toConst();
    const rim = smoothstep(r.mul(0.55), r, length(d)).mul(fill(length(d).sub(r), size * PIXEL));
    const glint = smoothstep(r.mul(0.35), 0, length(d.sub(vec2(r.mul(-0.4), r.mul(0.4)))));
    col.addAssign(vec3(1, 0.6, 0.5).mul(rim.mul(light * 1.3).add(glint.mul(light * 5))));
  }

  const scale = mix(0.72, 1.0, wide);
  const middle = vec2(aspect.mul(-0.26).mul(wide), mix(float(-0.1), float(-0.01), wide));
  const b = turn(p.sub(middle), sin(t.mul(0.7)).mul(0.03).add(-0.07)).div(scale).toVar();
  b.y.addAssign(enter(t, 0, 0.9).oneMinus().mul(1.2));
  const y = b.y.toConst();
  // Its outline: neck, shoulder, a waist & the foot
  const r = mix(float(0.043), float(0.132), smoothstep(0.33, 0.06, y))
    .sub(exp(pow(y.add(0.17).div(0.075), 2).negate()).mul(0.018))
    .sub(smoothstep(-0.42, -0.47, y).mul(0.02)).toConst();
  const s = b.x.div(r).clamp(-1, 1).toConst();
  const round = sqrt(max(s.mul(s).oneMinus(), 0)).toConst();
  const angle = asin(s).toConst();
  const body = fill(abs(b.x).sub(r)).mul(fill(abs(y.add(0.01)).sub(0.46))).toConst();
  const filled = smoothstep(0.24, 0.235, y.add(sin(b.x.mul(60).add(t.mul(3))).mul(0.002)));
  // Cola lets the red behind it through at its thin edges
  const drink = mix(color(0x9a1a05), color(0x140302), smoothstep(0.25, 0.9, round));
  const glass = mix(col.mul(0.75).add(vec3(0.05)), drink, filled).toVar();
  // Beads of water, on a grid wrapped around it
  const beads = vec2(angle.mul(0.13).add(0.4), y).mul(46).toConst();
  const bead = floor(beads).toConst();
  const beadAt = fract(beads).sub(0.5).sub(vec2(hash2(bead).sub(0.5), hash2(bead.add(7.7)).sub(0.5)).mul(0.4)).toConst();
  const beadSize = hash2(bead.add(1.3)).mul(0.36).toConst();
  const wet = smoothstep(beadSize, beadSize.mul(0.6), length(beadAt)).mul(step(0.12, beadSize)).toConst();
  glass.addAssign(wet.mul(smoothstep(-0.1, 0.3, dot(beadAt, vec2(0.6, -0.8))).mul(0.35).add(0.03)));
  // Two strips of studio light
  glass.addAssign(vec3(1, 0.95, 0.9).mul(smoothstep(0.1, 0, abs(s.add(0.62))).mul(0.55).add(smoothstep(0.05, 0, abs(s.sub(0.78))).mul(0.8))));
  // The label goes round with the bottle
  const label = fill(abs(y.add(0.04)).sub(0.085)).toConst();
  const across = angle.div(Math.PI).add(0.5).add(sin(t.mul(0.5)).mul(0.18)).toConst();
  const wave = sin(across.mul(9).add(1)).mul(0.012).add(-0.095);
  const paper = mix(color(0xc4061a), vec3(0.95), fill(abs(y.sub(wave)).sub(0.01))).toVar();
  paper.assign(mix(paper, vec3(0.97), letters('cola', vec2(across.sub(0.5).mul(0.5), y), vec2(0, -0.02), 0.32, 0.09)));
  paper.mulAssign(round.mul(0.75).add(0.3));
  paper.addAssign(smoothstep(0.12, 0, abs(s.add(0.62))).mul(0.25));
  glass.assign(mix(glass, paper, label));
  // Crown cap
  const cap = fill(abs(y.sub(0.435)).sub(0.022));
  glass.assign(mix(glass, mix(color(0x8c0a14), color(0xff5a5a), pow(round, 2).mul(sin(angle.mul(18)).mul(0.25).add(0.75))), cap));
  col.assign(mix(col, glass, body));

  const inn = enter(t, 0.7, 0.8).toConst();
  const right = aspect.mul(0.2), slide = inn.oneMinus().mul(0.2);
  const name = letters('cola', p, vec2(right.mul(wide), mix(float(0.36), float(0.06), wide).sub(slide)), mix(aspect.mul(0.9), aspect.mul(0.52), wide), 0.3);
  const line = letters('colaLine', p, vec2(right.mul(wide), mix(float(0.265), float(-0.13), wide).sub(slide)), mix(aspect.mul(0.7), aspect.mul(0.42), wide), 0.1);
  return mix(col, vec3(1, 0.97, 0.92), max(name, line).mul(inn));
}

/** The dial of a watch, close up, under a light that moves across it */
function watch({ p, aspect, t, seed, wide }) {
  const base = pick(floor(seed.mul(3)), [0x0b2c5e, 0x0c3b2a, 0x3d0a16]).toConst();
  const radius = mix(aspect.mul(0.4), min(aspect.mul(0.36), 0.62), wide).toConst();
  const center = vec2(aspect.mul(-0.32).mul(wide), mix(float(-0.13), float(-0.08), wide));
  const q = turn(p.sub(center), t.mul(0.012).sub(0.06)).div(radius).toConst(); // the dial's edge is at 1
  const d = length(q).toConst();
  const a = atan(q.x, q.y).toConst(); // clockwise from 12
  const light = t.mul(0.55).add(0.6).toConst();
  const gold = (shade) => mix(color(0x5a3a12), color(0xffe2a0), saturate(shade));

  // Sunburst: brushed from the centre, so it shines in two fans that turn with the light
  const brushed = hash(floor(a.mul(160))).mul(0.12).add(0.94);
  const fans = pow(abs(cos(a.sub(light))), 7);
  const dial = base.mul(fans.mul(3.4).add(0.32)).mul(brushed).mul(smoothstep(1.25, 0.3, d).mul(0.6).add(0.5)).toVar();
  const part = 1 / 300;
  // Minute track & the hours, each with one side in the light and one in the shade
  const minute = mod(a.add(TAU / 120), TAU / 60).sub(TAU / 120).mul(d).toConst();
  dial.assign(mix(dial, vec3(0.8), fill(abs(minute).sub(0.0035), part).mul(fill(abs(d.sub(0.94)).sub(0.022), part))));
  const sector = floor(a.add(TAU / 24).div(TAU / 12)).toConst();
  const from = a.sub(sector.mul(TAU / 12)).toConst();
  const hour = vec2(sin(from), cos(from)).mul(d).toConst();
  const quarter = step(abs(sin(sector.mul(TAU / 6))), 0.1);
  const baton = vec2(mix(float(0.017), float(0.028), quarter), 0.095);
  dial.mulAssign(fill(boxDistance(hour.sub(vec2(0.012, 0.788)), baton), 0.02).mul(0.6).oneMinus());
  const facet = sign(hour.x).mul(sin(sector.mul(TAU / 12).add(light))).mul(0.4).add(0.55);
  dial.assign(mix(dial, gold(facet), fill(boxDistance(hour.sub(vec2(0, 0.8)), baton), part)));
  // Hands at 10:08, as in every such picture, and the second hand in eight steps a second
  const hand = (angle, reach, width) => {
    const along = vec2(sin(angle), cos(angle));
    const side = q.x.mul(along.y).sub(q.y.mul(along.x)).toConst(), up = dot(q, along).toConst();
    const wide = mix(float(width), float(width * 0.35), saturate(up.div(reach)));
    const shape = (offset) => fill(max(abs(side.add(offset)).sub(wide), max(up.sub(reach), up.negate().sub(0.16))), offset ? 0.025 : part);
    dial.mulAssign(shape(0.018).mul(0.55).oneMinus());
    dial.assign(mix(dial, gold(step(0, side).mul(0.5).add(0.3).add(pow(abs(sin(angle.sub(light))), 4).mul(0.4))), shape(0)));
  };
  hand(float(TAU * 10.133 / 12), 0.52, 0.036);
  hand(float(TAU * 8 / 60), 0.8, 0.028);
  hand(floor(t.mul(8)).div(8).mul(TAU / 60).add(3.4), 0.9, 0.009);
  dial.assign(mix(dial, gold(float(0.7)), fill(d.sub(0.045), part)));
  dial.assign(mix(dial, vec3(0.9, 0.85, 0.7), letters('watch', q, vec2(0, 0.36), 0.52, 0.09)));
  // Bezel: polished gold that mirrors the light round it
  const bevel = d.sub(1.09).div(0.09).toConst();
  const shine = pow(abs(cos(a.sub(light.mul(1.4)).mul(1.5).add(bevel.mul(0.7)))), 5);
  const rim = gold(shine.mul(0.9).add(bevel.mul(sin(a.add(0.7))).mul(0.25)).add(0.22));
  const col = mix(color(0x030406), base.mul(0.35), smoothstep(1.3, 0.2, length(p.sub(vec2(aspect.mul(0.3), 0.2))))).toVar();
  col.assign(mix(col, rim, fill(d.sub(1.18), part)));
  col.assign(mix(col, dial, fill(d.sub(1), part)));

  const inn = enter(t, 0.8, 1.5).toConst();
  const x = aspect.mul(0.29).mul(wide);
  const width = mix(aspect.mul(0.86), aspect.mul(0.36), wide);
  const name = letters('watch', p, vec2(x, mix(float(0.4), float(0.05), wide)), width, 0.15);
  const line = letters('watchLine', p, vec2(x, mix(float(0.335), float(-0.06), wide)), width.mul(0.8), 0.06);
  return mix(col, vec3(0.95, 0.82, 0.55), max(name, line.mul(0.8)).mul(inn));
}

/** Silk that folds & flows */
function perfume({ p, aspect, t, seed, wide }) {
  const dye = pick(floor(seed.mul(4)), [0xc21a4a, 0x6a2bd0, 0xd8742a, 0x0f8f8a]).toConst();
  const cloth = Fn(([at]) => {
    const q = turn(at, float(0.5)).mul(2.6).toVar();
    for (let i = 1; i <= 4; i++) q.addAssign(sin(q.yx.mul(0.75 * i).add(vec2(t.mul(0.32), t.mul(-0.24))).add(i * 1.7 + 0.4)).mul(0.95 / i));
    return sin(q.x.mul(1.4).add(q.y.mul(0.6))).mul(0.5).add(sin(q.y.mul(2.6).add(q.x)).mul(0.14));
  });
  const e = 0.006;
  const h = cloth(p).toConst();
  const normal = normalize(vec3(h.sub(cloth(p.add(vec2(e, 0)))).div(e), h.sub(cloth(p.add(vec2(0, e)))).div(e), 4.2)).toConst();
  const light = normalize(vec3(sin(t.mul(0.3)).mul(0.5).sub(0.3), 0.7, 0.75));
  const lit = saturate(dot(normal, light)).toConst();
  const sheen = pow(saturate(dot(normal, normalize(light.add(vec3(0, 0, 1))))), 26);
  const col = dye.mul(pow(lit, 1.6).mul(1.15).add(0.05)).add(mix(dye, vec3(1), 0.55).mul(sheen).mul(0.6))
    .mul(smoothstep(-0.75, 0.3, h).mul(0.6).add(0.4)).toVar();
  col.mulAssign(smoothstep(0.1, 0.65, length(p.div(vec2(mix(float(0.9), aspect.mul(0.6), wide), 0.7)))).mul(0.45).add(0.55));
  const inn = saturate(t.sub(0.6).div(1.6)).toConst();
  const name = letters('perfume', p, vec2(0, 0.05), aspect.mul(mix(0.84, 0.62, wide)), 0.46);
  const line = letters('perfumeLine', p, vec2(0, mix(float(-0.09), float(-0.2), wide)), aspect.mul(mix(0.78, 0.44, wide)), 0.08);
  return mix(col, vec3(1, 0.96, 0.9), max(name, line).mul(inn));
}

/** A show: the curtain opens on a gilded title in the spotlights */
function musical({ p, aspect, t, wide }) {
  const from = p.sub(vec2(0, -0.12)).toConst();
  const rays = smoothstep(-0.15, 0.15, sin(atan(from.x, from.y).mul(14).add(t.mul(0.22))));
  const stage = mix(color(0x0a0f38), color(0x2b1866), rays).mul(smoothstep(0.95, 0.1, length(from)).mul(1.4).add(0.25)).toVar();
  // Spotlights from below, each its own way
  for (const [x, speed, phase] of [[-0.36, 0.9, 0], [0.36, 0.75, 2.1], [0, 0.6, 4]]) {
    const q = p.sub(vec2(aspect.mul(x), -0.56)).toConst();
    const lean = sin(t.mul(speed).add(phase)).mul(0.42).sub(x * 0.7);
    const beam = abs(q.x.sub(q.y.mul(lean))).div(q.y.mul(0.11).add(0.012));
    stage.addAssign(vec3(1, 0.84, 0.55).mul(smoothstep(1, 0.15, beam)).mul(smoothstep(1.15, 0, q.y)).mul(0.36));
  }
  // Gold leaf coming down
  for (const [size, speed] of [[11, 0.11], [18, 0.07]]) {
    const q = p.add(vec2(sin(p.y.mul(5).add(t)).mul(0.015), t.mul(speed))).mul(size).toConst();
    const cell = floor(q).toConst();
    const flake = fract(q).sub(0.5).sub(vec2(hash2(cell), hash2(cell.add(5))).sub(0.5).mul(0.6)).toConst();
    const spin = sin(t.mul(hash2(cell.add(9)).mul(5).add(2)).add(hash2(cell).mul(TAU))).toConst();
    stage.addAssign(color(0xffc24a).mul(fill(boxDistance(turn(flake, hash2(cell).mul(TAU)), vec2(0.07, abs(spin).mul(0.045).add(0.005))), 0.02)).mul(abs(spin).mul(1.1).add(0.15)));
  }
  // The title, in gold that a gleam runs across
  const up = enter(t, 1.1, 1).toConst();
  const width = aspect.mul(mix(0.7, 0.6, wide));
  const grow = up.mul(0.15).add(0.85).add(t.mul(0.004));
  const title = max(
    letters('gilded', p.div(grow), vec2(0, mix(float(0.13), float(0.17), wide)), width, 0.24),
    letters('hour', p.div(grow), vec2(0, mix(float(0.0), float(-0.05), wide)), width, 0.36)
  ).toConst();
  const gleam = smoothstep(0.09, 0, abs(p.x.add(p.y.mul(0.4)).sub(mod(t, 4).sub(1.6).mul(aspect))));
  const gold = mix(color(0x9c5b10), color(0xffdf8a), smoothstep(-0.35, 0.3, p.y.add(sin(p.y.mul(40)).mul(0.05)))).add(gleam.mul(0.9));
  stage.mulAssign(title.mul(up).oneMinus());
  stage.addAssign(gold.mul(title).mul(up));
  stage.assign(mix(stage, vec3(1, 0.93, 0.8), letters('musicalLine', p, vec2(0, mix(float(-0.16), float(-0.3), wide)), aspect.mul(mix(0.72, 0.62, wide)), 0.07).mul(enter(t, 1.8, 0.8))));

  const open = enter(t, 0.2, 1.8).mul(mix(0.9, 0.78, wide)).toConst();
  const across = abs(p.x).div(aspect.mul(0.5)).toConst(); // 0 in the middle, 1 at the sides
  const hem = open.add(sin(p.y.mul(4).add(t)).mul(0.012)).add(p.y.mul(0.05)).toConst();
  const fold = across.sub(hem).div(max(hem.oneMinus(), 0.1)).toConst(); // the folds bunch up as it opens
  const pleat = sin(fold.mul(34).add(sin(p.y.mul(3).add(t.mul(0.8))).mul(0.5)));
  const velvet = mix(color(0x2a0006), color(0xc00d22), pow(pleat.mul(0.5).add(0.5), 1.6)).mul(smoothstep(-0.6, 0.5, p.y).mul(0.6).add(0.5));
  const col = mix(stage, velvet, smoothstep(0, 0.006, fold)).toVar();

  // Chasing bulbs around it
  const edge = vec2(aspect.mul(0.5), 0.5).sub(abs(p)).toConst();
  const nearSide = step(edge.x, edge.y).toConst();
  const along = mix(p.x, p.y, nearSide).mul(26).toConst();
  const bulb = vec2(fract(along).sub(0.5), min(edge.x, edge.y).sub(0.024).mul(26)).toConst();
  const lit = step(mod(floor(along).add(floor(t.mul(7))), 3), 0.5).mul(0.85).add(0.15);
  col.assign(mix(col, color(0x2b0c06), step(min(edge.x, edge.y), 0.045)));
  return col.add(vec3(1, 0.78, 0.4).mul(lit).mul(smoothstep(0.34, 0.2, length(bulb)).mul(1.1).add(smoothstep(0.75, 0.1, length(bulb)).mul(0.3))));
}

/** Above the clouds at sunset, past the wing */
function airline({ p, aspect, t, wide }) {
  const horizon = 0.06;
  const sun = vec2(aspect.mul(-0.16), horizon + 0.05);
  const glow = length(p.sub(sun)).toConst();
  const high = saturate(p.y.sub(horizon).div(0.45)).toConst();
  const sky = mix(mix(color(0xffa04a), color(0xe0557a), smoothstep(0, 0.4, high)), color(0x24307e), smoothstep(0.3, 1.05, high)).toVar();
  sky.addAssign(vec3(1, 0.62, 0.26).mul(exp(glow.mul(-5.5)).mul(0.9)).add(smoothstep(0.047, 0.04, glow)));
  // Two sheets of cloud in perspective
  const depth = float(horizon).sub(p.y).max(0.002).toConst();
  const at = vec2(p.x.div(depth), float(1).div(depth)).mul(0.34).toConst();
  const cloud = fbm(vec2(at.x.sub(t.mul(0.1)), at.y.add(t.mul(0.28))), 5).toConst();
  const toSun = fbm(vec2(at.x.sub(t.mul(0.1)), at.y.add(t.mul(0.28)).add(0.22)), 4).toConst();
  const lit = smoothstep(-0.12, 0.2, cloud.sub(toSun));
  const field = mix(color(0x4a3a80), color(0xffb090), lit).mul(smoothstep(0.15, 0.7, cloud).mul(0.8).add(0.35));
  const far = exp(depth.mul(-9)).toConst();
  const col = mix(sky, mix(field, color(0xff9a66), far), smoothstep(0, 0.008, float(horizon).sub(p.y).add(cloud.sub(0.5).mul(0.03)))).toVar();
  // Wing & winglet: a long taper from the lower right, swaying a little
  const w = p.sub(vec2(aspect.mul(0.5), sin(t.mul(0.8)).mul(0.006).sub(mix(0.36, 0.44, wide)))).toConst();
  const reach = min(aspect.mul(0.62), 0.8).toConst();
  const out = w.x.negate().div(reach).toConst(); // 0 at the edge of the picture, 1 at the wing's tip
  const top = out.mul(0.2).toConst(), thick = mix(float(0.13), float(0.016), saturate(out)).toConst();
  const wing = fill(max(abs(w.y.sub(top).add(thick.mul(0.5))).sub(thick.mul(0.5)), out.sub(1))).toConst();
  col.assign(mix(col, mix(color(0x2a2440), color(0xffc9a8), smoothstep(0.02, 0, top.sub(w.y))).mul(0.9), wing));
  const tip = vec2(w.x.add(reach), w.y.sub(0.2)).toConst();
  const fin = fill(max(max(tip.y.sub(0.13), tip.y.negate().sub(0.006)), abs(tip.x.add(tip.y.mul(0.35)).sub(0.022)).sub(tip.y.mul(-0.12).add(0.028))));
  col.assign(mix(col, mix(color(0xd3122c), color(0xff6a4a), saturate(tip.y.mul(7))), fin));

  const inn = enter(t, 0.6, 1.1).toConst();
  const x = aspect.mul(0.16).mul(wide);
  const name = letters('airline', p, vec2(x, mix(float(0.36), float(0.31), wide)), aspect.mul(mix(0.8, 0.52, wide)), 0.24);
  const line = letters('airlineLine', p, vec2(x, mix(float(0.26), float(0.17), wide)), aspect.mul(mix(0.76, 0.42, wide)), 0.1);
  return mix(col, vec3(1), max(name, line).mul(inn));
}

/** A phone that spins once and shows its screen */
function phone({ p, aspect, t, seed, wide }) {
  const drift = sin(t.mul(0.35)).mul(0.2);
  const pale = pick(floor(seed.mul(3)), [0xbfd9ff, 0xffd2dc, 0xd8f0d2]);
  const paler = pick(floor(seed.mul(3)), [0xf2e6ff, 0xfff1d8, 0xe4f1ff]);
  const col = mix(pale, paler, smoothstep(-0.6, 0.6, p.y.add(p.x.mul(0.4)).add(drift))).toVar();
  const scale = mix(0.68, 0.86, wide);
  const q = p.sub(vec2(aspect.mul(0.24).mul(wide), mix(float(-0.12), float(0), wide))).div(scale).toConst();
  col.mulAssign(smoothstep(0.0, 0.34, length(q.sub(vec2(0.02, -0.06)).div(vec2(0.8, 1.25)))).mul(0.3).add(0.7)); // its soft shadow
  const angle = easeOut(t.div(2.6)).oneMinus().mul(TAU).add(sin(t.mul(0.8)).mul(0.42)).toConst();
  const c = cos(angle).toConst(), s = sin(angle).toConst();
  const EYE = 2.2, HALF = vec2(0.222, 0.47), THICK = 0.02;
  // Where the line of sight meets the plane of the phone `z` in front of its middle
  const plane = (z) => {
    const x = q.x.mul(EYE).sub(q.x.mul(c.mul(z))).add(s.mul(z).mul(EYE)).div(c.mul(EYE).sub(q.x.mul(s)).add(0.0001));
    return vec2(x, q.y.mul(float(EYE).sub(x.mul(s)).sub(c.mul(z))).div(EYE));
  };
  // From back to front, so what is nearer covers the rest: the steel of its side, then the face towards us
  const front = step(0, c).toConst();
  const side = front.mul(2).sub(1).toConst();
  const steel = mix(color(0x55585f), color(0xf4f5f7), pow(abs(sin(angle.add(q.y.mul(0.8)))), 3));
  for (let i = 0; i < 5; i++) col.assign(mix(col, steel.mul(0.7 + 0.06 * i), fill(boxDistance(plane(side.mul(THICK * (i / 2.5 - 1))), HALF, 0.07), PIXEL * 1.5)));
  const f = plane(side.mul(THICK)).toConst();
  const face = fill(boxDistance(f, HALF, 0.07), PIXEL * 1.5).toConst();
  // The picture on it: colours that flow into each other
  const flow = f.mul(5).toVar();
  for (let i = 1; i <= 3; i++) flow.addAssign(sin(flow.yx.mul(0.9).add(t.mul(0.7)).add(i * 2.1)).mul(0.9 / i));
  const picture = vec3(sin(flow.x).mul(0.5).add(0.55), sin(flow.y.add(2)).mul(0.35).add(0.32), cos(flow.x.sub(flow.y)).mul(0.4).add(0.6)).toVar();
  picture.assign(mix(picture, vec3(1), letters('phoneClock', f, vec2(0, 0.27), 0.26, 0.11)));
  picture.assign(mix(color(0x040406), picture, fill(boxDistance(f, HALF.sub(0.014), 0.058), PIXEL * 1.5)));
  picture.assign(mix(picture, vec3(0.004), fill(boxDistance(f.sub(vec2(0, 0.425)), vec2(0.045, 0.012), 0.012), PIXEL * 1.5)));
  picture.addAssign(smoothstep(0.03, 0, abs(f.x.add(f.y.mul(0.45)).sub(angle.mul(1.2)))).mul(0.35)); // a reflection passing by
  const back = mix(color(0x3a4252), color(0x7f8aa3), smoothstep(-0.5, 0.5, f.y.add(s.mul(0.8)))).toVar();
  back.assign(mix(back, back.mul(1.25), fill(boxDistance(f.sub(vec2(0.09, 0.33)), vec2(0.1, 0.105), 0.045))));
  for (const [x, y] of [[0.045, 0.375], [0.045, 0.285], [0.135, 0.33]]) {
    const lens = length(f.sub(vec2(x, y))).toConst();
    back.assign(mix(back, mix(color(0x05060a), color(0x9aa3b8), smoothstep(0.03, 0.034, lens)), fill(lens.sub(0.038))));
    back.addAssign(smoothstep(0.012, 0, length(f.sub(vec2(x - 0.01, y + 0.012)))).mul(0.6));
  }
  col.assign(mix(col, mix(back, picture, front), face));

  const inn = enter(t, 1.4, 0.9).toConst();
  const x = aspect.mul(-0.23).mul(wide).sub(inn.oneMinus().mul(0.08));
  const name = letters('phone', p, vec2(x, mix(float(0.4), float(0.06), wide)), aspect.mul(mix(0.7, 0.42, wide)), 0.26);
  const line = letters('phoneLine', p, vec2(x, mix(float(0.305), float(-0.1), wide)), aspect.mul(mix(0.6, 0.34, wide)), 0.1);
  return mix(col, color(0x15161c), max(name, line).mul(inn));
}

/** Big type in rows that slide past each other & change colour on the beat */
function streetwear({ p, aspect, t, seed, wide }) {
  const beat = floor(t.div(1.5)).add(floor(seed.mul(4))).toConst();
  const look = mod(beat, 4).toConst();
  const ground = pick(look, [0xe8ff1f, 0x0a0a0a, 0xff3b14, 0xf2f2ee]).toConst();
  const ink = pick(look, [0x0a0a0a, 0xf2f2ee, 0x0a0a0a, 0x1a2bff]).toConst();
  const { width, height } = letteringSheet().places.move;
  const rows = mix(7, 4, wide).toConst();
  const y = p.y.add(0.5).mul(rows).toConst();
  const row = floor(y).toConst();
  const long = float(width / height).mul(1.02).toConst();
  const way = mod(row, 2).mul(2).sub(1);
  const kick = exp(fract(t.div(1.5)).mul(-7)).mul(0.6); // a jolt on every beat
  const x = p.x.mul(rows).add(way.mul(t.mul(0.5).sub(kick))).add(row.mul(1.7));
  const type = letters('move', vec2(fract(x.div(long)).sub(0.5).mul(long), fract(y).sub(0.5)), vec2(0, 0), long, 1, fwidth(p.y).mul(rows)).toConst();
  const outlined = step(0.5, mod(row.add(beat), 3)); // every third row only faintly
  const col = mix(ground, ink, type.mul(mix(float(0.16), float(1), outlined))).toVar();
  const tag = p.div(enter(fract(t.div(1.5)), 0, 0.2).mul(0.06).add(0.94)).toConst();
  const half = min(aspect.mul(mix(0.4, 0.23, wide)), 0.46).toConst();
  const plate = fill(boxDistance(tag, vec2(half, half.mul(0.26))));
  col.assign(mix(col, ink, plate));
  return mix(col, ground, letters('moveBrand', tag, vec2(0, 0), half.mul(1.8), half.mul(0.44)));
}

/** The market: candles that keep coming */
function market({ p, aspect, t, seed, wide }) {
  const col = mix(color(0x020814), color(0x07305a), smoothstep(-0.6, 0.7, p.y.add(p.x.mul(0.2)))).toVar();
  const grid = p.mul(10).add(vec2(t.mul(0.5), 0)).toConst();
  const lines = max(smoothstep(0.03, 0.01, abs(fract(grid.x).sub(0.5))), smoothstep(0.03, 0.01, abs(fract(grid.y).sub(0.5))));
  col.addAssign(vec3(0.05, 0.16, 0.26).mul(lines).mul(0.5));
  const x = p.x.mul(22).add(t.mul(1.4)).toConst();
  const price = (i) => smoothNoise(vec2(i.mul(0.17).add(seed.mul(90)), 3.3)).mul(0.36).add(smoothNoise(vec2(i.mul(0.8), seed.mul(70))).mul(0.13)).sub(0.42)
    .add(i.sub(t.mul(1.4)).mul(0.006));
  const i = floor(x).toConst();
  const open = price(i).toConst(), close = price(i.add(1)).toConst();
  const up = step(open, close).toConst();
  const across = abs(fract(x).sub(0.5)).toConst();
  const body = fill(abs(p.y.sub(open.add(close).mul(0.5))).sub(abs(open.sub(close)).mul(0.5).add(0.006))).mul(smoothstep(0.36, 0.32, across));
  const reach = hash(i.mul(1.7).add(2)).mul(0.05).add(0.02);
  const wick = step(across, 0.045).mul(step(p.y, max(open, close).add(reach))).mul(step(min(open, close).sub(reach), p.y));
  const line = mix(open, close, fract(x)).toConst();
  col.addAssign(vec3(0.0, 0.32, 0.36).mul(smoothstep(-0.55, 0.1, p.y.sub(line).negate().mul(-1).add(0)).mul(step(p.y, line))).mul(0.35));
  col.assign(mix(col, mix(color(0xff3350), color(0x12e39a), up), max(body, wick)));
  // The head of the chart, over a panel
  const top = mix(float(0.36), float(0.33), wide);
  col.mulAssign(smoothstep(0.12, 0.2, p.y).mul(0.75).oneMinus());
  const left = aspect.mul(-0.2).mul(wide);
  const width = aspect.mul(mix(0.84, 0.5, wide));
  col.assign(mix(col, vec3(1), letters('index', p, vec2(left, top.add(0.06)), width, 0.13)));
  // It trades: the figures change every second or so
  const trade = floor(hash(floor(t.mul(1.6)).add(seed)).mul(3)).toConst();
  const quote = ['quote0', 'quote1', 'quote2'].map((name, k) => letters(name, p, vec2(left, top.sub(0.06)), width, 0.13).mul(step(abs(trade.sub(k)), 0.5))).reduce((a, b) => a.add(b));
  return mix(col, color(0x2dffb0), quote);
}

/** A series: a wet night, out of focus */
function series({ p, aspect, t, wide }) {
  const q = p.mul(t.mul(-0.008).add(1.05)).toConst(); // slowly closer
  const col = mix(color(0x02060f), color(0x0a2233), smoothstep(-0.5, 0.5, q.y)).toVar();
  // Lights of the city as discs, nearer ones larger
  for (const [size, drift, light, seedling] of [[4.2, 0.05, 0.34, 1], [7, 0.03, 0.42, 5], [11, 0.018, 0.5, 9]]) {
    const g = vec2(q.x.add(t.mul(drift)), q.y).mul(size).toConst();
    const cell = floor(g).toConst();
    const kind = hash2(cell.add(seedling)).toConst();
    const r = float(0.3);
    const d = length(fract(g).sub(0.5).sub(vec2(hash2(cell.add(seedling + 2)), hash2(cell.add(seedling + 4))).sub(0.5).mul(0.36))).toConst();
    const disc = smoothstep(r, r.sub(0.05), d).mul(smoothstep(0.1, 0.3, d).mul(0.45).add(0.55));
    const hue = pick(floor(kind.mul(5)), [0xff2a18, 0xffb35a, 0x18c8ff, 0xff7a2a, 0xe8f2ff]);
    const twinkle = sin(t.mul(kind.mul(3).add(0.6)).add(kind.mul(40))).mul(0.25).add(0.75);
    col.addAssign(hue.mul(disc).mul(light).mul(twinkle).mul(step(0.66, hash2(cell.add(seedling + 7)))).mul(smoothstep(0.62, 0.0, abs(q.y.add(0.12)))));
  }
  // Rain on two layers
  for (const [size, speed, light] of [[46, 2.6, 0.13], [80, 2.0, 0.08]]) {
    const g = vec2(p.x.add(p.y.mul(0.09)).mul(size), p.y.mul(1.6).add(t.mul(speed))).toConst();
    const lane = floor(g.x).toConst();
    const fall = fract(g.y.add(hash(lane).mul(7))).toConst();
    col.addAssign(vec3(0.6, 0.75, 0.9).mul(smoothstep(0.8, 1, fall).mul(smoothstep(0.22, 0.05, abs(fract(g.x).sub(0.5)))).mul(light)));
  }
  // A figure under an umbrella, dark against it
  const f = p.sub(vec2(aspect.mul(mix(0.0, 0.3, wide)), mix(float(-0.27), float(-0.23), wide))).div(mix(0.85, 0.95, wide)).toConst();
  const bob = abs(sin(t.mul(2.4))).mul(0.004);
  const g = f.sub(vec2(0, bob)).toConst();
  const dome = max(length(g.sub(vec2(0, 0.17)).div(vec2(1.25, 1))).sub(0.13), g.y.negate().add(0.19));
  const head = length(g.sub(vec2(0, 0.155))).sub(0.026);
  const coat = max(abs(g.x).sub(mix(float(0.074), float(0.042), smoothstep(-0.12, 0.13, g.y))), max(g.y.sub(0.13), g.y.negate().sub(0.13)));
  const stride = sin(t.mul(2.4)).mul(0.022);
  const legs = min(segment(g, vec2(-0.02, -0.12), vec2(float(-0.022).sub(stride), -0.27)), segment(g, vec2(0.02, -0.12), vec2(float(0.022).add(stride), -0.27))).sub(0.014);
  const shaft = segment(g, vec2(0.0, 0.3), vec2(0.035, 0.03)).sub(0.003);
  const shape = min(min(min(dome, shaft), head), min(coat, legs)).toConst();
  col.assign(mix(col, vec3(0.004, 0.006, 0.01), fill(shape)));
  col.addAssign(vec3(0.5, 0.75, 1).mul(smoothstep(0.008, 0, abs(shape))).mul(smoothstep(0.1, 0.32, g.y)).mul(0.3)); // rim light

  // Its title is a neon sign that doesn't quite work
  const flicker = step(0.1, hash(floor(t.mul(14)))).mul(0.4).add(0.6);
  const on = max(step(1.5, t), step(0.6, t).mul(step(0.5, hash(floor(t.mul(17)).add(3)))));
  const at = vec2(aspect.mul(-0.12).mul(wide), mix(float(0.32), float(0.1), wide));
  const name = letters('series', p, at, aspect.mul(mix(0.86, 0.62, wide)), 0.3).toConst();
  col.addAssign(vec3(1, 0.05, 0.04).mul(exp(length(p.sub(at).div(vec2(aspect.mul(0.5), 0.22))).mul(-2.6))).mul(0.3).mul(on).mul(flicker));
  col.assign(mix(col, vec3(1, 0.1, 0.07), name.mul(on).mul(flicker)));
  const line = letters('seriesLine', p, at.sub(vec2(0, mix(0.075, 0.14, wide))), aspect.mul(mix(0.6, 0.36, wide)), 0.08);
  return mix(col, vec3(0.92), line.mul(enter(t, 1.8, 0.8)));
}

/** Glossy sweets coming down */
function candy({ p, aspect, t, seed, wide }) {
  const ground = pick(floor(seed.mul(3)), [0xffd21a, 0xff5fa8, 0x3fc7ff]).toConst();
  const col = mix(ground, ground.mul(1.25).add(0.1), smoothstep(0.8, 0, length(p))).toVar();
  for (const [size, speed, seedling] of [[7, 0.16, 1], [4.6, 0.27, 4], [2.9, 0.42, 8]]) {
    const near = 1 - size / 12;
    const column = floor(p.x.mul(size).add(0.5)).toConst();
    const g = vec2(p.x.mul(size).add(0.5), p.y.mul(size).add(t.mul(speed * size).mul(hash(column.add(seedling)).mul(0.4).add(0.8))).add(hash(column.mul(3.1).add(seedling)).mul(9))).toConst();
    const cell = floor(g).toConst();
    const kind = hash2(cell.add(seedling)).toConst();
    const r = 0.36;
    const d = fract(g).sub(0.5).sub(vec2(kind.sub(0.5).mul(0.2), 0)).toConst();
    const there = step(0.45, hash2(cell.add(seedling * 3))).toConst();
    col.mulAssign(smoothstep(0.5, 0.2, length(d.sub(vec2(0.05, -0.08)))).mul(0.3 * near).mul(there).oneMinus()); // the shadow on what is behind
    const n = vec3(d.div(r), sqrt(max(float(1).sub(dot(d, d).div(r * r)), 0))).toConst();
    const shell = pick(floor(hash2(cell.add(seedling + 2)).mul(6)), [0xe0101c, 0x1450e6, 0x12a83c, 0xff7a00, 0x8a22d8, 0xf6f2ea]);
    const ball = shell.mul(saturate(dot(n, normalize(vec3(-0.4, 0.7, 0.6)))).mul(0.85).add(0.25)).toVar();
    // Its letter tumbles with it
    const roll = turn(d.div(r), kind.mul(TAU).add(t.mul(kind.sub(0.5).mul(2.5)))).toConst();
    const mark = fill(abs(length(roll.sub(vec2(0.04, 0.1))).sub(0.2)).sub(0.065), 0.03).max(fill(boxDistance(roll.sub(vec2(-0.17, -0.1)), vec2(0.06, 0.42)), 0.03));
    ball.assign(mix(ball, vec3(1), mark.mul(0.85)));
    ball.addAssign(fill(boxDistance(n.xy.sub(vec2(-0.32, 0.5)), vec2(0.2, 0.13), 0.1), 0.08).mul(0.8)); // the softbox in its gloss
    ball.addAssign(pow(n.z.oneMinus(), 3).mul(0.25));
    col.assign(mix(col, ball, fill(length(d).sub(r), size * PIXEL).mul(there)));
  }
  const pop = enter(t, 0.5, 0.35).mul(1.12).sub(enter(t, 0.85, 0.3).mul(0.12)).max(0.01).toConst();
  const q = turn(p.sub(vec2(0, 0.04)), sin(t.mul(1.6)).mul(0.025).add(0.05)).div(pop).toConst();
  const width = aspect.mul(mix(0.86, 0.5, wide));
  const shadow = letters('candy', q.add(vec2(-0.012, 0.014)), vec2(0, 0), width, 0.5);
  col.assign(mix(col, color(0x5a0014), shadow));
  col.assign(mix(col, vec3(1), letters('candy', q, vec2(0, 0), width, 0.5)));
  const low = mix(float(-0.34), float(-0.36), wide);
  const strip = fill(abs(p.y.sub(low)).sub(mix(0.032, 0.062, wide))).mul(enter(t, 1.2, 0.3));
  col.assign(mix(col, color(0xe0101c), strip));
  return mix(col, vec3(1), letters('candyLine', p, vec2(0, low), aspect.mul(mix(0.92, 0.7, wide)), 0.09).mul(strip));
}

const SPOTS = { cola, watch, streetwear, perfume, phone, musical, market, candy, series, airline };

/** A material per spot, which fills a quad with it. The mesh says what to play: userData.aspect, .time & .seed. */
function createSpotMaterials() {
  const own = (name) => uniform(0).onObjectUpdate(({ object }) => object.userData[name]);
  return Object.entries(SPOTS).map(([name, spot]) => {
    const material = new THREE.NodeMaterial();
    material.name = `Spot_${name}`;
    material.lights = material.fog = false;
    material.depthTest = material.depthWrite = false;
    material.vertexNode = vec4(positionGeometry.xy, 0, 1);
    material.fragmentNode = Fn(() => {
      const aspect = own('aspect');
      const p = uv().sub(0.5).mul(vec2(aspect, 1)).toVar();
      const col = spot({ p, aspect, t: own('time'), seed: own('seed'), wide: step(1.05, aspect).toConst() });
      return vec4(clamp(col, 0, 1), 1);
    })();
    return material;
  });
}

export { SPOT_SECONDS, SPOTS, createSpotMaterials };
