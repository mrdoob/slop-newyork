import * as THREE from 'three/webgpu';
import {
  Fn, attribute, float, int, ivec2, vec2, vec3, vec4, uniform, texture, textureSize, positionGeometry, cameraViewMatrix, cameraProjectionMatrix,
  screenSize, varyingProperty, smoothstep, mix, min, max, exp, clamp, atan, cos
} from 'three/tsl';
import { LOW_BEAM, LENS_OFFSET, lampPosition, lowBeam } from './vehicle-lights.js';

// The glare around the lamps of vehicles at night, as an eye or a lens sees it: a halo with faint rays, whose strength is the
// light that reaches the eye. So oncoming headlights flare up as their beam sweeps past, and avenues & highways read as
// streams of white and red lights, long after the lamps themselves have become smaller than a pixel.
// A lamp is a square that always faces the eye and is drawn over everything. Whether something hides the lamp is looked up in
// the last frame's depth, at the lamp, so that the glare fades in and out as a whole.

const MAX_LAMPS = 4096;
const HEAD = 0, RED = 2, AMBER = 3; // kinds of lamps: up to 1 is a headlamp, by its tint
const TAIL_INTENSITY = 8, BRAKE_INTENSITY = 34, TURN_INTENSITY = 30;
const DAZZLE = 0.12; // the light at the eye above which more of it adds less and less
const HALO = 1e-3, MAX_HALO = 0.11; // its strength, and its largest radius in radians
const POINT = 9e4, POINT_MAX = 7; // the lamp itself where it is too small for its own geometry to show
const TOLERANCE = 1; // m that something may be in front of a lamp: its own lens, and how far it moved since the last frame

const _position = new THREE.Vector3();
const _aim = new THREE.Vector3();

class LampGlare {
  constructor(scene) {
    const geometry = new THREE.PlaneGeometry(2, 2);
    const attributeOf = (name) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LAMPS * 4), 4);
      a.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute(name, a);
      return a;
    };
    this.places = attributeOf('lampPlace'); // where it is, and how much of its light it gives
    this.aims = attributeOf('lampAim'); // where it points, and its kind
    this.used = 0;
    this.strength = 0;
    this.lastViewProjection = uniform(new THREE.Matrix4());
    this.lastEye = uniform(new THREE.Vector3());
    this.eye = uniform(new THREE.Vector3());
    this.material = new THREE.NodeMaterial();
    Object.assign(this.material, { name: 'LampGlare', transparent: true, depthTest: false, depthWrite: false, lights: false, fog: false, blending: THREE.AdditiveBlending });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = 'LampGlare';
    this.mesh.count = 1;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2000;
    scene.add(this.mesh);
  }

  /** `gBuffer`: the pass whose depth of the last frame tells what hides a lamp */
  setup(gBuffer) {
    gBuffer.getPreviousTextureNode('depth'); // has the pass keep it
    const depth = texture(gBuffer.getPreviousTexture('depth'));
    // The pass swaps its textures every frame, before this is drawn
    this.mesh.onBeforeRender = () => { depth.value = gBuffer.getPreviousTexture('depth'); };
    const place = attribute('lampPlace', 'vec4'), aim = attribute('lampAim', 'vec4');
    const vGlare = varyingProperty('vec4', 'vGlare'); // color of the halo, and the radius
    const vPoint = varyingProperty('vec4', 'vPoint'); // color of the lamp, and the radius of a pixel
    const vAt = varyingProperty('vec2', 'vAt');

    this.material.vertexNode = Fn(() => {
      const toEye = this.eye.sub(place.xyz).toConst();
      const distance = toEye.length().toConst();
      const towards = toEye.div(distance).toConst();
      const kind = aim.w;
      const isHead = kind.lessThan(1.5).toConst();
      const facing = smoothstep(-0.05, 0.8, towards.dot(aim.xyz)).toConst();
      // A headlamp also glows a little outside of its beam
      const head = lowBeam(towards, aim.xyz, vec3(0, 1, 0)).add(facing.mul(0.002)).mul(LOW_BEAM.intensity);
      const intensity = isHead.select(head, facing).mul(place.w).toConst();
      const color = isHead.select(mix(vec3(1, 0.8, 0.52), vec3(0.88, 0.93, 1), kind), kind.lessThan(2.5).select(vec3(1, 0.05, 0.025), vec3(1, 0.42, 0.04)));

      const last = this.lastEye.sub(place.xyz).toConst();
      const lastDistance = last.length().toConst();
      const clip = this.lastViewProjection.mul(vec4(place.xyz.add(last.mul(min(float(TOLERANCE).div(lastDistance).add(0.01), 0.5))), 1)).toConst();
      const size = vec2(textureSize(depth)).toConst();
      const at = clip.xy.div(clip.w).mul(vec2(0.5, -0.5)).add(0.5).mul(size).toConst();
      const own = clip.z.div(clip.w).toConst();
      let seen = float(0);
      for (const [x, y] of [[0, 0], [2, 1], [-2, -1], [1, -2], [-1, 2]]) {
        const other = depth.load(ivec2(clamp(at.add(vec2(x, y)), vec2(0), size.sub(1)))).level(int(0)).r;
        seen = seen.add(other.lessThanEqual(own).select(0.2, 0)); // the depth is reversed: 1 is near
      }

      const light = intensity.div(distance.mul(distance)).mul(exp(distance.div(-2500))).mul(seen).toConst();
      const felt = light.div(light.div(DAZZLE).add(1)).toConst();
      const pixel = float(2).div(cameraProjectionMatrix.element(1).y.mul(screenSize.y)).toConst(); // in radians
      const radius = clamp(felt.mul(HALO / 0.012).sqrt(), pixel.mul(3), MAX_HALO).toConst();
      vGlare.assign(vec4(color.mul(felt), radius));
      vPoint.assign(vec4(color.mul(min(light.mul(POINT), POINT_MAX)).mul(smoothstep(30, 90, distance)), pixel));
      vAt.assign(positionGeometry.xy);
      const center = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(place.xyz, 1)).toConst();
      const focal = vec2(cameraProjectionMatrix.element(0).x, cameraProjectionMatrix.element(1).y);
      const spread = light.greaterThan(1e-7).select(radius, 0); // lamps that don't show cover nothing
      return vec4(center.xy.add(positionGeometry.xy.mul(spread).mul(focal).mul(center.w)), center.w.mul(0.5), center.w);
    })();

    this.material.fragmentNode = Fn(() => {
      const radius = vGlare.w, pixel = vPoint.w;
      const angle = vAt.length().mul(radius).toConst();
      const falloff = (a) => float(HALO).div(a.mul(a).add(1.6e-5));
      const halo = max(falloff(angle).sub(falloff(radius)), 0);
      const around = atan(vAt.y, vAt.x);
      const rays = cos(around.mul(3).add(0.5)).abs().pow(30).add(cos(around.mul(7).add(1.9)).abs().pow(14).mul(0.35));
      const point = smoothstep(pixel.mul(1.9), pixel.mul(0.5), angle);
      return vec4(vGlare.rgb.mul(halo).mul(rays.mul(0.7).add(0.85)).add(vPoint.rgb.mul(point)), 1);
    })();
  }

  /** The lamps from here to the next flush(). `strength`: how much they shine at this time of day (lampScale). */
  begin(camera, strength) {
    this.used = 0;
    this.strength = strength;
    camera.getWorldPosition(this.eye.value);
  }

  _add(spec, matrix, front, side, strength, kind) {
    if (this.used >= MAX_LAMPS) return;
    lampPosition(spec, front, side, _position, LENS_OFFSET).applyMatrix4(matrix).toArray(this.places.array, this.used * 4);
    this.places.array[this.used * 4 + 3] = strength;
    _aim.set(0, 0, front ? 1 : -1).transformDirection(matrix).toArray(this.aims.array, this.used * 4);
    this.aims.array[this.used++ * 4 + 3] = kind;
  }

  /** The lamps of a vehicle that face the eye. `lamps`: brake, left (+x) & right turn, 0 or 1. */
  add(spec, matrix, [brake, left, right], tint = 0, share = 1) {
    const strength = this.strength * share;
    if (!(strength > 0.001)) return;
    const e = matrix.elements, { x, y, z } = this.eye.value;
    const ahead = (x - e[12]) * e[8] + (y - e[13]) * e[9] + (z - e[14]) * e[10]; // of the vehicle's middle
    for (const side of [-1, 1]) {
      if (ahead > 0) this._add(spec, matrix, true, side, strength, HEAD + tint);
      else this._add(spec, matrix, false, side, strength * (TAIL_INTENSITY + BRAKE_INTENSITY * brake), RED);
      if (side > 0 ? left : right) this._add(spec, matrix, ahead > 0, side * 1.08, strength * TURN_INTENSITY, AMBER);
    }
  }

  /** Once the camera is where it draws from. Hides the mesh while it is empty, except for the first frames, which compile it. */
  flush(camera, visible) {
    this.lastViewProjection.value.multiplyMatrices(this._projection ??= camera.projectionMatrix.clone(), this._view ??= camera.matrixWorldInverse.clone());
    this.lastEye.value.copy(this._eye ??= this.eye.value.clone());
    this._projection.copy(camera.projectionMatrix);
    this._view.copy(camera.matrixWorldInverse);
    camera.getWorldPosition(this._eye);
    this.eye.value.copy(this._eye);
    this.mesh.visible = this.used > 0 || visible;
    this.mesh.count = Math.max(1, this.used);
    if (this.used === 0) this.places.array[3] = 0;
    for (const a of [this.places, this.aims]) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, this.mesh.count * 4);
      a.needsUpdate = true;
    }
  }
}

export { LampGlare };
