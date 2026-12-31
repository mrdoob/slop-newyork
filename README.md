# Slop New York

A New York City simulation built with [three.js](https://threejs.org/), WebGPURenderer, and TSL. Explore Manhattan on foot, by car, by bicycle, or by helicopter.

[Try it live](https://mrdoob.github.io/slop-newyork/)

The game runs from its sources: serve this folder with any web server. `node tools/build-site.mjs` writes the minified version
that visitors download to `dist/`, and lists the size of each file.

## Make it your own

Fork it, remix it, improve it, break it. Make games, animations, films, experiments, or something completely different. Use it as a starting point and take it wherever you want. Have fun!

Bringing it to your own city? [PORTING.md](PORTING.md) maps out what's reusable, what reads replaceable data, and what's New York through and through.

Explore other cities and community remixes in [Slop Cities](https://github.com/zz85/slop-cities).

## License and data

The project code is available under the [MIT License](LICENSE).

Geographic data: NYC Open Data (including [building footprints and heights](https://data.cityofnewyork.us/City-Government/BUILDING/5zhs-2jue) and [tree locations](https://data.cityofnewyork.us/Environment/Forestry-Tree-Points/hn5i-inap)), [MTA subway entrances](https://data.ny.gov/Transportation/MTA-Subway-Entrances-and-Exits-2024/i9wp-a4ja), and © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL), partly through [Overture Maps](https://overturemaps.org). Central Park's terrain is from the [USGS 3D Elevation Program](https://www.usgs.gov/3d-elevation-program)'s 1 m lidar (public domain). Pedestrians: [Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox) avatars and animations ([MIT](js/people-LICENSE.txt)). Third-party data and dependencies retain their respective licenses.
