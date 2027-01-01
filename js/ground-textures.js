import * as THREE from 'three/webgpu';
import { run } from './workers.js';

// The textures of the ground & the water (ground-tiles.js). Workers fill them in while the city is built.

const filling = [];

/** A texture of a tile that a worker makes. `half`: of half floats, with mipmaps of its own */
function filled(task, size, { half = false, anisotropy = 8 } = {}) {
  const texture = new THREE.DataTexture(null, size, size, THREE.RGBAFormat, half ? THREE.HalfFloatType : THREE.UnsignedByteType);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = !half;
  texture.anisotropy = anisotropy;
  const fill = run(task).then((levels) => {
    texture.image.data = levels[0].data;
    if (half) texture.mipmaps = levels;
    texture.needsUpdate = true;
  });
  fill.catch(() => {}); // (groundFilled() tells)
  filling.push(fill);
  return texture;
}

const once = (make) => {
  let made = null;
  return () => made ??= make();
};
const getAsphaltTexture = once(() => filled('asphalt', 1024));
const getConcreteTexture = once(() => filled('concrete', 1024));
const getCrackTexture = once(() => filled('cracks', 512));
const getWaterWaveTexture = once(() => filled('waves', 256, { half: true }));

/** Settles once all the textures asked for so far are there */
const groundFilled = () => Promise.all(filling);

export { getAsphaltTexture, getConcreteTexture, getCrackTexture, getWaterWaveTexture, groundFilled };
export { ASPHALT_TILE, CONCRETE_TILE, CRACK_TILE, CRACK_RANGE, SLOPE_RANGE } from './ground-tiles.js';
