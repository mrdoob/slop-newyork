"""Writes the city's data files with tools/pack.mjs"""

import json
from pathlib import Path
import subprocess


def write_data(path, kind, value, header):
    """Pack `value` next to the module at `path`, which loads it, and start that module with the lines `header`.
    Returns the packed size. tools/pack.mjs lists the kinds."""
    path = Path(path).resolve()
    result = subprocess.run(['node', str(Path(__file__).resolve().with_suffix('.mjs')), kind, str(path)], check=True,
                            stdout=subprocess.PIPE, input=json.dumps({'header': header, 'value': value}).encode())
    return int(result.stdout)
