import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, pass, mrt, output, float, int, ivec2, vec2, vec3, vec4, normalize, normalView, normalViewGeometry, metalness, roughness, emissive,
  diffuseColor, ambientOcclusion, positionView, positionWorld, positionViewDirection, positionGeometry, cameraNear, cameraFar,
  cameraProjectionMatrixInverse, cameraWorldMatrix, screenUV, screenCoordinate, textureSize, getViewPosition, overrideNodes, context,
  velocity, velocityViewZ, texture, rtt, packNormalToOctahedral, unpackOctahedralToNormal, depthToViewZ, isBackgroundDepth, isDepthInFront, max, min, sqrt
} from 'three/tsl';
import { PRE_PASS_LAYER } from './scene-culling.js';

// Deferred lighting. Four steps:
//   1. The G-buffer pass, with MSAA, takes the pre-pass's place: every opaque surface writes its normal & velocity for GTAO and
//      SSR, and the standard materials also their albedo, roughness, metalness, occlusion and emission.
//   2. GTAO and SSR read it (main.js).
//   3. The lighting pass lights it with one full-screen triangle, so that every light, shadow, environment and fog term is
//      compiled once, not once per material.
//   4. The scene pass starts from that picture and draws the rest over it with MSAA, on the G-buffer's own depth: physical
//      materials (the asphalt), those with their own lighting model (the trees), unlit and transparent ones, and the sky.

const LIGHTING_LAYER = 5; // (4 is the pre-pass's)
const FORWARD_LAYER = 6; // what the scene pass still draws. Deferred meshes keep layer 0, which the shadow maps see.
const DEFERRED_LAYER = 7;
const EDGE_DEPTH_TOLERANCE = 0.03;
const standardLightingModel = THREE.MeshStandardNodeMaterial.prototype.setupLightingModel;
const deferredMaterials = new WeakSet();

const materialsOf = (o) => (Array.isArray(o.material) ? o.material : [o.material]);

function layersOf(...channels) {
  const layers = new THREE.Layers();
  layers.disableAll();
  for (const channel of channels) layers.enable(channel);
  return layers;
}

function isDeferrable(mat) {
  return mat.isMeshStandardNodeMaterial === true && mat.isMeshPhysicalNodeMaterial !== true && !mat.transparent && mat.depthWrite &&
    !mat.mrtNode && !mat.outputNode && !mat.fragmentNode && mat.setupLightingModel === standardLightingModel;
}

/** Moves the materials that can be under deferred lighting, and gives every object the layer of the pass that draws its colour */
function deferMaterials(scene) {
  const meshes = [];
  const forward = new Set();
  scene.traverse((o) => {
    if (o.isLight) for (const layer of [LIGHTING_LAYER, FORWARD_LAYER]) o.layers.enable(layer);
    if (o.material && !o.userData.shadowProxy) meshes.push(o);
  });
  // A mesh is drawn by one of the passes, with all of its materials
  for (let size = -1; size !== forward.size;) {
    size = forward.size;
    for (const mesh of meshes) {
      const mats = materialsOf(mesh);
      if (!mats.every((mat) => isDeferrable(mat) && !forward.has(mat))) for (const mat of mats) forward.add(mat);
    }
  }
  for (const mesh of meshes) {
    const mats = materialsOf(mesh);
    if (forward.has(mats[0])) {
      mesh.layers.enable(FORWARD_LAYER);
      continue;
    }
    mesh.layers.enable(DEFERRED_LAYER);
    for (const mat of mats) {
      mat.lights = false;
      mat.fog = false;
      deferredMaterials.add(mat);
    }
  }
}

/**
 * What the G-buffer pass writes, 30 bytes per sample (of the 32 that WebGPU guarantees). MSAA resolves average it, so what
 * the lighting reads is scaled by how much of the pixel deferred surfaces cover. Targets but the first clear to (0, 0, 0, 1).
 */
function createGBufferMRT() {
  const forMaterial = (deferred, forward) => Fn((builder) => {
    const mat = builder.material;
    return deferredMaterials.has(mat) ? deferred : (typeof forward === 'function' ? forward(mat) : forward);
  })();
  return mrt({
    // Emission. Its alpha is the coverage of the materials with alphaToCoverage.
    output: forMaterial(vec4(emissive, diffuseColor.a), (mat) => vec4(0, 0, 0, mat.alphaToCoverage ? diffuseColor.a : 1)),
    normal: packNormalToOctahedral(normalView),
    velocity: vec4(velocity, velocityViewZ, forMaterial(ambientOcclusion, float(1))),
    surface: forMaterial(vec4(sqrt(diffuseColor.rgb), 0), vec4(0, 0, 0, 1)), // 1 where there is nothing to light
    gloss: vec2(roughness.oneMinus(), metalness) // also of forward materials: SSR only traces what has metalness
  });
}

/** Draws on the depth buffer of another pass, multisampled or not */
class SharedDepthPassNode extends THREE.PassNode {
  constructor(scene, camera, depthPass) {
    super(THREE.PassNode.COLOR, scene, camera);
    this.depthPass = depthPass;
    this.autoClearDepth = false;
  }

  updateBefore(frame) {
    this.renderTarget.depthTexture = this.depthPass.renderTarget.depthTexture; // it swaps with the previous frame's
    super.updateBefore(frame);
  }

  /** An empty render. The renderer clears the depth of a new render target once, also a shared one: this gets it done. */
  clearDepth(frame) {
    this.autoClearDepth = true;
    this.opaque = this.transparent = false;
    this.updateBefore(frame);
    this.autoClearDepth = false;
    this.opaque = this.transparent = true;
  }
}

/** Renders twice at a new size, so that the previous frame's depth, which SSR reads, has it too */
class GBufferPassNode extends THREE.PassNode {
  constructor(scene, camera) {
    super(THREE.PassNode.COLOR, scene, camera);
    this.scenePass = new SharedDepthPassNode(scene, camera, this);
  }

  updateBefore(frame) {
    const { width, height } = this.renderTarget;
    super.updateBefore(frame);
    if (this.renderTarget.width === width && this.renderTarget.height === height) return;
    this.scenePass.clearDepth(frame);
    super.updateBefore(frame);
  }
}

function fullScreenTriangle(material, layer) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, -1, 0, 1, 2, 1], 2));
  material.vertexNode = vec4(positionGeometry.xy, 0, 1);
  const triangle = new THREE.Mesh(geometry, material);
  triangle.frustumCulled = false;
  triangle.renderOrder = -Infinity;
  triangle.layers.set(layer);
  return triangle;
}

/** The passes that replace the pre-pass and the scene pass */
function createDeferredPasses(scene, camera, samples, resolutionScale) {
  deferMaterials(scene);

  const gBuffer = new GBufferPassNode(scene, camera);
  gBuffer.name = 'G-Buffer';
  gBuffer.transparent = false;
  gBuffer.lighting = new THREE.Lighting();
  gBuffer.lighting.enabled = false;
  gBuffer.setResolutionScale(resolutionScale);
  gBuffer.setLayers(layersOf(PRE_PASS_LAYER, DEFERRED_LAYER));
  gBuffer.setMRT(createGBufferMRT());
  // What the scene pass draws again has to land on the very same depth
  gBuffer.contextNode = context({ invariant: true });
  gBuffer.renderTarget.storeMultisampledColorBuffer = false;
  const normalTexture = gBuffer.getTexture('normal');
  normalTexture.format = THREE.RGFormat;
  normalTexture.minFilter = normalTexture.magFilter = THREE.NearestFilter; // octahedral normals can't be filtered across their folds
  gBuffer.getTexture('surface').type = THREE.UnsignedByteType;
  const gloss = gBuffer.getTexture('gloss');
  gloss.type = THREE.UnsignedByteType;
  gloss.format = THREE.RGFormat;

  const depthNode = gBuffer.getTextureNode('depth');
  const viewZ = (depth) => depthToViewZ(depth, cameraNear, cameraFar, camera);
  // load()'s level is the sample of a multisampled texture
  const depthAt = (coord, sampleIndex = 0) => depthNode.load(coord).level(int(sampleIndex)).r;

  // Whether the samples of a pixel lie on more than one surface: further apart in depth than its slope, taken from the
  // flatter side so that it doesn't cross silhouettes
  const crossesEdge = Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const depth = depthAt(coord).toConst();
    const z = viewZ(depth).toConst();
    const flatter = (a, b) => a.abs().lessThan(b.abs()).select(a, b);
    const slope = (x, y) => flatter(viewZ(depthAt(coord.add(ivec2(x, y)))).sub(z), z.sub(viewZ(depthAt(coord.sub(ivec2(x, y))))));
    const tolerance = slope(1, 0).abs().add(slope(0, 1).abs()).mul(1.5).add(z.abs().mul(0.002)).toConst();
    const spread = float(0).toVar();
    for (let i = 1; i < samples; i++) spread.assign(max(spread, viewZ(depthAt(coord, i)).sub(z).abs()));
    return isBackgroundDepth(depth).or(spread.greaterThan(tolerance));
  });
  // Of a silhouette, the lighting takes the position of the surface in front
  const nearestDepth = Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const nearest = depthAt(coord).toVar();
    for (let i = 1; i < samples; i++) {
      const depth = depthAt(coord, i).toConst();
      nearest.assign(isDepthInFront(depth, nearest).select(depth, nearest));
    }
    return nearest;
  });

  // The lighting pass, with the scene's own lights, shadows, environment and fog
  const surface = gBuffer.getTextureNode('surface');
  const velocityNode = gBuffer.getTextureNode('velocity');
  const coverage = surface.a.oneMinus();
  const covered = (node) => node.div(max(coverage, 0.001));
  const viewPosition = getViewPosition(screenUV, nearestDepth(), cameraProjectionMatrixInverse).toVar();

  const material = new THREE.MeshStandardNodeMaterial({ depthTest: false, depthWrite: false });
  material.name = 'DeferredLighting';
  material.maskNode = coverage.greaterThan(0.001);
  material.colorNode = covered(surface.rgb).pow2();
  material.normalNode = unpackOctahedralToNormal(gBuffer.getTextureNode('normal').rg);
  material.roughnessNode = gBuffer.getTextureNode('gloss').r.oneMinus();
  material.metalnessNode = gBuffer.getTextureNode('gloss').g;
  material.aoNode = covered(velocityNode.a.sub(surface.a)).clamp();
  material.emissiveNode = covered(gBuffer.getTextureNode('output').rgb);
  // Alpha tells the scene pass which pixels hold the light of a single surface
  material.outputNode = vec4(output.rgb, samples > 1 ? coverage.greaterThan(0.999).and(crossesEdge().not()).select(1, 0) : 1);
  material.contextNode = overrideNodes([
    [positionView, viewPosition],
    [positionViewDirection, normalize(viewPosition.negate())],
    [positionWorld, cameraWorldMatrix.mul(vec4(viewPosition, 1)).xyz],
    [normalViewGeometry, vec3(0, 0, 1)] // the roughness in the G-buffer includes the geometry's already
  ]);
  const triangle = fullScreenTriangle(material, LIGHTING_LAYER);
  triangle.receiveShadow = true;
  scene.add(triangle);

  const lightingPass = pass(scene, camera, { samples: 0, depthBuffer: false });
  lightingPass.name = 'Deferred Lighting';
  lightingPass.setResolutionScale(resolutionScale);
  lightingPass.setLayers(layersOf(LIGHTING_LAYER));

  // A pixel on a silhouette was lit as the average of its surfaces, which is wrong where the light on them differs a lot. So
  // each of its samples takes the light of the neighbour whose surface, extended to this pixel, comes closest to it in depth
  // (which is linear on screen along a plane). Not in the scene pass, which can't read the depth that it draws on.
  const lit = lightingPass.getTextureNode('output');
  const resolved = rtt(Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const own = lit.load(coord).toConst();
    const color = own.rgb.toVar();
    If(own.a.lessThan(0.5), () => {
      const last = ivec2(textureSize(lit)).sub(1).toConst();
      const sum = vec4(0).toVar();
      Loop(Math.max(samples, 1), ({ i }) => {
        const depth = depthAt(coord, i).toConst();
        If(isBackgroundDepth(depth).not(), () => {
          const closest = depth.abs().mul(EDGE_DEPTH_TOLERANCE).toVar();
          const light = own.rgb.toVar();
          Loop({ start: int(0), end: int(9), name: 'n' }, ({ n }) => {
            const offset = ivec2(n.mod(3).sub(1), n.div(3).sub(1)).toConst();
            const neighbor = lit.load(coord.add(offset).clamp(ivec2(0), last)).toConst();
            If(neighbor.a.greaterThan(0.5), () => {
              const near = depthAt(coord.add(offset).clamp(ivec2(0), last)).toConst();
              const far = depthAt(coord.add(offset.mul(2)).clamp(ivec2(0), last)).toConst();
              const distance = min(depth.sub(near).abs(), depth.sub(near.mul(2).sub(far)).abs()).toConst();
              If(distance.lessThan(closest), () => {
                closest.assign(distance);
                light.assign(neighbor.rgb);
              });
            });
          });
          sum.addAssign(vec4(light, 1));
        });
      });
      color.assign(sum.rgb.div(max(sum.a, 1)));
    });
    return vec4(color, 1);
  })(), null, null, { depthBuffer: false, resolutionScale });

  // The scene pass starts from that picture. Not its RTT node: every material would set that up again (see main.js).
  const background = new THREE.NodeMaterial();
  background.name = 'DeferredBackground';
  background.lights = false;
  background.fog = false;
  background.depthTest = background.depthWrite = false;
  background.fragmentNode = texture(resolved.value).load(ivec2(screenCoordinate.xy));
  scene.add(fullScreenTriangle(background, FORWARD_LAYER));

  const { scenePass } = gBuffer;
  scenePass.setLayers(layersOf(FORWARD_LAYER));

  return { gBuffer, lightingPass, resolved, scenePass, async compile(compilePass) {
    const mask = camera.layers.mask;
    const passes = [gBuffer, lightingPass, scenePass];
    // Compiling the lighting updates the pass it reads: a nested render of the scene, which would build shaders of its own
    gBuffer.updateBefore = () => {};
    for (const p of passes) {
      camera.layers.mask = p.getLayers().mask;
      await compilePass(p, (o) => !o.layers.test(camera.layers));
    }
    delete gBuffer.updateBefore;
    camera.layers.mask = mask;
  } };
}

export { createDeferredPasses };
