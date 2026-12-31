// How someone picks their way through a crowd, after Moussaid, Helbing & Theraulaz, "How simple rules determine
// pedestrian behavior and crowd disasters" (PNAS 2011): of the headings in view, the one that gets them nearest to where
// they are going before they would bump into anything, at a speed that leaves time to stop.
const BODY_WIDTH = 0.62; // m between the middles of two people passing
const FRIEND_WIDTH = 0.5; // ... of the same party
const VIEW = 6; // m
const BOX_GAP = 0.4; // m kept from a vehicle
const REACTION = 0.55; // s kept clear ahead
const TURNS = [0, -0.14, 0.14, -0.28, 0.28, -0.46, 0.46, -0.68, 0.68, -0.95, 0.95, -1.25, 1.25];
const WIDE_TURNS = [...TURNS, -1.6, 1.6, -2.1, 2.1, -2.6, 2.6];
const KEEP_RIGHT = 0.6; // m^2: how little it takes to pass someone on the right

// Distance walked at (vx, vz), `speed` m/s, before touching the person q ahead, who keeps on as they do
function personAhead(p, q, vx, vz, speed) {
  const dx = q.x - p.x, dz = q.z - p.z;
  const rx = vx - q.vx, rz = vz - q.vz;
  const closing = dx * rx + dz * rz;
  if (closing <= 0) return Infinity;
  const width = q.fall ? 0.95 : q.party && q.party === p.party ? FRIEND_WIDTH : BODY_WIDTH;
  const c = dx * dx + dz * dz - width * width;
  if (c <= 0) return closing > 0.35 * Math.sqrt(dx * dx + dz * dz) * speed ? 0 : Infinity; // touching: only not further in
  const a = rx * rx + rz * rz, h = closing * closing - a * c;
  if (h <= 0) return Infinity;
  return (speed * (closing - Math.sqrt(h))) / a;
}

// ... before touching a standing box (a vehicle)
function boxAhead(p, b, ux, uz) {
  const dx = p.x - b.x, dz = p.z - b.z;
  const z = dx * b.fx + dz * b.fz, x = dx * b.fz - dz * b.fx, vz = ux * b.fx + uz * b.fz, vx = ux * b.fz - uz * b.fx;
  const mid = (b.front + b.rear) / 2, halfL = (b.front - b.rear) / 2 + BOX_GAP, halfW = b.halfW + BOX_GAP;
  // right beside it: only not further in
  if (Math.abs(x) <= halfW && Math.abs(z - mid) <= halfL) return (x * vx) / halfW + ((z - mid) * vz) / halfL >= 0 ? Infinity : 0;
  let enter = 0, exit = VIEW;
  for (let axis = 0; axis < 2; axis++) {
    const at = axis ? z : x, v = axis ? vz : vx;
    const lo = axis ? mid - halfL : -halfW, hi = axis ? mid + halfL : halfW;
    if (Math.abs(v) < 1e-6) {
      if (at < lo || at > hi) return Infinity;
      continue;
    }
    const t0 = (lo - at) / v, t1 = (hi - at) / v;
    enter = Math.max(enter, Math.min(t0, t1));
    exit = Math.min(exit, Math.max(t0, t1));
  }
  return enter <= exit ? enter : Infinity;
}

/**
 * @param p - the walker: x, z, vx, vz, turn (the heading it last chose, off the straight way), party
 * @param ux, uz, distance - the way to where it is going, and how far that is
 * @param pace - m/s it would like to go
 * @param people, count - who is around: x, z, vx, vz, party, fall
 * @param boxes - vehicles standing around: x, z, fx, fz, halfW, front, rear
 * @param open(x, z) - can it step there?
 * @param wide - look behind too (it is stuck)
 * @param out - the velocity to go for (x, z) and its heading off the straight way (turn)
 */
function steer(p, ux, uz, distance, pace, people, count, boxes, open, wide, out) {
  const view = boxes.length ? VIEW : Math.min(VIEW, Math.max(1.2, distance + 0.6)); // (a vehicle takes a longer way round)
  const turns = wide ? WIDE_TURNS : TURNS;
  let best = Infinity, clear = 0, bestX = ux, bestZ = uz, bestTurn = 0;
  const inside = open(p.x, p.z);
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i], cs = Math.cos(turn), sn = Math.sin(turn);
    const dx = ux * cs - uz * sn, dz = uz * cs + ux * sn; // (turn > 0: to the right)
    const habit = 0.9 * Math.min(1, Math.abs(turn - p.turn)) - (turn > 0 ? KEEP_RIGHT : 0) * Math.min(turn, 0.3);
    if (view * view * sn * sn + habit >= best && cs > 0) continue; // couldn't be better even with nothing in the way
    let free = view;
    for (let k = 0; k < count && free > 0; k++) free = Math.min(free, personAhead(p, people[k], dx * pace, dz * pace, pace));
    for (let k = 0; k < boxes.length && free > 0; k++) free = Math.min(free, boxAhead(p, boxes[k], dx, dz));
    let onto = inside;
    for (let d = 0.4; d < free + 0.3; d += 0.4) {
      if (open(p.x + dx * d, p.z + dz * d)) onto = true;
      else if (onto || d > 1.6) { free = Math.max(0, Math.min(free, d - 0.4)); break; }
    }
    const cost = view * view + free * free - 2 * view * free * cs + habit;
    if (cost < best) { best = cost; clear = free; bestX = dx; bestZ = dz; bestTurn = turn; }
  }
  const speed = Math.min(pace, clear / REACTION);
  out.x = bestX * speed;
  out.z = bestZ * speed;
  out.turn = bestTurn;
  return out;
}

export { steer };
