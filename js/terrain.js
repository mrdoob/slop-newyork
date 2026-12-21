// Ground elevation (Malabar Hill, Cumballa Hill, Pali Hill...) from js/terrain-data.js.
//
// The game's logic stays on a flat datum: physics, traffic, pedestrians, flyovers and tunnels all keep their
// street-relative heights. The hills are added when drawing: every lit material in the scene gets a vertex offset
// of terrainHeight(world x, z), and the camera is lifted by the same amount where it stands. A flyover and the
// street under it move together, so nothing that already lines up comes apart.
// Buildings are lifted the same way (corner by corner); their facades count floors from the ground under them
// (tsl-materials.js setGroundHeightNode) so window rows and shopfronts keep their places.
import * as THREE from 'three';
import { Fn, step, vec2, vec3, vec4, float, ivec2, textureLoad, positionLocal, normalLocal, modelWorldMatrix, modelWorldMatrixInverse } from 'three/tsl';
import { TERRAIN } from './terrain-data.js';

const { x0, z0, cell, w: W, h: H, scale } = TERRAIN;
const raw = typeof atob === 'function'
  ? Uint8Array.from(atob(TERRAIN.data), (c) => c.charCodeAt(0))
  : Uint8Array.from(Buffer.from(TERRAIN.data, 'base64'));
const heights = new Float32Array(W * H);
for (let i = 0; i < raw.length; i++) heights[i] = raw[i] * scale;

/** Ground height (m) above the street datum at world (x, z); 0 off the map. Bilinear, matches the GPU sampling. */
function terrainHeight(x, z) {
  const fx = (x - x0) / cell, fz = (z - z0) / cell;
  if (!(fx >= 0 && fz >= 0 && fx < W - 1 && fz < H - 1)) return 0;
  const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j, k = j * W + i;
  // linear on the two triangles of each cell (split along its x = z diagonal), as the GPU does: flat surfaces cut
  // along the same lines (tessellateForTerrain) then stay exactly flat on each other after the lift
  const h00 = heights[k], h10 = heights[k + 1], h01 = heights[k + W], h11 = heights[k + W + 1];
  return tx >= tz ? h00 + (h10 - h00) * tx + (h11 - h10) * tz : h00 + (h11 - h01) * tx + (h01 - h00) * tz;
}

let tex = null;
const TW = Math.ceil((W + 2) / 64) * 64;
function terrainTexture() {
  if (tex) return tex;
  // pad by one zero texel all round so sampling off the map reads 0
  // RGBA8 with the quarter-metre value in red (the plainest texture there is); rows padded to a multiple of 64
  // texels for WebGPU's 256-byte row steps
  const data = new Uint8Array(TW * (H + 2) * 4);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) data[((j + 1) * TW + i + 1) * 4] = raw[j * W + i];
  tex = new THREE.DataTexture(data, TW, H + 2, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

// GPU twin of terrainHeight: texel fetches (no sampler, no uv conventions) and bilinear by hand
const sampleTerrain = Fn(([xz]) => {
  const t = terrainTexture();
  const f = xz.sub(vec2(x0, z0)).div(cell).add(1.0).clamp(vec2(0.0), vec2(W, H)); // texel units, +1 for the padding
  const i = f.floor(), fr = f.sub(i);
  const at = (dx, dz) => textureLoad(t, ivec2(i.add(vec2(dx, dz)))).r.mul(255 * scale);
  const h00 = at(0, 0), h10 = at(1, 0), h01 = at(0, 1), h11 = at(1, 1);
  const upper = h00.add(h10.sub(h00).mul(fr.x)).add(h11.sub(h10).mul(fr.y)); // fx >= fz
  const lower = h00.add(h11.sub(h01).mul(fr.x)).add(h01.sub(h00).mul(fr.y));
  const s = step(fr.y, fr.x);
  return lower.add(upper.sub(lower).mul(s));
});

const wrapped = new WeakSet();
function liftMaterial(material) {
  // (a flag in userData, not just a set: material.clone() copies it, and a clone already carries the lift)
  if (wrapped.has(material) || material.userData.terrainLifted || !material.isNodeMaterial) return;
  wrapped.add(material);
  material.userData.terrainLifted = true;
  const base = material.positionNode;
  const lift = (p) => {
    const world = modelWorldMatrix.mul(vec4(p, 1.0));
    const h = sampleTerrain(world.xz);
    {
      // tilt the normal with the slope (level surfaces face up the hill's normal; walls stay as they are)
      const gx = sampleTerrain(world.xz.add(vec2(2.0, 0.0))).sub(sampleTerrain(world.xz.sub(vec2(2.0, 0.0)))).div(4.0);
      const gz = sampleTerrain(world.xz.add(vec2(0.0, 2.0))).sub(sampleTerrain(world.xz.sub(vec2(0.0, 2.0)))).div(4.0);
      const nW = modelWorldMatrix.mul(vec4(normalLocal, 0.0)).xyz;
      const tilted = vec3(nW.x.sub(gx.mul(nW.y)), nW.y, nW.z.sub(gz.mul(nW.y)));
      normalLocal.assign(modelWorldMatrixInverse.mul(vec4(tilted, 0.0)).xyz.normalize());
    }
    return p.add(modelWorldMatrixInverse.mul(vec4(0.0, h, 0.0, 0.0)).xyz);
  };
  material.positionNode = Fn(() => lift(base ? vec3(base) : positionLocal))();
  if (material.castShadowPositionNode) {
    const cs = material.castShadowPositionNode;
    material.castShadowPositionNode = Fn(() => lift(vec3(cs)))();
  }
  material.needsUpdate = true;
}

// The renderer culls with the unlifted bounds: grow them by the ground height so things on a hill aren't culled at
// the edges of the view
let maxHeight = 0;
for (let i = 0; i < heights.length; i++) if (heights[i] > maxHeight) maxHeight = heights[i];
const _c = new THREE.Vector3();
function padBounds(o) {
  if (o.isInstancedMesh || o.isBatchedMesh) {
    if (o.userData.terrainPadded) return;
    o.userData.terrainPadded = true;
    if (!o.boundingSphere) o.computeBoundingSphere();
    if (o.boundingSphere) o.boundingSphere.radius += maxHeight;
    const compute = o.computeBoundingSphere.bind(o);
    o.computeBoundingSphere = () => { compute(); if (o.boundingSphere) o.boundingSphere.radius += maxHeight; };
    return;
  }
  const g = o.geometry;
  if (!g || (g.userData && g.userData.terrainPadded)) return;
  if (!g.boundingSphere) g.computeBoundingSphere();
  if (!g.boundingSphere || !isFinite(g.boundingSphere.radius)) return;
  g.userData.terrainPadded = true;
  _c.copy(g.boundingSphere.center).applyMatrix4(o.matrixWorld);
  // the ground can rise anywhere across a big mesh; for small ones the height at its centre (plus slack) will do
  const r = g.boundingSphere.radius;
  g.boundingSphere.radius += maxHeight; // (moving things go anywhere: the same slack for all)
}

/** Lift everything drawn in `root` onto the hills. Objects with userData.noTerrain (sky, far backdrop) are left. */
// Materials drawn on geometry that already carries the lift (bakeTerrain): any other user gets a lifted clone
const bakedMaterials = new Set();
const liftedClones = new Map();
const liftedVersion = (m) => {
  if (!bakedMaterials.has(m)) { liftMaterial(m); return m; }
  let c = liftedClones.get(m);
  if (!c) { c = m.clone(); liftedClones.set(m, c); liftMaterial(c); }
  return c;
};
function applyTerrain(root) {
  // shadow stand-ins made from baked meshes (scene-culling.js copies their world-space triangles) are baked too
  root.traverse((o) => {
    if (o.name === 'ShadowProxy' && o.isMesh && !o.isInstancedMesh && !o.userData.terrainBaked) {
      o.userData.terrainBaked = true;
      bakedMaterials.add(o.material);
    }
  });
  root.traverse((o) => {
    if (o.userData && (o.userData.noTerrain || o.userData.terrainBaked)) return;
    if (!(o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.isLine || o.isPoints || o.isSprite)) return;
    if (Array.isArray(o.material)) o.material = o.material.map((m) => (m ? liftedVersion(m) : m));
    else if (o.material) o.material = liftedVersion(o.material);
    padBounds(o);
  });
}

// --- Tessellation ---------------------------------------------------------------------------------------------------
// Ground, roads, pavements and kerbs are built from long triangles; lifted at their corners only they would cut
// through the hills. Over raised ground each triangle is cut along a fixed world grid (vertical planes x, z =
// multiples of G, aligned with the height grid). Neighbours sharing an edge are cut at the same points, so no cracks;
// and the pieces grow with area, not with how thin the triangles were.
const G = cell;
// raised[j*W+i]: the height cell (i, j) has ground above the datum at some corner
const raised = new Uint8Array(W * H);
for (let j = 0; j + 1 < H; j++) for (let i = 0; i + 1 < W; i++) {
  const k = j * W + i;
  raised[k] = heights[k] > 0.05 || heights[k + 1] > 0.05 || heights[k + W] > 0.05 || heights[k + W + 1] > 0.05 ? 1 : 0;
}
function raisedIn(minX, maxX, minZ, maxZ) {
  const i0 = Math.max(0, Math.floor((minX - x0) / cell)), i1 = Math.min(W - 2, Math.floor((maxX - x0) / cell));
  const j0 = Math.max(0, Math.floor((minZ - z0) / cell)), j1 = Math.min(H - 2, Math.floor((maxZ - z0) / cell));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (raised[j * W + i]) return true;
  return false;
}
const _v = new THREE.Vector3();
// split a convex polygon (array of vertex records {x, z, d: Float32Array of attribute values}) by the plane
// coord(axis) = c into the parts below and above
const coord = (p, axis) => (axis === 'x' ? p.x : axis === 'z' ? p.z : p.x - x0 - (p.z - z0));
function cut(poly, axis, c) {
  const lo = [], hi = [];
  for (let k = 0; k < poly.length; k++) {
    const p = poly[k], q = poly[(k + 1) % poly.length];
    const pv = coord(p, axis) - c, qv = coord(q, axis) - c;
    if (pv <= 0) lo.push(p);
    if (pv >= 0) hi.push(p);
    if ((pv < 0 && qv > 0) || (pv > 0 && qv < 0)) {
      const t = pv / (pv - qv);
      const d = new Float32Array(p.d.length);
      for (let m = 0; m < d.length; m++) d[m] = p.d[m] + (q.d[m] - p.d[m]) * t;
      const r = { x: p.x + (q.x - p.x) * t, z: p.z + (q.z - p.z) * t, d };
      if (axis === 'x') r.x = c; else if (axis === 'z') r.z = c;
      lo.push(r); hi.push(r);
    }
  }
  return [lo, hi];
}
function tessellateGeometry(g, matrixWorld) {
  const pos = g.attributes.position;
  if (!pos || pos.itemSize !== 3 || g.morphAttributes.position) return null;
  const names = Object.keys(g.attributes);
  if (names.some((n) => g.attributes[n].isInterleavedBufferAttribute)) return null;
  const attrs = names.map((n) => g.attributes[n]);
  const stride = attrs.reduce((s, a) => s + a.itemSize, 0);
  const idx = g.index ? g.index.array : null;
  const triCount = Math.floor((idx ? idx.length : pos.count) / 3);
  const wx = new Float64Array(pos.count), wz = new Float64Array(pos.count);
  for (let i = 0; i < pos.count; i++) { _v.fromBufferAttribute(pos, i).applyMatrix4(matrixWorld); wx[i] = _v.x; wz[i] = _v.z; }
  const vi = (t, k) => (idx ? idx[t * 3 + k] : t * 3 + k);
  const hit = [];
  for (let t = 0; t < triCount; t++) {
    const a = vi(t, 0), b = vi(t, 1), c = vi(t, 2);
    const minX = Math.min(wx[a], wx[b], wx[c]), maxX = Math.max(wx[a], wx[b], wx[c]);
    const minZ = Math.min(wz[a], wz[b], wz[c]), maxZ = Math.max(wz[a], wz[b], wz[c]);
    // only triangles over the hills that a grid line crosses
    const da = wx[a] - x0 - (wz[a] - z0), db = wx[b] - x0 - (wz[b] - z0), dc = wx[c] - x0 - (wz[c] - z0);
    if (Math.floor((minX - x0) / G) === Math.floor((maxX - x0) / G) && Math.floor((minZ - z0) / G) === Math.floor((maxZ - z0) / G) &&
      Math.floor(Math.min(da, db, dc) / G) === Math.floor(Math.max(da, db, dc) / G)) continue;
    if (raisedIn(minX, maxX, minZ, maxZ)) hit.push(t);
  }
  if (!hit.length) return null;
  const rec = (i) => {
    const d = new Float32Array(stride);
    let o = 0;
    for (const a of attrs) { for (let c = 0; c < a.itemSize; c++) d[o + c] = a.array[i * a.itemSize + c]; o += a.itemSize; }
    return { x: wx[i], z: wz[i], d };
  };
  const outV = []; // records
  const outI = [];
  const isHit = new Uint8Array(triCount);
  for (const t of hit) isHit[t] = 1;
  // untouched triangles keep their vertices (copied once)
  const remap = new Int32Array(pos.count).fill(-1);
  const add = (r) => { outV.push(r); return outV.length - 1; };
  const emit = (poly) => {
    const base = outV.length;
    for (const p of poly) outV.push(p);
    for (let k = 1; k + 1 < poly.length; k++) outI.push(base, base + k, base + k + 1);
  };
  // halve the polygon along grid lines while the part still spans more than one grid cell over raised ground
  const sub = (poly, depth) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const i0 = Math.floor((minX - x0) / G) + 1, i1 = Math.ceil((maxX - x0) / G) - 1; // grid lines strictly inside
    const j0 = Math.floor((minZ - z0) / G) + 1, j1 = Math.ceil((maxZ - z0) / G) - 1;
    if (depth > 60 || !raisedIn(minX, maxX, minZ, maxZ)) return emit(poly);
    if (i1 < i0 && j1 < j0) {
      // within one cell: cut along its diagonal if that crosses the polygon
      let dl = Infinity, dh = -Infinity;
      for (const p of poly) { const v = coord(p, 'd'); dl = Math.min(dl, v); dh = Math.max(dh, v); }
      const k = Math.floor(dl / G) + 1;
      if (k * G >= dh) return emit(poly);
      const [lo, hi] = cut(poly, 'd', k * G);
      if (lo.length >= 3) emit(lo);
      if (hi.length >= 3) emit(hi);
      return;
    }
    const alongX = i1 - i0 >= j1 - j0;
    const m = alongX ? (i0 + i1) >> 1 : (j0 + j1) >> 1;
    const [lo, hi] = cut(poly, alongX ? 'x' : 'z', (alongX ? x0 : z0) + m * G);
    if (lo.length >= 3) sub(lo, depth + 1);
    if (hi.length >= 3) sub(hi, depth + 1);
  };
  // triangle by triangle, in order, so material groups keep their ranges
  const ranges = g.groups.length ? g.groups.map((r) => [r.start / 3, Math.min(triCount, (r.start + r.count) / 3), r.materialIndex]) : [[0, triCount, undefined]];
  const groups = [];
  for (const [t0, t1, mi] of ranges) {
    const start = outI.length;
    for (let t = t0; t < t1; t++) {
      if (!isHit[t]) {
        for (let k = 0; k < 3; k++) { const i = vi(t, k); if (remap[i] < 0) remap[i] = add(rec(i)); outI.push(remap[i]); }
        continue;
      }
      const tri = [rec(vi(t, 0)), rec(vi(t, 1)), rec(vi(t, 2))];
      if (tri.some((p) => !isFinite(p.x) || !isFinite(p.z))) emit(tri);
      else sub(tri, 0);
    }
    groups.push([start, outI.length - start, mi]);
  }
  const out = new THREE.BufferGeometry();
  let o = 0;
  for (let n = 0; n < names.length; n++) {
    const a = attrs[n], size = a.itemSize;
    const arr = new a.array.constructor(outV.length * size);
    for (let v = 0; v < outV.length; v++) for (let c = 0; c < size; c++) arr[v * size + c] = outV[v].d[o + c];
    out.setAttribute(names[n], new THREE.BufferAttribute(arr, size, a.normalized));
    o += size;
  }
  out.setIndex(new THREE.BufferAttribute(outV.length > 65535 ? new Uint32Array(outI) : new Uint16Array(outI), 1));
  if (g.groups.length) for (const [st, n, mi] of groups) out.addGroup(st, n, mi);
  out.userData = { ...g.userData };
  out.computeBoundingSphere();
  tessStats.tris += outI.length / 3 - triCount;
  return out;
}

const tessStats = { tris: 0 };
/** Split the long triangles of the static meshes under `roots` that lie over the hills (run before shadow set-up). */
function tessellateForTerrain(roots) {
  const done = new Map();
  for (const root of roots) {
    root.updateMatrixWorld(true);
    root.traverse((o) => {
      if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || o.isBatchedMesh || !o.geometry) return;
      if (o.userData.terrainTessellated) return;
      o.userData.terrainTessellated = true;
      const g = o.geometry;
      // buildings are small (corner lifts are enough) and their facade shaders read whole walls: never cut
      if (g.attributes.facadeWall || g.attributes.shopWall || /Building|Storefront/.test(o.name)) return;
      if (done.has(g)) { if (done.get(g)) o.geometry = done.get(g); return; }
      const t = tessellateGeometry(g, o.matrixWorld);
      done.set(g, t);
      if (t) o.geometry = t;
    });
  }
  // bake the lift into the static meshes' vertices (each mesh gets geometry of its own)
  const users = new Map();
  const inv = new THREE.Matrix4();
  for (const root of roots) root.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || o.isBatchedMesh || !o.geometry || !o.geometry.attributes.position) return;
    if (o.userData.noTerrain || o.userData.terrainBaked) return; // (roots can nest: bake each mesh once)
    let g = o.geometry;
    if (users.has(g)) g = o.geometry = g.clone();
    users.set(g, o);
    const p = g.attributes.position;
    if (p.isInterleavedBufferAttribute) return;
    inv.copy(o.matrixWorld).invert();
    let any = false;
    for (let i = 0; i < p.count; i++) {
      _v.fromBufferAttribute(p, i).applyMatrix4(o.matrixWorld);
      const h = terrainHeight(_v.x, _v.z);
      if (!h) continue;
      _v.y += h;
      _v.applyMatrix4(inv);
      p.setXYZ(i, _v.x, _v.y, _v.z);
      any = true;
    }
    if (any) { p.needsUpdate = true; g.computeBoundingSphere(); g.computeBoundingBox(); }
    o.userData.terrainBaked = true;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) bakedMaterials.add(m);
  });
  console.log(`[terrain] tessellation added ${tessStats.tris} triangles`);
}

export { terrainTexture, x0 as TX0, z0 as TZ0, TW, terrainHeight, applyTerrain, tessellateForTerrain, sampleTerrain, TERRAIN };
