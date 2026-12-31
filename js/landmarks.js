import * as THREE from 'three/webgpu';
import { getBlockBounds, LANDMARK_SITES, BLOCKS } from './city-config.js';
import {
  createWeatheredStoneMaterial,
  createParkLawnMaterial,
  createPreWarBuildingMaterial,
  createCurtainWallMaterial,
  createFacadeBoxes,
  createChryslerCrownMaterial
} from './tsl-materials.js';
import { BillboardBuilder, coverWall, RIBBON_HEIGHT } from './billboards.js';
import { mulberry32 } from './random.js';
import { batchStaticGroupMeshes } from './batching.js';

let bryantParkLawn;

// Custom architectural 3D models for Midtown Manhattan's iconic landmarks

function buildLandmarks(scene) {
  const group = new THREE.Group();
  group.name = 'ManhattanLandmarks';
  const colliders = [];

  const limestoneTrimMat = createWeatheredStoneMaterial(0xd3c9b6, { roughness: 0.72 });
  const stainlessSteelMat = new THREE.MeshStandardNodeMaterial({
    color: 0xe2ebf4,
    metalness: 0.88,
    roughness: 0.12
  });
  const chryslerCrownMat = createChryslerCrownMaterial();
  const darkBronzeFrameMat = new THREE.MeshStandardNodeMaterial({
    color: 0x26221e,
    roughness: 0.36,
    metalness: 0.72
  });
  const copperRoofMat = new THREE.MeshStandardNodeMaterial({
    color: 0x4b8770,
    roughness: 0.52,
    metalness: 0.28
  });
  const beaconMat = new THREE.MeshBasicNodeMaterial({
    color: 0xff2b2b
  });
  const warmFloodMat = new THREE.MeshStandardNodeMaterial({
    color: 0xffe8be,
    emissive: 0xffc870,
    emissiveIntensity: 1.35,
    roughness: 0.28
  });

  // Illuminated MetLife crown sign canvas texture
  const metlifeSignCanvas = document.createElement('canvas');
  metlifeSignCanvas.width = 512;
  metlifeSignCanvas.height = 128;
  const mlCtx = metlifeSignCanvas.getContext('2d');
  mlCtx.fillStyle = '#24221f';
  mlCtx.fillRect(0, 0, 512, 128);
  mlCtx.strokeStyle = '#6e665c';
  mlCtx.lineWidth = 6;
  mlCtx.strokeRect(4, 4, 504, 120);
  mlCtx.fillStyle = '#fff5dc';
  mlCtx.font = '900 76px Inter, Arial, sans-serif';
  mlCtx.textAlign = 'center';
  mlCtx.textBaseline = 'middle';
  mlCtx.fillText('METLIFE', 256, 68);
  const metlifeSignTex = new THREE.CanvasTexture(metlifeSignCanvas);
  metlifeSignTex.colorSpace = THREE.SRGBColorSpace;
  const metlifeSignMat = new THREE.MeshBasicNodeMaterial({ map: metlifeSignTex });

  // Shared canonical landmark facade TSL materials (avoids compiling 13 separate WGSL pipelines)
  const MARBLE_STONE = {
    stoneColor: 0xe6e0d4,
    trimColor: 0xa09888,
    windowGlassColor: 0x1a2634,
    windowWidth: 2.4,
    floorHeight: 3.6,
    litProbability: 0.60,
    warmth: 0.82,
    seed: 30.19
  };
  const SILVER_CURTAIN = {
    glassTint: 0x1e3e5a,
    frameTint: 0xc8d2dc,
    windowWidth: 2.8,
    floorHeight: 4.0,
    litProbability: 0.62,
    warmth: 0.52,
    reflectivity: 0.94,
    seed: 77.4
  };
  const BRONZE_CURTAIN = {
    glassTint: 0x242a32,
    frameTint: 0x48423c,
    windowWidth: 2.5,
    floorHeight: 3.7,
    litProbability: 0.66,
    warmth: 0.72,
    reflectivity: 0.88,
    seed: 58.2
  };
  const landmarkMarbleStoneMat = createPreWarBuildingMaterial(MARBLE_STONE);
  const landmarkSilverCurtainMat = createCurtainWallMaterial(SILVER_CURTAIN);
  const landmarkBronzeCurtainMat = createCurtainWallMaterial(BRONZE_CURTAIN);
  // Their box-local twins: box-shaped parts are re-emitted as facade boxes at the end (see below)
  const boxLocalTwins = new Map([
    [landmarkMarbleStoneMat, createPreWarBuildingMaterial({ ...MARBLE_STONE, boxLocal: true })],
    [landmarkSilverCurtainMat, createCurtainWallMaterial({ ...SILVER_CURTAIN, boxLocal: true })],
    [landmarkBronzeCurtainMat, createCurtainWallMaterial({ ...BRONZE_CURTAIN, boxLocal: true })]
  ]);

  // -------------------------------------------------------------------------------------------------------------------
  // The walls of most landmarks are surveyed buildings & their setbacks (towers.js); here are their crowns & fronts, in metres.
  // The others are modelled around a local origin, then fitted onto their real lots (city-config.js LANDMARK_SITES: the
  // OpenStreetMap outline's grid-aligned box): scaled up to its real height (as wide as the real outline allows, about
  // the model's centre) and moved so its centre stands on the outline's centre. Its colliders follow.
  // -------------------------------------------------------------------------------------------------------------------
  function fitToSite(objs, site, c0, { height, horizontal, offset = [0, 0] } = {}) {
    if (!site) return;
    const box = new THREE.Box3();
    for (const o of objs) {
      o.updateMatrixWorld(true);
      box.expandByObject(o);
    }
    const size = box.getSize(new THREE.Vector3());
    const c = box.getCenter(new THREE.Vector3());
    const sy = height ? height / size.y : 1;
    // as tall as the real building, but never wider than its real outline (+6%) in either direction
    const sx = horizontal ?? Math.min(sy, Math.min(site.w / size.x, site.d / size.z) * 1.06), sz = sx;
    const tx = site.x + offset[0];
    const tz = site.z + offset[1];
    for (const o of objs) {
      o.position.set(tx + (o.position.x - c.x) * sx, o.position.y * sy, tz + (o.position.z - c.z) * sz);
      o.scale.multiply(new THREE.Vector3(sx, sy, sz));
    }
    for (let i = c0; i < colliders.length; i++) {
      const k = colliders[i];
      const x0 = tx + (k.minX - c.x) * sx;
      const x1 = tx + (k.maxX - c.x) * sx;
      const z0 = tz + (k.minZ - c.z) * sz;
      const z1 = tz + (k.maxZ - c.z) * sz;
      k.minX = Math.min(x0, x1);
      k.maxX = Math.max(x0, x1);
      k.minZ = Math.min(z0, z1);
      k.maxZ = Math.max(z0, z1);
      k.maxY *= sy;
    }
  }
  const site = (name) => LANDMARK_SITES[name];
  // A park block's curb island as a site (Bryant Park & the library)
  const blockSite = (parkName) => {
    const b = BLOCKS.filter((q) => q.parkName === parkName && !q.median).sort((p, q) => q.area - p.area)[0];
    return b && { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2, w: b.maxX - b.minX - 9.2, d: b.maxZ - b.minZ - 9.2 };
  };

  // =========================================================================
  // 1. EMPIRE STATE BUILDING (Col 2, Row 5: 5th Ave & 34th St)
  // =========================================================================
  {
    // The tower's setbacks are the survey's (towers.js). Its crown starts on the 86th floor, 320 m up, in the middle of the shaft
    const crown = site('Empire State Building'), up = 1.409;
    const esb = new THREE.Group();
    esb.position.set(crown.x + 0.5, 330 - 245 * up, crown.z + 2.5);
    esb.scale.set(1.06, up, 1.06);

    // 86th-Floor Outdoor Observation Deck Terrace, Parapet Railing & Mullioned Glass Core
    const obsTerrace = new THREE.Mesh(new THREE.BoxGeometry(40.4, 1.1, 25), limestoneTrimMat);
    obsTerrace.position.y = 238.4;
    esb.add(obsTerrace);

    for (const pz of [-12.3, 12.3]) {
      const railZ = new THREE.Mesh(new THREE.BoxGeometry(40.2, 1.25, 0.32), stainlessSteelMat);
      railZ.position.set(0, 239.5, pz);
      esb.add(railZ);
    }
    for (const px of [-20, 20]) {
      const railX = new THREE.Mesh(new THREE.BoxGeometry(0.32, 1.25, 24.6), stainlessSteelMat);
      railX.position.set(px, 239.5, 0);
      esb.add(railX);
    }

    const obsDeck = new THREE.Mesh(new THREE.BoxGeometry(36, 6.4, 20.6), warmFloodMat);
    obsDeck.position.y = 238.8 + 3.2;
    esb.add(obsDeck);

    // Architectural window mullions & upper cornice on 86th-floor observatory
    for (let mx = -15; mx <= 15; mx += 3.0) {
      const mullionZ = new THREE.Mesh(new THREE.BoxGeometry(0.45, 6.4, 20.95), darkBronzeFrameMat);
      mullionZ.position.set(mx, 242.0, 0);
      esb.add(mullionZ);
    }
    for (let mz = -7.5; mz <= 7.5; mz += 2.5) {
      const mullionX = new THREE.Mesh(new THREE.BoxGeometry(36.35, 6.4, 0.45), darkBronzeFrameMat);
      mullionX.position.set(0, 242.0, mz);
      esb.add(mullionX);
    }
    const obsCap = new THREE.Mesh(new THREE.BoxGeometry(37, 0.9, 21.6), limestoneTrimMat);
    obsCap.position.y = 245.2;
    esb.add(obsCap);

    const mast = new THREE.Mesh(new THREE.CylinderGeometry(4.6, 6.2, 30, 16), stainlessSteelMat);
    mast.position.y = 245 + 15;
    esb.add(mast);

    const ring102 = new THREE.Mesh(new THREE.CylinderGeometry(5.1, 5.1, 3.2, 16), warmFloodMat);
    ring102.position.y = 271;
    esb.add(ring102);

    const dome = new THREE.Mesh(new THREE.CylinderGeometry(1.8, 4.6, 8, 16), stainlessSteelMat);
    dome.position.y = 276.5;
    esb.add(dome);

    const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 1.4, 44, 12), stainlessSteelMat);
    spire.position.y = 280.5 + 22;
    esb.add(spire);

    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.95, 8, 8), beaconMat);
    beacon.position.y = 325.2;
    esb.add(beacon);

    group.add(esb);
  }

  // =========================================================================
  // 2. CHRYSLER BUILDING (Lexington Ave & 42nd St): its crown over the survey's setbacks (towers.js)
  // =========================================================================
  {
    const s0 = site('Chrysler Building');
    const chrysler = new THREE.Group();
    chrysler.position.set(s0.x + 0.2, 0, s0.z - 0.8);

    // The eagles on the 61st floor, looking out from the corners
    for (const gx of [-1, 1]) {
      for (const gz of [-1, 1]) {
        const eagle = new THREE.Mesh(new THREE.ConeGeometry(0.95, 4.6, 6), stainlessSteelMat);
        eagle.position.set(gx * 14.2, 199, gz * 14.2);
        eagle.rotation.set(gz * Math.PI * 0.42, 0, -gx * Math.PI * 0.42);
        chrysler.add(eagle);
      }
    }

    // Seven terraced arches on every side, each a vault through the crown: [width, foot, top], in metres. Triangular windows
    // radiate along their rims
    for (const [w, foot, top] of [[22.2, 226.5, 235], [20.4, 226, 242], [17.3, 234, 249], [13.9, 240, 256], [9.9, 247, 262], [8.1, 254, 267], [5.8, 260, 272]]) {
      const half = w / 2, rise = half * 1.2, spring = top - rise, depth = w * 0.94, rim = Math.max(0.35, 1 - 4.6 / half);
      const arch = (a, k) => [-Math.cos(a) * half * k, spring + Math.sin(a) * rise * k];
      const STEPS = 20;
      const front = { positions: [], uvs: [] }, steel = { positions: [], uvs: [] };
      const quad = (part, a, b, c, d, uvs) => {
        for (const k of [0, 1, 2, 0, 2, 3]) {
          part.positions.push(...[a, b, c, d][k]);
          part.uvs.push(...(uvs ? uvs[k] : [0, 0]));
        }
      };
      for (let i = 0; i < STEPS; i++) {
        const a0 = (i / STEPS) * Math.PI, a1 = ((i + 1) / STEPS) * Math.PI;
        const [x0, y0] = arch(a0, 1), [x1, y1] = arch(a1, 1), [u0, v0] = arch(a0, rim), [u1, v1] = arch(a1, rim), z = depth / 2;
        const uvs = [[i / STEPS, 0], [(i + 1) / STEPS, 0], [(i + 1) / STEPS, 1], [i / STEPS, 1]];
        quad(front, [u0, v0, z], [u1, v1, z], [x1, y1, z], [x0, y0, z], uvs);
        quad(front, [u1, v1, -z], [u0, v0, -z], [x0, y0, -z], [x1, y1, -z], [uvs[1], uvs[0], uvs[3], uvs[2]]);
        quad(steel, [x0, y0, z], [x1, y1, z], [x1, y1, -z], [x0, y0, -z]);
        quad(steel, [0, spring, z], [u1, v1, z], [u0, v0, z], [0, spring, z]);
        quad(steel, [0, spring, -z], [u0, v0, -z], [u1, v1, -z], [0, spring, -z]);
      }
      for (const z of [-depth / 2, depth / 2]) {
        const x = Math.sign(z) * half;
        quad(steel, [-x, foot, z], [x, foot, z], [x, spring, z], [-x, spring, z]);
        quad(steel, [x, foot, z], [x, foot, -z], [x, spring, -z], [x, spring, z]);
      }
      for (const [part, material] of [[front, chryslerCrownMat], [steel, stainlessSteelMat]]) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(part.positions, 3));
        geometry.setAttribute('uv', new THREE.Float32BufferAttribute(part.uvs, 2));
        geometry.computeVertexNormals();
        for (const turn of [0, Math.PI / 2]) {
          const mesh = new THREE.Mesh(geometry, material);
          mesh.rotation.y = turn;
          mesh.castShadow = mesh.receiveShadow = true;
          chrysler.add(mesh);
        }
      }
    }

    const needle = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 1.6, 50, 12), stainlessSteelMat);
    needle.position.y = 294;
    chrysler.add(needle);
    const cBeacon = new THREE.Mesh(new THREE.SphereGeometry(0.8, 8, 8), beaconMat);
    cBeacon.position.y = 319;
    chrysler.add(cBeacon);
    group.add(chrysler);
  }

  // =========================================================================
  // 4. GRAND CENTRAL TERMINAL (42nd St & Park Ave): its front on 42nd Street; the walls are the survey's
  // =========================================================================
  {
    const terminal = site('Grand Central Terminal');
    // Modelled 62 m wide, around a front 28 m south of its middle
    const gctGroup = new THREE.Group();
    gctGroup.position.set(terminal.x, 0, terminal.z + 34.6 - 28 * 1.4);
    gctGroup.scale.setScalar(1.4);

    const gctRoof = new THREE.Mesh(new THREE.BoxGeometry(56, 5.4, 22), copperRoofMat);
    gctRoof.position.set(0, 25.8, 13);
    gctGroup.add(gctRoof);

    // 3 Monumental Beaux-Arts Arched Windows on 42nd St with dark bronze muntin bars & paired Corinthian columns
    for (const wx of [-17, 0, 17]) {
      const archWin = new THREE.Mesh(new THREE.BoxGeometry(9.2, 14.2, 0.8), warmFloodMat);
      archWin.position.set(wx, 11.8, 28.05);
      gctGroup.add(archWin);

      const archTop = new THREE.Mesh(new THREE.CylinderGeometry(4.6, 4.6, 0.8, 16), warmFloodMat);
      archTop.rotation.x = Math.PI * 0.5;
      archTop.position.set(wx, 18.9, 28.05);
      gctGroup.add(archTop);

      // Bronze window mullions inside each monumental arch
      for (const mx of [-2.3, 0, 2.3]) {
        const vBar = new THREE.Mesh(new THREE.BoxGeometry(0.32, 16.5, 0.95), darkBronzeFrameMat);
        vBar.position.set(wx + mx, 13.0, 28.1);
        gctGroup.add(vBar);
      }
      for (const my of [8.5, 13.0, 17.5]) {
        const hBar = new THREE.Mesh(new THREE.BoxGeometry(9.2, 0.32, 0.95), darkBronzeFrameMat);
        hBar.position.set(wx, my, 28.1);
        gctGroup.add(hBar);
      }
    }

    // Paired Beaux-Arts Indiana Limestone Corinthian Columns flanking the 3 arches
    for (const cx of [-25.5, -23.0, -9.8, -7.2, 7.2, 9.8, 23.0, 25.5]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.70, 18.2, 12), limestoneTrimMat);
      col.position.set(cx, 12.2, 28.45);
      col.castShadow = true;
      gctGroup.add(col);
    }

    // Classical cornice entablature & stepped Mercury/Hercules/Minerva clock pediment
    const gctEntablature = new THREE.Mesh(new THREE.BoxGeometry(58, 1.8, 2.2), limestoneTrimMat);
    gctEntablature.position.set(0, 22.4, 28.2);
    gctGroup.add(gctEntablature);

    const pediment = new THREE.Mesh(new THREE.BoxGeometry(16, 4.8, 2.2), limestoneTrimMat);
    pediment.position.set(0, 25.4, 27.6);
    gctGroup.add(pediment);

    const pedimentPeak = new THREE.Mesh(new THREE.BoxGeometry(9.5, 2.4, 2.2), limestoneTrimMat);
    pedimentPeak.position.set(0, 28.6, 27.6);
    gctGroup.add(pedimentPeak);

    const clockBezel = new THREE.Mesh(new THREE.CylinderGeometry(2.55, 2.55, 0.75, 20), darkBronzeFrameMat);
    clockBezel.rotation.x = Math.PI * 0.5;
    clockBezel.position.set(0, 25.8, 28.55);
    gctGroup.add(clockBezel);

    const clockGlow = new THREE.Mesh(new THREE.CylinderGeometry(2.05, 2.05, 0.85, 20), warmFloodMat);
    clockGlow.rotation.x = Math.PI * 0.5;
    clockGlow.position.set(0, 25.8, 28.6);
    gctGroup.add(clockGlow);

    group.add(gctGroup);

    // The sign on both broad sides of the MetLife Building, under its roof
    const metlife = site('MetLife Building');
    const signBand = new THREE.Mesh(new THREE.BoxGeometry(34, 8.4, 43.4), metlifeSignMat);
    signBand.position.set(metlife.x, 238, metlife.z + 11.1);
    group.add(signBand);
  }

  // =========================================================================
  // 5. BRYANT PARK & NEW YORK PUBLIC LIBRARY (Col 2, Row 4: 5th Ave & 42nd St)
  // =========================================================================
  {
    const bpGroup = new THREE.Group();

    const lawnWall = new THREE.Mesh(new THREE.BoxGeometry(46, 0.85, 60), limestoneTrimMat);
    lawnWall.position.set(-14, 0.42, 0);
    lawnWall.receiveShadow = true;
    bpGroup.add(lawnWall);

    const lawn = new THREE.Mesh(new THREE.BoxGeometry(38, 0.28, 48), createParkLawnMaterial(true));
    lawn.position.set(-13, 0.92, 0);
    lawn.receiveShadow = true;
    bpGroup.add(lawn);

    const fountainBasin = new THREE.Mesh(new THREE.CylinderGeometry(5.8, 6.2, 1.1, 20), limestoneTrimMat);
    fountainBasin.position.set(-29, 0.9, 0);
    bpGroup.add(fountainBasin);

    const fountainWater = new THREE.Mesh(
      new THREE.CylinderGeometry(5.2, 5.2, 0.16, 20),
      new THREE.MeshStandardNodeMaterial({ color: 0x24789c, emissive: 0x0a2e40, roughness: 0.12, metalness: 0.65 })
    );
    fountainWater.position.set(-29, 1.42, 0);
    bpGroup.add(fountainWater);

    const carouselBase = new THREE.Mesh(new THREE.CylinderGeometry(3.8, 4.0, 2.8, 14), limestoneTrimMat);
    carouselBase.position.set(-12, 2.2, 21);
    bpGroup.add(carouselBase);
    const carouselRoof = new THREE.Mesh(
      new THREE.ConeGeometry(4.4, 2.2, 14),
      new THREE.MeshStandardNodeMaterial({ color: 0xb83228, roughness: 0.45 })
    );
    carouselRoof.position.set(-12, 4.6, 21);
    bpGroup.add(carouselRoof);

    // The library's walls & roofs are the survey's (towers.js), its portico on Fifth Avenue is a model
    const nypl = site('Stephen A. Schwarzman Building');
    const library = new THREE.Group();
    library.position.set(nypl.x + 43.4 - 33.4, 0, nypl.z + 2.4);
    library.scale.set(1, 1.08, 1.45);
    // Beaux-Arts 5th Avenue Colonnaded Portico: recessed marble vestibule, 3 arched bronze/glass portals & 6 Corinthian columns
    const porticoBack = new THREE.Mesh(new THREE.BoxGeometry(2.6, 18.5, 22), landmarkMarbleStoneMat);
    porticoBack.position.set(32.2, 9.25, 0);
    porticoBack.castShadow = true;
    porticoBack.receiveShadow = true;
    library.add(porticoBack);

    for (const pz of [-6.4, 0, 6.4]) {
      const archFrame = new THREE.Mesh(new THREE.BoxGeometry(1.1, 11.8, 4.2), darkBronzeFrameMat);
      archFrame.position.set(33.3, 8.2, pz);
      library.add(archFrame);

      const archGlass = new THREE.Mesh(new THREE.BoxGeometry(1.25, 10.6, 3.2), warmFloodMat);
      archGlass.position.set(33.35, 8.0, pz);
      library.add(archGlass);
    }

    for (const cz of [-9.6, -5.8, -2.2, 2.2, 5.8, 9.6]) {
      const column = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.66, 14.2, 12), limestoneTrimMat);
      column.position.set(34.8, 9.5, cz);
      column.castShadow = true;
      column.receiveShadow = true;
      library.add(column);
    }

    const porticoEntablature = new THREE.Mesh(new THREE.BoxGeometry(4.2, 2.2, 22.4), limestoneTrimMat);
    porticoEntablature.position.set(33.6, 17.6, 0);
    porticoEntablature.castShadow = true;
    library.add(porticoEntablature);

    const porticoAttic = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.0, 16.0), limestoneTrimMat);
    porticoAttic.position.set(33.4, 19.6, 0);
    library.add(porticoAttic);

    const stairs = new THREE.Mesh(new THREE.BoxGeometry(5.5, 2.4, 18), limestoneTrimMat);
    stairs.position.set(35.5, 1.2, 0);
    stairs.receiveShadow = true;
    library.add(stairs);

    for (const lz of [-10.5, 10.5]) {
      const pedestal = new THREE.Mesh(new THREE.BoxGeometry(3.2, 2.2, 2.2), limestoneTrimMat);
      pedestal.position.set(35.8, 1.1, lz);
      library.add(pedestal);
      const lion = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.4, 1.2), limestoneTrimMat);
      lion.position.set(36.0, 2.8, lz);
      library.add(lion);
    }

    group.add(library);

    group.add(bpGroup);
    // Its lot reaches to Fifth Avenue's sidewalk, and the lawn takes the western half
    const lot = blockSite('Bryant Park'), scale = { x: lot.w / 75.25, y: 1.23, z: lot.d / 60 };
    bpGroup.position.set(lot.x - 0.625 * scale.x, 0, lot.z);
    bpGroup.scale.set(scale.x, scale.y, scale.z);
    bpGroup.updateMatrixWorld(true);
    const lb = new THREE.Box3().setFromObject(lawn);
    bryantParkLawn = { minX: lb.min.x, maxX: lb.max.x, minZ: lb.min.z, maxZ: lb.max.z, top: lb.max.y };
  }

  // =========================================================================
  // 6. ONE TIMES SQUARE & BROADWAY LED CANYON (Col 1, Row 3 & Broadway Corridor)
  // =========================================================================
  {
    const c0 = colliders.length;
    const b = getBlockBounds(1, 3);
    const tsGroup = new THREE.Group();
    tsGroup.position.set(b.cx, 0, b.cz);

    const darkFacadeMat = landmarkBronzeCurtainMat;

    const otsH = 118;
    // Its plan, a wedge between Broadway and 7th Avenue: 19 m wide on 42nd St and 7 m on 43rd St, 42.5 m apart. Metres from
    // the middle of its box, from the north-east corner on, in the order in which the text around it is read.
    const plan = [[-1.5, -21.25], [-8.5, -21.25], [-9.5, 21.25], [9.5, 21.25]];
    const towerGeo = new THREE.ExtrudeGeometry(new THREE.Shape(plan.map(([x, z]) => new THREE.Vector2(x, -z))), { depth: otsH, bevelEnabled: false });
    towerGeo.rotateX(-Math.PI / 2);
    const otsTower = new THREE.Mesh(towerGeo, darkFacadeMat);
    otsTower.castShadow = true;
    otsTower.receiveShadow = true;
    tsGroup.add(otsTower);

    const ballMast = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.5, 17, 8), stainlessSteelMat);
    ballMast.position.set(-3, otsH + 8.5, 0);
    tsGroup.add(ballMast);

    const nyeBall = new THREE.Mesh(
      new THREE.SphereGeometry(1.85, 14, 14),
      new THREE.MeshBasicNodeMaterial({ color: 0x88f5ff })
    );
    nyeBall.position.set(-3, otsH + 14, 0);
    tsGroup.add(nyeBall);

    // (the towers around the bowtie are the procedural blocks' Broadway flush walls & billboards now)
    group.add(tsGroup);
    fitToSite([tsGroup], site('One Times Square'), c0, { height: 127, horizontal: 1, offset: [-0.5, -0.85] }); // 111 m to the roof

    // Screens up three of its sides, over a news ribbon that runs all the way round
    tsGroup.updateMatrixWorld(true);
    const tower = new THREE.Box3().setFromObject(otsTower);
    const middle = tower.getCenter(new THREE.Vector3());
    const corners = plan.map(([x, z]) => ({ x: middle.x + x, z: middle.z + z }));
    colliders.push({ minX: tower.min.x, maxX: tower.max.x, minZ: tower.min.z, maxZ: tower.max.z, maxY: tower.max.y, polygon: { outer: corners, holes: [] } });
    const builder = new BillboardBuilder();
    const random = mulberry32(1928); // the year of its first ribbon
    let along = 0;
    corners.forEach((from, i) => {
      const to = corners[(i + 1) % 4];
      const width = Math.hypot(to.x - from.x, to.z - from.z);
      const at = { x: (from.x + to.x) / 2, z: (from.z + to.z) / 2, nx: (from.z - to.z) / width, nz: (to.x - from.x) / width };
      builder.addRibbon({ ...at, y: 9 }, width + 0.9, 0, along);
      along += width + 0.9;
      if (i < 3) coverWall(builder, at, width, 9.6 + RIBBON_HEIGHT / 2, tower.max.y - 6, random, false);
    });
    group.add(builder.build('OneTimesSquare'));
  }

  // =========================================================================
  // 7. ROCKEFELLER PLAZA & THE SEAGRAM BUILDING'S PLAZA; their towers are the survey's
  // =========================================================================
  {
    const rock = site('30 Rockefeller Plaza');
    const prometheus = new THREE.Mesh(
      new THREE.TorusGeometry(2.6, 0.45, 10, 20),
      new THREE.MeshStandardNodeMaterial({ color: 0xffc845, metalness: 0.65, roughness: 0.22 })
    );
    prometheus.position.set(rock.x + 94, 3.8, rock.z); // across the plaza from the tower
    prometheus.rotation.y = Math.PI * 0.5;
    group.add(prometheus);

    const seagram = site('Seagram Building');
    const poolMat = new THREE.MeshStandardNodeMaterial({ color: 0x1e5266, roughness: 0.1, metalness: 0.7 });
    for (const pz of [-18, 18]) {
      const pool = new THREE.Mesh(new THREE.BoxGeometry(14, 0.55, 12), poolMat);
      pool.position.set(seagram.x - 42, 0.42, seagram.z + pz);
      group.add(pool);
    }
  }

  // =========================================================================
  // 11. ONE WORLD TRADE CENTER (LOWER MANHATTAN · VESEY ST & FULTON ST)
  // =========================================================================
  {
    const c0 = colliders.length;
    const owtcGroup = new THREE.Group();
    owtcGroup.position.set(-260, 0, 1234);

    const owtcMat = landmarkSilverCurtainMat;
    const podiumFinMat = new THREE.MeshStandardNodeMaterial({
      color: 0xc8d4e0,
      roughness: 0.22,
      metalness: 0.85
    });

    // 52m-tall Glass & Steel Podium Base with Vertical Prismatic Louver Fins
    const basePodium = new THREE.Mesh(new THREE.BoxGeometry(48, 52, 48), owtcMat);
    basePodium.position.y = 26;
    basePodium.castShadow = true;
    basePodium.receiveShadow = true;
    owtcGroup.add(basePodium);

    for (let f = -20; f <= 20; f += 5) {
      const finNS = new THREE.Mesh(new THREE.BoxGeometry(0.45, 44, 49.2), podiumFinMat);
      finNS.position.set(f, 28, 0);
      owtcGroup.add(finNS);

      const finEW = new THREE.Mesh(new THREE.BoxGeometry(49.2, 44, 0.45), podiumFinMat);
      finEW.position.set(0, 28, f);
      owtcGroup.add(finEW);
    }

    // Illuminated Vesey St / Fulton St Double-Height Glass Lobby Portals
    const lobbyNS = new THREE.Mesh(new THREE.BoxGeometry(24, 9.5, 48.6), warmFloodMat);
    lobbyNS.position.set(0, 4.8, 0);
    owtcGroup.add(lobbyNS);
    const lobbyEW = new THREE.Mesh(new THREE.BoxGeometry(48.6, 9.5, 24), warmFloodMat);
    lobbyEW.position.set(0, 4.8, 0);
    owtcGroup.add(lobbyEW);

    //Podium Setback Collar at y = 52m
    const podiumCollar = new THREE.Mesh(new THREE.BoxGeometry(49.6, 1.8, 49.6), podiumFinMat);
    podiumCollar.position.y = 52.0;
    owtcGroup.add(podiumCollar);

    // True Flat-Faceted Chamfered Square Antiprism Shaft (8 razor-sharp triangular glass planes)
    // from the 61 m wide square of the base to one as wide as its sides' middles are apart, turned by 45 degrees
    const antiprism = [];
    const foot = 24, shaftHeight = 235;
    for (let i = 0; i < 4; i++) {
      const turned = (k, r) => [r * Math.cos(k * Math.PI / 4), r * Math.sin(k * Math.PI / 4)];
      const [ax, az] = turned(2 * i - 1, foot * Math.SQRT2), [bx, bz] = turned(2 * i + 1, foot * Math.SQRT2);
      const [cx, cz] = turned(2 * i, foot), [dx, dz] = turned(2 * i + 2, foot);
      antiprism.push(ax, 0, az, cx, shaftHeight, cz, bx, 0, bz);
      antiprism.push(bx, 0, bz, cx, shaftHeight, cz, dx, shaftHeight, dz);
      antiprism.push(0, shaftHeight, 0, dx, shaftHeight, dz, cx, shaftHeight, cz);
    }
    const shaftGeo = new THREE.BufferGeometry();
    shaftGeo.setAttribute('position', new THREE.Float32BufferAttribute(antiprism, 3));
    shaftGeo.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(antiprism.length / 3 * 2), 2));
    shaftGeo.computeVertexNormals();
    const shaft = new THREE.Mesh(shaftGeo, owtcMat);
    shaft.position.y = 52;
    shaft.castShadow = true;
    shaft.receiveShadow = true;
    owtcGroup.add(shaft);

    const parapetRing = new THREE.Mesh(new THREE.CylinderGeometry(15.5, 15.5, 8, 16), warmFloodMat);
    parapetRing.position.y = 291;
    owtcGroup.add(parapetRing);

    const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 2.2, 68, 12), podiumFinMat);
    spire.position.y = 295 + 34;
    owtcGroup.add(spire);

    const beacon = new THREE.Mesh(new THREE.SphereGeometry(1.4, 10, 10), warmFloodMat);
    beacon.position.y = 364;
    owtcGroup.add(beacon);

    group.add(owtcGroup);
    colliders.push({
      minX: -285,
      maxX: -235,
      minZ: 1209,
      maxZ: 1259,
      maxY: 364
    });
    fitToSite([owtcGroup], site('One World Trade Center'), c0, { height: 541, horizontal: 1.27 }); // a 61 m square base
  }

  // Box-shaped facade parts (unrotated) become box-local facade boxes: every wall laid out in whole window bays between
  // solid masonry corners, like the procedural blocks, so no window is cut by a corner. Rotated & non-box
  // parts (One WTC's antiprism) keep the world-space window grid.
  group.updateMatrixWorld(true);
  const facadeBoxes = new Map();
  const boxParts = [];
  group.traverse((obj) => {
    if (obj.isMesh && boxLocalTwins.has(obj.material) && obj.geometry.type === 'BoxGeometry') boxParts.push(obj);
  });
  const partPos = new THREE.Vector3();
  const partRot = new THREE.Quaternion();
  const partScale = new THREE.Vector3();
  for (const m of boxParts) {
    m.matrixWorld.decompose(partPos, partRot, partScale);
    if (Math.abs(partRot.w) < 0.99999) continue;
    const { width, height, depth } = m.geometry.parameters;
    const twin = boxLocalTwins.get(m.material);
    if (!facadeBoxes.has(twin)) facadeBoxes.set(twin, []);
    facadeBoxes.get(twin).push({ x: partPos.x, y: partPos.y, z: partPos.z, w: width * partScale.x, h: height * partScale.y, d: depth * partScale.z });
    m.removeFromParent();
  }
  for (const [mat, boxes] of facadeBoxes) {
    const inst = createFacadeBoxes(mat, boxes);
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);
  }

  batchStaticGroupMeshes(group, new Set([stainlessSteelMat]));

  scene.add(group);
  return { group, colliders };
}

export { buildLandmarks, bryantParkLawn };
