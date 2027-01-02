import { PI, Builder, stuff, clamp, lerp } from './modelling.js';
import { mulberry32 } from './random.js';

// What stands on New York's sidewalks, made in code: metres, y up from the pavement, x along the curb or the wall it stands by
// and +z towards the people walking past. Each has a shape for close by and a simpler one for further away.

const { cos, sin, sqrt, abs, max } = Math;

// What gives off light, in `finish.z`: a lamp after dark, or a screen at all hours
const GLOW = { LAMP: 1, SCREEN: 2 };

// Takes the colour of the instance. The rest are as they are.
const PAINT = stuff(0xffffff, 0.45, { paint: 1, metal: 0.1 }), FILM = stuff(0xffffff, 0.3, { paint: 1 }), PLYWOOD = stuff(0xffffff, 0.72, { paint: 1 }), FABRIC = stuff(0xffffff, 0.85, { paint: 1 });
const STEEL = stuff(0xc4c8ca, 0.28, { metal: 1 }), GALVANIZED = stuff(0x8d9294, 0.5, { metal: 0.8 }), IRON = stuff(0x26282a, 0.5, { metal: 0.5 }), BLACK = stuff(0x141516, 0.6);
const RUBBER = stuff(0x17171a, 0.85), DARK = stuff(0x0d0e0f, 0.7), PRINT = stuff(0xffffff, 0.6), BOARD = stuff(0x3a2b1f, 0.7);
const CONCRETE = stuff(0x9a958b, 0.9), SOIL = stuff(0x2a1e15, 1), WOOD = stuff(0x7a5a3c, 0.8), PLANK = stuff(0x8d7650, 0.85), CARTON = stuff(0x9a7f5c, 0.9), CARTON_EDGE = stuff(0x806848, 0.95);
const LAMP = stuff(0xfff0d0, 0.4, { glow: GLOW.LAMP }), SCREEN = stuff(0xffffff, 0.12, { glow: GLOW.SCREEN }), GLASS = stuff(0x1c2529, 0.08);

// ---- The picture with everything printed on them ------------------------------------------------------------------------

const PICTURE = 1024;
const at = (x, y, w, h) => [x / PICTURE, 1 - (y + h) / PICTURE, (x + w) / PICTURE, 1 - y / PICTURE];
// The lower half holds four of each side by side, of which an instance picks one (see sidewalk-objects.js). The lowest row is
// white, for whatever has nothing printed on it.
const PRINTS = {
  map: at(4, 4, 196, 372), poster: at(204, 4, 196, 372), bills: at(408, 4, 400, 72), permits: at(408, 84, 400, 124), mail: at(408, 216, 300, 100), litter: at(408, 324, 300, 60),
  tape: at(4, 384, 120, 120), parking: at(824, 4, 124, 190), button: at(956, 4, 64, 100),
  board: at(4, 516, 152, 220), menu: at(4, 740, 248, 124), page: at(4, 868, 92, 92), title: at(100, 868, 152, 48)
};

function paintSidewalkPrints(c) {
  const text = (str, x, y, font, fill, width) => { c.font = `${font} sans-serif`; c.fillStyle = fill; c.fillText(str, x, y, width); };
  const fill = (color, x, y, w, h) => { c.fillStyle = color; c.fillRect(x, y, w, h); };
  const random = mulberry32(7);
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  fill('#ffffff', 0, 0, PICTURE, PICTURE);
  // The kiosk's two screens
  fill('#12305c', 0, 0, 204, 380);
  text('YOU ARE HERE', 102, 34, '800 21px', '#ffffff');
  for (let i = 0; i < 7; i++) for (let k = 0; k < 9; k++) fill(random() < 0.14 ? '#3f8f5a' : '#dfe3e0', 14 + i * 26, 60 + k * 27, 20, 22);
  c.fillStyle = '#e5352b';
  c.beginPath(); c.arc(103, 165, 10, 0, PI * 2); c.fill();
  text('FREE WI-FI · PHONE · CHARGING', 102, 325, '700 11px', '#ffffff', 180);
  text('NYC', 102, 352, '900 26px', '#8fd0ff');
  const sky = c.createLinearGradient(0, 0, 0, 380);
  sky.addColorStop(0, '#f2762e'); sky.addColorStop(0.6, '#e8b04a'); sky.addColorStop(1, '#5a2350');
  fill(sky, 204, 0, 200, 380);
  for (let x = 206; x < 400; x += 13) { const h = 40 + random() * 95; fill('#2b1838', x, 300 - h, 12, h + 80); }
  text('SUMMER', 302, 70, '900 42px', '#fff4dc', 180);
  text('ON THE HUDSON', 302, 108, '800 20px', '#fff4dc', 180);
  text('EVERY WEEKEND', 302, 350, '700 15px', '#ffd9a0');
  // A shed's stencils & permits
  fill('#ffffff', 408, 0, 408, 80);
  text('POST NO BILLS', 608, 42, '900 50px', '#4b504d', 380);
  fill('#8f9a92', 408, 80, 408, 132);
  for (const [x, w, head] of [[418, 84, '#1f5fa8'], [512, 84, '#c4302b'], [606, 84, '#1f5fa8'], [700, 98, '#20262b']]) {
    fill('#fbfaf4', x, 92, w, 108); fill(head, x, 92, w, 20);
    text('WORK PERMIT', x + w / 2, 102, '800 10px', '#ffffff', w - 8);
    for (let y = 120; y < 192; y += 7) fill('#8a8f92', x + 7, y, (w - 14) * (0.5 + random() * 0.5), 2);
  }
  // A mailbox's label, whose white is the box's own blue, and a litter basket's plate
  fill('#ffffff', 408, 212, 304, 108);
  fill('#e8eef5', 416, 224, 284, 84);
  fill('#c42a30', 416, 292, 284, 16);
  text('U.S. MAIL', 558, 259, '900 italic 46px', '#14326b', 260);
  fill('#f3f4ee', 408, 320, 304, 68);
  text('LITTER ONLY', 558, 344, '900 30px', '#1c4a34', 280);
  text('NO HOUSEHOLD TRASH', 558, 370, '700 16px', '#1c4a34', 280);
  // On the poles: when not to park, & the button to cross
  fill('#f7f6f0', 820, 0, 204, 206);
  c.strokeStyle = '#c8202a'; c.lineWidth = 3; c.strokeRect(829, 9, 114, 180);
  fill('#c8202a', 829, 9, 114, 62);
  text('NO', 886, 27, '900 25px', '#ffffff');
  text('PARKING', 886, 53, '900 23px', '#ffffff', 104);
  text('8 AM - 6 PM', 886, 92, '800 20px', '#c8202a', 104);
  text('EXCEPT SUNDAY', 886, 116, '800 15px', '#c8202a', 104);
  text('\u2190\u2192', 886, 154, '900 50px', '#c8202a', 104);
  text('TO', 988, 20, '800 14px', '#1a1c1e'); text('CROSS', 988, 37, '800 15px', '#1a1c1e', 56);
  text('PUSH', 988, 62, '800 15px', '#1a1c1e', 56); text('BUTTON', 988, 79, '800 14px', '#1a1c1e', 56);
  // The side of a cardboard box
  fill('#f4ead8', 0, 380, 128, 128);
  fill('#d9c19a', 0, 436, 128, 14);
  for (const [x, y] of [[20, 400], [30, 400], [96, 476], [106, 476]]) fill('#b9a382', x, y, 6, 18);
  // Boards outside shops
  [['#20262a', '#f4efe2', ['FRESH', 'COFFEE', '& PASTRY'], '$4.50'], ['#1d2a22', '#f2e6a8', ['LUNCH', 'SPECIAL'], '$12.95'], ['#7c1d1a', '#fff4dc', ['HAPPY', 'HOUR'], '4 TO 7'], ['#f3efe4', '#a3211d', ['SALE', 'INSIDE'], '50% OFF']]
    .forEach(([ground, ink, lines, foot], i) => {
      const x = i * 256;
      fill(ground, x, 512, 160, 228);
      c.strokeStyle = ink; c.lineWidth = 3; c.strokeRect(x + 12, 524, 136, 204);
      lines.forEach((line, k) => text(line, x + 80, 560 + k * 36, '800 32px', ink, 120));
      fill(ink, x + 40, 664, 80, 2);
      text(foot, x + 80, 692, '900 32px', ink, 120);
    });
  // What carts sell
  [['#b62920', '#fff5dc', 'HOT DOGS', 'PRETZELS · COLD DRINKS'], ['#1f6b3a', '#fff5dc', 'HALAL FOOD', 'CHICKEN · LAMB · FALAFEL'], ['#5b3520', '#f6dfb0', 'COFFEE', 'BAGELS · DONUTS · EGGS'], ['#c8741a', '#fff5dc', 'FRUIT & NUTS', 'SMOOTHIES · FRESH JUICE']]
    .forEach(([ground, ink, name, line], i) => {
      const x = i * 256;
      fill(ground, x, 736, 256, 84);
      fill('#f3ecd8', x, 820, 256, 48);
      text(name, x + 128, 780, '900 42px', ink, 236);
      text(line, x + 128, 844, '700 17px', '#33291f', 236);
    });
  // Free papers & their boxes' names
  [['CITY PAPER', '#c9231f'], ['THE WEEKLY', '#1a4f9c'], ['APARTMENTS', '#1b7a48'], ['METRO POST', '#111111']].forEach(([name, ink], i) => {
    const x = i * 256;
    fill('#efece2', x, 864, 98, 98);
    fill(ink, x + 6, 870, 84, 17);
    text(name, x + 48, 879, '900 13px', '#ffffff', 80);
    fill(['#6b7f8c', '#a06a48', '#7f9a6a', '#5d5a66'][i], x + 6, 892, 52, 38);
    for (let y = 893; y < 956; y += 5) fill('#8b8982', y < 932 ? x + 62 : x + 6, y, y < 932 ? 28 : 84, 2);
    fill('#ffffff', x + 98, 864, 158, 98);
    text(name, x + 176, 893, '900 27px', '#26282a', 146);
  });
  fill('#ffffff', 0, 962, PICTURE, PICTURE - 962);
}

// ---- Parts --------------------------------------------------------------------------------------------------------------

/** A print on a flat panel: its middle, half sizes, & which way it faces: turned about y, then leant back */
function print(b, name, [x, y, z], [hw, hh], m = PRINT, { turn = 0, lean = 0 } = {}) {
  const [u0, v0, u1, v1] = PRINTS[name], c = cos(turn), s = sin(turn), cl = cos(lean), sl = sin(lean);
  const p = (u, v) => { const lz = -v * sl, ly = v * cl; return [x + u * c + lz * s, y + ly, z - u * s + lz * c]; };
  b.quad([p(-hw, -hh), p(hw, -hh), p(hw, hh), p(-hw, hh)], m, [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
}

/** Moves what was added since a mark: turned about y, & put at [x, y, z] */
function put(b, mark, [x, y, z], turn = 0) {
  const c = cos(turn), s = sin(turn);
  b.move(mark, (p, n) => [[p[0] * c + p[2] * s + x, p[1] + y, p[2] * c - p[0] * s + z], [n[0] * c + n[2] * s, n[1], n[2] * c - n[0] * s]]);
}

const ring = (r, y, n, [x, z] = [0, 0]) => Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [x + cos(a) * r, y, z + sin(a) * r]; });
const rod = (b, points, r, m, n = 5, up = [0, 0, 1]) => b.tube(points, r, n, m, { up });
const upright = (b, x, z, y0, y1, r, m, n = 6) => b.tube([[x, y0, z], [x, y1, z]], r, n, m, { up: [0, 0, 1] });
/** A solid turned about the vertical through [x, z]: [[radius, height], ...] from the top down */
const turned = (b, profile, n, m, [x, z] = [0, 0]) => b.lathe(profile, n, m, { at: [x, 0, z], axis: 'y' });

/** Something leafy: a rough ball with leaves sticking out of it */
function bush(b, [x, y, z], [rx, ry, rz], greens, far, random, leaves = 70) {
  const nu = far ? 6 : 10, nv = far ? 4 : 7;
  const shade = greens.map((g) => stuff(g, 0.9));
  const pick = (k) => shade[Math.floor(random() * k) % shade.length];
  const rows = Array.from({ length: nv + 1 }, (_, j) => {
    const a = PI / 2 - (j / nv) * PI;
    return Array.from({ length: nu }, (_, i) => {
      const t = (i / nu) * PI * 2, k = j === 0 || j === nv ? 0.96 : 0.84 + random() * 0.2;
      return [x + cos(t) * cos(a) * rx * k, y + sin(a) * ry * k, z + sin(t) * cos(a) * rz * k];
    });
  });
  b.grid(rows, (p) => (p[1] < y ? shade[0] : pick(shade.length)), { closeU: true });
  if (far) return;
  for (let i = 0; i < leaves; i++) {
    const t = random() * PI * 2, h = random() * 1.5 - 0.5, q = sqrt(max(0, 1 - h * h)), n = [cos(t) * q, h, sin(t) * q];
    const p = [x + n[0] * rx, y + n[1] * ry, z + n[2] * rz], size = 0.026 + random() * 0.018, turn = random() * PI * 2;
    const side = [cos(turn) * size, sin(turn) * size * 0.6, sin(turn * 1.7) * size], tip = n.map((v) => v * size * 1.7);
    b.quad([p.map((v, k) => v - side[k]), p.map((v, k) => v + tip[k] * 0.4 - side[k] * 0.2), p.map((v, k) => v + tip[k]), p.map((v, k) => v + side[k] + tip[k] * 0.3)], pick(shade.length));
  }
}
const GREENS = [0x1f3318, 0x2e4a22, 0x3c5c2a, 0x4a6b31];

/** A bag, tied at the top: lumpy, slumped on the ground, drawn into folds at its neck */
function bag(b, seed, far) {
  const random = mulberry32(seed), nu = far ? 7 : 30, folds = 5 + Math.floor(random() * 3);
  const phase = random() * 6, lean = (random() - 0.5) * 0.12, oval = 0.85 + random() * 0.2;
  const profile = far ? [[0.07, 0.64], [0.05, 0.56], [0.27, 0.42], [0.36, 0.2], [0.26, 0]]
    : [[0.03, 0.655], [0.085, 0.66], [0.07, 0.61], [0.032, 0.56], [0.1, 0.53], [0.17, 0.495], [0.235, 0.445], [0.285, 0.385], [0.322, 0.32], [0.35, 0.25], [0.365, 0.17], [0.355, 0.09], [0.27, 0.005], [0.1, 0]];
  b.grid(profile.map(([r, y], j) => Array.from({ length: nu }, (_, i) => {
    const t = (i / nu) * PI * 2, up = clamp((y - 0.1) / 0.45, 0, 1), crown = y > 0.55;
    const crease = far ? 0 : (1 - 2 * abs(sin(t * folds + phase + y * 5))) * 0.13 * up + sin(t * 3 + phase * 2 + y * 9) * 0.06 + (1 - 2 * abs(sin(t * 4.5 + phase - y * 13))) * 0.05 * (1 - up * 0.5);
    const k = r * (1 + (crown ? crease * 2.5 : crease)) + (far || j === profile.length - 1 ? 0 : (random() - 0.5) * 0.022);
    return [cos(t) * k + lean * y * 2, y + (crown || far ? 0 : sin(t * 4 + phase) * 0.012), sin(t) * k * oval];
  })), FILM, { closeU: true });
}

// ---- The objects --------------------------------------------------------------------------------------------------------

/** Boxes folded flat and tied with string, with another on them that wasn't */
function cartons(b, far) {
  for (let i = 0; i < (far ? 1 : 6); i++) b.box([sin(i * 2.4) * 0.015, far ? 0.13 : 0.022 + i * 0.043, cos(i * 1.7) * 0.012], [0.42, far ? 0.13 : 0.02, 0.3], i % 2 ? CARTON_EDGE : CARTON);
  if (!far) for (const x of [-0.17, 0.17]) b.box([x, 0.132, 0], [0.006, 0.137, 0.318], PRINT);
  const mark = b.mark();
  b.box([0, 0.17, 0], [0.23, 0.17, 0.17], CARTON);
  if (!far) for (const turn of [0, PI / 2, PI, -PI / 2]) print(b, 'tape', turn % PI ? [sin(turn) * 0.232, 0.17, 0] : [0, 0.17, cos(turn) * 0.172], [turn % PI ? 0.168 : 0.228, 0.168], CARTON, { turn });
  put(b, mark, [0.06, 0.262, 0], 0.35);
}

/** The Department of Sanitation's green wire basket */
function basket(b, far) {
  const GREEN = stuff(0x1f5a3c, 0.5, { metal: 0.3 }), n = far ? 8 : 28;
  turned(b, [[0.3, 0.7], [0.235, 0.05]], far ? 8 : 16, stuff(0x1b1d1c, 0.5)); // the bag inside
  turned(b, [[0, 0.66], [0.3, 0.69]], far ? 8 : 16, stuff(0x2b2c2a, 0.6));
  if (!far) {
    const random = mulberry32(3), trash = [0xd9d6cc, 0x8c5a35, 0xb9c4c8, 0xc8402e, 0xe8e4da];
    for (let i = 0; i < 9; i++) { // cups & paper
      const mark = b.mark(), m = stuff(trash[i % 5], 0.8);
      if (i % 2) turned(b, [[0, 0.13], [0.045, 0.13], [0.033, 0]], 8, m); else b.box([0, 0.03, 0], [0.07, 0.03, 0.05], m);
      put(b, mark, [(random() - 0.5) * 0.34, 0.66 + random() * 0.03, (random() - 0.5) * 0.34], random() * 6);
    }
  }
  for (let i = 0; i < n; i++) {
    const a = (i / n) * PI * 2, w = far ? 0.045 : 0.0125, c = cos(a), s = sin(a);
    b.quad([[c * 0.25 - s * w, 0.02, s * 0.25 + c * w], [c * 0.25 + s * w, 0.02, s * 0.25 - c * w], [c * 0.325 + s * w, 0.8, s * 0.325 - c * w], [c * 0.325 - s * w, 0.8, s * 0.325 + c * w]], GREEN);
  }
  for (const [r, y] of far ? [[0.33, 0.78]] : [[0.335, 0.8], [0.302, 0.5], [0.276, 0.26], [0.257, 0.05]]) b.tube(ring(r, y, far ? 8 : 20), far ? 0.02 : 0.013, far ? 3 : 4, GREEN, { close: true });
  print(b, 'litter', [0, 0.6, 0.322], [0.17, 0.05], PRINT, { lean: -0.09 });
}

/** A box of free papers on its foot */
function newsbox(b, far) {
  const r = far ? 0 : 0.02;
  b.box([0, 0.025, 0], [0.2, 0.025, 0.18], BLACK);
  b.box([0, 0.17, 0], [0.085, 0.15, 0.085], BLACK);
  b.box([0, 0.68, 0], [0.225, 0.37, 0.195], PAINT, r, 1);
  // The lid slopes to the front, and the papers show behind the door's window
  b.quad([[-0.235, 1.06, 0.215], [0.235, 1.06, 0.215], [0.235, 1.13, -0.205], [-0.235, 1.13, -0.205]], PAINT);
  for (const s of [-1, 1]) b.quad(s > 0 ? [[0.235, 1.03, 0.215], [0.235, 1.03, -0.205], [0.235, 1.13, -0.205], [0.235, 1.06, 0.215]] : [[-0.235, 1.03, -0.205], [-0.235, 1.03, 0.215], [-0.235, 1.06, 0.215], [-0.235, 1.13, -0.205]], PAINT);
  b.quad([[-0.235, 1.03, 0.215], [0.235, 1.03, 0.215], [0.235, 1.06, 0.215], [-0.235, 1.06, 0.215]], PAINT);
  b.quad([[0.235, 1.03, -0.205], [-0.235, 1.03, -0.205], [-0.235, 1.13, -0.205], [0.235, 1.13, -0.205]], PAINT);
  print(b, 'page', [0, 0.84, 0.198], [0.155, 0.15], far ? PRINT : stuff(0xd8dadb, 0.15));
  print(b, 'title', [0, 0.47, 0.199], [0.17, 0.055], PAINT);
  if (far) return;
  for (const [x, y, hx, hy] of [[0, 1.0, 0.185, 0.011], [0, 0.68, 0.185, 0.011], [-0.174, 0.84, 0.011, 0.16], [0.174, 0.84, 0.011, 0.16]]) b.box([x, y, 0.2], [hx, hy, 0.008], BLACK);
  b.box([0, 0.632, 0.212], [0.07, 0.012, 0.016], STEEL, 0.005);
  for (const s of [-1, 1]) print(b, 'title', [s * 0.227, 0.72, 0], [0.16, 0.055], PAINT, { turn: (s * PI) / 2 });
}

/** The Postal Service's blue box: a barrel top, the pull-down door & four short legs */
function mailbox(b, far) {
  const BLUE = stuff(0x1c3f86, 0.4, { metal: 0.15 }), n = far ? 6 : 14, w = 0.28, d = 0.27, y0 = 0.17, y1 = 1.0;
  const arch = Array.from({ length: n + 1 }, (_, i) => { const a = (i / n) * PI; return [y1 + sin(a) * d, cos(a) * d]; }); // from the front over to the back
  const outline = [[y0, d], ...arch, [y0, -d]];
  for (let i = 0; i < outline.length - 1; i++) {
    const [ya, za] = outline[i], [yb, zb] = outline[i + 1];
    b.quad([[-w, ya, za], [w, ya, za], [w, yb, zb], [-w, yb, zb]], BLUE);
  }
  b.quad([[-w, y0, -d], [w, y0, -d], [w, y0, d], [-w, y0, d]], BLUE);
  for (const s of [-1, 1]) {
    const m = b.vertex(s * w, 0.6, 0, s, 0, 0, BLUE), ids = outline.map(([y, z]) => b.vertex(s * w, y, z, s, 0, 0, BLUE));
    for (let i = 0; i < ids.length; i++) { const p = ids[i], q = ids[(i + 1) % ids.length]; b.index.push(m, ...(s > 0 ? [q, p] : [p, q])); }
    for (const e of [-1, 1]) b.box([s * (w - 0.035), y0 / 2, e * (d - 0.035)], [0.025, y0 / 2, 0.025], BLUE);
  }
  print(b, 'mail', [0, 0.66, d + 0.003], [0.21, 0.07]);
  for (const s of [-1, 1]) print(b, 'mail', [s * (w + 0.003), 0.66, 0], [0.21, 0.07], PRINT, { turn: (s * PI) / 2 });
  if (far) return;
  const lid = (a, out) => [y1 + sin(a) * (d + out), cos(a) * (d + out)];
  for (const a of [0.12, 1.02]) { const [y, z] = lid(a, 0.002); b.box([0, y, z], [w - 0.05, 0.005, 0.005], DARK); }
  const [hy, hz] = lid(0.3, 0.022);
  b.box([0, hy, hz], [0.09, 0.012, 0.014], STEEL, 0.006);
  b.box([0, 0.36, d + 0.003], [0.2, 0.13, 0.004], BLUE);
}

/** The city's bicycle rack: a cast ring with a bar across it, bolted down */
function rack(b, far) {
  const m = stuff(0x6d7275, 0.42, { metal: 0.85 }), n = far ? 10 : 28;
  b.tube(Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [0, 0.47 + sin(a) * 0.36, cos(a) * 0.36]; }), [0.022, 0.03], far ? 3 : 6, m, { up: [1, 0, 0], close: true });
  b.box([0, 0.5, 0], [0.016, 0.03, 0.35], m);
  b.box([0, 0.06, 0], [0.03, 0.06, 0.05], m);
  b.box([0, 0.008, 0], [0.08, 0.008, 0.1], m);
}

/** A bicycle against it, across the sidewalk, with a chain round its frame: +z is its front */
function bicycle(b, far) {
  const R = 0.33, axle = 0.5, n = far ? 12 : 26, r = far ? 0.017 : 0.0145, k = far ? 3 : 6;
  const wheel = (z) => {
    b.tube(Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [0, R + 0.018 + sin(a) * R, z + cos(a) * R]; }), 0.02, far ? 3 : 6, RUBBER, { up: [1, 0, 0], close: true });
    if (far) return;
    b.tube(Array.from({ length: n }, (_, i) => { const a = (i / n) * PI * 2; return [0, R + 0.018 + sin(a) * 0.303, z + cos(a) * 0.303]; }), 0.01, 4, STEEL, { up: [1, 0, 0], close: true });
    for (let i = 0; i < 16; i++) { const a = (i / 16) * PI * 2, s = i % 2 ? 0.02 : -0.02; b.tube([[s, R + 0.018, z], [0, R + 0.018 + sin(a) * 0.3, z + cos(a) * 0.3]], 0.0018, 3, STEEL, { up: [1, 0, 0], caps: false }); }
    b.lathe([[0, 0.045], [0.02, 0.04], [0.02, -0.04], [0, -0.045]], 8, STEEL, { at: [0, R + 0.018, z] });
  };
  wheel(-axle); wheel(axle);
  const hub = [0, 0.3, -0.06], seat = [0, 0.82, -0.2], head = [0, 0.84, 0.32], low = [0, 0.7, 0.36], y = R + 0.018;
  const tube = (p, q, m = PAINT, t = r) => b.tube([p, q], t, k, m, { up: [1, 0, 0] });
  tube(hub, seat); tube([0, 0.78, -0.19], head); tube(hub, low); tube(low, head, PAINT, 0.02);
  for (const s of far ? [0] : [-0.045, 0.045]) { tube([s, y, -axle], [s / 3, hub[1], hub[2]], PAINT, 0.009); tube([s, y, -axle], [s / 3, 0.78, -0.19], PAINT, 0.008); tube([s, y, axle], [s, 0.68, 0.375], PAINT, 0.011); }
  tube(seat, [0, 0.95, -0.235], STEEL);
  b.box([0, 0.975, -0.25], [far ? 0.06 : 0.065, 0.022, 0.13], BLACK, far ? 0 : 0.02, 1);
  tube(head, [0, 1.0, 0.28], STEEL);
  b.tube([[-0.29, 1.02, 0.2], [-0.12, 1.01, 0.3], [0.12, 1.01, 0.3], [0.29, 1.02, 0.2]], 0.012, far ? 3 : 5, BLACK);
  if (far) return;
  b.lathe([[0.095, 0.004], [0.095, -0.004], [0.08, -0.004], [0.08, 0.004], [0.095, 0.004]], 18, STEEL, { at: [-0.05, hub[1], hub[2]] });
  for (const e of [-1, 1]) { b.box([-0.05, hub[1] + e * 0.041, (hub[2] - axle) / 2], [0.004, 0.005, 0.22], STEEL); b.box([e * 0.075, hub[1] - e * 0.08, hub[2] + e * 0.03], [0.006, 0.09, 0.012], STEEL); b.box([e * 0.13, hub[1] - e * 0.165, hub[2] + e * 0.03], [0.045, 0.01, 0.035], BLACK); }
  // The chain, & a crate at the back
  b.tube([[0.06, 0.62, 0.02], [0.13, 0.52, 0.06], [0.03, 0.42, 0.12], [-0.06, 0.5, 0.08], [-0.03, 0.62, 0.03]], 0.014, 5, stuff(0x3b3f5c, 0.7), { close: true });
  b.box([0, 0.735, -0.5], [0.07, 0.008, 0.19], IRON);
}

/** A concrete tub with a shrub & flowers round it */
function tub(b, far) {
  const n = far ? 8 : 20, random = mulberry32(11);
  turned(b, far ? [[0.41, 0.52], [0.43, 0.5], [0.33, 0]] : [[0.38, 0.47], [0.385, 0.525], [0.44, 0.525], [0.445, 0.45], [0.415, 0.43], [0.34, 0.03], [0.34, 0]], n, CONCRETE);
  turned(b, [[0, 0.48], [0.39, 0.47]], n, SOIL);
  bush(b, [0, 0.84, 0], [0.34, 0.4, 0.34], GREENS, far, random, 110);
  const blooms = [0xd8d2e8, 0xc23a5a, 0xe8c23a, 0xd9dde0];
  for (let i = 0; i < (far ? 0 : 22); i++) {
    const a = (i / 22) * PI * 2 + random() * 0.2, r = 0.34 + random() * 0.05;
    bush(b, [cos(a) * r, 0.53 + random() * 0.03, sin(a) * r], [0.055, 0.05, 0.055], i % 2 ? [blooms[(i >> 1) % 4]] : [GREENS[2], GREENS[3]], true, random);
  }
}

/** A wooden trough with a hedge, at the ends of a café's tables */
function trough(b, far) {
  for (let i = 0; i < (far ? 1 : 4); i++) b.box([0, far ? 0.27 : 0.085 + i * 0.125, 0], [0.5, far ? 0.25 : 0.058, 0.17], WOOD);
  if (!far) for (const s of [-1, 1]) for (const e of [-1, 1]) b.box([s * 0.47, 0.27, e * 0.17], [0.03, 0.27, 0.015], stuff(0x604529, 0.85));
  const random = mulberry32(5);
  for (const x of far ? [0] : [-0.33, 0, 0.33]) bush(b, [x, 0.68, 0], [far ? 0.5 : 0.22, 0.25, 0.19], GREENS, far, random, 50);
}

/** A café's table, laid for two */
function table(b, far) {
  const n = far ? 8 : 24;
  turned(b, [[0, 0.745], [0.335, 0.745], [0.34, 0.737], [0.335, 0.725], [0, 0.725]], n, stuff(0xd9d5cb, 0.35));
  upright(b, 0, 0, 0.02, 0.73, 0.028, IRON);
  turned(b, [[0.03, 0.06], [0.22, 0.018], [0.22, 0]], far ? 6 : 16, IRON);
  if (far) return;
  for (const [x, z] of [[-0.17, 0.06], [0.17, -0.04]]) {
    turned(b, [[0, 0.752], [0.09, 0.757], [0.1, 0.763], [0.1, 0.757], [0.06, 0.746]], 14, PRINT, [x, z]);
    turned(b, [[0.032, 0.84], [0.036, 0.84], [0.028, 0.757], [0, 0.757]], 10, PRINT, [x * 0.8, z + 0.13]);
  }
  turned(b, [[0, 0.86], [0.03, 0.86], [0.035, 0.75], [0, 0.75]], 8, stuff(0xc8402e, 0.6), [0.02, -0.16]);
}

/** A bistro chair facing -x: slats on a folding frame */
function chair(b, far) {
  for (const s of [-1, 1]) {
    rod(b, [[0.22, 0, s * 0.19], [-0.17, 0.45, s * 0.19]], 0.011, IRON, far ? 3 : 5);
    rod(b, [[-0.2, 0, s * 0.19], [0.16, 0.45, s * 0.19], [0.24, 0.86, s * 0.19]], 0.011, IRON, far ? 3 : 5);
  }
  for (let i = 0; i < (far ? 1 : 6); i++) b.box([far ? 0 : -0.17 + i * 0.066, 0.455, 0], [far ? 0.19 : 0.026, 0.009, 0.2], PAINT);
  for (const y of far ? [0.74] : [0.63, 0.72, 0.81]) b.box([0.16 + (y - 0.45) * 0.2, y, 0], [0.008, far ? 0.1 : 0.032, 0.2], PAINT);
}

/** The board a shop puts out, standing like an A: it is read by people coming along the sidewalk from either side */
function board(b, far) {
  for (const s of [-1, 1]) {
    const turn = (s * PI) / 2, lean = 0.2, mark = b.mark();
    b.box([0, 0.5, -0.012], [0.3, 0.5, 0.012], BOARD);
    print(b, 'board', [0, 0.53, 0.003], [0.265, 0.43]);
    b.move(mark, (p, n) => [[p[0], p[1] * cos(lean) + p[2] * sin(lean), p[2] * cos(lean) - p[1] * sin(lean)], [n[0], n[1] * cos(lean) + n[2] * sin(lean), n[2] * cos(lean) - n[1] * sin(lean)]]);
    put(b, mark, [s * 0.215, 0, 0], turn);
  }
  if (!far) b.box([0, 0.3, 0.27], [0.15, 0.006, 0.004], STEEL);
}

/** Steps of crates in front of a grocer's, its back to the wall */
function produce(b, far) {
  const random = mulberry32(21), fruit = [0xc22a22, 0xe2831b, 0xe8c12e, 0x6f9a2f, 0x8a1e2c, 0x3f6b28, 0xd9a13a, 0x7c3f6a, 0xcf4a2a, 0x93b03c];
  for (const x of [-0.72, 0.72]) for (const [y, z] of [[0.42, 0.34], [0.62, 0], [0.82, -0.34]]) b.box([x, y / 2, z], [0.02, y / 2, 0.15], GALVANIZED);
  for (let row = 0; row < 3; row++) {
    const y = 0.42 + row * 0.2, z = 0.34 - row * 0.34;
    b.box([0, y, z], [0.77, 0.012, 0.17], PLANK);
    for (let i = 0; i < 4; i++) {
      const x = -0.57 + i * 0.38, m = stuff(fruit[(row * 4 + i * 3) % fruit.length], 0.55), mark = b.mark();
      if (far) b.box([0, 0.075, 0], [0.17, 0.06, 0.15], m);
      else {
        for (const s of [-1, 1]) { b.box([s * 0.176, 0.06, 0], [0.006, 0.055, 0.155], WOOD); b.box([0, 0.06, s * 0.155], [0.18, 0.055, 0.006], WOOD); }
        b.quad([[-0.17, 0.07, 0.15], [0.17, 0.07, 0.15], [0.17, 0.07, -0.15], [-0.17, 0.07, -0.15]], DARK);
        for (let u = 0; u < 5; u++) for (let v = 0; v < 4; v++) {
          const r = 0.038 + random() * 0.006, h = 0.085 + random() * 0.03;
          turned(b, [[0, h + r], [r * 0.8, h + r * 0.6], [r, h - r * 0.3]], 6, m, [-0.136 + u * 0.068, -0.11 + v * 0.073]);
        }
      }
      b.move(mark, (p, n) => { const c = cos(0.25), s = sin(0.25); return [[p[0] + x, p[1] * c - p[2] * s + y + 0.05, p[2] * c + p[1] * s + z], [n[0], n[1] * c - n[2] * s, n[2] * c + n[1] * s]]; });
    }
  }
}

/** Buckets of cut flowers on two steps */
function flowers(b, far) {
  const random = mulberry32(33), blooms = [0xe8e2ea, 0xd8365c, 0xf0c02c, 0xe87aa0, 0xb04ac0, 0xf07a2c, 0xc4202c, 0xf4efd8];
  b.box([0, 0.17, -0.2], [0.75, 0.17, 0.17], WOOD);
  for (let i = 0; i < 10; i++) {
    const back = i > 4, x = -0.6 + (i % 5) * 0.3, z = back ? -0.2 : 0.16, y = back ? 0.34 : 0, mark = b.mark();
    turned(b, [[0.105, 0.28], [0.115, 0.28], [0.085, 0]], far ? 6 : 12, i % 3 ? GALVANIZED : BLACK);
    turned(b, [[0, 0.25], [0.107, 0.25]], far ? 6 : 12, DARK);
    if (far) bush(b, [0, 0.45, 0], [0.15, 0.16, 0.15], [blooms[i % 8]], true, random);
    else {
      bush(b, [0, 0.36, 0], [0.12, 0.15, 0.12], [GREENS[1], GREENS[3]], false, random, 16);
      for (let k = 0; k < 11; k++) { const a = k * 2.4, r = 0.045 * sqrt(k); bush(b, [cos(a) * r, 0.53 - r * 0.45, sin(a) * r], [0.036, 0.03, 0.036], [blooms[(i * 3 + (k % 4 === 3 ? 1 : 0)) % 8]], true, random); }
    }
    put(b, mark, [x, y, z]);
  }
}

/** A parasol over [x, z]: eight panels, every other one in the colour of the cart */
function parasol(b, [x, z], far, { y = 2.15, r = 1.25, rise = 0.42 } = {}) {
  const other = stuff(0xe9b92e, 0.85), n = 8, steps = far ? 1 : 3;
  upright(b, x, z, 0.9, y + rise, 0.02, STEEL, far ? 4 : 8);
  for (let i = 0; i < n; i++) {
    const a = ((i - 0.5) / n) * PI * 2, c = ((i + 0.5) / n) * PI * 2, m = i % 2 ? other : FABRIC;
    const p = (t, e) => { const q = lerp(a, c, e), k = r * t * (1 - 0.05 * sin(e * PI) * t); return [x + cos(q) * k, y + rise * (1 - t ** 1.4), z + sin(q) * k]; };
    b.grid(Array.from({ length: steps + 1 }, (_, j) => Array.from({ length: 3 }, (_, k) => p(max(j / steps, 0.02), k / 2))), m);
    b.grid([0, 1].map((j) => Array.from({ length: 3 }, (_, k) => { const q = p(1, k / 2); return [q[0], q[1] - j * (0.17 + (k === 1 ? 0.03 : 0)), q[2]]; })), m); // the valance
    if (!far) rod(b, [[x, y + rise - 0.03, z], p(1, 0)].map(([u, v, w]) => [u, v - 0.012, w]), 0.005, STEEL, 3, [0, 1, 0]);
  }
  if (!far) turned(b, [[0, y + rise + 0.07], [0.025, y + rise + 0.05], [0.02, y + rise]], 8, STEEL, [x, z]);
}

const tyre = (b, [x, y, z], r, far) => {
  b.lathe([[0, 0.045], [r * 0.6, 0.045], [r * 0.62, 0.05], [r, 0.04], [r, -0.04], [r * 0.62, -0.05], [0, -0.045]], far ? 8 : 18, RUBBER, { at: [x, y, z], axis: 'z' });
  if (!far) b.lathe([[0, 0.052], [r * 0.5, 0.05], [r * 0.5, 0.04]], 12, STEEL, { at: [x, y, z], axis: 'z' });
};

/** The hot dog cart: a stainless steel box on two wheels under its parasol, the customers' side at +z */
function cart(b, far) {
  const L = 0.92, D = 0.4, y0 = 0.34, y1 = 1.0;
  b.box([0, (y0 + y1) / 2, 0], [L, (y1 - y0) / 2, D], STEEL, far ? 0 : 0.015);
  b.box([0, y1 + 0.015, 0.05], [L + 0.05, 0.018, D + 0.1], STEEL, far ? 0 : 0.01);
  print(b, 'menu', [-0.3, 0.68, D + 0.004], [0.5, 0.25]);
  print(b, 'menu', [0.3, 0.68, -D - 0.004], [0.5, 0.25], PRINT, { turn: PI });
  for (const s of [-1, 1]) print(b, 'menu', [s * (L + 0.004), 0.68, 0], [0.36, 0.18], PRINT, { turn: (s * PI) / 2 });
  for (const z of [-D - 0.05, D + 0.05]) tyre(b, [0.35, 0.22, z], 0.22, far);
  parasol(b, [-0.05, -0.1], far);
  if (far) { b.box([0.3, 1.13, -0.05], [0.5, 0.1, 0.25], STEEL); return; }
  b.box([0.56, 0.68, D + 0.003], [0.22, 0.25, 0.004], STEEL, 0.003); // a door & its handle
  b.box([0.4, 0.72, D + 0.02], [0.01, 0.06, 0.012], STEEL, 0.004);
  // Pans with lids, a grill of buns, & the glass in front of them
  for (const x of [0.28, 0.66]) {
    b.box([x, y1 + 0.05, -0.08], [0.17, 0.02, 0.24], GALVANIZED);
    b.box([x, y1 + 0.085, -0.08], [0.15, 0.018, 0.22], STEEL, 0.015);
    b.box([x, y1 + 0.115, -0.08], [0.05, 0.012, 0.012], BLACK, 0.004);
  }
  b.box([-0.45, y1 + 0.05, -0.1], [0.3, 0.025, 0.2], DARK);
  for (let i = 0; i < 8; i++) b.box([-0.66 + (i % 4) * 0.14, y1 + 0.095, i > 3 ? -0.2 : 0], [0.045, 0.024, 0.078], stuff(i % 3 ? 0xc98f4a : 0xb5783a, 0.8), 0.022, 1);
  for (const x of [-0.8, 0.02, 0.9]) upright(b, x, 0.25, y1 + 0.03, y1 + 0.38, 0.008, STEEL);
  rod(b, [[-0.8, y1 + 0.38, 0.25], [0.9, y1 + 0.38, 0.25]], 0.009, STEEL, 5, [0, 1, 0]);
  // Ketchup & mustard, napkins, and a row of cans
  for (const [x, c] of [[-0.72, 0xc62a1c], [-0.62, 0xe8b71e], [-0.52, 0xc62a1c]]) turned(b, [[0, 1.27], [0.012, 1.26], [0.016, 1.22], [0.034, 1.2], [0.036, 1.04], [0, 1.035]], 9, stuff(c, 0.5), [x, 0.39]);
  b.box([-0.36, y1 + 0.095, 0.38], [0.06, 0.06, 0.05], BLACK, 0.006);
  b.box([-0.36, y1 + 0.1, 0.432], [0.045, 0.035, 0.003], PRINT);
  for (let i = 0; i < 9; i++) turned(b, [[0, 1.153], [0.027, 1.153], [0.032, 1.145], [0.032, 1.043], [0.027, 1.033]], 9, stuff([0xb8202a, 0x1f8a46, 0x1d4fa0, 0xe07a1e, 0xd7dadb][(i * 3) % 5], 0.3, { metal: 0.5 }), [-0.2 + i * 0.075, 0.41]);
  // The handle it is pushed by, a stand, the gas & a crate to sit on
  rod(b, [[-L, 0.9, -0.3], [-L - 0.2, 0.93, -0.3], [-L - 0.2, 0.93, 0.3], [-L, 0.9, 0.3]], 0.014, STEEL, 6, [0, 1, 0]);
  for (const z of [-0.3, 0.3]) upright(b, -0.75, z, 0, y0, 0.018, STEEL);
  turned(b, [[0, 0.52], [0.05, 0.52], [0.06, 0.47], [0.13, 0.42], [0.15, 0.36], [0.15, 0.06], [0.12, 0]], 14, stuff(0xe2e2dc, 0.4), [L + 0.2, -0.2]);
}

/** A bigger one, with someone inside to hand out coffee: a stainless steel cabin with a hatch on the customers' side */
function kitchen(b, far) {
  const L = 1.25, D = 0.72, y0 = 0.4, y1 = 2.25, sill = 1.08, head = 1.95, a = -0.95, c = 0.95;
  const wall = (x0, x1, ya, yb) => b.quad([[x0, ya, D], [x1, ya, D], [x1, yb, D], [x0, yb, D]], STEEL);
  wall(-L, L, y0, sill); wall(-L, L, head, y1); wall(-L, a, sill, head); wall(c, L, sill, head);
  b.quad([[L, y0, -D], [-L, y0, -D], [-L, y1, -D], [L, y1, -D]], STEEL);
  for (const s of [-1, 1]) b.quad([[s * L, y0, s * D], [s * L, y0, -s * D], [s * L, y1, -s * D], [s * L, y1, s * D]], STEEL);
  b.box([0, y1 + 0.03, 0], [L + 0.04, 0.035, D + 0.04], STEEL, far ? 0 : 0.02);
  // Inside: lit, with shelves along the back
  const INSIDE = stuff(0xb9b5a8, 0.6, { glow: GLOW.LAMP, power: 0.18 });
  b.quad([[a, sill - 0.1, -D + 0.16], [c, sill - 0.1, -D + 0.16], [c, head, -D + 0.16], [a, head, -D + 0.16]], INSIDE);
  b.quad([[a, head - 0.01, -D + 0.16], [c, head - 0.01, -D + 0.16], [c, head - 0.01, D], [a, head - 0.01, D]], LAMP);
  b.quad([[a, sill, D], [c, sill, D], [c, sill, -D + 0.16], [a, sill, -D + 0.16]], STEEL);
  for (const s of [-1, 1]) b.quad([[s * c, sill, s > 0 ? D : -D + 0.16], [s * c, sill, s > 0 ? -D + 0.16 : D], [s * c, head, s > 0 ? -D + 0.16 : D], [s * c, head, s > 0 ? D : -D + 0.16]].reverse(), INSIDE);
  b.box([0, sill + 0.01, D + 0.13], [c + 0.05, 0.014, 0.15], STEEL);
  print(b, 'menu', [0, 0.81, D + 0.004], [0.48, 0.24]);
  for (const s of [-1, 1]) print(b, 'menu', [s * (L + 0.004), 1.3, 0], [0.6, 0.3], PRINT, { turn: (s * PI) / 2 });
  print(b, 'menu', [0, 1.3, -D - 0.004], [0.9, 0.45], PRINT, { turn: PI });
  for (const z of [-D + 0.02, D - 0.02]) tyre(b, [0, 0.27, z], 0.27, far);
  // An awning over the hatch
  b.quad([[-1.05, 1.98, D + 0.75], [1.05, 1.98, D + 0.75], [1.05, 2.2, D], [-1.05, 2.2, D]], FABRIC);
  b.quad([[-1.05, 1.84, D + 0.75], [1.05, 1.84, D + 0.75], [1.05, 1.98, D + 0.75], [-1.05, 1.98, D + 0.75]], FABRIC);
  if (far) return;
  for (const s of [-1, 1]) { rod(b, [[s * 1.03, 1.97, D + 0.73], [s * 1.03, 1.9, D]], 0.008, STEEL); upright(b, s * 0.95, D - 0.1, 0, y0, 0.022, STEEL); upright(b, s * 0.95, 0.1 - D, 0, y0, 0.022, STEEL); }
  const random = mulberry32(8);
  for (const y of [1.3, 1.58]) {
    b.box([0, y, -D + 0.25], [c - 0.02, 0.01, 0.1], GALVANIZED);
    for (let x = -0.84; x < 0.86; x += 0.115) { const h = 0.1 + random() * 0.1; b.box([x, y + 0.01 + h / 2, -D + 0.26], [0.045, h / 2, 0.05], stuff([0xa6332a, 0xd8b04a, 0x2f5d8c, 0xe6e0d0, 0x4c7a48, 0x8a5530][Math.floor(random() * 6)], 0.7)); }
  }
  for (const [x, h] of [[-0.6, 0.42], [-0.3, 0.42], [0.02, 0.3]]) turned(b, [[0, sill + h], [0.06, sill + h], [0.11, sill + h - 0.05], [0.11, sill + 0.01]], 14, STEEL, [x, -0.3]);
  for (let i = 0; i < 12; i++) b.box([0.28 + (i % 6) * 0.11, sill + 0.05, i > 5 ? 0.48 : 0.62], [0.045, 0.028, 0.05], stuff([0xc98f4a, 0xb5783a, 0xd9b27a, 0x6b4024][i % 4], 0.8), 0.022, 1);
  for (let i = 0; i < 4; i++) turned(b, [[0.036, sill + 0.34], [0.039, sill + 0.34], [0.028, sill + 0.01]], 10, PRINT, [-0.85 + i * 0.085, 0.6]);
}

/** A telephone box's successor: a slab with a screen up either side, which people coming along the sidewalk see */
function kiosk(b, far) {
  const BODY = stuff(0x54595d, 0.35, { metal: 0.85 });
  b.box([0, 1.45, 0], [0.13, 1.45, 0.44], BODY, far ? 0 : 0.03);
  b.box([0, 0.03, 0], [0.16, 0.03, 0.47], BLACK);
  for (const s of [-1, 1]) {
    b.box([s * 0.127, 1.98, 0], [0.008, 0.86, 0.415], BLACK);
    print(b, s > 0 ? 'map' : 'poster', [s * 0.137, 1.98, 0], [0.38, 0.72], SCREEN, { turn: (s * PI) / 2 });
  }
  if (far) return;
  b.box([0, 1.02, 0.44], [0.07, 0.17, 0.008], BLACK, 0.006);
  b.box([0, 1.07, 0.451], [0.05, 0.07, 0.002], stuff(0x7fb6e0, 0.15, { glow: GLOW.SCREEN, power: 0.6 }));
  for (let i = 0; i < 12; i++) b.box([-0.03 + (i % 3) * 0.03, 0.965 - Math.floor(i / 3) * 0.024, 0.45], [0.01, 0.008, 0.003], STEEL);
  turned(b, [[0, 2.96], [0.03, 2.95], [0.04, 2.9]], 10, BLACK);
}

// A sidewalk shed, by the bay: BAY.length m along the wall (-x to x) & BAY.depth m out from it (z), which its instances stretch
// to the lot and the sidewalk
const BAY = { length: 2.44, depth: 3, clear: 2.75, top: 4.05 };

function shedLegs(b, x, far) {
  const { depth: D, clear: H } = BAY, n = far ? 4 : 8;
  for (const z of [0.18, D - 0.16]) {
    upright(b, x, z, 0.06, H, 0.05, GALVANIZED, n);
    b.box([x, 0.03, z], [0.14, 0.03, 0.12], PLANK);
  }
  b.box([x, H + 0.06, D / 2], [0.045, 0.075, D / 2], IRON); // the beam over them
}

function shed(b, far) {
  const { length: L, depth: D, clear: H, top } = BAY, x = L / 2;
  shedLegs(b, -x, far);
  // The deck: planks on joists. Plywood, painted, keeps what falls on it from rolling off.
  b.box([0, H + 0.2, D / 2 - 0.03], [x, 0.03, D / 2 - 0.03], PLANK);
  b.box([0, (H + 0.1 + top) / 2, D - 0.02], [x, (top - H - 0.1) / 2, 0.02], PLYWOOD);
  rod(b, [[-x, 2.3, 0.18], [x, 2.3, 0.18]], 0.024, GALVANIZED, far ? 3 : 6, [0, 1, 0]);
  rod(b, [[-x, 2.42, D - 0.16], [x, 2.42, D - 0.16]], 0.024, GALVANIZED, far ? 3 : 6, [0, 1, 0]);
  b.box([0, H + 0.1, D * 0.55], [0.6, 0.03, 0.05], LAMP);
  if (far) return;
  for (const z of [0.5, 1, 1.5, 2, 2.5]) b.box([0, H + 0.13, z], [x, 0.045, 0.022], PLANK);
  for (const e of [-1, 1]) rod(b, [[-x, e > 0 ? 0.5 : 2.25, 0.18], [x, e > 0 ? 2.25 : 0.5, 0.18]], 0.018, GALVANIZED, 5, [0, 1, 0]); // braced along the wall
  for (const e of [-1, 1]) rod(b, [[-x + (e > 0 ? 0 : L), 2.0, D - 0.16], [-x + (e > 0 ? 0.55 : L - 0.55), H, D - 0.16]], 0.018, GALVANIZED, 5, [0, 1, 0]);
  rod(b, [[-x, 2.05, 0.18], [-x, H - 0.05, D * 0.45]], 0.018, GALVANIZED, 5, [1, 0, 0]);
  rod(b, [[-x, 2.05, D - 0.16], [-x, H - 0.05, D * 0.62]], 0.018, GALVANIZED, 5, [1, 0, 0]);
  for (const s of [0, 1]) b.box([-x + 0.03 + s * (L / 2), (H + 0.1 + top) / 2, D + 0.006], [0.03, (top - H - 0.1) / 2, 0.008], PLYWOOD); // battens over the joints
  b.box([0, top, D - 0.02], [x, 0.02, 0.045], PLYWOOD);
  print(b, 'bills', [0.62, 3.42, D + 0.004], [0.5, 0.09], PLYWOOD);
}

/** What closes a shed at either end: the last legs & the plywood round the corner */
function shedEnd(b, far) {
  const { depth: D, clear: H, top } = BAY;
  shedLegs(b, 0, far);
  b.box([0, (H + 0.1 + top) / 2, D / 2], [0.02, (top - H - 0.1) / 2, D / 2], PLYWOOD);
  if (!far) for (const s of [-1, 1]) print(b, 'permits', [s * 0.024, 3.4, D / 2], [0.62, 0.19], PRINT, { turn: (s * PI) / 2 });
}

const BAGS = 3;
const MODELS = {
  ...Object.fromEntries(Array.from({ length: BAGS }, (_, i) => [`bag${i}`, (b, far) => bag(b, 101 + i * 7, far)])),
  cartons, basket, newsbox, mailbox, rack, bicycle, tub, trough, table, chair, board, produce, flowers, cart, kitchen, kiosk, shed, shedEnd
};

/** The Builder of an object, close by or far away. `models`: where it is from */
function modelObject(name, far = false, models = MODELS) {
  const b = new Builder();
  models[name](b, far);
  return b;
}

export { MODELS, BAGS, BAY, GLOW, PICTURE, modelObject, paintSidewalkPrints, print, rod, turned };
