import * as THREE from 'three/webgpu';
import {
  Fn, pass, mrt, output, vec3, vec4, mix, normalize, normalView, normalViewGeometry, metalness, roughness, emissive, diffuseColor,
  ambientOcclusion, positionView, positionWorld, positionViewDirection, positionGeometry, cameraProjectionMatrixInverse, cameraWorldMatrix,
  screenUV, getViewPosition, overrideNodes, max
} from 'three/tsl';

// Deferred lighting: the opaque standard materials write only their surface (albedo, normal, roughness, metalness, occlusion and
// emission) to the scene pass's targets, and one full-screen triangle lights all of it. Every light, shadow, environment and fog
// term is then compiled once, not once per material. Physical materials (the asphalt), those with their own lighting model (the
// trees), unlit and transparent ones stay forward: they write no coverage, so the lighting pass leaves them as they are.

const LIGHTING_LAYER = 5; // (4 is the pre-pass's)
const standardLightingModel = THREE.MeshStandardNodeMaterial.prototype.setupLightingModel;

function isDeferrable(mat) {
  return mat.isMeshStandardNodeMaterial === true && mat.isMeshPhysicalNodeMaterial !== true && !mat.transparent && !mat.mrtNode &&
    !mat.outputNode && !mat.fragmentNode && mat.setupLightingModel === standardLightingModel;
}

const deferredMaterials = new WeakSet();

/**
 * What the scene pass writes: the light of forward materials, or the emission of deferred ones, in `output`, and the surface to
 * light in `normal`, `surface` (albedo) & `packed` (roughness, metalness, occlusion, and 1 where there is a surface to light).
 * It is picked by material here, not in each material's mrtNode, which the pre-pass would use too.
 */
function createGBufferMRT() {
  const forMaterial = (deferred, forward) => Fn((builder) => {
    const mat = builder.material;
    return deferredMaterials.has(mat) ? deferred : (typeof forward === 'function' ? forward(mat) : forward);
  })();
  const gBuffer = mrt({
    output: forMaterial(vec4(emissive, diffuseColor.a), output),
    normal: forMaterial(vec4(normalView, 1), vec4(0)),
    // What a blended surface covers of the emission below it must also cover of the light added later
    surface: forMaterial(vec4(diffuseColor.rgb, 1), (mat) => (mat.transparent && mat.blending === THREE.NormalBlending ? vec4(0, 0, 0, output.a) : vec4(0))),
    packed: forMaterial(vec4(roughness, metalness, ambientOcclusion, 1), vec4(0))
  });
  // Transparent decals blend into these by their alpha, so the surface underneath keeps its own
  for (const name of ['normal', 'surface', 'packed']) gBuffer.setBlendMode(name, new THREE.BlendMode(THREE.MaterialBlending));
  return gBuffer;
}

/** Moves every material that can be under deferred lighting. Returns how many were moved and how many stay forward. */
function deferMaterials(scene) {
  const seen = new Set();
  let deferred = 0;
  scene.traverse((o) => {
    if (o.isLight) o.layers.enable(LIGHTING_LAYER);
    for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!mat || seen.has(mat) || o.userData.shadowProxy) continue;
      seen.add(mat);
      if (!isDeferrable(mat)) continue;
      mat.lights = false;
      mat.fog = false;
      deferredMaterials.add(mat);
      deferred++;
    }
  });
  return { deferred, forward: seen.size - deferred };
}

/** The pass that lights the G-buffer, with the scene's own lights, shadows, environment and fog */
function createLightingPass(scene, camera, scenePass) {
  const surface = scenePass.getTextureNode('surface');
  const packed = scenePass.getTextureNode('packed');
  const lit = scenePass.getTextureNode('output');
  const coverage = packed.a;
  // The resolved targets of a partly covered pixel (a silhouette against the sky) hold the surface scaled by its coverage
  const covered = (node) => node.div(max(coverage, 0.001));
  const viewPosition = getViewPosition(screenUV, scenePass.getTextureNode('depth').r, cameraProjectionMatrixInverse).toVar();

  const material = new THREE.MeshStandardNodeMaterial({ depthTest: false, depthWrite: false });
  material.name = 'DeferredLighting';
  material.vertexNode = vec4(positionGeometry.xy, 0, 1);
  material.colorNode = covered(surface.rgb);
  material.normalNode = normalize(scenePass.getTextureNode('normal').rgb);
  material.roughnessNode = covered(packed.r);
  material.metalnessNode = covered(packed.g);
  material.aoNode = covered(packed.b); // the material's own, with GTAO
  material.emissiveNode = lit.rgb;
  material.outputNode = vec4(mix(lit.rgb, output.rgb, coverage), 1);
  material.contextNode = overrideNodes([
    [positionView, viewPosition],
    [positionViewDirection, normalize(viewPosition.negate())],
    [positionWorld, cameraWorldMatrix.mul(vec4(viewPosition, 1)).xyz],
    [normalViewGeometry, vec3(0, 0, 1)] // the roughness in the G-buffer includes the geometry's already
  ]);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, -1, 0, 1, 2, 1], 2));
  const triangle = new THREE.Mesh(geometry, material);
  triangle.frustumCulled = false;
  triangle.receiveShadow = true;
  triangle.layers.set(LIGHTING_LAYER);
  scene.add(triangle);

  const lightingPass = pass(scene, camera, { samples: 0 });
  const layers = new THREE.Layers();
  layers.set(LIGHTING_LAYER);
  lightingPass.setLayers(layers);
  scenePass.setLayers(new THREE.Layers()); // the default layer, whatever the camera shows when the scene pass renders
  // The G-buffer renders before the lighting pass, not nested in it
  const updateBefore = lightingPass.updateBefore;
  lightingPass.updateBefore = function (frame) {
    frame.updateBeforeNode(scenePass);
    updateBefore.call(this, frame);
  };
  return { lightingPass, async compile(renderer) {
    const mask = camera.layers.mask;
    camera.layers.mask = layers.mask;
    // Compiling the material updates the passes it reads: a nested render of the scene, which would build shaders of its own
    scenePass.updateBefore = () => {};
    await lightingPass.compileAsync(renderer);
    delete scenePass.updateBefore;
    camera.layers.mask = mask;
  } };
}

export { createGBufferMRT, deferMaterials, createLightingPass };
