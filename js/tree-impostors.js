import * as THREE from 'three/webgpu';
import { attribute, normalWorld, vec4 } from 'three/tsl';
import { ImpostorAtlas } from 'three/addons/utils/ImpostorAtlas.js';
import { createTreeMaterial, createTreeImpostorMaterial } from './tsl-materials.js';

// Pictures of the trees from all sides, baked once at start-up from their full geometry with three.js's ImpostorAtlas. Beyond
// the reach of the geometry (trees.js) a tree is one card, which blends the pictures nearest to where it is seen from. The
// cards are instanced, which three.js's own Impostor is not, so they have a material of their own (createTreeImpostorMaterial).

const AZIMUTHS = 8;
const ELEVATIONS = 4;
const MAX_ELEVATION = 1.2; // radians: seen from the helicopter. Steeper views stretch the highest pictures.
const PICTURE_WIDTH = 128; // texels: about as many as the tree has pixels where it takes over

// The pictures turn about the middle of the tree's bounds. This puts it on the trunk, or two trunks would show where two
// pictures blend: vertices that no triangle uses make the bounds even.
function centred(geometry) {
  const { min, max } = geometry.boundingBox;
  const reach = Math.max(-min.x, max.x, -min.z, max.z);
  const copy = geometry.clone();
  for (const [name, { array, itemSize }] of Object.entries(geometry.attributes)) {
    const extended = new Float32Array(array.length + 2 * itemSize);
    extended.set(array);
    if (name === 'position') extended.set([-reach, 0, -reach, reach, 0, reach], array.length);
    copy.setAttribute(name, new THREE.BufferAttribute(extended, itemSize));
  }
  return copy;
}

const CARD_HEIGHTS = [0, 0.3, 0.8, 1];

/** The cards: three strips, as wide at each of the heights as the tree needs (cardOutline) */
function createImpostorCard() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(CARD_HEIGHTS.flatMap((y, i) => [-1, y, i, 1, y, i]), 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(CARD_HEIGHTS.flatMap(() => [0, 0, 1, 0, 0, 1]), 3));
  g.setIndex(new THREE.Uint16BufferAttribute([0, 1, 3, 0, 3, 2, 2, 3, 5, 2, 5, 4, 4, 5, 7, 4, 7, 6], 1));
  return g;
}

// Half widths at the heights of the card that hold a tree from whichever side it is seen, as shares of the pictures'. The
// trunk leaves much of a rectangle empty, which would cost as much to draw as the rest.
function cardOutline(geometry, { center, halfWidth, halfHeights, maxElevation }, row) {
  const elevation = row / (halfHeights.length - 1) * maxElevation;
  const [sin, cos] = [Math.sin(elevation), Math.cos(elevation)];
  const { array } = geometry.attributes.position;
  const points = [];
  for (let i = 0; i < array.length; i += 3) {
    const r = Math.hypot(array[i], array[i + 2]);
    // Round the trunk, a point goes round an ellipse
    for (const turn of [-1, -0.7, 0, 0.7, 1]) {
      const height = ((array[i + 1] - center.y) * cos + r * sin * turn) / halfHeights[row] * 0.5 + 0.5;
      points.push([height, r / halfWidth * Math.sqrt(1 - turn * turn * 0.98)]);
    }
  }
  const [, low, high] = CARD_HEIGHTS;
  const middle = points.reduce((m, [h, w]) => (h >= low && h <= high ? Math.max(m, w) : m), 0);
  // The ends narrow as far as what is there allows
  const end = (share) => points.reduce((m, [h, w]) => {
    const t = share(h);
    return t > 0 && t < 1 ? Math.max(m, (w - middle * (1 - t)) / t) : m;
  }, 0.05);
  const foot = end((h) => 1 - h / low);
  const top = end((h) => (h - high) / (1 - high));
  return [foot, middle, middle, top].map((w) => Math.min(1, w * 1.05 + 0.02));
}

/** `geometries`: the full geometry of each tree. Returns the material that draws the pictures of each. */
function createTreeImpostors(renderer, geometries, leafAtlas) {
  const material = createTreeMaterial(leafAtlas, { still: true });
  material.lights = false;
  // Besides the albedo: the normal, and whether it is a leaf and how open its place in the crown is, in one number
  const [isLeaf, open] = [attribute('aTree', 'vec4').x, attribute('aTree', 'vec4').y];
  const surface = vec4(normalWorld.mul(0.5).add(0.5), isLeaf.mul(open.mul(0.7).add(0.3)));
  const impostors = geometries.map(({ geometry, species }) => {
    // The one instance has a grey tint, which the impostors' own tints replace
    const single = centred(geometry);
    single.setAttribute('aTreeData', new THREE.InstancedBufferAttribute(new Float32Array([0.5, 0.5, 0.5, species]), 4));
    const atlas = new ImpostorAtlas(new THREE.Mesh(single, material));
    atlas.azimuths = AZIMUTHS;
    atlas.elevations = ELEVATIONS;
    atlas.maxElevation = MAX_ELEVATION;
    atlas.tileWidth = PICTURE_WIDTH;
    atlas.outputs = { surface };
    atlas.bake(renderer);
    atlas.textures.normal.dispose(); // `surface` has it
    for (const picture of Object.values(atlas.textures)) picture.anisotropy = 1; // the cards face the camera
    single.dispose();
    return createTreeImpostorMaterial(atlas, atlas.halfHeights.map((_, row) => cardOutline(geometry, atlas, row)));
  });
  material.dispose();
  return impostors;
}

export { createTreeImpostors, createImpostorCard };
