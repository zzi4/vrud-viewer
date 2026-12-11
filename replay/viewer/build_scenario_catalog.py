#!/usr/bin/env python3
"""Build the compact viewer scenario catalog from the verified full-library tables."""
import argparse
from collections import defaultdict
import gzip
import json
from pathlib import Path
import pyarrow.parquet as pq

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('statistics', type=Path, help='directory with scene_inventory.parquet and relation_events.parquet')
parser.add_argument('output', type=Path, help='output data/scenarios directory')
args = parser.parse_args()
scenes = pq.read_table(args.statistics / 'scene_inventory.parquet', columns=[
    'scene_id', 'public_site', 'clip_id', 'ego_id', 'ego_class', 'first_frame', 'last_frame',
    'max_concurrent_targets', 'relation_targets']).to_pylist()
events = pq.read_table(args.statistics / 'relation_events.parquet', columns=[
    'scene_id', 'label', 'target_class', 'target_id', 'start_frame', 'end_frame']).to_pylist()
by_scene, pairs = defaultdict(list), defaultdict(set)
for event in events:
    scene_id = event['scene_id']
    by_scene[scene_id].append([event[k] for k in ('label', 'target_class', 'target_id', 'start_frame', 'end_frame')])
    pairs[scene_id].add((event['label'], event['target_class'], event['target_id']))
for scene in scenes:
    scene['site'] = scene.pop('public_site').split()[-1]
    scene['pairs'] = sorted(map(list, pairs[scene['scene_id']]))
args.output.mkdir(parents=True, exist_ok=True)
for name, contents in [('catalog', {'schema': 'vrud-scenario-catalog/v1', 'scenes': scenes}), ('events', dict(by_scene))]:
    with gzip.open(args.output / f'{name}.json.gz', 'wt', encoding='utf-8', compresslevel=6) as output:
        json.dump(contents, output, ensure_ascii=False, separators=(',', ':'))
