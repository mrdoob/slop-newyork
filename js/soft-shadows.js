import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, float, ivec2, vec2, vec3, uniform, texture, normalWorld, screenCoordinate, interleavedGradientNoise, vogelDiskSample,
  min, max, renderGroup
} from 'three/tsl';
import { SunShadowNode } from 'three/addons/lights/SunShadowNode.js';

// The sun is a disc, not a point: a shadow is crisp next to what casts it and blurs with the distance to it, so that of a
// lamp post stays sharp at its foot while that of a tower blocks away has a soft edge. The shadow map is searched around
// each pixel for what is in the way first, and then filtered as wide as its distance calls for. Pixels deep in
// the shade are done after the search, and those with nothing in the way take the fewest samples.

const SOFTNESS = 0.009; // m of blur, to either side, for each m to the caster. Twice that of the sun's disc in clear air.
const MAX_RADIUS = 1.2; // m
const SEARCH = 8, FILTER = 14; // samples
const TILE_MARGIN = 2; // texels

const cascadeScale = (shadow, i) => uniform(new THREE.Vector3()).setGroup(renderGroup).onRenderUpdate((_, self) => {
  // How far a metre is in the shadow map, across it (as a share of it) and in its depth
  const e = shadow.getMatrix(i).elements;
  return self.value.set(Math.hypot(e[0], e[4], e[8]), Math.hypot(e[1], e[5], e[9]), Math.hypot(e[2], e[6], e[10]));
});
const cascadeDirection = (shadow, i, row) => uniform(new THREE.Vector3()).setGroup(renderGroup).onRenderUpdate((_, self) => {
  const e = shadow.getMatrix(i).elements;
  return self.value.set(e[row], e[row + 4], e[row + 8]).normalize();
});

class SoftSunShadowNode extends SunShadowNode {
  static get type() {
    return 'SoftSunShadowNode';
  }

  _setupCascades(builder, filterFn) {
    this._next = this.shadow.getViewportCount() - 1; // they are set up from the last to the first
    return super._setupCascades(builder, filterFn);
  }

  setupShadowFilter(builder, { depthTexture, shadowCoord }) {
    const { shadow, _atlasSize: atlas } = this;
    const cascade = this._next--;
    const count = shadow.getViewportCount();
    const reversed = builder.renderer.reversedDepthBuffer;
    const scale = cascadeScale(shadow, cascade);
    const [right, up, forward] = [0, 1, 2].map((row) => cascadeDirection(shadow, cascade, row));
    const low = vec2(cascade / count + TILE_MARGIN / atlas.x, TILE_MARGIN / atlas.y);
    const high = vec2((cascade + 1) / count - TILE_MARGIN / atlas.x, 1 - TILE_MARGIN / atlas.y);

    return Fn(() => {
      const coord = vec3(shadowCoord).toConst();
      const turn = interleavedGradientNoise(screenCoordinate.xy).mul(Math.PI * 2).toConst();
      // The surface goes up or down in the shadow map away from the pixel, steeply under a low sun
      const facing = normalWorld.dot(forward).toConst();
      const slope = vec2(normalWorld.dot(right), normalWorld.dot(up)).negate().div(facing.abs().max(0.08).mul(facing.lessThan(0).select(-1, 1))).toConst();
      const at = (offset) => coord.xy.add(offset.mul(scale.xy)).clamp(low, high);
      const surfaceAt = (offset) => coord.z.add(offset.dot(slope).mul(scale.z));
      const towardsSun = reversed ? 1 : -1;
      const compare = (offset, bias) => texture(depthTexture, at(offset)).compare(surfaceAt(offset).add(bias.mul(scale.z).mul(towardsSun)));

      const blockers = vec2(0).toVar(); // the sum of their distances, and their number
      Loop(SEARCH, ({ i }) => {
        const offset = vogelDiskSample(i, SEARCH, turn).mul(MAX_RADIUS).toConst();
        const depth = texture(depthTexture).load(ivec2(at(offset).mul(vec2(atlas.x, atlas.y)))).r;
        const distance = depth.sub(surfaceAt(offset)).mul(towardsSun).div(scale.z).toConst();
        // Not the surface itself, which bumps make seem steeper or flatter than it is
        If(distance.greaterThan(offset.length().mul(slope.length().mul(0.4).add(0.3)).add(0.1)), () => {
          blockers.addAssign(vec2(distance, 1));
        });
      });
      const distance = blockers.x.div(max(blockers.y, 1)).toConst();
      const texel = float(1).div(scale.x.mul(atlas.x)).toConst(); // m
      const radius = min(distance.mul(SOFTNESS), MAX_RADIUS).max(texel).toConst();
      const bias = min(distance.mul(0.15), radius.sub(texel).mul(slope.length().mul(0.5).add(0.5))).toConst();
      const result = float(0).toVar();
      If(blockers.y.lessThan(SEARCH).or(radius.lessThan(MAX_RADIUS * 0.4)), () => {
        const samples = 5;
        If(radius.lessThan(texel.mul(2.5)), () => {
          for (let i = 0; i < samples; i++) result.addAssign(compare(vogelDiskSample(i, samples, turn).mul(radius), bias).div(samples));
        }).Else(() => {
          for (let i = 0; i < FILTER; i++) result.addAssign(compare(vogelDiskSample(i, FILTER, turn).mul(radius), bias).div(FILTER));
        });
      });
      const inside = coord.x.greaterThanEqual(0).and(coord.x.lessThanEqual(1)).and(coord.y.greaterThanEqual(0))
        .and(coord.y.lessThanEqual(1)).and(coord.z.lessThanEqual(1));
      return inside.select(result, 1);
    })();
  }
}

export { SoftSunShadowNode };
