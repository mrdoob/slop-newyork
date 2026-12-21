import * as THREE from 'three/webgpu';
import { LANDMARK_SITES, onPeninsula } from './city-config.js';
import { batchStaticGroupMeshes } from './batching.js';

// South Mumbai's landmarks as simple procedural stand-ins, each fitted to its real footprint (city-config.js
// LANDMARK_SITES, from OpenStreetMap) and turned to the footprint's long axis:
// - Gateway of India (1924): the yellow-basalt triumphal arch on Apollo Bunder, facing the harbour
// - Taj Mahal Palace Hotel (1903): stone wings with red-domed corner towers round its great central dome
// - Chhatrapati Shivaji Maharaj Terminus (1888): the Gothic railway terminus, its ribbed central dome and spired wings
// - Rajabai Clock Tower (1878): the 85 m Gothic clock tower over the University's Fort campus
// Each is GLTF-ready: give LANDMARK_MODELS[id] a URL and the model is loaded, fitted into the same footprint and
// height, and swapped in for the stand-in (which stays up until it arrives, or if it fails).

const LANDMARK_MODELS = {
  gateway: null, // e.g. './assets/landmarks/gateway-of-india.glb'
  taj: null,
  csmt: null,
  rajabai: null
};

// Principal frame of a footprint ring (flat [x, z, ...]): centre, angle of the long axis, extents along it and across
function footprintFrame(site) {
  const r = site.ring || [];
  const pts = [];
  for (let i = 0; i + 1 < r.length; i += 2) pts.push([r[i], r[i + 1]]);
  if (pts.length < 3) return { cx: site.x, cz: site.z, angle: 0, w: site.w, d: site.d };
  const mx = pts.reduce((t, p) => t + p[0], 0) / pts.length, mz = pts.reduce((t, p) => t + p[1], 0) / pts.length;
  let sxx = 0, szz = 0, sxz = 0;
  for (const [x, z] of pts) { sxx += (x - mx) ** 2; szz += (z - mz) ** 2; sxz += (x - mx) * (z - mz); }
  const phi = 0.5 * Math.atan2(2 * sxz, sxx - szz); // long axis direction (x, z) = (cos phi, sin phi)
  const ux = Math.cos(phi), uz = Math.sin(phi);
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [x, z] of pts) {
    const u = (x - mx) * ux + (z - mz) * uz, v = -(x - mx) * uz + (z - mz) * ux;
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
  // three.js rotation.y = angle turns local +x onto (cos angle, -sin angle): local +x along the long axis
  return { cx: mx + cu * ux - cv * uz, cz: mz + cu * uz + cv * ux, angle: -phi, w: u1 - u0, d: v1 - v0 };
}

// Local +z of a frame: flip the frame so it faces the sea (or the open side) when `towardsWater`
function faceWater(f) {
  const fwd = (a) => ({ x: Math.sin(a), z: Math.cos(a) }); // local +z in world for rotation.y = a
  const probe = (a, dist) => {
    const v = fwd(a);
    return onPeninsula(f.cx + v.x * dist, f.cz + v.z * dist) ? 0 : 1;
  };
  const score = (a) => probe(a, 60) + probe(a, 120) + probe(a, 200);
  if (score(f.angle + Math.PI) > score(f.angle)) f.angle += Math.PI;
  return f;
}

function buildLandmarks(scene) {
  const group = new THREE.Group();
  group.name = 'MumbaiLandmarks';
  const colliders = [];

  const basaltMat = new THREE.MeshStandardNodeMaterial({ color: 0xc8a467, roughness: 0.82 }); // Kharodi yellow basalt
  const stoneMat = new THREE.MeshStandardNodeMaterial({ color: 0xd9c9a7, roughness: 0.78 }); // dressed buff stone
  const ochreMat = new THREE.MeshStandardNodeMaterial({ color: 0xbf9157, roughness: 0.8 }); // CSMT sandstone
  const greyStoneMat = new THREE.MeshStandardNodeMaterial({ color: 0x8c8679, roughness: 0.82 }); // blue-grey basalt
  const redDomeMat = new THREE.MeshStandardNodeMaterial({ color: 0xa8432a, roughness: 0.55, metalness: 0.1 });
  const slateMat = new THREE.MeshStandardNodeMaterial({ color: 0x4f5a5c, roughness: 0.6, metalness: 0.2 });
  const copperMat = new THREE.MeshStandardNodeMaterial({ color: 0x5b8a74, roughness: 0.5, metalness: 0.35 });
  const clockMat = new THREE.MeshStandardNodeMaterial({ color: 0xf4efe2, roughness: 0.4, emissive: 0x3a3220 });
  const darkMat = new THREE.MeshStandardNodeMaterial({ color: 0x1d1a17, roughness: 0.9 }); // arch voids, windows

  function box(parent, mat, x, y, z, w, h, d) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y + h / 2, z);
    m.castShadow = true;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  function cyl(parent, mat, x, y, z, r0, r1, h, seg = 8) {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r0, r1, h, seg), mat);
    m.position.set(x, y + h / 2, z);
    m.castShadow = true;
    parent.add(m);
    return m;
  }
  function dome(parent, mat, x, y, z, r, squash = 1, seg = 16) {
    const m = new THREE.Mesh(new THREE.SphereGeometry(r, seg, Math.ceil(seg / 2), 0, Math.PI * 2, 0, Math.PI / 2), mat);
    m.scale.y = squash;
    m.position.set(x, y, z);
    m.castShadow = true;
    parent.add(m);
    return m;
  }
  function cone(parent, mat, x, y, z, r, h, seg = 4) {
    const m = new THREE.Mesh(new THREE.ConeGeometry(r, h, seg), mat);
    m.position.set(x, y + h / 2, z);
    if (seg === 4) m.rotation.y = Math.PI / 4;
    m.castShadow = true;
    parent.add(m);
    return m;
  }

  // A landmark: its frame's group, an oriented collider, and (when LANDMARK_MODELS has one) the glTF swap
  function place(id, siteName, build, { height, water = false, minW = 10, minD = 10 } = {}) {
    const s = LANDMARK_SITES[siteName];
    if (!s) return null;
    let f = footprintFrame(s);
    if (water) f = faceWater(f);
    f.w = Math.max(minW, f.w);
    f.d = Math.max(minD, f.d);
    const g = new THREE.Group();
    g.name = siteName;
    g.position.set(f.cx, 0.22, f.cz);
    g.rotation.y = f.angle;
    build(g, f.w, f.d);
    group.add(g);
    const cs = Math.cos(f.angle), sn = Math.sin(f.angle);
    const ex = Math.abs(cs) * f.w / 2 + Math.abs(sn) * f.d / 2, ez = Math.abs(sn) * f.w / 2 + Math.abs(cs) * f.d / 2;
    colliders.push({
      minX: f.cx - ex, maxX: f.cx + ex, minZ: f.cz - ez, maxZ: f.cz + ez, minY: 0, maxY: height,
      obb: { cx: f.cx, cz: f.cz, hx: f.w / 2, hz: f.d / 2, cs, sn }, landmark: id
    });
    // batch the stand-in's meshes by material, unless a model will replace them
    if (LANDMARK_MODELS[id]) loadModel(LANDMARK_MODELS[id], g, f, height);
    else batchStaticGroupMeshes(g);
    return { group: g, frame: f };
  }

  // ---- Gateway of India: a 26 m arch between four octagonal turrets, halls either side, facing the harbour -------
  place('gateway', 'Gateway of India', (g, W, D) => {
    const w = Math.min(W, 30), d = Math.min(D, 18);
    const H = 26;
    const pierW = w * 0.3;
    // the two great piers and the attic over the 15 m arch
    for (const sx of [-1, 1]) box(g, basaltMat, sx * (w / 2 - pierW / 2), 0, 0, pierW, H * 0.62, d);
    box(g, basaltMat, 0, H * 0.5, 0, w, H * 0.5, d);
    box(g, darkMat, 0, 0, 0, w - 2 * pierW + 0.02, H * 0.48, d * 0.55); // shadowed vault
    // pointed head of the arch
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.01, (w - 2 * pierW) / 2, H * 0.14, 4, 1), darkMat);
    head.position.set(0, H * 0.55, 0);
    head.rotation.y = Math.PI / 4;
    head.scale.z = 0.4;
    g.add(head);
    // corner turrets with chhatri domes, the parapet & the hidden central dome
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      cyl(g, basaltMat, sx * (w / 2 - 1.6), 0, sz * (d / 2 - 1.6), 1.9, 2.1, H + 2, 8);
      dome(g, basaltMat, sx * (w / 2 - 1.6), H + 2, sz * (d / 2 - 1.6), 2.0, 1.3, 10);
      cone(g, basaltMat, sx * (w / 2 - 1.6), H + 4.4, sz * (d / 2 - 1.6), 0.3, 1.6, 6);
    }
    box(g, basaltMat, 0, H, 0, w - 4, 1.2, d - 4);
    dome(g, basaltMat, 0, H + 1.2, 0, Math.min(w, d) * 0.28, 0.7, 16);
    // side halls (each seats 600: the arcaded wings to either side)
    for (const sx of [-1, 1]) {
      box(g, basaltMat, sx * (w / 2 + 5), 0, 0, 10, 12, d * 0.7);
      for (let k = -1; k <= 1; k++) box(g, darkMat, sx * (w / 2 + 5) + k * 2.8, 1, d * 0.35 + 0.02, 1.6, 6, 0.1);
    }
  }, { height: 30, water: true, minW: 24, minD: 15 });

  // ---- Taj Mahal Palace: stone wings round a central dome, red-domed corner towers -----------------------------------
  place('taj', 'Taj Mahal Palace Hotel', (g, W, D) => {
    const H = 32;
    const wing = Math.min(22, D * 0.45);
    // the front range along the long axis and the two side wings back from it (a U opening landward)
    box(g, stoneMat, 0, 0, D / 2 - wing / 2, W, H, wing);
    for (const sx of [-1, 1]) box(g, stoneMat, sx * (W / 2 - wing / 2), 0, -wing / 2 + 1, wing, H, D - wing);
    // bands of windows (dark recesses) on the sea front
    for (let f = 0; f < 6; f++) {
      for (let x = -W / 2 + 4; x <= W / 2 - 4; x += 5) box(g, darkMat, x, 3 + f * 4.9, D / 2 + 0.02, 1.4, 2.4, 0.1);
    }
    // the great central dome on its drum, with a lantern
    cyl(g, stoneMat, 0, H, D / 2 - wing / 2, 11, 11, 8, 16);
    dome(g, redDomeMat, 0, H + 8, D / 2 - wing / 2, 11, 1.25, 20);
    cyl(g, stoneMat, 0, H + 21.5, D / 2 - wing / 2, 1.4, 1.6, 5, 8);
    cone(g, redDomeMat, 0, H + 26.5, D / 2 - wing / 2, 1.6, 4, 8);
    // corner towers with red domes
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const x = sx * (W / 2 - 4), z = sz > 0 ? D / 2 - 4 : -D / 2 + 4;
      box(g, stoneMat, x, 0, z, 8, H + 6, 8);
      dome(g, redDomeMat, x, H + 6, z, 4.6, 1.3, 14);
    }
  }, { height: 60, water: true, minW: 60, minD: 40 });

  // ---- Chhatrapati Shivaji Maharaj Terminus: Gothic front range, central dome, spired wings ----------------------------
  place('csmt', 'Chhatrapati Shivaji Maharaj Terminus', (g, W, D) => {
    const H = 22;
    const depth = Math.min(28, D * 0.5);
    // the main range on the front of the footprint and the wings returning back from its ends
    box(g, ochreMat, 0, 0, D / 2 - depth / 2, W * 0.7, H, depth);
    for (const sx of [-1, 1]) {
      box(g, ochreMat, sx * (W * 0.35 - depth / 2), 0, 0, depth, H - 3, D * 0.9);
      // gabled wing ends with turrets & spires
      for (const sz of [-1, 1]) {
        const x = sx * (W * 0.35 - depth / 2) + sx * (depth / 2 - 2.5), z = sz * (D * 0.45 - 2.5);
        cyl(g, greyStoneMat, x, 0, z, 2.2, 2.4, H + 4, 8);
        cone(g, slateMat, x, H + 4, z, 2.6, 9, 8);
      }
    }
    // bands of pointed windows
    for (let f = 0; f < 3; f++) {
      for (let x = -W * 0.33; x <= W * 0.33; x += 4.2) box(g, darkMat, x, 2.5 + f * 6.4, D / 2 + 0.02, 1.6, 3.6, 0.1);
    }
    // steep slate roofs
    const roof = new THREE.Mesh(new THREE.CylinderGeometry(0.01, depth * 0.62, W * 0.7, 3, 1), slateMat);
    roof.rotation.z = Math.PI / 2;
    roof.scale.set(0.55, 1, 1);
    roof.position.set(0, H + depth * 0.15, D / 2 - depth / 2);
    roof.castShadow = true;
    g.add(roof);
    // the central tower & ribbed dome with the Statue of Progress on top
    const cz = D / 2 - depth / 2;
    box(g, ochreMat, 0, 0, cz, 18, H + 10, 18);
    cyl(g, greyStoneMat, 0, H + 10, cz, 8.5, 8.5, 6, 8);
    dome(g, copperMat, 0, H + 16, cz, 8.5, 1.5, 8);
    cyl(g, stoneMat, 0, H + 28.5, cz, 0.9, 1.2, 4, 8);
    cyl(g, stoneMat, 0, H + 32.5, cz, 0.35, 0.5, 3.2, 6);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) cone(g, slateMat, sx * 8, H + 10, cz + sz * 8, 1.6, 7, 6);
  }, { height: 55, minW: 90, minD: 40 });

  // ---- Rajabai Clock Tower: square stages narrowing to an octagonal lantern & spire, clock faces at 56 m ----------
  place('rajabai', 'Rajabai Clock Tower', (g, W, D) => {
    const s = Math.max(8, Math.min(W, D, 11));
    box(g, greyStoneMat, 0, 0, 0, s, 30, s);
    box(g, ochreMat, 0, 30, 0, s * 0.86, 18, s * 0.86);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) cone(g, greyStoneMat, sx * s * 0.43, 48, sz * s * 0.43, 0.9, 6, 6);
    box(g, greyStoneMat, 0, 48, 0, s * 0.74, 12, s * 0.74);
    // clock faces on all four sides
    const r = s * 0.27;
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2;
      const face = new THREE.Mesh(new THREE.CircleGeometry(r, 24), clockMat);
      face.position.set(Math.sin(a) * (s * 0.37 + 0.03), 54, Math.cos(a) * (s * 0.37 + 0.03));
      face.rotation.y = a;
      g.add(face);
    }
    cyl(g, ochreMat, 0, 60, 0, s * 0.3, s * 0.34, 9, 8);
    cone(g, greyStoneMat, 0, 69, 0, s * 0.32, 16, 8);
  }, { height: 85, minW: 8, minD: 8 });

  scene.add(group);
  return { group, colliders };
}

// Load a glTF model into a landmark's frame: scaled uniformly to fit the footprint (and the given height), centred
// on it and standing on the ground; the procedural stand-in is removed once the model is in
async function loadModel(url, g, f, height) {
  try {
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const gltf = await new GLTFLoader().loadAsync(url);
    const model = gltf.scene;
    const bb = new THREE.Box3().setFromObject(model);
    const size = bb.getSize(new THREE.Vector3());
    const k = Math.min(f.w / Math.max(size.x, 1e-3), f.d / Math.max(size.z, 1e-3), height / Math.max(size.y, 1e-3));
    model.scale.setScalar(k);
    const c = bb.getCenter(new THREE.Vector3());
    model.position.set(-c.x * k, -bb.min.y * k, -c.z * k);
    model.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    g.clear();
    g.add(model);
  } catch (e) {
    console.warn(`[landmarks] ${url}: ${e.message}; keeping the procedural stand-in`);
  }
}

// The engine's park-lawn hook (a raised lawn that cameras, trees & the player stand on): none in Mumbai
const bryantParkLawn = null;

export { buildLandmarks, bryantParkLawn, LANDMARK_MODELS, footprintFrame };
