"""Reads Overture Maps' themes for the generators, in the game's frame (metres: x east, z south along the street grid)."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.fs as pafs
import pyarrow.parquet as pq
import shapely

ROOT = Path(__file__).resolve().parent.parent
RELEASE = '2026-12-16.0'


def node(script):
    """What a module script writes to stdout, as JSON"""
    return json.loads(subprocess.check_output(['node', '--no-warnings', '--input-type=module', '-e', script], cwd=ROOT))


class Frame:
    """The projection of tools/geo-base.mjs, linear around a point"""

    def __init__(self, lon, lat):
        self.lon, self.lat = lon, lat
        f = node(f"""
console.log = () => {{}};
const {{ toWorld }} = await import('./tools/geo-base.mjs');
const lon = {lon}, lat = {lat};
process.stdout.write(JSON.stringify({{ o: toWorld(lon, lat), e: toWorld(lon + 0.01, lat), n: toWorld(lon, lat + 0.01) }}));
""")
        self.ox, self.oz = f['o']
        self.ex, self.ez = (f['e'][0] - self.ox) * 100, (f['e'][1] - self.oz) * 100
        self.ux, self.uz = (f['n'][0] - self.ox) * 100, (f['n'][1] - self.oz) * 100

    def to_world(self, g):
        def f(p):
            lon, lat = p[:, 0] - self.lon, p[:, 1] - self.lat
            return np.column_stack([self.ox + lon * self.ex + lat * self.ux, self.oz + lon * self.ez + lat * self.uz])
        return shapely.transform(g, f)

    def to_lonlat(self, x, z):
        dx, dz, det = x - self.ox, z - self.oz, self.ex * self.uz - self.ux * self.ez
        return self.lon + (dx * self.uz - self.ux * dz) / det, self.lat + (self.ex * dz - self.ez * dx) / det


def fetch(theme, bbox, path):
    """The rows of a theme ('base/type=land') in bbox (west, south, east, north), kept in the parquet file `path`"""
    if not path.exists():
        s3 = pafs.S3FileSystem(anonymous=True, region='us-west-2', proxy_options=os.environ.get('HTTPS_PROXY'))
        west, south, east, north = bbox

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
        files = [x.path for x in s3.get_file_info(pafs.FileSelector(f'overturemaps-us-west-2/release/{RELEASE}/theme={theme}'))]
        with ThreadPoolExecutor(12) as pool:
            tables = [t for ts in pool.map(read, files) for t in ts]
        pq.write_table(pa.concat_tables(tables, promote_options='permissive'), path)
    return pq.read_table(path).to_pylist()
