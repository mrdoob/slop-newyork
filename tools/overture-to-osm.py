#!/usr/bin/env python3
"""tools/overture-to-osm.py — fallback data source for tools/build-osm.mjs and tools/build-mumbai-geodata.mjs when the
Overpass API can't be reached: reads Overture Maps GeoParquet (itself built from OpenStreetMap) straight from its public
S3 bucket with HTTP range requests, keeps only the row groups whose bounding boxes touch the area, and writes an
Overpass-style JSON ("out geom") with OSM-like tags that both generators read unchanged via --input.

usage:
  python3 tools/overture-to-osm.py --bbox 18.905,72.805,18.955,72.845 --out /tmp/mumbai-osm.json [--release 2026-12-16.0]

Needs pyarrow and shapely (pip install pyarrow shapely). Honours HTTPS_PROXY; SSL_CERT_FILE sets the CA bundle.
Data © OpenStreetMap contributors (ODbL 1.0) and Overture Maps Foundation (see https://docs.overturemaps.org/attribution).
"""
import argparse, io, json, os, re, ssl, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import wkb
from shapely.ops import substring

BUCKET = 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com'
CTX = ssl.create_default_context(cafile=os.environ.get('SSL_CERT_FILE') or None)
OPENER = urllib.request.build_opener(urllib.request.HTTPSHandler(context=CTX), urllib.request.ProxyHandler())


def get(url, headers=None, tries=5):
    for k in range(tries):
        try:
            return OPENER.open(urllib.request.Request(url, headers=headers or {}), timeout=180).read()
        except Exception as e:  # noqa: BLE001 - transient S3 / proxy hiccups
            if k == tries - 1:
                raise
            time.sleep(2 * (k + 1))


class HttpFile(io.RawIOBase):
    """Seekable read-only file over HTTP range requests (enough for pyarrow.parquet)."""

    def __init__(self, url, size):
        self.url, self.size, self.pos = url, size, 0

    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos

    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos

    def read(self, n=-1):
        if n is None or n < 0:
            n = self.size - self.pos
        if n == 0 or self.pos >= self.size:
            return b''
        end = min(self.size, self.pos + n) - 1
        data = get(self.url, {'Range': f'bytes={self.pos}-{end}'})
        self.pos += len(data)
        return data

    def readinto(self, b):
        d = self.read(len(b))
        b[:len(d)] = d
        return len(d)


def latest_release():
    xml = get(f'{BUCKET}/?list-type=2&prefix=release/&delimiter=/').decode()
    return sorted(re.findall(r'<Prefix>release/([^/<]+)/</Prefix>', xml))[-1]


def list_files(release, theme, typ):
    out, token = [], None
    while True:
        url = f'{BUCKET}/?list-type=2&prefix=release/{release}/theme={theme}/type={typ}/'
        if token:
            url += '&continuation-token=' + urllib.request.quote(token)
        xml = get(url).decode()
        out += [(k, int(s)) for k, s in re.findall(r'<Key>([^<]+\.parquet)</Key>.*?<Size>(\d+)</Size>', xml)]
        m = re.search(r'<NextContinuationToken>([^<]+)</NextContinuationToken>', xml)
        if not m:
            return out
        token = m.group(1)


def read_area(release, theme, typ, bbox, columns):
    """Rows of theme/type whose bbox touches (south, west, north, east), as a list of dicts (geometry as shapely)."""
    s, w, n, e = bbox
    files = list_files(release, theme, typ)

    def scan(f):
        key, size = f
        pf = pq.ParquetFile(HttpFile(f'{BUCKET}/{key}', size))
        md = pf.metadata
        names = [md.row_group(0).column(i).path_in_schema for i in range(md.num_columns)]
        ix = {k: names.index(f'bbox.{k}') for k in ('xmin', 'xmax', 'ymin', 'ymax')}
        groups = []
        for g in range(md.num_row_groups):
            rg = md.row_group(g)
            st = {k: rg.column(i).statistics for k, i in ix.items()}
            if any(v is None or not v.has_min_max for v in st.values()):
                groups.append(g)
                continue
            if st['xmin'].min <= e and st['xmax'].max >= w and st['ymin'].min <= n and st['ymax'].max >= s:
                groups.append(g)
        if not groups:
            return []
        cols = [c for c in columns + ['bbox', 'geometry'] if c in pf.schema_arrow.names]
        rows = []
        for g in groups:
            t = pf.read_row_group(g, columns=cols)
            bb = t.column('bbox').to_pylist()
            keep = [i for i, b in enumerate(bb) if b['xmin'] <= e and b['xmax'] >= w and b['ymin'] <= n and b['ymax'] >= s]
            if keep:
                rows += t.take(pa.array(keep)).to_pylist()
        return rows

    rows = []
    with ThreadPoolExecutor(8) as ex:
        for r in ex.map(scan, files):
            rows += r
    for r in rows:
        r['geometry'] = wkb.loads(r['geometry'])
    print(f'[overture] {theme}/{typ}: {len(rows)} features from {len(files)} files', file=sys.stderr)
    return rows


# --- OSM-like tags from Overture properties ------------------------------------------------------------------------------
def name_of(r):
    names = r.get('names') or {}
    common = names.get('common') or {}
    if isinstance(common, list):
        common = dict(common)
    return common.get('en') or names.get('primary') or ''


def flags_cover_whole(rules, flag):
    for f in rules or []:
        if flag in (f.get('values') or []) and not f.get('between'):
            return True
    return False


def oneway_of(r):
    # Overture encodes one-way roads as access denied heading backward (or forward) for the whole segment
    for a in r.get('access_restrictions') or []:
        when = a.get('when') or {}
        if a.get('access_type') == 'denied' and not a.get('between') and not when.get('mode') and not when.get('using') and not when.get('during'):
            h = when.get('heading')
            if h == 'backward':
                return 'yes'
            if h == 'forward':
                return '-1'
    return None


def width_of(r):
    for wr in r.get('width_rules') or []:
        if not wr.get('between') and wr.get('value'):
            return wr['value']
    return None


def level_of(r):
    for lr in r.get('level_rules') or []:
        if not lr.get('between') and lr.get('value'):
            return lr['value']
    return 0


def geom_lines(g):
    if g.geom_type == 'LineString':
        return [list(g.coords)]
    if g.geom_type == 'MultiLineString':
        return [list(p.coords) for p in g.geoms]
    return []


def geom_rings(g):
    if g.geom_type == 'Polygon':
        return [list(g.exterior.coords)]
    if g.geom_type == 'MultiPolygon':
        return [list(p.exterior.coords) for p in g.geoms]
    return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--bbox', required=True, help='south,west,north,east')
    ap.add_argument('--out', required=True)
    ap.add_argument('--release', default=None)
    ap.add_argument('--coast-margin', default='0.04,0.03,0.03,0.13', help='extra degrees s,w,n,e for the coastline')
    ap.add_argument('--skip-buildings', action='store_true')
    a = ap.parse_args()
    bbox = [float(v) for v in a.bbox.split(',')]
    m = [float(v) for v in a.coast_margin.split(',')]
    wide = [bbox[0] - m[0], bbox[1] - m[1], bbox[2] + m[2], bbox[3] + m[3]]
    release = a.release or latest_release()
    print(f'[overture] release {release}', file=sys.stderr)
    els = []
    nid = [0]

    def new_id():
        nid[0] += 1
        return nid[0]

    def way(coords, tags):
        geom = [{'lat': y, 'lon': x} for x, y, *_ in coords]
        els.append({'type': 'way', 'id': new_id(), 'tags': tags, 'geometry': geom})

    # Streets, with their connectors as shared node ids so intersections split the ways like OSM's
    for r in read_area(release, 'transportation', 'segment', bbox,
                       ['id', 'names', 'subtype', 'class', 'subclass', 'connectors', 'road_flags', 'access_restrictions', 'width_rules', 'level_rules']):
        if r.get('subtype') != 'road':
            continue
        cls = r.get('class') or 'unclassified'
        hw = {'unknown': 'unclassified', 'pedestrian': 'pedestrian'}.get(cls, cls)
        if r.get('subclass') == 'link':
            hw += '_link'
        base = {'highway': hw}
        n = name_of(r)
        if n:
            base['name'] = n
        ow = oneway_of(r)
        if ow:
            base['oneway'] = ow
        wv = width_of(r)
        if wv:
            base['width'] = str(wv)
        g = r['geometry']
        if g.geom_type != 'LineString':
            continue
        # Linear rules (bridge / tunnel flags & levels over parts of the segment) split it into pieces that each carry
        # their own tags, like OSM's ways split at a bridge's abutments or a tunnel's portals. The pieces share node
        # ids at the cut points; Overture connectors keep their ids so intersections join up.
        flag_rules = r.get('road_flags') or []
        level_rules = r.get('level_rules') or []
        cuts = {0.0, 1.0}
        for rule in list(flag_rules) + list(level_rules):
            if rule.get('between'):
                cuts.update(min(1.0, max(0.0, float(v))) for v in rule['between'])
        conns = {}
        for c in r.get('connectors') or []:
            at = min(1.0, max(0.0, float(c.get('at') or 0)))
            conns[round(at, 9)] = c['connector_id']
            cuts.add(at)
        cuts = sorted(cuts)
        merged = []
        for c in cuts:
            if not merged or c - merged[-1] > 1e-7:
                merged.append(c)
        merged[-1] = 1.0

        def node_at(f):
            for at, cid in conns.items():
                if abs(at - f) < 2e-7:
                    return cid
            return f"{r['id']}@{f:.7f}"

        def active(rules, m, flag=None):
            for rule in rules:
                bt = rule.get('between')
                if bt and not (bt[0] - 1e-9 <= m <= bt[1] + 1e-9):
                    continue
                if flag is None:
                    return rule.get('value') or 0
                if flag in (rule.get('values') or []):
                    return True
            return 0 if flag is None else False

        for k in range(len(merged) - 1):
            f0, f1 = merged[k], merged[k + 1]
            piece = substring(g, f0, f1, normalized=True)
            coords = list(piece.coords) if piece.geom_type == 'LineString' else []
            if len(coords) < 2:
                continue
            m = (f0 + f1) / 2
            tags = dict(base)
            if active(flag_rules, m, 'is_bridge'):
                tags['bridge'] = 'yes'
            if active(flag_rules, m, 'is_tunnel'):
                tags['tunnel'] = 'yes'
            lv = active(level_rules, m)
            if lv:
                tags['layer'] = str(lv)
            geom = [{'lat': y, 'lon': x} for x, y, *_ in coords]
            nodes = [node_at(f0)] + [f'v{new_id()}' for _ in coords[1:-1]] + [node_at(f1)]
            els.append({'type': 'way', 'id': new_id(), 'tags': tags, 'nodes': nodes, 'geometry': geom})

    # Coastline: the outlines of land polygons (islands & the mainland) near the area
    for r in read_area(release, 'base', 'land', wide, ['id', 'subtype', 'class', 'names']):
        g = r['geometry']
        if r.get('subtype') == 'tree' or r.get('class') == 'tree':
            if g.geom_type == 'Point' and bbox[0] <= g.y <= bbox[2] and bbox[1] <= g.x <= bbox[3]:
                els.append({'type': 'node', 'id': new_id(), 'lat': g.y, 'lon': g.x, 'tags': {'natural': 'tree'}})
            continue
        if r.get('class') in ('beach', 'sand') or r.get('subtype') == 'sand':
            # Beaches (Juhu, Girgaon Chowpatty, Dadar...) inside the area
            for ring in geom_rings(g):
                if any(bbox[0] <= y <= bbox[2] and bbox[1] <= x <= bbox[3] for x, y, *_ in ring):
                    way(ring, {'natural': 'beach', **({'name': name_of(r)} if name_of(r) else {})})
            continue
        if r.get('class') not in ('land', 'island', 'islet') and r.get('subtype') not in ('land',):
            continue
        for ring in geom_rings(g):
            way(ring, {'natural': 'coastline'})

    # Parks, maidans & gardens
    for r in read_area(release, 'base', 'land_use', bbox, ['id', 'subtype', 'class', 'names']):
        cls = r.get('class') or ''
        tags = {}
        if cls in ('park', 'garden', 'recreation_ground', 'pitch', 'stadium', 'village_green'):
            tags['leisure' if cls != 'village_green' else 'landuse'] = cls
        elif cls == 'grass':
            tags['landuse'] = 'grass'
        else:
            continue
        n = name_of(r)
        if n:
            tags['name'] = n
        for ring in geom_rings(r['geometry']):
            way(ring, tags)

    # Rail & metro stations and their entrances
    for r in read_area(release, 'base', 'infrastructure', bbox, ['id', 'subtype', 'class', 'names']):
        cls = r.get('class') or ''
        g = r['geometry']
        tags = {}
        if cls in ('railway_station', 'train_station', 'station', 'halt'):
            tags = {'railway': 'station', 'public_transport': 'station'}
        elif cls in ('subway_station', 'metro_station'):
            tags = {'railway': 'station', 'station': 'subway', 'public_transport': 'station', 'network': 'Mumbai Metro'}
        elif cls in ('subway_entrance', 'train_station_entrance', 'entrance'):
            tags = {'railway': 'subway_entrance' if 'subway' in cls or r.get('subtype') == 'transit' else 'train_station_entrance'}
        else:
            continue
        n = name_of(r)
        if n:
            tags['name'] = n
        p = g if g.geom_type == 'Point' else g.centroid
        els.append({'type': 'node', 'id': new_id(), 'lat': p.y, 'lon': p.x, 'tags': tags})

    # Buildings (with heights & storeys) and the landmark footprints the Mumbai generator looks up by name
    if not a.skip_buildings:
        for r in read_area(release, 'buildings', 'building', bbox, ['id', 'names', 'class', 'subtype', 'height', 'num_floors', 'is_underground']):
            if r.get('is_underground'):
                continue
            tags = {'building': r.get('class') or 'yes'}
            if r.get('height'):
                tags['height'] = f"{r['height']:.1f}"
            if r.get('num_floors'):
                tags['building:levels'] = str(r['num_floors'])
            n = name_of(r)
            if n:
                tags['name'] = n
            for ring in geom_rings(r['geometry']):
                way(ring, tags)

    json.dump({'version': 0.6, 'generator': f'tools/overture-to-osm.py (Overture Maps {release})',
               'osm3s': {'copyright': 'Data © OpenStreetMap contributors (ODbL), via Overture Maps Foundation'}, 'elements': els},
              open(a.out, 'w'))
    print(f'[overture] wrote {a.out}: {len(els)} elements', file=sys.stderr)


if __name__ == '__main__':
    main()
