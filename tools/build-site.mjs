#!/usr/bin/env node
// tools/build-site.mjs — writes the game as it is published to dist/: its modules and the parts of three.js that they use
// in one minified file, and the data files. .github/workflows/pages.yml runs it; the game runs from its sources without it.
// usage: node tools/build-site.mjs [out folder]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const TOOLS = ['esbuild@0.28.2', 'terser@5.51.4'];
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
const NOTICE = '/* Includes three.js, Copyright 2010-2026 Three.js Authors, MIT License: https://github.com/mrdoob/three.js/blob/dev/LICENSE */';
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// The same three.js as the import map's
let html = read('index.html');
const imports = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1]).imports;
const CDN = /^https:\/\/cdn\.jsdelivr\.net\/npm\/(three@[\d.]+)\//;
const three = CDN.exec(imports.three)[1];
const packages = path.join(os.tmpdir(), `slop-newyork-${[three, ...TOOLS].join('-')}`);
if (!fs.existsSync(path.join(packages, 'node_modules/esbuild'))) {
  fs.mkdirSync(packages, { recursive: true });
  fs.writeFileSync(path.join(packages, 'package.json'), '{ "private": true }');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', three, ...TOOLS], { cwd: packages, stdio: 'inherit' });
}
const require = createRequire(path.join(packages, 'package.json'));
const esbuild = require('esbuild'), terser = require('terser');
// three.js from its own modules rather than its builds, to leave out what the game never runs
const SOURCES = { 'build/three.webgpu.js': 'src/Three.WebGPU.js', 'build/three.tsl.js': 'src/Three.TSL.js' };
const threeModules = {
  name: 'three-modules',
  setup(build) {
    build.onResolve({ filter: /^three/ }, ({ path: name }) => {
      const key = imports[name] ? name : Object.keys(imports).find((k) => k.endsWith('/') && name.startsWith(k));
      const file = (imports[key] + name.slice(key.length)).replace(CDN, '');
      return { path: path.join(packages, 'node_modules/three', SOURCES[file] ?? file) };
    });
    // js/main.js stops without WebGPU
    build.onLoad({ filter: /webgl-fallback[\\/]WebGLBackend\.js$/ }, () => ({
      contents: "export default class { constructor() { throw new Error('This build has no WebGL backend.'); } }"
    }));
  }
};

// Every file that a module names with new URL('./file', import.meta.url) is published: workers as code, the rest as it is
const workers = [], assets = ['people-LICENSE.txt'].filter((name) => fs.existsSync(path.join(ROOT, 'js', name)));
for (const file of fs.readdirSync(path.join(ROOT, 'js')).filter((name) => name.endsWith('.js'))) {
  for (const [, name] of read(`js/${file}`).matchAll(/['"]\.\/([\w.-]+)['"]/g)) {
    if (!name.endsWith('.js')) assets.push(name);
    else if (read(`js/${file}`).includes(`new Worker(new URL('./${name}'`)) workers.push(name);
  }
}

fs.rmSync(OUT, { recursive: true, force: true });
const { outputFiles } = await esbuild.build({
  entryPoints: ['main.js', ...workers].map((name) => path.join(ROOT, 'js', name)),
  outdir: path.join(OUT, 'js'),
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  sourcemap: 'external',
  external: ['./unpack.js'], // a worker unpacks the data; only Node imports it
  plugins: [threeModules],
  logLevel: 'warning',
  write: false
});
// terser finds another 5% that esbuild leaves
fs.mkdirSync(path.join(OUT, 'js'), { recursive: true });
await Promise.all(outputFiles.filter((file) => file.path.endsWith('.js')).map(async (file) => {
  const name = path.basename(file.path), map = outputFiles.find((other) => other.path === `${file.path}.map`);
  const result = await terser.minify(file.text, {
    module: true, ecma: 2020, compress: { passes: 2 }, format: { comments: false, preamble: NOTICE },
    sourceMap: { content: map.text, filename: name, url: `${name}.map` } // only developer tools download it
  });
  fs.writeFileSync(file.path, result.code);
  fs.writeFileSync(`${file.path}.map`, result.map);
}));
await esbuild.build({ entryPoints: [path.join(ROOT, 'css/style.css')], outdir: path.join(OUT, 'css'), minify: true, logLevel: 'warning' });
for (const name of assets) fs.copyFileSync(path.join(ROOT, 'js', name), path.join(OUT, 'js', name));
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(OUT, 'LICENSE'));
html = html.replace(/ *<script type="importmap">[\s\S]*?<\/script>\n/, '')
  .replace(/ *<link rel="modulepreload" [^>]*>\n/g, '')
  .replace(/ *<link rel="preconnect" href="https:\/\/cdn\.jsdelivr\.net"[^>]*>\n/, '')
  .replace(/ *<!--[\s\S]*?-->\n/g, '')
  .replace(/^ +/gm, '');
fs.writeFileSync(path.join(OUT, 'index.html'), html);

// What a visitor downloads: GitHub Pages sends text compressed with gzip
let total = 0;
for (const name of fs.readdirSync(OUT, { recursive: true }).filter((f) => /\.\w+$/.test(f) && !/\.(map|txt)$/.test(f)).sort()) {
  const bytes = fs.readFileSync(path.join(OUT, name)), size = /\.(html|css|js)$/.test(name) ? gzipSync(bytes).length : bytes.length;
  total += size;
  console.log(`${(size / 1000).toFixed(1).padStart(8)} KB  ${name}`);
}
console.log(`${(total / 1000).toFixed(1).padStart(8)} KB  in all`);
