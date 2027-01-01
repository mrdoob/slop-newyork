import * as THREE from 'three/webgpu';
import { buildCityGrid } from './city-grid.js';
import { buildBoroughs } from './boroughs.js';
import { buildLandmarks } from './landmarks.js';
import { buildCityBlocks } from './buildings.js';
import { REAL_BUILDINGS } from './building-geodata.js';
import { buildStreetDetails } from './street-details.js';
import { createTrafficSystem, createHighwayTraffic } from './traffic.js';
import { carsModelled } from './cars.js';
import { buildRoadPaint } from './road-paint.js';
import { ThirdPersonControllerManager } from './controllers.js';
import { VehicleLighting, lampScale } from './vehicle-lights.js';
import { LampGlare } from './lamp-glare.js';
import { cityUniforms } from './tsl-materials.js';
import { CameraSystem } from './cameras.js';
import { LightingSystem } from './lighting.js';
import { createStreetLight } from './street-light.js';
import { createHeightMap, setupDistantShadows, createScreenLight, SCREEN_LIGHT_PARTS } from './city-light.js';
import { collectScreens, createBillboardPlayer, channelLight, CHANNEL_COUNT } from './billboards.js';
import { setupSceneCulling, updateSceneCulling } from './scene-culling.js';
import { setupOcclusionCulling, updateOcclusionCulling, hideOccludedFromGBuffer } from './occlusion-culling.js';
import { CityAudioSystem } from './audio-system.js';
import { createLoadingScreen } from './loading.js';
import { createRendering } from './rendering.js';
import { createInterface } from './interface.js';
import { peoplePainted } from './people.js';
import { precompileShaders, renderWarmUpFrame } from './shader-warmup.js';

// Application setup and frame loop.

async function initApp() {
  const container = document.getElementById('canvas-container');
  const loading = createLoadingScreen();

  await loading.show('Initializing graphics...', 'renderer');

  // 1. Initialize Three.js WebGPURenderer with 32-bit float reversedDepthBuffer.
  // Firefox WebGL2 incurs a heavy renderbufferStorageMultisample + blitFramebuffer stall
  // on multisampled floating-point MRT post-processing render targets, so disable MSAA on Firefox.
  const isFirefox = typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent);
  const renderer = new THREE.WebGPURenderer({
    antialias: !isFirefox,
    powerPreference: 'high-performance',
    reversedDepthBuffer: true
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.lighting = new VehicleLighting(320, 32, 28, 48);
  container.appendChild(renderer.domElement);

  await renderer.init();
  // WebGPU only: on the WebGL2 fallback the city runs at a fraction of the frame rate and its people, whose poses are
  // read from a storage buffer, are not drawn
  if (!renderer.backend.isWebGPUBackend) {
    renderer.dispose();
    renderer.domElement.remove();
    loading.fail('Slop New York needs WebGPU, which this browser does not have. Try a recent Chrome, Edge or Safari.');
    return;
  }
  loading.mark('renderer');

  // Optional companion to the footprint pack. Fetch it while building the rest of the city.
  let downloaded = false;
  const survey = new URLSearchParams(location.search).get('roofs') === 'survey'
    ? import('./setbacks.js').then(m => m.loadSetbacks(REAL_BUILDINGS, () => { downloaded = true; })).catch(error => {
      console.warn('Using standard roofs:', error);
    }) : null;

  // 2. Scene, atmosphere and lighting
  await loading.show('Creating sky and environment lighting...', 'lighting');
  const scene = new THREE.Scene();
  const lightingSystem = new LightingSystem(scene, renderer);
  loading.mark('lighting');

  // 3. Build Manhattan Geography, Iconic Landmarks, Blocks, Street Details & Traffic
  await loading.show('Building streets, parks and waterfronts...', 'cityGrid');
  const cityGrid = buildCityGrid(scene);
  loading.mark('cityGrid');
  await loading.show('Building bridges and surrounding boroughs...', 'boroughs');
  const boroughs = buildBoroughs(scene, { sidewalks: cityGrid.sidewalks });
  loading.mark('boroughs');
  await loading.show('Building landmarks...', 'landmarks');
  const { colliders: landmarkColliders } = buildLandmarks(scene);
  loading.mark('landmarks');
  await loading.show('Generating building footprints and facades...', 'blocks');
  // Bound network wait, not CPU time. Even cached bytes can take a while to
  // unpack on a busy machine. A decoder error still takes the fallback above.
  let profiles = null;
  if (survey) {
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(downloaded ? survey : null), 3000);
    });
    profiles = await Promise.race([survey, deadline]);
    clearTimeout(timer);
    if (profiles === null) console.warn('Using standard roofs: survey download timed out.');
  }
  const cityBlocks = buildCityBlocks(scene, landmarkColliders, profiles);
  loading.mark('blocks');
  const allColliders = [...landmarkColliders, ...cityBlocks.colliders, ...boroughs.colliders, ...(cityGrid.colliders || [])];
  const heightMap = createHeightMap(allColliders);
  const shade = setupDistantShadows(heightMap);
  const streetLight = createStreetLight(heightMap, shade);
  const screens = collectScreens(scene);
  const screenLight = createScreenLight(scene, heightMap, screens, CHANNEL_COUNT, channelLight);
  const billboards = createBillboardPlayer(screens);
  loading.mark('cityLight');

  await loading.show('Placing trees, streetlights and street furniture...', 'streetDetails');
  const streetDetails = buildStreetDetails(scene, renderer, allColliders);
  loading.mark('streetDetails');
  await loading.show('Creating traffic and pedestrian routes...', 'traffic');
  // Buildings turned along non-grid streets have oriented colliders whose world bounds reach past their lots: they stay
  // inside the property line anyway, so the road network (lanes & sidewalks) doesn't need them.
  // Elevated building sections that clear even a bus don't obstruct ground traffic.
  await carsModelled;
  const lampGlare = new LampGlare(scene);
  const trafficSystem = createTrafficSystem(scene, cityGrid.sidewalks, [
    ...cityGrid.footprints,
    ...streetDetails.footprints,
    ...allColliders.filter((c) => !c.obb && (c.minY ?? 0) < 3.5)
  ], streetDetails.signalIntersections, {
    plazas: cityGrid.plazas,
    // (people walk close by the buildings turned along their streets too)
    obstacles: allColliders.filter((c) => c.obb && (c.minY ?? 0) < 2.4)
  }, lampGlare, streetDetails.hydrants);
  loading.mark('traffic');
  const highwayTraffic = createHighwayTraffic(scene, cityGrid.highwayLanes, trafficSystem.fleet, trafficSystem.crunch, lampGlare);
  await loading.show('Adding road markings...', 'roadPaint');
  buildRoadPaint(scene, trafficSystem.network, cityGrid.roadPaint);
  loading.mark('roadPaint');

  // 4. Initialize Third-Person Controllers (Person, Car, Cyclist, Helicopter) & Multi-Camera System
  await loading.show('Preparing player, vehicles and controls...', 'controllers');
  const controllerManager = new ThirdPersonControllerManager(scene, allColliders);
  // People knocked down land on the same ground as the player and bounce off the same buildings & street furniture
  trafficSystem.setWorld({
    ground: (x, z, y) => controllerManager.getGroundHeight(x, z, 'person', y),
    colliders: (x, z, r) => controllerManager.nearColliders(x, z, r),
    contact: (c, x, y, z, r, out) => controllerManager.sphereContact(c, x, y, z, r, out)
  });
  // Reuse teleport placement so saved players return at rest, close to their last positions.
  try {
    const saved = JSON.parse(localStorage.getItem('nyc-player-state'));
    if (saved?.version === 1) {
      for (const mode of Object.keys(controllerManager.entities)) {
        const p = saved.entities?.[mode];
        if (!p || ![p.x, p.y, p.z, p.heading].every(Number.isFinite)) continue;
        controllerManager.setMode(mode);
        controllerManager.teleportActiveTo(p.x, p.z, p.heading, p.y);
      }
      controllerManager.setMode(Object.hasOwn(controllerManager.entities, saved.activeMode) ? saved.activeMode : 'car');
    }
  } catch { /* Missing or unavailable storage does not prevent playing. */ }

  function savePlayerState() {
    try {
      const entities = Object.fromEntries(Object.entries(controllerManager.entities).map(([mode, entity]) => [mode, {
        x: entity.position.x, y: entity.position.y, z: entity.position.z, heading: entity.heading
      }]));
      localStorage.setItem('nyc-player-state', JSON.stringify({ version: 1, activeMode: controllerManager.activeMode, entities }));
    } catch { /* Storage may be disabled or full. */ }
  }

  const cameraSystem = new CameraSystem(renderer.domElement, controllerManager);
  const audioSystem = new CityAudioSystem({ controllerManager, trafficSystem, highwayTraffic, streetDetails });
  // pagehide also covers navigation away on mobile; preserve the context across back-forward cache restores.
  window.addEventListener('pagehide', (event) => {
    savePlayerState();
    if (!event.persisted) audioSystem.dispose();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) savePlayerState(); });
  loading.mark('controllers');

  // Island-wide static geometry: chunk & distance-cull the small props, shadow stand-ins for the big casters
  // (scene-culling.js)
  await loading.show('Preparing scene visibility and shadows...', 'culling');
  const cullingRoots = ['ManhattanCityGrid', 'ManhattanCityBlocks', 'ManhattanStreetDetails', 'ManhattanLandmarks', 'Boroughs', 'RoadMarkings', 'LaneWear']
    .map((name) => scene.getObjectByName(name))
    .filter(Boolean);
  const occludable = setupSceneCulling(scene, cullingRoots, lightingSystem.sunLight.shadow);
  setupOcclusionCulling(scene, occludable);

  // Initialize static world matrices once, including the chunks and shadow proxies created above.
  // Crowd, tree and building-detail animation changes instance/pose buffers, not Object3D transforms.
  const dynamicRoots = [
    trafficSystem.group,
    highwayTraffic.group,
    scene.getObjectByName('StoreClusteredLights'),
    scene.getObjectByName('StreetClusteredLights'),
    ...Object.values(controllerManager.entities).map((entity) => entity.mesh),
    controllerManager.entities.cyclist.gear
  ];
  scene.updateMatrixWorld(true);
  scene.matrixWorldAutoUpdate = false;
  loading.mark('culling');

  // 5. Effects and interface
  await loading.show('Setting up visual effects, map and interface...', 'ui');
  const { camera } = cameraSystem;
  const rendering = createRendering({ renderer, scene, camera, lightingSystem, streetLight, heightMap, shade, lampGlare });
  const { renderPipeline, colorGrade } = rendering;
  window.addEventListener('resize', () => {
    cameraSystem.onResize(window.innerWidth, window.innerHeight);
    rendering.updateResolution();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });
  const ui = createInterface({ controllerManager, cameraSystem, lightingSystem, colorGrade, audioSystem, allBlocks: cityBlocks.allBlocks });
  loading.mark('ui');

  billboards.warmUp(renderer);
  screenLight?.update(renderer, SCREEN_LIGHT_PARTS);
  await precompileShaders({ renderer, scene, camera, rendering, loading });
  loading.mark('compile');
  await peoplePainted;
  await loading.show('Preparing shadows and the first frame...', 'warmup');

  // 6. Animation Loop
  let lastTime = performance.now();
  let elapsed = 0;
  let nextPlayerSave = 0;
  let warmedUp = false; // see the first frame below

  renderer.setAnimationLoop((now) => {
    const rawDt = (now - lastTime) * 0.001;
    lastTime = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.05);
    elapsed += dt;

    // Update 3rd-person controllers, camera, signals, traffic & vehicle collisions, building LODs, and dynamic shadow focus
    ui.gamepadControls.update(dt);
    controllerManager.update(dt, elapsed, cameraSystem.initialized ? cameraSystem.currentPos : null);
    cameraSystem.update(dt, elapsed);
    streetDetails.signalClock.value = elapsed;
    lampGlare.begin(camera, lampScale(cityUniforms.uInteriorGlow.value));
    trafficSystem.update(
      dt,
      elapsed,
      cameraSystem.currentPos,
      controllerManager.getActiveEntity(),
      controllerManager.activeMode,
      camera
    );
    highwayTraffic.update(dt, camera, controllerManager.getActiveEntity(), controllerManager.activeMode);
    if (!document.hidden && now >= nextPlayerSave) {
      savePlayerState();
      nextPlayerSave = now + 5000;
    }
    if (boroughs.update) boroughs.update(elapsed); // Roosevelt Island Tramway cabins
    cityBlocks.update(cameraSystem.currentPos.x, cameraSystem.currentPos.z);
    if (cityBlocks.updateLights) cityBlocks.updateLights(camera);
    if (streetDetails.update) streetDetails.update(camera);
    lightingSystem.update(cameraSystem.currentPos);
    streetLight.update(renderer, cameraSystem.currentPos, lightingSystem.sunLight);
    if (billboards.update(renderer, camera, elapsed)) screenLight?.update(renderer);
    colorGrade.update(dt);
    ui.update(rawDt);
    audioSystem.update(dt, elapsed, camera, lightingSystem.activePresetId === 'midnight');
    if (warmedUp) { // the warm-up frame draws every chunk
      updateOcclusionCulling(camera);
      updateSceneCulling(camera.position);
      hideOccludedFromGBuffer();
    }
    // Traffic collisions can move the player after controller updates; finalize moving hierarchies here.
    for (const root of dynamicRoots) root.updateMatrixWorld();
    controllerManager.addLampGlare(lampGlare);
    lampGlare.flush(camera, !warmedUp);
    rendering.haze.update();

    // Render frame via TSL RenderPipeline (G-buffer, GTAO, SSR, lighting, scene & bloom)
    if (!warmedUp) {
      renderWarmUpFrame(scene, renderPipeline);
      loading.mark('warmup');
    }
    renderPipeline.render();
    if (!warmedUp) {
      warmedUp = true;
      loading.mark('firstFrame');
      // The loading screen stays up until the GPU has got through the first frame (and the pipelines its warm-up
      // compiled), i.e. until the city is actually on screen
      const device = renderer.backend.device;
      loading.begin('Waiting for graphics to finish the first frame...', 'gpu');
      Promise.resolve(device && device.queue.onSubmittedWorkDone()).catch(() => {}).then(() => {
        loading.mark('gpu');
        loading.finish();
        audioSystem.ready = true;
      });
    }
  });
}

initApp();
