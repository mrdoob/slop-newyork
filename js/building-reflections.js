import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, bool, float, int, uint, ivec2, vec2, vec3, vec4, uniform, texture, screenCoordinate, screenUV, getViewPosition, pmremTexture,
  unpackOctahedralToNormal, isBackgroundDepth, smoothstep, mix, max, min, floor, fract, step, fwidth, hash, rtt, reflect, uniformArray, textureSize
} from 'three/tsl';
import { cityUniforms, buildingLook, glassKind, curtainWallTones, curtainWallGrid, masonryTones, masonryWindow, boxCoverage } from './tsl-materials.js';
import { CENTRAL_PARK_BOUNDS, getIslandBoundsAtZ } from './city-config.js';

// What glossy surfaces mirror: what screen-space reflections find on the screen, and where they find nothing, the buildings,
// the ground or the sky, by tracing a ray through the height map of the city (city-light.js). It is one full-screen pass, so
// the materials take both with a single texture. The buildings in it are plain, but each has the outline & colours of the
// real one, with its storeys, windows & shops, lit by the sun, the street lamps and its own windows.

const DISTANCE = 1100; // m from the camera at which the traced ones have faded out
const ROUGHNESS = 0.5; // and the roughness: rougher surfaces blur what they mirror, which one ray can't
const STEPS = 72; // at most: a ray takes about 15
const REACH = 1600; // m
const TOP = 560; // m, above every building
const PIXEL = 0.0013; // the angle that a pixel covers
const TABLE_WIDTH = 512;
const BLOCKS = [1, 4, 16]; // cells across (powers of 2), whose highest buildings a ray looks up at once
const HEIGHT_UNIT = 1 / 64; // m
const GROUND = { road: 0, pavement: 1, grass: 2, water: 3 };
const GROUND_COLORS = [[0.075, 0.075, 0.077], [0.33, 0.32, 0.3], [0.055, 0.085, 0.03], [0.012, 0.02, 0.022]];

/**
 * The city for the rays to meet, in cells of the height map's size:
 * - `cells`: four whole numbers of 16 bits for each: how high (in HEIGHT_UNIT) the tallest building that touches the cell is,
 *   how high the one in its block of each other size of BLOCKS, and which building it is, or a kind of GROUND counted on from
 *   `first`.
 * - `table`: of every building two texels: [facade style (+ 16 with shops), seed, foot, top] and [its first wall, how many it has, tone].
 * - `walls`: of every wall both ends, [x, z, x, z].
 */
function createCityPlan(colliders, sidewalks, { minX, minZ, cell, ...map }) {
  const [width, depth] = [map.width, map.depth].map((size) => Math.ceil(size / BLOCKS[2]) * BLOCKS[2]); // whole blocks
  const buildings = colliders.filter((c) => c.maxY > 4 && !c.open && !((c.minY ?? 0) > 1));
  const first = buildings.length;
  const tops = new Uint16Array(width * depth), owners = new Uint16Array(width * depth).fill(first + GROUND.road);
  const column = (x) => (x - minX) / cell - 0.5, row = (z) => (z - minZ) / cell - 0.5;
  const fill = (x0, x1, z0, z1, kind) => {
    const i0 = Math.max(0, Math.ceil(column(x0))), i1 = Math.min(width - 1, Math.floor(column(x1)));
    const j0 = Math.max(0, Math.ceil(row(z0))), j1 = Math.min(depth - 1, Math.floor(row(z1)));
    if (i1 >= i0) for (let j = j0; j <= j1; j++) owners.fill(first + kind, j * width + i0, j * width + i1 + 1);
  };
  for (let j = 0; j < depth; j++) {
    const z = minZ + (j + 0.5) * cell, { westX, eastX } = getIslandBoundsAtZ(z);
    fill(-Infinity, westX, z, z, GROUND.water);
    fill(eastX, Infinity, z, z, GROUND.water);
  }
  for (const s of sidewalks) fill(s.minX, s.maxX, s.minZ, s.maxZ, GROUND.pavement);
  const park = CENTRAL_PARK_BOUNDS;
  fill(park.minX, park.maxX, park.minZ, park.maxZ, GROUND.grass);

  const values = new Float32Array(TABLE_WIDTH * Math.ceil(first * 2 / TABLE_WIDTH) * 4);
  const ends = [];
  buildings.forEach((b, index) => {
    const rings = b.polygon ? [b.polygon.outer, ...b.polygon.holes]
      : [[{ x: b.minX, z: b.minZ }, { x: b.maxX, z: b.minZ }, { x: b.maxX, z: b.maxZ }, { x: b.minX, z: b.maxZ }]];
    const top = Math.ceil(b.maxY / HEIGHT_UNIT);
    const put = (i, j) => {
      const at = j * width + i;
      if (i < 0 || j < 0 || i >= width || j >= depth || top <= tops[at]) return;
      tops[at] = top;
      owners[at] = index;
    };
    const from = ends.length / 4;
    for (const ring of rings) for (let i = 0; i < ring.length; i++) {
      const a = ring[i], c = ring[(i + 1) % ring.length], dx = c.x - a.x, dz = c.z - a.z;
      const length = Math.sqrt(dx * dx + dz * dz);
      if (length < 0.01) continue;
      ends.push(a.x, a.z, c.x, c.z);
      const steps = Math.ceil(length / cell * 4); // (a corner of a cell that it cuts off by less than that hardly shows)
      let lastI = -1, lastJ = -1;
      for (let k = 0; k <= steps; k++) {
        const i = Math.round(column(a.x + dx * k / steps)), j = Math.round(row(a.z + dz * k / steps));
        if (i !== lastI || j !== lastJ) put(i, j);
        lastI = i;
        lastJ = j;
      }
    }
    const { facade = 5, seed = index % 1000, storefronts = false, tone = 0 } = b.look ?? {};
    values.set([facade + (storefronts ? 16 : 0), seed, b.minY ?? 0, b.maxY, from, ends.length / 4 - from, tone], index * 8);
    const cuts = [];
    for (let j = Math.ceil(row(b.minZ)); j <= row(b.maxZ); j++) {
      const z = minZ + (j + 0.5) * cell;
      cuts.length = 0;
      for (let k = from * 4; k < ends.length; k += 4) {
        const z0 = ends[k + 1], z1 = ends[k + 3];
        if ((z0 > z) !== (z1 > z)) cuts.push(ends[k] + (ends[k + 2] - ends[k]) * (z - z0) / (z1 - z0));
      }
      if (cuts.length > 2) cuts.sort((a, c) => a - c);
      else if (cuts[0] > cuts[1]) cuts.reverse();
      for (let k = 0; k + 1 < cuts.length; k += 2) for (let i = Math.ceil(column(cuts[k])); i <= column(cuts[k + 1]); i++) put(i, j);
    }
  });
  const edges = new Float32Array(TABLE_WIDTH * Math.ceil(ends.length / 4 / TABLE_WIDTH) * 4);
  edges.set(ends);

  const [, middle, large] = BLOCKS.map((size) => new Uint16Array((width / size) * (depth / size))); // the highest of every block
  const [toMiddle, toLarge] = [1, 2].map((n) => Math.log2(BLOCKS[n]));
  const packed = new Uint32Array(width * depth * 2); // two numbers in each
  for (let j = 0, at = 0; j < depth; j++) {
    const row = (j >> toMiddle) * (width >> toMiddle), wideRow = (j >> toLarge) * (width >> toLarge);
    for (let i = 0; i < width; i++, at++) {
      const top = tops[at];
      if (top === 0) continue;
      const block = row + (i >> toMiddle), wide = wideRow + (i >> toLarge);
      if (top > middle[block]) middle[block] = top;
      if (top > large[wide]) large[wide] = top;
    }
  }
  for (let j = 0, at = 0, to = 0; j < depth; j++) {
    const row = (j >> toMiddle) * (width >> toMiddle), wideRow = (j >> toLarge) * (width >> toLarge);
    for (let i = 0; i < width; i++, at++) {
      packed[to++] = tops[at] | (middle[row + (i >> toMiddle)] << 16);
      packed[to++] = large[wideRow + (i >> toLarge)] | (owners[at] << 16);
    }
  }
  const cells = new THREE.DataTexture(packed, width, depth, THREE.RGIntegerFormat, THREE.UnsignedIntType);
  const [table, walls] = [values, edges].map((data) => new THREE.DataTexture(data, TABLE_WIDTH, data.length / 4 / TABLE_WIDTH, THREE.RGBAFormat, THREE.FloatType));
  for (const t of [cells, table, walls]) t.needsUpdate = true;
  return { cells, table, walls, first, width, depth };
}

/**
 * `gBuffer`: its depth & gloss (roughness.oneMinus(), metalness) nodes and its texture of encoded normals, `edges` the pixels
 * in which they are averages of several surfaces, if it has any. `ssr`: { node: the reflections found on the screen, by
 * roughness & uv, distance, roughness: where they end }. `facades`: the styles of the buildings (buildings.js). Returns an RTT
 * node: the radiance and, in alpha, how much of the surroundings' light it stands for.
 */
function createBuildingReflections({ camera, lighting, colliders, map, shade, sidewalks, facades, depth, gloss, normals, edges, ssr, resolutionScale }) {
  const projectionInverse = uniform(camera.projectionMatrixInverse); // not the full-screen pass's own camera's
  const cameraWorld = uniform(camera.matrixWorld);
  const eye = uniform(camera.position);
  const sun = uniform(new THREE.Vector3()).onRenderUpdate((_, self) => self.value.copy(lighting.sunLight.position).normalize());
  const sunlight = uniform(new THREE.Color()).onRenderUpdate((_, self) => self.value.copy(lighting.sunLight.color).multiplyScalar(lighting.sunLight.intensity));
  const skylight = uniform(new THREE.Color()).onRenderUpdate((_, self) => self.value.copy(lighting.hemiLight.color).multiplyScalar(lighting.hemiLight.intensity));
  const skyIntensity = uniform(1).onRenderUpdate(() => lighting.scene.environmentIntensity);
  const fog = lighting.scene.fog;
  const fogColor = uniform(new THREE.Color()).onRenderUpdate((_, self) => self.value.copy(fog.color));
  const fogDensity = uniform(0).onRenderUpdate(() => fog.density);
  const night = cityUniforms.uInteriorGlow;

  const { cells, table, walls, first, width, depth: rows } = createCityPlan(colliders, sidewalks, map);
  const corner = vec2(map.minX, map.minZ);
  const style = (pick, type) => uniformArray(facades.map(pick)).element(type);
  const linear = (hex) => new THREE.Vector3(...new THREE.Color(hex).toArray());
  const sky = (direction, rough) => pmremTexture(lighting.envRenderTarget.texture, direction, rough).rgb.mul(skyIntensity)
    .add(skylight.mul(smoothstep(-0.2, 0.2, direction.y)).div(Math.PI));
  // How high the shade reaches, smooth from cell to cell
  const shadeAt = (xz) => texture(shade, xz.sub(corner).div(vec2(map.width, map.depth).mul(map.cell))).level(0).r;

  const entry = (source, index) => texture(source).load(ivec2(index.mod(TABLE_WIDTH), index.div(TABLE_WIDTH))).toConst();

  // Where a ray meets a building: its distance and the wall, or -1 for the roof. 0 if it passes it by.
  const meetBuilding = Fn(([origin, direction, owner]) => {
    const style = entry(table, owner.mul(2)), list = entry(table, owner.mul(2).add(1));
    const from = int(list.x).toConst();
    const result = vec2(1e9, -1).toVar();
    // Down on its roof, if as many walls as makes an odd number are on one side of the place where the ray gets to that height
    const overRoof = style.w.sub(origin.y).div(direction.y).toConst();
    const falls = direction.y.lessThan(0).and(overRoof.greaterThan(0.05)).toConst();
    const roof = direction.xz.mul(overRoof).toConst();
    const inside = bool(false).toVar();
    Loop(int(list.y), ({ i }) => {
      const wall = entry(walls, from.add(i)).sub(origin.xzxz).toConst(); // both its ends, seen from the ray's start
      // The ray passes between them if they are on different sides of it
      const sides = wall.yw.mul(direction.x).sub(wall.xz.mul(direction.z)).toConst();
      If(sides.x.mul(sides.y).lessThanEqual(0), () => {
        const t = wall.x.mul(wall.w).sub(wall.y.mul(wall.z)).div(sides.y.sub(sides.x)).toConst();
        const y = origin.y.add(direction.y.mul(t)).toConst();
        If(t.greaterThan(0.05).and(t.lessThan(result.x)).and(y.lessThanEqual(style.w)).and(y.greaterThanEqual(style.z.min(0))), () => { result.assign(vec2(t, float(from.add(i)))); });
      });
      If(falls.and(wall.y.greaterThan(roof.y).notEqual(wall.w.greaterThan(roof.y))), () => {
        If(mix(wall.x, wall.z, roof.y.sub(wall.y).div(wall.w.sub(wall.y))).greaterThan(roof.x), () => { inside.assign(inside.not()); });
      });
    });
    If(inside.and(overRoof.lessThan(result.x)), () => { result.assign(vec2(overRoof, -1)); });
    return result.x.lessThan(1e8).select(result, vec2(0));
  });

  // Where a ray first meets the city. It goes from cell to cell, over all that is lower than itself in wide ones, so it can't
  // miss a corner, and tries the walls of the building in those that it enters. Returns its distance, or 0 if it meets nothing,
  // whose building or what ground it is, and the wall, or -1.
  const findCity = Fn(([origin, direction]) => {
    const result = vec3(0, first, -1).toVar();
    const from = origin.xz.sub(corner).div(map.cell).toConst();
    const flat = direction.xz.abs().lessThan(1e-5);
    const along = vec2(flat.x.select(1e-5, direction.x), flat.y.select(1e-5, direction.z)).div(map.cell).toConst();
    const ahead = ivec2(along.x.greaterThan(0).select(1, 0), along.y.greaterThan(0).select(1, 0)).toConst();
    const cell = ivec2(from.floor()).toVar();
    const passed = int(-1).toVar(); // the last building that it missed
    const t = float(0).toVar();
    Loop(STEPS, () => {
      const outside = cell.x.lessThan(0).or(cell.y.lessThan(0)).or(cell.x.greaterThanEqual(width)).or(cell.y.greaterThanEqual(rows));
      If(outside.or(t.greaterThan(REACH)), () => {
        // The ground goes on
        const down = origin.y.div(direction.y.negate()).toConst();
        If(direction.y.lessThan(-0.001).and(down.greaterThanEqual(t)), () => { result.x.assign(down); });
        Break();
      });
      const numbers = texture(cells).load(cell).xy.toConst();
      const y = origin.y.add(direction.y.mul(t)).toConst();
      // The way out of the widest block whose buildings it passes over, or else of the cell
      const [small, middle, large] = BLOCKS.map((size, n) => {
        const border = cell.div(size).add(ahead).mul(size).toConst();
        const exits = vec2(border).sub(from).div(along).toConst();
        const exit = max(min(exits.x, exits.y), t).toConst();
        const number = n === 1 ? numbers.x.shiftRight(uint(16)) : (n ? numbers.y : numbers.x).bitAnd(uint(0xffff));
        const yExit = origin.y.add(direction.y.mul(exit)).toConst();
        return { border, exits, exit, yExit, clear: min(y, yExit).greaterThanEqual(float(number).mul(HEIGHT_UNIT)).and(yExit.greaterThanEqual(0)).toConst() };
      });
      If(small.clear.not(), () => {
        const owner = int(numbers.y.shiftRight(uint(16))).toConst();
        const ground = small.yExit.lessThan(0).toVar();
        If(owner.lessThan(first).and(owner.notEqual(passed)), () => {
          const place = meetBuilding(origin, direction, owner).toConst();
          If(place.x.greaterThan(0), () => {
            result.assign(vec3(place.x, float(owner), place.y));
            ground.assign(false);
          });
          passed.assign(owner);
        });
        If(ground, () => { result.assign(vec3(origin.y.div(direction.y.negate()), owner.lessThan(first).select(first + GROUND.pavement, float(owner)), -1)); });
      });
      If(result.x.greaterThan(0).or(y.greaterThan(TOP).and(direction.y.greaterThan(0))), () => { Break(); });
      // On into the next cell. Across the side that it leaves by, it is within those of the block.
      const pick = (key) => large.clear.select(large[key], middle.clear.select(middle[key], small[key])).toConst();
      const size = large.clear.select(BLOCKS[2], middle.clear.select(BLOCKS[1], BLOCKS[0])).toConst();
      const exits = pick('exits'), border = pick('border'), exit = pick('exit');
      const beyond = border.sub(ahead.oneMinus()).toConst(), low = border.sub(ahead.mul(size)).toConst();
      const at = ivec2(from.add(along.mul(exit)).floor()).clamp(low, low.add(size).sub(1)).toConst();
      cell.assign(exits.x.lessThan(exits.y).select(ivec2(beyond.x, at.y), ivec2(at.x, beyond.y)));
      t.assign(exit);
    });
    return result;
  });

  // The light of the building or the ground that a ray meets (w = 1), or none
  const traceCity = Fn(([origin, direction, distance, spread]) => {
    const result = vec4(0).toVar();
    const found = findCity(origin, direction).toConst();
    If(found.x.greaterThan(0), () => {
      const far = found.x.toConst(), owner = int(found.y.add(0.5)).toConst();
      const onTop = found.z.lessThan(-0.5).toConst();
      const p = origin.add(direction.mul(far)).toConst();
      const color = vec3(0).toVar(), glow = vec3(0).toVar(), mirror = vec3(0).toVar(); // what of the light it meets, its own, and what of its reflection
      const normal = vec3(0, 1, 0).toVar();
      If(owner.greaterThanEqual(first), () => {
        color.assign(uniformArray(GROUND_COLORS.map((c) => new THREE.Vector3(...c))).element(owner.sub(first).clamp(0, GROUND_COLORS.length - 1)));
        mirror.assign(vec3(owner.equal(first + GROUND.water).select(0.12, 0)));
      }).Else(() => {
        const a = entry(table, owner.mul(2));
        const shops = step(15.5, a.x).toConst();
        const type = int(a.x.sub(shops.mul(16))).toConst();
        // The wall: which way it faces, how long it is, and where on it the ray arrives
        const wall = entry(walls, int(found.z.max(0)));
        const run = wall.zw.sub(wall.xy).toConst(), length = run.length().toConst();
        const outward = vec2(run.y.negate(), run.x).div(length).toConst();
        const facing = direction.xz.dot(outward).toConst();
        If(onTop.not(), () => { normal.assign(vec3(outward.x, 0, outward.y).mul(facing.sign().negate())); });
        const s = p.xz.sub(wall.xy).dot(run).div(length).toConst();

        const look = buildingLook(a.y, glassKind(entry(table, owner.mul(2).add(1)).z)).toConst();
        const glass = style((f) => f.glass ? 1 : 0, type).greaterThan(0.5).toConst();
        const tint = style((f) => linear(f.glassTint ?? f.windowGlassColor), type), frame = style((f) => linear(f.frameTint ?? f.trimColor), type);
        const curtain = curtainWallTones(look, tint, frame), panes = curtainWallGrid(look);
        const brickShare = style((f) => f.brickShare ?? 0, type).toConst();
        const masonry = masonryTones(look, style((f) => linear(f.stoneColor ?? 0xffffff), type), frame, brickShare);
        const opening = masonryWindow(look);
        const brick = look.x.lessThanEqual(brickShare);

        const storey = style((f) => f.floorHeight, type).toConst(), pier = glass.select(0, min(length.mul(0.2), 1.2)).toConst();
        // As many bays as the facade itself has (facadeCell(), tsl-materials.js)
        const inner = length.sub(pier.mul(2)).toConst(), bays = floor(inner.div(style((f) => f.windowWidth, type)).add(0.497)).max(1).toConst();
        const bay = inner.div(bays).max(0.5).toConst();
        const y = p.y.sub(a.z).toConst();
        const grid = vec2(s.sub(pier).div(bay), y.div(storey)).toConst();
        // Neither the piers at its corners nor a storey that the roof cuts off have windows
        const between = step(0, grid.x).mul(step(grid.x, bays)).mul(step(floor(grid.y).add(1).mul(storey), a.w.sub(a.z))).toConst();
        // What a pixel covers of the wall, across and up: more at a slant, on what is curved, like a car, or rough
        const pixel = far.add(distance).mul(PIXEL).add(spread.mul(far)).toConst();
        const slant = facing.abs().max(0.1).toConst();
        const width = vec2(pixel.x.div(slant), pixel.y.div(direction.y.pow2().oneMinus().sqrt().max(0.2))).div(vec2(bay, storey)).toConst();
        const open = vec4(glass.select(vec2(panes.mullion.mul(0.75)), vec2(opening.x)), glass.select(vec2(panes.spandrel, 0.96), vec2(opening.y, opening.y.oneMinus()))).toConst(); // left, right, foot, head
        const inBay = fract(grid).toConst();
        // The windows blend into the wall before they get smaller than a pixel: on a wet road only up and down, into streaks
        const detail = smoothstep(vec2(0.9), vec2(0.35), width).toConst();
        const window = mix(open.x.mul(2).oneMinus(), boxCoverage(inBay.x, open.x, open.x.oneMinus(), width.x.mul(0.5)), detail.x)
          .mul(mix(open.w.sub(open.z), boxCoverage(inBay.y, open.z, open.w, width.y.mul(0.5)), detail.y)).mul(onTop.select(0, between)).toConst();
        color.assign(glass.select(curtain.frame.mul(0.7), brick.select(masonry.brick, masonry.stone)));
        color.assign(mix(color, onTop.select(vec3(0.24), glass.select(curtain.glass, vec3(0.03, 0.035, 0.04))), onTop.select(1, window)));
        mirror.assign(glass.select(mix(vec3(0.14), curtain.glass.add(0.12), 0.5), vec3(0.06)).mul(window));
        // Lit windows, of any brightness
        const number = floor(grid).toConst();
        const random = hash(number.x.add(number.y.mul(157)).add(a.y.mul(31)).abs()).toConst();
        const column = hash(number.x.add(a.y.mul(31)).abs()).mul(0.26);
        const lamp = mix(mix(0.13, column, detail.x), smoothstep(0.74, 1, random), detail.x.mul(detail.y));
        const warm = mix(vec3(1, 0.7, 0.38), vec3(0.8, 0.86, 1), step(glass.select(0.45, 0.8), fract(random.mul(57))));
        glow.assign(warm.mul(lamp).mul(window).mul(night).mul(0.4));
        // Shops: their sign over a wide window, each with its own colours
        If(shops.greaterThan(0.5).and(y.lessThan(storey)).and(onTop.not()), () => {
          const along = s.div(7).toConst();
          const shop = hash(floor(along).add(a.y.mul(13)).abs()).toConst();
          const soft = pixel.x.div(slant).div(7).mul(0.5);
          const front = boxCoverage(fract(along), 0.04, 0.96, soft).mul(boxCoverage(y, 0.5, 2.95, pixel.y.mul(0.5))).toConst();
          const sign = step(3, y);
          const paint = mix(vec3(0.16, 0.02, 0.02), mix(vec3(0.02, 0.05, 0.12), vec3(0.025, 0.07, 0.04), step(0.66, shop)), step(0.33, shop));
          color.assign(mix(mix(vec3(0.03), paint, sign), vec3(0.07, 0.06, 0.05), front));
          mirror.assign(vec3(front.mul(0.06)));
          // Shelves & counters in the light of the shop
          const shelf = floor(vec2(s.div(0.7), y.div(0.45))).toConst();
          const item = hash(shelf.x.add(shelf.y.mul(91)).abs()).toConst();
          const goods = mix(vec3(0.5), mix(vec3(0.5, 0.42, 0.34), vec3(0.42, 0.5, 0.52), fract(item.mul(23))).mul(item.mul(1.5).add(0.2)), smoothstep(0.7, 0.2, max(pixel.x.div(slant), pixel.y)));
          const light = mix(vec3(1, 0.72, 0.42), vec3(0.9, 0.95, 1), fract(shop.mul(17)).pow2()).mul(step(0.2, fract(shop.mul(7))));
          glow.assign(light.mul(goods.mul(front).mul(0.3).add(sign.mul(0.05))).mul(night));
        });
      });

      // The sun, the light of the sky and, in the evening, of the street lamps
      const dark = shadeAt(p.xz.add(normal.xz.mul(map.cell))).toConst();
      const sunny = smoothstep(dark.sub(1.5), dark.add(1.5), p.y.add(1.5)).mul(max(normal.dot(sun), 0));
      const openness = smoothstep(0, 70, p.y).toConst();
      const ambient = skylight.mul(onTop.select(mix(0.45, 1, openness), mix(0.25, 0.8, openness)));
      const lamps = vec3(1, 0.76, 0.5).mul(night).mul(0.35).mul(p.y.div(-9).exp());
      const light = sunlight.mul(sunny).add(ambient).add(lamps).toConst();
      const bounced = reflect(direction, normal).toConst();
      const mirrored = mix(ambient.add(lamps).mul(0.2 / Math.PI), sky(bounced, 0.1), smoothstep(5, 60, p.y.add(bounced.y.mul(40))).mul(step(0, bounced.y)));
      const radiance = light.mul(color).div(Math.PI).add(glow).add(mirrored.mul(mirror));
      const clear = far.add(distance).mul(fogDensity).pow2().negate().exp();
      result.assign(vec4(mix(fogColor, radiance, clear), 1));
    });
    return result;
  });

  return rtt(Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toVar();
    // At an edge, where the G-buffer holds the average of several surfaces, those of the glossiest beside it
    if (edges) If(edges.load(coord).r.greaterThan(0.5), () => {
      const last = ivec2(textureSize(edges)).sub(1).toConst();
      const own = coord.toConst();
      const most = float(0).toVar();
      for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const beside = own.add(ivec2(x, y)).clamp(ivec2(0), last).toConst();
        const metal = gloss.load(beside).g.mul(edges.load(beside).r.oneMinus()).toConst();
        If(metal.greaterThan(most), () => {
          most.assign(metal);
          coord.assign(beside);
        });
      }
    });
    const surface = gloss.load(coord).toConst();
    const roughness = surface.r.oneMinus().toConst();
    const storedDepth = depth.load(coord).level(int(0)).r.toConst();
    const encoded = normals.load(coord).rg.toConst();
    // Of the reflected ray: across the pixel, and by the roughness, so that wet asphalt doesn't sparkle with single windows
    const curved = fwidth(encoded).length().mul(2).toConst(), rough = max(roughness.mul(roughness).sub(0.015), 0).toConst();
    const result = vec4(0).toVar();
    If(surface.g.greaterThan(0).and(isBackgroundDepth(storedDepth).not()), () => {
      const uv = vec2(coord).add(0.5).div(vec2(textureSize(gloss))).toConst();
      const viewPosition = getViewPosition(uv, storedDepth, projectionInverse).toConst();
      const distance = viewPosition.z.negate().toConst();
      const found = ssr.node(roughness, uv).mul(smoothstep(ssr.distance, ssr.distance / 2, distance))
        .mul(smoothstep(ssr.roughness, 0.55, roughness)).toConst();
      result.assign(found);
      const amount = smoothstep(DISTANCE, DISTANCE / 2, distance).mul(smoothstep(ROUGHNESS, ROUGHNESS * 0.6, roughness)).mul(found.a.oneMinus()).toConst();
      If(amount.greaterThan(0.01), () => {
        const normal = cameraWorld.mul(vec4(unpackOctahedralToNormal(encoded), 0)).xyz.normalize().toConst();
        const position = cameraWorld.mul(vec4(viewPosition, 1)).xyz.toConst();
        const direction = reflect(position.sub(eye).normalize(), normal).toConst();
        // A rough surface seen at a slant smears what it mirrors less sideways than along
        const spread = vec2(rough.mul(direction.dot(normal).clamp(0.1, 1)), rough).add(curved);
        const city = traceCity(position.add(normal.mul(0.05)), direction, distance, spread).toConst();
        const light = city.rgb.toVar();
        If(city.a.equal(0), () => { light.assign(sky(direction, roughness)); });
        result.addAssign(vec4(light, 1).mul(amount));
      });
    });
    return result;
  })(), null, null, { depthBuffer: false, resolutionScale });
}

export { createCityPlan, createBuildingReflections };
