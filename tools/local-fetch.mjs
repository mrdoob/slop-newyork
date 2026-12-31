// The game's data loads with fetch, which Node lacks for files: import this first
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const network = globalThis.fetch;
globalThis.fetch = async (url, options) => (String(url).startsWith('file:') ? new Response(await readFile(fileURLToPath(url))) : network(url, options));
