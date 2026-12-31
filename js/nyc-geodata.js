// js/nyc-geodata.js — loads nyc-geodata.bin, which tools/build-geodata.mjs generates.
// Real New York geography in the simulation's world frame: 1 unit = 1 m, x = Manhattan-grid east, z = grid south,
// origin at the centreline intersection of 5th Ave & 42nd St, axes turned 29.02° from true north.
// Polygons & polylines are flat [x0, z0, x1, z1, ...] arrays.
// Sources: NYC DCP Borough Boundaries, NYC Street Centerline (CSCL) & NYC Parks Properties (NYC Open Data);
// Central Park features, piers, landmark footprints & the New Jersey shore © OpenStreetMap contributors (ODbL).
import { load } from './city-data.js';

export const GEO = await load(new URL('./nyc-geodata.bin', import.meta.url));
