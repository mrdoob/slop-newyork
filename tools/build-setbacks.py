"""Build the optional NYC survey layer from OTI footprints and Manhattan CityGML.

See PORTING.md for source URLs, units, dependencies and the exact query.
"""
import argparse
import hashlib
from importlib import import_module
import json
from pathlib import Path
import subprocess
from zipfile import ZipFile

from lxml import etree
import numpy as np
from pyproj import Transformer
import shapely as geo
from shapely.affinity import translate
from shapely.geometry import Polygon

from pack import write_data

footprints = import_module('build-buildings')
ROOT = Path(__file__).resolve().parents[1]
FOOT = 1200 / 3937
to_lonlat = Transformer.from_crs(2263, 4269, always_xy=True).transform


def digest(path):
    with path.open('rb') as src:
        return hashlib.file_digest(src, 'sha256').hexdigest()


def candidates(path, project):
    # Match the shipping geometry, including ring order, height and holes.
    # Never guess which lot to replace when a later export changed its outline.
    script = """
import './tools/local-fetch.mjs';
import { REAL_BUILDINGS } from './js/building-geodata.js';
import { signature } from './js/setbacks.js';
const grid = ring => ring.map(({x,z}) => [2*x, 2*z]);
console.log(JSON.stringify([signature(REAL_BUILDINGS), REAL_BUILDINGS.map(b => [b.height,
  b.polygons.map(p => [grid(p.outer), ...p.holes.map(grid)])])]));
"""
    version, buildings = json.loads(subprocess.check_output(
        ['node', '--input-type=module', '-e', script], cwd=ROOT))
    lots = {json.dumps(b): i for i, b in enumerate(buildings)}
    result = {}
    for feature in json.loads(path.read_bytes())['features']:
        row = feature['properties']
        key = (row['bin'], row['doitt_id'])
        height = round(float(row.get('height_roof') or 0) * .3048)
        if (height < 18 or key[0] == '1000000' or int(row.get('construction_year') or 0) > 2014
                or row.get('ground_elevation') is None):
            continue
        outline = geo.transform(geo.geometry.shape(feature['geometry']), project, interleaved=False)
        if not outline.is_valid or len(outline.geoms) != 1:
            continue
        parts = footprints.quantize(outline.simplify(.5))
        i = lots.get(json.dumps([height, parts]))
        if i is not None and len(parts) == 1:
            base = Polygon(np.array(parts[0][0]) / 2, [np.array(r) / 2 for r in parts[0][1:]])
            result[key] = (i, base, height, float(row['ground_elevation']) * FOOT)
    return version, result


def planes(building, kind, project):
    for surface in building.iter('{*}' + kind + 'Surface'):
        for polygon in surface.iter('{*}Polygon'):
            rings = []
            for points in polygon.iter('{*}posList'):
                east, north, up = np.fromstring(points.text, sep=' ').reshape(-1, 3).T
                rings.append(np.stack(project(*to_lonlat(east, north)), axis=1))
                if kind == 'Roof' and np.ptp(up) * FOOT > .35:
                    yield None
                    return  # Keep pitched roofs out of the flat-plate model.
            if rings:
                shape = Polygon(rings[0], rings[1:])
                if not shape.is_valid or shape.area < .1:
                    yield None
                    return
                yield shape, np.median(up) * FOOT


def steps(b, project, base, height, grade):
    roof = list(planes(b, 'Roof', project))
    ground = list(planes(b, 'Ground', project))
    if len(roof) < 2 or not ground or None in roof or None in ground:
        return
    floor = geo.union_all([p for p, _ in ground])
    if abs(min(y for _, y in ground) - grade) > 6:
        return
    dx, dz = np.subtract(base.centroid.coords[0], floor.centroid.coords[0])
    if np.hypot(dx, dz) > 1.8:
        return
    floor = translate(floor, dx, dz)
    if base.intersection(floor).area < .93 * base.union(floor).area:
        return
    # A roof with overlapping faces can have an unencoded light well.
    # Reject that ambiguity instead of filling the opening.
    plan = geo.union_all([p for p, _ in roof])
    if (sum(p.area for p, _ in roof) > plan.area + 1
            or base.intersection(translate(plan, dx, dz)).area < .92 * base.area):
        return
    if abs(max(y for _, y in roof) - grade - height) > 4:
        return

    # Cluster coplanar patches. Anchor the summit to today's height and lower
    # each terrace by its *measured difference* from that summit.
    levels = []
    summit = max(y for _, y in roof)
    for shape, y in sorted(roof, key=lambda pair: -pair[1]):
        if not levels or levels[-1][0] - y >= 2.5:
            levels.append((y, []))
        levels[-1][1].append(translate(shape, dx, dz))
    if not 2 <= len(levels) <= 8:
        return
    bottom = round(height + levels[-1][0] - summit)
    if bottom < 7:
        return
    tiers = [bottom]
    support = base
    for j in reversed(range(len(levels) - 1)):
        outline = geo.union_all([p for _, pieces in levels[:j + 1] for p in pieces])
        clipped = geo.set_precision(outline.simplify(.6), .5).intersection(support)
        parts = [p for p in footprints.polygon_parts(clipped) if p.area >= 12]
        if not parts or len(parts) > 4:
            return
        plate = geo.union_all(parts)
        # Grid snapping can cross a diagonal edge. Bound the overhang, and
        # require that each new storey is measurably smaller than its support.
        if not support.buffer(.4).covers(plate) or support.area - plate.area < 10:
            return
        if len(tiers) == 1 and support.area - plate.area < .08 * base.area:
            return
        tiers.append([round(height + levels[j][0] - summit), footprints.quantize(plate)])
        support = plate
    return tiers


def encode(i, previous, base, tiers):
    # Integer offsets in half metres. The first footprint already ships.
    x0, z0 = (round(v * 2) for v in base.exterior.coords[0])
    def offsets(ring):
        x, z = x0, z0
        out = []
        for u, v in ring:
            out.extend([u - x, v - z])
            x, z = u, v
        return out
    return [i - previous, tiers[0], [[y, [[offsets(r) for r in p] for p in parts]]
                                    for y, parts in tiers[1:]]]


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('footprints', type=Path)
    args.add_argument('archive', type=Path)
    args.add_argument('--output', type=Path, default=ROOT / 'js/setbacks.js')
    a = args.parse_args()
    project, _ = footprints.load_frame()
    version, lookup = candidates(a.footprints, project)
    records, seen = {}, set()
    with ZipFile(a.archive) as archive:
        for area in (12, 13):
            with archive.open(f'DA_WISE_GMLs/DA{area}_3D_Buildings_Merged.gml') as src:
                for _, node in etree.iterparse(src, tag='{*}Building', no_network=True, resolve_entities=False):
                    attrs = {s.get('name'): s[0].text for s in node.findall('{*}stringAttribute')}
                    key = attrs.get('BIN'), attrs.get('DOITT_ID')
                    if key in lookup:
                        i, base, height, grade = lookup[key]
                        if i in seen:
                            records.pop(i, None)
                        else:
                            seen.add(i)
                            tiers = steps(node, project, base, height, grade)
                            if tiers:
                                records[i] = (base, tiers)
                    parent = node.getparent()
                    parent.clear()
                    while parent.getprevious() is not None:
                        del parent.getparent()[0]
    if not records:
        raise ValueError('No matches. Check source dates, projection and footprint pack.')
    rows = []
    previous = -1
    for i in sorted(records):
        rows.append(encode(i, previous, *records[i]))
        previous = i
    size = write_data(a.output, 'json', [version, rows], [
        'NYC Open Data. Generated with tools/build-setbacks.py.',
        'OTI footprints SHA-256 ' + digest(a.footprints),
        'CityGML SHA-256 ' + digest(a.archive)])
    print(f'{len(rows)} profiles, {sum(len(r[2]) for r in rows)} extra levels, {size} bytes')


if __name__ == '__main__':
    main()
