#!/usr/bin/env python3
"""Generate js/tower-geodata.js and its gzip asset: the setbacks & crowns of Manhattan's tall buildings and landmarks.

pip install numpy shapely pyarrow
python3 tools/build-towers.py [--cache /tmp/tower-data]

The city's survey (js/building-geodata.js) has one outline and one height per building. OpenStreetMap has many of the tall
ones in parts, each with its own outline, foot, top and roof, read here through Overture Maps (© OpenStreetMap contributors,
ODbL). For every surveyed building that has them, the parts are cut into storeys-high slabs that don't overlap, each with
the building's outline at that level, and the roofs that are not flat.
"""

import argparse
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import shapely
from shapely.geometry import MultiPolygon, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union

from overture import RELEASE, ROOT, Frame, fetch, node

TALL = 100  # metres from which on every building is taken
CROWNED = 45  # and from which on those with a dome, a spire or a steep roof are
BBOX = (-74.022, 40.698, -73.925, 40.880)
SHAPES = ['skillion', 'pyramidal', 'hipped', 'gabled', 'round', 'dome', 'onion', 'mansard']
MATERIALS = ['', 'glass', 'brick', 'stone']

parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
parser.add_argument('--cache', type=Path, default=Path('/tmp/tower-data'))
CACHE = parser.parse_args().cache
CACHE.mkdir(parents=True, exist_ok=True)

SURVEY = node("""
import { readFile } from 'node:fs/promises';
globalThis.fetch = async (url) => new Response(await readFile(url));
const { REAL_BUILDINGS } = await import('./js/building-geodata.js');
const { GEO } = await import('./js/nyc-geodata.js');
const ring = (r) => r.map(({ x, z }) => [x, z]);
process.stdout.write(JSON.stringify({ sites: Object.values(GEO.landmarks).map(({ x, z }) => [x, z]),
  buildings: REAL_BUILDINGS.map((b) => [b.height, b.polygons.map((p) => [ring(p.outer), p.holes.map(ring)])]) }));
""")


def clean(g, tolerance=0.45):
    """One valid (multi)polygon without slivers"""
    g = g.buffer(0.2, join_style='mitre').buffer(-0.2, join_style='mitre').buffer(-0.2, join_style='mitre').buffer(0.2, join_style='mitre')
    g = g.simplify(tolerance).buffer(0)
    return [Polygon(p.exterior, [h for h in p.interiors if Polygon(h).area > 6]) for p in getattr(g, 'geoms', [g])
            if p.geom_type == 'Polygon' and p.area > 8]


frame = Frame(-73.98, 40.76)
parts = []
for r in fetch('buildings/type=building_part', BBOX, CACHE / 'building_part.parquet'):
    if r['height'] is None or r['is_underground']:
        continue
    g = frame.to_world(shapely.from_wkb(r['geometry']))
    if not g.is_valid:
        g = g.buffer(0)
    if g.geom_type == 'Polygon' and g.area > 0.5:
        parts.append({**r, 'g': g})
outlines = [shapely.make_valid(MultiPolygon([Polygon(o, h) for o, h in polys])) for _, polys in SURVEY['buildings']]
tree = shapely.STRtree(outlines)
of_building = defaultdict(list)
for p in parts:
    q = p['g'].representative_point()
    hits = [i for i in tree.query(q) if outlines[i].contains(q)]
    if hits:
        of_building[int(hits[0])].append(p)
special = {i for s in SURVEY['sites'] for i in tree.query(shapely.Point(s)).tolist() if outlines[i].buffer(1).contains(shapely.Point(s))}

decimetres = lambda v: round(v * 10)


def falls(bearing):
    """The game's angle, in degrees from x towards z, of a compass bearing"""
    b, east, north = math.radians(bearing), 1 / (111320 * math.cos(math.radians(frame.lat))), 1 / 110950
    x = math.sin(b) * east * frame.ex + math.cos(b) * north * frame.ux
    z = math.sin(b) * east * frame.ez + math.cos(b) * north * frame.uz
    return round(math.degrees(math.atan2(z, x)))


def ring(coords):
    out, x, z = [], 0, 0
    for cx, cz in list(coords)[:-1]:
        cx, cz = decimetres(cx), decimetres(cz)
        out += [cx - x, cz - z]
        x, z = cx, cz
    return out


towers, stats = [], Counter()
for i, own in sorted(of_building.items()):
    height, outline = SURVEY['buildings'][i][0], outlines[i]
    top = max(p['height'] for p in own)
    crowned = any(p['roof_shape'] in SHAPES[1:] and (p['roof_height'] or 0) > 3 for p in own)
    if not (i in special or top >= TALL or (crowned and top >= CROWNED)):
        continue
    # Mapped at a fraction of their height. (Much taller ones have been built since the survey.)
    if i not in special and top < 0.6 * height:
        stats['height'] += 1
        continue
    solids, crowns = [], []
    for p in own:
        foot, head = p['min_height'] or 0, p['height']
        rise = min(p['roof_height'] or 0, head - foot)
        shape = {'saltbox': 'gabled'}.get(p['roof_shape'], p['roof_shape'])
        if shape in SHAPES and rise > 0.8:
            for q in clean(p['g']) or ([p['g'].simplify(0.1)] if p['g'].area > 0.5 else []):
                crowns.append((q, head - rise, rise, shape, p))
            head -= rise
        if head - foot > 0.5:
            solids.append((foot, head, p['g']))
    # What the parts leave out of the surveyed outline stands as high as their lowest
    ground = unary_union([g for foot, _, g in solids if foot < 1] or [Polygon()])
    rest = outline.difference(ground.buffer(1.5)).buffer(-1).buffer(1)
    if rest.area > 0.6 * outline.area and i not in special:
        stats['uncovered'] += 1
        continue
    if rest.area > 40 and solids:
        solids.append((0, min(min(head for foot, head, _ in solids if foot < 1) if ground.area else 12, 25), rest))
        stats['completed'] += 1
    levels = sorted({round(v, 1) for foot, head, _ in solids for v in (foot, head)})
    slabs = []
    for lo, hi in zip(levels, levels[1:]):
        # Steps of less than two metres & small changes of the outline don't show
        g = unary_union([g for foot, head, g in solids if foot < (lo + hi) / 2 < head])
        if g.is_empty:
            continue
        if slabs and slabs[-1][1] == lo and (hi - lo < 2 or slabs[-1][2].symmetric_difference(g).area < 0.04 * g.area + 4):
            slabs[-1][1] = hi
        else:
            slabs.append([lo, hi, g])
    data = []
    for lo, hi, g in slabs:
        for q in clean(g):
            # It overhangs the street if little stands under it
            under = max((s[2].intersection(q).area for s in slabs if s[1] == lo), default=0) if lo > 1 else q.area
            data.append([decimetres(lo), decimetres(hi), int(under < 0.4 * q.area), ring(orient(q).exterior.coords),
                         *(ring(orient(q).interiors[k].coords) for k in range(len(q.interiors)))])
    roofs = []
    for q, foot, rise, shape, p in crowns:
        colour = p['roof_color'] or (p['facade_color'] if shape != 'skillion' else None)
        colour = int(colour[1:], 16) if colour and len(colour) == 7 and colour[0] == '#' else -1
        roofs.append([SHAPES.index(shape), decimetres(foot), decimetres(rise), falls(p['roof_direction'] or 0) if shape == 'skillion' else int(p['roof_orientation'] == 'across'),
                      colour, ring(orient(q).exterior.coords)])
    if len(data) + len(roofs) < 2:
        stats['plain'] += 1
        continue
    material = Counter()
    for p in own:
        material[{'stone': 'stone', 'concrete': 'stone', 'brick': 'brick', 'glass': 'glass', 'metal': 'glass'}.get(p['facade_material'], '')] += p['g'].area * p['height']
    q = outline.representative_point()
    towers.append([decimetres(q.x), decimetres(q.y), MATERIALS.index(material.most_common(1)[0][0]), data, roofs])

text = json.dumps(towers, separators=(',', ':')).encode()
asset = gzip.compress(text, 9, mtime=0)
(ROOT / 'js/tower-geodata.bin.gz').write_bytes(asset)
points = sum(len(r) // 2 for t in towers for s in t[3] for r in s[3:])
print(len(towers), 'buildings', sum(len(t[3]) for t in towers), 'slabs', points, 'points', sum(len(t[4]) for t in towers), 'crowns;', len(asset) // 1024, 'KB', dict(stats))
print('materials', Counter(MATERIALS[t[2]] for t in towers), 'crowns', Counter(SHAPES[r[0]] for t in towers for r in t[4]))
(ROOT / 'js/tower-geodata.js').write_text(f"""// The parts of Manhattan's tall buildings & landmarks, generated by tools/build-towers.py; do not edit.
// © OpenStreetMap contributors (ODbL), through Overture Maps {RELEASE}. SHA-256 {hashlib.sha256(text).hexdigest()}
const response = await fetch(new URL('./tower-geodata.bin.gz', import.meta.url));
if (!response.ok) throw new Error(`Tower data request failed: ${{response.status}}`);
// Servers that send .gz files as Content-Encoding: gzip hand over bytes the browser has already inflated
const body = new Uint8Array(await response.arrayBuffer());
const text = body[0] === 0x1f && body[1] === 0x8b ? await new Response(new Response(body).body.pipeThrough(new DecompressionStream('gzip'))).text()
  : new TextDecoder().decode(body);

const SHAPES = {json.dumps(SHAPES)};
const MATERIALS = {json.dumps(MATERIALS)};
function ring(flat) {{
  const out = [];
  for (let i = 0, x = 0, z = 0; i < flat.length; i += 2) out.push({{ x: (x += flat[i]) / 10, z: (z += flat[i + 1]) / 10 }});
  return out;
}}

/**
 * [{{ x, z, material, slabs, roofs }}]: x, z is a point in the building, slabs its outline from level to level
 * {{ from, to, overhang, polygon: {{ outer, holes }} }}, and roofs those that aren't flat {{ shape, from, rise, direction, across,
 * color, outer }}, a skillion roof falls towards `direction`, in degrees from x towards z
 */
export const TOWERS = JSON.parse(text).map(([x, z, material, slabs, roofs]) => ({{
  x: x / 10, z: z / 10, material: MATERIALS[material],
  slabs: slabs.map(([from, to, overhang, outer, ...holes]) => ({{ from: from / 10, to: to / 10, overhang: !!overhang,
    polygon: {{ outer: ring(outer), holes: holes.map(ring) }} }})),
  roofs: roofs.map(([shape, from, rise, turn, color, outer]) => ({{ shape: SHAPES[shape], from: from / 10, rise: rise / 10,
    direction: shape === 0 ? turn : 0, across: shape !== 0 && !!turn, color, outer: ring(outer) }}))
}}));
""".replace('["', "['").replace('"]', "']").replace('", "', "', '"))
