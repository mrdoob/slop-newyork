import { Builder, clamp } from './modelling.js';
import { BODY_SPECS } from './car-specs.js';
import { BUS_SPEC, modelBus } from './bus.js';
import * as body from './car-body.js';
import { buildWheel, addWells, addFarBody, addFarCabin, addPlate, addSide, addMiddle, addCabin, LINING, TRIM } from './car-parts.js';
import { addTaxiSigns, addPoliceKit } from './car-parts.js';
import { DECALS } from './car-decals.js';

// Puts a car together at a level of detail: 0 close by, with a cabin behind clear glass, to 3 far away

const { PAINT, GAP, PLASTIC, UNDER, GLOSS, CHROME, SATIN, BOWL, RUN, TAIL, LENS, TAIL_BAR, BRAKE, AMBER, REVERSE } = body;

function regionsOf(s, level) {
  const deep = level === 0 ? 1 : 0;
  const front = s.front, grille = front.grille ?? {};
  const bar = grille.dark ? GLOSS : CHROME;
  const r = {
    0: { m: PAINT }, under: { m: UNDER }, bumperF: { m: PAINT }, bumperR: { m: PAINT }, hood: { m: PAINT }, lid: { m: PAINT }, lid2: { m: PAINT }, fuel: { m: PAINT },
    gap: { m: body.SEAM },
    frame: { m: GLOSS, sink: 0.002 * deep }, frit: { m: GLOSS, sink: 0.004 * deep }, frit2: { m: GLOSS, sink: 0.004 * deep },
    arch: { open: 0.035, m: UNDER, wall: PAINT }, arch2: { open: 0.035, m: UNDER, wall: PAINT },
    clad: { m: PLASTIC }, bumper: { m: s.chrome ? CHROME : PLASTIC }, bumper2: { m: PLASTIC },
    head: { m: BOWL, sink: 0.05, wall: PLASTIC }, // (the same at every level, or the lamps would pop)
    ...(s.rear.shelf
      ? { bezel: { m: GAP, sink: 0.004 * deep, wall: PAINT }, tail: { m: TAIL_BAR, sink: 0.001 * deep }, lens: { m: LENS, sink: 0.007 * deep, wall: TAIL }, rib: { m: TAIL, sink: 0.007 * deep, wall: TAIL } }
      : { tail: { m: TAIL, sink: 0.003 * deep, wall: GAP }, lens: { m: TAIL_BAR, sink: 0.006 * deep, wall: TAIL } }),
    brake: { m: BRAKE, sink: 0.006 * deep, wall: TAIL },
    turn: { m: s.rear.lamp.turn === 'amber' ? AMBER : BRAKE, sink: 0.006 * deep, wall: TAIL }, reverse: { m: REVERSE, sink: 0.006 * deep, wall: TAIL },
    grilleFrame: { m: grille.blackFrame ? GLOSS : CHROME }, grille: { m: level > 1 && !grille.solid ? body.farGrille(grille) : GAP, sink: 0.05 * deep, wall: PLASTIC }, bar: { m: bar, sink: 0.012 * deep },
    intake: { m: GAP, sink: 0.05 * deep, wall: PLASTIC }, fog: { m: BOWL, sink: 0.03, wall: PLASTIC },
    bed: { open: s.bed?.[3] ?? 0.1, m: PLASTIC },
    valance: { m: PLASTIC, sink: 0.012 * deep }, press: { m: PAINT, sink: 0.014 * deep }, well: { m: s.bed ? PLASTIC : PAINT, sink: 0.02 * deep },
    skid: { m: SATIN }, applique: { m: GLOSS, sink: 0.004 * deep }
  };
  for (let i = 0; i < 4; i++) {
    r[`door${i}`] = { m: PAINT };
    for (const name of [`side${i}`, 'front', 'back']) r[name] = { open: 0.036, m: body.RUBBER };
  }
  if (s.blindFrom) for (let i = s.blindFrom; i < 4; i++) r[`side${i}`] = { m: PAINT };
  return r;
}

const GLASS = { tint: [0, 0, 0, 0], finish: [0.03, 0, 0, 1] };
const PRIVACY = { tint: [0, 0, 0, 1], finish: [0.03, 0, 0, 1] };

const _cache = new Map(), _skins = new Map();
const remember = (key, make) => { if (!_skins.has(key)) _skins.set(key, make()); return _skins.get(key); };

// Where the low beam & the tail lamp of the left (+x) side are, for the light they cast (traffic.js): on the body's skin, in
// front of the outer projector & at the middle of the tail lamp
for (const s of Object.values(BODY_SPECS)) {
  const f = body.bodyShape(s);
  const at = ({ inner: [u0, b0, t0], outer: [u1, b1, t1] }, dir, reach, t) =>
    body.onEnd(s, f, dir, u0 + (Math.min(u1, reach) - u0) * t, (b0 + t0 + (b1 + t1 - b0 - t0) * t) / 2);
  s.headlight = at(s.front.lamp, 1, 1.05, (s.front.lamp.projectors ?? [0.4]).at(-1));
  s.taillight = at(s.rear.lamp, -1, 1, 0.5);
}
BODY_SPECS.bus = BUS_SPEC;

/** { body, glass, wheel }: Builders. wheel: the left one, about its hub. `driver`: with someone at the wheel */
function modelCar(kind, level, { driver = true } = {}) {
  const key = `${kind}${level}${driver}`;
  if (_cache.has(key)) return _cache.get(key);
  if (kind === 'bus') {
    const bus = modelBus(level);
    _cache.set(key, bus);
    return bus;
  }
  const s = BODY_SPECS[kind], f = body.bodyShape(s);
  const b = new Builder(), glass = new Builder(), wheel = new Builder();
  const skin = level < 3 && remember(`${s.skin}${level}`, () => body.cutSkin(s, f, level).skin);
  if (skin) b.surface(skin, regionsOf(s, level)); else addFarBody(b, s, f, glass, (i) => (s.privacyGlass && i > 2 ? PRIVACY : GLASS));
  if (level < 3) {
    // The lining: the skin again, coarser, from inside
    const c = s.cabin;
    const lining = remember(`${s.skin}lining${Math.max(level, 1)}`, () => {
    const { skin: lining } = body.cutSkin(s, f, Math.max(level, 1), true);
    const keep = [[], []];
    lining.R.forEach((region, i) => {
      const z = [0, 1, 2].reduce((a, k) => a + lining.P[lining.T[i * 3 + k] * 3 + 2] / 3, 0);
      const y = [0, 1, 2].reduce((a, k) => a + lining.P[lining.T[i * 3 + k] * 3 + 1] / 3, 0);
      if (z > c.cowl - 0.05 && y < f.edge(z) + 0.03) return;
      if (z < (s.liftgate ? s.zRear : c.deck) || y < f.sill(z) + 0.05) return;
      keep[0].push(...lining.T.slice(i * 3, i * 3 + 3)); keep[1].push(region);
    });
    [lining.T, lining.R] = keep;
    return lining;
    });
    const m = (x, y, z) => (y > f.edge(clamp(z, c.deck, c.cowl)) + 0.05 ? LINING : TRIM);
    b.surface(lining, { 0: { m, sink: 0.035, noWall: true } }, { inside: true });
    glass.surface(skin, {
      ...Object.fromEntries(['front', 'side0', ...(s.privacyGlass ? [] : ['side1', 'side2', 'back'])].map((k) => [k, { m: GLASS, sink: 0.006, noWall: true }])),
      ...(s.privacyGlass ? Object.fromEntries(['side1', 'side2', 'back'].map((k) => [k, { m: PRIVACY, sink: 0.006, noWall: true }])) : {}),
      head: { m: GLASS, sink: 0.001, noWall: true }, fog: { m: GLASS, sink: 0.001, noWall: true }
    });
  }
  if (skin) addWells(b, s, f, level);
  if (s.bed) { const [w, z0, z1, d] = s.bed, y = f.edge(-2) - d + 0.03; b.quad([[0, y, z0], [w + 0.1, y, z0], [w + 0.1, y, z1], [0, y, z1]], PLASTIC); }
  addSide(b, s, f, level);
  if (s.sign) addTaxiSigns(b, s, f, level);
  if (s.police) addPoliceKit(b, s, f, level);
  b.mirror([0, 0]);
  glass.mirror([0, 0]);
  for (const add of b.later ?? []) add();
  addMiddle(b, s, f, level);
  if (level < 3) addCabin(b, s, f, level, { driver }); else addFarCabin(b, s, f, driver);
  addPlate(b, f, s.plates[0], 1, s.zFront - 0.8, DECALS[kind === 'taxi' ? 'plateTaxi' : 'plate0'], 0, undefined, level < 3);
  addPlate(b, f, s.plates[1], -1, s.zRear + 0.8, DECALS[kind === 'taxi' ? 'plateTaxi' : 'plate0'], level || !s.rear.shelf ? 0 : 0.018, undefined, level < 3);
  buildWheel(wheel, s.wheelRadius, { ...s.wheel, out: f.side(f.shoulder(s.wheelZ), s.wheelZ) + 0.03 - s.wheelX }, level);
  const made = { spec: s, f, body: b, glass: glass.triangles ? glass : null, wheel };
  _cache.set(key, made);
  return made;
}

/** Arrays of the builders of [builder, { wheel, x, y, z, turned }] parts, packed: 28 bytes a vertex */
function packParts(parts) {
  const count = parts.reduce((n, [b]) => n + b.position.length / 3, 0);
  const position = new Float32Array(count * 3), normal = new Int8Array(count * 4), tint = new Uint8Array(count * 4), finish = new Uint8Array(count * 4), uv = new Uint16Array(count * 2);
  const index = new (count > 65535 ? Uint32Array : Uint16Array)(parts.reduce((n, [b]) => n + b.index.length, 0));
  let v = 0, i = 0;
  for (const [b, { wheel = 0, x = 0, y = 0, z = 0, turned = false } = {}] of parts) {
    const flip = turned ? -1 : 1; // (a half turn about the vertical: the right wheels)
    for (const k of b.index) index[i++] = k + v;
    for (let k = 0; k < b.position.length / 3; k++, v++) {
      position[v * 3] = b.position[k * 3] * flip + x;
      position[v * 3 + 1] = b.position[k * 3 + 1] + y;
      position[v * 3 + 2] = b.position[k * 3 + 2] * flip + z;
      normal[v * 4] = Math.round(b.normal[k * 3] * 127 * flip);
      normal[v * 4 + 1] = Math.round(b.normal[k * 3 + 1] * 127);
      normal[v * 4 + 2] = Math.round(b.normal[k * 3 + 2] * 127 * flip);
      normal[v * 4 + 3] = b.driver && k >= b.driver[0] && k < b.driver[1] ? 32 : wheel * 127; // (see carPosition in cars.js)
      for (let e = 0; e < 3; e++) tint[v * 4 + e] = Math.round(Math.sqrt(b.tint[k * 4 + e]) * 255); // (squared in the shader: finer steps in the dark)
      tint[v * 4 + 3] = Math.round(b.tint[k * 4 + 3] * 255);
      for (let e = 0; e < 4; e++) finish[v * 4 + e] = Math.round(b.finish[k * 4 + e] * 255);
      uv[v * 2] = b.uv[k * 2] * 65535;
      uv[v * 2 + 1] = b.uv[k * 2 + 1] * 65535;
    }
  }
  return { position, normal, tint, finish, uv, index };
}

/** The arrays of a car's geometry. part: 'whole' (with wheels & driver), 'body' (without), 'glass', or a 'left' or 'right' wheel */
function carArrays(kind, level, part) {
  const { body, glass, wheel, spec } = modelCar(kind, level, { driver: part !== 'body' });
  if (part === 'glass') return glass && packParts([[glass]]);
  if (part === 'body') return packParts([[body]]);
  if (part !== 'whole') return packParts([[wheel, { turned: part === 'right' }]]);
  const parts = [[body]];
  for (const side of [1, -1]) {
    for (const end of [1, -1]) parts.push([wheel, { turned: side < 0, x: side * spec.wheelX, y: spec.wheelRadius, z: end * spec.wheelZ, wheel: end }]);
  }
  return packParts(parts);
}

export { modelCar, carArrays, packParts, BODY_SPECS };
