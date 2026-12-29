import { GEO } from './nyc-geodata.js';
import { NYC_LANDMARKS } from './city-config.js';

// The compass across the top of the screen: the true bearing the camera looks along, with the destination and the
// nearest landmarks ahead marked at their own bearings.

const FONT = '"Barlow Semi Condensed", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const GRID_BEARING = (GEO.frame && GEO.frame.bearingDeg) || 29.02; // Manhattan's grid north, degrees east of true north
const CARDINALS = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
const LANDMARK_RANGE = 2500; // metres
const LANDMARK_MIN = 60; // closer than this, the bearing swings with every step
const MAX_LANDMARKS = 3;

// True bearing in degrees, 0..360 clockwise from north, of the world direction (dx, dz): x is grid east, z grid south
function bearingOf(dx, dz) {
  return (((Math.atan2(dx, -dz) * 180) / Math.PI + GRID_BEARING) % 360 + 360) % 360;
}

// Signed turn from one bearing to another, -180..180 (positive to the right)
function turnTo(from, to) {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

function formatDistance(metres) {
  const feet = metres * 3.281;
  return feet < 1000 ? `${Math.round(feet / 50) * 50} ft` : `${(feet / 5280).toFixed(1)} mi`;
}

class Compass {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.drawn = '';
    // Names measured and drawn before the web font arrived
    if (document.fonts) document.fonts.ready.then(() => { this.drawn = ''; });
  }

  /**
   * @param eye,look the camera's position & target
   * @param at where distances are measured from
   * @param destination { x, z, name } or null
   */
  update(eye, look, at, destination) {
    const { ctx, canvas } = this;
    if (!ctx) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return; // hidden
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const heading = bearingOf(look.x - eye.x, look.z - eye.z);
    // Redrawn only once something has moved by a visible amount
    const key = `${heading.toFixed(1)}|${Math.round(at.x / 3)}|${Math.round(at.z / 3)}|${destination ? `${destination.x},${destination.z},${destination.name}` : ''}|${w}|${h}|${dpr}`;
    if (key === this.drawn) return;
    this.drawn = key;

    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const u = h / 130; // the strip is designed 130 px tall
    const mid = w / 2;
    const perDegree = Math.max(4 * u, Math.min(8 * u, w / 140));
    const range = mid / perDegree;
    const text = (string, x, y, size, weight, color) => {
      ctx.font = `${weight} ${size * u}px ${FONT}`;
      ctx.lineWidth = 4 * u;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.strokeText(string, x, y);
      ctx.fillStyle = color;
      ctx.fillText(string, x, y);
    };

    // Bearings every 15 degrees, fading toward the ends
    for (let b = 0; b < 360; b += 15) {
      const turn = turnTo(heading, b);
      const edge = 1 - Math.abs(turn) / range;
      if (edge <= 0.02) continue;
      ctx.globalAlpha = Math.min(1, edge * 2.2);
      const x = mid + turn * perDegree;
      const name = CARDINALS[b];
      if (name) text(name, x, 20 * u, name.length === 1 ? 34 : 26, name.length === 1 ? 700 : 600, '#ffffff');
      else {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
        ctx.fillRect(x - 2.5 * u, 11 * u, 5 * u, 18 * u);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
        ctx.fillRect(x - 1.5 * u, 12 * u, 3 * u, 16 * u);
      }
    }
    ctx.globalAlpha = 1;
    // Straight ahead
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(mid - 40 * u, 42 * u, 80 * u, 2.5 * u);

    // The destination always shows, held at the end of the strip when it lies outside; then the nearest landmarks in
    // view whose names have room
    const taken = [];
    const mark = (place, isDestination) => {
      const dx = place.x - at.x;
      const dz = place.z - at.z;
      const distance = Math.hypot(dx, dz);
      const turn = turnTo(heading, bearingOf(dx, dz));
      ctx.font = `700 ${24 * u}px ${FONT}`;
      const half = Math.max(ctx.measureText(place.name).width, 60 * u) / 2 + 6 * u;
      const limit = mid - half;
      const wanted = turn * perDegree;
      const outside = Math.abs(wanted) > limit;
      if (outside && !isDestination) return false;
      const x = mid + Math.max(-limit, Math.min(limit, wanted));
      if (taken.some(([a, b]) => x - half < b && x + half > a)) return false;
      taken.push([x - half - 10 * u, x + half + 10 * u]);

      const r = 9 * u;
      const y = 62 * u;
      const color = isDestination ? '#ffc21a' : '#ffffff';
      // A diamond, or an arrow toward a destination outside the strip
      const side = Math.sign(turn) || 1;
      const points = outside
        ? [[r * side, 0], [-r * side, -r], [-r * side, r]]
        : [[0, -r], [r, 0], [0, r], [-r, 0]];
      ctx.beginPath();
      points.forEach(([px, py], i) => (i ? ctx.lineTo(x + px, y + py) : ctx.moveTo(x + px, y + py)));
      ctx.closePath();
      ctx.lineWidth = 4 * u;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.fill();
      text(place.name, x, 89 * u, 24, 700, '#ffffff');
      text(formatDistance(distance), x, 114 * u, 22, 600, isDestination ? '#ffd45c' : 'rgba(255, 255, 255, 0.92)');
      return true;
    };
    if (destination) mark(destination, true);
    const near = [];
    for (const l of NYC_LANDMARKS) {
      const d = Math.hypot(l.x - at.x, l.z - at.z);
      if (d < LANDMARK_MIN || d > LANDMARK_RANGE || (destination && l.x === destination.x && l.z === destination.z)) continue;
      near.push({ x: l.x, z: l.z, name: l.short, d });
    }
    near.sort((a, b) => a.d - b.d);
    let shown = 0;
    for (const l of near) if (shown < MAX_LANDMARKS && mark(l, false)) shown++;
  }
}

export { Compass, bearingOf, turnTo, formatDistance };
