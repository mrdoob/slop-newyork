import { PI, clamp, lerp, ease, curve, blend, rounded, shape, polygonDistance, Surface, Builder, stuff, GLOW } from './modelling.js';

// Cars, vans & pickups made from a few curves and outlines each (car-specs.js). A body is the space where bodyShape() is
// negative: its lower half between the sides, hood, nose & tail, and the cabin on top, every edge rounded. Its skin is then
// cut along the shut lines, windows, lamps & grilles into parts of their own material and depth, as pressed panels are.
// Metres, y up from the road, z forwards; one side is made and mirrored.

const { abs, cos, exp, hypot, max, min, sin, sqrt } = Math;

// ---- What things are made of ------------------------------------------------------------------------------------------

const PAINT = stuff(0xffffff, 0.075, { paint: 1, metal: 0.004 });
const GAP = stuff(0x050506, 0.9);
const SEAM = stuff(0x050506, 0.4, { glow: GLOW.SEAM });
const PLASTIC = stuff(0x17181a, 0.62);
const UNDER = stuff(0x0a0a0b, 0.95);
const RUBBER = stuff(0x0b0b0c, 0.75);
const GLOSS = stuff(0x070809, 0.06, { metal: 0.004 });
const CHROME = stuff(0xd4d8dc, 0.12, { metal: 1 });
const SATIN = stuff(0x9a9ea3, 0.35, { metal: 1 });
const STEEL = stuff(0x55585c, 0.5, { metal: 1 });
const BOWL = stuff(0xb8bcc2, 0.18, { metal: 1 });
const DARK_GLASS = stuff(0x06080a, 0.04, { metal: 0.004 });

const lamp = (hex, glow, power = 1, rough = 0.12) => stuff(hex, rough, { metal: 0.004, glow, power });
const HEAD = lamp(0xe8eef4, GLOW.HEAD);
const RUN = lamp(0xe8eef4, GLOW.RUN);
const AMBER = lamp(0xc85a08, GLOW.TURN);
const TAIL = lamp(0x6a0508, GLOW.TAIL, 0.35);
const TAIL_BAR = lamp(0x9a060a, GLOW.TAIL, 1);
const BRAKE = lamp(0x7a0508, GLOW.BRAKE);
const REVERSE = lamp(0xc9ced2, GLOW.REVERSE);

// ---- Shape ------------------------------------------------------------------------------------------------------------

/** The function of a car's body: about the distance to its skin, negative inside */
function bodyShape(s) {
  const W = curve(s.halfWidth), sill = curve(s.sill), shoulder = curve(s.shoulder), edge = curve(s.edge), crown = curve(s.crown), tumble = curve(s.tumble);
  const noseRake = curve(s.noseRake.y), tailRake = curve(s.tailRake.y);
  const c = s.cabin, roofY = curve(c.roofY);
  const cowlY = edge(c.cowl), deckY = edge(c.deck);
  const headY = roofY(c.roofFront) - 0.01, backY = roofY(c.roofRear) - 0.01;
  // Windshield & rear window: planes, bowed a little
  const wl = hypot(c.cowl - c.roofFront, headY - cowlY), bl = hypot(c.deck - c.roofRear, backY - deckY);
  const wc = (headY - cowlY) / wl, ws = (c.cowl - c.roofFront) / wl;
  const bc = (backY - deckY) / bl, bs = (c.roofRear - c.deck) / bl;
  const archR = s.wheelRadius + s.archGap, crease = s.crease ?? 0.006;
  const cornerF = s.corner?.[0] ?? 0.26, cornerR = s.corner?.[1] ?? 0.2, hoodR = s.hoodRound ?? 0.05;
  const rail = (z) => lerp(c.rail[1], c.rail[0], clamp((z - c.roofRear) / (c.roofFront - c.roofRear), 0, 1));

  let at = NaN, w, si, sh, ed, cr, tu, ry, rw, bw;
  const f = (x, y, z) => {
    if (z !== at) {
      at = z;
      w = W(z); si = sill(z); sh = shoulder(z); ed = edge(z); cr = crown(z); tu = tumble(z);
      ry = roofY(z); rw = rail(z); bw = w - tu - c.inset;
    }
    // The side: tucked in towards the sill, hollow above it, a crease along the shoulder
    const below = (sh - y) / (sh - si), above = (y - sh) / (ed - sh);
    let side = w;
    if (below > 0) side -= s.tuck * min(below, 1.4) ** 2.2 + (s.hollow ?? 0.009) * exp(-(((below - 0.62) / 0.2) ** 2));
    else side -= tu * min(above, 1.5) ** 1.6 + crease * ease(0, 0.12, above);
    const r = hypot(y - s.wheelRadius, abs(z) - s.wheelZ) - archR;
    if (r < 0.12) side += s.archFlare * (1 - ease(0.02, 0.12, r)) * (1 - ease(0.5, 1, above));
    const u = x / w;
    const front = z < 0 ? -9 : z - (s.zFront - noseRake(y) - s.noseRake.plan * u * u);
    const back = z > 0 ? -9 : s.zRear + tailRake(y) + s.tailRake.plan * u * u - z;
    let d = blend(blend(x - side, front, cornerF), back, cornerR);
    d = blend(d, y - ed - cr * (1 - u * u), z > c.cowl ? hoodR : s.deckRound ?? 0.035);
    d = blend(d, si - y, 0.05);
    if (y < ed - 0.1) return d;
    // The cabin
    const t = (y - ed) / (ry - ed);
    let g = (x - lerp(bw, rw, t) - c.bulge * 4 * t * (1 - t)) * 0.96;
    const v = x * x;
    g = blend(g, (z - c.cowl + (s.bow ?? 0.14) * v) * wc + (y - cowlY) * ws, 0.09);
    g = blend(g, (c.deck + (s.backBow ?? 0.1) * v - z) * bc + (y - deckY) * bs, s.backRound ?? 0.07);
    g = blend(g, y - ry + c.roofCrown * (v / (rw * rw)), c.roofEdge * 1.6);
    g = max(g, ed - 0.05 - y);
    return -blend(-d, -g, 0.018);
  };
  return Object.assign(f, { W, sill, shoulder, edge, roofY, rail, side: (y, z) => hitSide(f, y, z), archR });
}

const hitSide = (f, y, z) => {
  let a = 0, b = 1.6;
  for (let i = 0; i < 26; i++) { const m = (a + b) / 2; if (f(m, y, z) < 0) a = m; else b = m; }
  return b;
};

// ---- Outlines ---------------------------------------------------------------------------------------------------------

/** The side windows' outline in (z, y), all of them as one, and its bottom & top as functions of z */
function sideGlass(s, f) {
  const c = s.cabin;
  const bottom = (z) => f.edge(z) + (s.beltRise ?? 0.028);
  const top = (z) => min(s.glassTop ?? 9, f.roofY(z) - c.roofCrown - (s.railDrop ?? 0.062));
  const zf = c.cowl - 0.12, zr = c.glassEnd;
  const points = [];
  const n = 9, tf = c.roofFront - 0.055, tr = s.glassTopRear ?? min(c.roofRear + 0.1, zr + 0.28);
  for (let i = 0; i <= n; i++) { const z = lerp(zf, zr, i / n); points.push([z, bottom(z), i === 0 ? 0.012 : i === n ? 0.05 : 0]); }
  for (let i = 0; i <= n; i++) { const z = lerp(tr, tf, i / n); points.push([z, top(z), i === n ? 0.05 : i === 0 ? 0.09 : 0]); }
  return { outline: rounded(points.reverse()), bottom, top };
}

/** A quadrilateral lamp [inner, outer] of [u, bottom, top], u running round the corner of the car */
const lampOutline = ({ inner: [u0, b0, t0], outer: [u1, b1, t1], round, slant = 0 }) => shape([[u0, b0], [u1, b1], [u1, t1], [u0 + slant, t0]], round);

const mirrored = (points) => [...points, ...points.filter(([x]) => x > 1e-6).map(([x, y]) => [-x, y]).reverse()];

// How finely each level is made: cells round & along, the bend & length at which edges split, rounds, size at cuts
const DETAIL = [
  { nu: 40, nv: 66, bend: 0.24, least: 0.016, rounds: 3, cut: 0.06 },
  { nu: 18, nv: 30, bend: 0.3, least: 0.07, rounds: 3, cut: 0.12 },
  { nu: 11, nv: 20, bend: 0.4, least: 0.12, rounds: 2, cut: 0.22 },
  { nu: 7, nv: 14, bend: 0.6, least: 0.25, rounds: 1, cut: 0.4 }
];

/**
 * Plans the cuts of a surface. First it is made finer along every edge to come (`fine`: triangles of a size where g is 0, or
 * also below that if `within`), then it's cut
 */
function cutter(shell) {
  const edges = [], cuts = [];
  return {
    fine: (g, size, within = false) => edges.push([g, size, within]),
    cut: (...args) => cuts.push(args),
    make() {
      shell.refine((x, y, z, d) => {
        for (const [g, size, within] of edges) {
          if (d <= size) continue;
          const v = g(x, y, z);
          if (v < d * 0.6 && (within || v > d * -0.6)) return size;
        }
        return 9;
      }, 3);
      for (const args of cuts) shell.cut(...args);
      return shell;
    }
  };
}

const _shells = new Map();

/** A car's whole skin, at the detail of a level */
function wholeSkin(s, f, level) {
  const key = `${s.skin}${level}`;
  if (_shells.has(key)) return _shells.get(key).copy();
  const q = DETAIL[level], shell = new Surface(f);
  const mid = s.spine ?? (f.sill(0) + f.edge(0)) / 2;
  const zf = s.zFront - 0.5, zr = s.zRear + 0.45, fan = 0.2;
  shell.sheet(q.nu, q.nv, (u, v) => {
    const a = (u - 0.5) * PI, e = v < fan ? v / fan - 1 : v > 1 - fan ? (v - 1 + fan) / fan : 0;
    const p = (e * PI) / 2, z = lerp(zr, zf, clamp((v - fan) / (1 - 2 * fan), 0, 1));
    const co = abs(e) === 1 ? 0 : cos(p);
    return [0, mid, z, u === 0 || u === 1 ? 0 : cos(a) * co, sin(a) * co, sin(p)];
  }).weld();
  shell.refine(() => 9, q.rounds, { bend: q.bend, least: q.least });
  _shells.set(key, shell);
  return shell.copy();
}

/** A car's skin, cut into regions. `lining`: only the windows, as seen from inside */
function cutSkin(s, f, level, lining = false) {
  const q = DETAIL[level], c = s.cabin, shell = wholeSkin(s, f, level);
  const skin = cutter(shell);

  const { outline } = sideGlass(s, f);
  const dlo = polygonDistance(outline);
  const cowlY = f.edge(c.cowl), headY = f.roofY(c.roofFront) - c.roofCrown;
  const backTop = f.roofY(c.roofRear) - c.roofCrown - (s.backGlassTop ?? 0.075), backLow = s.backGlassLow ?? f.edge(c.deck) + 0.04;
  const shield = shape(mirrored([[0, cowlY - 0.03], [f.W(c.cowl) - 0.24, cowlY - 0.03], [c.rail[0] - 0.045, headY - 0.045], [0, headY - 0.03]]), 0.05);
  const backWide = s.backGlassWide ?? [f.W(c.deck) - 0.27, c.rail[1] - 0.075];
  const back = s.noBackGlass ? () => 1 : shape(mirrored([[0, backLow], [backWide[0], backLow], [backWide[1], backTop], [0, backTop + 0.01]]), 0.06);
  const middle = (c.cowl + c.roofRear) / 2;
  const G = {
    side: (x, y, z) => (x < 0.3 ? 1 : dlo(z, y)),
    front: (x, y, z) => (z < c.roofFront - 0.15 || z > c.cowl + 0.12 ? 1 : shield(x, y)),
    back: (x, y, z) => (z > min(middle, c.roofRear + 0.1) ? 1 : back(x, y))
  };
  if (q.cut) for (const g of Object.values(G)) skin.fine(g, q.cut);
  const seal = level < 2 ? 0.014 : 0;

  // Windows, in their black surrounds, with the pillars between them
  if (!lining) {
    skin.cut(G.side, 'frame');
    skin.cut(G.front, 'frit', [0]);
    if (!s.noBackGlass) skin.cut(G.back, 'frit2', [0]);
  }
  if (level < 3) {
    const stops = [9, ...c.pillars, -9];
    for (let i = 0; i + 1 < stops.length; i++) {
      const a = stops[i] - 0.045, b = stops[i + 1] + 0.045;
      skin.cut((x, y, z) => max(x < 0.3 ? 1 : dlo(z, y) + seal, z - a, b - z), `side${i}`, [lining ? 0 : 'frame']);
    }
    skin.cut((x, y, z) => G.front(x, y, z) + seal * 1.6, 'front', [lining ? 0 : 'frit']);
    skin.cut((x, y, z) => G.back(x, y, z) + seal * 1.6, 'back', [lining ? 0 : 'frit2']);
  }
  if (lining) return { skin: skin.make() };

  // Wheel arches
  for (const [name, wz] of [['arch', s.wheelZ], ['arch2', -s.wheelZ]]) {
    const p = s.archPower ?? 2;
    const g = (x, y, z) => (x < 0.45 ? 1 : (abs((y - s.wheelRadius) / f.archR) ** p + abs((z - wz) / f.archR) ** p) ** (1 / p) * f.archR - f.archR);
    if (q.cut) skin.fine(g, q.cut);
    skin.cut(g, name);
    if (s.cladding && level < 3) skin.cut((x, y, z) => g(x, y, z) - 0.05, 'clad', [0]);
  }
  const foot = (x, y, z) => y - f.sill(z) - 0.012;
  if (level === 2) skin.fine(foot, q.cut);
  if (level < 3) skin.cut(foot, 'under', [0]);
  if (s.cladding) skin.cut((x, y) => y - s.cladding, 'clad', [0]);

  // A pickup's bed, open
  if (s.bed) {
    const [w, z0, z1] = s.bed, g = (x, y, z) => (y < f.edge(z) - 0.1 ? 1 : blend(blend(x - w, z - z0, 0.05), z1 - z, 0.05));
    if (q.cut) skin.fine(g, q.cut * 1.5);
    skin.cut(g, 'bed', [0]);
  }

  // Lamps, grilles & intakes. u carries on round the corner from |x| along the side
  const { front, rear } = s;
  const uf = (x, z) => x + max(0, s.zFront - 0.2 - z), ur = (x, z) => x + max(0, z - s.zRear - 0.17);
  const near = (z, reach = 0.8) => z > s.zFront - reach, far = (z, reach = 0.7) => z < s.zRear + reach;
  const fine = (g, size) => { if (level < 3) skin.fine(g, size * [1, 2.5, 4][level], true); };
  const head = lampOutline(front.lamp), tail = lampOutline(rear.lamp);
  const gHead = (x, y, z) => (near(z) ? head(uf(x, z), y) : 1), gTail = (x, y, z) => (far(z) ? tail(ur(x, z), y) : 1);
  fine(gHead, 0.045); fine(gTail, 0.045);
  skin.cut(gHead, 'head', [0]);
  skin.cut(gTail, 'tail', [0]);
  const panel = (outline, r, name, end = near, size = 0.06, from = [0, 'clad']) => {
    const p = shape(mirrored(outline), r), g = (x, y, z) => (end(z, 0.5) ? p(x, y) : 1);
    fine(g, size);
    skin.cut(g, name, from);
    return p;
  };
  const inner = (name, p, by, into, end = near) => skin.cut((x, y, z) => (end(z, 0.5) ? p(x, y) + by : 1), into, [name]);
  // horizontal bars across a region: each the cut below its top, less the one below its foot
  const bars = (name, into, y0, step, half, y1) => {
    for (let y = y1; y > y0; y -= step) {
      skin.cut((x, v) => v - y - half, into, [name]);
      skin.cut((x, v) => v - y + half, name, [into]);
    }
  };
  if (level < 3 && front.grille) {
    const { outline, round, frame, blackFrame } = front.grille;
    const p = panel(outline, round, 'grilleFrame');
    inner('grilleFrame', p, frame, 'grille');
    if (level < 2 && !front.grille.solid) {
      const y0 = min(...outline.map((o) => o[1])), y1 = max(...outline.map((o) => o[1]));
      const n = front.grille.count ?? 5, step = (y1 - y0 - frame * 2) / n;
      bars('grille', 'bar', y0 + frame, step, step * (front.grille.weight ?? 0.2), y1 - frame - step / 2);
      if (front.grille.uprights) {
        for (let x = 0.045; x < 0.6; x += 0.045) {
          skin.cut((u) => u - x - 0.004, 'bar', ['grille']);
          skin.cut((u) => u - x + 0.004, 'grille', ['bar']);
        }
      }
    }
    void blackFrame;
  }
  if (level < 3 && front.intake) panel(front.intake.outline, front.intake.round, 'intake');
  if (level < 2 && front.fogs) {
    const [x, y, w, h] = front.fogs, p = shape([[x - w, y - h], [x + w, y - h], [x + w, y + h], [x - w, y + h]], min(w, h) * 0.6);
    fine((u, v, z) => (near(z, 0.6) ? p(uf(u, z), v) : 1), 0.03);
    skin.cut((u, v, z) => (near(z, 0.6) ? p(uf(u, z), v) : 1), 'fog', [0, 'clad']);
  }
  if (level < 3 && front.skid) panel(front.skid, 0.02, 'skid');
  if (level < 3 && rear.skid) panel(rear.skid, 0.02, 'skid', far);
  if (level < 3 && rear.applique) panel(rear.applique, 0.02, 'applique', far, 0.06, [0]);
  if (level < 3 && rear.reverse) panel2(skin, rear.reverse, 'reverse', far, ['applique', 0], fine);
  if (level < 2 && rear.reflector) {
    const [x, y, w, h] = rear.reflector;
    panel2(skin, [[x - w, y - h], [x + w, y - h], [x + w, y + h], [x - w, y + h]], 'reflector', far, [0, 'clad'], fine);
  }
  for (const [name, y0, y1, end] of [['bumper', ...(front.bumper ?? [0, 0]), near], ['bumper', ...(rear.bumper ?? [0, 0]), far]]) {
    if (y1) skin.cut((x, y, z) => (end(z, 0.6) ? max(y0 - y, y - y1) : 1), name, [0, 'clad']);
  }

  // Tail lamps: a bright band, the turn signal & the reverse lamp
  if (level < 3) {
    const { inner: [u0, b0, t0], outer: [u1, b1, t1] } = rear.lamp, tall = t0 - b0 > (min(u1, 1.1) - u0) * 0.7;
    const ya = lerp(b0, t0, 0.36), yb = lerp(b0, t0, 0.18);
    void b1; void t1;
    skin.cut((x, y, z) => tail(ur(x, z), y) + 0.012, 'lens', ['tail']);
    if (tall) {
      skin.cut((x, y) => y - ya, 'turn', ['lens']);
      skin.cut((x, y) => y - yb, rear.reverse ? 'brake' : 'reverse', ['turn']);
    } else {
      const v = lerp(u0, u1, 0.36), y0 = lerp(b0, t0, 0.46);
      skin.cut((x, y, z) => max(ur(x, z) - v, y - y0), rear.reverse ? 'brake' : 'reverse', ['lens']);
      skin.cut((x, y) => y - y0, 'turn', ['lens']);
    }
  }

  // Shut lines
  if (level < 2) shutLines(s, f, skin, dlo, { near, far, uf, ur, level, fine });
  return { skin: skin.make() };
}

function panel2(skin, outline, name, end, from, fine) {
  const p = shape(outline, 0.012), g = (x, y, z) => (end(z, 0.5) ? p(x, y) : 1);
  fine(g, 0.04);
  skin.cut(g, name, from);
}

function shutLines(s, f, skin, dlo, { near, far, level }) {
  const c = s.cabin, half = level ? 0.0035 : 0.0024, from = [0, 'clad'];
  // A panel inside g < 0: its edge becomes a gap, from the outside in
  const line = (g, name, within = from) => {
    skin.fine(g, level ? 0.16 : 0.07);
    skin.cut((x, y, z) => g(x, y, z) - half, 'gap', within);
    skin.cut((x, y, z) => g(x, y, z) + half, name, ['gap']);
  };
  const [first, ...rest] = s.doors;
  const low = (z) => f.sill(z) + 0.075;
  let zf = first;
  rest.forEach((zr, i) => {
    const r = f.archR + 0.035, wz = zr < 0 ? -s.wheelZ : s.wheelZ;
    const own = (x, y, z) => {
      if (x < 0.4) return 1;
      const round = 0.06;
      const box = blend(blend(z - zf, zr - z, round), low(z) - y, round);
      const lower = max(box, y - f.edge(z));
      const upper = max(dlo(z, y) - 0.03, zr - z, i ? z - zf : -1);
      return max(min(lower, upper), i === rest.length - 1 ? r - hypot(y - s.wheelRadius, z - wz) : -1);
    };
    line(own, `door${i}`);
    zf = zr;
  });
  // The hood, and the trunk lid, tailgate or liftgate
  const hoodY = s.front.hood, wide = s.hoodWide ?? 0.1;
  line((x, y, z) => (z < c.cowl - 0.2 ? 1 : blend(blend(x - (f.W(z) - wide - (s.hoodTaper ?? 0.12) * ease(c.cowl, s.zFront, z)), c.cowl - 0.02 - z + 0.14 * x * x, 0.03), hoodY - y, 0.03)), 'hood');
  if (s.rear.lid) {
    const [w, y0] = s.rear.lid, top = s.liftgate ? f.roofY(c.roofRear) - 0.075 : 9;
    const zl = s.liftgate ? s.zRear + 0.75 : c.deck - 0.02;
    line((x, y, z) => blend(blend(x - w, z - zl - (s.liftgate ? 0 : 0.1 * x * x), 0.03), max(y0 - y, y - top), 0.03), 'lid');
    if (s.barnDoors) line((x, y, z) => (z < s.zRear + 0.4 ? max(x - 0.0025, y0 - y, y - top) : 1), 'lid2', ['lid']);
  }
  // Bumpers' seams, from the lamps to the arches; the fuel door
  line((x, y, z) => (near(z, 0.95) ? max(y - s.front.lamp.outer[1] + 0.02 - 0.12 * (s.zFront - z), s.wheelZ + 0.25 - z) : 1), 'bumperF');
  if (!s.rear.bumper) line((x, y, z) => (far(z, 0.95) ? max(y - min(s.rear.lamp.outer[1], s.rear.lid?.[1] ?? 9) + 0.012, z + s.wheelZ + 0.25) : 1), 'bumperR');
  const fz = s.fuel ?? -s.wheelZ - 0.05, fy = f.shoulder(fz) - 0.02;
  const cap = shape([[fz - 0.09, fy - 0.075], [fz + 0.09, fy - 0.075], [fz + 0.09, fy + 0.075], [fz - 0.09, fy + 0.075]], 0.03);
  if (!level) line((x, y, z) => (x < 0.5 ? 1 : cap(z, y)), 'fuel');
}

export {
  bodyShape, cutter, sideGlass, lampOutline, mirrored, cutSkin, DETAIL,
  PAINT, GAP, SEAM, PLASTIC, UNDER, RUBBER, GLOSS, CHROME, SATIN, STEEL, BOWL, DARK_GLASS, HEAD, RUN, AMBER, TAIL, TAIL_BAR, BRAKE, REVERSE, lamp, Builder
};
