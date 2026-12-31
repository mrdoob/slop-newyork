/** What a data file (tools/pack.mjs) holds. Files unpack in workers, several at once, while the game's code loads. */
export async function load(url) {
  const name = String(url).split('/').pop(), response = await fetch(url);
  if (!response.ok) throw new Error(`The request for ${name} failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (typeof Worker === 'undefined') return (await import('./unpack.js')).unpack(bytes);
  const worker = new Worker(new URL('./unpack.js', import.meta.url), { type: 'module' });
  try {
    const { text, error } = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = () => reject(new Error(`${name} could not be unpacked.`));
      worker.postMessage(bytes, [bytes.buffer]);
    });
    if (error) throw new Error(`${name}: ${error}`);
    return JSON.parse(text);
  } finally {
    worker.terminate();
  }
}
