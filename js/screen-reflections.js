import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, bool, float, int, ivec2, vec2, vec4, uniform, screenCoordinate, screenUV, getViewPosition, getScreenPosition,
  isBackgroundDepth, luminance, mix, max, min, cross, reflect, rtt, texture, textureSize
} from 'three/tsl';

// Reflections of what is on the screen: a mirror ray per pixel, followed across the depth of the G-buffer. A small texture
// tells how near and how far everything in a tile of it is, so a ray passes over the tiles whose surfaces it stays clear of
// and looks at single pixels only in the others.

const TILES = [8, 32]; // pixels
const STEPS = 96; // tiles at most
const LOOKS = 3; // at pixels in a tile
const REFINE = 6; // halvings of the distance between two looks
const BRIGHTEST = 10; // luminance that is mirrored
const THICKNESS = 0.85; // m that surfaces are taken to reach back behind what the camera sees of them

/**
 * `gBuffer`: its depth & gloss (roughness.oneMinus(), metalness) nodes and a node of its view-space normals. `color` the lit
 * scene to mirror, by uv. What is further than `reach` from the plane of the mirror has faded out, and so have mirrors beyond
 * `distance` or rougher than `roughness`. Returns an RTT node: the radiance times its coverage, and the coverage in alpha, with
 * mipmaps for rough surfaces. `passes` have to render first, in this order.
 */
function createScreenReflections({ camera, depth, gloss, normals, color, reach, distance, roughness, scale, resolutionScale }) {
  const projection = uniform(camera.projectionMatrix), projectionInverse = uniform(camera.projectionMatrixInverse);
  const near = uniform(camera.near).onRenderUpdate(() => camera.near);
  // Nearness is 1 / the distance along the view axis: it is linear both in the depth and across the screen
  const nearnessOf = (raw) => raw.mul(projectionInverse.element(2).w).add(projectionInverse.element(3).w);
  const nearnessAt = (pixel) => nearnessOf(depth.load(pixel).level(int(0)).r);

  // The nearest & the furthest nearness in every small tile, and then also in the large one around it
  const rangeOf = (from, size, load) => {
    const range = vec2(0, 1e9).toVar();
    Loop({ start: 0, end: size, name: 'y' }, { start: 0, end: size, name: 'x' }, ({ x, y }) => {
      const inner = load(from.add(ivec2(x, y))).toConst();
      range.assign(vec2(max(range.x, inner.x), min(range.y, inner.y)));
    });
    return range;
  };
  const options = { depthBuffer: false, type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
  const inside = (source, pixel) => pixel.min(ivec2(textureSize(source)).sub(1));
  const small = rtt(Fn(() => vec4(rangeOf(ivec2(screenCoordinate.xy).mul(TILES[0]), TILES[0], (pixel) => nearnessAt(inside(depth, pixel)).xx), 0, 0))(), null, null, { ...options, format: THREE.RGFormat });
  const smallTiles = texture(small.value), ratio = TILES[1] / TILES[0];
  const both = rtt(Fn(() => {
    const tile = ivec2(screenCoordinate.xy).toConst();
    return vec4(smallTiles.load(tile).xy, rangeOf(tile.div(ratio).mul(ratio), ratio, (other) => smallTiles.load(inside(smallTiles, other)).xy));
  })(), null, null, options);
  const tiles = texture(both.value);

  const node = rtt(Fn(() => {
    const result = vec4(0).toVar();
    const size = vec2(textureSize(depth)).toConst();
    const start = screenUV.mul(size).floor().toConst();
    const surface = gloss.load(ivec2(start)).toConst();
    const raw = depth.load(ivec2(start)).level(int(0)).r.toConst();
    const nearness = nearnessOf(raw).toConst();
    If(surface.g.greaterThan(0).and(surface.r.greaterThan(1 - roughness)).and(isBackgroundDepth(raw).not()).and(nearness.mul(distance).greaterThan(1)), () => {
      const from = start.add(0.5).toConst();
      const position = getViewPosition(from.div(size), raw, projectionInverse).toConst();
      const normal = normals.sample(from.div(size)).xyz.toConst();
      const incident = position.normalize().toConst();
      const direction = reflect(incident, normal).normalize().toConst();
      // How far the ray goes: out of reach or up to the camera, and not off the screen
      const facing = incident.dot(normal).negate().max(1e-4);
      const length = float(reach).div(facing).toVar();
      If(position.z.add(direction.z.mul(length)).greaterThan(near.negate()), () => { length.assign(near.negate().sub(position.z).div(direction.z)); });
      const last = position.add(direction.mul(length)).toConst();
      const across = getScreenPosition(last, projection).mul(size).sub(from).toConst();
      const room = across.greaterThan(vec2(0)).select(size.sub(from), from).div(across.abs().max(1e-6)).toConst();
      const part = min(min(room.x, room.y), 1).toConst();
      const run = across.mul(part).toConst();
      const change = last.z.negate().reciprocal().sub(nearness).mul(part).toConst();
      // Along the ray, from 0 to 1
      const nearnessOn = (s) => nearness.add(change.mul(s));
      const pixelOn = (s) => ivec2(from.add(run.mul(s)).clamp(vec2(0), size.sub(1)));
      const pixelSize = projectionInverse.element(1).y.mul(2).div(size.y).toConst(); // at a distance of 1
      const pixels = max(run.x.abs(), run.y.abs()).max(1e-3).toConst();

      // A surface is this far from the ray where that passes behind it
      const offset = cross(position, direction).length().toConst();
      const gap = (ray, surface) => offset.mul(ray.div(surface.max(1e-9)).oneMinus());
      const thickness = (ray) => max(THICKNESS, pixelSize.mul(3).div(ray));
      const faces = (pixel) => normals.sample(vec2(pixel).add(0.5).div(size)).xyz.dot(direction).lessThan(0);

      const count = ivec2(textureSize(tiles)).toConst();
      const ahead = vec2(run.x.greaterThan(0).select(1, 0), run.y.greaterThan(0).select(1, 0)).toConst();
      const slopes = vec2(run.x.abs().lessThan(1e-5).select(1e-5, run.x), run.y.abs().lessThan(1e-5).select(1e-5, run.y)).toConst();
      const nudge = float(0.02).div(pixels).toConst();
      const s = float(2).div(pixels).toVar(), before = float(0).toVar(); // and the last place that it looked at
      const inFront = bool(true).toVar(), hit = bool(false).toVar();
      Loop(STEPS, () => {
        If(s.greaterThanEqual(1), () => { Break(); });
        const place = from.add(run.mul(s.add(nudge))).toConst();
        const tile = ivec2(place.div(TILES[0])).toConst();
        // (the last row and column of tiles may be missing: nothing is known of those)
        const ranges = tile.lessThan(count).all().select(tiles.load(tile), vec4(1e9, 0, 1e9, 0)).toConst();
        const enter = nearnessOn(s).toConst();
        const [near, wide] = [ranges.xy, ranges.zw].map((range, n) => {
          const exits = place.div(TILES[n]).floor().add(ahead).mul(TILES[n]).sub(from).div(slopes).toConst();
          const exit = min(min(exits.x, exits.y), 1).max(s.add(nudge)).toConst();
          const leave = nearnessOn(exit).toConst();
          const clear = min(enter, leave).greaterThan(range.x).toConst(); // in front of all that is in the tile
          const hidden = gap(max(enter, leave), range.y).greaterThan(thickness(min(enter, leave))); // or behind it
          return { exit, clear, skip: clear.or(hidden).toConst() };
        });
        If(near.skip.or(wide.skip), () => {
          before.assign(s);
          s.assign(wide.skip.select(wide.exit, near.exit));
          inFront.assign(wide.skip.select(wide.clear, near.clear));
        }).Else(() => {
          const enter = s.toConst();
          Loop(LOOKS, ({ i }) => {
            const at = mix(enter, near.exit, float(i).add(1).div(LOOKS)).toConst();
            const pixel = pixelOn(at).toConst();
            const ray = nearnessOn(at).toConst(), found = nearnessAt(pixel).toConst();
            const behind = ray.lessThan(found).toConst();
            const stride = ray.reciprocal().sub(nearnessOn(before).reciprocal()).abs().add(pixelSize.mul(6).div(ray));
            If(behind.and(gap(ray, found).lessThan(thickness(ray).add(stride))), () => {
              If(faces(pixel), () => { hit.assign(true); });
            });
            s.assign(at);
            If(hit, () => { Break(); });
            before.assign(at);
            inFront.assign(behind.not());
          });
          If(hit, () => { Break(); });
        });
      });
      If(hit, () => {
        If(inFront, () => {
          Loop(REFINE, () => {
            const half = before.add(s).mul(0.5).toConst();
            const pixel = pixelOn(half).toConst();
            If(nearnessOn(half).lessThan(nearnessAt(pixel)).and(faces(pixel)), () => { s.assign(half); }).Else(() => { before.assign(half); });
          });
        });
        const pixel = pixelOn(s).toConst();
        const found = nearnessAt(pixel).toConst(), ray = nearnessOn(s).toConst();
        const uv = from.add(run.mul(s)).div(size).toConst();
        const place = getViewPosition(uv, depth.load(pixel).level(int(0)).r, projectionInverse);
        const height = place.sub(position).dot(normal).toConst();
        If(gap(ray, found).lessThan(thickness(ray)).and(height.lessThan(reach)), () => {
          const light = color.sample(uv).toConst();
          const fade = float(1).sub(height.div(reach)).min(1).pow2();
          const dimmed = float(BRIGHTEST).div(luminance(light.rgb).mul(light.a).mul(fade).max(1e-4)).min(1); // or a lamp would sparkle
          result.assign(vec4(light.rgb.mul(dimmed), 1).mul(light.a).mul(fade));
        });
      });
    });
    return result;
  })(), null, null, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, resolutionScale });

  /** The G-buffer's resolution and that of the reflections, as parts of the drawing buffer's */
  node.setScales = (gBufferScale, ownScale) => {
    node.setResolutionScale(ownScale);
    for (const pass of [small, both]) pass.setResolutionScale(gBufferScale / TILES[0]);
  };
  node.setScales(scale, resolutionScale);
  return { node, passes: [small, both, node] };
}

export { createScreenReflections };
