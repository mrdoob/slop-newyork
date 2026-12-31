// A small modelling kit: curves through a few points, and distances to shapes that melt into each other

const { PI, abs, max, min, sqrt } = Math;
const clamp = (x, a, b) => max(a, min(b, x));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** Monotone cubic through [x, y] points (in either order), level beyond the ends */
function curve(points) {
  const p = [...points].sort((a, b) => a[0] - b[0]);
  const n = p.length;
  if (n === 1) return () => p[0][1];
  const d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d.push((p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i]);
  return (x) => {
    if (x <= p[0][0]) return p[0][1];
    if (x >= p[n - 1][0]) return p[n - 1][1];
    let i = 0;
    while (p[i + 1][0] < x) i++;
    const h = p[i + 1][0] - p[i][0], t = (x - p[i][0]) / h, t2 = t * t, t3 = t2 * t;
    return p[i][1] * (2 * t3 - 3 * t2 + 1) + m[i] * h * (t3 - 2 * t2 + t) + p[i + 1][1] * (3 * t2 - 2 * t3) + m[i + 1] * h * (t3 - t2);
  };
}

// ---- Bodies: distances that melt together ------------------------------------------------------------------------------

/** The lesser of two distances, melting into each other within k */
const melt = (a, b, k) => { const h = max(k - abs(a - b), 0) / k; return min(a, b) - h * h * k * 0.25; };
/** Takes b out of a, the edge rounded within k */
const carve = (a, b, k) => -melt(-a, b, k);

/** Distance from (x, y, z) to an ellipsoid around the origin (nearly) */
function ellipsoid(x, y, z, rx, ry, rz) {
  const ax = x / rx, ay = y / ry, az = z / rz, k = sqrt(ax * ax + ay * ay + az * az);
  const bx = ax / rx, by = ay / ry, bz = az / rz, g = sqrt(bx * bx + by * by + bz * bz);
  return g > 1e-9 ? (k * (k - 1)) / g : -min(rx, ry, rz);
}

/** Distance to a stick from a to b with round ends, ra thick at one & rb at the other */
function stick(x, y, z, ax, ay, az, bx, by, bz, ra, rb) {
  const ux = bx - ax, uy = by - ay, uz = bz - az, px = x - ax, py = y - ay, pz = z - az;
  const t = clamp((px * ux + py * uy + pz * uz) / (ux * ux + uy * uy + uz * uz), 0, 1);
  const dx = px - ux * t, dy = py - uy * t, dz = pz - uz * t;
  return sqrt(dx * dx + dy * dy + dz * dz) - ra - (rb - ra) * t;
}

export { PI, clamp, lerp, ease, curve, melt, carve, ellipsoid, stick };
