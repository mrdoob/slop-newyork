import { getLocationLabel, isTypingInField, ROADS, NYC_LANDMARKS, TELEPORT_LOCATIONS } from './city-config.js';
import { CAMERA_PRESETS } from './cameras.js';
import { TouchControls } from './touch-controls.js';
import { GamepadControls } from './gamepad-controls.js';
import { NYCMapSystem } from './nyc-map.js';
import { Compass, formatDistance } from './compass.js';

// The interface over the city: a compass, the street and the speed while playing, the vehicle and the time of day in
// the corner, the map and the options, and the keyboard shortcuts, touch & gamepad controls.
// It only uses safe DOM APIs: textContent, classList, addEventListener.

// The landmarks that the menu's destinations stand for (Manhattanhenge is a view, not a landmark)
const TELEPORT_LANDMARKS = {
  empire: 'esb', timessq: 'timessquare', chrysler: 'chrysler', grandcentral: 'gct', bryant: 'bryantpark',
  flatiron: 'flatiron', centralpark: 'centralpark', owtc: 'owtc'
};
const ARRIVAL_DISTANCE = 90; // metres from a destination at which it is reached
const HINT_SECONDS = 9;

function createInterface({ controllerManager, cameraSystem, lightingSystem, colorGrade, audioSystem, allBlocks }) {
  const byId = (id) => document.getElementById(id);
  const touchControls = new TouchControls(controllerManager);
  const compass = new Compass(byId('compass'));
  const modeButtons = document.querySelectorAll('button[data-mode]');
  const cameraButtons = document.querySelectorAll('button[data-camera]');
  const timeButtons = document.querySelectorAll('button[data-time]');
  const teleportButtons = document.querySelectorAll('button[data-teleport]');

  const elFps = byId('hud-fps');
  const elSpeed = byId('hud-speed');
  const elAltitude = byId('hud-altitude');
  const elLocation = byId('hud-location');
  const elHint = byId('hud-hint');
  const elMenuKeys = byId('menu-keys');

  const gamepadControls = new GamepadControls(controllerManager, cameraSystem, {
    onCycleMode: (step) => {
      const modes = ['person', 'cyclist', 'car', 'helicopter'];
      selectMode(modes[(modes.indexOf(controllerManager.activeMode) + step + modes.length) % modes.length]);
    },
    onCycleCamera: cycleCamera,
    onToggleMenu: () => (menuOpen ? closeMenu() : openMenu('map')),
    onCloseMenu: () => closeMenu(),
    onStepTime: (step) => stepTime(step),
    onOpenOptions: () => openMenu('options'),
    onMenuAction: (action) => (action === 'choose' ? document.activeElement?.click() : moveFocus(action))
  });

  // Keyboard guide for each mode: [keys, action]. The first ones show for a moment when the mode starts, all of them
  // in the menu's options.
  const controlHints = {
    person: [['W S', 'Run'], ['A D', 'Turn'], ['Shift', 'Sprint'], ['C', 'Walk'], ['Space', 'Jump']],
    car: [['W S', 'Drive'], ['A D', 'Steer'], ['Space', 'Handbrake'], ['B', 'Horn']],
    cyclist: [['W S', 'Pedal & stop'], ['A D', 'Steer'], ['Space', 'Skid'], ['B', 'Bell']],
    helicopter: [['W S', 'Pitch'], ['A D', 'Turn'], ['E', 'Up'], ['Q', 'Down']]
  };
  const commonHints = [['Drag', 'Look around'], ['Wheel', 'Zoom'], ['V', 'Next camera'], ['1 to 4', 'Vehicle'], ['T', 'Time of day'], ['M', 'Map'], ['Esc', 'Options']];
  const travelVerbs = { person: 'Walk', car: 'Drive', cyclist: 'Cycle', helicopter: 'Fly' };

  // A line at the bottom that fades by itself: the keys of a mode, or what a shortcut has just changed
  let hintTimer = 0;
  function showHint(items, seconds) {
    if (!elHint) return;
    elHint.replaceChildren(...items.map(([key, action]) => {
      const item = document.createElement('span');
      if (key) {
        const kbd = document.createElement('kbd');
        kbd.textContent = key;
        item.append(kbd, ' ');
      }
      item.append(action);
      return item;
    }));
    elHint.classList.add('visible');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => elHint.classList.remove('visible'), seconds * 1000);
  }
  const notify = (text) => { if (!menuOpen) showHint([[null, text]], 2); };

  // Touch has no keys to list
  function showControls() {
    if (menuOpen) return;
    if (touchControls.available) elHint?.classList.remove('visible');
    else showHint([...controlHints[controllerManager.activeMode], ['Esc', 'Options']], HINT_SECONDS);
  }
  // On touch screens the speed is laid out with the buttons, so that they can't overlap
  const placeReadout = () => byId(touchControls.available ? 'touch-side' : 'hud')?.prepend(byId('hud-readout'));
  touchControls.onAvailabilityChange = () => {
    placeReadout();
    showControls();
  };
  placeReadout();

  const markActive = (buttons, attribute, value) => buttons.forEach((btn) => {
    const active = btn.getAttribute(attribute) === value;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  function selectMode(mode) {
    controllerManager.setMode(mode);
    touchControls.setMode(controllerManager.activeMode);
    gamepadControls.reset();
    markActive(modeButtons, 'data-mode', mode);
    document.body.dataset.mode = mode;
    elMenuKeys?.replaceChildren(...[...controlHints[mode], ...commonHints].map(([key, action]) => {
      const row = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = key;
      dd.textContent = action;
      row.append(dt, dd);
      return row;
    }));
    showControls();
    showPlace();

    // If currently on a static scenic camera, switch to 3rd-Person Chase so user sees their selected character/vehicle
    if (cameraSystem.getActivePreset().category !== 'follow') selectCamera('chase', false);
  }

  function selectCamera(camId, snap = false) {
    cameraSystem.setCameraPreset(camId, snap);
    markActive(cameraButtons, 'data-camera', camId);
  }

  // Steps through CAMERA_PRESETS (V / Shift+V, gamepad Y)
  function cycleCamera(step) {
    const n = CAMERA_PRESETS.length;
    const idx = CAMERA_PRESETS.findIndex((p) => p.id === cameraSystem.activePresetId);
    selectCamera(CAMERA_PRESETS[(idx + step + n) % n].id, true);
    notify(cameraSystem.getActivePreset().name);
  }

  // Changes of time of day blend over a couple of seconds (`instant` for the first one)
  const TIME_TRANSITION = 2;
  function selectTime(timeId, instant = false) {
    if (instant) {
      lightingSystem.applyPreset(timeId);
      colorGrade.applyPreset(lightingSystem.activePresetId);
    } else if (timeId !== lightingSystem.activePresetId) {
      lightingSystem.transitionTo(timeId, TIME_TRANSITION);
      colorGrade.transitionTo(lightingSystem.activePresetId, TIME_TRANSITION);
    }
    markActive(timeButtons, 'data-time', timeId);
  }

  function changeTime(timeId) {
    selectTime(timeId);
    notify(document.querySelector(`.quick-group [data-time='${timeId}']`).ariaLabel);
  }

  // The next or last time of day (T, D-pad)
  function stepTime(step = 1) {
    const times = [...document.querySelectorAll('.quick-group [data-time]')].map((btn) => btn.dataset.time);
    changeTime(times[(times.indexOf(lightingSystem.activePresetId) + step + times.length) % times.length]);
  }

  modeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectMode(btn.getAttribute('data-mode'));
      closeMenu();
    });
  });
  cameraButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectCamera(btn.getAttribute('data-camera'), true);
      closeMenu();
    });
  });
  timeButtons.forEach((btn) => {
    btn.addEventListener('click', () => changeTime(btn.getAttribute('data-time')));
  });

  // The corner's vehicle & time of day: a mouse over a group unfolds it, a tap on what is on does too
  const quickGroups = document.querySelectorAll('.quick-group');
  const UNFOLD_MS = 250; // a click this soon was aimed at the folded icon, not at the choice that took its place
  let unfoldedAt = 0;
  quickGroups.forEach((group) => {
    group.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      group.classList.add('open');
      unfoldedAt = performance.now();
    });
    group.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') group.classList.remove('open'); });
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const isOn = btn.classList.contains('active');
      if (e.pointerType !== 'mouse') group.classList.toggle('open', isOn && !group.classList.contains('open'));
      const tooSoon = e.pointerType === 'mouse' && performance.now() - unfoldedAt < UNFOLD_MS;
      if (!isOn && !tooSoon) return;
      e.stopPropagation(); // nothing to change
      if (e.detail > 0) btn.blur();
    }, true);
  });
  document.addEventListener('pointerdown', (e) => {
    for (const group of quickGroups) if (!group.contains(e.target)) group.classList.remove('open');
  }, true);

  // A mouse click mustn't leave the focus on a button, or Space (jump / ascend) and Enter would press it again
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button') : null;
    if (btn && e.detail > 0) btn.blur();
  });

  // ---- The menu -------------------------------------------------------------------------------------------------

  const menu = byId('menu');
  const panes = [...menu.querySelectorAll('[data-pane]')];
  let menuOpen = false;

  function showPane(name) {
    menu.dataset.shown = name;
    menu.ariaLabel = name === 'map' ? 'Map' : 'Options';
    for (const pane of panes) pane.hidden = pane.dataset.pane !== name;
    mapSystem.toggleFullMap(menuOpen && name === 'map');
    showPlace();
    const pane = panes.find((p) => !p.hidden);
    (pane.querySelector('.active') || pane.querySelector('button:not([hidden])'))?.focus({ preventScroll: true });
  }

  function openMenu(name) {
    if (!menuOpen) {
      menuOpen = true;
      menu.classList.remove('hidden');
      document.body.classList.add('menu-open');
      elHint?.classList.remove('visible');
      controllerManager.resetInput();
      touchControls.setEnabled(false);
      gamepadControls.setEnabled(false);
    }
    showPane(name);
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menu.classList.add('hidden');
    document.body.classList.remove('menu-open');
    if (menu.contains(document.activeElement)) document.activeElement.blur();
    mapSystem.toggleFullMap(false);
    controllerManager.resetInput();
    touchControls.setEnabled(true);
    gamepadControls.setEnabled(true);
  }

  // Arrow keys & D-pad: to the nearest control that way
  function moveFocus(direction) {
    const all = [...menu.querySelectorAll('button, a, input')].filter((el) => el.offsetParent);
    const from = document.activeElement;
    if (!all.includes(from)) return all[0]?.focus();
    const centre = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const a = centre(from);
    const horizontal = direction === 'left' || direction === 'right';
    const sign = direction === 'left' || direction === 'up' ? -1 : 1;
    let best = null, bestScore = Infinity;
    for (const el of all) {
      if (el === from) continue;
      const b = centre(el);
      const along = sign * (horizontal ? b.x - a.x : b.y - a.y);
      const across = Math.abs(horizontal ? b.y - a.y : b.x - a.x);
      const score = along + across * 3;
      if (along > 4 && score < bestScore) {
        best = el;
        bestScore = score;
      }
    }
    best?.focus();
  }

  byId('btn-menu').addEventListener('click', () => openMenu('options'));
  byId('btn-map').addEventListener('click', () => openMenu('map'));
  byId('menu-close').addEventListener('click', closeMenu);

  // While the menu is open its keys come before the game's, which don't hear them (capture phase)
  const arrows = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  window.addEventListener('keydown', (e) => {
    if (!menuOpen || e.metaKey || e.ctrlKey || e.altKey) return;
    e.stopPropagation();
    if (isTypingInField(e)) {
      if (e.code === 'Escape' || e.code === 'Enter') e.target.blur();
      return;
    }
    if (arrows[e.code]) {
      e.preventDefault();
      moveFocus(arrows[e.code]);
    } else if (e.repeat) {
      return;
    } else if (e.code === 'Escape') closeMenu();
    else if (e.code === 'KeyM') menu.dataset.shown === 'map' ? closeMenu() : showPane('map');
    else if (e.code === 'KeyT' && menu.dataset.shown === 'map') teleportToPlace();
    else toggleKey(e.code);
  }, true);

  // ---- Destinations ---------------------------------------------------------------------------------------------

  function teleportTo(x, z, heading = Math.PI) {
    const destination = controllerManager.teleportActiveTo(x, z, heading);
    touchControls.reset();
    gamepadControls.reset();
    cameraSystem.resetForTeleport();
    selectCamera('chase', true);
    mapSystem.waypoint = null;
    return destination;
  }

  const mapSystem = new NYCMapSystem({ controllerManager, allBlocks, onSelect: selectPlace });

  // Picks a point on the map as the destination: { x, z, landmark }, and `teleport`, the key of the preset arrival there
  function selectPlace({ x, z, landmark = null, name = null, teleport = null }) {
    if (landmark) teleport ??= Object.keys(TELEPORT_LANDMARKS).find((key) => TELEPORT_LANDMARKS[key] === landmark.id) || null;
    mapSystem.waypoint = { x, z, name: name || (landmark ? landmark.short : getLocationLabel(x, z)), landmark, teleport };
    showPlace();
    byId('map-go').focus({ preventScroll: true });
  }

  function teleportToPlace() {
    const place = mapSystem.waypoint;
    if (!place) return;
    // The presets arrive on a street facing the sight
    const arrival = TELEPORT_LOCATIONS[place.teleport] || place;
    teleportTo(arrival.x, arrival.z, arrival.heading);
    closeMenu();
  }

  teleportButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-teleport');
      const landmark = NYC_LANDMARKS.find((l) => l.id === TELEPORT_LANDMARKS[key]) || null;
      const at = landmark || TELEPORT_LOCATIONS[key];
      selectPlace({ x: at.x, z: at.z, landmark, name: landmark ? null : btn.textContent, teleport: key });
      mapSystem.centerOn(at.x, at.z);
    });
  });

  // The destination's name, whereabouts and distance over the map
  function showPlace() {
    const place = mapSystem.waypoint;
    byId('map-place').hidden = !place;
    if (!place) return;
    const here = controllerManager.getActiveEntity().position;
    const label = getLocationLabel(place.x, place.z);
    const where = place.landmark ? place.landmark.district : label === place.name ? null : label;
    byId('map-place-name').textContent = place.landmark ? place.landmark.name : place.name;
    byId('map-place-detail').textContent = [where, formatDistance(Math.hypot(place.x - here.x, place.z - here.z))].filter(Boolean).join(', ');
    byId('map-go-label').textContent = `${travelVerbs[controllerManager.activeMode]} there`;
  }

  byId('map-go').addEventListener('click', closeMenu);
  byId('map-teleport').addEventListener('click', teleportToPlace);

  // ---- Options --------------------------------------------------------------------------------------------------

  function setOption(id, on) {
    const button = byId(id);
    button.setAttribute('aria-pressed', String(on));
    button.querySelector('.value').textContent = on ? 'On' : 'Off';
  }

  function toggleHud() {
    setOption('opt-hud', !document.body.classList.toggle('hud-off'));
  }

  function toggleFps() {
    elFps.hidden = !elFps.hidden;
    setOption('opt-fps', !elFps.hidden);
    try { localStorage.setItem('nyc-fps', elFps.hidden ? 'off' : 'on'); } catch { /* Storage is optional. */ }
  }

  function toggleSound() {
    if (!audioSystem.supported) return;
    audioSystem.setEnabled(!audioSystem.enabled);
    notify(audioSystem.enabled ? 'Sound on' : 'Sound off');
  }

  function toggleKey(code) {
    if (code === 'KeyH') toggleHud();
    else if (code === 'KeyP') toggleFps();
    else if (code === 'KeyN') toggleSound();
  }

  byId('opt-hud').addEventListener('click', toggleHud);
  byId('opt-fps').addEventListener('click', toggleFps);
  const soundButton = byId('opt-sound');
  soundButton.addEventListener('click', toggleSound);
  function updateSoundButton() {
    soundButton.disabled = !audioSystem.supported;
    setOption('opt-sound', audioSystem.supported && audioSystem.enabled);
  }
  audioSystem.onStateChange = updateSoundButton;
  updateSoundButton();
  try { if (localStorage.getItem('nyc-fps') === 'off') toggleFps(); } catch { /* Storage is optional. */ }

  // ---- Shortcuts while playing ------------------------------------------------------------------------------------

  const modeKeys = { Digit1: 'person', Digit2: 'cyclist', Digit3: 'car', Digit4: 'helicopter' };
  const cameraKeys = { Digit5: 'chase', Digit6: 'action', Digit7: 'pov', Digit8: 'fifthAve', Digit9: 'timesSquare', Digit0: 'chryslerGCT' };
  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || isTypingInField(e)) return;
    if (modeKeys[e.code]) selectMode(modeKeys[e.code]);
    else if (cameraKeys[e.code]) selectCamera(cameraKeys[e.code], true);
    else if (e.code === 'KeyV') cycleCamera(e.shiftKey ? -1 : 1);
    else if (e.code === 'KeyT') stepTime();
    else if (e.code === 'KeyB') audioSystem.honk(controllerManager.getActiveEntity());
    else if (e.code === 'KeyM') openMenu('map');
    else if (e.code === 'Escape') openMenu('options');
    else toggleKey(e.code);
  });

  window.addEventListener('resize', () => {
    if (mapSystem.isFullMapOpen) {
      mapSystem.resizeFullCanvas();
      mapSystem.renderFullMap();
    }
  });

  // ---- Readouts -------------------------------------------------------------------------------------------------

  // Where you are: the street corner, under the place's name if it has one
  const roadNames = new Set(ROADS.map((r) => r.name));
  const placeNames = new Set(NYC_LANDMARKS.map((l) => l.name));
  let locationText = '';
  function renderLocation(label) {
    if (!elLocation || label === locationText) return;
    locationText = label;
    let [place, streets] = label.split(' · ');
    if (!streets && !placeNames.has(label) && (label.includes(' & ') || roadNames.has(label))) [place, streets] = ['', label];
    elLocation.replaceChildren(...[[place, 'location-place'], [streets, 'location-streets']].filter(([text]) => text).map(([text, className]) => {
      const el = document.createElement('div');
      el.className = className;
      el.textContent = text;
      return el;
    }));
  }

  let frameCount = 0;
  let fpsTimer = 0;
  let updates = 0;

  // Every frame, `rawDt` seconds after the last one
  function update(rawDt) {
    mapSystem.update();
    if (++updates === 2) showControls(); // the first frame is still behind the loading screen

    // On the follow cameras the player's whereabouts, on the scenic ones the camera's own
    const activeEnt = controllerManager.getActiveEntity();
    const where = cameraSystem.getActivePreset().category === 'follow' ? activeEnt.position : cameraSystem.currentPos;
    if (!menuOpen) compass.update(cameraSystem.currentPos, cameraSystem.currentLookAt, where, mapSystem.waypoint);

    // Telemetry uses wall time, not the clamped simulation step, so slow frames and high-refresh displays report
    // their actual frame rate (updates DOM every 250ms).
    frameCount++;
    fpsTimer += Math.max(0, rawDt);
    if (fpsTimer >= 0.25) {
      if (!elFps.hidden) elFps.textContent = `${Math.round(frameCount / fpsTimer)} fps`;
      frameCount = 0;
      fpsTimer = 0;

      if (elSpeed) elSpeed.textContent = String(Math.round(Math.abs(activeEnt.speed) * 2.237));
      if (elAltitude) elAltitude.textContent = Math.max(0, Math.round(activeEnt.position.y * 3.281)).toLocaleString('en-US');
      renderLocation(getLocationLabel(where.x, where.z));

      const goal = mapSystem.waypoint;
      if (goal && !menuOpen && Math.hypot(goal.x - activeEnt.position.x, goal.z - activeEnt.position.z) < ARRIVAL_DISTANCE) {
        notify(`You have arrived: ${goal.name}`);
        mapSystem.waypoint = null;
      }
    }
  }

  // Initialize the UI and chase camera around the restored player, or the default taxi on a first visit.
  selectMode(controllerManager.activeMode);
  selectCamera('chase', true);
  selectTime('golden', true);

  return { gamepadControls, update };
}

export { createInterface };
