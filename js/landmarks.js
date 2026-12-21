import * as THREE from 'three/webgpu';
import { LANDMARK_SITES, onPeninsula } from './city-config.js';
import { batchStaticGroupMeshes } from './batching.js';

// South Mumbai's landmarks as simple procedural stand-ins, each fitted to its real footprint (city-config.js
// LANDMARK_SITES, from OpenStreetMap) and turned to the footprint's long axis:
// - Gateway of India (1924): the yellow-basalt triumphal arch on Apollo Bunder, facing the harbour
// - Taj Mahal Palace Hotel (1903): stone wings with red-domed corner towers round its great central dome
// - Chhatrapati Shivaji Maharaj Terminus (1888): the Gothic railway terminus, its ribbed central dome and spired wings
// - Rajabai Clock Tower (1878): the 85 m Gothic clock tower over the University's Fort campus
// - Flora Fountain (1864) at Hutatma Chowk, the Asiatic Society's Town Hall (1833) on Horniman Circle, the Bombay
//   High Court (1878), the BSE's Phiroze Jeejeebhoy Towers (1980) and Wankhede Stadium
// - Further north: Haji Ali Dargah on its islet with the causeway, Mahalaxmi Temple, Siddhivinayak Temple in
//   Prabhadevi, Mount Mary Basilica and Bandra Fort (Castella de Aguada) on Land's End
// Each is GLTF-ready: give LANDMARK_MODELS[id] a URL and the model is loaded, fitted into the same footprint and
// height, and swapped in for the stand-in (which stays up until it arrives, or if it fails).

const LANDMARK_MODELS = {
  gateway: null, // e.g. './assets/landmarks/gateway-of-india.glb'
  taj: null,
  csmt: null,
  rajabai: null,
  flora: null,
  asiatic: null,
  highcourt: null,
  bse: null,
  wankhede: null,
  hajiali: null,
  mahalaxmi: null,
  siddhivinayak: null,
  mountmary: null,
  bandrafort: null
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

  const whiteMat = new THREE.MeshStandardNodeMaterial({ color: 0xf1eee6, roughness: 0.6 }); // whitewash & marble
  const goldMat = new THREE.MeshStandardNodeMaterial({ color: 0xd4a537, roughness: 0.35, metalness: 0.75 });
  const concreteMat = new THREE.MeshStandardNodeMaterial({ color: 0xa8a39a, roughness: 0.85 });
  const glassMat = new THREE.MeshStandardNodeMaterial({ color: 0x2c3a45, roughness: 0.15, metalness: 0.6 });
  const turfMat = new THREE.MeshStandardNodeMaterial({ color: 0x4f8a3a, roughness: 0.9 });
  const waterMat = new THREE.MeshStandardNodeMaterial({ color: 0x5c8fa0, roughness: 0.1, metalness: 0.2 });
  const roofMat = new THREE.MeshStandardNodeMaterial({ color: 0xe9ecef, roughness: 0.5, metalness: 0.3 });
  const ruinMat = new THREE.MeshStandardNodeMaterial({ color: 0x77705f, roughness: 0.95 });

  // ---- Flora Fountain: a stepped octagonal basin, a carved pedestal and the goddess Flora on top ---------------------
  place('flora', 'Flora Fountain', (g) => {
    cyl(g, greyStoneMat, 0, 0, 0, 7.2, 7.6, 0.5, 8);
    cyl(g, stoneMat, 0, 0.5, 0, 6.4, 6.6, 0.8, 8);
    cyl(g, waterMat, 0, 1.25, 0, 5.8, 5.8, 0.1, 8);
    cyl(g, stoneMat, 0, 0.5, 0, 2.4, 2.8, 3.2, 8);
    cyl(g, whiteMat, 0, 3.7, 0, 1.8, 2.2, 1.0, 8); // carved tier with the four seasons
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2 + Math.PI / 4;
      cyl(g, whiteMat, Math.sin(a) * 2.3, 3.7, Math.cos(a) * 2.3, 0.35, 0.45, 1.6, 6);
    }
    cyl(g, stoneMat, 0, 4.7, 0, 1.0, 1.4, 1.6, 8);
    cyl(g, whiteMat, 0, 6.3, 0, 0.42, 0.55, 1.9, 8); // Flora
    dome(g, whiteMat, 0, 8.2, 0, 0.42, 1.2, 8);
  }, { height: 9, minW: 14, minD: 14 });

  // ---- Asiatic Society (Town Hall): a long Neoclassical front, a portico of eight Doric columns over 30 steps ----
  place('asiatic', 'Asiatic Society', (g, W, D) => {
    const w = Math.max(60, W * 0.95), d = Math.max(24, D * 0.75), H = 18;
    box(g, stoneMat, 0, 0, 0, w, H, d);
    box(g, whiteMat, 0, H, 0, w + 0.6, 1.2, d + 0.6); // cornice
    // the grand stair & portico on the long front (local +z)
    for (let k = 0; k < 10; k++) box(g, greyStoneMat, 0, k * 0.5, d / 2 + 10 - k, 34, 0.5, 2.2);
    box(g, stoneMat, 0, 5, d / 2 + 2.5, 34, 0.6, 7);
    for (let k = 0; k < 8; k++) cyl(g, whiteMat, -15 + (k * 30) / 7, 5.6, d / 2 + 4.6, 0.9, 1.0, H - 4.4, 12);
    box(g, whiteMat, 0, H, d / 2 + 3.4, 35, 1.8, 7.2); // entablature
    const ped = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 18, 5, 3, 1), whiteMat);
    ped.rotation.set(Math.PI / 2, 0, Math.PI / 2);
    ped.scale.set(1, 1, 0.42);
    ped.position.set(0, H + 3.4, d / 2 + 3.4);
    g.add(ped);
    for (let f = 0; f < 2; f++) for (let x = -w / 2 + 4; x <= w / 2 - 4; x += 5) if (Math.abs(x) > 18) box(g, darkMat, x, 3 + f * 7, d / 2 + 0.02, 1.6, 3.4, 0.1);
  }, { height: 26, minW: 60, minD: 30 });

  // ---- Bombay High Court: a long Gothic range, arcaded, with a tall central tower between octagonal turrets -------
  place('highcourt', 'Bombay High Court', (g, W, D) => {
    const w = Math.max(120, W * 0.95), d = Math.max(22, Math.min(30, D * 0.6)), H = 24;
    box(g, greyStoneMat, 0, 0, 0, w, H, d);
    const roof = new THREE.Mesh(new THREE.CylinderGeometry(0.01, d * 0.62, w, 3, 1), slateMat);
    roof.rotation.z = Math.PI / 2;
    roof.scale.set(0.5, 1, 1);
    roof.position.set(0, H + d * 0.14, 0);
    roof.castShadow = true;
    g.add(roof);
    for (let f = 0; f < 4; f++) for (let x = -w / 2 + 3; x <= w / 2 - 3; x += 3.6) box(g, darkMat, x, 1.5 + f * 5.6, d / 2 + 0.02, 1.4, 3.4, 0.1);
    // central tower with Justice & Mercy, its four turrets and a steep pyramid roof
    box(g, greyStoneMat, 0, 0, 0, 14, H + 22, 14);
    cone(g, slateMat, 0, H + 22, 0, 10, 14, 4);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      cyl(g, ochreMat, sx * 7.5, 0, sz * 7.5, 1.6, 1.8, H + 26, 8);
      cone(g, slateMat, sx * 7.5, H + 26, sz * 7.5, 1.9, 6, 8);
    }
    for (const sx of [-1, 1]) {
      cyl(g, ochreMat, sx * (w / 2 - 2), 0, d / 2 - 2, 2.2, 2.4, H + 6, 8);
      cone(g, slateMat, sx * (w / 2 - 2), H + 6, d / 2 - 2, 2.6, 7, 8);
    }
  }, { height: 52, minW: 120, minD: 22 });

  // ---- BSE (Phiroze Jeejeebhoy Towers): a 29-storey concrete tower with ribbed faces, on a podium -----------------
  place('bse', 'Bombay Stock Exchange', (g, W, D) => {
    const s = Math.max(26, Math.min(36, Math.min(W, D)));
    box(g, concreteMat, 0, 0, 0, s + 10, 9, s + 10);
    box(g, concreteMat, 0, 9, 0, s, 104, s);
    // the deep vertical fins & recessed glass between them
    for (let k = -3; k <= 3; k++) {
      for (const [x, z, w, d] of [[k * s / 7, s / 2, 0.9, 1.6], [k * s / 7, -s / 2, 0.9, 1.6], [s / 2, k * s / 7, 1.6, 0.9], [-s / 2, k * s / 7, 1.6, 0.9]]) box(g, concreteMat, x, 9, z, w, 104, d);
    }
    box(g, glassMat, 0, 9.5, 0, s - 0.6, 103, s + 0.4);
    box(g, glassMat, 0, 9.5, 0, s + 0.4, 103, s - 0.6);
    box(g, concreteMat, 0, 113, 0, s * 0.55, 9, s * 0.55); // plant room & antenna base
    cyl(g, concreteMat, 0, 122, 0, 0.4, 0.6, 12, 6);
  }, { height: 134, minW: 30, minD: 30 });

  // ---- Wankhede Stadium: the bowl of stands round the cricket ground, sail canopies & six floodlight towers -------
  place('wankhede', 'Wankhede Stadium', (g, W, D) => {
    const rx = Math.max(80, W / 2 - 4), rz = Math.max(70, D / 2 - 4);
    const field = new THREE.Mesh(new THREE.CircleGeometry(1, 48), turfMat);
    field.rotation.x = -Math.PI / 2;
    field.scale.set(rx * 0.68, rz * 0.68, 1);
    field.position.y = 0.05;
    g.add(field);
    box(g, new THREE.MeshStandardNodeMaterial({ color: 0xc2a27a, roughness: 0.9 }), 0, 0.06, 0, 3, 0.05, 20); // the pitch
    const seg = 36;
    for (let k = 0; k < seg; k++) {
      const a = (k / seg) * Math.PI * 2, a2 = ((k + 1) / seg) * Math.PI * 2;
      const mid = (a + a2) / 2;
      for (let tier = 0; tier < 4; tier++) {
        const f = 0.72 + tier * 0.075;
        const x = Math.cos(mid) * rx * f, z = Math.sin(mid) * rz * f;
        const len = Math.hypot(Math.cos(a2) - Math.cos(a), Math.sin(a2) - Math.sin(a)) * Math.max(rx, rz) * f;
        const m = new THREE.Mesh(new THREE.BoxGeometry(len + 1, 3 + tier * 5, 7), tier % 2 ? whiteMat : concreteMat);
        m.position.set(x, (3 + tier * 5) / 2, z);
        m.rotation.y = -mid + Math.PI / 2;
        m.castShadow = true;
        m.receiveShadow = true;
        g.add(m);
      }
      // the white sail roofs over the upper tiers
      const r = new THREE.Mesh(new THREE.BoxGeometry(Math.max(rx, rz) * 0.2, 0.5, 16), roofMat);
      r.position.set(Math.cos(mid) * rx * 0.94, 28, Math.sin(mid) * rz * 0.94);
      r.rotation.set(0.12, -mid + Math.PI / 2, 0);
      g.add(r);
    }
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.3;
      const x = Math.cos(a) * rx * 1.02, z = Math.sin(a) * rz * 1.02;
      cyl(g, concreteMat, x, 0, z, 0.9, 1.3, 58, 8);
      box(g, clockMat, x, 58, z, 9, 5, 1.2);
    }
  }, { height: 64, minW: 160, minD: 140 });

  // ---- Haji Ali Dargah: the white mosque & tomb on its islet off Worli, the causeway back to the shore ------------
  const haji = place('hajiali', 'Haji Ali Dargah', (g, W, D) => {
    const w = Math.max(40, W), d = Math.max(34, D);
    box(g, greyStoneMat, 0, -3.2, 0, w + 24, 3.4, d + 24); // the islet's sea wall & plinth
    box(g, whiteMat, 0, 0, 0, w, 9, d);
    for (let x = -w / 2 + 3; x <= w / 2 - 3; x += 4) box(g, darkMat, x, 1, d / 2 + 0.02, 2, 5, 0.1);
    cyl(g, whiteMat, 0, 9, 0, 7, 7, 5, 16);
    dome(g, whiteMat, 0, 14, 0, 7, 1.35, 20);
    cone(g, goldMat, 0, 23.4, 0, 0.6, 3, 8);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      cyl(g, whiteMat, sx * (w / 2 - 2), 0, sz * (d / 2 - 2), 1.3, 1.6, 26, 12); // minarets
      dome(g, whiteMat, sx * (w / 2 - 2), 26, sz * (d / 2 - 2), 1.4, 1.5, 10);
    }
    for (const sx of [-1, 1]) { dome(g, whiteMat, sx * w * 0.28, 9, 0, 3.4, 1.2, 14); }
  }, { height: 30, minW: 40, minD: 34 });
  if (haji) {
    // causeway to the nearest shore, a walkway just above high tide
    const f = haji.frame;
    let best = null;
    for (let k = 0; k < 32; k++) {
      const a = (k / 32) * Math.PI * 2;
      for (let dist = 30; dist < 1200; dist += 10) {
        if (onPeninsula(f.cx + Math.sin(a) * dist, f.cz + Math.cos(a) * dist)) {
          if (!best || dist < best.dist) best = { a, dist };
          break;
        }
      }
    }
    if (best && best.dist > 40) {
      const len = best.dist + 6;
      const cw = new THREE.Mesh(new THREE.BoxGeometry(4.5, 1.2, len), greyStoneMat);
      cw.position.set(f.cx + Math.sin(best.a) * len / 2, -0.75, f.cz + Math.cos(best.a) * len / 2);
      cw.rotation.y = best.a;
      cw.receiveShadow = true;
      group.add(cw);
    }
  }

  // ---- Mahalaxmi Temple: whitewashed halls under three tapering shikharas, saffron flags ---------------------------
  const saffronMat = new THREE.MeshStandardNodeMaterial({ color: 0xe07a1f, roughness: 0.7 });
  const shikhara = (g, x, z, r, h) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.18, r, h, 8, 6), whiteMat);
    m.position.set(x, 8 + h / 2, z);
    m.castShadow = true;
    g.add(m);
    dome(g, goldMat, x, 8 + h, z, r * 0.25, 1, 8);
    cone(g, goldMat, x, 8 + h + r * 0.2, z, r * 0.08, r * 0.6, 6);
    box(g, saffronMat, x + 0.6, 8 + h + r * 0.6, z, 1.4, 0.9, 0.05);
  };
  place('mahalaxmi', 'Mahalaxmi Temple', (g, W, D) => {
    const w = Math.max(24, W * 0.8), d = Math.max(18, D * 0.8);
    box(g, whiteMat, 0, 0, 0, w, 8, d);
    shikhara(g, 0, 0, 5, 16);
    shikhara(g, -w * 0.3, 0, 3, 10);
    shikhara(g, w * 0.3, 0, 3, 10);
  }, { height: 28, minW: 24, minD: 18 });

  // ---- Siddhivinayak Temple: the octagonal shrine with its gold-plated central dome and ring of small domes ---------
  place('siddhivinayak', 'Siddhivinayak Temple', (g, W, D) => {
    const s = Math.max(22, Math.min(W, D) * 0.85);
    box(g, whiteMat, 0, 0, 0, s, 12, s);
    box(g, stoneMat, 0, 12, 0, s * 0.8, 6, s * 0.8);
    cyl(g, whiteMat, 0, 18, 0, s * 0.22, s * 0.25, 4, 8);
    dome(g, goldMat, 0, 22, 0, s * 0.22, 1.5, 16);
    cone(g, goldMat, 0, 22 + s * 0.3, 0, 0.5, 3.5, 8);
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      dome(g, goldMat, Math.sin(a) * s * 0.36, 18, Math.cos(a) * s * 0.36, 1.7, 1.4, 10);
    }
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) dome(g, goldMat, sx * s * 0.44, 12, sz * s * 0.44, 1.5, 1.3, 10);
  }, { height: 32, minW: 22, minD: 22 });

  // ---- Mount Mary Basilica: a Gothic-revival church with twin spired towers on the west front -----------------------
  place('mountmary', 'Mount Mary Basilica', (g, W, D) => {
    const w = Math.max(18, Math.min(W, D)), d = Math.max(40, Math.max(W, D));
    // nave along local +x (the frame's long axis), the towers at its +x end
    box(g, whiteMat, 0, 0, 0, d * 0.8, 14, w * 0.7);
    const roof = new THREE.Mesh(new THREE.CylinderGeometry(0.01, w * 0.5, d * 0.8, 3, 1), slateMat);
    roof.rotation.z = Math.PI / 2;
    roof.scale.set(0.6, 1, 1);
    roof.position.set(0, 14 + w * 0.12, 0);
    g.add(roof);
    for (const sz of [-1, 1]) {
      box(g, whiteMat, d * 0.4 + 2.5, 0, sz * w * 0.28, 6, 26, 6);
      cone(g, slateMat, d * 0.4 + 2.5, 26, sz * w * 0.28, 4.2, 12, 4);
    }
    box(g, darkMat, d * 0.4 + 5.52, 2, 0, 0.1, 7, 3.4); // west door
  }, { height: 40, minW: 18, minD: 40 });

  // ---- Bandra Fort (Castella de Aguada): ruined basalt walls & bastions on the point at Land's End ----------------
  place('bandrafort', 'Bandra Fort', (g, W, D) => {
    const w = Math.max(40, W * 0.85), d = Math.max(30, D * 0.85);
    const wall = (x, z, lx, lz, h) => box(g, ruinMat, x, 0, z, lx, h, lz);
    wall(0, d / 2, w, 2.2, 6);
    wall(0, -d / 2, w * 0.7, 2.2, 4.5);
    wall(w / 2, 0, 2.2, d, 5.5);
    wall(-w / 2, d * 0.15, 2.2, d * 0.7, 3.5);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) cyl(g, ruinMat, sx * w / 2, 0, sz * d / 2, 3.2, 3.6, 7, 6);
    for (let k = 0; k < 6; k++) box(g, ruinMat, -w / 2 + 4 + k * (w - 8) / 5, 6, d / 2, 1.6, 1.2, 2.3); // crenellations
  }, { height: 8, water: true, minW: 40, minD: 30 });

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
