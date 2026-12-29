import * as THREE from 'three/webgpu';
import {
  Fn, float, vec2, uniform, attribute, uv, texture, mix, smoothstep, max, abs, fract, floor, fwidth, sin, dot, pow,
  normalView, positionViewDirection
} from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SPOT_SECONDS, createSpotMaterials } from './billboard-ads.js';
import { cityUniforms } from './tsl-materials.js';

// The city's advertising screens: LED walls that play spots (billboard-ads.js), and the news ribbons between them.
//
// Twelve channels are on air at once, four of each shape, and every screen shows one of them. A channel is a tile of
// one texture: a few tiles are redrawn each frame, only those that a screen in view shows, so what they cost depends
// neither on the number of screens nor on how much of the picture they fill. Its mipmaps keep distant screens calm,
// and the smallest ones hold the mean light of every channel, which lights the street (city-light.js).

const ATLAS_WIDTH = 2048, ATLAS_HEIGHT = 3072;
const TILE = 512; // px, the short side of a tile
const MEAN_LEVEL = Math.log2(TILE); // the mipmap in which a tile is two texels

// From the left & from the top, in short sides. `aspect` is that of the screens, which the picture is laid out for.
const CHANNELS = [
  ...[0, 1, 2, 3].map((i) => ({ x: (i % 2) * 2, y: i >> 1, w: 2, h: 1, aspect: 2 })),
  ...[0, 1, 2, 3].map((i) => ({ x: (i % 2) * 2, y: 2 + (i >> 1), w: 2, h: 1, aspect: 1.36 })),
  ...[0, 1, 2, 3].map((i) => ({ x: i, y: 4, w: 1, h: 2, aspect: 0.62 }))
];
const SHAPES = { wide: 0, square: 4, tall: 8 }; // the first of its four channels
const aspectOf = (shape) => CHANNELS[SHAPES[shape]].aspect;

const TILES_PER_FRAME = 3;
const FRAME_TIME = 1 / 31; // s, the shortest between two pictures of a channel
const FAR = 900; // m from which one tile a frame will do
const LIGHT_REACH = 260; // m, about how far from a screen its light on the street is seen
const SCREEN_LIGHT = 1.18; // the radiance of white

const RIBBON_HEIGHT = 1.15; // m
const RIBBON_ROWS = 32; // LEDs
const RIBBON_SPEED = 46; // LEDs a second

const FRAME = 0.28; // m, the width of the steel around a screen
const DEPTH = 0.45; // m from the wall to the front of it

const luminousness = Fn(() => {
  // By day the screens run at full power, to hold their own against the sun; at night they are turned down
  return mix(float(2.4), float(SCREEN_LIGHT), smoothstep(0.24, 0.55, cityUniforms.uInteriorGlow));
});

let _atlas = null;
function atlas() {
  if (_atlas) return _atlas;
  _atlas = new THREE.RenderTarget(ATLAS_WIDTH, ATLAS_HEIGHT, {
    depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
    colorSpace: THREE.SRGBColorSpace, anisotropy: 8
  });
  _atlas.texture.name = 'BillboardChannels';
  return _atlas;
}

/**
 * The face of an LED wall, for a picture `col` whose pixels are its diodes. `at`: the place in diodes. From close up
 * each is a dot on black; and the cabinets that the wall is put together from never match quite perfectly.
 */
function ledFace(col, at, cabinet) {
  const footprint = max(fwidth(at.x), fwidth(at.y)).toConst(); // diodes to a pixel
  const q = fract(at).sub(0.5).toConst();
  const dots = smoothstep(0.42, 0.24, q.length()).mul(3.0);
  const near = smoothstep(0.55, 0.2, footprint);
  const panel = floor(at.div(cabinet)).toConst();
  const uneven = fract(sin(dot(panel, vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5).mul(0.05).add(1);
  const seam = abs(fract(at.div(cabinet)).sub(0.5)).mul(2).oneMinus().mul(cabinet / 2).toConst(); // diodes from the nearest
  const line = smoothstep(0.9, 0.2, seam.x.min(seam.y)).mul(smoothstep(1.2, 0.5, footprint)).mul(0.3);
  // LEDs shine forwards
  const facing = pow(abs(dot(normalView, positionViewDirection)).clamp(0.02, 1), 0.3);
  return col.mul(mix(float(1), dots, near)).mul(uneven).mul(line.oneMinus()).mul(facing);
}

function ledMaterial(name, picture) {
  // Not lit, so drawn after the deferred lighting: with MSAA of its own, bright screens keep smooth edges on dark frames
  const material = new THREE.MeshBasicNodeMaterial();
  material.name = name;
  material.colorNode = Fn(() => picture().mul(luminousness()).add(0.004))(); // unlit, its face is black, but not quite
  return material;
}

let _screenMaterial = null;
function screenMaterial() {
  return (_screenMaterial ||= ledMaterial('BillboardScreen', () => {
    const map = atlas().texture;
    const size = vec2(ATLAS_WIDTH, ATLAS_HEIGHT);
    const at = uv().mul(size).toConst();
    // Snapped to the diodes when each covers several pixels
    const near = smoothstep(0.55, 0.2, max(fwidth(at.x), fwidth(at.y)));
    const col = texture(map, mix(at, floor(at).add(0.5), near).div(size)).grad(uv().dFdx(), uv().dFdy()).rgb;
    return ledFace(col, at, 64);
  }));
}

const NEWS = [
  ['#ffffff', ['NEW YORK TODAY', 'MIDTOWN FERRY LANDS ON TIME, COMMUTERS SUSPICIOUS', 'PIGEON WALKS FIVE BLOCKS "FOR THE EXERCISE"', 'CENTRAL PARK SQUIRRELS DENY EVERYTHING', 'LAST QUIET CAFE IN THE CITY FOUND, NOW FULL']],
  ['#4dffa0', ['HUDSON 500  7,482.16  +1.24%', 'GOTHAM COLA  88.12  +0.61', 'ORBIT  412.50  +7.05', 'AERO NORTH  31.77  +0.12', 'POPZ  19.04  +0.38', 'NORTH & CO  64.20  +1.90', 'SOIREE  142.61  +2.15', 'YELLOW CAB  7.48  +0.02']],
  ['#ffb02e', ['TONIGHT ON BROADWAY', 'THE GILDED HOUR 8 PM', 'HALF-PRICE TICKETS AT THE RED STEPS', 'DOWNTOWN LOCAL TRAINS RUN EXPRESS, UPTOWN EXPRESS TRAINS RUN LATE', 'MIND THE STEAM']]
];
const RIBBON_LENGTH = 4096;

const clock = uniform(0); // s

let _ribbonMaterial = null;
function ribbonMaterial() {
  if (_ribbonMaterial) return _ribbonMaterial;
  const canvas = document.createElement('canvas');
  canvas.width = RIBBON_LENGTH;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  NEWS.forEach(([ink, items], row) => {
    const text = items.map((item) => `${item}   •   `).join('');
    ctx.fillStyle = ink;
    ctx.font = `700 26px "Helvetica Neue", Helvetica, Inter, Arial, sans-serif`;
    const times = Math.max(1, Math.floor(RIBBON_LENGTH / ctx.measureText(text).width));
    ctx.save();
    ctx.scale(RIBBON_LENGTH / ctx.measureText(text.repeat(times)).width, 1); // so that it joins up
    ctx.fillText(text.repeat(times), 0, (row + 0.5) * RIBBON_ROWS + 1);
    ctx.restore();
  });
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.anisotropy = 8;
  return (_ribbonMaterial = ledMaterial('BillboardRibbon', () => {
    // uv: in LEDs. The letters move a whole one at a time.
    const at = uv().toConst();
    const near = smoothstep(0.55, 0.2, max(fwidth(at.x), fwidth(at.y)));
    const snapped = mix(at, floor(at).add(0.5), near);
    const row = attribute('ribbonRow', 'float');
    const place = vec2(snapped.x.add(floor(clock.mul(RIBBON_SPEED))).div(RIBBON_LENGTH), float(1).sub(row.mul(RIBBON_ROWS).add(snapped.y).div(128)));
    const size = vec2(RIBBON_LENGTH, 128);
    return ledFace(texture(map, place).grad(at.dFdx().div(size), at.dFdy().div(size)).rgb.mul(1.3), at, RIBBON_ROWS);
  }));
}
let _frameMaterial = null;
const frameMaterial = () => (_frameMaterial ||= new THREE.MeshStandardNodeMaterial({ color: 0x17181b, roughness: 0.5, metalness: 0.35 }));

/** Collects screens & ribbons on walls, and makes one mesh of each kind of them */
class BillboardBuilder {
  constructor() {
    this.faces = [];
    this.ribbons = [];
    this.frames = [];
    this.shown = CHANNELS.map(() => 0); // the screens on each channel
  }

  /** On a wall facing (nx, nz): (x, y, z) is the middle of the screen, on the wall */
  #place(geometry, { x, y, z, nx, nz }, right, up, out) {
    geometry.translate(right, up, out);
    geometry.rotateY(Math.atan2(nx, nz));
    return geometry.translate(x, y, z);
  }

  #frame(at, w, h, rim) {
    for (const [sx, sy, dx, dy] of [
      [w + 2 * rim, rim, 0, (h + rim) / 2], [w + 2 * rim, rim, 0, -(h + rim) / 2],
      [rim, h, (w + rim) / 2, 0], [rim, h, -(w + rim) / 2, 0]
    ]) this.frames.push(this.#place(new THREE.BoxGeometry(sx, sy, DEPTH), at, dx, dy, DEPTH / 2));
  }

  /** `w` x `h`: with its frame. `channel`: one of the CHANNELS, whose picture is cropped to fit. */
  addScreen(at, w, h, channel) {
    w -= 2 * FRAME;
    h -= 2 * FRAME;
    const { x, y, w: tw, h: th, aspect } = CHANNELS[channel];
    const face = this.#place(new THREE.PlaneGeometry(w, h), at, 0, 0, DEPTH - 0.12);
    const cropX = Math.min(1, w / h / aspect), cropY = Math.min(1, aspect / (w / h));
    const map = face.attributes.uv;
    for (let i = 0; i < map.count; i++) {
      const u = 0.5 + (map.getX(i) - 0.5) * cropX, v = 0.5 + (map.getY(i) - 0.5) * cropY;
      map.setXY(i, (x + u * tw) * TILE / ATLAS_WIDTH, (y + (1 - v) * th) * TILE / ATLAS_HEIGHT);
    }
    face.setAttribute('channel', new THREE.BufferAttribute(new Float32Array(4).fill(channel), 1));
    this.faces.push(face);
    this.shown[channel]++;
    this.#frame(at, w, h, FRAME);
  }

  /** A strip of running text. `start` (m): where along the text it begins, so that it can go on around a corner. */
  addRibbon(at, w, row, start = 0) {
    const h = RIBBON_HEIGHT, rim = 0.1, leds = RIBBON_ROWS / h;
    const face = this.#place(new THREE.PlaneGeometry(w - 2 * rim, h), at, 0, 0, DEPTH - 0.12);
    const map = face.attributes.uv;
    for (let i = 0; i < map.count; i++) map.setXY(i, (start + map.getX(i) * (w - 2 * rim)) * leds, (1 - map.getY(i)) * RIBBON_ROWS);
    face.setAttribute('ribbonRow', new THREE.BufferAttribute(new Float32Array(4).fill(row), 1));
    this.ribbons.push(face);
    this.#frame(at, w - 2 * rim, h, rim);
  }

  build(name) {
    const group = new THREE.Group();
    group.name = name;
    const add = (geometries, material, kind) => {
      if (!geometries.length) return;
      const mesh = new THREE.Mesh(mergeGeometries(geometries), material);
      mesh.name = `${name}_${kind}`;
      for (const geometry of geometries) geometry.dispose();
      group.add(mesh);
      return mesh;
    };
    const faces = add(this.faces, screenMaterial(), 'Screens');
    if (faces) faces.userData.isBillboard = true;
    add(this.ribbons, ribbonMaterial(), 'Ribbons');
    const frames = add(this.frames, frameMaterial(), 'Frames');
    if (frames) frames.castShadow = frames.receiveShadow = true;
    return group;
  }
}

/**
 * Covers a wall `length` m long with screens from `base` to `top` (m): `at` is the foot of its middle, and it faces
 * (nx, nz). `random` returns 0 to 1. Some have a `ribbon` at the bottom.
 */
function coverWall(builder, at, length, base, top, random, ribbon = random() < 0.4) {
  const GAP = 0.5;
  const columns = Math.max(1, Math.round((length - 1) / (length > 40 ? 24 : 17)));
  const width = (length - 1 - (columns - 1) * GAP) / columns;
  const place = (u, y) => ({ ...at, x: at.x + at.nz * u, y, z: at.z - at.nx * u });
  if (ribbon) {
    builder.addRibbon(place(0, base + RIBBON_HEIGHT / 2 + 0.1), length - 1, Math.floor(random() * NEWS.length), random() * 60);
    base += RIBBON_HEIGHT + 0.2 + GAP;
  }
  let beside = [];
  for (let i = 0; i < columns; i++) {
    const u = (i + 0.5) * (width + GAP) - length / 2 + 0.5 - GAP / 2;
    const column = [];
    for (let y = base; top - y > 5;) {
      const left = top - y;
      const fits = Object.keys(SHAPES).filter((shape) => width / aspectOf(shape) <= left * 1.12 && (shape !== 'tall' || width < 19));
      const shape = fits.length ? fits[Math.floor(random() * fits.length)] : 'wide';
      const height = Math.min(left, width / aspectOf(shape));
      // Preferably not what hangs next to it, then the one that is seen the least
      const cost = (channel) => (column.includes(channel) || beside.includes(channel) ? 1000 : 0) + builder.shown[channel];
      const channel = [0, 1, 2, 3].map((k) => SHAPES[shape] + k).reduce((a, b) => (cost(b) < cost(a) ? b : a));
      if (random() > 0.08) builder.addScreen(place(u, y + height / 2), width, height, channel);
      column.push(channel);
      y += height + GAP;
    }
    beside = column;
  }
}

/** The quads of the screens in the world, once the city is built: { corners, normal, channel } */
function collectScreens(scene) {
  const found = [];
  scene.updateMatrixWorld(true);
  scene.traverse((mesh) => {
    if (!mesh.userData.isBillboard) return;
    const { position, normal, channel } = mesh.geometry.attributes;
    for (let q = 0; q < position.count; q += 4) {
      found.push({
        corners: [0, 1, 2, 3].map((i) => new THREE.Vector3().fromBufferAttribute(position, q + i).applyMatrix4(mesh.matrixWorld)),
        normal: new THREE.Vector3().fromBufferAttribute(normal, q).transformDirection(mesh.matrixWorld),
        channel: channel.getX(q)
      });
    }
  });
  return found;
}

/** What plays on the screens. `quads`: from collectScreens(). */
function createBillboardPlayer(quads) {
  const target = atlas();
  const screens = quads.map(({ corners: [a, b, c, d], normal, channel }) => {
    const center = a.clone().add(b).add(c).add(d).multiplyScalar(0.25);
    return { center, normal, channel, sphere: new THREE.Sphere(center, center.distanceTo(a)) };
  });
  const around = new THREE.Box3().setFromPoints(screens.map(({ center }) => center));

  const scene = new THREE.Scene();
  scene.name = 'BillboardChannels';
  const stage = new THREE.OrthographicCamera();
  const spots = createSpotMaterials();
  const tiles = CHANNELS.map(({ x, y, w, h, aspect }) => {
    const geometry = new THREE.PlaneGeometry(2, 2);
    const { position } = geometry.attributes;
    for (let i = 0; i < 4; i++) {
      const u = (position.getX(i) + 1) / 2, v = (1 - position.getY(i)) / 2;
      position.setXY(i, (x + u * w) * TILE / ATLAS_WIDTH * 2 - 1, 1 - (y + v * h) * TILE / ATLAS_HEIGHT * 2);
    }
    const mesh = new THREE.Mesh(geometry, spots[0]);
    mesh.frustumCulled = false;
    mesh.userData = { aspect, time: 0, seed: 0 };
    scene.add(mesh);
    return { mesh, drawnAt: 0, wanted: false };
  });

  // The wide & square channels, which hang side by side, take turns to cut, each to the next spot of a list that they
  // share: so no two of the eight play the same one. The tall ones have a list of their own.
  const cue = (tile, i, now) => {
    const [first, count] = i < SHAPES.tall ? [0, SHAPES.tall] : [SHAPES.tall, CHANNELS.length - SHAPES.tall];
    const at = now / SPOT_SECONDS + 1 - (i - first) / count;
    const round = Math.floor(at);
    const place = round * count + i - first;
    tile.mesh.material = spots[(place + Math.floor(place / (count * 5)) + first) % spots.length];
    tile.mesh.userData.time = (at - round) * SPOT_SECONDS;
    tile.mesh.userData.seed = Math.abs(Math.sin(round * 12.9898 + i * 78.233) * 43758.5453) % 1;
  };

  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4(), toCamera = new THREE.Vector3();
  const draw = (renderer, chosen) => {
    for (const tile of tiles) tile.mesh.visible = chosen.includes(tile);
    const before = { target: renderer.getRenderTarget(), mrt: renderer.getMRT(), autoClear: renderer.autoClear };
    renderer.setRenderTarget(target);
    renderer.setMRT(null);
    renderer.autoClear = false;
    renderer.render(scene, stage);
    renderer.setRenderTarget(before.target);
    renderer.setMRT(before.mrt);
    renderer.autoClear = before.autoClear;
  };

  return {
    /** Draws every spot once, behind the loading screen, so that none compiles its shader when it first comes on */
    warmUp(renderer) {
      for (let first = 0; first < spots.length; first += tiles.length) {
        tiles.forEach((tile, i) => { tile.mesh.material = spots[(first + i) % spots.length]; });
        draw(renderer, tiles);
      }
      tiles.forEach((tile, i) => cue(tile, i, 0));
      draw(renderer, tiles);
    },

    /** Per frame. Returns whether the camera is where the screens' light on the street can be seen. */
    update(renderer, camera, now) {
      clock.value = now % (RIBBON_LENGTH / RIBBON_SPEED);
      const { position } = camera;
      frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
      for (const tile of tiles) tile.wanted = false;
      let nearest = Infinity;
      for (const { center, normal, channel, sphere } of screens) {
        if (toCamera.subVectors(position, center).dot(normal) <= 0 || !frustum.intersectsSphere(sphere)) continue;
        tiles[channel].wanted = true;
        nearest = Math.min(nearest, toCamera.length());
      }
      const lit = around.distanceToPoint(position) < LIGHT_REACH;
      // Those that have waited longest; the light needs the others now and then
      const wait = (tile) => (now - tile.drawnAt) * (tile.wanted ? 8 : 1);
      const chosen = tiles.filter((tile) => (tile.wanted || lit) && now - tile.drawnAt >= FRAME_TIME).sort((a, b) => wait(b) - wait(a)).slice(0, nearest > FAR ? 1 : TILES_PER_FRAME);
      if (chosen.length) {
        for (const tile of chosen) {
          cue(tile, tiles.indexOf(tile), now);
          tile.drawnAt = now;
        }
        draw(renderer, chosen);
      }
      return lit;
    }
  };
}

/** The mean radiance of a channel (for a shader), and how many there are */
const CHANNEL_COUNT = CHANNELS.length;
const channelLight = (i) => {
  const { x, y, w, h } = CHANNELS[i];
  return texture(atlas().texture, vec2((x + w / 2) * TILE / ATLAS_WIDTH, (y + h / 2) * TILE / ATLAS_HEIGHT)).level(MEAN_LEVEL).rgb.mul(SCREEN_LIGHT);
};

export { RIBBON_HEIGHT, CHANNEL_COUNT, channelLight, BillboardBuilder, coverWall, collectScreens, createBillboardPlayer };
