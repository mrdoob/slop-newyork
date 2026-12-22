import * as THREE from 'three/webgpu';
import { LANDMARK_SITES, CITY_LANDMARKS } from './city-config.js';

// Scenic anchors from the real landmark sites (city-config.js), with fallbacks at their surveyed places
const SITE = (name, x, z) => LANDMARK_SITES?.[name] || { x, z };
const PLACE = (id, x, z) => CITY_LANDMARKS?.find((l) => l.id === id) || { x, z };
const GATEWAY = SITE('Gateway of India', 905, 1110);
const TAJ = SITE('Taj Mahal Palace Hotel', 740, 1140);
const CSMT = SITE('Chhatrapati Shivaji Maharaj Terminus', 980, -890);
const RAJABAI = SITE('Rajabai Clock Tower', 490, 280);
const HORNIMAN = SITE('Horniman Circle Garden', 970, -40);
const OVAL = PLACE('oval', 180, 330);
const NARIMAN = PLACE('narimanpoint', -315, 735);

// Chase, action, cockpit, fixed-location and aerial cameras, with mouse/touch orbit and zoom.

const CAMERA_PRESETS = [
  { id: 'chase',       name: '3rd-Person Chase',         category: 'follow', fov: 56 },
  { id: 'action',      name: 'Low-Angle Action',         category: 'follow', fov: 60 },
  { id: 'pov',         name: 'First-Person / Cockpit',   category: 'follow', fov: 68 },
  { id: 'gateway',     name: 'Gateway of India & Taj',   category: 'scenic', fov: 50 },
  { id: 'marineDrive', name: "Marine Drive · Queen's Necklace", category: 'scenic', fov: 52 },
  { id: 'csmt',        name: 'CSMT Façade',              category: 'scenic', fov: 50 },
  { id: 'oval',        name: 'Oval Maidan & Rajabai Tower', category: 'scenic', fov: 50 },
  { id: 'rajabai',     name: 'Rajabai Tower Gallery',    category: 'scenic', fov: 54 },
  { id: 'horniman',    name: 'Horniman Circle',          category: 'scenic', fov: 56 },
  { id: 'nariman',     name: 'Nariman Point Sea Face',   category: 'scenic', fov: 48 },
  { id: 'waterfront',  name: 'Mumbai Harbour & Skyline', category: 'scenic', fov: 46 },
  { id: 'drone',       name: 'Auto-Director Aerial',     category: 'scenic', fov: 50 }
];

// Degrees the chase & action cameras widen their field of view by per m/s, and at most (reached at 40 m/s, a little
// over the taxi's top speed)
const SPEED_FOV = 0.35;
const SPEED_FOV_MAX = 14;

class CameraSystem {
  constructor(domElement, controllerManager) {
    this.domElement = domElement;
    this.controllerManager = controllerManager;

    this.camera = new THREE.PerspectiveCamera(
      56,
      window.innerWidth / window.innerHeight,
      0.35,
      60000 // at 1:1 the harbour & the mainland run out ~20-40 km to the fogged horizon (reversed float depth keeps precision)
    );

    this.activePresetId = 'chase';
    this.orbitYawOffset = 0.0;
    this.orbitPitchOffset = 0.09;
    this.zoomMultiplier = 1.0;
    this.isDragging = false;
    this.userOrbitTimer = 0;

    this.currentPos = new THREE.Vector3(0, 10, 380);
    this.currentLookAt = new THREE.Vector3(0, 8, 440);
    this.initialized = false;

    // Follow cameras (chase / action) are smoothed relative to the followed entity, see update()
    this.followEntity = null;
    this.followOffset = new THREE.Vector3();
    this.followLookOffset = new THREE.Vector3();
    this.followBaseY = 0;
    this.smoothedSpeed = 0;
    this._desiredPos = new THREE.Vector3();
    this._desiredLook = new THREE.Vector3();

    this.bindPointerControls();
  }

  bindPointerControls() {
    const canvas = this.domElement;
    const pointers = new Map();
    canvas.style.touchAction = 'none';

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || pointers.size >= 2) return;
      // Only two touch pointers may share a gesture; mouse and pen drags stay independent.
      if (pointers.size && (e.pointerType !== 'touch' || pointers.values().next().value.type !== 'touch')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      canvas.setPointerCapture(e.pointerId);
      this.isDragging = true;
      this.userOrbitTimer = 4.0;
    });

    canvas.addEventListener('pointermove', (e) => {
      const pointer = pointers.get(e.pointerId);
      if (!pointer) return;
      e.preventDefault();
      const dx = e.clientX - pointer.x;
      const dy = e.clientY - pointer.y;
      const pair = pointers.size === 2 ? [...pointers.values()] : null;
      const previousDistance = pair ? Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y) : 0;
      pointer.x = e.clientX;
      pointer.y = e.clientY;

      if (pair) {
        const distance = Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
        if (previousDistance > 1 && distance > 1) {
          this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier * previousDistance / distance));
        }
      } else {
        this.orbitYawOffset -= dx * 0.0065;
        this.orbitPitchOffset = Math.max(-0.32, Math.min(0.68, this.orbitPitchOffset + dy * 0.005));
      }
      this.userOrbitTimer = 4.0;
    });

    const releasePointer = (id) => {
      if (!pointers.delete(id)) return;
      this.isDragging = pointers.size > 0;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    };
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, (e) => releasePointer(e.pointerId));
    }
    const clearPointers = () => {
      for (const id of pointers.keys()) releasePointer(id);
    };
    this._clearPointers = clearPointers;
    window.addEventListener('blur', clearPointers);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearPointers();
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier + e.deltaY * 0.001));
    }, { passive: false });
  }

  setCameraPreset(presetId, snapImmediately = false) {
    const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    this.activePresetId = preset.id;
    this.camera.fov = preset.fov;
    this.camera.updateProjectionMatrix();
    if (snapImmediately) {
      this.initialized = false;
    }
  }

  applyGamepadInput(lookX, lookY, zoom, dt) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    if (this.activePresetId !== 'chase' && this.activePresetId !== 'pov') return;
    // POV uses the orbit angles, but only chase renders a zoomed camera distance.
    if (this.activePresetId !== 'chase') zoom = 0;
    if (!lookX && !lookY && !zoom) return;
    this.orbitYawOffset -= lookX * 2.0 * dt;
    this.orbitPitchOffset = Math.max(-0.32, Math.min(0.68, this.orbitPitchOffset + lookY * 1.25 * dt));
    this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier + zoom * 0.9 * dt));
    this.userOrbitTimer = 4.0;
  }

  resetOrbit() {
    this.orbitYawOffset = 0;
    this.orbitPitchOffset = 0.09;
    this.zoomMultiplier = 1;
    this.userOrbitTimer = 0;
  }

  resetForTeleport() {
    // Arrive with a fresh chase view, without carrying a previous drive or gesture into the destination.
    this._clearPointers();
    this.isDragging = false;
    this.resetOrbit();
    this.smoothedSpeed = 0;
    this.followEntity = null;
    this.followOffset.set(0, 0, 0);
    this.followLookOffset.set(0, 0, 0);
    this.followBaseY = 0;
    this.setCameraPreset('chase', true);
  }

  getActivePreset() {
    return CAMERA_PRESETS.find((p) => p.id === this.activePresetId) || CAMERA_PRESETS[0];
  }

  onResize(width, height) {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  update(dt, elapsed) {
    const entity = this.controllerManager.getActiveEntity();
    const desiredPos = this._desiredPos;
    const desiredLook = this._desiredLook;

    if (this.userOrbitTimer > 0 && !this.isDragging) {
      this.userOrbitTimer = Math.max(0, this.userOrbitTimer - dt);
    }

    if (!this.isDragging && this.userOrbitTimer <= 0 && Math.abs(entity.speed) > 0.5) {
      this.orbitYawOffset -= Math.round(this.orbitYawOffset / (Math.PI * 2)) * (Math.PI * 2);
      this.orbitYawOffset += (0.0 - this.orbitYawOffset) * (1 - Math.exp(-dt * 2.2));
    }

    // The follow cameras keep their distance and widen their field of view with speed instead, eased so that it
    // opens as the entity speeds up (and narrows as it slows down)
    this.smoothedSpeed += (Math.abs(entity.speed) - this.smoothedSpeed) * (1 - Math.exp(-dt * 3.0));
    const preset = this.getActivePreset();
    const speedFov = this.activePresetId === 'chase' || this.activePresetId === 'action'
      ? Math.min(SPEED_FOV_MAX, this.smoothedSpeed * SPEED_FOV) : 0;
    if (Math.abs(this.camera.fov - (preset.fov + speedFov)) > 0.02) {
      this.camera.fov = preset.fov + speedFov;
      this.camera.updateProjectionMatrix();
    }

    const totalYaw = entity.heading + this.orbitYawOffset;

    switch (this.activePresetId) {
      case 'chase': {
        const dist = entity.chaseDistance * this.zoomMultiplier;
        const height = entity.chaseHeight * this.zoomMultiplier + Math.sin(this.orbitPitchOffset) * dist * 0.85;
        const horizDist = Math.cos(this.orbitPitchOffset) * dist;

        desiredPos.set(
          entity.position.x - Math.sin(totalYaw) * horizDist,
          // (below street level, in a cutting or tunnel, the road is the floor and the tunnel's ceiling the limit)
          Math.min(entity.position.y < -3 ? entity.position.y + 5.4 : Infinity,
            Math.max(entity.position.y < -1 ? entity.position.y + 0.65 : 0.65, entity.position.y + height)),
          entity.position.z - Math.cos(totalYaw) * horizDist
        );

        // Looks past the entity along the camera's own orbit direction, so dragging the camera around keeps the
        // entity centred (without a drag that is straight ahead of it)
        const lookUpBias = entity.type === 'helicopter' ? 0.2 : (entity.type === 'car' ? 0.52 : 1.55);
        desiredLook.set(
          entity.position.x + Math.sin(totalYaw) * 5.2,
          entity.position.y + entity.cameraTargetOffset.y + lookUpBias,
          entity.position.z + Math.cos(totalYaw) * 5.2
        );
        break;
      }

      case 'action': {
        const sideOffset = entity.type === 'car' ? 2.65 : (entity.type === 'helicopter' ? 4.2 : 0.95);
        const backDist = entity.type === 'car' ? 3.6 : (entity.type === 'helicopter' ? 8.5 : 2.8);
        const lowY = entity.type === 'helicopter' ? entity.position.y + 1.2 : entity.position.y + 0.92;

        desiredPos.set(
          entity.position.x - Math.sin(entity.heading) * backDist + Math.cos(entity.heading) * sideOffset,
          Math.max(0.55, lowY),
          entity.position.z - Math.cos(entity.heading) * backDist - Math.sin(entity.heading) * sideOffset
        );
        desiredLook.set(
          entity.position.x + Math.sin(entity.heading) * 3.2,
          entity.position.y + 1.05,
          entity.position.z + Math.cos(entity.heading) * 3.2
        );
        break;
      }

      case 'pov': {
        let fwdOffset = 0.35;
        let eyeY = 1.68;
        if (entity.type === 'car') {
          fwdOffset = 0.55;
          eyeY = 1.52;
        } else if (entity.type === 'cyclist') {
          fwdOffset = 0.35;
          eyeY = 1.55;
        } else if (entity.type === 'helicopter') {
          fwdOffset = 1.65;
          eyeY = 1.65;
        }

        desiredPos.set(
          entity.position.x + Math.sin(entity.heading) * fwdOffset,
          entity.position.y + eyeY,
          entity.position.z + Math.cos(entity.heading) * fwdOffset
        );
        desiredLook.set(
          entity.position.x + Math.sin(totalYaw) * 40.0,
          entity.position.y + eyeY + Math.sin(-this.orbitPitchOffset) * 18.0 + 1.5,
          entity.position.z + Math.cos(totalYaw) * 40.0
        );
        break;
      }

      case 'gateway': {
        // Apollo Bunder from the harbour wall: the Gateway's arch with the Taj's red domes behind it
        const sway = Math.sin(elapsed * 0.22) * 3.0;
        const dx = GATEWAY.x - TAJ.x, dz = GATEWAY.z - TAJ.z, L = Math.hypot(dx, dz) || 1;
        desiredPos.set(GATEWAY.x + (dx / L) * 70 + (dz / L) * sway, 9.0, GATEWAY.z + (dz / L) * 70 - (dx / L) * sway);
        desiredLook.set((GATEWAY.x + TAJ.x) * 0.5, 22.0, (GATEWAY.z + TAJ.z) * 0.5);
        break;
      }

      case 'marineDrive': {
        // Over Back Bay at Nariman Point looking north up the curve of Marine Drive to Malabar Hill
        const drift = Math.sin(elapsed * 0.12) * 30.0;
        desiredPos.set(NARIMAN.x - 160.0 + drift, 38.0, NARIMAN.z - 120.0);
        desiredLook.set(-1100.0, 25.0, -2300.0);
        break;
      }

      case 'csmt': {
        // Across the junction from the terminus, looking up at its central dome
        const sway = Math.sin(elapsed * 0.25) * 2.0;
        desiredPos.set(CSMT.x - 60.0 + sway, 7.0, CSMT.z + 140.0);
        desiredLook.set(CSMT.x, 32.0, CSMT.z);
        break;
      }

      case 'oval': {
        // From the middle of Oval Maidan east to the High Court and the Rajabai Clock Tower
        const sway = Math.sin(elapsed * 0.2) * 4.0;
        desiredPos.set(OVAL.x + sway, 2.2, OVAL.z);
        desiredLook.set(RAJABAI.x, 45.0, RAJABAI.z);
        break;
      }

      case 'rajabai': {
        // The clock tower's gallery, looking west over the maidans to Back Bay and Nariman Point
        const pan = Math.sin(elapsed * 0.16) * 120.0;
        desiredPos.set(RAJABAI.x, 62.0, RAJABAI.z);
        desiredLook.set(RAJABAI.x - 700.0, 10.0, RAJABAI.z + 200.0 + pan);
        break;
      }

      case 'horniman': {
        // Horniman Circle's garden with the Asiatic Society's colonnade behind
        const sway = Math.sin(elapsed * 0.25) * 1.5;
        desiredPos.set(HORNIMAN.x - 40.0, 3.0, HORNIMAN.z + sway);
        desiredLook.set(HORNIMAN.x + 120.0, 12.0, HORNIMAN.z + 10.0);
        break;
      }

      case 'nariman': {
        // On the sea wall at Nariman Point looking along the towers at the tip of the peninsula
        const sway = Math.sin(elapsed * 0.2) * 2.0;
        desiredPos.set(NARIMAN.x - 40.0, 4.0, NARIMAN.z - 60.0 + sway);
        desiredLook.set(NARIMAN.x + 200.0, 30.0, NARIMAN.z + 150.0);
        break;
      }

      case 'waterfront': {
        // Out on Mumbai Harbour looking back at the Gateway, the Taj and Colaba's skyline
        const drift = Math.sin(elapsed * 0.15) * 40.0;
        desiredPos.set(GATEWAY.x + 900.0, 45.0, GATEWAY.z + 300.0 + drift);
        desiredLook.set(GATEWAY.x - 300.0, 30.0, GATEWAY.z - 200.0);
        break;
      }

      case 'drone': {
        const angle = elapsed * 0.07 + 0.65;
        const radius = 720.0 + Math.sin(elapsed * 0.23) * 140.0;
        const alt = 330.0 + Math.cos(elapsed * 0.19) * 90.0;
        // circling over Fort, between the maidans and the docks
        desiredPos.set(
          Math.cos(angle) * radius + 450.0,
          alt,
          Math.sin(angle) * radius + 100.0
        );
        desiredLook.set(450.0, 30.0, 100.0);
        break;
      }
    }

    if (!this.initialized || this.activePresetId === 'pov') {
      this.currentPos.copy(desiredPos);
      this.currentLookAt.copy(desiredLook);
      this.initialized = true;
      this.followEntity = null; // the follow cameras re-anchor from here
    } else if (this.activePresetId === 'chase' || this.activePresetId === 'action') {
      // Smoothed in the followed entity's frame rather than in world space. A world-space follower trails a moving
      // target by a distance that depends on the frame time (about speed x dt), so with uneven frame times the camera
      // surged back and forth behind an accelerating or fast car. Relative to the entity a steady drive keeps the
      // camera steady, while turns, orbit drags & zoom are still eased. The entity's height is eased in world space
      // (curbs, park lawns, jumps, the helicopter climbing).
      if (this.followEntity !== entity) {
        // preset or mode switch: start from where the camera is and glide over to the new framing
        this.followEntity = entity;
        this.followBaseY = entity.position.y;
        this.followOffset.subVectors(this.currentPos, entity.position);
        this.followLookOffset.subVectors(this.currentLookAt, entity.position);
      }
      const k = 1 - Math.exp(-dt * 8.5);
      this.followBaseY += (entity.position.y - this.followBaseY) * k;
      this.followOffset.lerp(desiredPos.sub(entity.position), k);
      this.followLookOffset.lerp(desiredLook.sub(entity.position), k);
      this.currentPos.set(entity.position.x, this.followBaseY, entity.position.z).add(this.followOffset);
      this.currentLookAt.set(entity.position.x, this.followBaseY, entity.position.z).add(this.followLookOffset);
      this.currentPos.y = Math.max(entity.position.y < -1 ? entity.position.y + 0.55 : 0.55, this.currentPos.y);
      if (entity.position.y < -3) this.currentPos.y = Math.min(entity.position.y + 5.6, this.currentPos.y);
    } else {
      this.followEntity = null;
      const k = 1 - Math.exp(-dt * 8.5);
      this.currentPos.lerp(desiredPos, k);
      this.currentLookAt.lerp(desiredLook, k);
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLookAt);
  }
}

export { CAMERA_PRESETS, CameraSystem };
