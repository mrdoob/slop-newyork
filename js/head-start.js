import { preload } from './city-data.js';
import { start, CAR_JOBS, PAINT_JOBS } from './workers.js';

// A script of its own, which runs while three.js is still on its way: it gives the workers all that they can do without the
// city, in the order in which the city will ask for it

const unpack = (...names) => { for (const name of names) preload(`./${name}-geodata.bin`); };
unpack('nyc', 'building', 'park');
start('sculpt');
unpack('tree', 'tower');
for (const tile of ['cracks', 'waves', 'asphalt', 'concrete']) start(tile);
for (const kinds of CAR_JOBS) start('cars', kinds);
for (const share of PAINT_JOBS) start('paint', share);
