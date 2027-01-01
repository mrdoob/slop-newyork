import * as THREE from 'three/webgpu';
import { WIDTH } from './people-picture.js';
import { run, PAINT_JOBS } from './workers.js';

// Everybody's bodies & clothes, made on load by workers: the models, and the picture they wear, which is painted while the
// rest of the game loads

const PEOPLE = await run('sculpt');
const PEOPLE_TEXTURE = new THREE.DataTexture(new Uint8Array(WIDTH * PEOPLE.height * 4), WIDTH, PEOPLE.height);
PEOPLE_TEXTURE.colorSpace = THREE.SRGBColorSpace;
PEOPLE_TEXTURE.minFilter = THREE.LinearMipmapLinearFilter;
PEOPLE_TEXTURE.magFilter = THREE.LinearFilter;
PEOPLE_TEXTURE.generateMipmaps = true;
PEOPLE_TEXTURE.anisotropy = 4;

async function paint(texture, tiles) {
  const { data } = texture.image, byName = new Map(tiles.map((t) => [t.name, t]));
  await Promise.all(PAINT_JOBS.map(async (share) => {
    for (const { name, data: part } of await run('paint', share)) {
      const t = byName.get(name);
      for (let j = 0; j < t.h; j++) data.set(part.subarray(j * t.w * 4, (j + 1) * t.w * 4), ((t.y + j) * WIDTH + t.x) * 4);
    }
  }));
  texture.needsUpdate = true;
}

/** Settles once the picture is there */
const peoplePainted = paint(PEOPLE_TEXTURE, PEOPLE.tiles);
peoplePainted.catch(() => {}); // (whoever waits for it finds out)

export { PEOPLE, PEOPLE_TEXTURE, peoplePainted };
