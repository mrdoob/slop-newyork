import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, color, uv, attribute, texture, normalLocal, abs, fract, step, smoothstep, mix, min, dot } from 'three/tsl';
import { cityUniforms, storefrontLabel, STOREFRONTS, SHOP_NIGHT, shopNightFactor } from './tsl-materials.js';
import { AWNING_PROJECTION } from './building-details.js';

// Shop awnings, blade signs and the lights under the awnings, for the shops the storefront material paints: each awning
// record (building-details.js) carries the name and opening hours of the shop it hangs on, so the awning, its blade sign
// and its light agree with the shop front. They stream around the player like the other building details: begin(),
// add() per awning record, end().

const AWNING_DROP = 0.7; // the slope falls this far from the wall to its front edge
const AWNING_VALANCE = 0.28;
const AWNING_COLORS = [0x8e1b23, 0x1d5236, 0x1f3561, 0x5a1626, 0x1d1d20, 0xc8641e, 0xd9a52a, 0x2456a6].map((c) => new THREE.Color(c));
// Blade signs hang on the facade just above the awning, in its colours
const BLADE = { out: 0.15, width: 0.6, height: 0.9, thickness: 0.07, above: 0.2 };

// Spotlights under the awnings nearest the camera, in warm and cool shop lighting cycled through the awnings
const SPOT_POOL = 28;
const SPOT_INTENSITY = 46 * ((0.85 - 0.15) / 0.90);
const SPOT_MAX_DIST = 115;
const SPOT_COLORS = [0xffd896, 0xd8eeff, 0xffe4ad, 0xffbe88, 0xfff2d6].map((c) => new THREE.Color(c));

// A shed awning with its top edge on the wall at the origin: the canvas slopes out over the sidewalk (x, in metres),
// a valance hangs from its front edge and the ends are closed. z runs across the shop, -0.5..0.5, scaled per instance.
function awningGeometry() {
  const out = AWNING_PROJECTION, low = -AWNING_DROP, hem = low - AWNING_VALANCE;
  const positions = [], uvs = [], parts = [], indices = [];
  const quad = (corners, coords, part) => {
    const o = positions.length / 3;
    corners.forEach((p, i) => { positions.push(...p); uvs.push(...coords[i]); parts.push(part); });
    indices.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  const across = [[0, 0], [1, 0], [1, 1], [0, 1]];
  quad([[0, 0, -0.5], [0, 0, 0.5], [out, low, 0.5], [out, low, -0.5]], across, 0);
  quad([[out, low, -0.5], [out, low, 0.5], [out, hem, 0.5], [out, hem, -0.5]], across, 1);
  const side = (z, flip) => {
    const corners = [[0, 0, z], [out, low, z], [out, hem, z], [0, low, z]];
    const coords = corners.map(([x, y]) => [x / out, y / hem]);
    if (flip) { corners.reverse(); coords.reverse(); }
    quad(corners, coords, 2);
  };
  side(-0.5, false);
  side(0.5, true);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('awningPart', new THREE.Float32BufferAttribute(parts, 1));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const nameRow = (a) => Math.floor(a.namePick * STOREFRONTS.length);

// Letters stand out from the shop's colour: dark on light canvas, cream on dark
const inkOn = (canvasColor) => mix(color(0xf6f0e2), color(0x1b1a19), step(0.32, dot(canvasColor, vec3(0.2126, 0.7152, 0.0722))));

// Canvas in the shop's colour or striped with cream, its name on the slope (seen from across the street) and the
// valance (seen from the sidewalk); a third of the open shops' are backlit vinyl that glows at night.
function awningMaterial() {
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.82, metalness: 0, side: THREE.DoubleSide });
  const canvasColor = attribute('awningColor', 'vec3');
  const style = attribute('awningStyle', 'vec4'); // name row, striped, glowing at night, width along the wall
  const part = attribute('awningPart', 'float');
  const slope = step(part, 0.5), valance = step(0.5, part).mul(step(part, 1.5));
  const lettering = Fn(() => {
    const u = uv();
    // Metres across the shop from its centre, rightwards as seen from the street (local +z points to the left)
    const along = float(0.5).sub(u.x).mul(style.w);
    // Text rows are 8:1; the slope's letters are 0.3 m tall, the valance's 0.12 m
    const cellH = mix(float(0.24), float(0.6), slope);
    const cellW = min(cellH.mul(8), style.w.mul(0.92));
    const v0 = mix(float(0.02), float(0.24), slope);
    const textV = u.y.sub(v0).div(mix(float(0.96), float(0.46), slope));
    const textU = along.div(cellW).add(0.5);
    const inside = step(0, textU).mul(step(textU, 1)).mul(step(0, textV)).mul(step(textV, 1));
    // Striped canvas keeps its name to the plain valance
    const shown = valance.max(slope.mul(float(1).sub(style.y)));
    return storefrontLabel(style.x, textU, textV).a.mul(inside).mul(shown);
  })().toVar();
  const ink = inkOn(canvasColor);
  material.colorNode = Fn(() => {
    const u = uv();
    const stripe = style.y.mul(step(0.5, fract(u.x.mul(style.w).div(0.6)))).mul(float(1).sub(valance));
    const canvas = mix(canvasColor, color(0xece3cd), stripe);
    // Soot and rain darken the canvas towards its lower edges
    const soiled = float(1).sub(smoothstep(0.55, 1, u.y).mul(0.14));
    return mix(canvas.mul(soiled), ink, lettering);
  })();
  material.emissiveNode = mix(canvasColor.mul(0.5), ink.mul(1.1), lettering).mul(style.z.mul(shopNightFactor()));
  return material;
}

// The blade signs' words, one cell per shop name: white letters inside a border on clear, coloured per sign
function bladeAtlas() {
  const cellW = 128, cellH = 192;
  const canvas = document.createElement('canvas');
  canvas.width = cellW * STOREFRONTS.length;
  canvas.height = cellH;
  const ctx = canvas.getContext('2d');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = ctx.strokeStyle = '#fff';
  ctx.lineWidth = 5;
  STOREFRONTS.forEach(({ blade: word }, i) => {
    const x = i * cellW;
    ctx.strokeRect(x + 9, 9, cellW - 18, cellH - 18);
    // Short words stack their letters like a vertical marquee; long ones run sideways in a smaller face
    if (word.length <= 5) {
      const step = Math.min(34, 150 / word.length);
      ctx.font = `800 ${Math.round(step * 0.95)}px sans-serif`;
      [...word].forEach((ch, k) => ctx.fillText(ch, x + cellW / 2, cellH / 2 + (k - (word.length - 1) / 2) * step));
    } else {
      ctx.font = '800 22px sans-serif';
      ctx.save();
      ctx.translate(x + cellW / 2, cellH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(word, 0, 0, cellH - 34);
      ctx.restore();
    }
  });
  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 8;
  return tex;
}

// Double-sided lightbox blade signs in the awning's colours: each face reads the right way round (BoxGeometry maps
// both z faces from outside), and open shops light them at night
function bladeMaterial() {
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.45, metalness: 0.1 });
  const signColor = attribute('bladeColor', 'vec3');
  const sign = attribute('bladeSign', 'vec2'); // name row, lit
  const atlas = bladeAtlas();
  const face = step(0.5, abs(normalLocal.z));
  const printed = Fn(() => {
    const u = uv();
    const letters = texture(atlas, vec2(sign.x.add(u.x).div(STOREFRONTS.length), u.y)).bias(cityUniforms.uMipBias).a;
    return mix(signColor, inkOn(signColor), letters);
  })().toVar();
  material.colorNode = mix(color(0x1a1b1d), printed, face);
  material.emissiveNode = printed.mul(face).mul(sign.y).mul(shopNightFactor()).mul(0.9);
  return material;
}

function flagRange(attribute, count) {
  if (!count) return;
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count * attribute.itemSize);
  attribute.needsUpdate = true;
}

// An awning record's outward normal and the middle of its top edge on the wall (records hold the centre of the
// footprint it shades)
const anchor = { nx: 0, nz: 0, x: 0, z: 0 };
function wallAnchor(a) {
  anchor.nx = Math.cos(a.ry);
  anchor.nz = -Math.sin(a.ry);
  anchor.x = a.x - anchor.nx * a.w / 2;
  anchor.z = a.z - anchor.nz * a.w / 2;
  return anchor;
}

export function createStorefrontDetails(group, scene, maxAwnings) {
  const awningGeo = awningGeometry();
  const colors = new THREE.InstancedBufferAttribute(new Float32Array(maxAwnings * 3), 3);
  const styles = new THREE.InstancedBufferAttribute(new Float32Array(maxAwnings * 4), 4);
  colors.setUsage(THREE.DynamicDrawUsage);
  styles.setUsage(THREE.DynamicDrawUsage);
  awningGeo.setAttribute('awningColor', colors);
  awningGeo.setAttribute('awningStyle', styles);
  const awnings = new THREE.InstancedMesh(awningGeo, awningMaterial(), maxAwnings);
  awnings.name = 'ShopAwnings';
  awnings.castShadow = awnings.receiveShadow = true;
  awnings.frustumCulled = false;
  awnings.count = 0;

  const bladeGeo = new THREE.BoxGeometry(1, 1, 1);
  const bladeColors = new THREE.InstancedBufferAttribute(new Float32Array(maxAwnings * 3), 3);
  const bladeSigns = new THREE.InstancedBufferAttribute(new Float32Array(maxAwnings * 2), 2);
  bladeColors.setUsage(THREE.DynamicDrawUsage);
  bladeSigns.setUsage(THREE.DynamicDrawUsage);
  bladeGeo.setAttribute('bladeColor', bladeColors);
  bladeGeo.setAttribute('bladeSign', bladeSigns);
  const blades = new THREE.InstancedMesh(bladeGeo, bladeMaterial(), maxAwnings);
  blades.name = 'ShopBladeSigns';
  // Too small for their shadows to show
  blades.receiveShadow = true;
  blades.frustumCulled = false;
  blades.count = 0;
  group.add(awnings, blades);

  const lights = new THREE.Group();
  lights.name = 'StoreClusteredLights';
  scene.add(lights);
  const spots = Array.from({ length: SPOT_POOL }, () => {
    const spot = new THREE.SpotLight(0xffd896, 0, 12.0, 0.84, 0.80, 1.30);
    spot.position.set(0, -1000, 0);
    spot.target.position.set(0, -1001, 0);
    lights.add(spot, spot.target);
    return spot;
  });
  const lightable = [], candidates = [];

  const dummy = new THREE.Object3D();
  let awningCount = 0, bladeCount = 0;

  return {
    begin() {
      awningCount = bladeCount = 0;
      lightable.length = 0;
    },
    // Returns false once the pool is full. `nearby`: the awning may get one of the spotlights, if its shop is open
    add(a, nearby) {
      if (awningCount >= maxAwnings) return false;
      const { nx, nz, x, z } = wallAnchor(a);
      dummy.rotation.set(0, a.ry, 0);
      dummy.position.set(x, a.y, z);
      dummy.scale.set(1, 1, a.d);
      dummy.updateMatrix();
      awnings.setMatrixAt(awningCount, dummy.matrix);
      const c = AWNING_COLORS[a.colorIdx % AWNING_COLORS.length];
      colors.setXYZ(awningCount, c.r, c.g, c.b);
      styles.setXYZW(awningCount, nameRow(a), a.stripes ? 1 : 0, a.backlit && a.lit ? 1 : 0, a.d);
      awningCount++;
      if (a.blade) {
        // At one end of the shop, above the awning, sticking out from the wall (along it: -nz, nx)
        const along = a.blade * (a.d / 2 - 0.05), out = BLADE.out + BLADE.width / 2;
        dummy.position.set(x + nx * out - nz * along, a.y + BLADE.above + BLADE.height / 2, z + nz * out + nx * along);
        dummy.scale.set(BLADE.width, BLADE.height, BLADE.thickness);
        dummy.updateMatrix();
        blades.setMatrixAt(bladeCount, dummy.matrix);
        bladeColors.setXYZ(bladeCount, c.r, c.g, c.b);
        bladeSigns.setXY(bladeCount, nameRow(a), a.lit ? 1 : 0);
        bladeCount++;
      }
      if (nearby && a.lit) lightable.push(a);
      return true;
    },
    end() {
      awnings.count = awningCount;
      blades.count = bladeCount;
      flagRange(awnings.instanceMatrix, awningCount);
      flagRange(colors, awningCount);
      flagRange(styles, awningCount);
      flagRange(blades.instanceMatrix, bladeCount);
      flagRange(bladeColors, bladeCount);
      flagRange(bladeSigns, bladeCount);
    },
    // Lights the sidewalk under the open shops' awnings nearest to and ahead of the camera, after dusk only
    updateLights(camera) {
      const level = THREE.MathUtils.smoothstep(cityUniforms.uInteriorGlow.value, SHOP_NIGHT[0], SHOP_NIGHT[1]);
      candidates.length = 0;
      if (camera && level > 0.001) {
        const { x: camX, y: camY, z: camZ } = camera.position;
        const e = camera.matrixWorld.elements;
        const fwdLen = Math.hypot(e[8], e[10]) || 1;
        const fwdX = -e[8] / fwdLen, fwdZ = -e[10] / fwdLen;
        for (const a of lightable) {
          const dx = a.x - camX, dy = a.y - camY, dz = a.z - camZ;
          const d2 = dx * dx + dz * dz + dy * dy;
          if (d2 > SPOT_MAX_DIST * SPOT_MAX_DIST) continue;
          const effDist = Math.sqrt(d2) + Math.max(0, 6.0 - (dx * fwdX + dz * fwdZ)) * 2.8;
          if (effDist < SPOT_MAX_DIST) candidates.push({ a, effDist });
        }
        candidates.sort((p, q) => p.effDist - q.effDist);
      }
      const cutoff = candidates.length > SPOT_POOL ? Math.min(SPOT_MAX_DIST, candidates[SPOT_POOL].effDist) : SPOT_MAX_DIST;
      spots.forEach((spot, i) => {
        if (i >= candidates.length) {
          spot.intensity = 0;
          spot.position.set(0, -1000, 0);
          return;
        }
        const { a, effDist } = candidates[i];
        const { nx, nz, x, z } = wallAnchor(a);
        // Under the front of the awning, aimed at the sidewalk in front of the shop
        const out = a.w * 0.7;
        spot.position.set(x + nx * out, a.y - AWNING_DROP * 0.7 - 0.1, z + nz * out);
        spot.target.position.set(x + nx * 2.4, 0, z + nz * 2.4);
        spot.target.updateMatrixWorld();
        spot.color.copy(SPOT_COLORS[a.colorIdx % SPOT_COLORS.length]);
        spot.intensity = SPOT_INTENSITY * level * (1 - THREE.MathUtils.smoothstep(effDist, cutoff * 0.62, cutoff));
      });
    }
  };
}
