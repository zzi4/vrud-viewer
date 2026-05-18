import logging
import math
import os
import re
import sys
import json
from collections import Counter
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import numpy as np
import pandas as pd


log = logging.getLogger("vrud_viewer")

VIDEO_SUFFIXES = ["_STB_ALN.MP4", "_STB_ALN.mp4"]
STD_SUFFIX = "_STD_TRK.csv"
META_SUFFIX = "_STD_TRK_META.csv"
RAW_SUFFIX = "_RAW_TRK.json"
# 可选 NDS 根目录:仅当用户想用 OpenDRIVE / yaml 配置时设置。
# 通过环境变量 VRUD_VIEWER_NDS_ROOT 指定;为空则跳过相关功能。
_NDS_ROOT_ENV = os.environ.get("VRUD_VIEWER_NDS_ROOT") or ""
NDS_ROOT: Optional[Path] = Path(_NDS_ROOT_ENV).expanduser().resolve() if _NDS_ROOT_ENV and Path(_NDS_ROOT_ENV).expanduser().exists() else None
REPO_ROOT = NDS_ROOT  # 兼容原代码的引用名


def sanitize_for_json(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {k: sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize_for_json(v) for v in obj]
    if isinstance(obj, tuple):
        return [sanitize_for_json(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating, float)):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return float(obj)
    if pd.isna(obj):
        return None
    return obj


def _find_video_in_dir(video_dir: Path, video_name: str) -> Optional[str]:
    if video_dir.exists():
        for suffix in VIDEO_SUFFIXES:
            candidate = video_dir / f"{video_name}{suffix}"
            if candidate.exists():
                return str(candidate)
        for pattern in ("*_STB_ALN.MP4", "*_STB_ALN.mp4"):
            found = sorted(video_dir.glob(pattern))
            if found:
                return str(found[0])
    return None


def _infer_output_root(path: Path) -> Optional[Path]:
    resolved = path.resolve()
    for candidate in [resolved, *resolved.parents]:
        if candidate.name.startswith("output"):
            return candidate
    return None


def find_video(recording_dir: Path) -> Optional[str]:
    video_name = recording_dir.name
    direct = _find_video_in_dir(recording_dir / "Video4Visualization", video_name)
    if direct:
        return direct

    output_root = _infer_output_root(recording_dir)
    if output_root is None:
        return None

    for sibling_group in sorted(path for path in output_root.iterdir() if path.is_dir()):
        candidate_recording = sibling_group / video_name
        if candidate_recording.resolve() == recording_dir.resolve():
            continue
        found = _find_video_in_dir(candidate_recording / "Video4Visualization", video_name)
        if found:
            return found

    return None


def get_video_info(video_path: str) -> Dict[str, Any]:
    try:
        import cv2

        cap = cv2.VideoCapture(video_path)
        info = {
            "width": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
            "height": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
            "fps": round(cap.get(cv2.CAP_PROP_FPS), 3),
            "total_frames": int(cap.get(cv2.CAP_PROP_FRAME_COUNT)),
        }
        cap.release()
        return info
    except Exception:
        return {"width": 3840, "height": 2160, "fps": 30.0, "total_frames": 0}


def _pick_related_file(base: str, suffix: str) -> Optional[str]:
    path = base + suffix
    return path if os.path.exists(path) else None


def _normalize_track_id(value: Any) -> Optional[int]:
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except TypeError:
        pass
    try:
        return int(float(value))
    except (ValueError, TypeError):
        return None


def _compute_bounds(df: pd.DataFrame, x_col: str, y_col: str) -> Optional[Dict[str, float]]:
    if x_col not in df.columns or y_col not in df.columns:
        return None
    xs = pd.to_numeric(df[x_col], errors="coerce")
    ys = pd.to_numeric(df[y_col], errors="coerce")
    valid = xs.notna() & ys.notna()
    if not valid.any():
        return None
    return {
        "min_x": round(float(xs[valid].min()), 4),
        "max_x": round(float(xs[valid].max()), 4),
        "min_y": round(float(ys[valid].min()), 4),
        "max_y": round(float(ys[valid].max()), 4),
    }


def _load_grouped_tracks(
    path: str,
    *,
    id_col: str,
    frame_col: str = "frame",
    class_col: Optional[str] = None,
    type_name: str,
    extra_ignore_cols: Optional[List[str]] = None,
) -> Dict[str, Any]:
    df = pd.read_csv(path)
    if id_col not in df.columns or frame_col not in df.columns:
        raise ValueError(f"{path} 缺少必要列: {id_col}, {frame_col}")

    df = df.copy()
    df[id_col] = pd.to_numeric(df[id_col], errors="coerce")
    df[frame_col] = pd.to_numeric(df[frame_col], errors="coerce")
    df = df.dropna(subset=[id_col, frame_col]).copy()
    df[id_col] = df[id_col].astype(int)
    df[frame_col] = df[frame_col].astype(int)

    ignore_cols = {id_col, frame_col}
    if class_col:
        ignore_cols.add(class_col)
    ignore_cols.update(extra_ignore_cols or [])

    numeric_cols = [
        col
        for col in df.columns
        if col not in ignore_cols and pd.api.types.is_numeric_dtype(df[col])
    ]

    tracks: Dict[str, Any] = {}
    for track_id, group in df.groupby(id_col):
        group = group.sort_values(frame_col).reset_index(drop=True)
        track_payload: Dict[str, Any] = {
            "frames": group[frame_col].astype(int).tolist(),
        }
        if class_col and class_col in group.columns:
            cls_mode = group[class_col].mode(dropna=True)
            track_payload["class"] = int(cls_mode.iloc[0]) if len(cls_mode) > 0 else 0
        for col in numeric_cols:
            values = []
            for value in group[col].tolist():
                if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
                    values.append(None)
                else:
                    values.append(round(float(value), 4))
            track_payload[col] = values
        tracks[str(int(track_id))] = track_payload

    all_frames = df[frame_col].tolist()
    return sanitize_for_json(
        {
            "type": type_name,
            "tracks": tracks,
            "columns": numeric_cols,
            "frame_range": [int(min(all_frames)), int(max(all_frames))] if all_frames else [0, 0],
            "track_count": len(tracks),
            "row_count": int(len(df)),
            "bounds": _compute_bounds(
                df,
                "x" if "x" in df.columns else "xPosition_meter",
                "y" if "y" in df.columns else "yPosition_meter",
            ),
        }
    )


def load_std_trk(path: str) -> Dict[str, Any]:
    data = _load_grouped_tracks(path, id_col="id", type_name="std")
    feature_groups = {
        "运动": ["heading", "lonVelocity", "latVelocity", "lonAcceleration", "latAcceleration"],
        "交互": ["precedingId", "followingId", "leftPrecedingId", "leftAlongsideId", "leftFollowingId", "rightPrecedingId", "rightAlongsideId", "rightFollowingId"],
        "安全": ["dhw", "thw", "ttc"],
        "定位": ["x", "y", "laneId", "width", "height"],
    }
    data["feature_groups"] = {
        group_name: [feature for feature in features if feature in data["columns"]]
        for group_name, features in feature_groups.items()
    }
    return data


def load_std_meta(path: str) -> Dict[str, Any]:
    df = pd.read_csv(path)
    if "id" not in df.columns:
        raise ValueError(f"{path} 缺少 id 列")
    records: Dict[str, Any] = {}
    for _, row in df.iterrows():
        track_id = _normalize_track_id(row.get("id"))
        if track_id is None:
            continue
        item = {}
        for col in df.columns:
            value = row[col]
            if col == "id":
                item[col] = int(track_id)
            else:
                item[col] = sanitize_for_json(value)
        records[str(track_id)] = item
    return sanitize_for_json(
        {
            "tracks": records,
            "columns": df.columns.tolist(),
            "track_count": len(records),
        }
    )


def load_raw_trk(path: str, std_path: Optional[str] = None) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as fp:
        raw_frames = json.load(fp)

    grouped: Dict[int, List[Dict[str, Any]]] = {}
    class_votes: Dict[int, List[int]] = {}
    name_votes: Dict[int, List[str]] = {}
    observed_frames: List[int] = []
    max_x = 0.0
    max_y = 0.0

    for frame_item in raw_frames or []:
        frame_raw = frame_item.get("frame")
        try:
            frame = int(frame_raw)
        except (TypeError, ValueError):
            continue

        observed_frames.append(frame)
        for box_item in frame_item.get("box_info") or []:
            track_id = _normalize_track_id(box_item.get("track_id"))
            if track_id is None:
                continue

            box = box_item.get("box") or {}
            coords: List[float] = []
            valid_box = True
            for key in ("x1", "y1", "x2", "y2", "x3", "y3", "x4", "y4"):
                try:
                    value = float(box[key])
                except (KeyError, TypeError, ValueError):
                    valid_box = False
                    break
                if math.isnan(value) or math.isinf(value):
                    valid_box = False
                    break
                coords.append(round(value, 4))

            if not valid_box:
                continue

            confidence = box_item.get("confidence")
            try:
                confidence_value = round(float(confidence), 4)
                if math.isnan(confidence_value) or math.isinf(confidence_value):
                    confidence_value = None
            except (TypeError, ValueError):
                confidence_value = None

            grouped.setdefault(track_id, []).append(
                {
                    "frame": frame,
                    "box": coords,
                    "confidence": confidence_value,
                }
            )

            class_id = _normalize_track_id(box_item.get("class"))
            if class_id is not None:
                class_votes.setdefault(track_id, []).append(class_id)

            name = str(box_item.get("name") or "").strip()
            if name:
                name_votes.setdefault(track_id, []).append(name)

            xs = coords[0::2]
            ys = coords[1::2]
            if xs:
                max_x = max(max_x, *xs)
            if ys:
                max_y = max(max_y, *ys)

    kept_ids: set[int] = set()
    if std_path:
        std_ids = pd.read_csv(std_path, usecols=["id"])
        for raw_id in std_ids["id"].tolist():
            track_id = _normalize_track_id(raw_id)
            if track_id is not None:
                kept_ids.add(track_id)

    tracks: Dict[str, Any] = {}
    kept_track_ids: List[int] = []
    filtered_track_ids: List[int] = []

    for track_id in sorted(grouped):
        entries = sorted(grouped[track_id], key=lambda item: item["frame"])
        kept = track_id in kept_ids if std_path else False
        if kept:
            kept_track_ids.append(track_id)
        else:
            filtered_track_ids.append(track_id)

        class_mode = Counter(class_votes.get(track_id) or [0]).most_common(1)[0][0]
        name_mode = Counter(name_votes.get(track_id) or [""]).most_common(1)[0][0]
        tracks[str(track_id)] = {
            "frames": [int(item["frame"]) for item in entries],
            "boxes": [item["box"] for item in entries],
            "confidence": [item["confidence"] for item in entries],
            "class": int(class_mode),
            "name": str(name_mode),
            "kept": kept,
        }

    frame_range = [int(min(observed_frames)), int(max(observed_frames))] if observed_frames else [0, 0]
    return sanitize_for_json(
        {
            "type": "raw",
            "tracks": tracks,
            "frame_range": frame_range,
            "track_count": len(tracks),
            "kept_ids": kept_track_ids,
            "filtered_ids": filtered_track_ids,
            "kept_count": len(kept_track_ids),
            "filtered_count": len(filtered_track_ids),
            "image_size": {
                "width": int(math.ceil(max(0.0, max_x))),
                "height": int(math.ceil(max(0.0, max_y))),
            },
        }
    )


def _file_cache_key(path: str) -> Tuple[str, int, int]:
    stat = os.stat(path)
    return path, stat.st_mtime_ns, stat.st_size


@lru_cache(maxsize=8)
def _load_std_trk_cached(path: str, mtime_ns: int, file_size: int) -> Dict[str, Any]:
    del mtime_ns, file_size
    return load_std_trk(path)


def load_std_trk_cached(path: str) -> Dict[str, Any]:
    return _load_std_trk_cached(*_file_cache_key(path))


@lru_cache(maxsize=32)
def _load_std_meta_cached(path: str, mtime_ns: int, file_size: int) -> Dict[str, Any]:
    del mtime_ns, file_size
    return load_std_meta(path)


def load_std_meta_cached(path: str) -> Dict[str, Any]:
    return _load_std_meta_cached(*_file_cache_key(path))


@lru_cache(maxsize=4)
def _load_raw_trk_cached(
    raw_key: Tuple[str, int, int],
    std_key: Optional[Tuple[str, int, int]],
) -> Dict[str, Any]:
    raw_path = raw_key[0]
    std_path = std_key[0] if std_key else None
    return load_raw_trk(raw_path, std_path)


def load_raw_trk_cached(path: str, std_path: Optional[str] = None) -> Dict[str, Any]:
    raw_key = _file_cache_key(path)
    std_key = _file_cache_key(std_path) if std_path else None
    return _load_raw_trk_cached(raw_key, std_key)


def build_space_time_payload(std_data: Dict[str, Any], axis: str = "x") -> Dict[str, Any]:
    columns = std_data.get("columns") or []
    if axis not in columns:
        raise ValueError(f"标准化轨迹中不存在可用于时空图的字段: {axis}")

    series: List[Dict[str, Any]] = []
    min_value = float("inf")
    max_value = float("-inf")
    total_points = 0

    for track_id, track in (std_data.get("tracks") or {}).items():
        frames = track.get("frames") or []
        values = track.get(axis) or []
        if not frames or not values:
            continue

        points: List[List[float]] = []
        for frame, value in zip(frames, values):
            if value is None:
                continue
            frame_i = int(frame)
            value_f = round(float(value), 4)
            points.append([frame_i, value_f])
            min_value = min(min_value, value_f)
            max_value = max(max_value, value_f)

        if not points:
            continue

        total_points += len(points)
        series.append(
            {
                "track_id": str(track_id),
                "frame_start": int(points[0][0]),
                "frame_end": int(points[-1][0]),
                "value_start": round(float(points[0][1]), 4),
                "value_end": round(float(points[-1][1]), 4),
                "point_count": len(points),
                "points": points,
            }
        )

    series.sort(key=lambda item: (item["frame_start"], item["frame_end"], item["track_id"]))

    value_range = [0.0, 0.0]
    if min_value != float("inf") and max_value != float("-inf"):
        value_range = [round(float(min_value), 4), round(float(max_value), 4)]

    axis_unit = "m" if axis in {"x", "y", "width", "height", "dhw"} else ""
    axis_label = f"{axis} ({axis_unit})" if axis_unit else axis

    return sanitize_for_json(
        {
            "axis": axis,
            "axis_label": axis_label,
            "frame_range": std_data.get("frame_range") or [0, 0],
            "value_range": value_range,
            "series_count": len(series),
            "point_count": int(total_points),
            "series": series,
        }
    )


@lru_cache(maxsize=16)
def _load_space_time_cached(path: str, axis: str, mtime_ns: int, file_size: int) -> Dict[str, Any]:
    del mtime_ns, file_size
    std_data = load_std_trk_cached(path)
    return build_space_time_payload(std_data, axis=axis)


def load_space_time(path: str, axis: str = "x") -> Dict[str, Any]:
    stat = os.stat(path)
    return _load_space_time_cached(path, axis, stat.st_mtime_ns, stat.st_size)


def _collect_xodr_candidates(folder: Path) -> List[Path]:
    folder = folder.resolve()
    candidates = []
    if folder.name == "mapfiles":
        candidates.extend(sorted(folder.glob("*.xodr")))
        return candidates

    mapfiles_dir = folder / "mapfiles"
    if mapfiles_dir.exists():
        candidates.extend(sorted(mapfiles_dir.glob("*.xodr")))
    candidates.extend(sorted(folder.glob("*.xodr")))
    return candidates


def _site_config_paths() -> List[Path]:
    if REPO_ROOT is None:
        return []
    config_paths = [REPO_ROOT / "nds_code" / "config.yaml"]
    configs_dir = REPO_ROOT / "nds_code" / "configs"
    if configs_dir.exists():
        config_paths.extend(sorted(configs_dir.glob("*.yaml")))
        config_paths.extend(sorted(configs_dir.glob("*.yml")))
    return [p for p in config_paths if p.exists()]


def _parse_dir_value(value: str) -> Optional[str]:
    raw = value.split("#", 1)[0].strip().strip("\"'")
    return raw or None


@lru_cache(maxsize=1)
def _configured_input_dirs() -> Tuple[str, ...]:
    pattern = re.compile(r"^\s*input_dir:\s*(.+?)\s*$")
    discovered: List[str] = []
    for config_path in _site_config_paths():
        try:
            content = config_path.read_text(encoding="utf-8")
        except OSError:
            continue
        for line in content.splitlines():
            match = pattern.match(line)
            if not match:
                continue
            parsed = _parse_dir_value(match.group(1))
            if parsed:
                discovered.append(str(Path(parsed).expanduser()))
    return tuple(dict.fromkeys(discovered))


@lru_cache(maxsize=1)
def _site_p2m_index() -> Tuple[Tuple[str, float], ...]:
    """Map directory prefix -> p2m_param (m/px), one entry per site config dir."""
    dir_pattern = re.compile(r"^\s*(input_dir|output_dir):\s*(.+?)\s*$")
    p2m_pattern = re.compile(r"^\s*p2m_param:\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:#.*)?$")
    entries: List[Tuple[str, float]] = []
    for config_path in _site_config_paths():
        try:
            content = config_path.read_text(encoding="utf-8")
        except OSError:
            continue
        p2m_value: Optional[float] = None
        dirs: List[str] = []
        for line in content.splitlines():
            m_p2m = p2m_pattern.match(line)
            if m_p2m:
                try:
                    p2m_value = float(m_p2m.group(1))
                except ValueError:
                    p2m_value = None
                continue
            m_dir = dir_pattern.match(line)
            if m_dir:
                parsed = _parse_dir_value(m_dir.group(2))
                if parsed:
                    dirs.append(str(Path(parsed).expanduser().resolve()))
        if p2m_value is None or p2m_value <= 0:
            continue
        for d in dirs:
            entries.append((d, p2m_value))
    # longest prefix first — let nested configs win over shorter parents
    entries.sort(key=lambda item: len(item[0]), reverse=True)
    return tuple(entries)


def resolve_meter_per_pixel(path: str) -> Optional[float]:
    try:
        target = str(Path(path).expanduser().resolve())
    except OSError:
        return None
    for prefix, mpp in _site_p2m_index():
        if target == prefix or target.startswith(prefix.rstrip(os.sep) + os.sep):
            return mpp
    return None


def _dedupe_paths(paths: List[Path]) -> List[Path]:
    unique: List[Path] = []
    seen = set()
    for path in paths:
        resolved = str(path.resolve())
        if resolved in seen:
            continue
        seen.add(resolved)
        unique.append(path)
    return unique


def _normalize_search_dir(path: Optional[Path]) -> Optional[Path]:
    if path is None:
        return None
    resolved = path.resolve()
    if resolved.is_file():
        return resolved.parent
    return resolved


def _iter_parent_dirs(start_dir: Path, stop_dir: Optional[Path] = None) -> List[Path]:
    current = start_dir.resolve()
    stop_resolved = stop_dir.resolve() if stop_dir else None
    dirs: List[Path] = []
    visited = set()

    while True:
        if current in visited:
            break
        visited.add(current)
        dirs.append(current)

        if stop_resolved and current == stop_resolved:
            break
        if current.parent == current:
            break
        current = current.parent
    return dirs


def _infer_processing_root(path: Optional[Path]) -> Optional[Path]:
    if path is None:
        return None
    resolved = path.resolve()
    for candidate in [resolved, *resolved.parents]:
        if candidate.name.startswith("output"):
            return candidate.parent
    return None


def _candidate_map_dirs_from_processing_root(processing_root: Optional[Path]) -> List[Path]:
    if processing_root is None or not processing_root.exists():
        return []

    preferred: List[Path] = []
    for configured_input_dir in _configured_input_dirs():
        configured_path = Path(configured_input_dir)
        if configured_path.parent == processing_root:
            preferred.append(configured_path if configured_path.name == "mapfiles" else configured_path / "mapfiles")

    discovered = [
        candidate / "mapfiles"
        for candidate in sorted(processing_root.glob("input*"))
        if candidate.is_dir()
    ]
    return _dedupe_paths(preferred + discovered)


def _candidate_input_dirs_from_processing_root(processing_root: Optional[Path]) -> List[Path]:
    if processing_root is None or not processing_root.exists():
        return []

    preferred: List[Path] = []
    for configured_input_dir in _configured_input_dirs():
        configured_path = Path(configured_input_dir)
        if configured_path.parent == processing_root and configured_path.is_dir():
            preferred.append(configured_path)

    discovered = [
        candidate
        for candidate in sorted(processing_root.glob("input*"))
        if candidate.is_dir()
    ]
    return _dedupe_paths(preferred + discovered)


def find_detection_model_pt(recording_dir: Path, root_hint: Optional[Path] = None) -> Optional[str]:
    seen: set[str] = set()
    for hint in (recording_dir, root_hint):
        if hint is None:
            continue
        for input_dir in _candidate_input_dirs_from_processing_root(_infer_processing_root(hint)):
            try:
                resolved = str(input_dir.resolve())
            except OSError:
                continue
            if resolved in seen:
                continue
            seen.add(resolved)
            if not input_dir.exists():
                continue
            candidates = sorted(input_dir.glob("*.pt"))
            if not candidates:
                continue
            for cand in candidates:
                if "model" in cand.stem.lower():
                    return str(cand)
            return str(candidates[0])
    return None


def resolve_class_map(model_pt_path: Optional[str]) -> Dict[int, str]:
    if not model_pt_path or not os.path.exists(model_pt_path):
        return {}
    if REPO_ROOT is None:
        return {}
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    try:
        from nds_code.utils.step6_scenarioExtraction.formal_convert import resolve_class_mappings  # type: ignore

        id_to_name, _ = resolve_class_mappings(model_pt_path)
        return {int(k): str(v) for k, v in id_to_name.items()}
    except Exception as exc:
        log.warning("resolve class map failed for %s: %s", model_pt_path, exc)
        return {}


def get_xodr_search_dirs(start_dir: Path, root_hint: Optional[Path] = None) -> List[Path]:
    start_resolved = _normalize_search_dir(start_dir)
    root_resolved = _normalize_search_dir(root_hint)
    search_dirs: List[Path] = []

    for path in (start_resolved, root_resolved):
        search_dirs.extend(_candidate_map_dirs_from_processing_root(_infer_processing_root(path)))

    if start_resolved is not None:
        search_dirs.extend(_iter_parent_dirs(start_resolved, root_resolved))
    if root_resolved is not None:
        search_dirs.extend(_iter_parent_dirs(root_resolved))

    return _dedupe_paths(search_dirs)


def resolve_map_search(start_dir: Path, root_hint: Optional[Path] = None) -> Dict[str, Any]:
    search_dirs = get_xodr_search_dirs(start_dir, root_hint)
    xodr_path = None
    for search_dir in search_dirs:
        candidates = _collect_xodr_candidates(search_dir)
        if candidates:
            xodr_path = str(candidates[0])
            break

    return {
        "xodr": xodr_path,
        "search_dirs": [str(path) for path in search_dirs],
        "search_hint": str(search_dirs[0]) if search_dirs else "",
    }


def find_xodr(start_dir: Path, root_hint: Optional[Path] = None) -> Optional[str]:
    return resolve_map_search(start_dir, root_hint).get("xodr")


def resolve_xodr_input(path: str) -> Optional[str]:
    target = Path(path).expanduser()
    if target.is_file():
        return str(target) if target.suffix.lower() == ".xodr" else None
    if not target.is_dir():
        return None

    direct_candidates = _collect_xodr_candidates(target)
    if direct_candidates:
        return str(direct_candidates[0])

    nested_candidates = sorted(target.rglob("*.xodr"))
    if nested_candidates:
        return str(nested_candidates[0])
    return None


def scan_cases(root_path: str) -> Dict[str, Any]:
    root = Path(root_path)
    if not root.exists():
        raise FileNotFoundError(f"路径不存在: {root_path}")

    results: Dict[str, Any] = {}
    for tracks_dir in sorted(root.rglob("Tracksfiles")):
        if not tracks_dir.is_dir():
            continue
        std_files = sorted(
            path
            for path in tracks_dir.glob(f"*{STD_SUFFIX}")
            if not path.name.endswith(META_SUFFIX)
        )
        if not std_files:
            continue

        recording_dir = tracks_dir.parent
        video_name = recording_dir.name
        video_path = find_video(recording_dir)
        map_search = resolve_map_search(recording_dir, root)
        xodr_path = map_search.get("xodr")

        cases = []
        for std_path in std_files:
            base = str(std_path)[: -len(STD_SUFFIX)]
            meta_path = _pick_related_file(base, META_SUFFIX)
            raw_path = _pick_related_file(base, RAW_SUFFIX)
            cases.append(
                {
                    "name": std_path.name[: -len(STD_SUFFIX)],
                    "std": str(std_path),
                    "meta": meta_path,
                    "raw": raw_path,
                    "has_meta": bool(meta_path),
                }
            )

        existing = results.get(video_name)
        if existing:
            existing["cases"].extend(cases)
            if not existing.get("video_path"):
                existing["video_path"] = video_path
            if not existing.get("xodr_path"):
                existing["xodr_path"] = xodr_path
            if not existing.get("map_search_hint"):
                existing["map_search_hint"] = map_search.get("search_hint")
        else:
            results[video_name] = {
                "video_path": video_path,
                "xodr_path": xodr_path,
                "map_search_hint": map_search.get("search_hint"),
                "cases": cases,
            }

    return results


def _ensure_opendrive_imports():
    if REPO_ROOT is None:
        raise RuntimeError(
            "OpenDRIVE 解析依赖未配置：请设置环境变量 VRUD_VIEWER_NDS_ROOT 指向包含 "
            "nds_code/utils/step4_mapMatching/mapMatching_tools.py 的目录;否则 /api/map 不可用。"
        )
    step4_dir = REPO_ROOT / "nds_code" / "utils" / "step4_mapMatching"
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    if str(step4_dir) not in sys.path:
        sys.path.insert(0, str(step4_dir))
    try:
        from mapMatching_tools import get_all_lanes, load_xodr_and_parse  # type: ignore
    except Exception as exc:  # pragma: no cover - import guard
        raise RuntimeError(
            "无法导入 OpenDRIVE 解析依赖: %s。可继续使用 BEV / 视频对照模式 + 轨迹编辑;"
            "仅 /api/map 受影响。" % exc
        ) from exc
    return load_xodr_and_parse, get_all_lanes


def _sample_points(points: List[Tuple[float, float]], stride: int = 5) -> List[List[float]]:
    normalized = [[round(float(x), 4), round(float(y), 4)] for x, y in points]
    if len(normalized) <= stride + 2:
        return normalized
    sampled = normalized[::stride]
    if sampled[-1] != normalized[-1]:
        sampled.append(normalized[-1])
    return sampled


def _extend_bounds(all_xs: List[float], all_ys: List[float], points: List[Tuple[float, float]]) -> None:
    for x, y in points:
        all_xs.append(float(x))
        all_ys.append(float(y))


@lru_cache(maxsize=8)
def load_opendrive_map(xodr_path: str) -> Dict[str, Any]:
    load_xodr_and_parse, get_all_lanes = _ensure_opendrive_imports()
    road_network = load_xodr_and_parse(file=xodr_path)
    all_lanes = get_all_lanes(road_network, step=0.25)

    lanes: List[Dict[str, Any]] = []
    markings: List[Dict[str, Any]] = []
    all_xs: List[float] = []
    all_ys: List[float] = []

    for (road_id, section_id), section_data in all_lanes.items():
        types = section_data.get("types", {})
        reference_points = section_data.get("reference_points", {})
        center_lane_points = reference_points.get("position_center_lane") or []
        if center_lane_points:
            markings.append(
                {
                    "roadId": int(road_id),
                    "sectionId": int(section_id),
                    "kind": "centerLine",
                    "style": "center_yellow",
                    "points": _sample_points(center_lane_points, stride=2),
                }
            )
            _extend_bounds(all_xs, all_ys, center_lane_points)

        for line_key, side_key in (("lane_line_left", "left"), ("lane_line_right", "right")):
            lane_lines = section_data.get(line_key, {})
            for lane_pair, line_points in lane_lines.items():
                if not line_points:
                    continue
                inner_lane_id, outer_lane_id = lane_pair
                is_edge = str(outer_lane_id).upper() == "NAN"
                markings.append(
                    {
                        "roadId": int(road_id),
                        "sectionId": int(section_id),
                        "kind": "roadEdge" if is_edge else "laneDivider",
                        "side": side_key,
                        "innerLaneId": int(inner_lane_id),
                        "outerLaneId": None if is_edge else int(outer_lane_id),
                        "style": "solid_white" if is_edge else "dashed_white",
                        "points": _sample_points(line_points, stride=2),
                    }
                )
                _extend_bounds(all_xs, all_ys, line_points)

        for side_key, area_key in (("left", "left_lanes_area"), ("right", "right_lanes_area")):
            lane_areas = section_data.get(area_key, {})
            for lane_id, lane_area in lane_areas.items():
                inner = lane_area.get("inner") or []
                outer = lane_area.get("outer") or []
                if not inner or not outer:
                    continue
                polygon = inner + outer[::-1]
                centerline = [
                    ((point_inner[0] + point_outer[0]) / 2.0, (point_inner[1] + point_outer[1]) / 2.0)
                    for point_inner, point_outer in zip(inner, outer)
                ]
                lanes.append(
                    {
                        "roadId": int(road_id),
                        "sectionId": int(section_id),
                        "laneId": int(lane_id),
                        "side": side_key,
                        "type": types.get(lane_id, "unknown"),
                        "polygon": _sample_points(polygon, stride=4),
                        "centerline": _sample_points(centerline, stride=6),
                    }
                )
                _extend_bounds(all_xs, all_ys, polygon)

    bounds = None
    if all_xs and all_ys:
        bounds = {
            "min_x": round(float(min(all_xs)), 4),
            "max_x": round(float(max(all_xs)), 4),
            "min_y": round(float(min(all_ys)), 4),
            "max_y": round(float(max(all_ys)), 4),
        }

    return sanitize_for_json(
        {
            "path": xodr_path,
            "lane_count": len(lanes),
            "lanes": lanes,
            "markings": markings,
            "bounds": bounds,
        }
    )


def discover_case_assets(std_path: str, root_hint: Optional[str] = None) -> Dict[str, Any]:
    std_file = Path(std_path)
    if not std_file.exists():
        raise FileNotFoundError(f"标准化轨迹文件不存在: {std_path}")
    if not std_file.name.endswith(STD_SUFFIX):
        raise ValueError(f"仅支持 {STD_SUFFIX} 文件: {std_path}")

    base = str(std_file)[: -len(STD_SUFFIX)]
    recording_dir = std_file.parent.parent
    root_path = Path(root_hint) if root_hint else None
    map_search = resolve_map_search(recording_dir, root_path)
    model_pt_path = find_detection_model_pt(recording_dir, root_path)
    class_map = resolve_class_map(model_pt_path)

    return {
        "std": str(std_file),
        "meta": _pick_related_file(base, META_SUFFIX),
        "raw": _pick_related_file(base, RAW_SUFFIX),
        "video": find_video(recording_dir),
        "xodr": map_search.get("xodr"),
        "map_search_hint": map_search.get("search_hint"),
        "map_search_dirs": map_search.get("search_dirs", []),
        "recording_dir": str(recording_dir),
        "case_name": std_file.name[: -len(STD_SUFFIX)],
        "model_pt": model_pt_path,
        "class_map": class_map,
    }

