#!/usr/bin/env python3
"""Serve the viewer and discover released trajectories in data/trajectories.

This is a read-only local server. Bind to a trusted interface; it does not
provide authentication. The LAN deployment may wrap ViewerHandler with its own
access controls.
"""
import argparse
import io
import gzip
import json
from functools import partial, lru_cache
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit, parse_qs
from zipfile import ZipFile, BadZipFile

from import_tracks import FPS, parquet_rows, preview

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / 'data' / 'trajectories'


def catalog():
    """Find released ZIP members and extracted A-D/<recording>/actors.parquet."""
    found = {}
    if not DATA.is_dir():
        return found
    for archive in sorted(DATA.glob('VRUD_trajectories_site_*.zip')):
        try:
            with ZipFile(archive) as z:
                for name in z.namelist():
                    parts = Path(name).parts
                    if len(parts) == 3 and parts[0] in 'ABCD' and parts[2] == 'actors.parquet':
                        found.setdefault((parts[0], parts[1]), (archive, name))
        except (BadZipFile, OSError):
            continue
    for site in 'ABCD':
        for path in sorted((DATA / site).glob('*/actors.parquet')):
            found[(site, path.parent.name)] = (path, None)
    return found


@lru_cache(maxsize=6)
def recording_payload(site, clip, path, member, mtime_ns, file_size):
    """Keep a few compressed, immutable previews for quick revisits."""
    if member:
        with ZipFile(path) as archive:
            source = io.BytesIO(archive.read(member))
    else:
        source = path
    rows = ((actor, int(frame) // 3, x, y, heading, length, width, category, speed)
            for actor, frame, x, y, heading, length, width, category, speed in parquet_rows(source, include_speed=True)
            if int(frame) % 3 == 0)
    args = SimpleNamespace(start_frame=None, end_frame=None, ego_id=None,
                           input=Path(clip), id=f'full_{site}_{clip}',
                           title=clip, site=site, fps=FPS / 3)
    scene = preview(rows, args)
    scene['source'] = 'recorded'
    scene['native_frame_stride'] = 3
    scene['description'] = 'Full recorded trajectory, displayed at one third of the native frame rate. Missing observations are not filled.'
    return gzip.compress(json.dumps(scene, separators=(',', ':'), allow_nan=False).encode(), compresslevel=1)


@lru_cache(maxsize=1)
def scenario_data():
    root = ROOT / 'data' / 'scenarios'
    with gzip.open(root / 'catalog.json.gz', 'rt', encoding='utf-8') as stream:
        items = json.load(stream)['scenes']
    with gzip.open(root / 'events.json.gz', 'rt', encoding='utf-8') as stream:
        events = json.load(stream)
    return {item['scene_id']: item for item in items}, events


def scenario_preview(scene_id):
    scenes, events = scenario_data()
    scene = scenes.get(scene_id)
    if scene is None:
        raise KeyError('Scenario not found')
    displacement = scene.get('ego_scene_displacement_m')
    if not isinstance(displacement, (int, float)) or not 2 <= displacement < float('inf'):
        raise ValueError('Ego has less than 2 m of scene displacement or could not be checked')
    entry = catalog().get((scene['site'], scene['clip_id']))
    if entry is None:
        raise FileNotFoundError('Trajectory archive for this scenario is not available')
    path, member = entry
    info = path.stat()
    recording = json.loads(gzip.decompress(recording_payload(scene['site'], scene['clip_id'], path, member, info.st_mtime_ns, info.st_size)))
    # Sampled frames refer to original native frame / 3. Never invent observations.
    first, last = (scene['first_frame'] + 2) // 3, scene['last_frame'] // 3
    if first > last:
        raise ValueError('This scenario has no frame at the display sampling rate')
    tracks = []
    for track in recording['tracks']:
        samples = [sample for sample in track['samples'] if first <= sample[0] <= last]
        if samples:
            tracks.append({**track, 'samples': samples})
    ids = {track['id'] for track in tracks}
    if scene['ego_id'] not in ids:
        raise ValueError('The ego has no observation at the display sampling rate')
    rendered_events = []
    for relation, category, target, start, end in events.get(scene_id, []):
        start, end = max(first, (start + 2) // 3), min(last, end // 3)
        if start <= end and target in ids:
            rendered_events.append({'relation': relation, 'target_id': target, 'start_frame': start, 'end_frame': end})
    recording.update(id=scene_id, title=scene_id, ego_id=scene['ego_id'], tracks=tracks,
                     start_frame=first, end_frame=last, events=rendered_events,
                     description=f"{scene['clip_id']} · Ego {scene['ego_id']}. Relationship labels are offline reference annotations. Display samples every third native frame; short intervals may not appear.")
    return recording


class ViewerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, directory=None, **kwargs):
        super().__init__(*args, directory=directory or str(ROOT), **kwargs)

    def send_json(self, value, code=200):
        data = json.dumps(value, separators=(',', ':'), allow_nan=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == '/api/scenarios':
            path = ROOT / 'data' / 'scenarios' / 'catalog.json.gz'
            if not path.is_file():
                self.send_json({'error': 'Scenario catalog is not installed'}, 404)
                return
            data = path.read_bytes()
            compressed = 'gzip' in self.headers.get('Accept-Encoding', '').lower()
            if not compressed:
                data = gzip.decompress(data)
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Vary', 'Accept-Encoding')
            if compressed:
                self.send_header('Content-Encoding', 'gzip')
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        if url.path == '/api/scenario':
            scene_id = parse_qs(url.query).get('id', [''])[0]
            try:
                self.send_json(scenario_preview(scene_id))
            except (BrokenPipeError, ConnectionResetError):
                pass
            except KeyError:
                self.send_json({'error': 'Scenario not found'}, 404)
            except (FileNotFoundError, ValueError) as exc:
                self.send_json({'error': str(exc)}, 400)
            return
        if url.path == '/api/recordings':
            entries = catalog()
            self.send_json({'recordings': [
                {'id': f'full_{site}_{clip}', 'site': site, 'kind': 'full',
                 'title': clip, 'url': f'/api/recording?site={site}&clip={clip}'}
                for site, clip in sorted(entries)
            ]})
            return
        if url.path == '/api/recording':
            params = parse_qs(url.query)
            site, clip = params.get('site', [''])[0], params.get('clip', [''])[0]
            entry = catalog().get((site, clip))
            if entry is None:
                self.send_json({'error': 'Recording not found'}, 404)
                return
            try:
                path, member = entry
                info = path.stat()
                data = recording_payload(site, clip, path, member, info.st_mtime_ns, info.st_size)
                compressed = 'gzip' in self.headers.get('Accept-Encoding', '').lower()
                if not compressed:
                    data = gzip.decompress(data)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Vary', 'Accept-Encoding')
                if compressed:
                    self.send_header('Content-Encoding', 'gzip')
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The user selected another recording before this one finished.
            except Exception as exc:
                self.send_json({'error': str(exc)}, 500)
            return
        super().do_GET()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bind', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    args = parser.parse_args()
    with ThreadingHTTPServer((args.bind, args.port), partial(ViewerHandler, directory=str(ROOT))) as server:
        print(f'VRUD Viewer: http://{args.bind}:{args.port}/viewer/', flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
