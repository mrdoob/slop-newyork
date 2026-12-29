import * as THREE from 'three/webgpu';
import { G_BUFFER_LAYER, DEFERRED_LAYER, FORWARD_LAYER } from './scene-culling.js';

// Occlusion culling for the static city: at street level the first row of buildings hides most of what is in view.
// The static meshes are grouped by place and size (or by their userData.occlusionGroup), and the G-buffer pass
// (deferred.js) ends by drawing the bounding box of each group in view with an occlusion query: a box without a single
// visible pixel hides its group from the G-buffer and scene passes. The boxes write no colour or depth. A query's result
// arrives a frame or more later, so:
// - boxes are a little larger than what they hold, and a group is hidden only after a few results in a row;
// - a group shows again with the first result that says so, whenever its box leaves the view, and on camera cuts.
// Shadows are unaffected: the shadow cameras render layer 0, which hidden meshes stay on.

const CELL = 300; // m
const MARGIN = 2; // m, on every side of a box
const HIDE_AFTER = 3; // results in a row
const CUT_DISTANCE = 15; // m the camera moves in a frame when it is not driven or flown there
const CUT_COS = Math.cos(0.35);
const DRAWN_LAYERS = (1 << G_BUFFER_LAYER) | (1 << DEFERRED_LAYER) | (1 << FORWARD_LAYER);

const state = { groups: [], position: new THREE.Vector3(Infinity, 0, 0), direction: new THREE.Vector3(), frame: 0 };
const _direction = new THREE.Vector3();
const _box = new THREE.Box3();

// `meshes`: static opaque meshes, with the distance (m) from which each is not drawn at all (scene-culling.js)
function setupOcclusionCulling(scene, meshes) {
  const groups = new Map();
  for (const { mesh, reach } of meshes) {
    const bounds = mesh.isInstancedMesh ? mesh : mesh.geometry;
    if (!bounds.boundingBox) bounds.computeBoundingBox();
    _box.copy(bounds.boundingBox).applyMatrix4(mesh.matrixWorld);
    if (_box.isEmpty()) continue;
    const size = Math.max(_box.max.x - _box.min.x, _box.max.z - _box.min.z);
    const scale = Math.max(0, Math.ceil(Math.log2(size / CELL))); // big meshes don't stretch the boxes of small ones
    const cell = CELL * 2 ** scale;
    const x = Math.floor((_box.min.x + _box.max.x) / 2 / cell);
    const z = Math.floor((_box.min.z + _box.max.z) / 2 / cell);
    const key = mesh.userData.occlusionGroup || `${scale},${x},${z}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { meshes: [], box: new THREE.Box3(), reach: 0, query: null, results: 0, seen: 0, hidden: false }));
    group.meshes.push({ mesh, mask: 0 });
    group.box.union(_box);
    group.reach = Math.max(group.reach, reach);
  }

  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshBasicNodeMaterial({ colorWrite: false, depthWrite: false, fog: false });
  let first = null;
  for (const group of groups.values()) {
    group.box.expandByScalar(MARGIN);
    const query = new THREE.Mesh(geometry, material);
    query.name = 'OcclusionQuery';
    group.box.getCenter(query.position);
    group.box.getSize(query.scale);
    query.matrixAutoUpdate = false;
    query.updateMatrix();
    query.layers.set(G_BUFFER_LAYER);
    query.renderOrder = 1000; // after everything that can hide it
    query.occlusionTest = true;
    query.userData.occlusionQuery = true;
    if (first) query.userData.sharesPipelineWith = first;
    else first = query;
    query.onBeforeRender = (renderer) => {
      // The shader warm-up comes before the first frame's update, and the G-buffer renders twice when its size changes
      if (group.seen === state.frame) return;
      group.results = renderer.isOccluded(query) ? group.results + 1 : 0;
      group.seen = state.frame;
    };
    group.query = query;
    scene.add(query);
  }
  state.groups = [...groups.values()];
}

function setHidden(group, hidden) {
  group.hidden = hidden;
  for (const entry of group.meshes) {
    const { layers } = entry.mesh;
    if (hidden) {
      entry.mask = layers.mask;
      layers.mask &= ~DRAWN_LAYERS;
    } else layers.mask = entry.mask;
  }
}

// Per frame, before updateSceneCulling(), which moves far meshes on and off the G-buffer's layer
function updateOcclusionCulling(camera) {
  const { position } = camera;
  camera.getWorldDirection(_direction);
  const cut = position.distanceTo(state.position) > CUT_DISTANCE || _direction.dot(state.direction) < CUT_COS;
  state.position.copy(position);
  state.direction.copy(_direction);
  for (const group of state.groups) {
    const distance = group.box.distanceToPoint(position);
    group.query.visible = distance > 0 && distance < group.reach;
    if (cut || !group.query.visible || group.seen !== state.frame) group.results = 0;
    const hidden = group.results >= HIDE_AFTER;
    if (hidden !== group.hidden) setHidden(group, hidden);
  }
  state.frame++;
}

// Per frame, after updateSceneCulling()
function hideOccludedFromGBuffer() {
  for (const group of state.groups) {
    if (group.hidden) for (const { mesh } of group.meshes) mesh.layers.disable(G_BUFFER_LAYER);
  }
}

export { setupOcclusionCulling, updateOcclusionCulling, hideOccludedFromGBuffer };
