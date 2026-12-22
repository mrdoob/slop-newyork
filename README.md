# Slop Mumbai

A Mumbai city simulation built with [three.js](https://threejs.org/), WebGPURenderer, and TSL, ported from
[Slop New York](https://github.com/mrdoob/slop-newyork). Explore the island city's west side from Colaba to Juhu on
foot, by kaali-peeli taxi, by bicycle, or by helicopter. Traffic drives on the left.

The map covers Colaba, Fort, Churchgate, Marine Drive, Girgaon, Malabar Hill, Mahalaxmi, Worli, Dadar, Mahim, Bandra,
Khar, Santacruz and Juhu. Beyond its edges, the rest of Salsette, the harbour islands and the mainland are distant
scenery.

- **Roads at their real levels.** OpenStreetMap's `layer`, `bridge` and `tunnel` tags become heights: the Coastal
  Road's twin tunnels under Girgaon and Malabar Hill (10 m down, with open approach cuttings), flyovers, the
  Bandra-Worli Sea Link (with its cable-stayed pylons), and ramps graded at 5% in between. You can drive through the
  tunnels and over the bridges, and AI traffic runs on the Coastal Road, the Sea Link and the other expressways.
- **Landmarks** are procedural stand-ins fitted to their real footprints: Gateway of India, the Taj Mahal Palace,
  CSMT, Rajabai Clock Tower, Flora Fountain, the Asiatic Society, the Bombay High Court, the BSE tower, Wankhede
  Stadium, Haji Ali Dargah with its causeway, Mahalaxmi Temple, Siddhivinayak, Mount Mary Basilica and Bandra Fort.
  Each one is glTF-ready: set its URL in `LANDMARK_MODELS` (js/landmarks.js) and the model replaces the stand-in.

## Running it

It's a static site. Serve the folder and open it in a browser with WebGPU, such as a recent Chrome or Edge:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Add `?debug` to the URL to expose `window.__slop` for scripted checks.

## Rebuilding the map data

The data is built from OpenStreetMap through [Overture Maps](https://overturemaps.org/), which republishes it as
GeoParquet that can be read with plain HTTP range requests:

```bash
python3 tools/overture-to-osm.py --bbox 18.900,72.795,19.115,72.865 --out mumbai-osm.json
```

```bash
node --max-old-space-size=12000 tools/build-osm.mjs --bbox 18.900,72.795,19.115,72.865 --origin 18.932,72.826 --bearing 0 --default-year 2025 --input mumbai-osm.json
```

```bash
node --max-old-space-size=12000 tools/build-mumbai-geodata.mjs --input mumbai-osm.json
```

The first command needs Python with `pyarrow` and `shapely`. `build-osm.mjs` writes the buildings and trees, and
`build-mumbai-geodata.mjs` writes the streets, blocks, parks, structures, landmarks and stations. The last step takes
about 10 minutes for the full area. Without `--input`, both Node tools query the Overpass API directly.

## Make it your own

Fork it, remix it, improve it, break it. Make games, animations, films, experiments, or something completely
different. [PORTING.md](PORTING.md) maps out what's reusable, what reads replaceable data, and what's city-specific.

Explore other cities and community remixes in [Slop Cities](https://github.com/zz85/slop-cities).

## License and data

The project code is available under the [MIT License](LICENSE).

Geographic data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL), via the
[Overture Maps Foundation](https://overturemaps.org/) (release 2026-12-16.0). Third-party data and dependencies retain
their respective licenses.
