import * as THREE from 'three/webgpu';
import { LOW_BEAM, lowBeam } from './vehicle-lights.js';
import {
  Fn, If, Loop, Continue, float, int, ivec2, vec2, vec3, vec4, uniform, uniformArray, array, texture, textureSize, screenCoordinate, screenUV,
  getViewPosition, isBackgroundDepth, smoothstep, mix, max, min, exp, atan, tan, rtt
} from 'three/tsl';

// The light that the haze in the air scatters towards the eye: shafts of sun between the buildings, which follow their real
// shadows, and the glow around street lamps, headlights and shop lights at night.
//   1. A pass at a low resolution (rendering.js) marches every ray through the shade map of the city (city-light.js), and
//      takes a few samples of the light of each lamp near it. The samples are offset in a pattern of 4x4 pixels.
//   2. A second one averages 4x4 pixels, which holds the whole pattern once, but not across the edges of things.
//   3. The picture adds it, again without crossing edges (`node`).

const REACH = 3000; // m
const STEPS = 20;
const STREET_HAZE_HEIGHT = 90; // m over which it thins out to 1/e
const FOG_HEIGHT = 900; // that of the aerial fog (lighting.js)
const SHADE_SOFTNESS = 2; // m, half of the height over which the light comes in
const SUN_G = 0.7, LAMP_G = 0.45; // how much of the light goes on forwards
const EVEN = 0.35; // the share of the sun's light that goes everywhere, so shafts show from the side
const LAMPS = 32, LAMP_SAMPLES = 4;
const LOW_BEAM_SHARE = 0.03; // what a low beam counts for next to lamps that shine all around, as it is so narrow
const LAMP_FADE = 0.6; // lamps as weak as this share of the weakest that has a place are fading out
const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

const scatter = (cosine, g) => float(1 + g * g).sub(cosine.mul(2 * g)).pow(-1.5).mul((1 - g * g) / (4 * Math.PI));

/** The `count` lamps that light most of what is in view. Their light fades to nothing before they lose their place. */
function pickLamps(lights, eye, forward, count, picked = []) {
  picked.length = 0;
  for (const light of lights) {
    if (!(light.intensity > 0)) continue;
    const e = light.matrixWorld.elements;
    const dx = e[12] - eye.x, dy = e[13] - eye.y, dz = e[14] - eye.z;
    const ahead = dx * forward.x + dy * forward.y + dz * forward.z;
    if (ahead < -light.distance) continue; // it lights nothing in front of the camera
    light.userData.hazeRank = light.intensity * (light.isLowBeam ? 2 * LOW_BEAM_SHARE : 1) / (dx * dx + dy * dy + dz * dz + 100);
    picked.push(light);
  }
  picked.sort((a, b) => b.userData.hazeRank - a.userData.hazeRank);
  const cutoff = picked.length > count ? picked[count].userData.hazeRank : 0;
  if (picked.length > count) picked.length = count;
  for (const light of picked) {
    const over = cutoff > 0 ? (1 - cutoff / light.userData.hazeRank) / (1 - LAMP_FADE) : 1;
    light.userData.hazeFade = Math.min(1, Math.max(0, over));
  }
  return picked;
}

/** `depth`: the G-buffer's. Returns { node: the light to add to the picture, passes to render before it, update() }. */
function createHaze({ scene, camera, lighting, map, shade, depth }) {
  const projectionInverse = uniform(camera.projectionMatrixInverse); // not the full-screen pass's own camera's
  const cameraWorld = uniform(camera.matrixWorld);
  const eye = uniform(camera.position);
  const streetHaze = uniform(0).onRenderUpdate(() => lighting.state.haze);

  const lights = [];
  scene.traverse((o) => { if (o.isSpotLight || o.isPointLight) lights.push(o); });
  const vectors = () => Array.from({ length: LAMPS }, () => new THREE.Vector4());
  const places = uniformArray(vectors()); // xyz, and how far it reaches
  const beams = uniformArray(vectors()); // its direction, as long as its decay, and the cosine of its cone, or less than -4 for a low beam
  const colors = uniformArray(vectors()); // its light, and the cosine of where the edge of the cone starts to fade
  const lampCount = uniform(0, 'int');

  // The full resolution's pixel under one of the pass's, and its distance
  const distanceAt = (uv) => {
    const size = vec2(textureSize(depth)).toConst();
    const stored = depth.load(ivec2(uv.mul(size))).level(int(0)).r.toConst();
    return vec4(getViewPosition(uv, stored, projectionInverse), isBackgroundDepth(stored).select(1, 0));
  };

  const light = rtt(Fn(() => {
    const cell = ivec2(screenCoordinate.xy).bitAnd(3).toConst();
    const dither = array(DITHER.map((v) => float(v))).element(cell.y.mul(4).add(cell.x)).toConst();
    const seen = distanceAt(screenUV).toConst();
    const direction = cameraWorld.mul(vec4(getViewPosition(screenUV, float(0.5), projectionInverse).normalize(), 0)).xyz.normalize().toConst();
    const sky = seen.w.toConst();
    const reach = sky.greaterThan(0).select(REACH, min(seen.xyz.length(), REACH)).toConst();
    const result = vec3(0).toVar();

    const facing = direction.dot(lighting.uHazeSunDir).toConst();
    const phase = mix(scatter(facing, SUN_G), float(1 / (4 * Math.PI)), EVEN).toConst();
    const sum = float(0).toVar(), thickness = float(0).toVar(), start = float(0).toVar();
    Loop(STEPS, ({ i }) => {
      const end = float(i).add(1).div(STEPS).pow2().mul(reach).toConst(); // longer steps further out
      const length = end.sub(start).toConst();
      const p = eye.add(direction.mul(mix(start, end, dither))).toConst();
      const y = max(p.y, 0).toConst();
      // The sky shows the glow of the air above the city already
      const density = streetHaze.mul(exp(y.div(-STREET_HAZE_HEIGHT))).add(lighting.uFogDensity.mul(exp(y.div(-FOG_HEIGHT))).mul(sky.oneMinus())).toConst();
      const dark = texture(shade, p.xz.sub(vec2(map.minX, map.minZ)).div(vec2(map.width, map.depth).mul(map.cell))).level(0).r;
      const lit = smoothstep(dark.sub(SHADE_SOFTNESS), dark.add(SHADE_SOFTNESS), p.y.add(SHADE_SOFTNESS));
      thickness.addAssign(density.mul(length));
      sum.addAssign(density.mul(length).mul(lit).mul(exp(thickness.negate())));
      start.assign(end);
    });
    result.addAssign(lighting.uHazeSunColor.mul(sum).mul(phase));

    const lamps = vec3(0).toVar();
    Loop({ start: int(0), end: lampCount, type: 'int' }, ({ i }) => {
      const place = places.element(i).toConst();
      const toLamp = place.xyz.sub(eye).toConst();
      const along = toLamp.dot(direction).toConst(); // where the ray comes closest to it
      const off2 = max(toLamp.dot(toLamp).sub(along.mul(along)), 0.01).toConst();
      const half2 = place.w.mul(place.w).sub(off2).toConst();
      If(half2.lessThanEqual(0), () => { Continue(); });
      const half = half2.sqrt().toConst();
      const from = max(half.negate(), along.negate()).toVar(), to = min(half, reach.sub(along)).toVar(); // from that point
      const beam = beams.element(i).toConst(), color = colors.element(i).toConst();
      const decay = beam.xyz.length().toConst();
      const aim = beam.xyz.div(decay).toConst();
      // Only what is inside of the cone: samples that miss a narrow one would show as steps
      If(beam.w.greaterThan(0), () => {
        const turn = direction.dot(aim).toConst(), ahead = direction.mul(along).sub(toLamp).dot(aim).toConst(), edge2 = beam.w.mul(beam.w).toConst();
        const bend = turn.mul(turn).sub(edge2).toConst();
        const a = bend.abs().lessThan(1e-5).select(1e-5, bend).toConst();
        const root = edge2.mul(ahead.mul(ahead).add(off2.mul(a))).toConst();
        If(a.lessThan(0).and(root.lessThanEqual(0).or(ahead.lessThanEqual(0))), () => { Continue(); }); // past it, or behind the lamp
        const middle = turn.mul(ahead).div(a).negate().toConst(), reachOut = max(root, 0).sqrt().div(a.abs()).toConst();
        If(a.lessThan(0).or(turn.greaterThan(0)), () => { from.assign(max(from, a.lessThan(0).select(middle.sub(reachOut), middle.add(reachOut)))); });
        If(a.lessThan(0).or(turn.lessThanEqual(0)), () => { to.assign(min(to, a.lessThan(0).select(middle.add(reachOut), middle.sub(reachOut)))); });
      });
      If(to.lessThanEqual(from), () => { Continue(); });
      // Even steps of the angle seen from the lamp, so most samples are close to it
      const off = off2.sqrt().toConst();
      const a = atan(from.div(off)).toConst(), b = atan(to.div(off)).toConst();
      const got = float(0).toVar();
      Loop({ start: int(0), end: int(LAMP_SAMPLES), type: 'int', name: 'k' }, ({ k }) => {
        const t = tan(mix(a, b, float(k).add(dither).div(LAMP_SAMPLES))).mul(off).toConst();
        const d2 = off2.add(t.mul(t)).toConst();
        const d = d2.sqrt().toConst();
        const out = eye.add(direction.mul(along.add(t))).sub(place.xyz).div(d).toConst(); // the way the light goes
        const cone = float(0).toVar();
        If(beam.w.lessThan(-4), () => { // dimmer close by, as on what it lights, and too soft to show the few pixels of this pass
          cone.assign(lowBeam(out, aim, vec3(0, 1, 0), 6).mul(d2.div(d2.add(LOW_BEAM.softness))));
        }).Else(() => {
          cone.assign(smoothstep(beam.w, color.w, out.dot(aim)));
        });
        const window = d.div(place.w).pow(4).oneMinus().clamp().pow2();
        got.addAssign(cone.mul(window).mul(max(d, 0.4).pow(decay.negate())).mul(scatter(out.dot(direction).negate(), LAMP_G)).mul(d2));
      });
      lamps.addAssign(color.rgb.mul(got.mul(b.sub(a)).div(off.mul(LAMP_SAMPLES))));
    });
    result.addAssign(lamps.mul(streetHaze));
    return vec4(result, reach);
  })(), null, null, { depthBuffer: false });
  const lightTexture = texture(light.value);

  // How alike two distances are, as a weight
  const alike = (a, b) => max(float(1).sub(a.sub(b).abs().div(min(a, b).mul(0.1).add(0.5))), 0.001);

  const smooth = rtt(Fn(() => {
    const at = ivec2(screenCoordinate.xy).toConst();
    const last = ivec2(textureSize(lightTexture)).sub(1).toConst();
    const own = lightTexture.load(at).a.toConst();
    const sum = vec4(0).toVar();
    for (let y = -1; y <= 2; y++) for (let x = -1; x <= 2; x++) {
      const other = lightTexture.load(at.add(ivec2(x, y)).clamp(ivec2(0), last)).toConst();
      sum.addAssign(vec4(other.rgb, 1).mul(alike(own, other.a)));
    }
    return vec4(sum.rgb.div(sum.a), own);
  })(), null, null, { depthBuffer: false });
  const smoothTexture = texture(smooth.value);

  const node = Fn(() => {
    const seen = distanceAt(screenUV).toConst();
    const own = seen.w.greaterThan(0).select(REACH, min(seen.xyz.length(), REACH)).toConst();
    const size = ivec2(textureSize(smoothTexture)).toConst();
    const at = screenUV.mul(vec2(size)).sub(0.5).toConst();
    const base = at.floor().toConst(), f = at.sub(base).toConst();
    const sum = vec4(0).toVar();
    for (let y = 0; y <= 1; y++) for (let x = 0; x <= 1; x++) {
      const other = smoothTexture.load(ivec2(base).add(ivec2(x, y)).clamp(ivec2(0), size.sub(1))).toConst();
      const share = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus()).add(0.001);
      sum.addAssign(vec4(other.rgb, 1).mul(share.mul(alike(own, other.a))));
    }
    return sum.rgb.div(sum.a);
  })();

  const forward = new THREE.Vector3(), position = new THREE.Vector3(), target = new THREE.Vector3();
  const picked = [];
  /** Every frame, once the lights are where they are drawn */
  function update() {
    camera.getWorldDirection(forward);
    pickLamps(lights, camera.position, forward, LAMPS, picked);
    let count = 0;
    // `aside`: how far to the right of the light the lamp is
    const put = (lamp, aside, share) => {
      const i = count++;
      position.setFromMatrixPosition(lamp.matrixWorld);
      const strength = lamp.intensity * share * lamp.userData.hazeFade;
      if (lamp.isSpotLight) {
        target.setFromMatrixPosition(lamp.target.matrixWorld).sub(position).setLength(lamp.decay);
        beams.array[i].set(target.x, target.y, target.z, lamp.isLowBeam ? -5 : Math.cos(lamp.angle));
        colors.array[i].set(lamp.color.r * strength, lamp.color.g * strength, lamp.color.b * strength, Math.cos(lamp.angle * (1 - lamp.penumbra)));
        if (aside) position.addScaledVector(target.set(-target.z, 0, target.x).normalize(), aside);
      } else {
        beams.array[i].set(0, -lamp.decay, 0, -3); // a cone all around
        colors.array[i].set(lamp.color.r * strength, lamp.color.g * strength, lamp.color.b * strength, -2);
      }
      places.array[i].set(position.x, position.y, position.z, lamp.distance);
    };
    // A low beam stands for two headlamps. Those of the closest cars get a place each, while there are any left.
    let left = LAMPS - picked.length;
    for (const lamp of picked) {
      if (lamp.isLowBeam && left > 0) {
        left--;
        for (const side of [-1, 1]) put(lamp, side * lamp.halfWidth, 1);
      } else put(lamp, 0, lamp.isLowBeam ? 2 : 1);
    }
    lampCount.value = count;
  }

  return { node, passes: [light, smooth], update };
}

export { createHaze, pickLamps };
