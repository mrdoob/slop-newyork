import * as THREE from 'three/webgpu';
import {
  Fn,
  Loop,
  int,
  ivec2,
  exp,
  log,
  storage,
  texture,
  textureSize,
  uniform,
  float,
  vec2,
  vec3,
  vec4,
  dot,
  mix,
  min,
  max,
  pow,
  smoothstep,
  length,
  renderOutput,
  agxToneMapping,
  screenUV,
  screenSize
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

// Automatic exposure, scene-linear color grading and lens bloom, tone mapped at the scene's resolution, ready for FSR 1.

// Exposure and white balance belong to the camera, independently of the physical lighting presets.
// Contrast and saturation make up for AgX, which on its own is flat; bloom stays selective so midtones retain their contrast.
// Midday is exposed as a camera meters a sunny day ("sunny 16"): an 18% grey card in the sun comes out middle grey
// (sRGB ~130), so that the materials' physical albedos read true (weathered asphalt a dark grey, concrete a light one).
// `key` is the brightness that the exposure adapts to: that of a typical street, so that it stays as set there.
const LOOKS = {
  golden:   { exposure: 1.04, key: 0.10, contrast: 1.34, saturation: 1.10, balance: [1.045, 1.00, 0.955], bloom: 0.24, threshold: 1.20 },
  midday:   { exposure: 0.42, key: 0.10, contrast: 1.32, saturation: 1.08, balance: [1.015, 1.00, 0.985], bloom: 0.18, threshold: 1.35 },
  twilight: { exposure: 1.06, key: 0.06, contrast: 1.32, saturation: 1.10, balance: [1.025, 0.995, 1.015], bloom: 0.28, threshold: 1.05 },
  midnight: { exposure: 1.04, key: 0.028, contrast: 1.30, saturation: 1.08, balance: [0.985, 1.00, 1.035], bloom: 0.30, threshold: 1.00 }
};

const RICHNESS = 1.4;
const METER_ROWS = 18, METER_COLUMNS = 32;
const ADAPTATION = 0.45; // of the difference in brightness that is made up for
const MIN_ADAPTED = 0.6, MAX_ADAPTED = 1.8;
const ADAPTATION_TIME = 0.6; // s

function createPostProcessing(renderer, sceneColor) {
  // Exposure is applied before bloom so its threshold follows the image's exposed brightness.
  // AgX and the output color-space conversion end this graph, as FSR 1 needs display colors: its sharpening does nothing
  // to those above 1.
  renderer.toneMappingExposure = 1.0;

  const exposure = uniform(1.0);
  const contrast = uniform(1.0);
  const saturation = uniform(1.0);
  const balance = uniform(new THREE.Vector3(1, 1, 1));
  // The exposure adapts to what is in view, as eyes do: opening up in the shade & closing down in the sun, but only part of
  // the way and within limits, so that night stays night. A compute shader meters the last frame on a grid of points.
  const key = uniform(0.1);
  const adaptation = uniform(0); // the share of the way to go this frame
  const adapted = new THREE.StorageBufferAttribute(new Float32Array([1]), 1);
  const lastFrame = texture(sceneColor.value); // plain, as the pass would set the scene up again
  const meter = Fn(() => {
    const size = vec2(textureSize(lastFrame, int(0))).toConst();
    const sum = vec2(0).toVar();
    Loop(METER_ROWS * METER_COLUMNS, ({ i }) => {
      const at = vec2(float(i.mod(METER_COLUMNS)).add(0.5).div(METER_COLUMNS), float(i.div(METER_COLUMNS)).add(0.5).div(METER_ROWS)).toConst();
      const luminance = dot(max(lastFrame.load(ivec2(at.mul(size))).rgb, vec3(0)), vec3(0.2126, 0.7152, 0.0722)).mul(exposure);
      const weight = float(1).sub(length(at.sub(0.5)).mul(0.9)); // more in the middle
      // Lamps and the sky's glare count no more than a white wall does
      sum.addAssign(vec2(log(luminance.clamp(0.002, 1)), 1).mul(weight));
    });
    const target = pow(key.div(exp(sum.x.div(sum.y))), ADAPTATION).clamp(MIN_ADAPTED, MAX_ADAPTED);
    const value = storage(adapted, 'float', 1).element(0);
    const next = mix(value, target, adaptation).toConst();
    // A broken pixel (NaN) must not stay in it for good
    value.assign(next.greaterThan(MIN_ADAPTED / 2).and(next.lessThan(MAX_ADAPTED * 2)).select(next, 1));
  })().compute(1);
  const exposed = max(sceneColor.rgb, vec3(0)).mul(exposure).mul(storage(adapted, 'float', 1).toReadOnly().element(0)).mul(balance);

  // Limit only bloom's peak radiance, scaling RGB together to retain neon and lamp colors.
  // The original HDR image keeps its full range for the tone mapper's highlight shoulder.
  const peak = max(max(exposed.r, exposed.g), exposed.b);
  const bloomInput = vec4(exposed.mul(float(8.0).div(max(peak, 8.0))), 1.0);
  const bloomPass = bloom(bloomInput, 0.24, 0.40, 1.20);
  bloomPass.smoothWidth.value = 0.30;
  bloomPass.setResolutionScale(0.35);

  const outputNode = Fn(() => {
    const color = exposed.add(bloomPass.rgb).toVar();
    const luma = dot(color, vec3(0.2126, 0.7152, 0.0722)).toVar();

    // Gentle cool shadow / warm highlight separation; multiply rather than lifting the black level.
    const shadows = mix(vec3(0.965, 1.005, 1.045), vec3(1), smoothstep(0.02, 0.60, luma));
    const highlights = mix(vec3(1), vec3(1.035, 1.005, 0.965), smoothstep(0.60, 3.0, luma));
    color.mulAssign(shadows.mul(highlights));

    // Contrast pivots around middle gray and scales RGB together, avoiding per-channel gamma shifts.
    color.mulAssign(pow(max(luma, 0.0001).div(0.18), contrast.sub(1.0)));
    const gray = dot(color, vec3(0.2126, 0.7152, 0.0722));
    const chroma = max(max(color.r, color.g), color.b).sub(min(min(color.r, color.g), color.b));
    const vibrance = float(0.10).mul(float(1).sub(chroma.div(max(max(max(color.r, color.g), color.b), 0.0001))));
    color.assign(max(mix(vec3(gray), color, saturation.add(vibrance)), vec3(0)));

    // Normalize by the corner radius so the lens falloff remains subtle in portrait and landscape.
    const aspect = screenSize.x.div(screenSize.y);
    const radius = length(screenUV.sub(0.5).mul(vec2(aspect, 1))).div(length(vec2(aspect, 1).mul(0.5)));
    const vignette = float(1).sub(smoothstep(0.35, 1.0, radius).mul(0.12));
    // AgX pales bright colors, as film does: some of them, like the taxis' yellow & tail lights' red, is given back
    const toned = agxToneMapping(color.mul(vignette), float(1)).toConst();
    const vivid = mix(vec3(dot(toned, vec3(0.2126, 0.7152, 0.0722))), toned, RICHNESS).clamp(0, 1);
    return renderOutput(vec4(vivid, 1.0), THREE.NoToneMapping, THREE.SRGBColorSpace);
  })();

  // The look shown, and a change of look under way (from what was shown to `to`, eased in and out)
  const shown = { ...LOOKS.golden, balance: [...LOOKS.golden.balance] };
  let from = null, to = null, start = 0, duration = 0;

  let settling = 3; // frames in which it adapts at once, after the first has been rendered

  function show(look) {
    exposure.value = look.exposure;
    contrast.value = look.contrast;
    saturation.value = look.saturation;
    balance.value.set(...look.balance);
    key.value = look.key;
    bloomPass.strength.value = look.bloom;
    bloomPass.threshold.value = look.threshold;
  }

  // Switch to a time of day's look at once
  function applyPreset(id) {
    Object.assign(shown, LOOKS[id] || LOOKS.golden);
    shown.balance = [...shown.balance];
    to = null;
    show(shown);
    settling = 3;
  }

  // Change to it over `seconds`
  function transitionTo(id, seconds = 2) {
    from = { ...shown, balance: [...shown.balance] };
    to = LOOKS[id] || LOOKS.golden;
    start = performance.now();
    duration = seconds * 1000;
  }

  function update(dt) {
    adaptation.value = settling === 3 ? 0 : settling > 0 ? 1 : 1 - Math.exp(-dt / ADAPTATION_TIME);
    if (settling > 0) settling--;
    renderer.compute(meter);
    if (!to) return;
    const t = Math.min(1, (performance.now() - start) / duration);
    const e = t * t * (3 - 2 * t);
    for (const key of ['exposure', 'contrast', 'saturation', 'bloom', 'threshold', 'key']) shown[key] = from[key] + (to[key] - from[key]) * e;
    for (let i = 0; i < 3; i++) shown.balance[i] = from.balance[i] + (to.balance[i] - from.balance[i]) * e;
    show(shown);
    if (t >= 1) to = null;
  }

  applyPreset('golden');
  return { outputNode, applyPreset, transitionTo, update };
}

export { createPostProcessing };
