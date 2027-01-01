import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, float, int, vec3, vec4, max, exp, smoothstep, dot, cross, normalize, positionView, normalView, mix, directPointLight } from 'three/tsl';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import ClusteredLightsNode from 'three/addons/tsl/lighting/ClusteredLightsNode.js';

// The light that vehicles cast at night: low beams with the pattern of real ones (`lowBeam`), and the red of the tail &
// brake lamps and the amber of the turn signals on the road and on whatever is behind. They stay in the clustered lighting
// path, without shadows. The glare around the lamps themselves is in lamp-glare.js.

const LOW_BEAM = {
  intensity: 2300, // where it is strongest, just under the cutoff
  busIntensity: 2800,
  softness: 60, // m²: how much less it gets close by, where the exposure for the street would burn out what it hits
  road: 20, // how much more the road shows of it: what stands in the beam would burn out at the strength that lights a dark street
  distance: 42,
  angle: 0.66, // half of its width, for the culling
  warm: 0xffdfb0, // halogen
  cool: 0xf1f5ff // LED
};
const TAIL = { distance: 9, angle: 1.35, tail: 1.4, brake: 7, turn: 7, red: [1, 0.035, 0.02], amber: [1, 0.4, 0.03] };
const LENS_GLINT = 0.3; // how bright a wet road mirrors a tail lamp before more of it adds less: it is a wide lens, not a point
const LAMP_OFFSET = 0.12; // m that a light is out from its lens, clear of the body

const _color = new THREE.Color();

/**
 * How much of a low beam's peak goes along `d` (unit vectors; `forward`: where the lamp points). Wide & flat, brightest
 * just below the horizon, with a sharp cutoff above it that rises to the kerb's side, and dimmer the closer to the car it
 * lands, which is what lights the road evenly. A little is scattered upwards. `blur`: how much softer its cutoff is.
 */
const lowBeam = (d, forward, up, blur = 1) => {
  const right = normalize(cross(forward, up)).toConst();
  const z = d.dot(forward).toConst();
  const across = d.dot(right).div(max(z, 0.05)).toConst();
  const above = d.dot(cross(right, forward)).div(max(z, 0.05)).toConst();
  const cutoff = smoothstep(-0.01, 0.07, across).mul(0.012).sub(0.014);
  const below = cutoff.sub(above).toConst();
  const edge = smoothstep(-0.008 * blur, 0.012 * blur, below);
  const middle = exp(across.mul(across).mul(-28)).mul(0.72);
  const sides = exp(across.mul(across).mul(-6)).mul(0.28);
  const near = max(below, 0).div(0.055).pow2().add(1).pow(-1.75);
  const stray = float(0.005).mul(exp(across.mul(across).mul(-4))).div(above.mul(above).mul(6).add(1));
  // Nothing at the end of its width, where the culling ends it
  return edge.mul(near).mul(middle.add(sides)).add(stray).mul(smoothstep(0.76, 0.6, across.abs())).mul(smoothstep(0.05, 0.3, z));
};

/** Clustered lighting that shades the lights with `isLowBeam` with that pattern */
class VehicleLightsNode extends ClusteredLightsNode {
  static get type() { return 'VehicleLightsNode'; }

  _updateLightsTexture(camera) {
    super._updateLightsTexture(camera);
    const { data, width } = this._lightsTexture.image;
    this._lightSortOrder.forEach((index, i) => {
      const light = this.clusteredLights[index];
      // Rows 1 & 2 of the light data: a decay over 4 tells it is a tail lamp
      if (light.isTailLamp) data[(width + i) * 4 + 3] = light.decay + 4;
      if (!light.isLowBeam) return;
      // And a negative one that it is a low beam, whose direction isn't scaled by its cone, and
      // which comes from two lamps
      data[(width + i) * 4 + 3] = -light.decay;
      this._getSpotDirection(light, _direction).toArray(data, (width * 2 + i) * 4);
      data[(width * 2 + i) * 4 + 3] = light.halfWidth;
    });
  }

  setupLights(builder, lightNodes) { // as ClusteredLightsNode does, but for the low beams
    this._initGrid(builder.renderer);
    const { directDiffuse, directSpecular } = builder.context.reflectedLight;
    directDiffuse.toStack();
    directSpecular.toStack();
    THREE.LightsNode.prototype.setupLights.call(this, builder, lightNodes);
    Fn(() => {
      const up = this._cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz.toConst();
      Loop(this.maxLightsPerCluster, ({ i }) => {
        const index = this._getTile(i).toConst();
        If(index.equal(0), () => { Break(); });
        const { color, decay, viewPosition, distance, spotDirection, spotOffset } = this._getLightData(index.sub(1));
        const isPair = decay.lessThan(0).toConst(), isLens = decay.greaterThan(4).toConst();
        const aside = cross(spotDirection, up).mul(spotOffset).toConst(); // of a pair, from its middle to one of its lamps
        Loop({ start: int(0), end: isPair.select(int(2), int(1)), type: 'int', name: 'lamp' }, ({ lamp }) => {
          const lightVector = viewPosition.add(isPair.select(aside.mul(float(lamp).mul(2).sub(1)), vec3(0))).sub(positionView).toConst();
          const d2 = dot(lightVector, lightVector).toConst();
          If(distance.equal(0).or(d2.lessThanEqual(distance.mul(distance))), () => {
            const l = lightVector.normalize().toConst();
            const share = float(0).toVar();
            If(isPair, () => {
              share.assign(max(lowBeam(l.negate(), spotDirection.negate(), up).sub(0.0002), 0).mul(d2.div(d2.add(LOW_BEAM.softness))));
            }).Else(() => {
              share.assign(smoothstep(0, 1, dot(l, spotDirection).sub(spotOffset)));
            });
            If(share.greaterThan(0), () => {
              const before = directSpecular.toVar(), matte = directDiffuse.toVar();
              builder.lightsNode.setupDirectLight(builder, this, directPointLight({
                color: color.mul(share), lightVector, cutoffDistance: distance, decayExponent: isLens.select(decay.sub(4), decay.abs())
              }));
              If(isPair, () => {
                const level = smoothstep(0.8, 0.97, normalView.dot(up));
                directDiffuse.assign(mix(matte, directDiffuse, mix(1, LOW_BEAM.road, level)));
              });
              If(isLens, () => {
                const glint = directSpecular.sub(before).toConst();
                const peak = max(max(glint.r, glint.g), max(glint.b, 1e-5));
                directSpecular.assign(before.add(glint.mul(peak.div(LENS_GLINT).add(1).pow(-0.6))));
              });
            });
          });
        });
      });
    }, 'void')();
  }
}
const _direction = new THREE.Vector3();

class VehicleLighting extends ClusteredLighting {
  createNode(lights = []) {
    return new VehicleLightsNode(this.maxLights, this.tileSize, this.zSlices, this.maxLightsPerCluster).setLights(lights);
  }
}

/**
 * Where a lamp of a vehicle is, from its spec: `side` -1, 1, or 0 for between the pair. `offset`: how far out from the
 * lens.
 */
function lampPosition(spec, front, side, out, offset = LAMP_OFFSET) {
  const [x, y, z] = front ? spec.headlight : spec.taillight;
  return out.set(side * x, y, front ? z + offset : z - offset);
}

/** Older cars have halogen lamps, newer ones LEDs: which of them `seed` has, from 0 (warm) to 1 */
function lampTint(seed) {
  const t = Math.abs(Math.sin(seed * 12.9898 + 4.1) * 43758.5453) % 1;
  return t < 0.45 ? t * 0.4 : 0.75 + t * 0.25;
}

/** How brightly vehicles' lamps light the city for its interior glow (cityUniforms.uInteriorGlow): not during Midday (0.24)
 * & Golden Hour (0.48), more and more over Dusk (1.25) & Night (1.55) */
function lampScale(glow) {
  return Math.max(0.0, Math.min(1.28, (glow - 0.60) * 1.45));
}

/** How far a vehicle `distance` m from the camera ranks for its lights: those behind or beside the camera (`ahead`: its
 * distance along the camera's forward direction) count as farther */
function lampDistance(distance, ahead) {
  return distance + Math.max(0, 5.0 - ahead) * 3.2;
}

/**
 * The lights of up to `count` vehicles, in `group`. Each frame: begin(), add() for each vehicle, the nearest first, and
 * end(). One low beam stands for both headlamps, which only the shading tells apart: they are always alike. The lamps at the
 * back have a light each, as only one of them may blink.
 */
class VehicleLights {
  constructor(group, count) {
    this.count = count;
    this.beams = Array.from({ length: count }, () => {
      const beam = new THREE.SpotLight(0xffffff, 0, LOW_BEAM.distance, LOW_BEAM.angle, 1, 2);
      beam.isLowBeam = true;
      beam.halfWidth = 0;
      return beam;
    });
    this.tails = Array.from({ length: count * 2 }, () => {
      const tail = new THREE.SpotLight(0xffffff, 0, TAIL.distance, TAIL.angle, 1, 2);
      tail.isTailLamp = true;
      return tail;
    });
    for (const light of [...this.beams, ...this.tails]) group.add(light, light.target);
    this.end(this.begin());
  }

  begin() {
    this.used = 0;
  }

  get full() { return this.used >= this.count; }

  /** `matrix`: the vehicle's body, or null if `group` is part of it. `lamps`: brake, left (+x) & right turn, 0 or 1. `reach`: how far its beams get, in m. */
  add(spec, matrix, strength, { lamps, tint = 0, bus = false, reach = LOW_BEAM.distance }) {
    if (this.full) return;
    const beam = this.beams[this.used];
    lampPosition(spec, true, 0, beam.position);
    beam.halfWidth = spec.headlight[0];
    beam.target.position.copy(beam.position).z += 10; // level with the body, so it follows bumps, braking & slopes
    beam.color.setHex(LOW_BEAM.warm).lerp(_color.setHex(LOW_BEAM.cool), tint);
    beam.distance = reach;
    beam.intensity = (bus ? LOW_BEAM.busIntensity : LOW_BEAM.intensity) * strength; // of each of the two
    if (matrix) for (const o of [beam, beam.target]) o.position.applyMatrix4(matrix);
    const [brake, left, right] = lamps;
    const red = TAIL.tail + TAIL.brake * brake;
    for (const side of [-1, 1]) {
      const tail = this.tails[this.used * 2 + (side + 1) / 2];
      const amber = TAIL.turn * (side > 0 ? left : right);
      lampPosition(spec, false, side, tail.position);
      tail.target.position.copy(tail.position);
      tail.target.position.y -= 0.35;
      tail.target.position.z -= 1;
      if (matrix) for (const o of [tail, tail.target]) o.position.applyMatrix4(matrix);
      tail.color.setRGB(...TAIL.red.map((c, i) => (c * red + TAIL.amber[i] * amber) / (red + amber)));
      tail.intensity = (red + amber) * strength;
    }
    this.used++;
  }

  /** Switches off the lights left over, out of sight */
  end() {
    for (const [pool, from] of [[this.beams, this.used], [this.tails, this.used * 2]]) {
      for (let i = from; i < pool.length; i++) {
        pool[i].intensity = 0;
        pool[i].position.set(0, -1000, 0);
        pool[i].target.position.set(0, -1001, 0);
      }
    }
  }
}

export { LOW_BEAM, VehicleLighting, VehicleLights, lowBeam, lampPosition, lampTint, lampScale, lampDistance };
