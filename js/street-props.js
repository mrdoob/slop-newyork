import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

function colored(geometry, hex) {
  const color = new THREE.Color(hex);
  const values = new Float32Array(geometry.attributes.position.count * 3);
  for (let i = 0; i < values.length; i += 3) color.toArray(values, i);
  geometry.setAttribute('color', new THREE.BufferAttribute(values, 3));
  return geometry;
}

function box(width, height, depth, x, y, z, color) {
  return colored(new THREE.BoxGeometry(width, height, depth).translate(x, y, z), color);
}

function merged(geometries) {
  const result = mergeGeometries(geometries);
  for (const geometry of geometries) geometry.dispose();
  return result;
}

function canvasTexture(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d'));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function atlasPlane(width, height, rect, x, y, z, rotationX = 0, rotationY = 0) {
  const geometry = new THREE.PlaneGeometry(width, height);
  const uv = geometry.attributes.uv;
  const [left, top, w, h] = rect;
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, left + uv.getX(i) * w, 1 - top - h + uv.getY(i) * h);
  }
  return geometry.rotateX(rotationX).rotateY(rotationY).translate(x, y, z);
}

export function createSubwayEntranceParts() {
  const green = 0x254938;
  const structure = [box(2.1, 1.22, 6.2, 0, -0.39, 0, 0x777c78)];
  for (const x of [-0.98, 0.98]) {
    structure.push(box(0.14, 0.13, 6.2, x, 0.285, 0, 0x777c78));
    for (const z of [-2.98, 0, 2.98]) {
      structure.push(box(0.09, z === 2.98 ? 2.07 : 1.12, 0.09, x, z === 2.98 ? 1.32 : 0.84, z, green));
    }
    for (const y of [0.46, 1.37]) structure.push(box(0.07, 0.065, 6.02, x, y, 0, green));
  }
  structure.push(box(1.96, 0.13, 0.14, 0, 0.285, -3.03, 0x777c78));
  for (const y of [0.46, 1.37]) structure.push(box(2.02, 0.065, 0.07, 0, y, -2.98, green));
  structure.push(box(1.78, 0.08, 0.24, 0, 0.26, 2.98, 0xa5aaa5));
  structure.push(box(1.9, 0.42, 0.09, 0, 1.66, -2.98, 0x151a18));

  const atlas = canvasTexture(1024, 1024, (ctx) => {
    ctx.fillStyle = '#254938';
    for (let x = 12; x < 1024; x += 32) ctx.fillRect(x, 0, 5, 256);
    ctx.fillRect(0, 57, 1024, 5);
    ctx.fillRect(0, 211, 1024, 5);

    // The sidewalk remains intact: painted tread shading suggests the stairwell below it.
    const shade = ctx.createLinearGradient(0, 272, 0, 752);
    shade.addColorStop(0, '#090d0c');
    shade.addColorStop(0.45, '#252b2a');
    shade.addColorStop(1, '#6b706c');
    ctx.fillStyle = shade;
    ctx.fillRect(0, 264, 504, 496);
    for (let i = 0; i < 15; i++) {
      const y = 290 + Math.pow(i / 14, 1.4) * 449;
      const inset = 96 - i / 14 * 82;
      ctx.fillStyle = `rgba(8, 13, 11, ${0.8 - i * 0.025})`;
      ctx.fillRect(inset, y, 504 - inset * 2, 5);
      ctx.fillStyle = `rgba(210, 215, 205, ${0.015 + i * 0.012})`;
      ctx.fillRect(inset, y + 5, 504 - inset * 2, 2);
    }
    ctx.fillStyle = '#18201c';
    for (const side of [0, 1]) {
      const outer = side * 504;
      const direction = side ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(outer, 264);
      ctx.lineTo(outer + direction * 105, 264);
      ctx.lineTo(outer + direction * 14, 760);
      ctx.lineTo(outer, 760);
      ctx.fill();
    }

    ctx.fillStyle = '#111615';
    ctx.fillRect(520, 264, 504, 108);
    ctx.fillStyle = '#f2f1e8';
    ctx.fillRect(534, 274, 476, 3);
    ctx.font = 'bold 70px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Subway', 772, 349);
  });
  const details = [];
  for (const x of [-0.98, 0.98]) {
    details.push(atlasPlane(5.94, 0.88, [0, 0.008, 1, 0.234], x, 0.915, 0, 0, Math.PI / 2));
  }
  details.push(atlasPlane(1.88, 0.88, [0, 0.008, 0.316, 0.234], 0, 0.915, -2.98));
  details.push(atlasPlane(1.81, 5.92, [0.008, 0.266, 0.477, 0.469], 0, 0.235, 0, -Math.PI / 2));
  details.push(atlasPlane(1.86, 0.4, [520 / 1024, 264 / 1024, 504 / 1024, 108 / 1024], 0, 1.66, -2.926));
  details.push(atlasPlane(1.86, 0.4, [520 / 1024, 264 / 1024, 504 / 1024, 108 / 1024], 0, 1.66, -3.034, 0, Math.PI));

  const globes = [];
  for (const x of [-0.98, 0.98]) {
    globes.push(colored(new THREE.SphereGeometry(0.23, 8, 2, 0, Math.PI * 2, 0, Math.PI / 2).translate(x, 2.57, 2.98), 0x3b9761));
    globes.push(colored(new THREE.SphereGeometry(0.23, 8, 2, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2).translate(x, 2.57, 2.98), 0xe2e6ce));
  }
  return [
    { name: 'subway-frame', geometry: merged(structure), material: new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.64, metalness: 0.35 }) },
    { name: 'subway-details', geometry: merged(details), material: new THREE.MeshStandardNodeMaterial({ map: atlas, roughness: 0.8, alphaTest: 0.1, alphaToCoverage: true, side: THREE.DoubleSide }) },
    { name: 'subway-globes', geometry: merged(globes), material: new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.4, emissive: 0xb7d9ba, emissiveIntensity: 0.18 }), castShadow: false }
  ];
}
