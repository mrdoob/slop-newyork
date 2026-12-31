import * as THREE from 'three/webgpu';
import { geometryFromArrays } from './batching.js';

/**
 * Collects flat-shaded faces per material for Central Park's structures, which have few right angles. Points are
 * [x, y, z]; faces are seen from the side their points run counter-clockwise on, or the one that `toward` ([x, y, z])
 * points to.
 */
class Mesher {
  constructor() {
    this.parts = new Map();
  }

  part(material) {
    let part = this.parts.get(material);
    if (!part) this.parts.set(material, (part = { pos: [], nor: [], uv: [] }));
    return part;
  }

  face(material, points, { uvs = null, toward = null } = {}) {
    const A = this.part(material);
    const a = points[0];
    let nx = 0, ny = 0, nz = 0;
    for (let i = 1; i + 1 < points.length; i++) {
      const p = points[i], q = points[i + 1];
      const ux = p[0] - a[0], uy = p[1] - a[1], uz = p[2] - a[2], vx = q[0] - a[0], vy = q[1] - a[1], vz = q[2] - a[2];
      nx += uy * vz - uz * vy;
      ny += uz * vx - ux * vz;
      nz += ux * vy - uy * vx;
    }
    const l = Math.hypot(nx, ny, nz);
    if (!(l > 1e-6)) return;
    if (toward && nx * toward[0] + ny * toward[1] + nz * toward[2] < 0) {
      this.face(material, points.slice().reverse(), { uvs: uvs?.slice().reverse() });
      return;
    }
    for (let i = 1; i + 1 < points.length; i++) {
      for (const k of [0, i, i + 1]) {
        A.pos.push(...points[k]);
        A.nor.push(nx / l, ny / l, nz / l);
        A.uv.push(...(uvs ? uvs[k] : [0, 0]));
      }
    }
  }

  /** An upright or lying box from its base centre, w along its own x, d along its own z, turned by yaw */
  box(material, x, y, z, w, h, d, yaw = 0, uv = [0, 0]) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    const at = (lx, ly, lz) => [x + lx * cs + lz * sn, y + ly, z - lx * sn + lz * cs];
    const X = w / 2, Z = d / 2, uvs = [uv, uv, uv, uv];
    const face = (...corners) => this.face(material, corners.map((c) => at(...c)), { uvs });
    face([-X, 0, Z], [X, 0, Z], [X, h, Z], [-X, h, Z]);
    face([X, 0, -Z], [-X, 0, -Z], [-X, h, -Z], [X, h, -Z]);
    face([X, 0, Z], [X, 0, -Z], [X, h, -Z], [X, h, Z]);
    face([-X, 0, -Z], [-X, 0, Z], [-X, h, Z], [-X, h, -Z]);
    face([-X, h, Z], [X, h, Z], [X, h, -Z], [-X, h, -Z]);
  }

  /** Any three.js geometry, with its own normals */
  add(material, geometry, matrix = null) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry.clone();
    if (matrix) g.applyMatrix4(matrix);
    const A = this.part(material);
    for (const [key, name] of [['pos', 'position'], ['nor', 'normal'], ['uv', 'uv']]) {
      for (const v of g.attributes[name].array) A[key].push(v);
    }
  }

  /** A turned solid: rings of [radius, height] from the bottom up, around (x, z) */
  lathe(material, x, y, z, rings, sides = 16, turn = 0) {
    const at = (i, [r, h]) => {
      const a = turn + (i / sides) * Math.PI * 2;
      return [x + Math.cos(a) * r, y + h, z + Math.sin(a) * r];
    };
    for (let k = 1; k < rings.length; k++) {
      for (let i = 0; i < sides; i++) {
        this.face(material, [at(i, rings[k - 1]), at(i, rings[k]), at(i + 1, rings[k]), at(i + 1, rings[k - 1])]);
      }
    }
  }

  /** One mesh per material & `cell` metres square of the park, so that those out of sight are culled */
  build(group, name, { shadowless = [], cell = 500 } = {}) {
    const cells = [];
    for (const [material, part] of this.parts) {
      const split = new Map();
      for (let i = 0; i < part.pos.length; i += 9) {
        const key = Math.floor(part.pos[i] / cell) + ',' + Math.floor(part.pos[i + 2] / cell);
        let c = split.get(key);
        if (!c) split.set(key, (c = { material, pos: [], nor: [], uv: [] }));
        for (let k = i; k < i + 9; k++) {
          c.pos.push(part.pos[k]);
          c.nor.push(part.nor[k]);
        }
        for (let k = i / 9 * 6; k < i / 9 * 6 + 6; k++) c.uv.push(part.uv[k]);
      }
      cells.push(...split.values());
    }
    for (const { material, pos, nor, uv } of cells) {
      const mesh = new THREE.Mesh(geometryFromArrays(pos, nor, uv), material);
      mesh.name = name;
      mesh.castShadow = !shadowless.includes(material);
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    this.parts.clear();
  }
}

/**
 * Player collider of a box, w along its own x & d along its own z, turned by yaw. `open` ones (parapets, tunnel walls) are
 * no buildings: they don't shade the street (city-light.js).
 */
function boxCollider(x, z, w, d, yaw, minY, maxY, open = true) {
  const cs = Math.cos(yaw), sn = Math.sin(yaw), hx = w / 2, hz = d / 2;
  const ex = Math.abs(cs) * hx + Math.abs(sn) * hz, ez = Math.abs(sn) * hx + Math.abs(cs) * hz;
  return { minX: x - ex, maxX: x + ex, minZ: z - ez, maxZ: z + ez, minY, maxY, open, obb: { cx: x, cz: z, hx, hz, cs, sn } };
}

export { Mesher, boxCollider };
