# Porting to another city

Slop New York is built around real Manhattan data, but most of the engine doesn't care which city it draws. This guide
lists what you can keep, what reads replaceable data, and what is New York through and through, so you know where to
start when you fork it for your own city.

## The world frame

Everything is in metres on a flat plane: **x** points east along the street grid, **z** points south (north is −z),
**y** is up. The origin is the centreline crossing of 5th Avenue and 42nd Street, and the axes are turned 29.02° from
true north to follow Manhattan's grid.

The projection lives in [`tools/geo-base.mjs`](tools/geo-base.mjs) (`LAT0`, `LON0`, `THETA`, `ORIGIN`, `toWorld`).
The building and tree generators reuse it, so all data shares one frame. For your city, pick an origin near the area
you want to explore, and a bearing that lines the main streets up with the axes (or 0 if there is no dominant grid).

## Data files

All geographic data is generated ahead of time into `js/`. Each file names its generator in its first line.

| File | Generator | Source | Format |
|---|---|---|---|
| `js/building-geodata.js` + `.bin` | `tools/build-buildings.py` or `tools/build-osm.mjs` | NYC building footprints (NYC Open Data) | **City-agnostic.** Footprints with courtyards, roof height (m) and construction decade, on a 0.5 m grid |
| `js/setbacks.js` + `.bin` | `tools/build-setbacks.py` | NYC OTI 3-D Building Model and Building Footprints | Optional Manhattan roof plates, linked to the exact base pack |
| `js/tree-geodata.js` + `.bin` | `tools/build-trees.py` or `tools/build-osm.mjs` | NYC Parks tree points | **City-agnostic.** Tree positions on a 0.5 m grid |
| `js/tower-geodata.js` + `.bin` | `tools/build-towers.py` | OpenStreetMap building parts through Overture Maps | City-agnostic: setbacks and roofs of the tall buildings, matched to `js/building-geodata.js`. `js/towers.js` names the landmarks and their facades |
| `js/park-geodata.js` + `.bin` | `tools/build-park.py` | USGS 3DEP 1 m lidar, and OpenStreetMap through Overture Maps | **Central Park only.** Terrain, paths, bridges, water, rocks, trees and benches; `js/park-landmarks.js` places its monuments by hand |
| `js/subway-geodata.js` | `tools/build-subway-entrances.mjs` | MTA subway entrances | City-agnostic points, but the stairs and signs are styled after the NYC subway |
| `js/nyc-geodata.js` + `.bin` | `tools/build-geodata.mjs` | NYC street centrelines, borough boundaries, parks, plus OpenStreetMap | **Manhattan-specific.** Numbered streets, avenues, Broadway, Central Park, boroughs, piers, bridges and landmark sites |

The `.bin` files are written by [`tools/pack.mjs`](tools/pack.mjs), which the generators call, and read by
[`js/unpack.js`](js/unpack.js): an arithmetic coder with a model of each kind of data. Neither depends on New York at all. Replacing buildings and trees with your city's data is mostly a matter of feeding the
generators a different source and projection.

### Buildings and trees from OpenStreetMap

[`tools/build-osm.mjs`](tools/build-osm.mjs) writes `js/building-geodata.js` and `js/tree-geodata.js` for any area
covered by OpenStreetMap, in the same formats, so the game loads them unchanged. It only needs Node 18 or newer:

```sh
node tools/build-osm.mjs --bbox 52.505,13.36,52.53,13.42 --bearing 0 --default-year 1900 --save /tmp/berlin.json
```

- `--bbox south,west,north,east` is the area to download from the Overpass API. Areas of a few kilometres across work
  well; much larger ones can time out on the public servers.
- `--origin lat,lon` and `--bearing degrees` set the world frame (by default the centre of the bbox, with true north
  on −z). `--nyc-frame` reuses this repository's Manhattan frame instead.
- Heights come from OSM's `height`, then `building:levels` (3.2 m per storey, `--level-height`), then a guess from the
  building type. Construction years come from `start_date`; few buildings have one, so set `--default-year` (see the
  facade styles below).
- `--save` keeps the Overpass response so you can rerun with `--input` without downloading again.

OpenStreetMap data is © OpenStreetMap contributors under the ODbL: credit it in your README.

Imported into the Manhattan frame (`--nyc-frame`), OSM's Midtown buildings land within about a metre of the NYC survey
footprints the game ships, so the projection is exact; the remaining metre is the difference between the two surveys.

`js/nyc-geodata.js` is the hard part: `js/city-config.js` and `js/city-grid.js` build the streets, blocks and
sidewalks from its numbered streets and avenues, and the road network, traffic and pedestrians are derived from what
`city-grid.js` builds.

## The runtime, module by module

### Reusable as-is

These modules know nothing about New York:

- Rendering: `main.js` (setup and frame loop), `rendering.js` (the passes and effects), `shader-warmup.js`, `loading.js`, `lighting.js`, `post-processing.js`, `deferred.js`, `scene-culling.js`, `occlusion-culling.js`
- Vehicles: `modelling.js` (shared functions), `car-*.js` & `bus.js` (the models), `cars.js` (their drawing), `bicycle.js` & `courier.js`, `helicopter.js`, `vehicle-physics.js`, `vehicle-lights.js`
- People: `pedestrians.js` (characters and animation), `controllers.js` (walking, driving, cycling, flying)
- Buildings: `building-footprints.js`, `building-collision.js`, `building-details.js`, `fire-escapes.js`
- Trees: `trees.js`
- Advertising screens: `billboards.js` (layout, LED walls, news ribbons), `billboard-ads.js` (the ads that they play)
- Input and audio: `cameras.js`, `touch-controls.js`, `gamepad-controls.js`, `audio-*.js`

A few of these have small New York touches: `controllers.js`, `cameras.js` and `street-details.js` import
`bryantParkLawn` from `landmarks.js`, `cameras.js` has three scenic presets aimed at Midtown landmarks, and `interface.js`
wires up the landmark list and teleports from `city-config.js`.

### Generic logic that reads city data

These work for any city once their inputs exist:

- `buildings.js`: builds every surveyed building from `building-geodata.js` and streams roof details, cornices, fire
  escapes, awnings and signs around the player. It also keeps a list of landmark lots clear (`LANDMARK_RESERVE`) and
  hangs screens around Times Square; both are skipped gracefully if the sites are missing.
- `road-network.js`, `traffic.js`, `parked-cars.js`, `road-paint.js`: the drivable road graph, traffic, parked cars and road markings, derived from
  the layout `city-grid.js` builds. Traffic drives on the right (the lane offsets in `road-network.js`).
- `pedestrian-system.js`, `pedestrian-routes.js`: crowds on the generated sidewalks and crosswalks.
- `street-details.js`, `street-props.js`, `tree-placements.js`, `subway-entrances.js`: street furniture, signals,
  trees fitted to the curbs, subway stairs.
- `nyc-map.js`: the menu's map, drawn from the same geography. `compass.js`: the landmarks' bearings.

### New York through and through

Replace or remove these:

- `city-config.js`: the street database (`streetZ`, `avenueX`, `STREETS`, `AVENUES`), Central Park bounds, island and
  borough outlines, bridges, landmark sites, teleport locations and signal timing.
- `city-grid.js`: builds Manhattan's roads, blocks, sidewalks, parks, piers and highways from the street database.
- `boroughs.js`: the surrounding boroughs, New Jersey, harbor islands, bridges and the distant skyline.
- `landmarks.js`: hand-built models of the Empire State Building, Chrysler Building, Grand Central and others.
- `tsl-materials.js`: the materials are generic, but the canyon sky occlusion (`canyonSkyAONode`) opens up over Central
  Park, and the water material reads Manhattan's island bounds and the New Jersey and Long Island shorelines.

## Things that look generic but encode New York

- **Facade styles follow construction year.** In `buildings.js`, buildings from before 1945 get masonry facades (and
  fire escapes when they are 30 m or lower), 1945–1979 a mix of masonry and glass, and 1980 onward glass curtain walls.
  Buildings with no year count as modern, so a data source without construction years gives you a city of glass
  towers: pick a sensible year for buildings that don't have one.
- **Right-hand traffic.** Lane offsets and turns assume driving on the right.
- **The spawn point.** The first stream of building details is centred on 5th Ave & 42nd St (`update(0, 62, true)` in
  `buildings.js`), and the player's last position is restored from `localStorage` (`nyc-player-state`).
- **The UI.** The teleport menu and location labels in `index.html` and `city-config.js` name New York places.
- **Tests.** Some tests pin New York data, for example the building and tree counts in
  `tests/building-geodata.test.cjs` and `tests/tree-geodata.test.cjs`, and the Manhattan geography in
  `tests/teleports.test.cjs`, `tests/controllers.test.cjs`, `tests/pedestrians.test.cjs` and
  `tests/water-material.test.cjs`. Update them alongside your data.

## A suggested order

1. **Pick your frame**: an origin and bearing (`--origin` and `--bearing` in `tools/build-osm.mjs`, or `LAT0`, `LON0`
   and `THETA` in `tools/geo-base.mjs` for the other generators).
2. **Regenerate buildings and trees**, from OpenStreetMap with `tools/build-osm.mjs` or from your city's own open data.
   Buildings alone already make the city recognisable.
3. **Remove or replace the landmarks**: `buildLandmarks()` in `main.js`, `LANDMARK_RESERVE` in `buildings.js`, the
   scenic cameras (`fifthAve`, `timesSquare`, `chryslerGCT`) in `cameras.js` and the teleports in `city-config.js` and
   `index.html`.
4. **Replace the surroundings**: `boroughs.js` and the shorelines read by the water material.
5. **Rebuild the streets**: `nyc-geodata.js`, `city-config.js` and `city-grid.js`. This is the biggest job; everything
   that moves (traffic, pedestrians, road markings) follows from it.
6. **Update the tests, the page title and the data credits** in `README.md`.

## Licenses

The code is MIT licensed. Keep the license and attribution of any data you use; OpenStreetMap data, for example, is
© OpenStreetMap contributors under the ODbL and must be credited.

## Optional Manhattan survey roofs

Open `/?roofs=survey` to add flat setbacks to ordinary buildings. The default URL skips both
survey files. No change is needed to a city port. A missing file, footprint mismatch or rejected
profile falls back to the regular buildings. After the rest of the city is ready, start-up waits
at most 3 s for the optional download. Decoding an already downloaded pack can take longer.

The pack uses the [NYC Office of Technology and Innovation's 3-D Building Model](https://data.cityofnewyork.us/d/tnru-abg2)
and [Building Footprints](https://data.cityofnewyork.us/d/5zhs-2jue), adapted under the
[NYC Open Data terms](https://opendata.cityofnewyork.us/overview/#termsofuse).
The [2014 survey](https://github.com/CityOfNewYork/nyc-geo-metadata/blob/main/Metadata/Metadata_3DBuildingModel.md)
predates many projects. Treat these as approximate silhouettes. No imagery, addresses or
OpenStreetMap building parts are in the companion file. Other layers retain their original terms.

1. Match a current OTI outline and height to the exact shipped half-metre rings, including holes.
   Join to the older CityGML by BIN and DOITT_ID. Skip later construction, sloping roofs, ambiguous
   matches, dissimilar lots and inconsistent elevations. Coordinates are NAD83 / New York Long
   Island (EPSG:2263), with US survey feet converted to metres.
2. Preserve the original street plan and total roof height. Reconstruct levels using differences
   between surveyed roof elevations. Simplify each plate and clip to its support. Snapping may
   move an edge by up to 0.4 m. Store only integer deltas from the existing plan.
3. Keep authored landmarks, Central Park grades and detailed towers. Use the same facade seed,
   storefront, material and 1 km batch as the base. Keep the full collision stack. Only terraces in
   the last 8 m can disappear, by shortening the existing index range. A batch re-enters full
   detail within 1,250 m of its bounds and drops back beyond 1,450 m.

### Cost on the supplied city

On the original footprint order in `83b9a95`, this provides 5,579 matches with 8,083 extra
levels. After park, landmark and tower exclusions, 5,505 buildings change. With the same
material and cell partition the surveyed building group has 360 meshes in either mode.
These are building index counts before visibility culling, not whole-scene or postprocessing
draw counts.

| Metric | Default | Survey |
| --- | ---: | ---: |
| Compressed increase over unmodified main | 1,112 B | 81,107 B |
| Triangles allocated in the building group | 1,249,844 | 1,410,327 |
| Triangles enabled near the starting street | 1,249,844 | 1,324,419 |

Sizes use level-6 gzip per changed JavaScript file and original bytes for the 78,807 B
companion data file. The street sample uses the camera at (0, 2.4, 62) and the existing
streaming focus. Measurements used Chromium with software WebGPU. They describe geometry
and transfer only, with no physical device speed claim.

### Rebuild

Use a temporary folder outside the repo. Tested with Node 24 and Python 3.12. The two raw files
are about 947 MB together. Their SHA-256 digests are in `js/setbacks.js`. The OTI API is live,
so check the hashes before comparing bytes. Regenerate after changing the base footprint pack.

```sh
work=$(mktemp -d)
python3 -m venv "$work/env"
"$work/env/bin/python" -m pip install shapely==2.2.0 numpy==2.3.5 pyproj==3.8.0 lxml==6.1.1
curl -fsSL 'https://maps.nyc.gov/download/3dmodel/DA_WISE_GML.zip' -o "$work/city.zip"
curl -fsSLG 'https://data.cityofnewyork.us/resource/5zhs-2jue.geojson' \
  --data-urlencode '$select=the_geom,height_roof,bin,doitt_id,ground_elevation,construction_year' \
  --data-urlencode '$where=within_box(the_geom, 40.884, -74.0204, 40.696, -73.908) AND bin >= 1000000 AND bin <2000000' \
  --data-urlencode '$limit=50000' --data-urlencode '$order=bin,doitt_id' -o "$work/oti.geojson"
"$work/env/bin/python" tools/build-setbacks.py "$work/oti.geojson" "$work/city.zip"
node --test tests/*.test.*
```

To check the browser path, serve the root with `python3 -m http.server` and compare the same
street at `/` and `/?roofs=survey` on localhost in a WebGPU browser. Check the Network panel for
the optional module and binary. Blocking the binary should give standard buildings. Use the
console's `[init]` timing to distinguish the blocks stage from shader warm-up and GPU work.
