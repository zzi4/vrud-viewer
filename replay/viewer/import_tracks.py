#!/usr/bin/env python3
"""Convert one local VRUD recording or scene to a viewer preview JSON.

Parquet input uses agent_id/frame/x/y/length/width/class_name and an explicit
compass heading column, such as source_heading_compass_deg or source_std_heading_deg.
The frozen, normalized VRUD actor schema also supports its mathematical `heading`
in radians. An optional `observed`, `is_observed`, `valid`, or `is_valid` column
can mask samples.

Canonical STD CSV input uses id/frame/x/y/heading/width/height, with compass
degrees and longitudinal/transverse dimensions respectively. Either STD or
paired META must give a canonical class code or class_name for each track.
"""

import argparse
import csv
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
from statistics import median


CANONICAL_CLASSES = ("car", "truck", "bus", "pedestrian", "bicycle", "tricycle", "motorcycle")
CLASS_NAMES = (*CANONICAL_CLASSES, "engineering_vehicle")
MASK_COLUMNS = ("observed", "is_observed", "valid", "is_valid")
FPS = 30000 / 1001
FROZEN_RADIANS_SCHEMA = {
    **dict.fromkeys(("source_row_index", "frame", "agent_id"), "int64"),
    **dict.fromkeys(("x", "y", "length", "width", "heading", "lon_velocity", "lat_velocity",
                     "lon_acceleration", "lat_acceleration"), "double"),
    "class_name": "string", "class_code": "int8", "mobile": "bool",
}


def require_columns(columns, required):
    missing = sorted(set(required) - set(columns))
    if missing:
        raise ValueError(f"Missing required columns: {', '.join(missing)}")


def integer(value, name):
    try:
        result = int(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"Invalid {name}: {value!r}") from None
    if isinstance(value, bool) or (not isinstance(value, str) and result != value) or not 0 <= result < 2**53:
        raise ValueError(f"Invalid {name}: {value!r}")
    return result


def finite(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def category_name(value):
    name = str(value).strip().lower()
    if name not in CLASS_NAMES:
        raise ValueError(f"Expected a canonical class name or engineering_vehicle, got {value!r}")
    return name


def csv_category(row):
    name = row.get("class_name")
    code = row.get("class")
    if code is None or not code.strip():
        return category_name(name) if name else None
    if code.strip().lower() in CLASS_NAMES:
        by_code = category_name(code)
    else:
        index = integer(code, "canonical class code")
        if index >= len(CANONICAL_CLASSES):
            raise ValueError(f"Unsupported canonical class code {index}. Use engineering_vehicle by name.")
        by_code = CANONICAL_CLASSES[index]
    if name and category_name(name) != by_code:
        raise ValueError("Canonical class and class_name disagree")
    return by_code


def meta_categories(path):
    if path is None:
        return {}
    categories = {}
    with path.open(encoding="utf-8-sig", newline="") as stream:
        rows = csv.DictReader(stream)
        require_columns(rows.fieldnames or (), ("id",))
        for row in rows:
            actor = integer(row["id"], "META id")
            category = csv_category(row)
            if actor in categories:
                raise ValueError(f"Duplicate META track id {actor}")
            categories[actor] = category
    return categories


def observed(row):
    return all(row[key] in (True, 1, "1", "true", "True") for key in MASK_COLUMNS if key in row)


def csv_rows(path, meta_path):
    categories = meta_categories(meta_path)
    with path.open(encoding="utf-8-sig", newline="") as stream:
        rows = csv.DictReader(stream)
        require_columns(rows.fieldnames or (), ("id", "frame", "x", "y", "heading", "width", "height"))
        for row in rows:
            if not observed(row):
                continue
            actor = integer(row["id"], "id")
            category = csv_category(row)
            meta_category = categories.get(actor)
            if category and meta_category and category != meta_category:
                raise ValueError(f"STD and META classes disagree for track {actor}")
            if category is None and meta_category is None:
                raise ValueError(f"Missing canonical class for track {actor}. Supply class or a paired --meta CSV.")
            yield actor, row["frame"], row["x"], row["y"], row["heading"], row["width"], row["height"], category or meta_category


def parquet_rows(path, include_speed=False):
    try:
        import pyarrow.parquet as pq
    except ImportError:
        raise ValueError("Parquet input requires PyArrow. Install it with python -m pip install pyarrow.") from None

    source = pq.ParquetFile(path)
    columns = source.schema_arrow.names
    required = ("agent_id", "frame", "x", "y", "length", "width", "class_name")
    require_columns(columns, required)
    heading_names = ("source_heading_compass_deg", "source_std_heading_deg", "heading_compass_deg")
    heading_column = next((name for name in heading_names if name in columns), None)
    radians_heading = heading_column is None and {
        field.name: str(field.type) for field in source.schema_arrow
    } == FROZEN_RADIANS_SCHEMA
    if radians_heading:
        heading_column = "heading"
    if heading_column is None:
        raise ValueError(f"Missing compass heading: expected one of {', '.join(heading_names)} or the frozen VRUD actor schema")
    identity_columns = [name for name in ("recording_id", "clip_id") if name in columns]
    mask_columns = [name for name in MASK_COLUMNS if name in columns]
    recording = None
    velocity_columns = [name for name in ('lon_velocity', 'lat_velocity') if name in columns] if include_speed else []
    selected = [*required, heading_column, *identity_columns, *mask_columns, *velocity_columns]
    for batch in source.iter_batches(columns=selected):
        for row in batch.to_pylist():
            current_recording = tuple(row[name] for name in identity_columns)
            if recording is None:
                recording = current_recording
            if current_recording != recording:
                raise ValueError("Select one recording or scene per Parquet file")
            if observed(row):
                heading = finite(row[heading_column])
                if radians_heading and heading is not None:
                    heading = 90 - math.degrees(heading)
                values = (integer(row["agent_id"], "agent_id"), row["frame"], row["x"], row["y"],
                          heading, row["length"], row["width"], category_name(row["class_name"]))
                if include_speed:
                    lon = finite(row.get('lon_velocity'))
                    lat = finite(row.get('lat_velocity'))
                    speed = math.hypot(lon, lat) * 3.6 if lon is not None and lat is not None else None
                    yield (*values, speed)
                else:
                    yield values


@dataclass
class Track:
    category: str
    samples: dict = field(default_factory=dict)
    lengths: list = field(default_factory=list)
    widths: list = field(default_factory=list)


def preview(rows, args):
    tracks = {}
    for row in rows:
        actor, frame, x, y, heading, length, width, category = row[:8]
        speed = finite(row[8]) if len(row) > 8 else None
        frame = integer(frame, "frame")
        if args.start_frame is not None and frame < args.start_frame:
            continue
        if args.end_frame is not None and frame > args.end_frame:
            continue
        x, y, heading, length, width = map(finite, (x, y, heading, length, width))
        if None in (x, y, heading, length, width) or length <= 0 or width <= 0:
            continue
        if actor not in tracks:
            tracks[actor] = Track(category)
        track = tracks[actor]
        if category != track.category:
            raise ValueError(f"Canonical class changes within track {actor}")
        if frame in track.samples:
            raise ValueError(f"Duplicate observation for track {actor} at frame {frame}")
        track.samples[frame] = [frame, x, y, heading % 360]
        if speed is not None and speed >= 0:
            track.samples[frame].append(speed)
        track.lengths.append(length)
        track.widths.append(width)

    if not tracks:
        raise ValueError("No valid observations in the requested frame range")
    if args.ego_id is not None and args.ego_id not in tracks:
        raise ValueError(f"Ego id {args.ego_id} has no valid observations in the requested frame range")

    result = [
        {"id": actor, "class_name": track.category, "length_m": median(track.lengths), "width_m": median(track.widths),
         "samples": [track.samples[frame] for frame in sorted(track.samples)]}
        for actor, track in sorted(tracks.items())
    ]
    clip_id = args.id or args.input.stem.removesuffix("_STD_TRK")
    return {
        "schema": "vrud-preview/v1", "id": clip_id, "site": args.site, "title": args.title or clip_id,
        "description": "Local VRUD trajectory preview. Frames with no valid observation remain absent.",
        "source": "local", "fps": args.fps, "ego_id": args.ego_id, "tracks": result,
        "start_frame": args.start_frame if args.start_frame is not None else min(t["samples"][0][0] for t in result),
        "end_frame": args.end_frame if args.end_frame is not None else max(t["samples"][-1][0] for t in result),
        "map": {"roads": [], "markings": []},
    }


def save_preview(output, data):
    created = False
    try:
        with output.open("x", encoding="utf-8") as stream:
            created = True
            json.dump(data, stream, allow_nan=False, separators=(",", ":"))
            stream.write("\n")
    except (OSError, ValueError):
        if created:
            output.unlink()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("input", type=Path, help="one normalized actors.parquet or canonical STD CSV")
    parser.add_argument("output", type=Path, help="new local preview JSON file")
    parser.add_argument("--site", required=True, type=str.upper, choices=("A", "B", "C", "D"))
    parser.add_argument("--fps", type=float, default=FPS, help=f"native FPS (default: {FPS})")
    parser.add_argument("--start-frame", type=int, help="inclusive native frame")
    parser.add_argument("--end-frame", type=int, help="inclusive native frame")
    parser.add_argument("--ego-id", type=int, help="optional local track ID")
    parser.add_argument("--id", help="optional preview identifier")
    parser.add_argument("--title", help="optional preview title")
    parser.add_argument("--canonical-std", action="store_true", help="confirm CSV classes already use canonical VRUD codes")
    parser.add_argument("--meta", type=Path, help="optional paired canonical META CSV")
    args = parser.parse_args()
    try:
        if not math.isfinite(args.fps) or args.fps <= 0:
            raise ValueError("FPS must be finite and positive")
        for value, label in ((args.start_frame, "start frame"), (args.end_frame, "end frame"), (args.ego_id, "ego id")):
            if value is not None:
                integer(value, label)
        if args.start_frame is not None and args.end_frame is not None and args.start_frame > args.end_frame:
            raise ValueError("Start frame must be less than or equal to end frame")
        suffix = args.input.suffix.lower()
        if suffix == ".csv" and args.canonical_std:
            rows = csv_rows(args.input, args.meta)
        elif suffix == ".parquet" and not (args.meta or args.canonical_std):
            rows = parquet_rows(args.input)
        elif suffix == ".csv":
            raise ValueError("CSV input requires --canonical-std. Convert native Site D categories before import.")
        else:
            raise ValueError("Provide one actors.parquet, or a CSV with --canonical-std and optional --meta")
        save_preview(args.output, preview(rows, args))
    except (OSError, ValueError, csv.Error) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
