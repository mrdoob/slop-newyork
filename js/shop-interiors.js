import * as THREE from 'three/webgpu';
import { mulberry32 } from './random.js';

// What stands in the shops, painted once on a canvas for each trade and layered with parallax behind the glass by the
// storefront material (tsl-materials.js): three texture lookups show more than its shader could work out per pixel, and
// their mipmaps keep distant shops steady. Everything is drawn in metres with y up; the walls repeat
// along x.

const TRADES = ['deli', 'cafe', 'books', 'cleaners', 'flowers', 'hardware', 'pizza', 'nails', 'wine', 'pharmacy', 'laundromat',
  'optician', 'shoes', 'restaurant', 'clothing', 'barber'];

const TILE = { width: 512, height: 256 };
// The walls, up from the floor; what stands halfway into the shop (two trades to a layer); what is on show behind the
// glass, up from `y`, with what hangs in the window
const WALLS = { width: 16 / 3, height: 3.2 };
const FLOOR = { width: 16 / 3, height: 2 };
const WINDOW = { width: 16 / 3, height: 2, y: 0.55 };
const LAYERS = { walls: 0, window: TRADES.length, floor: TRADES.length * 2, count: TRADES.length * 2.5 };

const hsl = (h, s, l) => `hsl(${h} ${s}% ${l}%)`;
const PACKS = [4, 12, 24, 38, 46, 150, 205, 215, 225, 350];

function createPainter(ctx, rand, size, top, height) {
  const sx = TILE.width / size.width, sy = height / size.height;
  const between = (a, b) => a + rand() * (b - a);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const rect = (x, y, w, h, fill) => {
    ctx.fillStyle = fill;
    ctx.fillRect(x * sx, top + (size.height - y - h) * sy, w * sx, h * sy);
  };
  const disc = (x, y, rx, ry, fill) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.ellipse(x * sx, top + (size.height - y) * sy, rx * sx, ry * sy, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  const shape = (points, fill) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    points.forEach(([x, y]) => ctx.lineTo(x * sx, top + (size.height - y) * sy));
    ctx.fill();
  };
  // Darkens downwards from `from` to `to` (opacities of black)
  const shade = (x, y, w, h, from, to) => {
    const y0 = top + (size.height - y - h) * sy;
    const gradient = ctx.createLinearGradient(0, y0, 0, y0 + h * sy);
    gradient.addColorStop(0, `rgba(0,0,0,${from})`);
    gradient.addColorStop(1, `rgba(0,0,0,${to})`);
    rect(x, y, w, h, gradient);
  };
  const text = (words, x, y, h, fill, font = '700 $ sans-serif', maxWidth = 9) => {
    ctx.save();
    ctx.translate(x * sx, top + (size.height - y) * sy);
    ctx.scale(sx / sy, 1);
    ctx.fillStyle = fill;
    ctx.font = font.replace('$', `${h * sy}px`);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(words, 0, 0, maxWidth * sy);
    ctx.restore();
  };

  // A solid thing lit from above: a bright top edge and a dark side
  const box = (x, y, w, h, fill) => {
    rect(x, y, w, h, fill);
    rect(x + w * 0.82, y, w * 0.18, h, 'rgba(0,0,0,0.28)');
    rect(x, y + h - 0.012, w, 0.012, 'rgba(255,255,255,0.3)');
  };

  // Goods: each draws one at x, y no taller than `h` and returns the room that it takes
  const goods = {
    pack(x, y, h) {
      const w = between(0.09, 0.2), tall = h * between(0.55, 0.95), hue = pick(PACKS);
      box(x, y, w, tall, hsl(hue, between(18, 58), between(24, 52)));
      rect(x + w * 0.12, y + tall * 0.4, w * 0.6, tall * 0.28, hsl(hue + 40, 30, 82));
      return w + 0.008;
    },
    can(x, y, h) {
      const hue = pick(PACKS), tall = Math.min(0.13, h * 0.45);
      for (let row = 0; row < 2; row++) {
        box(x, y + row * tall, 0.075, tall * 0.96, hsl(hue, 60, 42));
        rect(x, y + row * tall + tall * 0.3, 0.06, tall * 0.3, hsl(hue, 20, 85));
      }
      return 0.08;
    },
    bottle(x, y, h) {
      const tall = Math.min(h * 0.93, between(0.28, 0.33)), glass = pick([hsl(110, 35, 13), hsl(100, 30, 18), hsl(20, 45, 15), hsl(48, 35, 48), hsl(350, 55, 18)]);
      rect(x, y, 0.075, tall * 0.62, glass);
      rect(x + 0.024, y + tall * 0.6, 0.028, tall * 0.4, glass);
      rect(x + 0.02, y + tall * 0.88, 0.036, tall * 0.12, pick(['#7a1f1c', '#b08d3a', '#1c1c1c']));
      rect(x, y + tall * 0.14, 0.066, tall * 0.3, pick(['#e8dfc8', '#d9cda9', '#f0ede4', '#24211d']));
      rect(x + 0.01, y + tall * 0.1, 0.009, tall * 0.5, 'rgba(255,255,255,0.35)');
      return 0.088;
    },
    book(x, y, h) {
      const w = between(0.022, 0.055), tall = h * between(0.66, 0.96), hue = pick([5, 20, 35, 45, 150, 205, 220, 280]);
      rect(x, y, w, tall, hsl(hue, between(12, 60), between(18, 62)));
      rect(x + w * 0.75, y, w * 0.25, tall, 'rgba(0,0,0,0.35)');
      rect(x + w * 0.15, y + tall * between(0.55, 0.75), w * 0.5, tall * 0.13, 'rgba(255,240,200,0.6)');
      return w;
    },
    jar(x, y, h) {
      const tall = h * between(0.4, 0.62);
      box(x, y, 0.1, tall, pick(['#8a5a2c', '#c79243', '#5b3a22', '#a63f2a', '#7b8a45']));
      rect(x, y + tall, 0.1, 0.025, '#d9d6cd');
      return 0.12;
    },
    loaf(x, y, h) {
      const w = between(0.13, 0.26);
      for (let row = 0; row < 2; row++) {
        disc(x + w / 2, y + 0.05 + row * 0.07, w / 2, 0.055, pick(['#a8682f', '#c48a45', '#8b5425', '#d3a15c']));
        disc(x + w * 0.45, y + 0.075 + row * 0.07, w * 0.28, 0.018, 'rgba(255,225,170,0.45)');
      }
      return w + 0.02;
    },
    shoe(x, y) {
      const c = pick(['#1b1917', '#4a2a18', '#7a4a28', '#26303f', '#a58d6d', '#e4e0d8']);
      for (const dx of [0, 0.05]) {
        shape([[x + dx, y + 0.02], [x + dx, y + 0.12], [x + dx + 0.09, y + 0.12], [x + dx + 0.15, y + 0.07], [x + dx + 0.24, y + 0.055], [x + dx + 0.255, y + 0.02]], c);
        rect(x + dx, y, 0.255, 0.022, '#14110f');
      }
      return 0.36;
    },
    polish(x, y, h) {
      const c = hsl(pick([340, 350, 0, 10, 320, 290, 200]), between(45, 85), between(35, 70));
      rect(x, y, 0.028, h * 0.45, c);
      rect(x + 0.007, y + h * 0.45, 0.014, h * 0.35, '#1c1a1c');
      return 0.034;
    },
    folded(x, y, h) {
      const n = Math.floor(h * 0.8 / 0.035), hue = pick([15, 30, 210, 220, 140, 350]);
      for (let i = 0; i < n; i++) rect(x, y + i * 0.035, 0.27, 0.031, hsl(hue, between(8, 45), between(20, 72)));
      rect(x + 0.24, y, 0.03, n * 0.035, 'rgba(0,0,0,0.25)');
      return 0.31;
    },
    glasses(x, y, h) {
      const c = pick(['#1a1715', '#5b3418', '#9b8340', '#7d8a93']), at = y + h * 0.4;
      disc(x + 0.045, at, 0.036, 0.03, c); disc(x + 0.125, at, 0.036, 0.03, c);
      disc(x + 0.045, at, 0.024, 0.019, '#cfdde2'); disc(x + 0.125, at, 0.024, 0.019, '#cfdde2');
      rect(x + 0.07, at, 0.03, 0.01, c);
      return 0.22;
    },
    tool(x, y, h) {
      const c = pick(['#c8371f', '#e0a11c', '#2f6db0', '#3a3d40', '#d8622a']), w = between(0.05, 0.09);
      rect(x + 0.02, y + h * 0.1, w * 0.5, h * 0.5, c);
      rect(x, y + h * 0.58, w + 0.04, h * 0.22, '#8d9296');
      return w + 0.08;
    },
    paint(x, y, h) {
      box(x, y, 0.17, Math.min(0.2, h * 0.7), '#c9cdd0');
      rect(x, y + 0.04, 0.14, Math.min(0.11, h * 0.4), hsl(pick(PACKS), 65, 50));
      return 0.18;
    }
  };

  // Shelves from y0 to y1, the goods of each a random pick of `kinds` for a stretch of about a metre
  const shelves = (x, y0, w, y1, rows, kinds, { back = '#4a4038', board = '#8b7355' } = {}) => {
    const h = (y1 - y0) / rows;
    rect(x, y0, w, y1 - y0, back);
    for (let row = 0; row < rows; row++) {
      const y = y0 + row * h;
      shade(x, y, w, h, 0.55, 0.05);
      for (let at = x + 0.03; at < x + w - 0.1;) {
        const kind = pick(kinds), end = Math.min(at + between(0.5, 1.3), x + w);
        if (rand() < 0.05) at += 0.15;
        while (at < end - 0.24) at += goods[kind](at, y + 0.035, h - 0.07);
        at += 0.02;
        if (end >= x + w) break;
      }
      rect(x, y, w, 0.035, board);
      rect(x, y + 0.028, w, 0.007, 'rgba(255,255,255,0.4)');
    }
    rect(x, y1, w, 0.035, board);
    for (const post of [x, x + w - 0.035]) rect(post, y0, 0.035, y1 - y0, board);
  };
  const plaster = (color, wainscot) => {
    rect(0, 0, size.width, size.height, color);
    if (wainscot) {
      rect(0, 0, size.width, 1.0, wainscot);
      rect(0, 1.0, size.width, 0.04, 'rgba(255,255,255,0.25)');
      for (let x = 0; x < size.width - 0.01; x += size.width / 24) rect(x, 0, 0.012, 1.0, 'rgba(0,0,0,0.22)');
    }
    rect(0, 0, size.width, 0.12, 'rgba(0,0,0,0.35)');
  };
  const tiles = (color, y0, y1, grout = 'rgba(0,0,0,0.16)') => {
    rect(0, y0, size.width, y1 - y0, color);
    const step = size.width / 36;
    for (let y = y0, row = 0; y < y1; y += 0.075, row++) {
      rect(0, y, size.width, 0.008, grout);
      for (let x = (row % 2) * step / 2; x < size.width; x += step) rect(x, y, 0.01, 0.075, grout);
    }
  };
  const menuBoard = (x, y, w, h, title, back = '#1a1c1b') => {
    box(x - 0.03, y - 0.03, w + 0.06, h + 0.06, '#5a4a38');
    rect(x, y, w, h, back);
    text(title, x + w / 2, y + h - 0.09, 0.11, '#ffe9b8', '700 $ serif', w * 0.9);
    for (let line = y + h - 0.22; line > y + 0.05; line -= 0.075) {
      for (const at of [0.06, 0.54]) {
        rect(x + w * at, line, w * between(0.16, 0.27), 0.028, 'rgba(255,250,235,0.85)');
        rect(x + w * (at + 0.33), line, w * 0.06, 0.028, 'rgba(255,215,130,0.95)');
      }
    }
  };
  const picture = (x, y, w, h) => {
    box(x - 0.025, y - 0.025, w + 0.05, h + 0.05, pick(['#2a2420', '#8a6a3c', '#d8d4ca']));
    const hue = pick([20, 35, 200, 210, 150]);
    rect(x, y, w, h, hsl(hue, 35, 62));
    rect(x, y, w, h * between(0.3, 0.55), hsl(hue + 20, 35, 34));
    disc(x + w * between(0.3, 0.7), y + h * 0.6, w * 0.16, h * 0.16, hsl(hue + 180, 40, 66));
  };
  const mirror = (x, y, w, h) => {
    box(x - 0.03, y - 0.03, w + 0.06, h + 0.06, '#6d655a');
    rect(x, y, w, h, '#a9b7ba');
    shape([[x + w * 0.1, y], [x + w * 0.35, y], [x + w * 0.8, y + h], [x + w * 0.55, y + h]], 'rgba(255,255,255,0.3)');
    shade(x, y, w, h, 0, 0.35);
  };
  const garment = (x, y, w, h, color) => {
    rect(x + w / 2 - 0.006, y + h - 0.02, 0.012, 0.07, '#a9adb0');
    shape([[x + w * 0.36, y + h], [x + w * 0.64, y + h], [x + w, y + h * 0.82], [x + w * 0.86, y], [x + w * 0.14, y], [x, y + h * 0.82]], color);
    shape([[x + w * 0.7, y + h * 0.9], [x + w, y + h * 0.82], [x + w * 0.86, y], [x + w * 0.66, y]], 'rgba(0,0,0,0.28)');
    rect(x + w * 0.48, y, w * 0.025, h * 0.95, 'rgba(0,0,0,0.25)');
  };
  // Clothes seen edge on, side by side on a rail
  const rail = (x, y, w, h, colors) => {
    rect(x, y + h, w, 0.03, '#b4b8ba');
    for (let at = x + 0.03; at < x + w - 0.06;) {
      const wide = between(0.035, 0.075), long = h * between(0.72, 0.98), c = pick(colors);
      rect(at, y + h - long, wide, long, c);
      rect(at + wide * 0.65, y + h - long, wide * 0.35, long, 'rgba(0,0,0,0.32)');
      at += wide + 0.004;
    }
  };
  const bouquet = (x, y, w, h, pot) => {
    const hue = pick([345, 0, 45, 280, 320, 25, 55]);
    if (pot) box(x + w * 0.2, y, w * 0.6, h * 0.42, pick(['#6b7274', '#8a4f35', '#33443a', '#c9c5bb']));
    for (let i = 0; i < 14; i++) disc(x + w * between(0.05, 0.95), y + h * between(0.38, 0.78), w * 0.11, h * 0.09, hsl(between(95, 140), 38, between(14, 32)));
    for (let i = 0; i < 26; i++) {
      const a = between(0, Math.PI), r = Math.sqrt(rand());
      disc(x + w * (0.5 + Math.cos(a) * r * 0.46), y + h * (0.56 + Math.sin(a) * r * 0.4), w * 0.065, w * 0.065, hsl(hue + between(-14, 14), 72, between(42, 80)));
    }
  };
  const plant = (x, y, w, h) => {
    box(x + w * 0.3, y, w * 0.4, h * 0.28, pick(['#8a4f35', '#d5d0c5', '#3b3f40']));
    for (let i = 0; i < 16; i++) {
      const lean = between(-0.5, 0.5), high = h * between(0.6, 1), cx = x + w / 2;
      shape([[cx - 0.01, y + h * 0.26], [cx + w * lean * 0.55 - 0.025, y + high * 0.72], [cx + w * lean, y + high], [cx + w * lean * 0.65 + 0.025, y + high * 0.66], [cx + 0.01, y + h * 0.26]], hsl(between(90, 135), 38, between(17, 38)));
    }
  };
  const person = (x, y, h, color, seated = false) => {
    const skin = pick(['#c99a78', '#8a5b3f', '#e0b596', '#5d3b29', '#b98058']), hair = pick(['#1a1512', '#3a2417', '#6b4a2b', '#8b8680']);
    const u = h / 1.72, s = seated ? 0.42 : 0;
    const Y = (v) => y + (v - s) * u;
    if (!seated) {
      shape([[x - 0.15 * u, Y(0.9)], [x + 0.15 * u, Y(0.9)], [x + 0.13 * u, Y(0)], [x + 0.03 * u, Y(0)], [x, Y(0.7)], [x - 0.03 * u, Y(0)], [x - 0.13 * u, Y(0)]], pick(['#23262c', '#3b4352', '#4a4038']));
    }
    shape([[x - 0.07 * u, Y(1.45)], [x + 0.07 * u, Y(1.45)], [x + 0.22 * u, Y(1.36)], [x + 0.27 * u, Y(0.95)], [x + 0.18 * u, Y(0.95)], [x + 0.16 * u, Y(0.85)], [x - 0.16 * u, Y(0.85)], [x - 0.18 * u, Y(0.95)], [x - 0.27 * u, Y(0.95)], [x - 0.22 * u, Y(1.36)]], color);
    shape([[x + 0.06 * u, Y(1.43)], [x + 0.22 * u, Y(1.36)], [x + 0.27 * u, Y(0.95)], [x + 0.18 * u, Y(0.95)], [x + 0.14 * u, Y(0.85)], [x + 0.05 * u, Y(0.85)]], 'rgba(0,0,0,0.2)');
    rect(x - 0.045 * u, Y(1.42), 0.09 * u, 0.1 * u, skin);
    disc(x, Y(1.6), 0.085 * u, 0.115 * u, skin);
    disc(x, Y(1.66), 0.092 * u, 0.075 * u, hair);
    disc(x - 0.225 * u, Y(0.92), 0.04 * u, 0.05 * u, skin);
    disc(x + 0.225 * u, Y(0.92), 0.04 * u, 0.05 * u, skin);
  };
  const counter = (x, w, h, front, topColor, glassFront) => {
    box(x, 0, w, h, front);
    if (glassFront) {
      rect(x + 0.05, 0.35, w - 0.1, h - 0.45, '#f1e6c8');
      for (const y of [0.35, 0.35 + (h - 0.45) / 2]) {
        for (let at = x + 0.1; at < x + w - 0.3;) at += goods[glassFront](at, y + 0.02, (h - 0.45) / 2 - 0.05);
        rect(x + 0.05, y, w - 0.1, 0.02, '#a7aeb0');
      }
    } else {
      for (let at = x + 0.08; at < x + w - 0.3; at += 0.62) rect(at, 0.14, Math.min(0.54, x + w - at - 0.08), h - 0.3, 'rgba(0,0,0,0.16)');
    }
    rect(x - 0.03, h, w + 0.06, 0.05, topColor);
    rect(x - 0.03, h + 0.04, w + 0.06, 0.01, 'rgba(255,255,255,0.5)');
  };
  const register = (x, y) => {
    box(x, y, 0.3, 0.1, '#2a2c2e');
    box(x + 0.04, y + 0.1, 0.24, 0.2, '#1c1e20');
    rect(x + 0.06, y + 0.13, 0.17, 0.14, '#9fc4d8');
  };
  const table = (x, cloth) => {
    rect(x + 0.36, 0, 0.06, 0.72, '#2a2622');
    rect(x + 0.2, 0, 0.38, 0.04, '#2a2622');
    if (cloth) shape([[x, 0.76], [x + 0.78, 0.76], [x + 0.74, 0.45], [x + 0.04, 0.45]], cloth);
    rect(x, 0.72, 0.78, 0.045, cloth ? '#ffffff' : '#9a6f43');
    for (const side of [-0.32, 0.72]) {
      const at = x + side;
      rect(at, 0.44, 0.36, 0.05, '#3a2a1e');
      rect(side < 0 ? at : at + 0.32, 0, 0.04, 0.92, '#3a2a1e');
      rect(side < 0 ? at + 0.32 : at, 0, 0.035, 0.46, '#2c2018');
    }
    rect(x + 0.15, 0.765, 0.07, 0.11, 'rgba(230,240,245,0.85)');
    rect(x + 0.5, 0.765, 0.09, 0.09, '#d9c9a0');
  };
  const poster = (x, y, w, h, color, lines) => {
    rect(x, y, w, h, color[0]);
    lines.forEach((line, i) => text(line, x + w / 2, y + h * (1 - (i + 0.6) / (lines.length + 0.2)), h / (lines.length + 0.6) * (i ? 0.55 : 0.85), color[1], '800 $ sans-serif', w * 0.88));
  };
  // Lettering of bent tubes: a coloured haze with a pale core
  const neon = (words, x, y, h, color, font = 'italic 700 $ sans-serif') => {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = h * sy * 0.35;
    text(words, x, y, h, color, font);
    ctx.shadowBlur = 0;
    text(words, x, y, h * 0.985, 'rgba(255,255,255,0.45)', font.replace('700', '400'));
    ctx.restore();
  };
  // The floor of the window, `h` above its sill
  const platform = (color, h = 0.12) => {
    rect(0, 0, size.width, h, color);
    rect(0, h - 0.015, size.width, 0.015, 'rgba(255,255,255,0.35)');
    return h;
  };
  const line = (kinds, y, h, from = 0.05, to = size.width - 0.4, gap = 0.04) => {
    for (let at = from; at < to; at += gap) at += goods[pick(kinds)](at, y, h);
  };
  return { rand, between, pick, rect, disc, shape, shade, text, box, goods, shelves, plaster, tiles, menuBoard, picture, mirror, garment, rail,
    bouquet, plant, person, counter, register, table, poster, neon, platform, line };
}

const WEAR = ['#1f2937', '#5b2333', '#d8cfbd', '#39423a', '#7a5a3a', '#8b97a3', '#1b1a1c', '#b5533c', '#3d5a80'];

const washer = (p, x, y) => {
  p.box(x, y, 0.66, 0.92, '#d4d8da');
  p.rect(x + 0.05, y + 0.76, 0.54, 0.11, '#5d6b75');
  p.disc(x + 0.32, y + 0.4, 0.24, 0.25, '#8c969c');
  p.disc(x + 0.32, y + 0.4, 0.19, 0.2, '#1c2529');
  p.disc(x + 0.3, y + 0.35, 0.13, 0.1, hsl(p.pick(PACKS), 30, 48));
};
const barberChair = (p, x) => {
  p.rect(x + 0.24, 0, 0.12, 0.4, '#9ea4a8');
  p.rect(x + 0.08, 0, 0.44, 0.06, '#c5cacd');
  p.box(x, 0.4, 0.62, 0.16, '#7a1c1c');
  p.box(x + 0.06, 0.52, 0.5, 0.62, '#8d2323');
  p.box(x + 0.16, 1.14, 0.3, 0.17, '#7a1c1c');
  p.rect(x - 0.03, 0.62, 0.09, 0.07, '#c5cacd');
  p.rect(x + 0.56, 0.62, 0.09, 0.07, '#c5cacd');
};
const mannequin = (p, x, y, color, trousers) => {
  p.rect(x - 0.01, y, 0.02, 0.8, '#8f9497');
  p.rect(x - 0.13, y, 0.26, 0.02, '#8f9497');
  if (trousers) p.shape([[x - 0.15, y + 0.82], [x + 0.15, y + 0.82], [x + 0.12, y + 0.08], [x + 0.03, y + 0.08], [x, y + 0.6], [x - 0.03, y + 0.08], [x - 0.12, y + 0.08]], trousers);
  p.garment(x - 0.24, y + 0.7, 0.48, 0.66, color);
  p.rect(x - 0.035, y + 1.34, 0.07, 0.09, '#d9cbb8');
  p.disc(x, y + 1.51, 0.075, 0.11, '#d9cbb8');
};

// What each trade has on its walls, on its floor and in its window
const SCENES = {
  deli: {
    walls(p) {
      p.plaster('#d8d2c0');
      p.shelves(0, 0.1, 3.2, 2.35, 5, ['pack', 'can', 'jar', 'pack'], { back: '#77736a', board: '#c9c9c4' });
      // Drinks refrigerators
      for (const x of [3.25, 3.95, 4.65]) {
        p.box(x, 0, 0.67, 2.35, '#23282b');
        p.rect(x + 0.05, 0.18, 0.57, 1.82, '#e6f1f4');
        for (let row = 0; row < 5; row++) {
          for (let at = x + 0.07; at < x + 0.55; at += 0.068) p.rect(at, 0.2 + row * 0.36, 0.05, 0.27, hsl(p.pick(PACKS), 55, p.between(28, 50)));
          p.rect(x + 0.05, 0.18 + row * 0.36, 0.57, 0.02, '#87959b');
        }
        p.rect(x + 0.05, 2.08, 0.57, 0.2, p.pick(['#b3202a', '#1b55a0', '#1e7d4a']));
      }
      p.menuBoard(0.4, 2.5, 2.3, 0.55, 'HEROS & SANDWICHES', '#7c1d1a');
    },
    floor(p) {
      p.person(1.5, 0.12, 1.72, '#dcdcd6');
      p.counter(0.4, 2.5, 0.98, '#9ca2a4', '#d8dad8', 'loaf');
      p.register(2.4, 1.03);
      p.shelves(3.5, 0, 1.3, 1.35, 4, ['pack', 'can'], { back: '#5c5a55', board: '#b9bab6' });
    },
    window(p) {
      const y = p.platform('#8a857a');
      p.line(['pack', 'can', 'jar'], y, 0.3);
      p.neon('OPEN', 0.93, 1.45, 0.24, '#ff4438');
      p.poster(2, 0.95, 0.42, 0.6, ['#f3cf2c', '#b01818'], ['COLD', 'BEER']);
      p.poster(2.73, 1.05, 0.36, 0.5, ['#f4f1e6', '#1b4d9b'], ['ATM', 'INSIDE']);
      p.poster(4, 0.9, 0.6, 0.42, ['#c0261f', '#ffffff'], ['EGG & CHEESE', 'ON A ROLL', '$5.50']);
    }
  },
  cafe: {
    walls(p) {
      p.tiles('#e6e2d6', 0, 3.2);
      p.shelves(0.3, 1.25, 2.2, 1.95, 2, ['jar', 'pack'], { back: '#6d4d33', board: '#b48a5c' });
      p.menuBoard(0.4, 2.2, 1.9, 0.75, 'COFFEE');
      p.menuBoard(2.7, 2.2, 1.9, 0.75, 'BAKERY');
      p.shelves(2.7, 1.0, 2.0, 1.95, 3, ['loaf'], { back: '#5c422d', board: '#b48a5c' });
      p.rect(0, 0, 5.34, 0.95, '#4b3a2c');
    },
    floor(p) {
      p.person(0.75, 0.12, 1.7, '#3a4a3f');
      p.counter(0.2, 2.6, 1.02, '#5a3f2a', '#d9d2c4', 'loaf');
      p.box(1.5, 1.07, 0.62, 0.4, '#b7bcbe');
      p.rect(1.56, 1.12, 0.45, 0.12, '#26292b');
      p.table(3.7);
      p.person(4.6, 0.02, 1.7, '#7c8fa1', true);
    },
    window(p) {
      const y = p.platform('#7b5a3c', 0.18);
      p.line(['loaf'], y, 0.2, 0.1, 3.3, 0.06);
      p.plant(3.73, y, 0.5, 0.75);
      p.neon('coffee', 1.6, 1.5, 0.3, '#ffb14a', 'italic 700 $ cursive');
      p.poster(4.6, 1.0, 0.34, 0.46, ['#26231f', '#f2e8d2'], ['HOURS', '7AM - 7PM', 'EVERY DAY']);
    }
  },
  books: {
    walls(p) {
      p.plaster('#7d6a55');
      for (let i = 0; i < 4; i++) p.shelves(i * 4 / 3 + 0.01, 0.1, 1.31, 2.55, 7, ['book'], { back: '#3a2a1d', board: '#7a5534' });
      for (let i = 0; i < 4; i++) p.picture(i * 4 / 3 + 0.4, 2.68, 0.5, 0.34);
    },
    floor(p) {
      p.shelves(0.3, 0, 1.6, 1.25, 4, ['book'], { back: '#3a2a1d', board: '#8a6240' });
      p.person(2.5, 0, 1.76, '#5b4a6b');
      p.box(3.3, 0, 1.5, 0.72, '#7a5534');
      for (let x = 3.35; x < 4.6; x += 0.3) for (let i = 0; i < 5; i++) p.rect(x, 0.72 + i * 0.045, 0.24, 0.04, hsl(p.pick(PACKS), 45, p.between(30, 60)));
    },
    window(p) {
      const y = p.platform('#6b4a2e', 0.1);
      for (let x = 0.12; x < 5; x += 0.37) {
        const h = p.between(0.26, 0.36), hue = p.pick(PACKS);
        p.box(x, y, 0.24, h, hsl(hue, 50, p.between(28, 60)));
        p.rect(x + 0.03, y + h * 0.6, 0.15, h * 0.16, hsl(hue, 20, 88));
        p.rect(x + 0.05, y + h * 0.25, 0.1, h * 0.05, hsl(hue, 20, 80));
      }
      p.neon('BOOKS', 1.2, 1.5, 0.26, '#6fb7ff', '700 $ serif');
      p.poster(3.2, 0.95, 0.44, 0.62, ['#e9e2cc', '#23211e'], ['RECORDS', 'BOUGHT', '& SOLD']);
    }
  },
  cleaners: {
    walls(p) {
      p.plaster('#cfd8d4', '#93a59f');
      p.rail(0, 1.15, 5.34, 1.15, ['#e8ebec', '#c9d3d8', '#29303b', '#5e6670', '#d8d4c6', '#8494a5', '#f3f3f1']);
      p.poster(0.7, 2.5, 1.7, 0.45, ['#1b4d8c', '#ffffff'], ['SAME DAY SERVICE']);
      p.poster(3.2, 2.5, 1.5, 0.45, ['#f2f0e8', '#b3211e'], ['ALTERATIONS']);
    },
    floor(p) {
      p.person(1.7, 0.1, 1.64, '#6f8fae');
      p.counter(0.3, 3.1, 1.02, '#b9b1a0', '#e8e6df');
      p.register(2.7, 1.07);
      for (let i = 0; i < 3; i++) p.box(0.5 + i * 0.36, 1.07, 0.31, 0.12 + i * 0.05, p.pick(['#e7eef4', '#c6d6e6', '#f0ebdf']));
      p.rail(3.9, 0.55, 1.2, 1.15, ['#e8ebec', '#29303b', '#c9d3d8']);
    },
    window(p) {
      const y = p.platform('#a7a298', 0.08);
      p.plant(0.27, y, 0.42, 0.7);
      p.poster(1.33, 0.75, 0.62, 0.78, ['#f6f4ec', '#1b4d8c'], ['SHIRTS', '$2.95', 'EACH']);
      p.garment(2.93, 0.55, 0.52, 0.85, '#29303b');
      p.garment(3.8, 0.6, 0.5, 0.8, '#eceef0');
      p.neon('CLEANERS', 2.53, 1.72, 0.2, '#58c7ff');
    }
  },
  flowers: {
    walls(p) {
      p.plaster('#a9b39a', '#5f6d57');
      for (const y of [0.1, 0.85, 1.6]) {
        p.rect(0, y - 0.05, 5.34, 0.05, '#7a5b3c');
        for (let i = 0; i < 12; i++) p.bouquet(i * 4 / 9 + 0.02, y, 0.42, 0.66, true);
      }
      for (let i = 0; i < 6; i++) p.plant(i * 8 / 9 + 0.1, 2.35, 0.6, 0.6);
    },
    floor(p) {
      for (let i = 0; i < 5; i++) p.bouquet(0.15 + i * 0.55, 0, 0.52, 0.95, true);
      p.person(3.4, 0.05, 1.68, '#4d6b4a');
      p.counter(2.95, 1.5, 0.95, '#6d5338', '#c9b28c');
      p.bouquet(3.85, 1.0, 0.42, 0.6, true);
    },
    window(p) {
      const y = p.platform('#5d4630', 0.06);
      for (let i = 0; i < 9; i++) p.bouquet(i * 0.58 + 0.04, y, p.between(0.42, 0.55), p.between(0.6, 0.95), true);
      p.neon('Flowers', 2.67, 1.55, 0.3, '#ff6fa8', 'italic 700 $ cursive');
    }
  },
  hardware: {
    walls(p) {
      p.plaster('#b8a988');
      p.rect(0, 1.45, 5.34, 1.35, '#9b7d52');
      for (let y = 1.5; y < 2.7; y += 0.42) for (let x = 0.05; x < 5.1;) x += p.goods.tool(x, y, 0.38) + 0.03;
      p.shelves(0, 0.05, 2.66, 1.42, 4, ['paint'], { back: '#55504a', board: '#a8a9a5' });
      p.shelves(2.67, 0.05, 2.66, 1.42, 4, ['pack', 'can', 'tool'], { back: '#55504a', board: '#a8a9a5' });
    },
    floor(p) {
      p.shelves(0.2, 0, 1.9, 1.5, 4, ['paint', 'pack', 'tool'], { back: '#4d4943', board: '#c2782c' });
      p.person(3.5, 0.1, 1.78, '#a33a2c');
      p.counter(2.9, 1.7, 1.0, '#7d6443', '#b99b6b');
      p.register(3.95, 1.05);
    },
    window(p) {
      const y = p.platform('#6f675a', 0.1);
      p.line(['paint', 'tool', 'pack'], y, 0.36);
      for (let i = 0; i < 4; i++) p.rect(1.9 + i * 0.09, y, 0.03, 1.25, p.pick(['#b98b52', '#c8371f', '#2f6db0']));
      p.poster(0.67, 0.95, 0.6, 0.5, ['#e4b01c', '#1c1a17'], ['KEYS', 'MADE']);
      p.poster(3.87, 0.95, 0.7, 0.42, ['#b3211e', '#ffffff'], ['LOCKSMITH', '24 HOURS']);
    }
  },
  pizza: {
    walls(p) {
      p.tiles('#efeadc', 0, 3.2);
      p.rect(0, 1.05, 5.34, 0.1, '#a82a21');
      // The oven's doors
      p.box(0.5, 0.5, 2.0, 1.35, '#a7adaf');
      for (const y of [0.65, 1.22]) { p.box(0.62, y, 1.76, 0.42, '#7c8385'); p.rect(0.8, y + 0.32, 1.4, 0.03, '#d5dadb'); }
      p.rect(0.72, 1.3, 1.5, 0.1, '#ff9a3c');
      p.menuBoard(0.4, 2.15, 2.2, 0.8, 'PIZZA', '#8c1d18');
      p.menuBoard(2.95, 2.15, 1.9, 0.8, 'HEROS', '#17442f');
      p.picture(3.1, 1.3, 0.5, 0.5); p.picture(3.95, 1.3, 0.6, 0.45);
    },
    floor(p) {
      p.person(1.1, 0.12, 1.76, '#f0eee6');
      p.counter(0.2, 2.7, 1.05, '#a82a21', '#d9dcda', 'loaf');
      for (let i = 0; i < 4; i++) {
        p.disc(0.6 + i * 0.6, 1.17, 0.26, 0.05, '#c98a3e');
        p.disc(0.6 + i * 0.6, 1.18, 0.22, 0.038, p.pick(['#d8532a', '#e9b64a', '#cf4526']));
      }
      p.table(3.8);
    },
    window(p) {
      const y = p.platform('#a82a21', 0.08);
      for (let i = 0; i < 9; i++) for (let k = 0; k < 4 + i * 5 % 7; k++) p.box(0.1 + i * 0.58, y + k * 0.05, 0.42, 0.044, k % 2 ? '#e8dfca' : '#dcd0b5');
      p.neon('PIZZA', 1.27, 1.45, 0.32, '#ff3b2e');
      p.poster(3.07, 0.85, 0.5, 0.66, ['#17442f', '#fff3d0'], ['SLICE', '$3.00']);
      p.neon('OPEN', 4.53, 1.5, 0.18, '#4ad0ff');
    }
  },
  nails: {
    walls(p) {
      p.plaster('#e7c9cb');
      p.shelves(0.2, 1.2, 2.2, 2.2, 6, ['polish'], { back: '#f4eeee', board: '#ffffff' });
      p.mirror(2.75, 1.0, 1.0, 1.25); p.mirror(4.1, 1.0, 1.0, 1.25);
      p.text('manicure  pedicure  spa', 2.66, 2.72, 0.24, '#b04a6c', 'italic 700 $ cursive', 4.6);
    },
    floor(p) {
      for (let i = 0; i < 3; i++) {
        const x = 0.2 + i * 1.75;
        p.person(x + 0.3, 0.05, 1.66, p.pick(['#c46f8d', '#1f1f22', '#7ca4a8']), true);
        p.box(x + 0.1, 0, 0.95, 0.72, '#f0ebe6');
        p.rect(x + 0.06, 0.72, 1.03, 0.04, '#ffffff');
        p.box(x + 0.7, 0.76, 0.22, 0.14, '#d78ba4');
        p.rect(x + 0.42, 0.76, 0.02, 0.3, '#c9ccce'); p.disc(x + 0.47, 1.06, 0.09, 0.03, '#fff6dc');
      }
    },
    window(p) {
      const y = p.platform('#efe6e2', 0.06);
      p.plant(0.2, y, 0.45, 0.9); p.plant(4.47, y, 0.45, 0.8);
      p.poster(1.33, 0.65, 0.55, 0.8, ['#d1587f', '#ffffff'], ['MANI', 'PEDI', '$45']);
      p.neon('NAILS', 3.33, 1.45, 0.3, '#ff5fb0');
    }
  },
  wine: {
    walls(p) {
      p.plaster('#5b4433');
      for (let i = 0; i < 3; i++) p.shelves(i * 16 / 9 + 0.01, 0.1, 1.75, 2.6, 6, ['bottle'], { back: '#2c1f17', board: '#8a6238' });
      p.rect(0, 2.68, 5.34, 0.3, '#3a1518');
      for (const [i, w] of ['REDS', 'WHITES', 'SPIRITS'].entries()) p.text(w, i * 16 / 9 + 0.9, 2.83, 0.2, '#e8c680', '700 $ serif');
    },
    floor(p) {
      for (let i = 0; i < 4; i++) {
        p.box(0.2 + i * 0.52, 0, 0.48, 0.5, '#a9824d');
        for (let at = 0.24 + i * 0.52; at < 0.6 + i * 0.52;) at += p.goods.bottle(at, 0.5, 0.36);
      }
      p.person(3.4, 0.1, 1.74, '#39423a');
      p.counter(2.8, 1.9, 1.02, '#4a2f1f', '#8a6238');
      p.register(4.1, 1.07);
    },
    window(p) {
      const y = p.platform('#5a3c26', 0.3);
      p.line(['bottle'], y, 0.36, 0.05, 5.2, 0.05);
      p.line(['bottle'], 0, 0.3, 0.05, 5.1, 0.12);
      p.neon('WINE', 1, 1.5, 0.28, '#d65cff', 'italic 700 $ serif');
      p.neon('LIQUOR', 3.87, 1.5, 0.28, '#ff4438');
    }
  },
  pharmacy: {
    walls(p) {
      p.plaster('#e4ebea');
      p.shelves(0, 0.1, 5.34, 2.2, 6, ['pack', 'pack', 'jar'], { back: '#c3cdcd', board: '#f2f5f5' });
      p.rect(0, 2.32, 5.34, 0.4, '#1f7a5c');
      p.text('PRESCRIPTIONS', 1.4, 2.52, 0.24, '#ffffff'); p.text('HEALTH & BEAUTY', 4.0, 2.52, 0.24, '#ffffff', undefined, 2.2);
    },
    floor(p) {
      p.shelves(0.2, 0, 2.0, 1.45, 4, ['pack', 'jar'], { back: '#b8c2c2', board: '#eef1f1' });
      p.person(3.7, 0.12, 1.7, '#f4f6f6');
      p.counter(2.8, 2.0, 1.02, '#dfe5e4', '#1f7a5c');
      p.register(4.2, 1.07);
    },
    window(p) {
      const y = p.platform('#d5dbda', 0.1);
      p.line(['pack', 'jar'], y, 0.36);
      p.rect(0.62, 1.4, 0.12, 0.4, '#46ff9a'); p.rect(0.48, 1.54, 0.4, 0.12, '#46ff9a');
      p.poster(2, 0.8, 0.56, 0.72, ['#f7f9f8', '#1f7a5c'], ['FLU', 'SHOTS', 'TODAY']);
      p.poster(3.87, 0.85, 0.7, 0.5, ['#1d5fa8', '#ffffff'], ['SALE', '2 FOR 1']);
    }
  },
  laundromat: {
    walls(p) {
      p.plaster('#d3dbd8');
      p.rect(0, 0, 5.34, 2.15, '#8fa3a8');
      for (let i = 0; i < 8; i++) { washer(p, i * 2 / 3 + 0.003, 0.1); washer(p, i * 2 / 3 + 0.003, 1.1); }
      p.poster(0.6, 2.35, 1.6, 0.45, ['#1b6aa8', '#ffffff'], ['LAST WASH 9 PM']);
      p.poster(3.1, 2.35, 1.6, 0.45, ['#f5c51e', '#20201e'], ['WASH & FOLD']);
    },
    floor(p) {
      for (let i = 0; i < 4; i++) washer(p, 0.15 + i * 0.68, 0);
      p.person(3.5, 0, 1.72, '#8b97a3');
      p.box(3.9, 0.72, 1.3, 0.05, '#d6d3ca'); p.rect(4.0, 0, 0.05, 0.72, '#8d9296'); p.rect(5.05, 0, 0.05, 0.72, '#8d9296');
      p.goods.folded(4.05, 0.77, 0.3); p.goods.folded(4.55, 0.77, 0.25);
    },
    window(p) {
      const y = p.platform('#b9c2c2', 0.05);
      p.poster(0.67, 0.75, 0.75, 0.6, ['#f7f7f2', '#1b6aa8'], ['WASH', '$3.75']);
      p.neon('OPEN', 2.67, 1.5, 0.24, '#ff4438');
      p.poster(3.87, 0.8, 0.6, 0.5, ['#f5c51e', '#20201e'], ['DROP OFF', 'SERVICE']);
      p.plant(2.27, y, 0.4, 0.6);
    }
  },
  optician: {
    walls(p) {
      p.plaster('#e9e8e3');
      for (const x of [0.1, 2.77]) p.shelves(x, 0.95, 1.5, 2.35, 7, ['glasses'], { back: '#fbfaf5', board: '#dcd9cf' });
      p.mirror(1.85, 1.05, 0.62, 1.2); p.mirror(4.5, 1.05, 0.62, 1.2);
      p.rect(0, 0, 5.34, 0.9, '#8b9aa3');
      p.text('EYE EXAMS', 2.66, 2.72, 0.24, '#26455c', '700 $ sans-serif');
    },
    floor(p) {
      p.person(1.2, 0.1, 1.7, '#f4f6f6');
      p.counter(0.3, 2.2, 0.96, '#c4b8a2', '#f3f1ea', 'glasses');
      p.person(4.2, 0, 1.7, '#5b2333');
    },
    window(p) {
      const y = p.platform('#e2dfd6', 0.1);
      for (let x = 0.15; x < 5; x += 0.68) { p.box(x, y, 0.42, p.between(0.12, 0.34), '#f6f4ee'); p.goods.glasses(x + 0.11, y + 0.3, 0.2); }
      p.neon('EYES', 1.07, 1.5, 0.26, '#58c7ff');
      p.poster(3.07, 0.75, 0.95, 0.7, ['#26455c', '#ffffff'], ['SECOND PAIR', 'FREE']);
    }
  },
  shoes: {
    walls(p) {
      p.plaster('#a99274');
      p.shelves(0, 0.4, 5.34, 2.4, 7, ['shoe'], { back: '#5b4431', board: '#a37a4c' });
      p.text('HEELS  SOLES  SHINE', 2.66, 2.72, 0.24, '#4a2413', '700 $ serif');
    },
    floor(p) {
      p.person(1.0, 0.1, 1.72, '#6b5134');
      p.counter(0.3, 2.3, 1.0, '#5b4128', '#9a7447', 'shoe');
      p.box(3.6, 0, 1.4, 0.42, '#5a1e1a'); p.box(3.6, 0.42, 1.4, 0.4, '#742822');
    },
    window(p) {
      const y = p.platform('#7b5b3a', 0.1);
      p.line(['shoe'], y, 0.2, 0.05, 5, 0.08);
      p.rect(0, 0.42, 5.34, 0.025, '#b7a88e');
      p.line(['shoe'], 0.445, 0.2, 0.2, 5, 0.12);
      p.neon('SHOE REPAIR', 2.53, 1.55, 0.2, '#ff5a3c');
      p.poster(4.27, 0.85, 0.5, 0.45, ['#f2ead4', '#3a2010'], ['WHILE', 'YOU WAIT']);
    }
  },
  restaurant: {
    walls(p) {
      p.plaster('#8c3f33', '#4a2b20');
      for (let i = 0; i < 4; i++) p.picture(i * 4 / 3 + 0.35, 1.55, p.between(0.5, 0.75), 0.5);
      for (let i = 0; i < 4; i++) {
        const x = i * 4 / 3 + 0.12;
        p.disc(x, 2.0, 0.14, 0.18, 'rgba(255,200,110,0.4)'); p.disc(x, 2.0, 0.07, 0.1, '#fff0c4');
      }
      p.shelves(1.8, 2.3, 1.75, 2.8, 1, ['bottle'], { back: '#3a1c15', board: '#a5713c' });
    },
    floor(p) {
      for (let i = 0; i < 3; i++) {
        const x = 0.5 + i * 1.78;
        if (i !== 1) p.person(x - 0.15, 0.02, 1.7, p.pick(WEAR), true);
        if (i !== 2) p.person(x + 0.93, 0.02, 1.7, p.pick(WEAR), true);
        p.table(x, '#efe6d6');
      }
    },
    window(p) {
      const y = p.platform('#4a2b20', 0.08);
      p.plant(0.13, y, 0.5, 0.95); p.plant(4.4, y, 0.55, 0.85);
      // A café curtain on a brass rail
      p.rect(0.85, 0.85, 3.4, 0.02, '#c9a24a');
      for (let x = 0.85; x < 4.22; x += 0.08) p.rect(x, y, 0.08, 0.77, hsl(38, 25, p.between(62, 84)));
      p.neon('OPEN', 1.6, 1.5, 0.2, '#ff4438');
      p.poster(3.2, 1.0, 0.42, 0.6, ['#f3ead6', '#5a1e1a'], ['MENU', 'LUNCH', '$14.95']);
    }
  },
  clothing: {
    walls(p) {
      p.plaster('#d9d2c6');
      p.rail(0.1, 0.35, 2.4, 1.05, WEAR); p.rail(0.1, 1.6, 2.4, 0.85, WEAR);
      p.shelves(2.75, 0.3, 1.3, 2.35, 6, ['folded'], { back: '#a89c88', board: '#efe9dd' });
      p.mirror(4.3, 0.35, 0.75, 1.95);
    },
    floor(p) {
      p.box(0.4, 0, 1.4, 0.75, '#8b6a48'); for (let i = 0; i < 4; i++) p.goods.folded(0.5 + i * 0.32, 0.75, 0.25);
      p.rail(2.3, 0.4, 1.2, 1.0, WEAR); p.rect(2.32, 0, 0.03, 1.4, '#a9adb0'); p.rect(3.45, 0, 0.03, 1.4, '#a9adb0');
      p.person(4.4, 0, 1.7, '#b5533c');
    },
    window(p) {
      const y = p.platform('#cfc8ba', 0.1);
      mannequin(p, 0.67, y, '#1f2937', '#5e6670'); mannequin(p, 1.67, y, '#b5533c', '#1b1a1c'); mannequin(p, 3.87, y, '#d8cfbd', '#3d5a80');
      p.box(2.4, y, 0.55, 0.4, '#efece4'); p.goods.shoe(2.48, y + 0.4);
      p.poster(4.47, 0.95, 0.42, 0.55, ['#b3211e', '#ffffff'], ['SALE', '50%']);
    }
  },
  barber: {
    walls(p) {
      p.plaster('#e3dfd2', '#23303f');
      for (let i = 0; i < 4; i++) {
        const x = i * 4 / 3;
        p.mirror(x + 0.18, 1.15, 0.95, 1.15);
        p.rect(x + 0.1, 0.92, 1.12, 0.06, '#d9d9d4');
        for (let at = x + 0.15; at < x + 1.05;) at += p.goods.jar(at, 0.98, 0.3) + 0.05;
      }
      p.rect(0, 2.5, 5.34, 0.12, '#a82a21');
    },
    floor(p) {
      for (let i = 0; i < 3; i++) barberChair(p, 0.3 + i * 1.7);
      p.person(0.62, 0.35, 1.62, '#e9e9e6', true);
      p.person(1.35, 0, 1.76, '#23262c');
    },
    window(p) {
      const y = p.platform('#23303f', 0.06);
      p.plant(4.53, y, 0.45, 0.8);
      p.rect(0.3, 0.55, 0.2, 0.9, '#f4f4f0');
      for (let i = 0; i < 6; i++) p.shape([[0.3, 0.55 + i * 0.15], [0.5, 0.63 + i * 0.15], [0.5, 0.69 + i * 0.15], [0.3, 0.61 + i * 0.15]], i % 2 ? '#1f4fa8' : '#c4231f');
      p.neon('BARBER', 2, 1.45, 0.26, '#ff4438');
      p.poster(3.2, 0.75, 0.6, 0.6, ['#f3efe2', '#23303f'], ['HAIRCUT', '$28', 'WALK IN']);
    }
  }
};

let _texture = null;

/** The array texture of all layers (LAYERS). Colours are multiplied by their opacity, for blending them front to back. */
function getShopInteriors() {
  if (_texture) return _texture;
  const { width, height } = TILE, size = width * height * 4;
  const data = new Uint8Array(size * LAYERS.count);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const paint = (layer, scenes) => {
    ctx.clearRect(0, 0, width, height);
    scenes.forEach(([trade, part, area, top, tall]) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, top, width, tall);
      ctx.clip();
      SCENES[TRADES[trade]][part](createPainter(ctx, mulberry32(7919 * (trade + 1) + layer), area, top, tall));
      ctx.restore();
    });
    const { data: pixels } = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < size; i += 4) {
      const a = pixels[i + 3];
      if (a === 255 || a === 0) continue;
      const share = (a / 255) ** (1 / 2.2); // of colours that are still encoded as sRGB
      for (let c = 0; c < 3; c++) pixels[i + c] *= share;
    }
    data.set(pixels, layer * size);
  };
  for (let i = 0; i < TRADES.length; i++) {
    paint(LAYERS.walls + i, [[i, 'walls', WALLS, 0, height]]);
    paint(LAYERS.window + i, [[i, 'window', WINDOW, 0, height]]);
    if (i % 2 === 0) paint(LAYERS.floor + i / 2, [[i, 'floor', FLOOR, 0, height / 2], [i + 1, 'floor', FLOOR, height / 2, height / 2]]);
  }
  _texture = new THREE.DataArrayTexture(data, width, height, LAYERS.count);
  _texture.colorSpace = THREE.SRGBColorSpace;
  _texture.wrapS = THREE.RepeatWrapping;
  _texture.magFilter = THREE.LinearFilter;
  _texture.minFilter = THREE.LinearMipmapLinearFilter;
  _texture.generateMipmaps = true;
  _texture.needsUpdate = true;
  return _texture;
}

export { TRADES, TILE, WALLS, FLOOR, WINDOW, LAYERS, getShopInteriors };
