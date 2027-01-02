import * as THREE from 'three/webgpu';
import {
  Fn, If, texture, sample, normalView, positionViewDirection, metalness, roughness,
  specularColorBlended, ambientOcclusion, unpackOctahedralToNormal, builtinAOContext,
  builtinIndirectSpecularContext, builtinIndirectDiffuseContext, context, rtt, screenUV, textureSize, min, max, vec2, vec3, vec4, smoothstep
} from 'three/tsl';
import { reprojectedBeauty } from 'three/addons/tsl/display/ReprojectedBeautyNode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { fsr1 } from 'three/addons/tsl/display/FSR1Node.js';
import { createDeferredPasses } from './deferred.js';
import { createHaze } from './haze.js';
import { createPostProcessing } from './post-processing.js';
import { cityUniforms } from './tsl-materials.js';
import { createScreenReflections } from './screen-reflections.js';
import { createBuildingReflections } from './building-reflections.js';

// The render pipeline: G-buffer -> ambient occlusion & reflections -> deferred lighting -> scene (what stays forward) ->
// bloom & filmic toning -> FSR 1 upscaling
// GTAO and SSR run on the G-buffer, before anything is lit, so the lighting itself applies both: the occlusion dims
// only the ambient light, and the reflections replace the part of the environment reflection that is on screen,
// shaded by the surface's own BRDF.

/**
 * `streetLight`, `heightMap` & `shade`: the light worked out from the height map of the city (street-light.js, city-light.js).
 * `colliders`, `sidewalks` & `facades`: what its streets and buildings look like in reflections (building-reflections.js).
 */
function createRendering({ renderer, scene, camera, lightingSystem, streetLight, colliders, heightMap, shade, sidewalks, facades, lampGlare }) {
  // Everything before the upscaling renders at a lower resolution (the scene with MSAA) and FidelityFX Super Resolution 1
  // reconstructs that of the display.
  // The scene gets a pixel to a CSS pixel on a high-density display (half its resolution, the most that FSR 1 is made for),
  // and 3/4 of one on others.
  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);
  const renderScale = (ratio) => Math.min(0.75, 1 / ratio);
  const RENDER_SCALE = renderScale(pixelRatio());

  // SSR traces the glossy surfaces with metalness (the ones the materials make mirror their surroundings) and fades out
  // with distance and roughness, so it spends its rays on visible reflections.
  const SSR_DISTANCE = 360;
  const SSR_ROUGHNESS = 0.75;

  const { gBuffer, edges, lightingPass, litScene, scenePass } = createDeferredPasses(scene, camera, renderer.samples, RENDER_SCALE);
  const gBufferDepth = gBuffer.getTextureNode('depth');
  lampGlare.setup(gBuffer);
  const gBufferNormal = sample((uv) => unpackOctahedralToNormal(gBuffer.getTextureNode('normal').sample(uv).rg));
  const gBufferGloss = gBuffer.getTextureNode('gloss');

  // Ground Truth Ambient Occlusion: contact shading under cars and people and along the foot of every wall
  const aoPass = ao(gBufferDepth, gBufferNormal, camera);
  aoPass.radius.value = 2.0;
  // Edge-aware filter for GTAO's per-pixel noise pattern (no TRAA to resolve it over time)
  const occlusion = denoise(aoPass.getTextureNode(), { depth: gBufferDepth, normal: gBufferNormal, camera });

  // Reflections trace the lit scene of the previous frame, moved to where its surfaces are now. Towards the edges of the
  // screen, where they would end abruptly, they give way to the environment.
  const history = reprojectedBeauty(scenePass, gBuffer);
  const reflectedScene = sample((uv) => {
    // At the centre of a pixel, whose depth it checks last frame's against: off it, the walls along a street are so
    // steep in depth that the check fails and leaves holes. A thin edge that passes in part still counts in full.
    const size = vec2(textureSize(gBufferDepth)).toConst();
    const lit = history.sample(uv.mul(size).floor().add(0.5).div(size)).toVar();
    const edge = min(min(uv.x, uv.x.oneMinus()), min(uv.y, uv.y.oneMinus()));
    return vec4(lit.rgb, lit.a.mul(4).min(1).mul(smoothstep(0.0, 0.1, edge)));
  });
  const screenReflections = createScreenReflections({
    camera, depth: gBufferDepth, gloss: gBufferGloss, normals: gBufferNormal, color: reflectedScene,
    reach: 120, distance: SSR_DISTANCE, roughness: SSR_ROUGHNESS, scale: RENDER_SCALE, resolutionScale: 0.75 / pixelRatio()
  });

  // What the materials take from the effects: the occlusion, and the reflected radiance with its coverage in alpha
  // (scaling both hands the rest back to the environment). They sample plain textures: a pass texture node would set
  // its effect up again, SSR's shader included, for every material that is compiled.
  // Surfaces that aren't metallic are left out, so that the blur by roughness never bleeds onto matte neighbours, and the
  // sample and the lift are skipped where nothing reflects. That is decided per pixel, not when a material's shader is
  // built: three.js shares one shader between materials that differ only in the value of their roughness.
  const blurredReflections = (rough, uv) => texture(screenReflections.node.value, uv).level(rough.mul(rough).mul(4));
  const reflections = createBuildingReflections({
    camera, lighting: lightingSystem, colliders, map: heightMap, shade, sidewalks, facades,
    depth: gBufferDepth, gloss: gBufferGloss, normals: gBuffer.getTextureNode('normal'), edges: edges && texture(edges.value),
    ssr: { node: blurredReflections, distance: SSR_DISTANCE, roughness: SSR_ROUGHNESS }, resolutionScale: RENDER_SCALE
  });
  const sceneReflections = Fn(() => {
    const result = vec4(0).toVar();
    If(metalness.greaterThan(0), () => {
      const hit = texture(reflections.value, screenUV).level(0).toVar();
      If(hit.a.greaterThan(0), () => {
        // The materials dim their reflections by how much of the surroundings hides the sky (street-light.js &
        // GTAO). What the rays found is those very surroundings, so it is lifted by as much beforehand: the specular occlusion of
        // PhysicalLightingModel.ambientOcclusion(), undone. Without it, puddles keep a quarter of their reflections.
        const facing = normalView.dot(positionViewDirection).clamp();
        const visible = ambientOcclusion.sub(facing.add(ambientOcclusion).pow(roughness.mul(-16).sub(1).exp2()).oneMinus()).clamp();
        const a = specularColorBlended.mul(2.0404).sub(0.3324);
        const b = specularColorBlended.mul(-4.7951).add(0.6417);
        const c = specularColorBlended.mul(2.7552).add(0.6903);
        const multiBounce = max(vec3(visible), a.mul(visible).add(b).mul(visible).add(c).mul(visible));
        result.assign(hit.mul(vec4(multiBounce.max(0.05).reciprocal(), 1)));
      });
    });
    return result;
  })();
  const contact = texture(occlusion.getTexture(), screenUV).r;
  lightingPass.contextNode = builtinAOContext(
    contact.mul(streetLight.visibility),
    builtinIndirectDiffuseContext(vec4(streetLight.bounce.mul(contact), 0), builtinIndirectSpecularContext(sceneReflections))
  );
  scenePass.contextNode = context(lightingPass.contextNode, { invariant: true }); // on the G-buffer's very depth

  const haze = createHaze({ scene, camera, lighting: lightingSystem, map: heightMap, shade, depth: gBufferDepth });
  const colorGrade = createPostProcessing(renderer, scenePass.getTextureNode(), haze.node);
  const graded = rtt(colorGrade.outputNode, null, null, { depthBuffer: false });
  const upscaled = fsr1(graded).getTextureNode();
  // Plain textures don't tell the scene pass to wait for the effects, so the final pass names them first. The G-buffer goes
  // before GTAO, which would have it clear to white.
  const outputNode = Fn(() => {
    gBuffer.getTextureNode().toVar();
    occlusion.getTextureNode().toVar();
    for (const pass of screenReflections.passes) pass.toVar();
    reflections.toVar();
    if (edges) edges.toVar();
    litScene.toVar();
    scenePass.getTextureNode().toVar(); // sets it up before the G-buffer first renders, which clears their shared depth through it
    for (const pass of haze.passes) pass.toVar();
    return upscaled;
  })();
  const renderPipeline = new THREE.RenderPipeline(renderer, outputNode);
  renderPipeline.outputColorTransform = false; // already in colorGrade

  /** For the display that the window is on. Call it when the window changes: it may have moved to another display. */
  function updateResolution() {
    const ratio = pixelRatio();
    const scale = renderScale(ratio);
    renderer.setPixelRatio(ratio);
    for (const node of [gBuffer, lightingPass, scenePass, edges, litScene, reflections, graded]) node?.setResolutionScale(scale);
    // The effects take as many pixels per CSS pixel on every display. They are soft, so more of them hardly shows.
    aoPass.resolutionScale = 0.375 / ratio;
    screenReflections.node.setScales(scale, 0.75 / ratio);
    for (const pass of haze.passes) pass.setResolutionScale(0.375 / ratio);
    colorGrade.bloomPass.setResolutionScale(0.35 / ratio); // as wide a glow on every display
    cityUniforms.uMipBias.value = Math.log2(scale);
  }
  updateResolution();

  return { renderPipeline, colorGrade, haze, updateResolution, passes: [gBuffer, lightingPass, scenePass] };
}

export { createRendering };
