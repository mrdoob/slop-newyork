import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  AVENUES,
  STREETS,
  ALL_AVENUES,
  ALL_STREETS,
  streetZ,
  avenueX,
  blockAt,
  fromOldFrame,
  CENTRAL_PARK_BOUNDS as CPB,
  BLOCKS,
  LANDMARK_SITES
} from './city-config.js';
import { cityUniforms, createSteamMaterial, createTreeGrateMaterial } from './tsl-materials.js';
import { createTreeField } from './trees.js';
import { REAL_TREES } from './tree-geodata.js';
import { placeStreetTrees } from './tree-placements.js';
import { createSubwayEntranceParts } from './street-props.js';
import {
  COBRA, CROOK, CROOKED, SIGNAL, StreetSigns, avenueSign, streetSign, poleGeometries, headGeometries,
  createSignalLensMaterial, createWalkSignalMaterial, createLampGlassMaterial
} from './street-lights.js';
import { createSubwayEntrances } from './subway-entrances.js';
import { placeSidewalkObjects } from './sidewalk-sites.js';
import { SidewalkObjects } from './sidewalk-objects.js';
import { pavedPlazaRects, parkTreeSites, parkLampSites } from './city-grid.js';
import { pointInPolygon, polygonBounds, distToSegment } from './polygon.js';
import { hashPos } from './random.js';
import { bryantParkLawn } from './landmarks.js';
import { parkTreePlan } from './park-trees.js';

// Instanced street furniture, traffic signals, trees and nearby light pools.

/** `buildings`: the blocks' awnings & sheds (buildings.js). `taken`: what else stands on the ground */
function buildStreetDetails(scene, renderer, colliders = [], { buildings = [], taken = [] } = {}) {
  const group = new THREE.Group();
  group.name = 'ManhattanStreetDetails';

  const dummy = new THREE.Object3D();
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const unitCyl = new THREE.CylinderGeometry(1, 1, 1, 10);

  // Ground footprints of street furniture that traffic and pedestrians must keep clear of
  const footprints = [];
  const addFootprint = (x, z, w, d, pedestrianOnly = false) => footprints.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2, pedestrianOnly });

  // Signal clock (seconds), set every frame by main.js
  const signalClock = uniform(0);

  // Shared materials
  const poleMetalMat = new THREE.MeshStandardNodeMaterial({
    color: 0x8f9597, // hot-dip galvanized
    roughness: 0.5,
    metalness: 0.7
  });
  const signalHousingMat = new THREE.MeshStandardNodeMaterial({
    color: 0xe0a015,
    roughness: 0.42,
    side: THREE.DoubleSide // the tunnel visors are open half-tubes
  });
  const crookMat = new THREE.MeshStandardNodeMaterial({ color: 0x1b1e1c, roughness: 0.45, metalness: 0.5 });
  const poles = poleGeometries(), heads = headGeometries();

  // =========================================================================
  // 1. NYC CANTILEVERED TRAFFIC SIGNALS, STREET BLADES & WALK SIGNALS
  // =========================================================================
  const signalMatrices = [];
  const octagonalMatrices = [];
  const crookMatrices = [];
  const headMatrices = [[], []]; // for the avenue's traffic, and for the street's
  const walkMatrices = [[], []]; // for crossing with the avenue's traffic, and across it
  const signs = new StreetSigns();
  const details = []; // what shows of the poles from close by (sidewalk-objects.js)
  const furniture = []; // what the player bumps into
  const solid = (x, z, radius, height, y = 0) => furniture.push({ minX: x - radius, maxX: x + radius, minZ: z - radius, maxZ: z + radius, minY: y, maxY: y + height, furniture: 'solid', thin: true });
  const southSt = streetZ(14);
  const audioSignals = [];
  const signalIntersections = [];
  const cobraLampSites = [];
  const streetPointSites = [];
  // Only nearby poles can conflict, even with street furniture across the whole island.
  const POLE_CELL = 8;
  const poleCells = new Map();
  function addPole(x, z, width) {
    const key = Math.floor(x / POLE_CELL) * 100000 + Math.floor(z / POLE_CELL);
    let cell = poleCells.get(key);
    if (!cell) poleCells.set(key, cell = []);
    cell.push({ x, z });
    // Poles stand on curbs: pedestrians avoid them, but they must not narrow the inferred road gaps.
    addFootprint(x, z, width, width, true);
  }

  const plazaRects = pavedPlazaRects || [];
  const inPlaza = (x, z, m = 1.0) =>
    plazaRects.some((r) => x > r.minX - m && x < r.maxX + m && z > r.minZ - m && z < r.maxZ + m);

  // True only when (x, z) and its surrounding pad-meter footprint sit on a real curb island (never in a road or median)
  const isOnCurbIsland = (x, z, pad = 0.55) => {
    const b = blockAt(x, z);
    if (!b || b.median) return false;
    if (pad <= 0) return true;
    const b1 = blockAt(x - pad, z);
    const b2 = blockAt(x + pad, z);
    const b3 = blockAt(x, z - pad);
    const b4 = blockAt(x, z + pad);
    return !!(b1 && !b1.median && b2 && !b2.median && b3 && !b3.median && b4 && !b4.median);
  };

  // True only when (x, z) is on a non-park, non-median, non-plaza sidewalk with `pad` clearance from all curbs
  const isOnSidewalk = (x, z, pad = 0.55) => {
    if (!isOnCurbIsland(x, z, pad)) return false;
    const b = blockAt(x, z);
    return !(b.park > 0.6) && !inPlaza(x, z, 1.0);
  };

  const isClearOfPoles = (x, z, minDist = 6.0) => {
    const md2 = minDist * minDist;
    for (let ix = Math.floor((x - minDist) / POLE_CELL); ix <= Math.floor((x + minDist) / POLE_CELL); ix++) {
      for (let iz = Math.floor((z - minDist) / POLE_CELL); iz <= Math.floor((z + minDist) / POLE_CELL); iz++) {
        for (const p of poleCells.get(ix * 100000 + iz) || []) {
          if ((p.x - x) ** 2 + (p.z - z) ** 2 < md2) return false;
        }
      }
    }
    return true;
  };

  // Use each avenue's local width and the street's real runs, including gaps at Central Park and road ends.
  for (const ave of ALL_AVENUES) {
    if (ave.isHighway) continue;
    for (const st of ALL_STREETS) {
      const avenueRun = ave.segs?.find((s) => st.z >= s.z0 && st.z <= s.z1);
      const streetRun = st.runs?.find((s) => ave.x >= s[0] && ave.x <= s[1]);
      if (!avenueRun || !streetRun) continue;
      // A median avenue spans both carriageways and the planted mall between them.
      const cornerOffsetX = (ave.hasMedian ? 33 : avenueRun.w) * 0.5 + 1.25;
      const cornerOffsetZ = streetRun[3] * 0.5 + 1.25;
      let placedSignal = false;

      // Place diagonal pair of traffic signal masts at NE and SW corners of every intersection
      const corners = [
        { sx: 1, sz: -1, armDir: -1 },
        { sx: -1, sz: 1, armDir: 1 }
      ];

      for (const c of corners) {
        let px = ave.x + c.sx * cornerOffsetX;
        let pz = st.z + c.sz * cornerOffsetZ;
        if (!isOnCurbIsland(px, pz, 0.55) || inPlaza(px, pz, 1.0)) {
          // Try nudging slightly deeper into the block corner if clipped near the curb
          const altX = ave.x + c.sx * (cornerOffsetX + 0.85);
          const altZ = st.z + c.sz * (cornerOffsetZ + 0.85);
          if (isOnCurbIsland(altX, altZ, 0.55) && !inPlaza(altX, altZ, 1.0)) {
            px = altX;
            pz = altZ;
          } else {
            continue;
          }
        }
        // Ensure the cantilevered mast arm actually overhangs the avenue roadway
        if (blockAt(px + c.armDir * 3.1, pz) || !isClearOfPoles(px, pz, 6.0)) continue;
        addPole(px, pz, 0.5);
        if (!placedSignal) {
          signalIntersections.push({ x: ave.x, z: st.z });
          placedSignal = true;
        }

        // The pole, with its mast arm over the avenue & a street light on top
        const yaw = c.armDir > 0 ? 0 : Math.PI, y = 0.22;
        signalMatrices.push(new THREE.Matrix4().makeRotationY(yaw).setPosition(px, y, pz));
        details.push({ kind: 'signalDetail', x: px, z: pz, yaw, seed: 0 });
        solid(px, pz, 0.14, 8);
        cobraLampSites.push({ x: px + c.armDir * SIGNAL.lampX, y: y + SIGNAL.lampY - 0.05, z: pz, tx: px + c.armDir * 2.8, tz: pz - c.sz * 1.4 });
        // Two signal heads hang from the arm: the avenue's faces up & down the avenue, the cross street's along the street
        SIGNAL.heads.forEach((out, i) => headMatrices[i].push(new THREE.Matrix4().makeRotationY(i * Math.PI / 2).setPosition(px + c.armDir * out, SIGNAL.headY, pz)));

        // For people on foot, across the street & across the avenue
        const walk = [[px + c.armDir * 0.34, pz, 0], [px, pz - c.sz * 0.36, Math.PI / 2]];
        walk.forEach(([x, z, turn], i) => walkMatrices[i].push(new THREE.Matrix4().makeRotationY(turn).setPosition(x, 3.1, z)));
        // These panels share the avenue WALK phase; rejected/unplaced poles never become sound sources.
        audioSignals.push({ x: walk[0][0], y: 3.1, z: walk[0][1], isAvenue: true });

        // The names of both, and which way their traffic goes
        signs.add(px + c.armDir * 0.74, 4.36, pz, 0, 1.28, 0.25, streetSign(st, px > avenueX('5')));
        signs.add(px, 4.68, pz - c.sz * 0.74, Math.PI / 2, 1.28, 0.25, avenueSign(ave, st.z, southSt));
        if (streetRun[2]) signs.arrow(px + c.armDir * 0.6, 3.9, pz, 'x', streetRun[2]);
        if (avenueRun.dir && !ave.hasMedian) signs.arrow(px, 3.9, pz - c.sz * 0.6, 'z', avenueRun.dir);
      }
    }
  }

  // =========================================================================
  // 2. STREET LIGHTS: OCTAGONAL POLES WITH COBRA HEADS, BISHOP'S CROOKS IN THE OLDER NEIGHBOURHOODS
  //    Placed directly along the true curb edges of every city block (BLOCKS)
  //    and verified with blockAt(x, z) so no pole ever stands in any roadway.
  // =========================================================================
  const allBlocks = BLOCKS || [];

  for (const b of allBlocks) {
    if (!b || !b.poly || b.poly.length < 3 || b.median || b.park > 0.6) continue;

    const poly = b.poly;
    for (let i = 0; i < poly.length; i++) {
      const p0 = poly[i];
      const p1 = poly[(i + 1) % poly.length];
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz);
      if (len < 24) continue;

      const ux = dx / len;
      const uz = dz / len;
      const mx = (p0.x + p1.x) * 0.5;
      const mz = (p0.z + p1.z) * 0.5;

      // Determine inward normal (into the sidewalk block) and outward normal (into the street roadway)
      let inx = -uz;
      let inz = ux;
      if (blockAt(mx + inx * 1.6, mz + inz * 1.6) !== b) {
        inx = uz;
        inz = -ux;
      }
      if (blockAt(mx + inx * 1.6, mz + inz * 1.6) !== b) continue;
      const outX = -inx;
      const outZ = -inz;
      // Confirm this curb edge fronts an open roadway
      if (blockAt(mx + outX * 2.5, mz + outZ * 2.5)) continue;

      const isAvenue = Math.abs(uz) > 0.65, crooked = CROOKED.has(b.district);
      if (!isAvenue && len < 36) continue;
      const along = isAvenue
        ? (!crooked ? (inx > 0 ? [0.22, 0.5, 0.76] : [0.26, 0.5, 0.8]) : len >= 48 ? [0.16, 0.5, 0.84] : [0.24, 0.76])
        : len >= 115 ? [0.2, 0.4, 0.6, 0.8] : [0.24, 0.5, 0.76];
      const inset = crooked ? 1.3 : 1.1, yaw = Math.atan2(-outZ, outX);
      for (const f of along) {
        const cx = p0.x + dx * f, cz = p0.z + dz * f, px = cx + inx * inset, pz = cz + inz * inset;
        if (!isOnSidewalk(px, pz, 0.55) || blockAt(cx + outX * 2.5, cz + outZ * 2.5) || !isClearOfPoles(px, pz, 5.5)) continue;
        const { x: out, y } = crooked ? CROOK : COBRA;
        addPole(px, pz, 0.45);
        (crooked ? crookMatrices : octagonalMatrices).push(new THREE.Matrix4().makeRotationY(yaw).setPosition(px, 0.22, pz));
        details.push({ kind: crooked ? 'crookDetail' : 'octagonalDetail', x: px, z: pz, yaw, seed: 0 });
        solid(px, pz, crooked ? 0.18 : 0.14, 7.5);
        const x = px + outX * out, z = pz + outZ * out;
        if (crooked) streetPointSites.push({ x, y: y + 0.1, z, color: 0xffe2b4, intensity: 62, dist: 19 });
        else cobraLampSites.push({ x, y: y + 0.17, z, tx: px + outX * 3.4, tz: pz + outZ * 3.4 });
      }
    }
  }

  function addMatrixArrayInstanced(geo, mat, matrices, castShadow = true) {
    if (matrices.length === 0) return;
    const inst = new THREE.InstancedMesh(geo, mat, matrices.length);
    if (castShadow && !mat.isMeshBasicNodeMaterial && mat.type !== 'MeshBasicNodeMaterial' && !mat.transparent) {
      inst.castShadow = true;
      inst.receiveShadow = true;
    }
    for (let i = 0; i < matrices.length; i++) {
      inst.setMatrixAt(i, matrices[i]);
    }
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    return inst;
  }

  // Poles are drawn from far, though thin: they make the street's perspective
  const signalPoles = addMatrixArrayInstanced(poles.signal, poleMetalMat, signalMatrices);
  const octagonals = addMatrixArrayInstanced(poles.octagonal, poleMetalMat, octagonalMatrices);
  const crooks = addMatrixArrayInstanced(poles.crook, crookMat, crookMatrices);
  octagonals.userData.shadowStandIn = poles.octagonalShadow;
  crooks.userData.shadowStandIn = poles.crookShadow;
  const ledGlass = createLampGlassMaterial(0xa9aca8, 0xfff1d6, 2.1), warmGlass = createLampGlassMaterial(0xd9d6c8, 0xffe4b0, 1.95);
  const lamps = [
    addMatrixArrayInstanced(poles.signalLens, ledGlass, signalMatrices, false),
    addMatrixArrayInstanced(poles.octagonalLens, ledGlass, octagonalMatrices, false),
    addMatrixArrayInstanced(poles.teardrop, warmGlass, crookMatrices, false)
  ];
  for (const mesh of [signalPoles, octagonals, crooks, ...lamps]) mesh.userData.cullDistance = 1150;
  addMatrixArrayInstanced(heads.housing, signalHousingMat, headMatrices.flat());
  const walkHousing = new THREE.BoxGeometry(0.46, 0.4, 0.2), walkFace = new THREE.PlaneGeometry(0.4, 0.33).translate(0, 0, 0.103);
  const walkFaces = mergeGeometries([walkFace, walkFace.clone().rotateY(Math.PI)]);
  addMatrixArrayInstanced(walkHousing, signalHousingMat, walkMatrices.flat());
  for (const i of [0, 1]) {
    addMatrixArrayInstanced(heads.lenses, createSignalLensMaterial(i === 0, signalClock), headMatrices[i], false);
    addMatrixArrayInstanced(walkFaces, createWalkSignalMaterial(i === 0, signalClock), walkMatrices[i], false);
  }
  group.add(signs.mesh());

  // =========================================================================
  // 3. CON EDISON ORANGE/WHITE STRIPED STEAM STACKS, NYCDOT SAWHORSE BARRICADES
  //    & BILLOWING WIND-DRIFTED VOLUMETRIC STEAM CLOUD TRAILS (REFERENCE PHOTO!)
  // =========================================================================
  const steamLocations = [
    { x: 6.4,   z: 96,   windX: -1.0, windZ: -0.18 }, // 5th Ave & 37th St (Buffer zone clear of green bike lane!)
    { x: -7.5,  z: 148,  windX: 0.95, windZ: -0.22 }, // 5th Ave near 34th St (Empire State Building)
    { x: 6.4,   z: 48,   windX: -1.0, windZ: 0.15  }, // 5th Ave & 40th St (NYPL / Bryant Park)
    { x: -8.0,  z: -18,  windX: 0.92, windZ: -0.20 }, // 5th Ave & 43rd St
    { x: -206,  z: -32,  windX: 0.95, windZ: 0.22  }, // Broadway / Times Square
    { x: -228,  z: -98,  windX: 1.0,  windZ: -0.15 }, // 7th Ave & 45th St
    { x: -102,  z: 22,   windX: -0.9, windZ: 0.20  }, // 6th Ave & Bryant Park
    { x: 118,   z: -12,  windX: -1.0, windZ: -0.15 }, // Park Ave & 42nd St (Grand Central)
    { x: 212,   z: -26,  windX: 0.92, windZ: 0.18  }, // Lexington Ave & 42nd St (Chrysler Building)
    { x: 228,   z: -195, windX: -0.9, windZ: 0.16  }, // Lexington Ave & 51st St
    { x: -118,  z: -148, windX: 0.95, windZ: -0.18 }, // 6th Ave & 48th St (Rockefeller Center)
    { x: 6.4,   z: 285,  windX: -0.9, windZ: -0.22 }, // 5th Ave & 26th St (Flatiron)
    { x: 6.4,   z: 615,  windX: -0.9, windZ: 0.18  }, // 5th Ave & Washington Square
    { x: -212,  z: 1255, windX: 0.95, windZ: -0.20 }  // One WTC / Financial District
  ];
  // (authored on the former compressed grid: carried onto the real streets; the Financial District one by One WTC)
  for (const st of steamLocations) {
    const wtc = LANDMARK_SITES['One World Trade Center'];
    const at = st.z > 1000 && wtc ? { x: wtc.x + 48, z: wtc.z - 40 } : fromOldFrame(st.x, st.z);
    st.x = at.x;
    st.z = at.z;
  }

  const steamOrangeMat = new THREE.MeshStandardNodeMaterial({
    color: 0xff5518, // High-visibility ConEd safety orange
    roughness: 0.42
  });
  const steamWhiteMat = new THREE.MeshStandardNodeMaterial({
    color: 0xf4f6f8,
    roughness: 0.45
  });
  const steamMat = createSteamMaterial();
  const puffsPerStack = 36;
  const totalSteamSprites = steamLocations.length * puffsPerStack;
  const smokeOriginArr = new Float32Array(totalSteamSprites * 3);
  const smokeWindArr = new Float32Array(totalSteamSprites * 3);
  const smokeParamsArr = new Float32Array(totalSteamSprites * 4);
  let spriteCursor = 0;

  const orangeMatrices = [];
  const whiteMatrices = [];
  const barricadeOrangeMatrices = [];
  const barricadeWhiteMatrices = [];

  for (let sIdx = 0; sIdx < steamLocations.length; sIdx++) {
    const { x: sx, z: sz, windX, windZ } = steamLocations[sIdx];
    addFootprint(sx, sz, 2, 2); // stack + sawhorse barricades
    solid(sx, sz, 0.95, 3);

    // 5-Band Alternating Orange & White Candy-Cane ConEd Steam Stack (height = 2.85m)
    for (let b = 0; b < 5; b++) {
      const bandH = 0.56;
      const by = 0.28 + b * bandH;
      const rScale = 0.36 - b * 0.025;
      dummy.position.set(sx, by, sz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(rScale, bandH, rScale);
      dummy.updateMatrix();
      if (b % 2 === 0) {
        orangeMatrices.push(dummy.matrix.clone());
      } else {
        whiteMatrices.push(dummy.matrix.clone());
      }
    }

    // 4-Sided NYCDOT Orange-and-White Striped Wooden Sawhorse Barricades around base of stack
    const bHalf = 0.92;
    const sides = [
      { ox: 0, oz: bHalf, rotY: 0 },
      { ox: 0, oz: -bHalf, rotY: 0 },
      { ox: bHalf, oz: 0, rotY: Math.PI * 0.5 },
      { ox: -bHalf, oz: 0, rotY: Math.PI * 0.5 }
    ];
    for (const side of sides) {
      // Barricade vertical legs
      for (const legOff of [-0.72, 0.72]) {
        const lx = sx + side.ox + (side.rotY === 0 ? legOff : 0);
        const lz = sz + side.oz + (side.rotY !== 0 ? legOff : 0);
        dummy.position.set(lx, 0.48, lz);
        dummy.rotation.set(0, side.rotY, 0);
        dummy.scale.set(0.08, 0.96, 0.08);
        dummy.updateMatrix();
        barricadeWhiteMatrices.push(dummy.matrix.clone());
      }
      // Top & middle striped horizontal rails
      for (const railY of [0.82, 0.46]) {
        for (let seg = -2; seg <= 2; seg++) {
          const segOff = seg * 0.34;
          const rx = sx + side.ox + (side.rotY === 0 ? segOff : 0);
          const rz = sz + side.oz + (side.rotY !== 0 ? segOff : 0);
          dummy.position.set(rx, railY, rz);
          dummy.rotation.set(0, side.rotY, 0);
          dummy.scale.set(0.34, 0.16, 0.06);
          dummy.updateMatrix();
          if (Math.abs(seg) % 2 === 0) {
            barricadeOrangeMatrices.push(dummy.matrix.clone());
          } else {
            barricadeWhiteMatrices.push(dummy.matrix.clone());
          }
        }
      }
    }

    // 36 Camera-Facing Volumetric Smoke Sprites per ConEd Steam Stack (SpriteNodeMaterial)
    for (let p = 0; p < puffsPerStack; p++) {
      const idx3 = spriteCursor * 3;
      const idx4 = spriteCursor * 4;
      const phaseOffset = (p + ((sIdx * 0.37) % 1.0)) / puffsPerStack;
      const spinDir = p % 2 === 0 ? 1.0 : -1.0;
      const spinSpeed = spinDir * (0.28 + ((p * 0.19 + sIdx * 0.13) % 0.45));
      const curlSeed = (p * 1.73 + sIdx * 2.41) % (Math.PI * 2);
      const scaleMul = 0.86 + ((p * 0.31 + sIdx * 0.17) % 0.36);

      smokeOriginArr[idx3] = sx;
      smokeOriginArr[idx3 + 1] = 2.75;
      smokeOriginArr[idx3 + 2] = sz;

      smokeWindArr[idx3] = windX;
      smokeWindArr[idx3 + 1] = 7.4;
      smokeWindArr[idx3 + 2] = windZ;

      smokeParamsArr[idx4] = phaseOffset;
      smokeParamsArr[idx4 + 1] = spinSpeed;
      smokeParamsArr[idx4 + 2] = curlSeed;
      smokeParamsArr[idx4 + 3] = scaleMul;
      spriteCursor++;
    }
  }

  addMatrixArrayInstanced(unitCyl, steamOrangeMat, orangeMatrices);
  addMatrixArrayInstanced(unitCyl, steamWhiteMat, whiteMatrices);
  addMatrixArrayInstanced(unitBox, steamOrangeMat, barricadeOrangeMatrices);
  addMatrixArrayInstanced(unitBox, steamWhiteMat, barricadeWhiteMatrices);

  const steamSpriteGeo = new THREE.PlaneGeometry(1, 1);
  steamSpriteGeo.setAttribute('aSmokeOrigin', new THREE.InstancedBufferAttribute(smokeOriginArr, 3));
  steamSpriteGeo.setAttribute('aSmokeWind', new THREE.InstancedBufferAttribute(smokeWindArr, 3));
  steamSpriteGeo.setAttribute('aSmokeParams', new THREE.InstancedBufferAttribute(smokeParamsArr, 4));
  const steamInstancedSprites = new THREE.Mesh(steamSpriteGeo, steamMat);
  steamInstancedSprites.count = totalSteamSprites;
  steamInstancedSprites.frustumCulled = false;
  steamInstancedSprites.renderOrder = 2;
  group.add(steamInstancedSprites);

  // =========================================================================
  // 4. MTA SUBWAY ENTRANCES WITH GLOWING GREEN GLOBE LAMPS
  // =========================================================================
  const subwaySites = createSubwayEntrances(colliders, footprints);
  const subwayMatrices = [];
  const subwayColliders = [];
  for (const { x, y, z, yaw } of subwaySites) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    subwayMatrices.push(new THREE.Matrix4().makeRotationY(yaw).setPosition(x, y, z));
    const hw = 1.21, hd = 3.16;
    const ex = Math.abs(cs) * hw + Math.abs(sn) * hd;
    const ez = Math.abs(sn) * hw + Math.abs(cs) * hd;
    addFootprint(x, z, ex * 2, ez * 2, true);
    subwayColliders.push({
      minX: x - ex, maxX: x + ex, minZ: z - ez, maxZ: z + ez, minY: 0.22, maxY: y + 2.8,
      obb: { cx: x, cz: z, hx: hw, hz: hd, cs, sn }
    });
    streetPointSites.push({ x: x + sn * 2.98, y: y + 2.65, z: z + cs * 2.98, color: 0xb9e8c8, intensity: 12, dist: 8.5 });
  }
  for (const part of createSubwayEntranceParts()) {
    addMatrixArrayInstanced(part.geometry, part.material, subwayMatrices, part.castShadow);
  }

  // =========================================================================
  // 5. FIRE HYDRANTS ALONG CURBS (INSTANCED)
  // =========================================================================
  const hydrantPositions = [];
  const mailboxPositions = [];
  for (const ave of AVENUES) {
    for (let row = 0; row < STREETS.length - 1; row++) {
      const zMid = (STREETS[row].z + STREETS[row + 1].z) * 0.5;
      const h1 = [ave.x - ave.width * 0.5 - 0.8, zMid - 16];
      const h2 = [ave.x + ave.width * 0.5 + 0.8, zMid + 16];
      const mb = [ave.x + ave.width * 0.5 + 1.2, zMid - 22];
      if (isOnSidewalk(h1[0], h1[1], 0.45)) hydrantPositions.push(h1);
      if (isOnSidewalk(h2[0], h2[1], 0.45)) hydrantPositions.push(h2);
      if (isOnSidewalk(mb[0], mb[1], 0.45)) mailboxPositions.push(mb);
    }
  }

  const hydrantMat = new THREE.MeshStandardNodeMaterial({ color: 0xb8241e, roughness: 0.5, metalness: 0.4 });
  // 0.8 m tall: a flange on the ground, the barrel, its bonnet & the two hose nozzles, one of them larger
  const hydrantGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.17, 0.17, 0.05, 10).translate(0, 0.025, 0),
    new THREE.CylinderGeometry(0.1, 0.115, 0.58, 10).translate(0, 0.32, 0),
    new THREE.CylinderGeometry(0.135, 0.135, 0.05, 10).translate(0, 0.62, 0),
    new THREE.SphereGeometry(0.115, 10, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.64, 0),
    new THREE.CylinderGeometry(0.03, 0.035, 0.06, 5).translate(0, 0.77, 0),
    new THREE.CylinderGeometry(0.075, 0.075, 0.1, 8).rotateZ(Math.PI / 2).translate(0.14, 0.45, 0),
    new THREE.CylinderGeometry(0.05, 0.05, 0.1, 8).rotateX(Math.PI / 2).translate(0, 0.45, 0.14)
  ]);
  const hydrantInst = new THREE.InstancedMesh(hydrantGeo, hydrantMat, hydrantPositions.length);
  hydrantPositions.forEach(([hx, hz], i) => {
    dummy.position.set(hx, 0.22, hz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    hydrantInst.setMatrixAt(i, dummy.matrix);
  });
  hydrantInst.instanceMatrix.needsUpdate = true;
  group.add(hydrantInst);

  for (const [x, z] of hydrantPositions) {
    addFootprint(x, z, 0.4, 0.4, true);
    solid(x, z, 0.15, 0.8, 0.2);
  }

  // =========================================================================
  // 6. LUSH TREES: PARKS & PLAZAS, CENTRAL PARK WOODLANDS, AVENUE & CROSS-STREET TREES
  //    London planes, honey locusts & American elms (one unified trunk + crown instanced mesh per species & band)
  // =========================================================================
  const treePositions = []; // { x, y, z, scale, species (0 plane, 1 honey locust, 2 elm / oak) }

  // A. Bryant Park: double allées of London planes on the raised terraces along the Great Lawn's north & south sides
  //    and its west end, framing the lawn the library's terrace looks out over (the lawn as fitted by landmarks.js)
  const bpl = bryantParkLawn;
  if (bpl) {
    const ty = bpl.top - 0.2;
    for (let tx = bpl.minX - 6; tx <= bpl.maxX + 6; tx += 6.5) {
      for (const tz of [bpl.minZ - 5, bpl.minZ - 11.5, bpl.maxZ + 5, bpl.maxZ + 11.5]) {
        treePositions.push({ x: tx, y: ty, z: tz, scale: 0.8, species: 0 });
      }
    }
    for (let tz = bpl.minZ; tz <= bpl.maxZ; tz += 6.5) {
      treePositions.push({ x: bpl.minX - 6, y: ty, z: tz, scale: 0.82, species: 0 });
      treePositions.push({ x: bpl.minX - 12.5, y: ty, z: tz, scale: 0.76, species: 0 });
    }
  }

  // B. Central Park, clear of its buildings & monuments
  const parkBuildings = colliders.filter((c) => !c.open && c.maxX > CPB.minX && c.minX < CPB.maxX && c.maxZ > CPB.minZ && c.minZ < CPB.maxZ);
  for (const site of parkTreePlan((x, z, r) => parkBuildings.some((c) => x > c.minX - r && x < c.maxX + r && z > c.minZ - r && z < c.maxZ + r
    && (!c.polygon || pointInPolygon(c.polygon.outer, x, z) || c.polygon.outer.some((p, i, ring) => {
      const q = ring[(i + 1) % ring.length];
      return distToSegment(x, z, p.x, p.z, q.x, q.z) < r;
    }))))) treePositions.push(site);

  // C. The squares, the other parks & the plazas (sites laid out by city-grid.js)
  for (const s of parkTreeSites || []) treePositions.push(s);

  // Surveyed street trees; parks keep their authored terrain, clearings and tree layouts.
  let sidewalkTreePositions = placeStreetTrees(REAL_TREES, treePositions,
    (x, z) => !inPlaza(x, z, 1.5) && isClearOfPoles(x, z, 2.2));
  for (const tree of sidewalkTreePositions) treePositions.push(tree);
  const treeField = createTreeField(renderer, treePositions, [...colliders, ...subwayColliders]);
  group.add(treeField.group);
  sidewalkTreePositions = sidewalkTreePositions.filter((t) => treeField.sites.has(t));
  console.info(`[streetDetails] ${treeField.stats.trees} trees (${sidewalkTreePositions.length} street trees)`);

  // People keep off the tree pits, and clear of the trunks standing in the pavement of the parks
  for (const { x, z, pitRot = 0, pitS = 1 } of sidewalkTreePositions) {
    const hx = 0.85 * pitS, hz = 1.3, cs = Math.cos(pitRot), sn = Math.sin(pitRot);
    const ex = Math.abs(cs) * hx + Math.abs(sn) * hz, ez = Math.abs(sn) * hx + Math.abs(cs) * hz;
    footprints.push({ minX: x - ex, maxX: x + ex, minZ: z - ez, maxZ: z + ez, obb: { cx: x, cz: z, hx, hz, cs, sn }, pedestrianOnly: true });
  }
  for (const { x, z } of parkTreeSites || []) addFootprint(x, z, 0.8, 0.8, true);
  for (const { x, y, z, radius } of treeField.trunks) solid(x, z, radius, 5, y);

  const grateMat = createTreeGrateMaterial();
  const pitCurbMat = new THREE.MeshStandardNodeMaterial({ color: 0x484642, roughness: 0.88 });
  const pitSoilMat = new THREE.MeshStandardNodeMaterial({ color: 0x241c14, roughness: 0.96 });

  // Curbside tree pit surrounds & dark soil beds, with concentric cast-iron grates on the Midtown avenues
  // (pits run along the curb: t.pitRot = PI/2 on cross streets)
  const pitCurbGeo = new THREE.BoxGeometry(1.7, 0.22, 2.6);
  const pitSoilGeo = new THREE.BoxGeometry(1.35, 0.23, 2.25);
  const pitGrateGeo = new THREE.RingGeometry(0.24, 0.82, 12, 1).rotateX(-Math.PI / 2);
  const gratedTrees = sidewalkTreePositions.filter((t) => t.grate !== false);

  const pitCurbInst = new THREE.InstancedMesh(pitCurbGeo, pitCurbMat, sidewalkTreePositions.length);
  const pitSoilInst = new THREE.InstancedMesh(pitSoilGeo, pitSoilMat, sidewalkTreePositions.length);
  const pitGrateInst = new THREE.InstancedMesh(pitGrateGeo, grateMat, Math.max(1, gratedTrees.length));
  pitCurbInst.receiveShadow = true;
  pitSoilInst.receiveShadow = true;
  pitGrateInst.receiveShadow = true;
  pitGrateInst.count = gratedTrees.length;

  sidewalkTreePositions.forEach((t, i) => {
    dummy.rotation.set(0, t.pitRot || 0, 0);
    dummy.scale.set(t.pitS || 1, 1, 1);
    dummy.position.set(t.x, 0.19, t.z);
    dummy.updateMatrix();
    pitCurbInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(t.x, 0.20, t.z);
    dummy.updateMatrix();
    pitSoilInst.setMatrixAt(i, dummy.matrix);
  });
  gratedTrees.forEach((t, i) => {
    dummy.rotation.set(0, 0, 0);
    dummy.position.set(t.x, 0.225, t.z);
    dummy.updateMatrix();
    pitGrateInst.setMatrixAt(i, dummy.matrix);
  });
  pitCurbInst.instanceMatrix.needsUpdate = true;
  pitSoilInst.instanceMatrix.needsUpdate = true;
  pitGrateInst.instanceMatrix.needsUpdate = true;
  // Their footprint would keep these 20 cm boxes drawn at any distance (scene-culling.js): culled with the cross-street
  // trees over them instead (trees.js MAX_DIST)
  for (const pit of [pitCurbInst, pitSoilInst, pitGrateInst]) {
    pit.computeBoundingSphere();
    pit.userData.cullDistance = 950;
  }
  group.add(pitCurbInst, pitSoilInst, pitGrateInst);

  // =========================================================================
  // 7. WHAT STANDS ON THE SIDEWALKS: trash, news boxes, mailboxes, bicycles, food carts, cafés, sheds...
  // =========================================================================
  const placed = placeSidewalkObjects({
    blocks: BLOCKS, blockAt, details: buildings, mailboxes: mailboxPositions, plazas: plazaRects,
    standing: [...colliders, ...taken, ...footprints],
    keepFree: [{ x: -11.6, z: streetZ(37) + 12, r: 2.5 }] // (where the player starts on foot)
  });
  const sidewalkObjects = new SidewalkObjects([...placed.sites, ...details]);
  scene.add(sidewalkObjects.group);
  for (const f of placed.footprints) footprints.push(f);
  for (const { kind, x, z, yaw, n, d, sz } of placed.sites) {
    const sn = Math.sin(yaw), cs = Math.cos(yaw);
    if (kind === 'shed') { // lamps under its deck, in every other bay
      for (let i = 0; i < n; i += 2) {
        const u = ((i + 0.5) / n - 0.5) * d;
        streetPointSites.push({ x: x + u * cs + 1.65 * sz * sn, y: 2.75, z: z - u * sn + 1.65 * sz * cs, color: 0xfff0d2, intensity: 9, dist: 8 });
      }
    } else if (kind === 'cart' || kind === 'kitchen') streetPointSites.push({ x: x + sn * 0.3, y: 2.15, z: z + cs * 0.3, color: 0xffdf9e, intensity: 20, dist: 9 });
  }

  // =========================================================================
  // 8. CLUSTERED STREETLIGHTS & STREET FURNITURE LIGHT POOLS
  // =========================================================================
  for (const s of parkLampSites || []) {
    streetPointSites.push({ x: s.x, y: s.y, z: s.z, color: 0xffe4b4, intensity: 32, dist: 14.0 });
    solid(s.x, s.z, 0.15, 4.5, s.y - 4.17);
  }

  const STREETLIGHT_SPOT_POOL = 36;
  const STREET_POINT_POOL = 48;
  const STREETLIGHT_DIST = 115;
  const STREET_POINT_DIST = 110;

  const streetLightsGroup = new THREE.Group();
  streetLightsGroup.name = 'StreetClusteredLights';
  scene.add(streetLightsGroup);

  const streetlightSpotPool = [];
  for (let i = 0; i < STREETLIGHT_SPOT_POOL; i++) {
    // Cobra-head LED luminaire: wide downward spread (0.96 rad half-angle) illuminating both road and sidewalk
    const spot = new THREE.SpotLight(0xffe8c2, 0, 25, 0.96, 0.82, 1.25);
    spot.position.set(0, -1000, 0);
    spot.target.position.set(0, -1001, 0);
    streetLightsGroup.add(spot, spot.target);
    streetlightSpotPool.push(spot);
  }

  const streetPointPool = [];
  for (let i = 0; i < STREET_POINT_POOL; i++) {
    const pt = new THREE.PointLight(0xffe4b4, 0, 12, 1.35);
    pt.position.set(0, -1000, 0);
    streetLightsGroup.add(pt);
    streetPointPool.push(pt);
  }

  // Source positions are static. Query nearby cells instead of scanning the island every frame.
  const LIGHT_CELL = 128;
  function indexLights(sites) {
    const cells = new Map();
    for (const s of sites) {
      const key = Math.floor(s.x / LIGHT_CELL) + ',' + Math.floor(s.z / LIGHT_CELL);
      let cell = cells.get(key);
      if (!cell) cells.set(key, cell = []);
      cell.push(s);
    }
    return cells;
  }
  const cobraCells = indexLights(cobraLampSites);
  const pointCells = indexLights(streetPointSites);

  function nearbyLights(cells, camera, range, active) {
    const { x: cx, y: cy, z: cz } = camera.position;
    const me = camera.matrixWorld.elements;
    const fwdX = -me[8], fwdZ = -me[10];
    let count = 0;
    for (let ix = Math.floor((cx - range) / LIGHT_CELL); ix <= Math.floor((cx + range) / LIGHT_CELL); ix++) {
      for (let iz = Math.floor((cz - range) / LIGHT_CELL); iz <= Math.floor((cz + range) / LIGHT_CELL); iz++) {
        for (const s of cells.get(ix + ',' + iz) || []) {
          const dx = s.x - cx, dz = s.z - cz;
          const d2 = dx * dx + dz * dz + cy * cy;
          if (d2 > range * range) continue;
          const effDist = Math.sqrt(d2) + Math.max(0, 6.0 - dx * fwdX - dz * fwdZ) * 2.8;
          if (effDist >= range) continue;
          s._effDist = effDist;
          active[count++] = s;
        }
      }
    }
    active.length = count;
    if (count > 1) active.sort((a, b) => a._effDist - b._effDist);
    return count;
  }

  const activeCobras = [];
  const activePoints = [];

  function smoothFade(d, start, end) {
    const t = Math.min(1, Math.max(0, (end - d) / (end - start)));
    return t * t * (3 - 2 * t);
  }

  function update(camera) {
    if (!camera) return;
    treeField.update(camera.position);
    sidewalkObjects.update(camera.position);
    const glow = cityUniforms.uInteriorGlow.value;
    // Increase streetlight intensity toward dusk.
    const lampScale = Math.min(1.25, Math.max(0.0, (glow - 0.36) * 1.15));
    if (lampScale <= 0.001) {
      for (let i = 0; i < STREETLIGHT_SPOT_POOL; i++) {
        streetlightSpotPool[i].intensity = 0;
        streetlightSpotPool[i].position.set(0, -1000, 0);
      }
      for (let i = 0; i < STREET_POINT_POOL; i++) {
        streetPointPool[i].intensity = 0;
        streetPointPool[i].position.set(0, -1000, 0);
      }
      return;
    }

    const cobraCount = nearbyLights(cobraCells, camera, STREETLIGHT_DIST, activeCobras);

    const cobraCutoff = cobraCount > STREETLIGHT_SPOT_POOL
      ? Math.min(STREETLIGHT_DIST, activeCobras[STREETLIGHT_SPOT_POOL]._effDist)
      : STREETLIGHT_DIST;
    const spotUsed = Math.min(cobraCount, STREETLIGHT_SPOT_POOL);
    for (let i = 0; i < spotUsed; i++) {
      const s = activeCobras[i];
      const fade = smoothFade(s._effDist, cobraCutoff * 0.62, cobraCutoff);
      const spot = streetlightSpotPool[i];
      spot.position.set(s.x, s.y, s.z);
      spot.target.position.set(s.tx, 0.0, s.tz);
      spot.target.updateMatrixWorld();
      spot.intensity = 88.0 * lampScale * fade;
    }
    for (let i = spotUsed; i < STREETLIGHT_SPOT_POOL; i++) {
      streetlightSpotPool[i].intensity = 0;
      streetlightSpotPool[i].position.set(0, -1000, 0);
    }

    const ptCount = nearbyLights(pointCells, camera, STREET_POINT_DIST, activePoints);

    const ptCutoff = ptCount > STREET_POINT_POOL
      ? Math.min(STREET_POINT_DIST, activePoints[STREET_POINT_POOL]._effDist)
      : STREET_POINT_DIST;
    const ptUsed = Math.min(ptCount, STREET_POINT_POOL);
    for (let i = 0; i < ptUsed; i++) {
      const s = activePoints[i];
      const fade = smoothFade(s._effDist, ptCutoff * 0.62, ptCutoff);
      const pt = streetPointPool[i];
      pt.color.setHex(s.color);
      pt.position.set(s.x, s.y, s.z);
      pt.distance = s.dist;
      pt.intensity = s.intensity * lampScale * fade;
    }
    for (let i = ptUsed; i < STREET_POINT_POOL; i++) {
      streetPointPool[i].intensity = 0;
      streetPointPool[i].position.set(0, -1000, 0);
    }
  }

  scene.add(group);
  return {
    group, footprints, hydrants: hydrantPositions, signalClock, signalIntersections, audioSignals, treeField, sidewalkObjects, colliders: [...placed.colliders, ...furniture], update
  };
}

export { buildStreetDetails };
