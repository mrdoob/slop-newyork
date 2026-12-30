#!/usr/bin/env python3
"""Generate js/park-geodata.js and its gzip asset: Central Park's terrain, paths, bridges, rocks, trees and furniture.

pip install numpy scipy shapely pyarrow rasterio
python3 tools/build-park.py [--cache /tmp/park-data]

Sources, read straight from their public buckets (about 60 MB, kept in the cache folder):
  terrain   USGS 3DEP 1 m lidar elevation model, project NY_CMPG_2013 (public domain)
  the rest  Overture Maps, which carries OpenStreetMap's tags (© OpenStreetMap contributors, ODbL)

The streets around the park are flat in the simulation, so the terrain is stored as its height over the streets: a
smooth surface through the elevation of the park's edge, level across each lake, is subtracted from the survey.
"""

import argparse
import gzip
import hashlib
import json
import math
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import struct
import subprocess

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.fs as pafs
import pyarrow.parquet as pq
import rasterio
from rasterio.features import rasterize
from rasterio.transform import Affine
from rasterio.warp import transform as warp
from rasterio.windows import Window
from scipy import ndimage
from scipy.spatial import Delaunay
import shapely
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import substring, unary_union

ROOT = Path(__file__).resolve().parent.parent
RELEASE = 'overturemaps-us-west-2/release/2026-12-16.0/'
THEMES = {
    'land': 'theme=base/type=land', 'land_use': 'theme=base/type=land_use', 'water': 'theme=base/type=water',
    'infrastructure': 'theme=base/type=infrastructure', 'segment': 'theme=transportation/type=segment'
}
BBOX = (-73.985, 40.762, -73.945, 40.803)
DEM = ('https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/NY_CMPG_2013/TIFF/'
       'USGS_one_meter_x58y452_NY_CMPG_2013.tif')
CELL = 2.0  # metres between the terrain's samples
X0, Z0, NX, NZ = -852.0, -5500.0, 435, 2055
TOLERANCE = 0.35  # metres the triangles may be off the survey
EDGE_Y = 0.22  # the sidewalk's top

parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
parser.add_argument('--cache', type=Path, default=Path('/tmp/park-data'))
CACHE = parser.parse_args().cache
CACHE.mkdir(parents=True, exist_ok=True)


# ---- Frame & sources ------------------------------------------------------------------------------------------------
def load_frame():
    script = """
console.log = () => {};
const { toWorld } = await import('./tools/geo-base.mjs');
const { GEO } = await import('./js/nyc-geodata.js');
const lon = -73.965, lat = 40.782;
process.stdout.write(JSON.stringify({ lon, lat, o: toWorld(lon, lat), e: toWorld(lon + 0.01, lat), n: toWorld(lon, lat + 0.01),
  park: GEO.centralPark }));
"""
    return json.loads(subprocess.check_output(['node', '--no-warnings', '--input-type=module', '-e', script], cwd=ROOT))


FRAME = load_frame()
OX, OZ = FRAME['o']
EX, EZ = (FRAME['e'][0] - OX) * 100, (FRAME['e'][1] - OZ) * 100
UX, UZ = (FRAME['n'][0] - OX) * 100, (FRAME['n'][1] - OZ) * 100


def to_world(g):
    def f(p):
        lon, lat = p[:, 0] - FRAME['lon'], p[:, 1] - FRAME['lat']
        return np.column_stack([OX + lon * EX + lat * UX, OZ + lon * EZ + lat * UZ])
    return shapely.transform(g, f)


def ring_polygon(flat):
    return Polygon(list(zip(flat[::2], flat[1::2])))


PARK = ring_polygon(FRAME['park']['outline'])


def fetch(name):
    path = CACHE / f'{name}.parquet'
    if not path.exists():
        s3 = pafs.S3FileSystem(anonymous=True, region='us-west-2', proxy_options=os.environ.get('HTTPS_PROXY'))
        west, south, east, north = BBOX

        def read(p):
            f = pq.ParquetFile(s3.open_input_file(p))
            md, out = f.metadata, []
            names = [md.schema.column(i).path for i in range(md.num_columns)]
            index = {k: names.index('bbox.' + k) for k in ('xmin', 'xmax', 'ymin', 'ymax')}
            for g in range(md.num_row_groups):
                st = {k: md.row_group(g).column(i).statistics for k, i in index.items()}
                if (st['xmin'].min > east or st['xmax'].max < west or st['ymin'].min > north or st['ymax'].max < south):
                    continue
                t = f.read_row_group(g)
                b = t['bbox'].combine_chunks()
                field = lambda k: pc.struct_field(b, k)
                t = t.filter(pc.and_(pc.and_(pc.less(field('xmin'), east), pc.greater(field('xmax'), west)),
                                     pc.and_(pc.less(field('ymin'), north), pc.greater(field('ymax'), south))))
                if t.num_rows:
                    out.append(t)
            return out
        files = [x.path for x in s3.get_file_info(pafs.FileSelector(RELEASE + THEMES[name]))]
        with ThreadPoolExecutor(12) as pool:
            tables = [t for ts in pool.map(read, files) for t in ts]
        pq.write_table(pa.concat_tables(tables, promote_options='permissive'), path)
    rows = []
    for r in pq.read_table(path).to_pylist():
        r['g'] = to_world(shapely.from_wkb(r['geometry']))
        if r['g'].intersects(PARK):
            r['name'] = (r.get('names') or {}).get('primary') or ''
            r['tags'] = dict(r.get('source_tags') or [])
            rows.append(r)
    return rows


def fetch_elevation():
    path = CACHE / 'elevation.npy'
    if path.exists():
        return np.load(path)
    x, z = np.meshgrid(X0 + CELL * np.arange(NX), Z0 + CELL * np.arange(NZ))
    dx, dz, det = x - OX, z - OZ, EX * UZ - UX * EZ
    lon, lat = FRAME['lon'] + (dx * UZ - UX * dz) / det, FRAME['lat'] + (EX * dz - EZ * dx) / det
    ca = os.environ.get('SSL_CERT_FILE')
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR', **({'CURL_CA_BUNDLE': ca} if ca else {})):
        with rasterio.open('/vsicurl/' + DEM) as d:
            e, n = (np.array(v) for v in warp('EPSG:4326', d.crs, lon.ravel(), lat.ravel()))
            c, r = (e - d.transform.c) / d.transform.a - 0.5, (n - d.transform.f) / d.transform.e - 0.5
            c0, r0 = int(c.min()) - 1, int(r.min()) - 1
            data = d.read(1, window=Window(c0, r0, int(c.max()) - c0 + 3, int(r.max()) - r0 + 3)).astype(float)
    h = ndimage.map_coordinates(data, [r - r0, c - c0], order=1).reshape(NZ, NX)
    np.save(path, h)
    return h


LAND, LAND_USE, WATER, INFRA, SEGMENTS = (fetch(n) for n in ('land', 'land_use', 'water', 'infrastructure', 'segment'))
SEGMENTS = [s for s in SEGMENTS if s['subtype'] == 'road' and s['g'].geom_type == 'LineString']
TRANSFORM = Affine(CELL, 0, X0 - CELL / 2, 0, CELL, Z0 - CELL / 2)


def cover(geoms):
    geoms = [g for g in geoms if not g.is_empty]
    if not geoms:
        return np.zeros((NZ, NX), bool)
    return rasterize([(g, 1) for g in geoms], out_shape=(NZ, NX), transform=TRANSFORM, dtype='uint8').astype(bool)


def sampler(grid):
    def f(x, z):
        return ndimage.map_coordinates(grid, [np.atleast_1d((np.asarray(z) - Z0) / CELL), np.atleast_1d((np.asarray(x) - X0) / CELL)],
                                       order=1, mode='nearest')
    return f


# ---- Terrain over the streets ---------------------------------------------------------------------------------------
survey = fetch_elevation()
inside = cover([PARK])
lakes = [(w['name'], ring_polygon(w['ring'])) for w in FRAME['park']['water']]
ponds = [('', w['g']) for w in WATER if w['class'] in ('pond', 'water') and w['g'].geom_type == 'Polygon'
         and not any(w['g'].intersection(p).area > 0.3 * w['g'].area for _, p in lakes)
         and 'Fountain' not in w['name'] and w['g'].area > 100]


def street_level():
    """Elevation of the streets carried across the park: harmonic, equal to the survey along the edge, level on lakes"""
    smooth = ndimage.gaussian_filter(survey, 3)
    i = ndimage.distance_transform_edt(inside, return_distances=False, return_indices=True)
    edge = smooth[i[0], i[1]]
    masks = [cover([p]) for _, p in lakes]
    f = None
    for step, rounds in ((16, 3000), (8, 800), (4, 300), (2, 120), (1, 40)):
        inner, border = inside[::step, ::step], edge[::step, ::step]
        level = [m[::step, ::step] for m in masks]
        if f is None:
            f = border.copy()
        else:
            f = np.where(inner, ndimage.zoom(f, (inner.shape[0] / f.shape[0], inner.shape[1] / f.shape[1]), order=1), border)
        for _ in range(rounds):
            mean = (np.roll(f, 1, 0) + np.roll(f, -1, 0) + np.roll(f, 1, 1) + np.roll(f, -1, 1)) / 4
            f = np.where(inner, mean, f)
            for m in level:
                if m.any():
                    f[m] = f[m].mean()
    return np.where(inside, f, smooth)


relief = ndimage.gaussian_filter(survey - street_level() + EDGE_Y, 0.6)
natural = sampler(relief)

water = []
bed = relief.copy()
for name, p in lakes + ponds:
    p = p if isinstance(p, Polygon) else max(p.geoms, key=lambda g: g.area)
    level = float(np.median(relief[cover([p])])) if cover([p]).any() else float(natural(p.centroid.x, p.centroid.y)[0])
    hard = name in ('Jacqueline Kennedy Onassis Reservoir', 'Conservatory Water')
    water.append({'name': name, 'level': level + 0.05, 'g': (p if hard else p.buffer(1.5)).simplify(0.4)})
    bed = np.where(cover([p.buffer(-1.0)]), level - 0.9, bed)

# ---- Ways: [kind, width], bridges & the passages under them ----------------------------------------------------------
ROAD, PATH, DIRT, STEPS, PAVED = 0, 1, 2, 3, 4
woods = unary_union([r['g'] for r in LAND if r['class'] == 'wood'])


def way_of(s):
    k, wooded = s['class'], woods.contains(s['g'].centroid)
    named = s['name']
    surface = (s['road_surface'] or [{}])[0].get('value')
    if k == 'secondary':
        return ROAD, 10.0
    if 'Drive' in named and k in ('pedestrian', 'unclassified', 'service') or 'Loop' in named and k == 'pedestrian':
        return ROAD, 9.0
    if k in ('service', 'unclassified', 'residential'):
        return ROAD, 5.0
    if k == 'bridleway' or k == 'track':
        return DIRT, 5.0
    if k == 'steps':
        return STEPS, 3.0
    if k == 'path' or surface in ('dirt', 'unpaved', 'gravel'):
        return DIRT, 1.8 if k == 'path' else 2.6
    if k in ('footway', 'pedestrian', 'cycleway'):
        return PATH, 2.6 if wooded else (2.2 if s['subclass'] == 'sidewalk' else 3.6)
    return None


def spans(s, *flags):
    length = s['g'].length
    out = []
    for f in s['road_flags'] or []:
        if any(k in f['values'] for k in flags):
            a, b = f['between'] or (0, 1)
            out.append((a * length, b * length))
    return out


ways = []
for s in SEGMENTS:
    w = way_of(s)
    if w and s['subclass'] != 'crosswalk' and s['g'].intersection(PARK.buffer(-1)).length > 1:
        ways.append({'kind': w[0], 'w': w[1], 'g': s['g'], 'name': s['name'], 'bridges': spans(s, 'is_bridge'),
                     'tunnels': spans(s, 'is_tunnel', 'is_covered')})
ARCHES = [r for r in INFRA if r['class'] in ('bridge', 'viaduct') and r['g'].geom_type == 'Polygon']
decks = []  # the upper ways' bridge spans
for w in ways:
    for a, b in w['bridges']:
        g = substring(w['g'], a, b)
        if g.length < 2:
            continue
        name = w['name']
        for arch in ARCHES:
            if arch['name'] and arch['g'].intersection(g).length > 0.5 * g.length:
                name = arch['name']
        ends = [float(natural(*g.coords[0])[0]), float(natural(*g.coords[-1])[0])]
        decks.append({'way': w, 'g': g, 'name': name, 'ends': ends, 'used': False})

# A passage: a stretch of a lower way under bridges, or its own tunnel. The transverses' sidewalks run beside them.
transverses = [w for w in ways if w['kind'] == ROAD and w['w'] == 10]
trench = unary_union([w['g'].buffer(8.5) for w in transverses])
passages = []
for low in ways:
    if low['kind'] != ROAD and low['g'].intersection(trench).length > 0.6 * low['g'].length:
        continue
    found = []
    for d in decks:
        if d['way'] is low or not d['g'].crosses(low['g']):
            continue
        x = low['g'].intersection(d['g'].buffer(d['way']['w'] / 2 + 0.8, cap_style='flat'))
        for part in getattr(x, 'geoms', [x]):
            if part.length > 0.5:
                s = sorted((low['g'].project(Point(part.coords[0])), low['g'].project(Point(part.coords[-1]))))
                found.append([s[0], s[1], [d]])
    for a, b in low['tunnels']:
        if b - a > 4:
            found.append([a, b, []])
    found.sort(key=lambda f: f[0])
    merged = []
    for f in found:
        if merged and f[0] < merged[-1][1] + 6:
            merged[-1][1] = max(merged[-1][1], f[1])
            merged[-1][2] += f[2]
        else:
            merged.append(f)
    for a, b, over in merged:
        length = low['g'].length
        line = low['g']
        # extend past the ends of a short way, into the ways that continue it, for the floor's slope
        floor = []
        for s, sign in ((a, -1), (b, 1)):
            best = min((float(natural(*line.interpolate(min(max(s + sign * t, 0), length)).coords[0])[0]) for t in (3, 6, 9)))
            floor.append(best)
        mid = float(natural(*line.interpolate((a + b) / 2).coords[0])[0])
        top = max([mid] + [sum(d['ends']) / 2 for d in over])
        # The survey has a way that ends inside the fill at the height of the fill: use the open end
        if abs(floor[0] - floor[1]) > 2.5:
            floor = [min(floor)] * 2
        if top - max(floor) < 2.3:
            continue
        g = substring(line, a, b)
        width = 11.5 if low['w'] == 10 else max(low['w'] + 0.4, 3.6)
        if any(p['g'].distance(g) < 0.5 and p['g'].intersection(g.buffer(2)).length > 0.5 * g.length for p in passages):
            continue
        for d in over:
            d['used'] = True
        passages.append({'g': g, 'w': width, 'floor': floor, 'over': over, 'kind': low['kind'], 'line': (line, a, b),
                         'name': next((d['name'] for d in over if d['name']), low['name'])})


def resample(g, step):
    n = max(1, round(g.length / step))
    return [g.interpolate(i / n, normalized=True).coords[0] for i in range(n + 1)]


ground = bed.copy()
# Bethesda Terrace, where the survey sees neither the arcade under 72nd Street nor its stairs: the arcade is as wide as its
# three middle bays, on the level of the lower terrace (js/park-landmarks.js builds the rest on these heights)
BETHESDA = {'at': (-379.5, -2434.2), 'up': (0.2236, 0.9747), 'floor': -6.65}
for p in passages:
    if p['name'] == 'Bethesda Arcade':
        p['floor'] = [BETHESDA['floor']] * 2
        p['w'] = 10

for p in passages:
    g, half = p['g'], p['w'] / 2
    (x0, z0), (x1, z1) = g.coords[0], g.coords[-1]
    line, a, b = p['line']
    # Carve the way's floor through the fill, its sides hidden behind the passage's walls
    reach = substring(line, max(0, a - 4), min(line.length, b + 4))
    zone = cover([reach.buffer(half + 1.6, cap_style='flat')])
    rows, cols = np.nonzero(zone)
    pts = shapely.points(X0 + CELL * cols, Z0 + CELL * rows)
    t = np.clip(shapely.line_locate_point(g, pts) / max(g.length, 0.1), 0, 1)
    ground[rows, cols] = np.minimum(ground[rows, cols], p['floor'][0] + (p['floor'][1] - p['floor'][0]) * t)
    # The roof: the fill over it, or the deck where the survey left the bridge out
    roof = []
    for i, (x, z) in enumerate(resample(g, 2.5)):
        q = g.interpolate(min(1, (i + 0.5) / max(1, round(g.length / 2.5))), normalized=True)
        s = g.project(Point(x, z))
        c0, c1 = g.interpolate(max(0, s - 1)).coords[0], g.interpolate(min(g.length, s + 1)).coords[0]
        l = math.hypot(c1[0] - c0[0], c1[1] - c0[1]) or 1
        nx, nz = -(c1[1] - c0[1]) / l, (c1[0] - c0[0]) / l
        t = s / g.length
        least = p['floor'][0] + (p['floor'][1] - p['floor'][0]) * t + 2.3
        span = [sum(d['ends']) / 2 for d in p['over']]
        heights = []
        for side in (-1, -0.5, 0, 0.5, 1):
            o = side * (half + 4.5)
            h = float(natural(x + nx * o, z + nz * o)[0])
            if h < least:
                h = max(span) if span else least + 0.8
            heights.append(h)
        m = np.median(heights)
        heights = [max(h, m - 1.2) if h < m - 1.2 else h for h in heights]
        if p['w'] > 8:  # room for buses
            heights[1:4] = [max(h, least + 1.8) for h in heights[1:4]]
        roof.append([x, z, nx, nz, p['floor'][0] + (p['floor'][1] - p['floor'][0]) * t] + heights)
    # Level the roof at the portals, where the survey's fill already falls away
    if len(roof) > 3:
        for k in range(5, 10):
            roof[0][k] = max(roof[0][k], roof[1][k])
            roof[-1][k] = max(roof[-1][k], roof[-2][k])
    p['roof'] = roof
    # Under the roof's margins the terrain keeps clear of it
    ring = cover([substring(line, a, b).buffer(half + 3.6, cap_style='flat')]) & ~zone
    ground[ring] -= 0.7
(fx, fz), (ux, uz) = BETHESDA['at'], BETHESDA['up']
gx, gz = np.meshgrid(X0 + CELL * np.arange(NX) - fx, Z0 + CELL * np.arange(NZ) - fz)
back, across = gx * ux + gz * uz, np.abs(gx * uz - gz * ux)
front = (across < 10.9) & (back > 34) & (back < 53.5)
ground[front] = np.minimum(ground[front], BETHESDA['floor'] - 0.02 * (53 - back[front]))
stair = (across >= 10.9) & (across < 24) & (back > 39) & (back < 58.5)
exact = (across < 25) & (back > 34) & (back < 60)
# The Metropolitan Museum's stairs on Fifth Avenue are a model too: level their place
met_x, met_z = np.meshgrid(X0 + CELL * np.arange(ground.shape[1]), Z0 + CELL * np.arange(ground.shape[0]))
met = (met_x > -34) & (met_x < -13) & (np.abs(met_z + 3235) < 27)
ground[met] = np.minimum(ground[met], 0.3)
ramp = (across < 5) & (back > 79) & (back < 104)  # the stairs from the Mall down into the arcade
ground[ramp] = np.interp(back[ramp], [82, 103], [BETHESDA['floor'], -0.9])
exact |= ramp | met
ground[stair] = np.interp(back[stair], [39, 39.6, 47.6, 51.2, 58.5], [-6.9, -6.65, -3.45, -3.45, -0.75])
terrace = Polygon([(fx + ux * b + uz * a, fz + uz * b - ux * a) for a, b in ((-23, 34), (23, 34), (23, 59), (10, 59), (10, 81), (4, 81), (4, 104), (-4, 104), (-4, 81), (-10, 81), (-10, 59), (-23, 59))])
passage_zones = [p['g'].buffer(p['w'] / 2 + 4.5, cap_style='flat') for p in passages]
covered = unary_union([p['g'].buffer(p['w'] / 2 + 1.0, cap_style='flat') for p in passages])

# ---- Triangles ------------------------------------------------------------------------------------------------------
def triangulate():
    gx, gz = np.meshgrid(X0 + CELL * np.arange(NX), Z0 + CELL * np.arange(NZ))
    ok = shapely.contains_xy(PARK.buffer(-1.5), gx, gz)
    points, heights = np.column_stack([gx[ok], gz[ok]]), ground[ok]
    ring = PARK.exterior
    border = [ring.interpolate(d).coords[0] for d in np.arange(0, ring.length, 10)] + list(ring.coords)[:-1]
    border = np.unique(np.round(border, 1), axis=0)
    keep = (((points[:, 0] - X0) % 32 == 0) & ((points[:, 1] - Z0) % 32 == 0))
    # Every point of Bethesda Terrace, whose stairs lie on the ground
    keep |= exact[ok]
    for _ in range(40):
        xz = np.vstack([border, points[keep]])
        h = np.concatenate([np.full(len(border), EDGE_Y), heights[keep]])
        mesh = Delaunay(xz)
        t = mesh.find_simplex(points)
        tr = mesh.transform[t]
        b = np.einsum('ijk,ik->ij', tr[:, :2], points - tr[:, 2])
        b = np.column_stack([b, 1 - b.sum(1)])
        error = np.where(t >= 0, np.abs((h[mesh.simplices[t]] * b).sum(1) - heights), 0)
        if error.max() <= TOLERANCE:
            break
        order = np.lexsort((-error, t))
        first = np.r_[True, np.diff(t[order]) != 0]
        worst = order[first]
        keep[worst[error[worst] > TOLERANCE]] = True
    tri = mesh.simplices
    c = xz[tri].mean(1)
    tri = tri[shapely.contains_xy(PARK, c[:, 0], c[:, 1])]
    # Counter-clockwise seen from above (+y): in x, z that is clockwise
    a, b, d = xz[tri[:, 0]], xz[tri[:, 1]], xz[tri[:, 2]]
    flip = ((b - a)[:, 0] * (d - a)[:, 1] - (b - a)[:, 1] * (d - a)[:, 0]) > 0
    tri[flip] = tri[flip][:, ::-1]
    # Neighbouring triangles & vertices one after the other: smaller deltas
    cell = lambda p: (np.floor(p[:, 1] / 48).astype(int) * 4096 + np.floor(p[:, 0] / 48).astype(int))
    tri = tri[np.argsort(cell(xz[tri].mean(1)), kind='stable')]
    new = np.full(len(xz), -1)
    used = []
    for i in tri.ravel():
        if new[i] < 0:
            new[i] = len(used)
            used.append(i)
    return xz[used], h[used], new[tri]


xz, height, triangles = triangulate()

# ---- What the ground is made of, trees & furniture --------------------------------------------------------------------
q = lambda v: round(v * 10)


def flat(coords):
    out, px, pz = [], 0, 0
    for c in coords:
        x, z = q(c[0]), q(c[1])
        out += [x - px, z - pz]
        px, pz = x, z
    return out


def rings(geoms, eps=0.4, least=8):
    out = []
    for g in geoms:
        g = g.intersection(PARK)
        for p in getattr(g, 'geoms', [g]):
            if p.geom_type == 'Polygon' and p.area >= least:
                out.append(flat(p.simplify(eps).exterior.coords[:-1]))
    return out


of = lambda rows, *kinds: [r['g'] for r in rows if r['class'] in kinds]
courts = [r for r in LAND_USE if r['class'] == 'pitch' and r['tags'].get('sport', '') not in
          ('baseball', 'softball', 'soccer', 'football', 'cricket', '') and r['g'].area < 1500]
rink = next(e for e in json.loads((ROOT / 'tools/data/osm_centralpark.json').read_text())['elements']
            if e.get('tags', {}).get('name') == 'Wollman Rink')
rink = to_world(Polygon([(p['lon'], p['lat']) for p in rink['geometry']]))
points = lambda rows: [r['g'] if r['g'].geom_type == 'Point' else r['g'].centroid for r in rows]

lines = []
for w in ways:
    # A bridge's own way is drawn on its deck
    g = w['g'].intersection(PARK.buffer(0.5))
    for d in decks:
        if d['way'] is w:
            g = g.difference(d['g'].buffer(0.3, cap_style='flat')) if not d['used'] else g
    upper = [z for z, p in zip(passage_zones, passages) if p['line'][0] is not w['g'] and w['g'].crosses(p['g'])]
    if upper and not (w['kind'] != ROAD and w['g'].intersection(trench).length > 0.6 * w['g'].length):
        g = g.difference(unary_union(upper))
    for part in getattr(g, 'geoms', [g]):
        if part.geom_type == 'LineString' and part.length > 0.5:
            lines.append([w['kind'], q(w['w'])] + flat(part.simplify(0.15).coords))

over = []  # the ways across each passage's roof
for p, zone in zip(passages, passage_zones):
    out = []
    for w in ways:
        if w['g'] is p['line'][0] or not w['g'].crosses(p['g']) or w['g'].intersection(trench).length > 0.6 * w['g'].length and w['kind'] != ROAD:
            continue
        g = w['g'].intersection(zone)
        for part in getattr(g, 'geoms', [g]):
            if part.geom_type == 'LineString' and part.length > 1:
                out.append([w['kind'], q(w['w'])] + flat(part.simplify(0.15).coords))
    over.append(out)

flights = []
for w in ways:
    if w['kind'] == STEPS:
        g = w['g']
        if g.length > 1.5 and PARK.contains(g):
            flights.append(flat(g.simplify(0.2).coords))

GENUS = {'Ulmus': 2, 'Gleditsia': 1, 'Platanus': 0}
trees = [r for r in LAND if r['class'] == 'tree' and r['g'].geom_type == 'Point' and PARK.buffer(-2).contains(r['g'])]
data = {
    'water': [[w['name'], round(w['level'], 2), flat(w['g'].exterior.coords[:-1])] for w in water],
    'streams': [flat(r['g'].simplify(0.4).coords) for r in WATER if r['class'] == 'stream' and r['g'].geom_type == 'LineString'],
    'ways': lines,
    'steps': flights,
    'rock': rings(of(LAND, 'bare_rock', 'rock')),
    'sand': rings(of(LAND, 'sand')),
    'wood': rings(of(LAND, 'wood'), 1.0),
    'shrubs': rings(of(LAND, 'shrubbery', 'scrub')),
    'meadow': rings(of(LAND_USE, 'grass', 'meadow') + of(LAND, 'grassland')
                    + [r['g'] for r in LAND_USE if r['class'] == 'pitch' and r not in courts], 0.6),
    'plaza': rings(of(LAND_USE, 'pedestrian') + [rink, terrace]),
    'play': rings(of(LAND_USE, 'playground')),
    'court': rings([r['g'] for r in courts]),
    'flowers': rings(of(LAND_USE, 'flowerbed')),
    'passages': [{'name': p['name'], 'kind': p['kind'], 'w': q(p['w']), 'over': o,
                  'rows': [[round(v, 3 if 1 < i < 4 else 2) for i, v in enumerate(r)] for r in p['roof']]}
                 for p, o in zip(passages, over)],
    'decks': [{'name': d['name'], 'kind': d['way']['kind'], 'w': q(d['way']['w']), 'ends': [round(e, 2) for e in d['ends']],
               'pts': flat(d['g'].simplify(0.2).coords)} for d in decks if not d['used']],
    'trees': [v for r in trees for v in (q(r['g'].x), q(r['g'].y), 3 if r['tags'].get('leaf_type') == 'needleleaved'
                                          else GENUS.get(r['tags'].get('genus'), -1))],
    'benches': [v for p in points([r for r in INFRA if r['class'] == 'bench']) if PARK.contains(p) for v in (q(p.x), q(p.y))],
    'lamps': [v for p in points([r for r in INFRA if r['class'] == 'street_lamp']) if PARK.contains(p) for v in (q(p.x), q(p.y))],
    'fountains': [[r['name'], q(p.x), q(p.y)] for r in INFRA if r['class'] == 'fountain' for p in points([r]) if PARK.contains(p)],
    'statues': [[r['name'], q(p.x), q(p.y)] for r in INFRA if r['class'] == 'artwork' and r['name']
                for p in points([r]) if PARK.contains(p)]
}

text = json.dumps(data, separators=(',', ':'), ensure_ascii=False).encode()
vertices = np.column_stack([np.round(xz[:, 0] * 10), np.round(xz[:, 1] * 10), np.round(height * 50)]).astype('<i4')
deltas = np.diff(vertices, axis=0, prepend=0).astype('<i4')
index = triangles.ravel().astype('<i4')
high = np.maximum.accumulate(np.r_[-1, index])[:-1]
code = (high + 1 - index).astype('<i4')  # 0: the next new vertex
split = lambda a: a.astype('<i4').view('u1').reshape(-1, 4).T.tobytes()  # byte planes compress far better
binary = (struct.pack('<4I', 0x314B5250, len(text), len(vertices), len(triangles)) + text
          + b''.join(split(deltas[:, i].copy()) for i in range(3)) + split(code))
asset = gzip.compress(binary, 9, mtime=0)
(ROOT / 'js/park-geodata.bin.gz').write_bytes(asset)
print(len(vertices), 'vertices', len(triangles), 'triangles', len(asset) // 1024, 'KB; text', len(text) // 1024, 'KB')
print(len(lines), 'ways', len(passages), 'passages', len(data['decks']), 'decks', len(trees), 'trees')
for p in passages:
    print('passage', p['name'], [round(v) for v in p['g'].centroid.coords[0]], 'len', round(p['g'].length, 1), 'w', p['w'],
          'floor', np.round(p['floor'], 1), 'roof', np.round(p['roof'][len(p['roof']) // 2][5:], 1))
for d in data['decks']:
    print('deck', d['name'], d['pts'][0] / 10, d['pts'][1] / 10, d['ends'])
