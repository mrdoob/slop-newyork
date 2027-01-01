import * as THREE from 'three/webgpu';

// Spatial culling for the island-wide static geometry. Most of Manhattan's street furniture and building massing is
// built as a handful of instanced meshes spanning the whole island (bounding spheres ~7 km across), which three.js can
// never cull: every frame the GPU transformed every lamp post, signal and facade box of the island three times (the
// view and both sun shadow cascades). This module, run once after the city is built (main.js):
// 1. Splits the instanced meshes of small props into spatial chunks, each culled by the view frustum and hidden beyond
//    the distance where its props shrink below a pixel or two (updateSceneCulling, every frame).
// 2. Gives the big static shadow casters (facade boxes, piers, viaducts...) position-only stand-ins cut into cells, on
//    a layer only the shadow cascade cameras render (they cull the cells outside the ~300 m the cascades cover); the
//    originals stop casting. The stand-ins share one material per face side, so a cell costs one draw.
// 3. Splits the remaining large batches, instanced or merged (sidewalks, curbs, piers), into cells for view-frustum culling,
//    keeping their full draw distance.
// 4. Puts the opaque surfaces that GTAO and SSR see on a layer of their own, which far static meshes leave
//    (updateSceneCulling): at street level most of the meshes in view are too far away to show in the ambient occlusion or a
//    reflection. This spares the materials that stay forward a draw in the G-buffer; deferred ones are always in it.
// It returns the static opaque meshes, for occlusion-culling.js.

const SHADOW_PROXY_LAYER = 3;
const G_BUFFER_LAYER = 4; // what GTAO and SSR see
const DEFERRED_LAYER = 5; // the meshes that the G-buffer pass draws at any distance, for the deferred lighting (deferred.js)
const FORWARD_LAYER = 6; // the meshes that the scene pass draws. All of them stay on layer 0, which the shadow maps see.
const EFFECTS_DISTANCE = 1000; // reflections fade out by 360 m, but one at a grazing angle looks further down the street
// Distance at which an instance of typical size s (m) is culled: about s / d * 1100 px tall on a 1300 px viewport
const CULL_PER_METRE = 1100;
const CULL_MIN = 300; // never closer: the shadow cascades reach ~300 m at street level
const CULL_MAX = 2000; // beyond this the props are kept at any distance
const PROXY_CELL = 500; // the far cascade spans ~400 m at street level: a cascade sees a few cells
const STATIC_CELL = 1000;
const MERGED_RADIUS = 1200; // merged meshes that reach further are split
const MERGED_SPAN = 8000; // ...into larger cells beyond this radius: the shores across the rivers reach tens of km
const MERGED_TRIANGLES = 4000; // ...if they have more triangles than this

const _m = new THREE.Matrix4();
const _wm = new THREE.Matrix4();
const _size = new THREE.Vector3();
const _a = new THREE.Vector3();

const triangleCount = (geo) => (geo.index ? geo.index.count : geo.attributes.position.count) / 3;

// Typical size of an instance: sqrt(middle x largest of its extents), so thin poles count by their length and flat
// decals by their area. The 90th percentile, so the larger instances of a mesh set its cull distance.
function instanceSize(mesh) {
  const geo = mesh.geometry;
  if (!geo.boundingBox) geo.computeBoundingBox();
  geo.boundingBox.getSize(_size);
  const e = mesh.instanceMatrix.array;
  const n = mesh.count;
  const step = Math.max(1, Math.floor(n / 1024));
  const sizes = [];
  for (let i = 0; i < n; i += step) {
    const o = i * 16;
    const d = [
      Math.hypot(e[o], e[o + 1], e[o + 2]) * _size.x,
      Math.hypot(e[o + 4], e[o + 5], e[o + 6]) * _size.y,
      Math.hypot(e[o + 8], e[o + 9], e[o + 10]) * _size.z
    ].sort((p, q) => p - q);
    sizes.push(Math.sqrt(d[1] * d[2]));
  }
  sizes.sort((p, q) => p - q);
  return sizes[Math.floor(sizes.length * 0.9)] || 0;
}

// Whether only some of a mesh's instances are drawn now, as they are chosen again while the camera moves
function isRefilled({ isInstancedMesh, count, instanceMatrix, geometry }) {
  if (isInstancedMesh) return count !== instanceMatrix.count;
  return geometry.isInstancedBufferGeometry === true && geometry.instanceCount !== geometry.userData.capacity; // trees.js
}

function isStaticMesh(o) {
  return o.isMesh && !o.isSkinnedMesh && o.visible && o.frustumCulled !== false && !o.morphTargetInfluences;
}

function copyObjectState(dst, src) {
  dst.name = src.name;
  dst.castShadow = src.castShadow;
  dst.receiveShadow = src.receiveShadow;
  dst.renderOrder = src.renderOrder;
  dst.layers.mask = src.layers.mask;
  dst.visible = src.visible;
  dst.userData = { ...src.userData };
  dst.position.copy(src.position);
  dst.quaternion.copy(src.quaternion);
  dst.scale.copy(src.scale);
  dst.matrixAutoUpdate = src.matrixAutoUpdate;
  dst.matrix.copy(src.matrix);
  if (Object.prototype.hasOwnProperty.call(src, 'onBeforeRender')) dst.onBeforeRender = src.onBeforeRender;
  if (Object.prototype.hasOwnProperty.call(src, 'onAfterRender')) dst.onAfterRender = src.onAfterRender;
}

// One InstancedMesh per `cell` x `cell` m square of the instances' positions, sharing the source's vertex data and
// material (so the same shader pipeline) with its per-instance data split up
function chunkInstancedMesh(mesh, cell) {
  const n = mesh.count;
  const src = mesh.instanceMatrix.array;
  const cells = new Map();
  for (let i = 0; i < n; i++) {
    const key = Math.floor(src[i * 16 + 12] / cell) + ',' + Math.floor(src[i * 16 + 14] / cell);
    let ids = cells.get(key);
    if (!ids) cells.set(key, (ids = []));
    ids.push(i);
  }
  const geo0 = mesh.geometry;
  if (!geo0.boundingSphere) geo0.computeBoundingSphere();
  if (!geo0.boundingBox) geo0.computeBoundingBox();
  const attrs = Object.entries(geo0.attributes);
  const chunks = [];
  for (const ids of cells.values()) {
    const geo = new THREE.BufferGeometry();
    geo.setIndex(geo0.index);
    for (const [name, a] of attrs) {
      if (!a.isInstancedBufferAttribute) {
        geo.setAttribute(name, a);
        continue;
      }
      const s = a.itemSize;
      const arr = new a.array.constructor(ids.length * s);
      ids.forEach((id, j) => arr.set(a.array.subarray(id * s, id * s + s), j * s));
      geo.setAttribute(name, new THREE.InstancedBufferAttribute(arr, s, a.normalized, a.meshPerAttribute));
    }
    for (const g of geo0.groups) geo.addGroup(g.start, g.count, g.materialIndex);
    geo.setDrawRange(geo0.drawRange.start, geo0.drawRange.count);
    geo.boundingSphere = geo0.boundingSphere;
    geo.boundingBox = geo0.boundingBox;

    const chunk = new THREE.InstancedMesh(geo, mesh.material, ids.length);
    ids.forEach((id, j) => chunk.instanceMatrix.array.set(src.subarray(id * 16, id * 16 + 16), j * 16));
    if (mesh.instanceColor) {
      const c = mesh.instanceColor.array;
      const arr = new Float32Array(ids.length * 3);
      ids.forEach((id, j) => arr.set(c.subarray(id * 3, id * 3 + 3), j * 3));
      chunk.instanceColor = new THREE.InstancedBufferAttribute(arr, 3);
    }
    copyObjectState(chunk, mesh);
    chunk.computeBoundingSphere();
    chunks.push(chunk);
  }
  return chunks;
}

// A caster can stand in as bare positions only if its material neither moves its vertices nor cuts holes in it
function proxyableMaterial(mat) {
  return !!mat && !Array.isArray(mat) && !mat.transparent && !(mat.alphaTest > 0) && !mat.alphaMap &&
    !mat.positionNode && !mat.castShadowPositionNode && !mat.castShadowNode && !mat.alphaTestNode &&
    !mat.maskNode && !mat.maskShadowNode && !mat.depthNode && !mat.displacementMap;
}

function replaceWithChunks(mesh, cell) {
  const parent = mesh.parent;
  const chunks = mesh.isInstancedMesh ? chunkInstancedMesh(mesh, cell) : splitMergedMesh(mesh, cell);
  parent.remove(mesh);
  chunks.forEach((chunk, k) => {
    parent.add(chunk);
    // Shader precompile: every chunk shares the first chunk's pipeline (shader-warmup.js).
    if (k > 0) chunk.userData.sharesPipelineWith = chunks[0];
    chunk.updateMatrixWorld(true);
  });
  return chunks;
}

// One mesh per `cell` x `cell` m square of the triangles' centres, sharing the source's vertices and material (so the same
// shader pipeline), each with an index of its own
function splitMergedMesh(mesh, cell) {
  const { attributes, index } = mesh.geometry;
  const { position } = attributes;
  const vertex = (i) => (index ? index.getX(i) : i);
  const count = index ? index.count : position.count;
  const cells = new Map();
  for (let t = 0; t < count; t += 3) {
    const a = vertex(t), b = vertex(t + 1), c = vertex(t + 2);
    const x = (position.getX(a) + position.getX(b) + position.getX(c)) / 3;
    const z = (position.getZ(a) + position.getZ(b) + position.getZ(c)) / 3;
    const key = Math.floor(x / cell) + ',' + Math.floor(z / cell);
    let ids = cells.get(key);
    if (!ids) cells.set(key, (ids = []));
    ids.push(a, b, c);
  }
  return Array.from(cells, ([key, ids]) => {
    const geo = new THREE.BufferGeometry();
    for (const name in attributes) geo.setAttribute(name, attributes[name]);
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(ids), 1));
    geo.boundingBox = new THREE.Box3();
    for (const i of ids) geo.boundingBox.expandByPoint(_a.fromBufferAttribute(position, i));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    const part = new THREE.Mesh(geo, mesh.material);
    copyObjectState(part, mesh);
    part.userData.occlusionGroup = `merged,${cell},${key}`; // the parts in a cell share an occlusion query (occlusion-culling.js)
    return part;
  });
}

/**
 * Sets up the culling of the static city under `roots` (Object3Ds). `shadow` is the SunLightShadow whose cascade
 * cameras render the shadow stand-ins (none are made without it). Per-frame culling runs in updateSceneCulling().
 */
function setupSceneCulling(scene, roots, shadow = null) {
  scene.updateMatrixWorld(true);
  const culled = [];

  // 1. Small props & pre-chunked decals: chunked & distance culled
  const chunkable = [];
  const largeMeshes = [];
  const pushCulled = (mesh, sphere, cullDist) => {
    const maxDist = cullDist + sphere.radius;
    culled.push({
      mesh,
      x: sphere.center.x,
      y: sphere.center.y,
      z: sphere.center.z,
      r: sphere.radius,
      d: cullDist,
      maxDistSq: maxDist * maxDist
    });
  };
  for (const root of roots) {
    root.traverse((o) => {
      if (!isStaticMesh(o)) return;
      if (!o.isInstancedMesh) {
        if (o.userData.cullDistance > 0) {
          if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
          const sphere = o.geometry.boundingSphere.clone().applyMatrix4(o.matrixWorld);
          pushCulled(o, sphere, o.userData.cullDistance);
        }
        return;
      }
      if (o.count < 32 || o.count !== o.instanceMatrix.count) return;
      if (o.count * triangleCount(o.geometry) < 8000) return;
      if (!o.boundingSphere) o.computeBoundingSphere();
      if (o.boundingSphere.radius < 800) return;
      chunkable.push(o);
    });
  }
  for (const mesh of chunkable) {
    // unlit (glowing) props, like signal lenses & lamp bulbs, read from much further away at night; a mesh may also
    // set its own (userData.cullDistance)
    const glow = mesh.material.isMeshBasicNodeMaterial || mesh.material.type === 'MeshBasicNodeMaterial' ? 3 : 1;
    const cullDist = mesh.userData.cullDistance ?? Math.max(CULL_MIN, instanceSize(mesh) * CULL_PER_METRE * glow);
    if (cullDist > CULL_MAX) {
      largeMeshes.push(mesh);
      continue;
    }
    const cell = Math.min(600, Math.max(250, cullDist * 0.5));
    for (const chunk of replaceWithChunks(mesh, cell)) {
      const sphere = chunk.boundingSphere.clone().applyMatrix4(chunk.matrixWorld);
      pushCulled(chunk, sphere, cullDist);
    }
  }

  // 2. Shadow stand-ins for the big static casters
  const cams = [];
  if (shadow && typeof shadow.getCamera === 'function') {
    const count = typeof shadow.getViewportCount === 'function' ? shadow.getViewportCount() : 2;
    for (let i = 0; i < count; i++) {
      const cam = shadow.getCamera(i);
      if (cam && cam.layers) cams.push(cam);
    }
  }
  if (cams.length) {
    const instancedBySig = new Map(); // geometry signature + face side -> { geometry, material, cells: Map(key -> [matrices]) }
    const triCells = new Map(); // face side -> Map(key -> number[] world positions)
    const proxyMaterials = new Map();
    const proxyMaterial = (side) => {
      let m = proxyMaterials.get(side);
      if (!m) {
        m = new THREE.MeshBasicNodeMaterial({ side: side.side, color: 0x000000 });
        m.shadowSide = side.shadowSide;
        m.name = 'ShadowProxy';
        proxyMaterials.set(side, m);
      }
      return m;
    };
    const sideKeys = new Map();
    const sideOf = (mat) => {
      const k = mat.side + ',' + mat.shadowSide;
      let s = sideKeys.get(k);
      if (!s) sideKeys.set(k, (s = { side: mat.side, shadowSide: mat.shadowSide }));
      return s;
    };
    const cellKey = (x, z) => Math.floor(x / PROXY_CELL) * 100000 + Math.floor(z / PROXY_CELL);

    const sources = [];
    for (const root of roots) {
      root.traverse((o) => {
        if (!o.castShadow || !isStaticMesh(o) || !proxyableMaterial(o.material)) return;
        if (o.geometry.isInstancedBufferGeometry || isRefilled(o)) return;
        // Opt-ins (userData.shadowStandIn: true, or a coarser BufferGeometry to cast with): pre-chunked casters
        // (building-footprints.js) are big together, but each chunk falls under the size limits; and thin props
        // (street-details.js) cast the same shadow with far fewer triangles
        if (o.userData.shadowStandIn) {
          sources.push(o);
          return;
        }
        const tris = triangleCount(o.geometry) * (o.isInstancedMesh ? o.count : 1);
        if (tris < 8000) return;
        let radius;
        if (o.isInstancedMesh) {
          if (!o.boundingSphere) o.computeBoundingSphere();
          radius = o.boundingSphere.radius;
        } else {
          if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
          radius = o.geometry.boundingSphere.radius * o.matrixWorld.getMaxScaleOnAxis();
        }
        if (radius > 350) sources.push(o);
      });
    }

    for (const o of sources) {
      const side = sideOf(o.material);
      const geo = o.userData.shadowStandIn?.isBufferGeometry ? o.userData.shadowStandIn : o.geometry;
      if (o.isInstancedMesh) {
        const pos = geo.attributes.position;
        if (!geo.boundingBox) geo.computeBoundingBox();
        const bb = geo.boundingBox;
        const sig = [pos.count, geo.index ? geo.index.count : -1, bb.min.toArray().map((v) => v.toFixed(3)), bb.max.toArray().map((v) => v.toFixed(3)), side.side, side.shadowSide].join('|');
        let entry = instancedBySig.get(sig);
        if (!entry) {
          const g = new THREE.BufferGeometry();
          g.setIndex(geo.index);
          g.setAttribute('position', pos);
          entry = { geometry: g, material: proxyMaterial(side), cells: new Map() };
          instancedBySig.set(sig, entry);
        }
        const e = o.instanceMatrix.array;
        for (let i = 0; i < o.count; i++) {
          _wm.multiplyMatrices(o.matrixWorld, _m.fromArray(e, i * 16));
          const key = cellKey(_wm.elements[12], _wm.elements[14]);
          let list = entry.cells.get(key);
          if (!list) entry.cells.set(key, (list = []));
          list.push(..._wm.elements);
        }
      } else {
        let bySide = triCells.get(side);
        if (!bySide) triCells.set(side, (bySide = new Map()));
        const pos = geo.attributes.position;
        const idx = geo.index;
        const start = geo.drawRange.start;
        const end = Math.min(idx ? idx.count : pos.count, start + geo.drawRange.count);
        const world = new Float64Array(pos.count * 3);
        for (let i = 0; i < pos.count; i++) {
          _a.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
          world[i * 3] = _a.x;
          world[i * 3 + 1] = _a.y;
          world[i * 3 + 2] = _a.z;
        }
        for (let t = start; t + 2 < end; t += 3) {
          const i0 = idx ? idx.getX(t) : t;
          const i1 = idx ? idx.getX(t + 1) : t + 1;
          const i2 = idx ? idx.getX(t + 2) : t + 2;
          const ax = world[i0 * 3], az = world[i0 * 3 + 2], bx = world[i1 * 3], bz = world[i1 * 3 + 2], cx = world[i2 * 3], cz = world[i2 * 3 + 2];
          const key = cellKey((ax + bx + cx) / 3, (az + bz + cz) / 3);
          let list = bySide.get(key);
          if (!list) bySide.set(key, (list = []));
          list.push(ax, world[i0 * 3 + 1], az, bx, world[i1 * 3 + 1], bz, cx, world[i2 * 3 + 1], cz);
        }
      }
      o.castShadow = false;
    }

    const firstProxy = new Map(); // material + kind -> the stand-in that compiles their shared pipeline
    const addProxy = (mesh) => {
      mesh.name = 'ShadowProxy';
      mesh.layers.set(SHADOW_PROXY_LAYER);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.frustumCulled = true;
      mesh.userData.shadowProxy = true;
      const kind = mesh.material.uuid + (mesh.isInstancedMesh ? ':i' : ':m');
      if (firstProxy.has(kind)) mesh.userData.sharesPipelineWith = firstProxy.get(kind);
      else firstProxy.set(kind, mesh);
      scene.add(mesh);
    };
    for (const entry of instancedBySig.values()) {
      for (const list of entry.cells.values()) {
        const n = list.length / 16;
        const mesh = new THREE.InstancedMesh(entry.geometry, entry.material, n);
        mesh.instanceMatrix.array.set(list);
        mesh.computeBoundingSphere();
        addProxy(mesh);
      }
    }
    for (const [side, bySide] of triCells) {
      for (const list of bySide.values()) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(list, 3));
        g.computeBoundingSphere();
        addProxy(new THREE.Mesh(g, proxyMaterial(side)));
      }
    }
    for (const cam of cams) cam.layers.enable(SHADOW_PROXY_LAYER);
  }

  // Preserve the shadow stand-ins above before splitting their visible geometry.
  // These large objects stay visible at any distance and need no per-frame distance checks.
  for (const mesh of largeMeshes) {
    if (!mesh.castShadow) replaceWithChunks(mesh, STATIC_CELL);
  }
  const mergedMeshes = [];
  for (const root of roots) {
    root.traverse((o) => {
      if (!isStaticMesh(o) || o.isInstancedMesh || o.castShadow || o.userData.cullDistance > 0) return;
      if (Array.isArray(o.material) || o.material.transparent || triangleCount(o.geometry) < MERGED_TRIANGLES) return;
      if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
      if (o.geometry.boundingSphere.radius * o.matrixWorld.getMaxScaleOnAxis() > MERGED_RADIUS) mergedMeshes.push(o);
    });
  }
  for (const mesh of mergedMeshes) {
    const radius = mesh.geometry.boundingSphere.radius * mesh.matrixWorld.getMaxScaleOnAxis();
    replaceWithChunks(mesh, STATIC_CELL * 2 ** Math.max(0, Math.ceil(Math.log2(radius / MERGED_SPAN))));
  }

  state.culled = culled;

  // 4. The effects' layer in the G-buffer: opaque depth-writing objects in view (no lights, sky or transparents), less the far static meshes
  const excluded = (o) => o.isLight || (o.material && !Array.isArray(o.material) && (o.material.transparent || o.material.depthWrite === false));
  scene.traverse((o) => {
    if (o.layers.isEnabled(0) && !excluded(o)) o.layers.enable(G_BUFFER_LAYER);
  });
  const reaches = new Map();
  for (const c of culled) reaches.set(c.mesh, c);
  state.effects = [];
  const occludable = [];
  for (const root of roots) {
    root.traverse((o) => {
      if (!isStaticMesh(o) || Array.isArray(o.material) || o.material.transparent || o.material.depthWrite === false) return;
      if (isRefilled(o)) return;
      const c = reaches.get(o);
      occludable.push({ mesh: o, reach: c ? Math.sqrt(c.maxDistSq) : Infinity });
      if (c && c.d <= EFFECTS_DISTANCE) return; // hidden before it would leave the layer
      const bounds = o.isInstancedMesh ? o : o.geometry;
      if (!bounds.boundingSphere) bounds.computeBoundingSphere();
      const { center, radius } = bounds.boundingSphere.clone().applyMatrix4(o.matrixWorld);
      const reach = EFFECTS_DISTANCE + radius;
      state.effects.push({ mesh: o, x: center.x, y: center.y, z: center.z, maxDistSq: reach * reach });
    });
  }
  return occludable;
}

const state = { culled: [], effects: [] };

// Per frame (after the warm-up frame, which must see everything): hide the chunks beyond their cull distance, and leave
// the far static meshes out of what GTAO and SSR see
function updateSceneCulling(cameraPosition) {
  const { x, y, z } = cameraPosition;
  for (const c of state.culled) {
    const dx = c.x - x;
    const dy = c.y - y;
    const dz = c.z - z;
    c.mesh.visible = dx * dx + dy * dy + dz * dz < c.maxDistSq;
  }
  for (const c of state.effects) {
    const dx = c.x - x;
    const dy = c.y - y;
    const dz = c.z - z;
    if (dx * dx + dy * dy + dz * dz < c.maxDistSq) c.mesh.layers.enable(G_BUFFER_LAYER);
    else c.mesh.layers.disable(G_BUFFER_LAYER);
  }
}

/** Makes a mesh one that only the shadow maps see: the simpler shape that casts the shadow of a detailed one */
function castOnly(mesh) {
  mesh.layers.set(SHADOW_PROXY_LAYER);
  mesh.castShadow = true;
  mesh.userData.shadowProxy = true;
  return mesh;
}

export { setupSceneCulling, updateSceneCulling, castOnly, G_BUFFER_LAYER, DEFERRED_LAYER, FORWARD_LAYER };
