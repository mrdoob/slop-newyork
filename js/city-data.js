// The city's data files (tools/pack.mjs). Workers unpack them side by side, from the moment this module runs: bundled
// modules wait for one another's await, so each file starting its own would come one after the other.
const FILES = ['./building-geodata.bin', './nyc-geodata.bin', './park-geodata.bin', './tower-geodata.bin', './tree-geodata.bin'];
const loads = new Map();

async function start(file) {
  const response = await fetch(new URL(file, import.meta.url));
  if (!response.ok) throw new Error(`The request for ${file} failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (typeof Worker === 'undefined') return (await import('./unpack.js')).unpack(bytes);
  const worker = new Worker(new URL('./unpack.js', import.meta.url), { type: 'module' });
  try {
    const { text, error } = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = () => reject(new Error(`${file} could not be unpacked.`));
      worker.postMessage(bytes, [bytes.buffer]);
    });
    if (error) throw new Error(`${file}: ${error}`);
    return JSON.parse(text);
  } finally {
    worker.terminate();
  }
}

if (typeof Worker !== 'undefined') {
  for (const file of FILES) {
    const load = start(file);
    load.catch(() => {}); // told to whoever asks for it
    loads.set(file, load);
  }
}

/** What the data file next to this module holds. A file loads once: its value belongs to whoever asks. */
export function load(file) {
  const load = loads.get(file) ?? start(file);
  loads.delete(file);
  return load;
}
