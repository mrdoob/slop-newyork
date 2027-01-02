import * as THREE from 'three/webgpu';
import { Fn, attribute, color, float, floor, fract, length, mix, mod, normalLocal, positionWorld, smoothstep, step, texture, uv, varying, vec2, vec3 } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cityUniforms } from './tsl-materials.js';
import { SIGNAL_TIMING, CENTRAL_PARK_BOUNDS } from './city-config.js';
import { stuff } from './modelling.js';
import { print, rod, turned } from './sidewalk-models.js';

// Street lights, traffic signals & the signs on them, after the city's own standards: tapered octagonal steel poles with LED
// cobra heads on most streets, Bishop's Crooks with teardrop lamps in the older neighbourhoods, and signal poles with a mast
// arm held up by guy rods. Metres, y up from the pavement; +x points to the roadway the arm reaches over.

const { PI, cos, sin } = Math;
const COBRA = { x: 2.6, y: 8.84 }; // the lens of an octagonal pole's lamp
const CROOK = { x: 1.2, y: 6.78 }; // the middle of a Bishop's Crook's glass
const SIGNAL = { lampX: 2.1, lampY: 8.66, arm: 6.1, reach: 6.6, heads: [3.1, 5.5], headY: 5.42 };
const LENS_Y = [0.36, 0, -0.36], LENS_R = 0.148, HEAD_D = 0.3;

// Neighbourhoods with Bishop's Crooks: historic districts, and those whose business districts put them up
const CROOKED = new Set(['fidi', 'civic_center', 'tribeca', 'soho', 'hudson_square', 'little_italy', 'village', 'west_village', 'flatiron', 'nomad', 'gramercy', 'murray_hill', 'midtown', 'billionaires_row', 'ues']);

// ---- Shapes seen from any distance ---------------------------------------------------------------------------------------

const lathe = (profile, sides) => new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), sides);
const octagon = (...profile) => lathe(profile, 8).rotateY(PI / 8).toNonIndexed();
const tube = (points, r, sides, steps) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map(([x, y, z = 0]) => new THREE.Vector3(x, y, z))), steps, r, sides).toNonIndexed();
const taper = (r0, r1, length, sides = 8) => new THREE.CylinderGeometry(r1, r0, length, sides, 1, true).toNonIndexed(); // (up from r0 to r1)
function flat(list) { // the facets of an octagon
  const merged = mergeGeometries(list);
  merged.computeVertexNormals();
  return merged;
}
const cobra = (x, y) => [
  new THREE.SphereGeometry(1, 10, 5, 0, PI * 2, 0, PI / 2).scale(0.37, 0.1, 0.17).translate(x, y, 0).toNonIndexed(),
  new THREE.CircleGeometry(1, 10).rotateX(PI / 2).scale(0.37, 1, 0.17).translate(x, y, 0).toNonIndexed()
];
const lens = (x, y) => new THREE.PlaneGeometry(0.44, 0.2).rotateX(PI / 2).translate(x + 0.06, y - 0.006, 0);

function poleGeometries() {
  const octagonal = flat([
    octagon([0.21, 0], [0.2, 0.46], [0.105, 0.56], [0.055, 8.5], [0, 8.53]),
    tube([[0, 8.3], [0.35, 8.62], [1.1, 8.84], [COBRA.x - 0.3, COBRA.y + 0.05]], 0.034, 5, 5),
    ...cobra(COBRA.x, COBRA.y)
  ]);
  const crook = mergeGeometries([
    lathe([[0.25, 0], [0.24, 0.16], [0.17, 0.24], [0.16, 0.82], [0.1, 0.95], [0.09, 1.25], [0.05, 6.35]], 8).toNonIndexed(),
    tube([[0, 6.3], [0, 7.1], [0.14, 7.66], [0.55, 7.96], [0.98, 7.8], [CROOK.x, 7.42], [CROOK.x, 7.2]], 0.037, 5, 12),
    lathe([[0.2, 6.9], [0.19, 6.98], [0.09, 7.08], [0.05, 7.24]], 8).translate(CROOK.x, 0, 0).toNonIndexed()
  ]);
  const signal = flat([
    octagon([0.25, 0], [0.24, 0.5], [0.125, 0.62], [0.1, 6.5], [0.07, 6.6], [0.055, 8.5], [0, 8.53]),
    taper(0.065, 0.035, SIGNAL.reach).rotateZ(-PI / 2).translate(SIGNAL.reach / 2, SIGNAL.arm, 0),
    tube([[0, 8.25], [0.3, 8.52], [1, 8.68], [SIGNAL.lampX - 0.3, SIGNAL.lampY + 0.05]], 0.032, 5, 4),
    ...cobra(SIGNAL.lampX, SIGNAL.lampY)
  ]);
  return {
    octagonal, crook, signal,
    octagonalLens: lens(COBRA.x, COBRA.y), signalLens: lens(SIGNAL.lampX, SIGNAL.lampY),
    teardrop: new THREE.SphereGeometry(1, 10, 7).scale(0.17, 0.24, 0.17).translate(CROOK.x, CROOK.y, 0),
    // What casts their shadow
    octagonalShadow: mergeGeometries([new THREE.CylinderGeometry(0.06, 0.13, 8.5, 4, 1, true).translate(0, 4.25, 0), new THREE.BoxGeometry(2.7, 0.07, 0.09).translate(1.45, 8.8, 0), new THREE.BoxGeometry(0.7, 0.1, 0.3).translate(COBRA.x, COBRA.y, 0)]),
    crookShadow: mergeGeometries([new THREE.CylinderGeometry(0.05, 0.14, 7.3, 4, 1, true).translate(0, 3.65, 0), new THREE.BoxGeometry(1.2, 0.08, 0.08).translate(0.6, 7.85, 0), new THREE.CylinderGeometry(0.05, 0.18, 1.2, 5).translate(CROOK.x, 7.2, 0)])
  };
}

/** The Parks Department's own lamppost (Type B), with its acorn of ribbed glass under a leafy cap */
function parkLampGeometries() {
  return {
    pole: mergeGeometries([
      new THREE.CylinderGeometry(0.2, 0.22, 0.12, 8).translate(0, 0.06, 0).toNonIndexed(),
      lathe([[0.19, 0.1], [0.14, 0.2], [0.13, 0.62], [0.16, 0.68], [0.1, 0.78], [0.075, 0.95], [0.05, 3.55], [0.09, 3.62], [0.06, 3.7], [0.15, 3.84]], 10).toNonIndexed(),
      lathe([[0.25, 4.34], [0.25, 4.38], [0.2, 4.47], [0.08, 4.56], [0.03, 4.6], [0.045, 4.66], [0, 4.74]], 10).toNonIndexed(),
      ...[0, 1, 2, 3].map((i) => tube([[0.14, 3.84], [0.212, 3.96], [0.242, 4.12], [0.238, 4.36]], 0.01, 3, 4).rotateY((i * PI) / 2))
    ]),
    glass: lathe([[0.13, 3.84], [0.2, 3.95], [0.235, 4.12], [0.232, 4.37]], 12)
  };
}

/** A three-section signal head, its middle at the origin, with lenses towards +-z */
function headGeometries() {
  const both = (g) => [g, g.clone().rotateY(PI)];
  const housing = mergeGeometries([
    ...LENS_Y.map((y) => new THREE.BoxGeometry(0.345, 0.345, HEAD_D).translate(0, y, 0)),
    new THREE.BoxGeometry(0.3, 1.06, HEAD_D - 0.05),
    new THREE.BoxGeometry(0.06, 0.18, 0.06).translate(0, 0.62, 0),
    ...LENS_Y.flatMap((y) => both(new THREE.CylinderGeometry(LENS_R + 0.016, LENS_R + 0.016, 0.24, 12, 1, true, PI * 0.42, PI * 1.16).rotateX(PI / 2).translate(0, y, HEAD_D / 2 + 0.12)))
  ]);
  return { housing, lenses: mergeGeometries(LENS_Y.flatMap((y) => both(new THREE.CircleGeometry(LENS_R, 18).translate(0, y, HEAD_D / 2 + 0.004)))) };
}

// ---- What shows from close by: Builder models, drawn by sidewalk-objects.js over the shapes above -------------------------

const STEEL = stuff(0x8f9597, 0.5, { metal: 0.75 }), IRON = stuff(0x1b1e1c, 0.45, { metal: 0.5 }), BOLT = stuff(0x6e7476, 0.45, { metal: 0.9 }), SIGN = stuff(0xffffff, 0.45);
const YELLOW = stuff(0xe0a015, 0.45), DARK = stuff(0x17191a, 0.5), BACK = stuff(0xb4b8ba, 0.4, { metal: 0.7 });

function bolts(b, m, r, y = 0.03) {
  b.box([0, 0.012, 0], [r, 0.014, r], m);
  for (const x of [-1, 1]) for (const z of [-1, 1]) turned(b, [[0, y + 0.035], [0.02, y + 0.03], [0.022, y - 0.01]], 6, BOLT, [x * r * 0.8, z * r * 0.8]);
}

/** The hand hole in a pole's base, with its cover, on the side away from the road */
function door(b, x) {
  b.box([-x, 0.28, 0], [0.006, 0.13, 0.065], STEEL);
  for (const y of [0.18, 0.38]) b.box([-x - 0.008, y, 0], [0.005, 0.011, 0.011], BOLT);
}

const head = (b, x, y) => { // a cobra head's seams, its heat sink & the photocell on top
  for (let i = 0; i < 5; i++) b.box([x - 0.06 + i * 0.07, y + 0.09 - Math.abs(i - 1) * 0.005, 0], [0.006, 0.02, 0.1], STEEL);
  turned(b, [[0, y + 0.19], [0.03, y + 0.18], [0.034, y + 0.1]], 8, DARK, [x - 0.16, 0]);
  rod(b, [[x - 0.52, y + 0.05, 0], [x - 0.28, y + 0.045, 0]], 0.047, STEEL, 8, [0, 1, 0]);
};

function octagonalDetail(b) {
  bolts(b, STEEL, 0.23);
  door(b, 0.196);
  turned(b, [[0.112, 0.6], [0.125, 0.585], [0.118, 0.55]], 8, STEEL);
  for (const y of [8.24, 8.42]) turned(b, [[0.075, y + 0.03], [0.083, y + 0.02], [0.083, y - 0.02], [0.075, y - 0.03]], 8, STEEL);
  rod(b, [[0.06, 7.75, 0], [0.55, 8.3, 0], [0.95, 8.76, 0]], 0.014, STEEL, 5, [0, 0, 1]);
  head(b, COBRA.x, COBRA.y);
  // When not to park
  b.box([0, 2.42, 0.118], [0.152, 0.232, 0.003], BACK);
  print(b, 'parking', [0, 2.42, 0.1225], [0.15, 0.23], SIGN);
  print(b, 'parking', [0, 2.42, 0.1135], [0.15, 0.23], BACK, { turn: PI });
  for (const y of [2.28, 2.56]) turned(b, [[0.101, y + 0.01], [0.106, y + 0.008], [0.106, y - 0.008], [0.101, y - 0.01]], 8, BOLT);
}

function crookDetail(b) {
  bolts(b, IRON, 0.25);
  // The base, with its mouldings, & a fluted shaft
  turned(b, [[0.1, 1.32], [0.118, 1.27], [0.103, 1.22], [0.108, 1.02], [0.135, 0.98], [0.15, 0.93], [0.128, 0.9], [0.172, 0.84], [0.19, 0.8], [0.176, 0.76], [0.178, 0.34], [0.2, 0.3], [0.21, 0.26], [0.26, 0.19], [0.272, 0.15], [0.262, 0.1], [0.272, 0.02]], 20, IRON);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * PI * 2, c = cos(a), s = sin(a);
    rod(b, [[c * 0.088, 1.3, s * 0.088], [c * 0.05, 6.25, s * 0.05]], 0.009, IRON, 4, [s, 0, -c]);
    b.box([c * 0.178, 0.56, s * 0.178], [0.016, 0.17, 0.016], IRON); // (panels round the base)
  }
  for (const y of [3.05, 6.3]) turned(b, [[0.055, y + 0.09], [0.085, y + 0.06], [0.068, y + 0.03], [0.092, y], [0.06, y - 0.06]], 12, IRON);
  rod(b, [[0, 5.6, -0.27], [0, 5.6, 0.27]], 0.014, IRON, 6, [0, 1, 0]); // where a ladder leaned
  for (const e of [-1, 1]) turned(b, [[0, 5.632], [0.03, 5.6], [0, 5.568]], 8, IRON, [0, e * 0.28]);
  // The scrolls in the crook
  const scroll = (x, y, r, from, turns, m = 0.013) => rod(b, Array.from({ length: 15 }, (_, i) => { const t = i / 14, a = from + t * turns, q = r * (1 - t * 0.78); return [x + cos(a) * q, y + sin(a) * q, 0]; }), m, IRON, 5, [0, 0, 1]);
  scroll(0.3, 7.34, 0.27, PI, -PI * 2.6);
  scroll(0.66, 7.74, 0.2, PI * 0.5, PI * 2.4);
  scroll(0.14, 6.76, 0.13, PI, PI * 2.4);
  rod(b, [[0.05, 6.62, 0], [0.2, 6.9, 0], [0.5, 7.1, 0], [0.66, 7.42, 0]], 0.012, IRON, 5, [0, 0, 1]);
  // The lamp: its neck, the brim & a finial under the glass
  turned(b, [[0.04, 7.36], [0.062, 7.32], [0.044, 7.27], [0.07, 7.22], [0.075, 7.14], [0.11, 7.08], [0.19, 7], [0.215, 6.93], [0.222, 6.885], [0.19, 6.88]], 18, IRON, [CROOK.x, 0]);
  turned(b, [[0.02, 6.55], [0.032, 6.53], [0, 6.48]], 8, IRON, [CROOK.x, 0]);
}

function signalDetail(b) {
  const { arm, reach, heads, headY, lampX, lampY } = SIGNAL;
  bolts(b, STEEL, 0.27);
  door(b, 0.233);
  turned(b, [[0.13, 0.67], [0.142, 0.65], [0.136, 0.6]], 8, STEEL);
  // The arm's clamps & the rods that hold it up
  for (const y of [arm - 0.12, arm + 0.12, 7.95]) turned(b, [[0.11, y + 0.035], [0.122, y + 0.025], [0.122, y - 0.025], [0.11, y - 0.035]], 8, STEEL);
  b.box([0.13, arm, 0], [0.05, 0.16, 0.07], STEEL);
  for (const [x, z] of [[2.9, 0.02], [5.2, -0.02]]) {
    rod(b, [[0.07, 7.95, z], [x, arm + 0.06, z]], 0.009, STEEL, 4, [0, 0, 1]);
    b.box([x, arm + 0.045, 0], [0.03, 0.035, 0.03], STEEL);
  }
  turned(b, [[0, 0.02], [0.045, 0], [0, -0.02]].map(([r, y]) => [r, y + arm]), 8, STEEL, [reach, 0]);
  head(b, lampX, lampY);
  // Cables looping into the heads, & the rims of their lenses' doors
  for (const [i, x] of heads.entries()) {
    rod(b, [[x - 0.34, arm - 0.05, 0], [x - 0.24, arm - 0.2, 0.01], [x - 0.08, arm - 0.16, 0], [x - 0.05, headY + 0.53, 0]], 0.011, DARK, 5, [0, 0, 1]);
    b.box([x, arm - 0.02, 0], [0.05, 0.075, 0.075], STEEL);
    for (const y of LENS_Y) for (const s of [-1, 1]) { // (the nearer head faces along the avenue, the further one along the street)
      const d = (HEAD_D / 2 + 0.006) * s;
      for (const e of [-1, 1]) {
        if (i) b.box([x + d, headY + y + e * 0.157, 0], [0.006, 0.012, 0.166], YELLOW); else b.box([x, headY + y + e * 0.157, d], [0.166, 0.012, 0.006], YELLOW);
        if (i) b.box([x + d, headY + y, e * 0.157], [0.006, 0.166, 0.012], YELLOW); else b.box([x + e * 0.157, headY + y, d], [0.012, 0.166, 0.006], YELLOW);
      }
    }
  }
  // The box with the controls, & a button for people who want to cross
  b.box([-0.28, 1.72, 0], [0.14, 0.33, 0.19], STEEL);
  b.box([-0.424, 1.72, 0], [0.005, 0.3, 0.165], BACK);
  b.box([-0.432, 1.72, 0.12], [0.006, 0.04, 0.012], DARK);
  rod(b, [[-0.22, 2.04, 0.1], [-0.2, 2.5, 0.1], [-0.1, 2.72, 0.05]], 0.018, STEEL, 6, [0, 0, 1]);
  for (const s of [-1, 1]) {
    b.box([0, 1.07, s * 0.135], [0.05, 0.075, 0.03], YELLOW);
    b.box([0, 1.045, s * 0.17], [0.024, 0.024, 0.008], BACK);
    print(b, 'button', [0, 1.27, s * 0.132], [0.064, 0.1], SIGN, { turn: s > 0 ? 0 : PI });
  }
}
const POLE_MODELS = { octagonalDetail, crookDetail, signalDetail };

// ---- Signs ----------------------------------------------------------------------------------------------------------------

const COLUMNS = 8, SIGN_W = 256, SIGN_H = 48;
/** The name signs of a city: every name once, in one picture, each on a plate with a name or an arrow on either face */
class StreetSigns {
  constructor() {
    this.names = ['<', '>']; // (one way, to the left & to the right)
    this.plates = []; // [matrix, front, back]
  }

  cell(name) {
    const i = this.names.indexOf(name);
    return i >= 0 ? i : this.names.push(name) - 1;
  }

  /** A plate with its middle at (x, y, z), its front turned `yaw` from +z */
  add(x, y, z, yaw, width, height, front, back = front) {
    const matrix = new THREE.Matrix4().makeRotationY(yaw).scale(new THREE.Vector3(width, height, 1)).setPosition(x, y, z);
    this.plates.push([matrix, this.cell(front), this.cell(back)]);
  }

  /** An arrow along `dir` (+-1) of x, or of z if `along` is 'z' */
  arrow(x, y, z, along, dir) {
    const right = along === 'x' ? dir > 0 : dir < 0;
    this.add(x, y, z, along === 'x' ? 0 : PI / 2, 0.92, 0.31, right ? '>' : '<', right ? '<' : '>');
  }

  mesh() {
    const rows = Math.ceil(this.names.length / COLUMNS), canvas = document.createElement('canvas');
    canvas.width = COLUMNS * SIGN_W; canvas.height = rows * SIGN_H;
    const c = canvas.getContext('2d', { willReadFrequently: true });
    c.fillStyle = '#000000';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.fillStyle = c.strokeStyle = '#ffffff';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    this.names.forEach((name, i) => {
      const x = (i % COLUMNS) * SIGN_W, y = Math.floor(i / COLUMNS) * SIGN_H;
      if (i < 2) { // ONE WAY, in an arrow
        const at = (u) => x + (i ? u : SIGN_W - u);
        c.beginPath();
        for (const [u, v] of [[14, 13], [188, 13], [188, 4], [243, 24], [188, 44], [188, 35], [14, 35]]) c.lineTo(at(u), y + v);
        c.fill();
        c.fillStyle = '#000000';
        c.font = '900 21px Arial, sans-serif';
        c.fillText('ONE WAY', at(104), y + 25, 160);
        c.fillStyle = '#ffffff';
        return;
      }
      c.lineWidth = 2;
      c.strokeRect(x + 4, y + 4, SIGN_W - 8, SIGN_H - 8);
      c.font = '600 31px "Helvetica Neue", Arial, sans-serif';
      c.fillText(name, x + SIGN_W / 2, y + SIGN_H / 2 + 2, SIGN_W - 26);
    });
    const { data } = c.getImageData(0, 0, canvas.width, canvas.height), ink = new Uint8Array(canvas.width * canvas.height);
    for (let i = 0; i < ink.length; i++) ink[i] = data[i * 4];
    const picture = new THREE.DataTexture(ink, canvas.width, canvas.height, THREE.RedFormat);
    Object.assign(picture, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, anisotropy: 8, needsUpdate: true });

    const face = new THREE.PlaneGeometry(1, 1).translate(0, 0, 0.006);
    const geometry = mergeGeometries([face, face.clone().rotateY(PI)]);
    const cells = new Float32Array(this.plates.length * 2);
    const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.42, metalness: 0.1 });
    material.name = 'StreetSigns';
    const pair = attribute('signCells', 'vec2'), cell = pair.x.add(pair.y.sub(pair.x).mul(step(normalLocal.z, 0)));
    const at = varying(vec2(mod(cell, COLUMNS).add(uv().x).div(COLUMNS), floor(cell.add(0.5).div(COLUMNS)).add(uv().y.oneMinus()).div(rows)), 'vSignAt');
    const plate = varying(mix(vec3(0.006), vec3(0.003, 0.085, 0.045), step(1.5, cell)), 'vSignPlate');
    material.colorNode = mix(plate, vec3(0.86), texture(picture, at).r);
    const mesh = new THREE.InstancedMesh(geometry, material, this.plates.length);
    this.plates.forEach(([matrix, front, back], i) => { mesh.setMatrixAt(i, matrix); cells[i * 2] = front; cells[i * 2 + 1] = back; });
    geometry.setAttribute('signCells', new THREE.InstancedBufferAttribute(cells, 2));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.receiveShadow = true;
    mesh.userData.cullDistance = 330;
    return mesh;
  }
}

const inPark = (z) => z > CENTRAL_PARK_BOUNDS.minZ - 20 && z < CENTRAL_PARK_BOUNDS.maxZ;
// What the avenues are called further up or down: [north of the park, along it, south of 14th St]
const RENAMED = {
  11: [null, 'West End Av'], 10: ['Amsterdam Av', 'Amsterdam Av'], 9: ['Columbus Av', 'Columbus Av'], 8: ['F Douglass Blvd', 'Central Pk W'], 7: ['A C Powell Jr Bl'], 6: ['Malcolm X Blvd'],
  york: [null, null, 'Av A'], eastend: [null, null, 'Av B'], riverside: ['Riverside Dr', 'Riverside Dr']
};
const PLAIN = { york: 'York Av', eastend: 'East End Av' };

/** An avenue's name on its signs at z (`south`: z of 14th St) */
function avenueSign({ id, name }, z, south) {
  const own = RENAMED[id]?.[z < CENTRAL_PARK_BOUNDS.minZ - 20 ? 0 : inPark(z) ? 1 : z > south ? 2 : 3];
  return own ?? PLAIN[id] ?? name.split(' / ')[0].replace(/^(\d+)\w+ Ave$/, '$1 Av').replace(/^Ave (\w)$/, 'Av $1').replace(/ Ave$/, ' Av').replace(/ Blvd$/, ' Bl');
}

/** A street's, east or west of 5th Avenue */
const streetSign = ({ number, short, name }, east) => (number ? `${east ? 'E' : 'W'} ${number} St` : (short ?? name).split(' (')[0]);

// ---- Lights that change ---------------------------------------------------------------------------------------------------

/** The three lenses of a signal, told apart by their height: what js/traffic.js obeys, on the shared clock */
function createSignalLensMaterial(avenue, clock) {
  const { cycle, avenueAmber, avenueRed, streetAmber } = SIGNAL_TIMING;
  const material = new THREE.MeshBasicNodeMaterial();
  material.colorNode = Fn(() => {
    const t = mod(clock, cycle), y = positionWorld.y;
    const red = step(5.6, y), green = step(y, 5.24), amber = red.add(green).oneMinus();
    const between = (a, b) => step(a, t).mul(step(t, b));
    const lit = avenue
      ? red.mul(step(avenueRed, t)).add(amber.mul(between(avenueAmber, avenueRed))).add(green.mul(step(t, avenueAmber)))
      : red.mul(step(t, avenueRed)).add(amber.mul(step(streetAmber, t))).add(green.mul(between(avenueRed, streetAmber)));
    const hue = color(0xff2a1c).mul(red).add(color(0xffa512).mul(amber)).add(color(0x12f58c).mul(green));
    // A disc of LEDs behind a clear lens: brightest in the middle; a dark lens shows a little of its colour
    const r = length(uv().sub(0.5)).mul(2);
    const shine = mix(float(1.9), float(0.95), smoothstep(0.1, 0.95, r));
    return mix(hue.mul(0.035).add(0.006), hue.mul(shine), lit.clamp(0, 1)).mul(smoothstep(1, 0.93, r).mul(0.9).add(0.1));
  })();
  return material;
}

const ICONS = 1024, ICON = 128;
function paintWalkIcons() {
  const canvas = document.createElement('canvas');
  canvas.width = ICONS; canvas.height = ICON;
  const c = canvas.getContext('2d');
  c.fillStyle = '#000000';
  c.fillRect(0, 0, ICONS, ICON);
  c.fillStyle = c.strokeStyle = '#ffffff';
  c.lineCap = c.lineJoin = 'round';
  const line = (width, ...points) => { c.lineWidth = width; c.beginPath(); for (const [x, y] of points) c.lineTo(x, y); c.stroke(); };
  // Somebody walking
  c.beginPath(); c.arc(70, 18, 11, 0, PI * 2); c.fill();
  line(21, [64, 44], [60, 70]);
  line(11, [64, 42], [84, 56], [98, 66]);
  line(11, [60, 42], [42, 54], [36, 74]);
  line(13, [60, 72], [78, 92], [84, 118]);
  line(13, [58, 72], [48, 96], [30, 116]);
  // A raised hand
  c.beginPath(); c.roundRect(160, 54, 62, 62, 20); c.fill();
  for (const [x, y] of [[168, 26], [184, 14], [200, 16], [216, 30]]) line(12, [x, y], [x, 70]);
  line(13, [166, 92], [146, 64]);
  c.textAlign = 'center'; c.textBaseline = 'middle';
  c.font = '800 118px Arial, sans-serif';
  for (let i = 0; i < 10; i++) c.fillText(String(i), 256 + 32 + i * 64, 70, 58);
  const icons = new THREE.CanvasTexture(canvas);
  icons.anisotropy = 4;
  return icons;
}

let _icons = null;
/** For people crossing with the avenue's traffic, or across it: somebody walking, then a flashing hand & the seconds left, then a steady hand */
function createWalkSignalMaterial(avenue, clock) {
  const { cycle, avenueAmber, avenueRed, streetAmber, walk } = SIGNAL_TIMING;
  const end = avenue ? avenueAmber : streetAmber - avenueRed;
  const icons = (_icons ??= paintWalkIcons());
  const material = new THREE.MeshBasicNodeMaterial();
  material.colorNode = Fn(() => {
    const t = mod(clock.sub(avenue ? 0 : avenueRed).add(cycle), cycle), p = uv();
    const walking = step(t, walk), counting = step(walk, t).mul(step(t, end)), left = floor(float(end).sub(t)).add(1);
    // The picture on the left, two figures on the right
    const onIcon = step(p.x, 0.54), figure = step(0.77, p.x);
    const digit = mix(floor(left.div(10)), mod(left, 10), figure);
    const inIcon = vec2(mix(float(128), float(0), walking).add(p.x.sub(0.04).div(0.5).clamp(0.01, 0.99).mul(128)), 0);
    const inDigit = vec2(float(256).add(digit.mul(64)).add(p.x.sub(mix(float(0.55), float(0.765), figure)).div(0.215).clamp(0.02, 0.98).mul(64)), 0);
    const u = mix(inDigit.x, inIcon.x, onIcon).div(ICONS), v = p.y.sub(0.5).mul(mix(float(1.45), float(1.16), onIcon)).add(0.5);
    const ink = texture(icons, vec2(u, v)).level(0).r.mul(step(0.01, v)).mul(step(v, 0.99));
    const hand = mix(float(1), step(0.5, fract(t)), counting), shown = mix(counting.mul(step(0.5, left.div(10).add(figure))), mix(hand, float(1), walking), onIcon);
    const hue = mix(color(0xff4a10), color(0xf2f6ff), walking.mul(onIcon));
    return mix(vec3(0.008), hue.mul(1.45), ink.mul(shown));
  })();
  return material;
}

/** The glass of a lamp: pale by day, lit after dusk */
function createLampGlassMaterial(pale, lit, strength) {
  const material = new THREE.MeshBasicNodeMaterial();
  material.colorNode = mix(color(pale), color(lit).mul(strength), smoothstep(0.4, 1.1, cityUniforms.uInteriorGlow));
  return material;
}

export { COBRA, CROOK, SIGNAL, LENS_Y, CROOKED, POLE_MODELS, StreetSigns, poleGeometries, headGeometries, parkLampGeometries, avenueSign, streetSign, createSignalLensMaterial, createWalkSignalMaterial, createLampGlassMaterial };
