import * as THREE from 'three/webgpu';
import { attribute, texture, uv, vec4 } from 'three/tsl';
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

/** `geometries`: the full geometry of each tree. Returns the material that draws the pictures of each. */
function createTreeImpostors(renderer, geometries, leafAtlas) {
  const material = createTreeMaterial(leafAtlas, { still: true });
  material.lights = false;
  const isLeaf = attribute('aTree', 'vec4').x;
  const surface = vec4(isLeaf, attribute('aTree', 'vec4').y, texture(leafAtlas.texture, uv()).r, 1);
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
    single.dispose();
    return createTreeImpostorMaterial(atlas);
  });
  material.dispose();
  return impostors;
}

export { createTreeImpostors };
