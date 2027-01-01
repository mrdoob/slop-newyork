import * as THREE from 'three/webgpu';
import { sculptPeople } from './people-models.js';
import { WIDTH, packPeople } from './people-picture.js';

// Everybody's bodies & clothes, made on load: the models, sculpted here, and the picture they wear, which workers paint
// while the rest of the game loads

const PAINTERS = Math.min(6, Math.max(3, navigator.hardwareConcurrency >> 1)); // (undefined >> 1 is 0)

const PEOPLE = packPeople(sculptPeople());
const PEOPLE_TEXTURE = new THREE.DataTexture(new Uint8Array(WIDTH * PEOPLE.height * 4), WIDTH, PEOPLE.height);
PEOPLE_TEXTURE.colorSpace = THREE.SRGBColorSpace;
PEOPLE_TEXTURE.minFilter = THREE.LinearMipmapLinearFilter;
PEOPLE_TEXTURE.magFilter = THREE.LinearFilter;
PEOPLE_TEXTURE.generateMipmaps = true;
PEOPLE_TEXTURE.anisotropy = 4;

function paint(texture, tiles) {
  const { data } = texture.image, byName = new Map(tiles.map((t) => [t.name, t]));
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
        resolve();
      };
      worker.postMessage({ index, count: PAINTERS });
    }
  });
}

/** Settles once the picture is there */
const peoplePainted = paint(PEOPLE_TEXTURE, PEOPLE.tiles);
peoplePainted.catch(() => {}); // (whoever waits for it finds out)

export { PEOPLE, PEOPLE_TEXTURE, peoplePainted };
