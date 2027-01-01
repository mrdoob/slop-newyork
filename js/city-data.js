/** What a data file (tools/pack.mjs) next to this module holds. Workers unpack the files, several at once. */
export async function load(file, onDownload) {
  const response = await fetch(new URL(file, import.meta.url));
  if (!response.ok) throw new Error(`The request for ${file} failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  onDownload?.();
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
