import { run, start } from './workers.js';

async function read(file) {
  const response = await fetch(new URL(file, import.meta.url));
  if (!response.ok) throw new Error(`The request for ${file} failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** What a data file (tools/pack.mjs) next to this module holds. Workers unpack the files, several at once. */
export const load = async (file) => JSON.parse(await run('unpack', file, read));
/** Has a file unpacked before it is loaded */
export const preload = (file) => start('unpack', file, read);
