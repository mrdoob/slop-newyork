import * as THREE from 'three/webgpu';
import { sculptPeople } from './people-models.js';
import { WIDTH, packPeople } from './people-picture.js';

// Everybody's bodies & clothes, made on load: the models, sculpted here, and the picture they wear, painted meanwhile by
// workers

const PAINTERS = 3;

function paint({ tiles, height }) {
  const data = new Uint8Array(WIDTH * height * 4), byName = new Map(tiles.map((t) => [t.name, t]));
  const texture = new THREE.DataTexture(data, WIDTH, height);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  let left = tiles.length;
  return new Promise((resolve, reject) => {
    for (let index = 0; index < PAINTERS; index++) {
      const worker = new Worker(new URL('./people-painter.js', import.meta.url), { type: 'module' });
      worker.onerror = (e) => reject(new Error(`Painting the pedestrians failed: ${e.message}`));
      worker.onmessage = ({ data: { name, data: part } }) => {
        const t = byName.get(name);
        for (let j = 0; j < t.h; j++) data.set(part.subarray(j * t.w * 4, (j + 1) * t.w * 4), ((t.y + j) * WIDTH + t.x) * 4);
        if (--left) return;
        texture.needsUpdate = true;
        resolve(texture);
      };
      worker.postMessage({ index, count: PAINTERS });
    }
  });
}

const PEOPLE = packPeople(sculptPeople());
const PEOPLE_TEXTURE = await paint(PEOPLE);

export { PEOPLE, PEOPLE_TEXTURE };
