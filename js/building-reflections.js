import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, float, int, ivec2, vec2, vec3, vec4, uniform, screenCoordinate, screenUV, getViewPosition, pmremTexture,
  unpackOctahedralToNormal, isBackgroundDepth, smoothstep, mix, max, floor, fract, fwidth, hash, rtt, reflect
} from 'three/tsl';
import { cityUniforms } from './tsl-materials.js';
import { createLookUp } from './city-light.js';

// What glossy surfaces mirror: what screen-space reflections find on the screen, and where they find nothing, the buildings
// or the sky, by tracing a ray through the height map of the city (city-light.js). It is one full-screen pass, so the
// materials take both with a single texture. The buildings in it are plain: walls with floors and windows, lit by the sun.

const DISTANCE = 1100; // m from the camera at which the traced ones have faded out
const ROUGHNESS = 0.5; // and the roughness: rougher surfaces blur what they mirror, which one ray can't
const STEPS = 24;
const FIRST_STEP = 3; // m, each next one is longer
const STEP_GROWTH = 1.2;
const REFINE = 5;
const PIXEL = 0.0013; // the angle that a pixel covers
const FLOOR = 3.8, BAY = 3; // m

/**
 * `gBuffer`: its depth & gloss (roughness.oneMinus(), metalness) nodes and its texture of encoded normals. `ssr`: { node: the
 * reflections found on the screen, by roughness, distance, roughness: where they end }. Returns an RTT node: the radiance and,
 * in alpha, how much of the surroundings' light it stands for.
 */
function createBuildingReflections({ camera, lighting, map, heights, shade, depth, gloss, normals, ssr, resolutionScale }) {
  const projectionInverse = uniform(camera.projectionMatrixInverse); // not the full-screen pass's own camera's
  const cameraWorld = uniform(camera.matrixWorld);
  const eye = uniform(camera.position);
  const sun = uniform(new THREE.Vector3()).onRenderUpdate((_, self) => self.value.copy(lighting.sunLight.position).normalize());
  const sunlight = uniform(new THREE.Color()).onRenderUpdate((_, self) => self.value.copy(lighting.sunLight.color).multiplyScalar(lighting.sunLight.intensity));
  const skylight = uniform(new THREE.Color()).onRenderUpdate((_, self) => self.value.copy(lighting.hemiLight.color).multiplyScalar(lighting.hemiLight.intensity));
  const skyIntensity = uniform(1).onRenderUpdate(() => lighting.scene.environmentIntensity);
  const lookUp = createLookUp(map);

  // The light of the building or the ground that a ray meets (w = 1), or none
  const traceCity = Fn(([origin, direction, distance, spread]) => {
    const result = vec4(0).toVar();
    const near = float(0).toVar(), far = float(0).toVar(), step = float(FIRST_STEP).toVar();
    const left = float(0).toVar(); // the ray has left the building that it starts on
    const hit = float(0).toVar();
    Loop(STEPS, () => {
      far.addAssign(step);
      step.mulAssign(STEP_GROWTH);
      const p = origin.add(direction.mul(far)).toConst();
      If(p.y.lessThan(0), () => {
        hit.assign(2);
        Break();
      });
      const inside = lookUp(heights, p.xz).greaterThan(p.y).toConst();
      If(inside.and(left.greaterThan(0)), () => {
        hit.assign(1);
        Break();
      });
      If(inside.not(), () => { left.assign(1); });
      near.assign(far);
    });
    If(hit.greaterThan(1.5), () => {
      const p = origin.add(direction.mul(origin.y.div(direction.y.negate()))).toConst();
      const lit = smoothstep(3, 0, lookUp(shade, p.xz)).mul(max(sun.y, 0));
      result.assign(vec4(sunlight.mul(lit).add(skylight.mul(0.35)).mul(0.14 / Math.PI), 1));
    }).ElseIf(hit.greaterThan(0.5), () => {
      Loop(REFINE, () => {
        const half = near.add(far).mul(0.5).toConst();
        const p = origin.add(direction.mul(half)).toConst();
        If(lookUp(heights, p.xz).greaterThan(p.y), () => { far.assign(half); }).Else(() => { near.assign(half); });
      });
      const inWall = origin.add(direction.mul(far)).toConst(), before = origin.add(direction.mul(near)).toConst();
      const top = lookUp(heights, inWall.xz).toConst();
      const onRoof = top.lessThan(before.y).toConst();
      // The side of the cell that it came in by. The streets, and so most walls, run along the axes.
      const throughX = lookUp(heights, vec2(inWall.x, before.z)).greaterThan(inWall.y).toConst();
      const normal = onRoof.select(vec3(0, 1, 0), throughX.select(vec3(direction.x.sign().negate(), 0, 0), vec3(0, 0, direction.z.sign().negate()))).toConst();
      // Where it meets that side exactly: what is left of the search's last step would make the windows' edges jagged
      const corner = vec2(map.minX, map.minZ).toConst();
      const side = inWall.xz.sub(corner).div(map.cell).floor().add(direction.xz.lessThan(0).select(1, 0)).mul(map.cell).add(corner).toConst();
      const exact = onRoof.select(top.sub(origin.y).div(direction.y), throughX.select(side.x.sub(origin.x).div(direction.x), side.y.sub(origin.z).div(direction.z)));
      far.assign(exact.clamp(near.sub(0.5), far));
      const p = origin.add(direction.mul(far)).toConst();
      const dark = lookUp(shade, p.xz.add(normal.xz.mul(map.cell))).toConst();
      const lit = smoothstep(dark.sub(2), dark.add(2), p.y.add(2)).mul(max(normal.dot(sun), 0));
      const light = sunlight.mul(lit).add(skylight.mul(mix(0.25, 0.8, smoothstep(0, 70, p.y)))).toConst();

      const building = fract(top.mul(7.31)).toConst(); // its height tells it from others
      const glassy = building.greaterThan(0.6).toConst();
      const wall = mix(vec3(0.46, 0.4, 0.33), vec3(0.3, 0.13, 0.09), smoothstep(0.35, 0.4, building));
      const grid = vec2(throughX.select(p.z, p.x).div(BAY), p.y.div(FLOOR)).toConst();
      const inBay = fract(grid);
      const width = glassy.select(0.44, 0.24), height = glassy.select(0.4, 0.3);
      const pane = smoothstep(width.add(0.04), width.sub(0.04), inBay.x.sub(0.5).abs()).mul(smoothstep(height.add(0.04), height.sub(0.04), inBay.y.sub(0.5).abs()));
      // The windows blend into the wall before they get smaller than a pixel, sooner on what is curved, like a car, or rough
      const pixel = far.mul(spread).add(far.add(distance).mul(PIXEL));
      const detail = smoothstep(1.4, 0.4, pixel).toConst();
      const windows = onRoof.select(0, mix(width.mul(height).mul(4), pane, detail)).toConst();
      const color = mix(glassy.select(vec3(0.2, 0.22, 0.24), wall), vec3(0.05, 0.06, 0.07), windows);
      const cell = floor(grid).toConst();
      const random = hash(cell.x.add(cell.y.mul(157)).add(top.mul(31)).abs()).toConst();
      const lamp = smoothstep(0.78, 1, random); // 0.11 on average, windows of any brightness
      const glow = mix(vec3(1, 0.7, 0.38), vec3(0.8, 0.86, 1), fract(random.mul(57)).greaterThan(0.75).select(1, 0))
        .mul(mix(0.11, lamp, detail)).mul(windows).mul(cityUniforms.uInteriorGlow).mul(0.45);
      result.assign(vec4(light.mul(color).div(Math.PI).add(glow), 1));
    });
    return result;
  });

  return rtt(Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const surface = gloss.load(coord).toConst();
    const roughness = surface.r.oneMinus().toConst();
    const storedDepth = depth.load(coord).level(int(0)).r.toConst();
    const encoded = normals.load(coord).rg.toConst();
    // Of the reflected ray: across the pixel, and by the roughness, so that wet asphalt doesn't sparkle with single windows
    const spread = fwidth(encoded).length().mul(2).add(max(roughness.mul(roughness).sub(0.015), 0)).toConst();
    const result = vec4(0).toVar();
    If(surface.g.greaterThan(0).and(isBackgroundDepth(storedDepth).not()), () => {
      const viewPosition = getViewPosition(screenUV, storedDepth, projectionInverse).toConst();
      const distance = viewPosition.z.negate().toConst();
      const found = ssr.node(roughness).mul(smoothstep(ssr.distance, ssr.distance / 2, distance))
        .mul(smoothstep(ssr.roughness, 0.55, roughness)).toConst();
      result.assign(found);
      const amount = smoothstep(DISTANCE, DISTANCE / 2, distance).mul(smoothstep(ROUGHNESS, ROUGHNESS * 0.6, roughness)).mul(found.a.oneMinus()).toConst();
      If(amount.greaterThan(0.01), () => {
        const normal = cameraWorld.mul(vec4(unpackOctahedralToNormal(encoded), 0)).xyz.normalize().toConst();
        const position = cameraWorld.mul(vec4(viewPosition, 1)).xyz.toConst();
        const direction = reflect(position.sub(eye).normalize(), normal).toConst();
        const city = traceCity(position.add(normal.mul(0.5)), direction, distance, spread).toConst();
        const sky = pmremTexture(lighting.envRenderTarget.texture, direction, roughness).rgb.mul(skyIntensity)
          .add(skylight.mul(smoothstep(-0.2, 0.2, direction.y)).div(Math.PI));
        result.addAssign(vec4(mix(sky, city.rgb, city.a), 1).mul(amount));
      });
    });
    return result;
  })(), null, null, { depthBuffer: false, resolutionScale });
}

export { createBuildingReflections };
