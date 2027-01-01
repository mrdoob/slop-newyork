import { toHalf } from './ground-tiles.js';

// Bakes the light of Times Square's screens (createScreenLight() in city-light.js), in a worker (worker-tasks.js)

/**
 * What each of the `channels` casts on w x h x d cells of `cell` metres from `min` on, for a picture of radiance 1: the
 * irradiance from every side, as half floats, RGBA = its direction & mean, a volume per channel one behind the other.
 * `patches`: pieces of screen { x, y, z, nx, ny, nz, area, channel }, which shine `reach` metres; `map`: the height map of
 * the city (createHeightMap)
 */
export function castLight({ map, patches, channels, min, w, h, d, cell: SCREEN_CELL, reach: SCREEN_REACH }) {
  const at = (x, z) => {
    const i = Math.floor((x - map.minX) / map.cell), j = Math.floor((z - map.minZ) / map.cell);
    return i < 0 || j < 0 || i >= map.width || j >= map.depth ? 0 : map.data[j * map.width + i];
  };
  const stride = channels * 4;
  const light = new Float32Array(w * h * d * stride);
  const inside = new Uint8Array(w * h * d);
  for (let k = 0; k < d; k++) for (let i = 0; i < w; i++) {
    const x = min.x + (i + 0.5) * SCREEN_CELL, z = min.z + (k + 0.5) * SCREEN_CELL;
    const top = at(x, z);
    const near = patches.filter((p) => (p.x - x) * p.nx + (p.z - z) * p.nz < 0 && (p.x - x) ** 2 + (p.z - z) ** 2 < SCREEN_REACH ** 2);
    for (let j = 0; j < h; j++) {
      const y = (j + 0.5) * SCREEN_CELL;
      const cell = i + w * (j + h * k);
      if (y < top) {
        inside[cell] = 1;
        continue;
      }
      const o = cell * stride;
      for (const p of near) {
        const dx = p.x - x, dy = p.y - y, dz = p.z - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const distance = Math.sqrt(d2);
        const facing = -(dx * p.nx + dy * p.ny + dz * p.nz) / distance;
        const flux = facing * p.area / (d2 + p.area / Math.PI) * (1 - (distance / SCREEN_REACH) ** 4);
        if (flux < 0.002) continue;
        const steps = Math.floor(distance / 6);
        let blocked = false;
        for (let s = 1; s < steps && !blocked; s++) {
          const t = s / steps;
          blocked = at(x + dx * t, z + dz * t) > y + dy * t;
        }
        if (blocked) continue;
        // The irradiance of a light from one direction, as a mean and a direction: 3/4 facing it, none facing away
        const a = flux * 0.25, b = flux * 0.5 / distance;
        const c = o + p.channel * 4;
        light[c] += dx * b;
        light[c + 1] += dy * b;
        light[c + 2] += dz * b;
        light[c + 3] += a;
      }
    }
  }
  // The cells in the walls take the light of those beside them, which the filtering mixes in
  for (let k = 1; k < d - 1; k++) for (let j = 0; j < h; j++) for (let i = 1; i < w - 1; i++) {
    const cell = i + w * (j + h * k);
    if (!inside[cell]) continue;
    const open = [cell - 1, cell + 1, cell - w * h, cell + w * h].filter((n) => !inside[n]);
    for (const n of open) for (let c = 0; c < stride; c++) light[cell * stride + c] += light[n * stride + c] / open.length;
  }
  // Of every channel a volume, one behind the other in a single texture
  const cells = w * h * d;
  const data = new Uint16Array(cells * stride);
  for (let i = 0; i < cells; i++) for (let c = 0; c < stride; c++) {
    data[(Math.floor(c / 4) * cells + i) * 4 + c % 4] = toHalf(light[i * stride + c]);
  }
  return data;
}
