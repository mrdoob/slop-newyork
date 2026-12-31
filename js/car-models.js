import { Builder, clamp } from './modelling.js';
import { BODY_SPECS } from './car-specs.js';
import { BUS_SPEC, modelBus } from './bus.js';
import * as body from './car-body.js';
import { buildWheel, addWells, addPlate, addSide, addMiddle, addCabin, LINING, TRIM } from './car-parts.js';
import { addTaxiSigns, addPoliceKit } from './car-parts.js';
import { DECALS } from './car-decals.js';

// Puts a car together at a level of detail: 0 close by, with a cabin behind clear glass, to 3 far away

const { PAINT, GAP, PLASTIC, UNDER, GLOSS, CHROME, SATIN, BOWL, DARK_GLASS, HEAD, RUN, TAIL, TAIL_BAR, BRAKE, AMBER, REVERSE } = body;

function regionsOf(s, level) {
  const clear = level < 2, deep = level === 0 ? 1 : 0;
  const front = s.front, grille = front.grille ?? {};
  const bar = grille.dark ? GLOSS : CHROME;
  const r = {
    0: { m: PAINT }, under: { m: UNDER }, bumperF: { m: PAINT }, bumperR: { m: PAINT }, hood: { m: PAINT }, lid: { m: PAINT }, lid2: { m: PAINT }, fuel: { m: PAINT },
    gap: { m: GAP, sink: level ? 0 : 0.007 },
    frame: { m: GLOSS, sink: 0.002 * deep }, frit: { m: GLOSS, sink: 0.004 * deep }, frit2: { m: GLOSS, sink: 0.004 * deep },
    arch: { open: 0.035, m: UNDER, wall: PAINT }, arch2: { open: 0.035, m: UNDER, wall: PAINT },
    clad: { m: PLASTIC }, bumper: { m: s.chrome ? CHROME : PLASTIC },
    head: { m: level ? HEAD : BOWL, sink: 0.05 * deep, wall: PLASTIC },
    tail: { m: TAIL, sink: 0.003 * deep, wall: GAP }, lens: { m: TAIL_BAR, sink: 0.006 * deep, wall: TAIL }, brake: { m: BRAKE, sink: 0.006 * deep, wall: TAIL },
    turn: { m: s.rear.lamp.turn === 'amber' ? AMBER : BRAKE, sink: 0.006 * deep, wall: TAIL }, reverse: { m: REVERSE, sink: 0.006 * deep, wall: TAIL },
    grilleFrame: { m: grille.blackFrame ? GLOSS : CHROME }, grille: { m: GAP, sink: 0.05 * deep, wall: PLASTIC }, bar: { m: bar, sink: 0.012 * deep },
    intake: { m: GAP, sink: 0.05 * deep, wall: PLASTIC }, fog: { m: level ? RUN : BOWL, sink: 0.03 * deep, wall: PLASTIC },
    bed: { open: s.bed?.[3] ?? 0.1, m: PLASTIC },
    skid: { m: SATIN }, applique: { m: GLOSS, sink: 0.004 * deep }, reflector: { m: TAIL }
  };
  for (let i = 0; i < 4; i++) {
    r[`door${i}`] = { m: PAINT };
    for (const name of [`side${i}`, 'front', 'back']) r[name] = clear ? { open: 0.036, m: GLOSS } : { m: DARK_GLASS };
  }
  if (clear && s.blindFrom) for (let i = s.blindFrom; i < 4; i++) r[`side${i}`] = { m: PAINT };
  return r;
}

const GLASS = { tint: [0, 0, 0, 0], finish: [0.03, 0, 0, 1] };
const PRIVACY = { tint: [0, 0, 0, 1], finish: [0.03, 0, 0, 1] };

const _cache = new Map();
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
  const { skin } = body.cutSkin(s, f, level);
  b.surface(skin, regionsOf(s, level));
  if (level < 2) {
    // The lining: the skin again, coarser, from inside
    const { skin: lining } = body.cutSkin(s, f, 1, true);
    const c = s.cabin, keep = [[], []];
    lining.R.forEach((region, i) => {
      const z = [0, 1, 2].reduce((a, k) => a + lining.P[lining.T[i * 3 + k] * 3 + 2] / 3, 0);
      const y = [0, 1, 2].reduce((a, k) => a + lining.P[lining.T[i * 3 + k] * 3 + 1] / 3, 0);
      if (z > c.cowl - 0.05 && y < f.edge(z) + 0.03) return;
      if (z < (s.liftgate ? s.zRear : c.deck) || y < f.sill(z) + 0.05) return;
      keep[0].push(...lining.T.slice(i * 3, i * 3 + 3)); keep[1].push(region);
    });
    [lining.T, lining.R] = keep;
    const m = (x, y, z) => (y > f.edge(clamp(z, c.deck, c.cowl)) + 0.05 ? LINING : TRIM);
    b.surface(lining, { 0: { m, sink: 0.035, noWall: true } }, { inside: true });
    glass.surface(skin, {
      ...Object.fromEntries(['front', 'side0', ...(s.privacyGlass ? [] : ['side1', 'side2', 'back'])].map((k) => [k, { m: GLASS, sink: 0.006, noWall: true }])),
      ...(s.privacyGlass ? Object.fromEntries(['side1', 'side2', 'back'].map((k) => [k, { m: PRIVACY, sink: 0.006, noWall: true }])) : {}),
      ...(level === 0 ? { head: { m: GLASS, sink: 0.001, noWall: true }, fog: { m: GLASS, sink: 0.001, noWall: true } } : {})
    });
  }
  addWells(b, s, f, level);
  if (s.bed) { const [w, z0, z1, d] = s.bed, y = f.edge(-2) - d + 0.03; b.quad([[0, y, z0], [w + 0.1, y, z0], [w + 0.1, y, z1], [0, y, z1]], PLASTIC); }
  addSide(b, s, f, level);
  if (s.sign) addTaxiSigns(b, s, f, level);
  if (s.police) addPoliceKit(b, s, f, level);
  b.mirror([0, 0]);
  glass.mirror([0, 0]);
  for (const add of b.later ?? []) add();
  addMiddle(b, s, f, level);
  if (level < 2) {
    addCabin(b, s, f, level, { driver });
    addPlate(b, f, s.plates[0], 1, s.zFront - 0.8, DECALS[kind === 'taxi' ? 'plateTaxi' : 'plate0']);
    addPlate(b, f, s.plates[1], -1, s.zRear + 0.8, DECALS[kind === 'taxi' ? 'plateTaxi' : 'plate0']);
  }
  buildWheel(wheel, s.wheelRadius, s.wheel, level);
  const made = { spec: s, f, body: b, glass: glass.triangles ? glass : null, wheel };
  _cache.set(key, made);
  return made;
}

export { modelCar, BODY_SPECS };
