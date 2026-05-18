"""
VRUD-Viewer · 自然驾驶数据集轨迹可视化 / 纠正平台

功能：
    - 扫描标准化轨迹目录结构，自动配对 STD/META/RAW/视频/地图
    - 在前端选中轨迹后可执行：删除整条轨迹 / 裁剪轨迹起止帧
    - 对整个 STD_TRK 文件可裁剪整体时长（仅保留指定帧区间）
    - 保存修改时把原文件备份为 *.bak（首次保存才创建），然后替换原文件
    - 回退分两层：撤销前端未保存的批次 / 从 *.bak 恢复磁盘文件
"""

from __future__ import annotations

import logging
import os
import shutil
import sys
import time
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import quote

import numpy as np
import pandas as pd
from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .helpers import (  # type: ignore
    META_SUFFIX,
    RAW_SUFFIX,
    STD_SUFFIX,
    _pick_related_file,
    discover_case_assets as _vendor_discover_case_assets,  # 不直接用，但避免 helper 被 unused-import 警告剪掉
    find_detection_model_pt,
    find_video,
    get_video_info,
    load_opendrive_map,
    load_std_meta_cached,
    load_std_trk_cached,
    resolve_class_map,
    resolve_map_search,
    resolve_meter_per_pixel,
    resolve_xodr_input,
    sanitize_for_json,
    scan_cases,
)
_ = _vendor_discover_case_assets  # keep import alive


# ----- 性能优化：避免重复 torch.load .pt 模型 ----- #
@lru_cache(maxsize=16)
def _resolve_class_map_cached(model_pt_path: Optional[str]) -> Tuple[Tuple[int, str], ...]:
    if not model_pt_path:
        return tuple()
    return tuple(resolve_class_map(model_pt_path).items())


def _discover_case_assets(std_path: str, root_hint: Optional[str] = None) -> Dict[str, Any]:
    """与 web_data_check.discover_case_assets 等价，但 class_map 走本地缓存，
    避免每次切 case 都重新 torch.load 同一个 .pt 模型。"""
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
    class_map = dict(_resolve_class_map_cached(model_pt_path))

    ego_info: Optional[Dict[str, Any]] = None
    ego_path = std_file.parent / "ego.json"
    if ego_path.exists():
        try:
            import json as _json

            with ego_path.open("r", encoding="utf-8") as fp:
                ego_info = _json.load(fp)
        except Exception as exc:
            log.warning("failed to read ego.json (%s): %s", ego_path, exc)

    # vttc per-frame events, used by the front-end to:
    #   (a) modulate halo color (interaction_type) + intensity (vttc/criticality)
    #   (b) display a switchable per-TP label (VTTC / criticality / THW / PET / distance / heading_diff)
    # layout: scenario_dir/events.csv, where scenario_dir = std_file.parent.parent
    # Extractor emits at most one row per (frame, ego, tp), so we keep that row as-is.
    vttc_events: Optional[Dict[str, Any]] = None
    events_path = std_file.parent.parent / "events.csv"
    if events_path.exists():
        try:
            import csv as _csv

            numeric_fields = (
                "vttc_s", "distance_m", "criticality_s", "thw_s", "pet_s",
                "heading_diff_deg", "rel_speed_mps", "min_pred_dist_m",
                "time_to_min_dist_s", "min_approach_m",
            )

            def _to_float(v: Any) -> Optional[float]:
                if v is None or v == "":
                    return None
                try:
                    f = float(v)
                except (TypeError, ValueError):
                    return None
                if f != f:  # NaN
                    return None
                return f

            by_frame: Dict[str, Dict[str, Dict[str, Any]]] = {}
            with events_path.open("r", encoding="utf-8", newline="") as fp:
                reader = _csv.DictReader(fp)
                for row in reader:
                    try:
                        f = str(int(float(row["frame"])))
                        tp = str(int(float(row["tp_id"])))
                    except (TypeError, ValueError, KeyError):
                        continue
                    entry: Dict[str, Any] = {}
                    for key in numeric_fields:
                        v = _to_float(row.get(key))
                        if v is not None:
                            entry[key] = v
                    itype = (row.get("interaction_type") or "").strip()
                    if itype:
                        entry["interaction_type"] = itype
                    bucket = by_frame.setdefault(f, {})
                    cur = bucket.get(tp)
                    # safety net: if a duplicate (frame, tp) ever sneaks in, keep the more critical row
                    if cur is None:
                        bucket[tp] = entry
                    else:
                        cur_crit = cur.get("criticality_s", cur.get("vttc_s", float("inf")))
                        new_crit = entry.get("criticality_s", entry.get("vttc_s", float("inf")))
                        if new_crit < cur_crit:
                            bucket[tp] = entry
            vttc_events = by_frame
        except Exception as exc:
            log.warning("failed to parse events.csv (%s): %s", events_path, exc)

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
        "ego_info": ego_info,
        "vttc_events": vttc_events,
    }

app = FastAPI(title="自然驾驶数据集标准化轨迹纠正平台")
log = logging.getLogger("web_data_correct")
log.setLevel(logging.INFO)
if not log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("%(asctime)s [%(name)s] %(message)s", datefmt="%H:%M:%S"))
    log.addHandler(_h)
    log.propagate = False

BACKUP_SUFFIX = ".bak"

META_INT_COLUMNS = {
    "id",
    "class",
    "initialFrame",
    "finalFrame",
    "numFrames",
    "numLaneChanges",
}


# ---------- 操作模型 ---------- #

class CreateTrackPoint(BaseModel):
    frame: int
    x: float
    y: float
    heading: Optional[float] = None  # 度；缺省 = 由相邻关键点位移方向推断


class Operation(BaseModel):
    type: str = Field(
        ...,
        description="delete_track / trim_track / trim_file / edit_heading_interp / merge_tracks / trim_xy_bounds / edit_class / create_track / extend_track",
    )
    track_id: Optional[int] = None
    start_frame: Optional[int] = None
    end_frame: Optional[int] = None
    source_id: Optional[int] = None  # merge_tracks: 被合并进 track_id 的另一条
    key_frames: Optional[List[int]] = None  # edit_heading_interp: 中间关键帧（严格在 start/end 之间）
    key_headings: Optional[List[Optional[float]]] = None  # edit_heading_interp: 与 key_frames 对齐的自定义角度（度），None=用原值
    start_heading: Optional[float] = None  # edit_heading_interp: 自定义起始帧目标角度（度，覆写原值）
    end_heading: Optional[float] = None  # edit_heading_interp: 自定义结束帧目标角度（度，覆写原值）
    # trim_xy_bounds: 仅保留 (x,y) 在 [x_min, x_max] × [y_min, y_max] 之内的所有轨迹行；缺省侧不限制
    x_min: Optional[float] = None
    x_max: Optional[float] = None
    y_min: Optional[float] = None
    y_max: Optional[float] = None
    class_id: Optional[int] = None  # edit_class / create_track: class 列写入值
    # create_track: 一组关键点（frame, x, y, heading?），相邻关键点之间按线性插值生成所有中间帧
    points: Optional[List[CreateTrackPoint]] = None
    width: Optional[float] = None    # create_track: 新车体宽度（米）
    height: Optional[float] = None   # create_track: 新车体长度（米）


class CorrectRequest(BaseModel):
    std_path: str
    operations: List[Operation] = Field(default_factory=list)
    fps: Optional[float] = None  # create_track 用来计算 lonVelocity / latVelocity / acceleration；缺省 30


class RestoreRequest(BaseModel):
    std_path: str


# ---------- 文件相关辅助 ---------- #

def _meta_path_for(std_path: str) -> Optional[str]:
    if not std_path.endswith(STD_SUFFIX):
        return None
    base = std_path[: -len(STD_SUFFIX)]
    candidate = base + META_SUFFIX
    return candidate if os.path.exists(candidate) else None


def _backup_path(path: str) -> str:
    return path + BACKUP_SUFFIX


def _ensure_backup(path: str) -> None:
    """首次保存时创建 *.bak；已存在则保留原备份不动。"""
    if not os.path.exists(path):
        return
    backup = _backup_path(path)
    if not os.path.exists(backup):
        shutil.copy2(path, backup)


# ---------- 操作应用：返回新 DataFrame ---------- #

def _apply_operations(
    std_df: pd.DataFrame,
    meta_df: Optional[pd.DataFrame],
    operations: List[Operation],
    fps: Optional[float] = None,
) -> Tuple[pd.DataFrame, Optional[pd.DataFrame], Dict[str, Any]]:
    if "id" not in std_df.columns or "frame" not in std_df.columns:
        raise ValueError("STD_TRK 文件缺少必需的 id / frame 列")

    df = std_df.copy()
    df["id"] = pd.to_numeric(df["id"], errors="coerce").astype("Int64")
    df["frame"] = pd.to_numeric(df["frame"], errors="coerce").astype("Int64")
    df = df.dropna(subset=["id", "frame"]).copy()

    deleted_ids: List[int] = []
    trimmed_tracks: Dict[int, Tuple[Optional[int], Optional[int]]] = {}
    file_trim: Optional[Tuple[Optional[int], Optional[int]]] = None
    heading_edited: List[Dict[str, int]] = []
    merges: List[Dict[str, int]] = []
    xy_bounds_applied: List[Dict[str, Optional[float]]] = []
    class_edits: List[Dict[str, int]] = []
    created_tracks: List[Dict[str, Any]] = []
    extended_tracks: List[Dict[str, Any]] = []
    class_overrides: Dict[int, int] = {}  # 最终每条 track 的目标 class（resolved tid -> new class_id）
    # 链式 merge 别名：被并入的 ID -> 它最终的 keep。用于解析后续 op 中仍引用旧 ID 的情况
    # 例如：merge(142,181) 后 #181 在 df 中已不存在；若用户接着 merge(181,205)，
    # 这里把 keep=181 解析到 142，得到等价的 merge(142,205)。
    merge_alias: Dict[int, int] = {}

    def _resolve_alias(tid: int) -> int:
        seen = {tid}
        while tid in merge_alias and merge_alias[tid] not in seen:
            tid = merge_alias[tid]
            seen.add(tid)
        return tid

    for op in operations:
        if op.type == "delete_track":
            if op.track_id is None:
                raise ValueError("delete_track 缺少 track_id")
            tid = _resolve_alias(int(op.track_id))
            mask = df["id"].astype("Int64") == tid
            removed = int(mask.sum())
            df = df.loc[~mask].copy()
            if removed > 0 and tid not in deleted_ids:
                deleted_ids.append(tid)

        elif op.type == "trim_track":
            if op.track_id is None:
                raise ValueError("trim_track 缺少 track_id")
            tid = _resolve_alias(int(op.track_id))
            mask = df["id"].astype("Int64") == tid
            if op.start_frame is not None:
                mask_drop = mask & (df["frame"].astype("Int64") < int(op.start_frame))
                df = df.loc[~mask_drop].copy()
            if op.end_frame is not None:
                mask = df["id"].astype("Int64") == tid  # mask 因索引变化重算
                mask_drop = mask & (df["frame"].astype("Int64") > int(op.end_frame))
                df = df.loc[~mask_drop].copy()
            trimmed_tracks[tid] = (op.start_frame, op.end_frame)

        elif op.type == "trim_file":
            if op.start_frame is not None:
                df = df.loc[df["frame"].astype("Int64") >= int(op.start_frame)].copy()
            if op.end_frame is not None:
                df = df.loc[df["frame"].astype("Int64") <= int(op.end_frame)].copy()
            file_trim = (op.start_frame, op.end_frame)

        elif op.type == "trim_xy_bounds":
            if "x" not in df.columns or "y" not in df.columns:
                raise ValueError("STD 文件中没有 x/y 列，无法做坐标范围筛除")
            xs = pd.to_numeric(df["x"], errors="coerce")
            ys = pd.to_numeric(df["y"], errors="coerce")
            mask = pd.Series(True, index=df.index)
            if op.x_min is not None:
                mask &= xs >= float(op.x_min)
            if op.x_max is not None:
                mask &= xs <= float(op.x_max)
            if op.y_min is not None:
                ys_mask = ys >= float(op.y_min)
                mask &= ys_mask
            if op.y_max is not None:
                mask &= ys <= float(op.y_max)
            df = df.loc[mask].copy()
            xy_bounds_applied.append({
                "x_min": op.x_min, "x_max": op.x_max,
                "y_min": op.y_min, "y_max": op.y_max,
            })

        elif op.type == "edit_heading_interp":
            if op.track_id is None:
                raise ValueError("edit_heading_interp 缺少 track_id")
            resolved_tid = _resolve_alias(int(op.track_id))
            op_eff = op.model_copy(update={"track_id": resolved_tid}) if resolved_tid != int(op.track_id) else op
            df = _apply_heading_interp(df, op_eff)
            heading_edited.append({
                "track_id": resolved_tid,
                "start_frame": int(op.start_frame),
                "end_frame": int(op.end_frame),
            })

        elif op.type == "edit_class":
            if op.track_id is None:
                raise ValueError("edit_class 缺少 track_id")
            if op.class_id is None:
                raise ValueError("edit_class 缺少 class_id")
            tid = _resolve_alias(int(op.track_id))
            new_cid = int(op.class_id)
            if "class" not in df.columns:
                df["class"] = pd.NA
            mask = df["id"].astype("Int64") == tid
            df.loc[mask, "class"] = new_cid
            class_overrides[tid] = new_cid
            class_edits.append({"track_id": tid, "class_id": new_cid})

        elif op.type == "create_track":
            df, new_id = _apply_create_track(df, op, fps or 30.0)
            created_tracks.append({
                "track_id": new_id,
                "class_id": int(op.class_id) if op.class_id is not None else None,
                "start_frame": int(op.points[0].frame) if op.points else None,
                "end_frame":   int(op.points[-1].frame) if op.points else None,
                "num_points":  len(op.points or []),
            })

        elif op.type == "extend_track":
            if op.track_id is None:
                raise ValueError("extend_track 缺少 track_id")
            tid = _resolve_alias(int(op.track_id))
            op_eff = op.model_copy(update={"track_id": tid}) if tid != int(op.track_id) else op
            df, summary_ext = _apply_extend_track(df, op_eff, fps or 30.0)
            extended_tracks.append({
                "track_id": tid,
                "forward_frames": summary_ext.get("forward_frames", []),
                "backward_frames": summary_ext.get("backward_frames", []),
            })

        elif op.type == "merge_tracks":
            if op.track_id is None or op.source_id is None:
                raise ValueError("merge_tracks 需要 track_id (保留) 和 source_id (合并源)")
            raw_kid = int(op.track_id)
            raw_sid = int(op.source_id)
            kid = _resolve_alias(raw_kid)
            sid = _resolve_alias(raw_sid)
            if kid == sid:
                # 两者已属同一组，跳过；记录原始意图供 summary 使用
                merges.append({"keep_id": raw_kid, "source_id": raw_sid})
            else:
                df = _apply_merge_tracks(df, kid, sid)
                merge_alias[raw_sid] = kid
                merge_alias[sid] = kid  # 若 raw_sid 已经被别名过，把别名的根也指向 kid
                if raw_sid not in deleted_ids:
                    deleted_ids.append(raw_sid)
                merges.append({"keep_id": kid, "source_id": raw_sid})

        else:
            raise ValueError(f"未知操作类型: {op.type}")

    df = df.reset_index(drop=True)

    new_meta: Optional[pd.DataFrame] = None
    if meta_df is not None and "id" in meta_df.columns:
        new_meta = _rebuild_meta(meta_df, df, deleted_ids)
        # 把类别改写也同步到 meta（meta 中每个 id 一行 class）
        if class_overrides and new_meta is not None and "class" in new_meta.columns:
            for tid, new_cid in class_overrides.items():
                mask = pd.to_numeric(new_meta["id"], errors="coerce").astype("Int64") == tid
                new_meta.loc[mask, "class"] = new_cid
        # 新建轨迹：META 里没有 id 行，按新 STD 内容补一条
        if created_tracks and new_meta is not None and len(df):
            new_meta = _append_meta_for_created_tracks(new_meta, df, created_tracks, fps or 30.0)

    summary = {
        "deleted_track_ids": deleted_ids,
        "trimmed_track_ids": list(trimmed_tracks.keys()),
        "file_trim": list(file_trim) if file_trim else None,
        "heading_edited_ids": [item["track_id"] for item in heading_edited],
        "heading_edits": heading_edited,
        "merges": merges,
        "xy_bounds": xy_bounds_applied,
        "class_edits": class_edits,
        "created_tracks": created_tracks,
        "extended_tracks": extended_tracks,
        "remaining_rows": int(len(df)),
        "remaining_tracks": int(df["id"].nunique()) if len(df) else 0,
    }
    return df, new_meta, summary


def _apply_create_track(
    df: pd.DataFrame,
    op: Operation,
    fps: float,
) -> Tuple[pd.DataFrame, int]:
    """从一组关键点 (frame, x, y, heading?) 生成一条新轨迹。
    相邻关键点之间按线性插值得到每一帧的 (x, y, heading)；
    lonVelocity / latVelocity / lonAcceleration / latAcceleration 在生成的 (x, y, heading) 上做有限差分；
    width / height / class 由 op 提供；其余列（laneId / interaction ids / dhw / thw / ttc）填空。
    返回 (新 df, 新 track 的 id)。
    """
    import math

    if not op.points or len(op.points) < 2:
        raise ValueError("create_track 至少需要 2 个关键点")
    if op.class_id is None:
        raise ValueError("create_track 缺少 class_id")
    if op.width is None or op.height is None or op.width <= 0 or op.height <= 0:
        raise ValueError("create_track 需要正数 width / height")

    pts: Dict[int, "CreateTrackPoint"] = {}
    for p in op.points:
        try:
            f = int(p.frame)
        except (TypeError, ValueError):
            continue
        pts[f] = p
    if len(pts) < 2:
        raise ValueError("create_track 去重后关键点不足 2 个")
    frames_sorted = sorted(pts.keys())

    # 新 id = 当前最大 id + 1（从 1 起）
    if len(df) and "id" in df.columns:
        max_id_series = pd.to_numeric(df["id"], errors="coerce").dropna()
        new_id = int(max_id_series.max()) + 1 if len(max_id_series) else 1
    else:
        new_id = 1

    # 为每个关键点解析 heading：缺省 = 与下一/上一关键点连线方向（compass：0=+y, 90=+x, CW）
    def _heading_from_dir(dx: float, dy: float) -> float:
        if dx == 0 and dy == 0:
            return 0.0
        return math.degrees(math.atan2(dx, dy)) % 360.0

    headings: Dict[int, float] = {}
    sorted_pt_list = [pts[f] for f in frames_sorted]
    for i, p in enumerate(sorted_pt_list):
        if p.heading is not None:
            headings[frames_sorted[i]] = float(p.heading) % 360.0
        elif i + 1 < len(sorted_pt_list):
            nxt = sorted_pt_list[i + 1]
            headings[frames_sorted[i]] = _heading_from_dir(nxt.x - p.x, nxt.y - p.y)
        elif i > 0:
            prv = sorted_pt_list[i - 1]
            headings[frames_sorted[i]] = _heading_from_dir(p.x - prv.x, p.y - prv.y)
        else:
            headings[frames_sorted[i]] = 0.0

    # 在 [f0, f1] 上逐帧线性插值 (x, y, heading)
    f0 = frames_sorted[0]
    f1 = frames_sorted[-1]
    seg_idx = 0
    rows: List[Dict[str, Any]] = []
    for f in range(f0, f1 + 1):
        while seg_idx + 1 < len(frames_sorted) - 1 and f > frames_sorted[seg_idx + 1]:
            seg_idx += 1
        ka = frames_sorted[seg_idx]
        kb = frames_sorted[seg_idx + 1]
        pa = pts[ka]
        pb = pts[kb]
        ha = headings[ka]
        hb = headings[kb]
        denom = float(kb - ka) if kb != ka else 1.0
        t = (f - ka) / denom
        delta_h = ((hb - ha + 540.0) % 360.0) - 180.0
        rows.append({
            "frame": int(f),
            "x":     pa.x + (pb.x - pa.x) * t,
            "y":     pa.y + (pb.y - pa.y) * t,
            "heading": (ha + delta_h * t) % 360.0,
        })

    # 速度 / 加速度：在生成的 (x, y, heading) 上做有限差分（中心 + 单边端点）
    n = len(rows)
    for i in range(n):
        if n == 1:
            vx = vy = 0.0
        elif i == 0:
            vx = (rows[1]["x"] - rows[0]["x"]) * fps
            vy = (rows[1]["y"] - rows[0]["y"]) * fps
        elif i == n - 1:
            vx = (rows[-1]["x"] - rows[-2]["x"]) * fps
            vy = (rows[-1]["y"] - rows[-2]["y"]) * fps
        else:
            vx = (rows[i + 1]["x"] - rows[i - 1]["x"]) * (fps / 2.0)
            vy = (rows[i + 1]["y"] - rows[i - 1]["y"]) * (fps / 2.0)
        h_rad = math.radians(rows[i]["heading"])
        # 与现有数据约定一致：lon = vx*sin(h) + vy*cos(h); lat = vx*cos(h) - vy*sin(h)
        rows[i]["lonVelocity"] = vx * math.sin(h_rad) + vy * math.cos(h_rad)
        rows[i]["latVelocity"] = vx * math.cos(h_rad) - vy * math.sin(h_rad)
    for i in range(n):
        if n == 1:
            la = ay = 0.0
        elif i == 0:
            la = (rows[1]["lonVelocity"] - rows[0]["lonVelocity"]) * fps
            ay = (rows[1]["latVelocity"] - rows[0]["latVelocity"]) * fps
        elif i == n - 1:
            la = (rows[-1]["lonVelocity"] - rows[-2]["lonVelocity"]) * fps
            ay = (rows[-1]["latVelocity"] - rows[-2]["latVelocity"]) * fps
        else:
            la = (rows[i + 1]["lonVelocity"] - rows[i - 1]["lonVelocity"]) * (fps / 2.0)
            ay = (rows[i + 1]["latVelocity"] - rows[i - 1]["latVelocity"]) * (fps / 2.0)
        rows[i]["lonAcceleration"] = la
        rows[i]["latAcceleration"] = ay

    fill = pd.DataFrame(rows)
    fill["id"] = new_id
    fill["width"] = float(op.width)
    fill["height"] = float(op.height)
    fill["class"] = int(op.class_id)

    # 列对齐：以 df 为准；df 中存在但 fill 没填的列补 NA
    for col in df.columns:
        if col not in fill.columns:
            fill[col] = pd.NA
    extra = [c for c in fill.columns if c not in df.columns]
    if extra:
        fill = fill.drop(columns=extra)
    fill = fill[df.columns]

    # 数值列保留 4 位（与现有 STD 风格一致；class / laneId / *Id 保持原样整数感）
    int_like_cols = {"id", "frame", "class", "laneId",
                     "precedingId", "followingId",
                     "leftPrecedingId", "leftAlongsideId", "leftFollowingId",
                     "rightPrecedingId", "rightAlongsideId", "rightFollowingId"}
    for col in fill.columns:
        if col in int_like_cols:
            continue
        if pd.api.types.is_numeric_dtype(fill[col]):
            fill[col] = pd.to_numeric(fill[col], errors="coerce").round(4)

    df = pd.concat([df, fill], ignore_index=True)
    return df, new_id


def _apply_extend_track(
    df: pd.DataFrame,
    op: Operation,
    fps: float,
) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """把若干"超出现有轨迹时间范围"的关键点接到目标轨迹的前/后端：
        - frame > finalFrame → 向后补；frame < initialFrame → 向前补；
        - 两端各以"现有轨迹边界帧的 (x, y, heading)"作为隐式锚点（不重写已有行），
          锚点 + 用户关键点之间按线性插值；
        - width / height / class 沿用现有轨迹的最后/首帧值；
        - 速度/加速度对新生成的每一帧用 fps 做有限差分，需要时用锚点作为邻居以保持平滑。
    """
    import math

    if op.track_id is None:
        raise ValueError("extend_track 缺少 track_id")
    if not op.points or len(op.points) < 1:
        raise ValueError("extend_track 至少需要 1 个关键点")

    tid = int(op.track_id)
    track_mask = df["id"].astype("Int64") == tid
    sub = df.loc[track_mask].copy()
    if sub.empty:
        raise ValueError(f"轨迹 #{tid} 不存在")
    sub["frame"] = pd.to_numeric(sub["frame"], errors="coerce").astype("Int64")
    sub = sub.dropna(subset=["frame"]).sort_values("frame").reset_index(drop=True)
    initial = int(sub["frame"].iloc[0])
    final = int(sub["frame"].iloc[-1])

    # 用户关键点按方向归类，剔除落在现有 [initial, final] 内的（避免覆写既有数据）
    forward_inputs: List["CreateTrackPoint"] = []
    backward_inputs: List["CreateTrackPoint"] = []
    for p in op.points:
        try:
            f = int(p.frame)
        except (TypeError, ValueError):
            continue
        if f > final:
            forward_inputs.append(p)
        elif f < initial:
            backward_inputs.append(p)
        else:
            raise ValueError(
                f"关键点 frame={f} 落在 #{tid} 现有帧范围 [{initial}, {final}] 内；补全只接受范围外的帧"
            )
    if not forward_inputs and not backward_inputs:
        raise ValueError("extend_track 没有可用关键点（全部落在现有帧范围内）")

    # 沿用现有 width / height / class
    def _scalar(col: str) -> Any:
        if col not in sub.columns:
            return None
        # 用边界行（向后补用最后一行；向前补用第一行）的值
        return sub[col].iloc[-1] if col in {"width", "height", "class"} else None
    width_v = _scalar("width")
    height_v = _scalar("height")
    class_v = _scalar("class")
    width_f = float(width_v) if pd.notna(width_v) else 1.96
    height_f = float(height_v) if pd.notna(height_v) else 5.0
    class_i = int(class_v) if pd.notna(class_v) else 0

    # 与 create_track 共享：缺省 heading = "指向下一关键点"
    def _heading_from_dir(dx: float, dy: float) -> float:
        if dx == 0 and dy == 0:
            return 0.0
        return math.degrees(math.atan2(dx, dy)) % 360.0

    def _resolve_heads(seq: List["CreateTrackPoint"]) -> List[float]:
        out: List[float] = []
        for i, p in enumerate(seq):
            if p.heading is not None:
                out.append(float(p.heading) % 360.0)
            elif i + 1 < len(seq):
                nxt = seq[i + 1]
                out.append(_heading_from_dir(nxt.x - p.x, nxt.y - p.y))
            elif i > 0:
                prv = seq[i - 1]
                out.append(_heading_from_dir(p.x - prv.x, p.y - prv.y))
            else:
                out.append(0.0)
        return out

    new_rows: List[Dict[str, Any]] = []
    forward_frames: List[int] = []
    backward_frames: List[int] = []

    def _segment_interp(keys_f: List[int], keys_x: List[float], keys_y: List[float], keys_h: List[float],
                        emit_range: Iterable[int]) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        seg = 0
        for f in emit_range:
            while seg + 1 < len(keys_f) - 1 and f > keys_f[seg + 1]:
                seg += 1
            ka, kb = keys_f[seg], keys_f[seg + 1]
            denom = float(kb - ka) if kb != ka else 1.0
            t = (f - ka) / denom
            x = keys_x[seg] + (keys_x[seg + 1] - keys_x[seg]) * t
            y = keys_y[seg] + (keys_y[seg + 1] - keys_y[seg]) * t
            ha, hb = keys_h[seg], keys_h[seg + 1]
            delta_h = ((hb - ha + 540.0) % 360.0) - 180.0
            h = (ha + delta_h * t) % 360.0
            rows.append({"frame": int(f), "x": x, "y": y, "heading": h})
        return rows

    # ---- 向后补（forward）：现有 finalFrame 作锚点，新帧 = [final+1, max_user] ----
    if forward_inputs:
        forward_inputs.sort(key=lambda p: p.frame)
        anchor_row = sub.iloc[-1]
        anchor_h = float(anchor_row["heading"]) if "heading" in sub.columns and pd.notna(anchor_row.get("heading")) else 0.0
        anchor_pt = type("Pt", (), {"frame": final, "x": float(anchor_row["x"]),
                                    "y": float(anchor_row["y"]), "heading": anchor_h})
        seq = [anchor_pt] + list(forward_inputs)
        keys_f = [p.frame for p in seq]
        keys_x = [p.x for p in seq]
        keys_y = [p.y for p in seq]
        keys_h = _resolve_heads(seq)
        # 锚点本身不重复 emit（已在 df 中存在）
        emit = range(final + 1, forward_inputs[-1].frame + 1)
        seg_rows = _segment_interp(keys_f, keys_x, keys_y, keys_h, emit)
        # 速度 / 加速度：把锚点行作为"i=-1"的邻居，确保接缝平滑
        chain = [{"frame": final, "x": keys_x[0], "y": keys_y[0], "heading": keys_h[0]}] + seg_rows
        _fill_kinematics_inplace(chain, fps)
        # 锚点的 lon/lat/acc 不写回 df，只用 chain[1:] 作为新增行
        for r in chain[1:]:
            r["id"] = tid
            r["width"] = width_f
            r["height"] = height_f
            r["class"] = class_i
            new_rows.append(r)
            forward_frames.append(r["frame"])

    # ---- 向前补（backward）：现有 initialFrame 作锚点，新帧 = [min_user, initial-1] ----
    if backward_inputs:
        backward_inputs.sort(key=lambda p: p.frame)  # 时间升序
        anchor_row = sub.iloc[0]
        anchor_h = float(anchor_row["heading"]) if "heading" in sub.columns and pd.notna(anchor_row.get("heading")) else 0.0
        anchor_pt = type("Pt", (), {"frame": initial, "x": float(anchor_row["x"]),
                                    "y": float(anchor_row["y"]), "heading": anchor_h})
        seq = list(backward_inputs) + [anchor_pt]
        keys_f = [p.frame for p in seq]
        keys_x = [p.x for p in seq]
        keys_y = [p.y for p in seq]
        keys_h = _resolve_heads(seq)
        emit = range(backward_inputs[0].frame, initial)  # 不含 initial
        seg_rows = _segment_interp(keys_f, keys_x, keys_y, keys_h, emit)
        chain = seg_rows + [{"frame": initial, "x": keys_x[-1], "y": keys_y[-1], "heading": keys_h[-1]}]
        _fill_kinematics_inplace(chain, fps)
        for r in chain[:-1]:
            r["id"] = tid
            r["width"] = width_f
            r["height"] = height_f
            r["class"] = class_i
            new_rows.append(r)
            backward_frames.append(r["frame"])

    if not new_rows:
        return df, {"forward_frames": [], "backward_frames": []}

    fill = pd.DataFrame(new_rows)
    # 列对齐：以 df 为准
    for col in df.columns:
        if col not in fill.columns:
            fill[col] = pd.NA
    extra = [c for c in fill.columns if c not in df.columns]
    if extra:
        fill = fill.drop(columns=extra)
    fill = fill[df.columns]
    int_like_cols = {"id", "frame", "class", "laneId",
                     "precedingId", "followingId",
                     "leftPrecedingId", "leftAlongsideId", "leftFollowingId",
                     "rightPrecedingId", "rightAlongsideId", "rightFollowingId"}
    for col in fill.columns:
        if col in int_like_cols:
            continue
        if pd.api.types.is_numeric_dtype(fill[col]):
            fill[col] = pd.to_numeric(fill[col], errors="coerce").round(4)

    df = pd.concat([df, fill], ignore_index=True)
    return df, {
        "forward_frames": forward_frames,
        "backward_frames": backward_frames,
    }


def _fill_kinematics_inplace(rows: List[Dict[str, Any]], fps: float) -> None:
    """把一段连续帧序列 [{frame, x, y, heading}, ...] 原地填上 lon/lat Velocity + Acceleration。
    用中心差分 + 单边端点。与 _apply_create_track 完全同款约定（lon = vx·sin h + vy·cos h）。"""
    import math
    n = len(rows)
    for i in range(n):
        if n == 1:
            vx = vy = 0.0
        elif i == 0:
            vx = (rows[1]["x"] - rows[0]["x"]) * fps
            vy = (rows[1]["y"] - rows[0]["y"]) * fps
        elif i == n - 1:
            vx = (rows[-1]["x"] - rows[-2]["x"]) * fps
            vy = (rows[-1]["y"] - rows[-2]["y"]) * fps
        else:
            vx = (rows[i + 1]["x"] - rows[i - 1]["x"]) * (fps / 2.0)
            vy = (rows[i + 1]["y"] - rows[i - 1]["y"]) * (fps / 2.0)
        h_rad = math.radians(rows[i]["heading"])
        rows[i]["lonVelocity"] = vx * math.sin(h_rad) + vy * math.cos(h_rad)
        rows[i]["latVelocity"] = vx * math.cos(h_rad) - vy * math.sin(h_rad)
    for i in range(n):
        if n == 1:
            la = ay = 0.0
        elif i == 0:
            la = (rows[1]["lonVelocity"] - rows[0]["lonVelocity"]) * fps
            ay = (rows[1]["latVelocity"] - rows[0]["latVelocity"]) * fps
        elif i == n - 1:
            la = (rows[-1]["lonVelocity"] - rows[-2]["lonVelocity"]) * fps
            ay = (rows[-1]["latVelocity"] - rows[-2]["latVelocity"]) * fps
        else:
            la = (rows[i + 1]["lonVelocity"] - rows[i - 1]["lonVelocity"]) * (fps / 2.0)
            ay = (rows[i + 1]["latVelocity"] - rows[i - 1]["latVelocity"]) * (fps / 2.0)
        rows[i]["lonAcceleration"] = la
        rows[i]["latAcceleration"] = ay


def _apply_heading_interp(df: pd.DataFrame, op: Operation) -> pd.DataFrame:
    """对指定 track 在 [start_frame, end_frame] 之间线性插值 heading。
    锚点序列 = [start_frame] + 排序去重后的 key_frames + [end_frame]，
    相邻锚点之间的中间帧按角度最短路径线性插值；锚点帧 heading 保留不变。
    只改 heading 列，不影响其他字段。"""
    if op.track_id is None or op.start_frame is None or op.end_frame is None:
        raise ValueError("edit_heading_interp 需要 track_id / start_frame / end_frame")
    if "heading" not in df.columns:
        raise ValueError("STD 文件中没有 heading 列，无法进行插值")
    tid = int(op.track_id)
    sf = int(op.start_frame)
    ef = int(op.end_frame)
    if ef <= sf:
        raise ValueError("edit_heading_interp 要求 end_frame > start_frame")
    # 中间关键帧：严格在 (sf, ef) 之间，去重并排序；可选自定义角度（与 key_frames 平行）
    raw_keys = list(op.key_frames or [])
    raw_headings = list(op.key_headings or [])
    key_h_map: Dict[int, float] = {}
    valid_keys: List[int] = []
    for i, k in enumerate(raw_keys):
        try:
            kf = int(k)
        except (TypeError, ValueError):
            continue
        if not (sf < kf < ef):
            continue
        valid_keys.append(kf)
        if i < len(raw_headings) and raw_headings[i] is not None:
            try:
                key_h_map[kf] = float(raw_headings[i]) % 360.0
            except (TypeError, ValueError):
                pass
    keys = sorted(set(valid_keys))

    track_mask = df["id"].astype("Int64") == tid
    sub = df.loc[track_mask, ["frame", "heading"]].copy()
    if sub.empty:
        raise ValueError(f"轨迹 #{tid} 不存在")
    sub["frame"] = sub["frame"].astype(int)
    sub = sub.set_index("frame")

    anchors = [sf] + keys + [ef]
    anchor_h: Dict[int, float] = {}
    for a in anchors:
        if a not in sub.index:
            raise ValueError(f"轨迹 #{tid} 在锚点帧 {a} 没有数据，无法作为锚点")
        v = float(sub.at[a, "heading"])
        if np.isnan(v):
            raise ValueError(f"轨迹 #{tid} 在锚点帧 {a} 的 heading 为空，无法插值")
        anchor_h[a] = v
    # 中间关键帧自定义角度：覆写 anchor_h 并把该关键帧 df 中的 heading 也写成新值
    for kf, hv in key_h_map.items():
        anchor_h[kf] = hv
        kf_mask = (df["id"].astype("Int64") == tid) & (df["frame"].astype("Int64") == kf)
        df.loc[kf_mask, "heading"] = round(hv, 4)
    # 起始帧目标角度覆写
    if op.start_heading is not None:
        new_start = float(op.start_heading) % 360.0
        anchor_h[sf] = new_start
        sf_mask = (df["id"].astype("Int64") == tid) & (df["frame"].astype("Int64") == sf)
        df.loc[sf_mask, "heading"] = round(new_start, 4)
    # 结束帧目标角度覆写（用户自定义），并把 ef 那一行的 heading 也写成新值
    if op.end_heading is not None:
        new_end = float(op.end_heading) % 360.0
        anchor_h[ef] = new_end
        ef_mask = (df["id"].astype("Int64") == tid) & (df["frame"].astype("Int64") == ef)
        df.loc[ef_mask, "heading"] = round(new_end, 4)

    for i in range(len(anchors) - 1):
        a0 = anchors[i]
        a1 = anchors[i + 1]
        h0 = anchor_h[a0]
        h1 = anchor_h[a1]
        delta = ((h1 - h0 + 540.0) % 360.0) - 180.0
        in_range = (
            (df["id"].astype("Int64") == tid)
            & (df["frame"].astype("Int64") > a0)
            & (df["frame"].astype("Int64") < a1)
        )
        if int(in_range.sum()) == 0:
            continue
        frames_arr = df.loc[in_range, "frame"].astype(int).to_numpy()
        t = (frames_arr - a0) / float(a1 - a0)
        new_h = (h0 + delta * t) % 360.0
        df.loc[in_range, "heading"] = new_h.round(4)
    return df


# 离散标签型整数列：合并补帧时不做线性插值，沿用早端值
MERGE_DISCRETE_COLS = {
    "class", "laneId",
    "precedingId", "followingId",
    "leftPrecedingId", "leftAlongsideId", "leftFollowingId",
    "rightPrecedingId", "rightAlongsideId", "rightFollowingId",
}


def _apply_merge_tracks(df: pd.DataFrame, keep_id: int, source_id: int) -> pd.DataFrame:
    """把 source_id 的所有帧并入 keep_id：
        - source 与 keep 时间重叠的帧丢弃 source（keep 优先）
        - source 帧改名到 keep_id；class 列覆写为 keep 的类别
        - 合并后 keep 时间序列上原本无观测的间隔帧，按线性插值补齐：
              * heading 走最短路径角度插值（与 _apply_heading_interp 一致）
              * 其他数值列直接线性插值
              * MERGE_DISCRETE_COLS 中的离散列沿用早端值
              * 非数值列也沿用早端值
        - source 的 META 行由 _rebuild_meta 自动剔除
    """
    if keep_id == source_id:
        raise ValueError("merge_tracks: 保留 ID 与源 ID 不能相同")

    id_int = df["id"].astype("Int64")
    keep_mask = id_int == keep_id
    src_mask = id_int == source_id
    if not keep_mask.any():
        raise ValueError(f"轨迹 #{keep_id} 不存在")
    if not src_mask.any():
        raise ValueError(f"轨迹 #{source_id} 不存在")

    keep_frame_set = set(int(f) for f in df.loc[keep_mask, "frame"].astype(int).tolist())

    # 取 source 行：去重叠帧，改名到 keep_id；class 用 keep 的覆写
    src_rows = df.loc[src_mask].copy()
    src_rows["frame"] = src_rows["frame"].astype(int)
    src_rows = src_rows.loc[~src_rows["frame"].isin(keep_frame_set)].copy()
    if len(src_rows):
        src_rows["id"] = keep_id
        if "class" in df.columns:
            keep_cls = df.loc[keep_mask, "class"].dropna()
            if len(keep_cls):
                src_rows["class"] = keep_cls.iloc[0]

    # 移除原 source 行，加入改名后的
    df = df.loc[~src_mask].copy()
    if len(src_rows):
        df = pd.concat([df, src_rows], ignore_index=True)

    # 合并后的 keep 序列按帧排序，找间隔 > 1 的相邻帧对补帧
    new_keep_mask = df["id"].astype("Int64") == keep_id
    merged = df.loc[new_keep_mask].copy()
    merged["frame"] = merged["frame"].astype(int)
    merged = merged.sort_values("frame").reset_index(drop=True)
    if len(merged) < 2:
        return df.reset_index(drop=True)

    cols = list(merged.columns)
    numeric_cols = [
        c for c in cols
        if c not in ("id", "frame") and pd.api.types.is_numeric_dtype(merged[c])
    ]
    discrete_cols = [c for c in cols if c in MERGE_DISCRETE_COLS]
    interp_cols = [c for c in numeric_cols if c not in MERGE_DISCRETE_COLS and c != "heading"]
    other_cols = [c for c in cols if c not in ("id", "frame") and c not in numeric_cols and c not in discrete_cols]

    frames_arr = merged["frame"].to_numpy()
    fill_rows: List[Dict[str, Any]] = []
    for i in range(len(frames_arr) - 1):
        f0 = int(frames_arr[i])
        f1 = int(frames_arr[i + 1])
        gap = f1 - f0
        if gap <= 1:
            continue
        row0 = merged.iloc[i]
        row1 = merged.iloc[i + 1]
        for fmid in range(f0 + 1, f1):
            t = (fmid - f0) / float(gap)
            new_row: Dict[str, Any] = {"id": keep_id, "frame": fmid}
            for col in interp_cols:
                v0 = row0[col]
                v1 = row1[col]
                v0_na = pd.isna(v0)
                v1_na = pd.isna(v1)
                if v0_na and v1_na:
                    new_row[col] = pd.NA
                elif v0_na:
                    new_row[col] = v1
                elif v1_na:
                    new_row[col] = v0
                else:
                    new_row[col] = round(float(v0) + (float(v1) - float(v0)) * t, 4)
            if "heading" in cols:
                h0 = row0.get("heading")
                h1 = row1.get("heading")
                if pd.notna(h0) and pd.notna(h1):
                    h0f = float(h0); h1f = float(h1)
                    delta = ((h1f - h0f + 540.0) % 360.0) - 180.0
                    new_row["heading"] = round((h0f + delta * t) % 360.0, 4)
                elif pd.notna(h0):
                    new_row["heading"] = float(h0)
                elif pd.notna(h1):
                    new_row["heading"] = float(h1)
                else:
                    new_row["heading"] = pd.NA
            for col in discrete_cols:
                v0 = row0[col]
                new_row[col] = v0 if pd.notna(v0) else row1[col]
            for col in other_cols:
                v0 = row0[col]
                if isinstance(v0, float) and np.isnan(v0):
                    new_row[col] = row1[col]
                else:
                    new_row[col] = v0
            fill_rows.append(new_row)

    if fill_rows:
        fill_df = pd.DataFrame(fill_rows, columns=cols)
        df = pd.concat([df, fill_df], ignore_index=True)

    df = df.sort_values(["id", "frame"]).reset_index(drop=True)
    return df


def _append_meta_for_created_tracks(
    meta_df: pd.DataFrame,
    new_std_df: pd.DataFrame,
    created_tracks: List[Dict[str, Any]],
    fps: float,
) -> pd.DataFrame:
    """给"新建轨迹"补 META 行。统计字段从新 STD 内容算：
        - initialFrame / finalFrame / numFrames：min/max/count of frame
        - traveledDistance：相邻帧 (x, y) 欧式距离累加（米）
        - meanVelocity：traveledDistance / 持续秒数
        - minDHW / minTHW / minTTC：留空（NaN）
        - numLaneChanges：0
    """
    if not created_tracks:
        return meta_df
    rows: List[Dict[str, Any]] = []
    for info in created_tracks:
        tid = int(info.get("track_id"))
        sub = new_std_df.loc[new_std_df["id"].astype("Int64") == tid].copy()
        if sub.empty:
            continue
        sub["frame"] = pd.to_numeric(sub["frame"], errors="coerce").astype("Int64")
        sub = sub.dropna(subset=["frame"]).sort_values("frame")
        xs = pd.to_numeric(sub["x"], errors="coerce").to_numpy() if "x" in sub.columns else None
        ys = pd.to_numeric(sub["y"], errors="coerce").to_numpy() if "y" in sub.columns else None
        dist = 0.0
        if xs is not None and ys is not None and len(xs) >= 2:
            import numpy as _np
            dx = _np.diff(xs)
            dy = _np.diff(ys)
            dist = float(_np.nansum(_np.sqrt(dx * dx + dy * dy)))
        nframes = int(len(sub))
        duration_s = nframes / float(fps) if fps else 0.0
        row: Dict[str, Any] = {
            "id": tid,
            "class": info.get("class_id"),
            "width": float(sub["width"].iloc[0]) if "width" in sub.columns and len(sub) else None,
            "height": float(sub["height"].iloc[0]) if "height" in sub.columns and len(sub) else None,
            "initialFrame": int(sub["frame"].min()),
            "finalFrame": int(sub["frame"].max()),
            "numFrames": nframes,
            "traveledDistance": round(dist, 4),
            "meanVelocity": round(dist / duration_s, 4) if duration_s > 0 else 0.0,
            "minDHW": pd.NA,
            "minTHW": pd.NA,
            "minTTC": pd.NA,
            "numLaneChanges": 0,
        }
        # 与 meta_df 现有列结构对齐
        for col in meta_df.columns:
            if col not in row:
                row[col] = pd.NA
        rows.append({c: row[c] for c in meta_df.columns})
    if not rows:
        return meta_df
    return pd.concat([meta_df, pd.DataFrame(rows, columns=meta_df.columns)], ignore_index=True)


def _rebuild_meta(
    meta_df: pd.DataFrame,
    new_std_df: pd.DataFrame,
    deleted_track_ids: List[int],
) -> pd.DataFrame:
    """根据修改后的 STD 重建 META 中的 initialFrame / finalFrame / numFrames，
    删除完全不再出现的 id；其它列保持原值。"""
    meta = meta_df.copy()
    meta["id"] = pd.to_numeric(meta["id"], errors="coerce").astype("Int64")
    meta = meta.dropna(subset=["id"]).copy()

    if len(new_std_df) == 0:
        keep_ids: set[int] = set()
    else:
        keep_ids = set(int(x) for x in new_std_df["id"].dropna().unique().tolist())

    deleted_set = set(int(x) for x in deleted_track_ids)
    keep_mask = meta["id"].astype(int).isin(keep_ids) & (~meta["id"].astype(int).isin(deleted_set))
    meta = meta.loc[keep_mask].copy()

    if len(new_std_df) and len(meta):
        grouped = (
            new_std_df.groupby("id")["frame"]
            .agg(["min", "max", "count"])
            .reset_index()
            .rename(columns={"min": "_init", "max": "_final", "count": "_num"})
        )
        grouped["id"] = grouped["id"].astype("Int64")
        meta = meta.merge(grouped, how="left", on="id")
        if "initialFrame" in meta.columns:
            meta["initialFrame"] = meta["_init"].astype("Int64")
        if "finalFrame" in meta.columns:
            meta["finalFrame"] = meta["_final"].astype("Int64")
        if "numFrames" in meta.columns:
            meta["numFrames"] = meta["_num"].astype("Int64")
        meta = meta.drop(columns=[c for c in ("_init", "_final", "_num") if c in meta.columns])

    return meta.reset_index(drop=True)


# ---------- DataFrame -> 前端 payload ---------- #

def _df_to_std_payload(std_df: pd.DataFrame) -> Dict[str, Any]:
    """与 web_data_check.load_std_trk 输出结构保持一致。"""
    import math

    if "id" not in std_df.columns or "frame" not in std_df.columns:
        raise ValueError("缺少 id / frame 列")

    df = std_df.copy()
    df["id"] = pd.to_numeric(df["id"], errors="coerce")
    df["frame"] = pd.to_numeric(df["frame"], errors="coerce")
    df = df.dropna(subset=["id", "frame"]).copy()
    df["id"] = df["id"].astype(int)
    df["frame"] = df["frame"].astype(int)

    ignore = {"id", "frame"}
    numeric_cols = [
        col
        for col in df.columns
        if col not in ignore and pd.api.types.is_numeric_dtype(df[col])
    ]

    tracks: Dict[str, Any] = {}
    for tid, group in df.groupby("id"):
        group = group.sort_values("frame").reset_index(drop=True)
        payload: Dict[str, Any] = {"frames": group["frame"].astype(int).tolist()}
        for col in numeric_cols:
            values: List[Optional[float]] = []
            for value in group[col].tolist():
                if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
                    values.append(None)
                else:
                    try:
                        values.append(round(float(value), 4))
                    except (TypeError, ValueError):
                        values.append(None)
            payload[col] = values
        tracks[str(int(tid))] = payload

    all_frames = df["frame"].tolist()
    feature_groups = {
        "运动": ["heading", "lonVelocity", "latVelocity", "lonAcceleration", "latAcceleration"],
        "交互": [
            "precedingId", "followingId",
            "leftPrecedingId", "leftAlongsideId", "leftFollowingId",
            "rightPrecedingId", "rightAlongsideId", "rightFollowingId",
        ],
        "安全": ["dhw", "thw", "ttc"],
        "定位": ["x", "y", "laneId", "width", "height"],
    }
    out = {
        "type": "std",
        "tracks": tracks,
        "columns": numeric_cols,
        "frame_range": [int(min(all_frames)), int(max(all_frames))] if all_frames else [0, 0],
        "track_count": len(tracks),
        "row_count": int(len(df)),
        "feature_groups": {
            name: [feat for feat in feats if feat in numeric_cols]
            for name, feats in feature_groups.items()
        },
    }
    return sanitize_for_json(out)


def _df_to_meta_payload(meta_df: Optional[pd.DataFrame]) -> Optional[Dict[str, Any]]:
    if meta_df is None or "id" not in meta_df.columns:
        return None
    records: Dict[str, Any] = {}
    for _, row in meta_df.iterrows():
        try:
            tid = int(row["id"])
        except (TypeError, ValueError):
            continue
        item: Dict[str, Any] = {}
        for col in meta_df.columns:
            value = row[col]
            if col == "id":
                item[col] = tid
            else:
                item[col] = sanitize_for_json(value)
        records[str(tid)] = item
    return sanitize_for_json(
        {
            "tracks": records,
            "columns": meta_df.columns.tolist(),
            "track_count": len(records),
        }
    )


# ---------- 写盘：保留原始 dtype / 列顺序 ---------- #

def _write_std(path: str, df: pd.DataFrame) -> None:
    """覆盖写 std 文件。整数列写为整数，浮点列保留原始小数位。"""
    out = df.copy()
    for col in out.columns:
        if pd.api.types.is_extension_array_dtype(out[col]) and pd.api.types.is_integer_dtype(out[col].dtype):
            out[col] = out[col].astype("Int64")
    out.to_csv(path, index=False)


def _write_meta(path: str, df: pd.DataFrame) -> None:
    out = df.copy()
    for col in META_INT_COLUMNS & set(out.columns):
        out[col] = pd.to_numeric(out[col], errors="coerce").astype("Int64")
    out.to_csv(path, index=False)


# ---------- API ---------- #

@app.get("/api/scan")
async def api_scan(path: str = Query(..., description="扫描根目录")):
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail=f"路径不存在: {path}")
    try:
        results = scan_cases(path)
        return JSONResponse(content=sanitize_for_json({"data": results}))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/case")
async def api_case(
    path: str = Query(..., description="标准化轨迹文件路径"),
    root_hint: str = Query("", description="可选扫描根目录，用于辅助发现 xodr"),
):
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail=f"文件不存在: {path}")
    try:
        timings: Dict[str, int] = {}
        t = time.perf_counter()
        assets = _discover_case_assets(path, root_hint or None)
        timings["discover_ms"] = int((time.perf_counter() - t) * 1000)

        t = time.perf_counter()
        std_data = load_std_trk_cached(assets["std"])
        timings["std_ms"] = int((time.perf_counter() - t) * 1000)

        meta_data = None
        if assets.get("meta"):
            t = time.perf_counter()
            meta_data = load_std_meta_cached(assets["meta"])
            timings["meta_ms"] = int((time.perf_counter() - t) * 1000)

        meter_per_pixel = resolve_meter_per_pixel(assets.get("recording_dir") or path)
        backup_exists = os.path.exists(_backup_path(assets["std"]))

        payload: Dict[str, Any] = {
            "name": assets["case_name"],
            "filename": os.path.basename(path),
            "std": std_data,
            "meta": meta_data,
            "xodr_path": assets.get("xodr"),
            "map_search_hint": assets.get("map_search_hint"),
            "map_search_dirs": assets.get("map_search_dirs", []),
            "meter_per_pixel": meter_per_pixel,
            "model_pt": assets.get("model_pt"),
            "class_map": assets.get("class_map") or {},
            "ego_info": assets.get("ego_info"),
            "vttc_events": assets.get("vttc_events"),
            "has_backup": backup_exists,
            "paths": {
                "std": assets.get("std"),
                "meta": assets.get("meta"),
                "raw": assets.get("raw"),
                "video": assets.get("video"),
                "xodr": assets.get("xodr"),
                "recording_dir": assets.get("recording_dir"),
                "model_pt": assets.get("model_pt"),
            },
        }

        video_path = assets.get("video")
        if video_path:
            t = time.perf_counter()
            payload["video_url"] = f"/api/video?path={quote(video_path, safe='')}"
            payload["video_info"] = get_video_info(video_path)
            timings["video_info_ms"] = int((time.perf_counter() - t) * 1000)
        else:
            payload["video_url"] = None
            payload["video_info"] = None

        payload["timings_ms"] = timings
        log.info("/api/case %s -> %s", os.path.basename(path), timings)
        return JSONResponse(content=sanitize_for_json(payload))
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("load case failed: %s", path)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/map")
async def api_map(path: str = Query(..., description="OpenDRIVE xodr 文件路径或目录")):
    resolved_path = resolve_xodr_input(path)
    if not resolved_path:
        raise HTTPException(status_code=404, detail=f"未找到可用的 xodr 文件: {path}")
    try:
        data = load_opendrive_map(resolved_path)
        return JSONResponse(content=sanitize_for_json({**data, "resolved_path": resolved_path}))
    except Exception as exc:
        log.exception("load xodr failed: %s", resolved_path)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/correct/preview")
async def api_correct_preview(req: CorrectRequest = Body(...)):
    if not os.path.exists(req.std_path):
        raise HTTPException(status_code=404, detail=f"文件不存在: {req.std_path}")
    try:
        std_df = pd.read_csv(req.std_path)
        meta_path = _meta_path_for(req.std_path)
        meta_df = pd.read_csv(meta_path) if meta_path else None

        new_std, new_meta, summary = _apply_operations(std_df, meta_df, req.operations, req.fps)
        return JSONResponse(
            content=sanitize_for_json(
                {
                    "std": _df_to_std_payload(new_std),
                    "meta": _df_to_meta_payload(new_meta),
                    "summary": summary,
                }
            )
        )
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("preview failed: %s", req.std_path)
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/correct/save")
async def api_correct_save(req: CorrectRequest = Body(...)):
    if not os.path.exists(req.std_path):
        raise HTTPException(status_code=404, detail=f"文件不存在: {req.std_path}")
    if not req.operations:
        raise HTTPException(status_code=400, detail="未提供任何修改操作")
    try:
        std_df = pd.read_csv(req.std_path)
        meta_path = _meta_path_for(req.std_path)
        meta_df = pd.read_csv(meta_path) if meta_path else None

        new_std, new_meta, summary = _apply_operations(std_df, meta_df, req.operations, req.fps)

        _ensure_backup(req.std_path)
        if meta_path:
            _ensure_backup(meta_path)

        _write_std(req.std_path, new_std)
        if meta_path and new_meta is not None:
            _write_meta(meta_path, new_meta)

        return JSONResponse(
            content=sanitize_for_json(
                {
                    "saved": True,
                    "std_path": req.std_path,
                    "meta_path": meta_path,
                    "summary": summary,
                    "backup": {
                        "std": _backup_path(req.std_path),
                        "meta": _backup_path(meta_path) if meta_path else None,
                    },
                }
            )
        )
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("save failed: %s", req.std_path)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/correct/restore")
async def api_correct_restore(req: RestoreRequest = Body(...)):
    if not os.path.exists(req.std_path):
        raise HTTPException(status_code=404, detail=f"文件不存在: {req.std_path}")

    std_backup = _backup_path(req.std_path)
    if not os.path.exists(std_backup):
        raise HTTPException(status_code=404, detail="未找到 STD 备份文件 (.bak)")

    meta_path = _meta_path_for(req.std_path)
    meta_backup = _backup_path(meta_path) if meta_path else None

    try:
        shutil.copy2(std_backup, req.std_path)
        os.remove(std_backup)
        if meta_path and meta_backup and os.path.exists(meta_backup):
            shutil.copy2(meta_backup, meta_path)
            os.remove(meta_backup)
        return JSONResponse(
            content={
                "restored": True,
                "std_path": req.std_path,
                "meta_path": meta_path,
            }
        )
    except Exception as exc:
        log.exception("restore failed: %s", req.std_path)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.head("/api/video")
@app.get("/api/video")
async def api_video(request: Request, path: str = Query(..., description="视频文件路径")):
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail=f"视频不存在: {path}")
    stat_result = os.stat(path)
    file_size = stat_result.st_size
    etag = f'"{stat_result.st_mtime_ns}-{file_size}"'
    base_headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": "video/mp4",
        "Cache-Control": "public, max-age=600",
        "ETag": etag,
    }
    if_none_match = request.headers.get("if-none-match")
    if if_none_match:
        candidates = [c.strip() for c in if_none_match.split(",")]
        if "*" in candidates or etag in candidates:
            return Response(status_code=304, headers=base_headers)
    return FileResponse(path, headers=base_headers, media_type="video/mp4", stat_result=stat_result)


_BG_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}
_BG_IMAGE_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".bmp": "image/bmp", ".gif": "image/gif",
    ".tif": "image/tiff", ".tiff": "image/tiff",
}


@app.get("/api/_screenshot_gate")
async def api_screenshot_gate(ms: int = Query(8000, ge=0, le=30000)):
    """演示/截图专用：阻塞 ms 毫秒后返回 1x1 PNG，
    用于在 firefox --screenshot 模式下推迟 load 事件，
    让前端 demo 编排器有时间完成异步 API 调用。"""
    import asyncio, base64
    await asyncio.sleep(ms / 1000.0)
    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    return Response(content=png_bytes, media_type="image/png")


@app.get("/api/bg_image")
async def api_bg_image(path: str = Query(..., description="服务器上的底图文件路径")):
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail=f"底图不存在: {path}")
    if not os.path.isfile(path):
        raise HTTPException(status_code=400, detail=f"不是文件: {path}")
    ext = os.path.splitext(path)[1].lower()
    if ext not in _BG_IMAGE_EXTS:
        raise HTTPException(status_code=400, detail=f"不支持的图像扩展名: {ext}")
    return FileResponse(path, media_type=_BG_IMAGE_MIME.get(ext, "application/octet-stream"))


_static_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
app.mount("/", StaticFiles(directory=_static_dir, html=True), name="static")
