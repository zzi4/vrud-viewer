#!/usr/bin/env python3
"""Measure each scenario ego's maximum displacement from its first observed point."""
from collections import defaultdict
import gzip
import io
import json
import os
from pathlib import Path
import tempfile
from zipfile import ZipFile
import numpy as np
import pyarrow.parquet as pq
from server import ROOT, catalog

path = ROOT / 'data/scenarios/catalog.json.gz'
with gzip.open(path, 'rt', encoding='utf-8') as f:
    data = json.load(f)
scenes = defaultdict(list)
for scene in data['scenes']:
    scenes[(scene['site'], scene['clip_id'])].append(scene)
archives = catalog()
for i, (recording, group) in enumerate(scenes.items(), 1):
    entry = archives.get(recording)
    if not entry:
        for scene in group: scene['ego_scene_displacement_m'] = None
        continue
    archive, member = entry
    if member:
        with ZipFile(archive) as z:
            source = io.BytesIO(z.read(member))
    else:
        source = archive
    table = pq.ParquetFile(source).read(columns=['agent_id', 'frame', 'x', 'y']).to_pandas()
    ego_ids = {scene['ego_id'] for scene in group}
    grouped = {key: rows.sort_values('frame') for key, rows in table[table.agent_id.isin(ego_ids)].groupby('agent_id')}
    for scene in group:
        rows = grouped.get(scene['ego_id'])
        if rows is None:
            scene['ego_scene_displacement_m'] = None
            continue
        rows = rows.loc[(rows.frame >= scene['first_frame']) & (rows.frame <= scene['last_frame']), ['x', 'y']].dropna()
        if rows.empty:
            scene['ego_scene_displacement_m'] = None
            continue
        xy = rows.to_numpy()
        scene['ego_scene_displacement_m'] = float(np.hypot(xy[:, 0] - xy[0, 0], xy[:, 1] - xy[0, 1]).max())
    if i % 25 == 0 or i == len(scenes):
        print(f'{i}/{len(scenes)} recordings checked', flush=True)
fd, tmp = tempfile.mkstemp(prefix='.catalog-', suffix='.json.gz', dir=path.parent)
os.close(fd)
try:
    with gzip.open(tmp, 'wt', encoding='utf-8', compresslevel=6) as out:
        json.dump(data, out, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, path)
finally:
    if os.path.exists(tmp): os.unlink(tmp)
values = [s['ego_scene_displacement_m'] for s in data['scenes']]
print(f"eligible >=2 m: {sum(x is not None and x >= 2 for x in values)} / {len(values)}; unavailable: {sum(x is None for x in values)}", flush=True)
