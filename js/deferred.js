import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, pass, mrt, output, float, int, ivec2, vec2, vec3, vec4, normalize, normalView, normalViewGeometry, metalness, roughness, emissive,
  diffuseColor, ambientOcclusion, positionView, positionWorld, positionViewDirection, positionGeometry,
  cameraProjectionMatrixInverse, cameraWorldMatrix, screenUV, screenCoordinate, textureSize, getViewPosition, overrideNodes, context,
  velocity, velocityViewZ, texture, rtt, packNormalToOctahedral, unpackOctahedralToNormal, isBackgroundDepth, max, min, clamp, sqrt, array, mat4
} from 'three/tsl';
import { G_BUFFER_LAYER, FORWARD_LAYER, DEFERRED_LAYER } from './scene-culling.js';

// Deferred lighting: every light, shadow, environment and fog term is compiled once, not once per material.
//   1. The G-buffer pass, with MSAA, draws every opaque surface within reach of GTAO and SSR for its normal & velocity, and all
//      of the standard materials, which also write their albedo, roughness, metalness, occlusion and emission.
//   2. GTAO and SSR read it (rendering.js).
//   3. The lighting pass lights it with one full-screen triangle.
//      Where a pixel holds several surfaces, the MSAA resolve has averaged them. Those that the pixels around it hold too are
//      subtracted again before it is lit, and it then gets the average of their light instead.
//   4. The scene pass starts from that picture and draws the rest over it with MSAA, on the G-buffer's own depth: physical
//      materials (the asphalt), those with their own lighting model (the trees), unlit and transparent ones, and the sky.

const LIGHTING_LAYER = 7; // (scene-culling.js has the others)
const EDGE_OFFSETS = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
const SKY = EDGE_OFFSETS.length;
const SAMPLE_POSITIONS = [[0.375, 0.125], [0.875, 0.375], [0.125, 0.625], [0.625, 0.875]]; // which WebGPU sets for its 4 samples
const ROUND_DEPTH_TOLERANCE = 0.01;
const ROUND_NORMAL_TOLERANCE = 0.35; // cosine
const CREASE_VARIANCE = 0.02; // of the encoded normals in a pixel: from about 25 degrees between two surfaces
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
    if (o.material && !o.userData.shadowProxy && !o.userData.occlusionQuery) meshes.push(o);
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
 * What the G-buffer pass writes, 32 bytes per sample with padding (all that WebGPU guarantees). MSAA resolves average it, so what
 * the lighting reads is scaled by how much of the pixel deferred surfaces cover. Targets but the first clear to (0, 0, 0, 1).
 */
function createGBufferMRT() {
  const forMaterial = (deferred, forward) => Fn((builder) => {
    const mat = builder.material;
    return deferredMaterials.has(mat) ? deferred : (typeof forward === 'function' ? forward(mat) : forward);
  })();
  const encodedNormal = packNormalToOctahedral(normalView);
  return mrt({
    // Emission. Its alpha is the coverage of the materials with alphaToCoverage.
    output: forMaterial(vec4(emissive, diffuseColor.a), (mat) => vec4(0, 0, 0, mat.alphaToCoverage ? diffuseColor.a : 1)),
    normal: encodedNormal,
    velocity: vec4(velocity, velocityViewZ, forMaterial(ambientOcclusion, float(1))),
    surface: forMaterial(vec4(sqrt(diffuseColor.rgb), 0), vec4(0, 0, 0, 1)), // 1 where there is nothing to light
    // Also of forward materials: SSR only traces what has metalness, so the little that damp asphalt has must not round to 0
    gloss: vec2(roughness.oneMinus(), metalness.greaterThan(0).select(max(metalness, 1 / 255), 0)),
    normalSquared: vec4(encodedNormal.dot(encodedNormal).div(2)) // its resolve minus that of the normal, squared, is their variance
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

/** Everything up to the lit scene. GTAO and SSR go in as the context of the lighting and scene passes (rendering.js). */
function createDeferredPasses(scene, camera, samples, resolutionScale) {
  deferMaterials(scene);

  const gBuffer = new GBufferPassNode(scene, camera);
  gBuffer.name = 'G-Buffer';
  gBuffer.transparent = false;
  gBuffer.lighting = new THREE.Lighting();
  gBuffer.lighting.enabled = false;
  gBuffer.setResolutionScale(resolutionScale);
  gBuffer.setLayers(layersOf(G_BUFFER_LAYER, DEFERRED_LAYER));
  gBuffer.setMRT(createGBufferMRT());
  // What the scene pass draws again has to land on the very same depth
  gBuffer.contextNode = context({ invariant: true });
  // The multisampled colour only needs resolving, never storing: discarding it spares the GPU writing it to memory every frame
  // (transient, memoryless attachments where the browser supports them). The depth is read by the later passes & next frame.
  gBuffer.renderTarget.storeMultisampledColorBuffer = false;
  const normalTexture = gBuffer.getTexture('normal');
  normalTexture.format = THREE.RGFormat;
  normalTexture.minFilter = normalTexture.magFilter = THREE.NearestFilter; // octahedral normals can't be filtered across their folds
  gBuffer.getTexture('surface').type = THREE.UnsignedByteType;
  const gloss = gBuffer.getTexture('gloss');
  gloss.type = THREE.UnsignedByteType;
  gloss.format = THREE.RGFormat;
  const normalSquared = gBuffer.getTexture('normalSquared');
  normalSquared.type = THREE.UnsignedByteType;
  normalSquared.format = THREE.RedFormat;

  const depthNode = gBuffer.getTextureNode('depth');
  // Depth is compared as it is stored: reversed (main.js), so that it is linear on screen along a plane, and a difference of
  // 1% in it is one of 1% in distance
  // load()'s level is the sample of a multisampled texture
  const depthAt = (coord, sampleIndex = 0) => depthNode.load(coord).level(int(sampleIndex)).r;
  const depthsAt = (coord) => vec4(...SAMPLE_POSITIONS.map((_, i) => depthAt(coord, i))).toConst();
  const surface = gBuffer.getTextureNode('surface');

  // 1 where the samples of a pixel lie on more than one surface: if only some are lit here, if their normals differ, as at
  // the corner of a curb or a building, or if they are further apart in depth than its slope, taken from the flatter side so
  // that it doesn't cross silhouettes
  const edges = samples > 1 ? rtt(Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const depth = depthAt(coord).toConst();
    const flatter = (a, b) => a.abs().lessThan(b.abs()).select(a, b);
    const slope = (x, y) => flatter(depthAt(coord.add(ivec2(x, y))).sub(depth), depth.sub(depthAt(coord.sub(ivec2(x, y)))));
    const tolerance = slope(1, 0).abs().add(slope(0, 1).abs()).mul(1.5).add(depth.abs().mul(0.002)).toConst();
    const spread = float(0).toVar();
    for (let i = 1; i < samples; i++) spread.assign(max(spread, depthAt(coord, i).sub(depth).abs()));
    const normal = gBuffer.getTextureNode('normal').load(coord).rg.toConst();
    const variance = gBuffer.getTextureNode('normalSquared').load(coord).r.mul(2).sub(normal.dot(normal));
    const forward = surface.load(coord).a.toConst();
    return isBackgroundDepth(depth).or(spread.greaterThan(tolerance)).or(variance.greaterThan(CREASE_VARIANCE))
      .or(forward.greaterThan(0.001).and(forward.lessThan(0.999))).select(1, 0);
  })(), null, null, { depthBuffer: false, resolutionScale, type: THREE.UnsignedByteType, format: THREE.RedFormat }) : null;

  // Which of the pixels around an edge pixel holds the surface of each of its samples: the one whose plane, extended, comes
  // closest to it in depth. An index in EDGE_OFFSETS, SKY, or -1 if none fits.
  const edgeTexture = edges && texture(edges.value);
  const offsetAt = (index) => array(EDGE_OFFSETS.map(([x, y]) => ivec2(x, y))).element(index);
  const forNeighbors = (coord, callback) => {
    const last = ivec2(textureSize(edgeTexture)).sub(1).toConst();
    Loop(EDGE_OFFSETS.length, ({ i }) => {
      const offset = offsetAt(i).toConst();
      const at = coord.add(offset).toConst();
      const inside = at.x.greaterThanEqual(0).and(at.y.greaterThanEqual(0)).and(at.x.lessThanEqual(last.x)).and(at.y.lessThanEqual(last.y));
      If(inside.and(edgeTexture.load(at).r.lessThan(0.5)), () => callback(at, offset, i));
    });
  };
  const matchSamples = (coord, depths) => {
    const closest = vec4(1e9).toVar();
    const matches = SAMPLE_POSITIONS.map((_, k) => isBackgroundDepth(depths.element(k)).select(int(SKY), int(-1)).toVar());
    forNeighbors(coord, (at, offset, i) => {
      const plane = depthsAt(at);
      // Extended by the slope between its first 3 samples, or by that to the next pixel, whichever fits better: the first also
      // works for narrow surfaces, the second doesn't depend on where the GPU takes the samples
      const a = plane.y.sub(plane.x).toConst();
      const b = plane.z.sub(plane.x).toConst();
      const slope = vec2(a.mul(1.6).sub(b.mul(0.8)), a.mul(0.8).add(b.mul(1.6))).toConst();
      // Room for curved surfaces, but not for the wall behind a rail. The first of those that fit about as well is the nearest.
      const scale = plane.x.abs().toConst();
      const tolerance = min(slope.x.abs().add(slope.y.abs()).mul(0.1), scale.mul(3e-3)).add(scale.mul(3e-4)).toConst();
      const extended = plane.sub(slope.dot(vec2(offset)));
      const extendedByNext = plane.mul(2).sub(depthsAt(at.add(offset)));
      const distance = max(min(depths.sub(extended).abs(), depths.sub(extendedByNext).abs()), scale.mul(1e-5)).toConst();
      matches.forEach((match, k) => If(match.notEqual(SKY).and(distance.element(k).lessThan(min(closest.element(k), tolerance))), () => {
        closest.element(k).assign(distance.element(k));
        match.assign(i);
      }));
    });
    return matches;
  };

  // The G-buffer at a pixel. At an edge, where it holds the average of several surfaces, those that the pixels around it hold
  // are subtracted, which leaves the surface that only this pixel has, if any: a thin rail or the side of a curb.
  const readGBuffer = (coord) => mat4(
    vec4(gBuffer.getTextureNode('normal').load(coord).rg, gBuffer.getTextureNode('gloss').load(coord).rg),
    surface.load(coord),
    vec4(gBuffer.getTextureNode('output').load(coord).rgb, gBuffer.getTextureNode('velocity').load(coord).a),
    vec4(0)
  );
  const separated = Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const data = readGBuffer(coord).toVar();
    if (samples <= 1) {
      data.element(3).assign(vec4(depthAt(coord), 1, 0, 0));
      return data;
    }
    const depths = depthsAt(coord);
    data.element(3).assign(vec4(depths.dot(vec4(0.25)), 1, 0, 0)); // the samples average to the centre
    If(edgeTexture.load(coord).r.greaterThan(0.5), () => {
      const sum = data.mul(samples).toVar();
      const rest = vec2(0).toVar(); // the depth and number of the samples left
      matchSamples(coord, depths).forEach((match, k) => {
        If(match.equal(-1), () => {
          rest.addAssign(vec2(depths.element(k), 1));
        }).ElseIf(match.equal(SKY), () => {
          sum.subAssign(mat4(vec4(0), vec4(0, 0, 0, 1), vec4(0, 0, 0, 1), vec4(0))); // what the G-buffer clears to
        }).Else(() => {
          sum.subAssign(readGBuffer(coord.add(offsetAt(match))));
        });
      });
      const count = max(rest.y, 1).toConst();
      data.element(0).assign(clamp(sum.element(0).div(count), vec4(-1, -1, 0, 0), vec4(1)));
      data.element(1).assign(clamp(sum.element(1).div(count), vec4(0), vec4(1)));
      data.element(2).assign(max(sum.element(2).div(count), vec4(0)));
      const depth = rest.x.div(count).toConst();
      data.element(3).assign(vec4(depth, rest.y, 0, 0));
      // The subtraction amplifies differences within the other surfaces. Where what is left turns out to be the outline of a
      // round surface, such as a pole, the pixel next to it on that surface is a better guess.
      const normal = unpackOctahedralToNormal(data.element(0).xy).toConst();
      const closest = depth.abs().mul(ROUND_DEPTH_TOLERANCE).toVar();
      const lightable = (values) => values.element(1).a.lessThan(0.5);
      If(rest.y.greaterThan(0.5).and(lightable(data)), () => forNeighbors(coord, (at) => {
        const distance = depthAt(at).sub(depth).abs().toConst();
        If(distance.lessThan(closest), () => {
          const neighbor = readGBuffer(at).toConst();
          If(unpackOctahedralToNormal(neighbor.element(0).xy).dot(normal).greaterThan(ROUND_NORMAL_TOLERANCE).and(lightable(neighbor)), () => {
            closest.assign(distance);
            for (let i = 0; i < 3; i++) data.element(i).assign(neighbor.element(i));
          });
        });
      }));
    });
    return data;
  })().toVar();

  // The lighting pass, with the scene's own lights, shadows, environment and fog
  const [normalGloss, albedo, emissionOcclusion, rest] = [0, 1, 2, 3].map((column) => separated.element(column));
  const coverage = albedo.a.oneMinus();
  const covered = (node) => node.div(max(coverage, 0.001));
  const viewPosition = getViewPosition(screenUV, rest.x, cameraProjectionMatrixInverse).toVar();

  const material = new THREE.MeshStandardNodeMaterial({ depthTest: false, depthWrite: false });
  material.name = 'DeferredLighting';
  material.maskNode = rest.y.greaterThan(0.5).and(coverage.greaterThan(samples > 1 ? 0.5 : 0.001));
  material.colorNode = covered(albedo.rgb).clamp().pow2();
  material.normalNode = unpackOctahedralToNormal(normalGloss.xy);
  material.roughnessNode = normalGloss.z.oneMinus();
  material.metalnessNode = normalGloss.w;
  material.aoNode = covered(emissionOcclusion.a.sub(albedo.a)).clamp();
  material.emissiveNode = covered(emissionOcclusion.rgb);
  material.outputNode = vec4(output.rgb, 1); // tells which pixels are lit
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

  // Then an edge pixel gets the average light of its samples, each from the pixel that holds its surface. Not in the scene
  // pass, which can't read the depth that it draws on.
  const lit = lightingPass.getTextureNode('output');
  const litScene = rtt(Fn(() => {
    const coord = ivec2(screenCoordinate.xy).toConst();
    const own = lit.load(coord).toConst();
    const color = own.rgb.toVar();
    if (samples > 1) If(edgeTexture.load(coord).r.greaterThan(0.5), () => {
      const sum = vec4(0).toVar(); // the scene pass covers the samples that aren't lit
      for (const match of matchSamples(coord, depthsAt(coord))) {
        If(match.equal(-1), () => {
          sum.addAssign(vec4(own.rgb, 1).mul(own.a));
        }).ElseIf(match.notEqual(SKY), () => {
          const light = lit.load(coord.add(offsetAt(match))).toConst();
          sum.addAssign(vec4(light.rgb, 1).mul(light.a));
        });
      }
      color.assign(sum.rgb.div(max(sum.a, 1)));
    });
    return vec4(color, 1);
  })(), null, null, { depthBuffer: false, resolutionScale });

  // The scene pass starts from that picture. Not its RTT node: every material would set that up again (see rendering.js).
  const background = new THREE.NodeMaterial();
  background.name = 'DeferredBackground';
  background.lights = false;
  background.fog = false;
  background.depthTest = background.depthWrite = false;
  background.fragmentNode = texture(litScene.value).load(ivec2(screenCoordinate.xy));
  scene.add(fullScreenTriangle(background, FORWARD_LAYER));

  const { scenePass } = gBuffer;
  scenePass.renderTarget.storeMultisampledColorBuffer = false;
  scenePass.setResolutionScale(resolutionScale);
  scenePass.setLayers(layersOf(FORWARD_LAYER));

  return { gBuffer, edges, lightingPass, litScene, scenePass };
}

export { createDeferredPasses };
