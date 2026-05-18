# vrud-viewer

> 自然驾驶数据集 (VRUD-style) 标准化轨迹的 **可视化 + 纠正平台**。BEV 与视频对照双视图,半透明 bbox 叠在视频上;支持删除/裁剪/heading 插值/轨迹合并/新建轨迹/补全轨迹/坐标范围筛除等批量编辑,所有操作先入"修改批次",可统一预览、保存替换原文件并自动备份。

```text
  ┌────────────────────────────────────────────────────────────────────┐
  │  BEV 视图                       视频对照                            │
  │  ┌──────────────┐               ┌──────────────┐                   │
  │  │   ↗  □      │               │ 🎥           │                   │
  │  │  □     ◯    │               │   ◇ (半透明)  │                   │
  │  │     ↘  □    │               │              │                   │
  │  └──────────────┘               └──────────────┘                   │
  │      ↓ 选中 / 编辑                                                  │
  │  [删除][裁剪][Heading 插值][合并][新建轨迹][补全轨迹][范围筛除]…    │
  └────────────────────────────────────────────────────────────────────┘
```

## 数据约定 (STD_TRK)

工具假定输出目录结构如下:

```
输出根目录/
└── <分组名>/
    └── <视频名>/
        ├── Tracksfiles/
        │   ├── <视频名>_STD_TRK.csv
        │   ├── <视频名>_STD_TRK_META.csv         (可选)
        │   └── <视频名>_RAW_TRK.json             (可选)
        └── Video4Visualization/                  (可选,用于视频对照)
            └── <视频名>_STB_ALN.MP4
```

`STD_TRK.csv` 至少包含 `id, frame, x, y, heading` 列;典型完整列表:

```
id, frame, x, y, width, height, heading,
lonVelocity, latVelocity, lonAcceleration, latAcceleration,
laneId, precedingId, followingId, leftPrecedingId, leftAlongsideId, leftFollowingId,
rightPrecedingId, rightAlongsideId, rightFollowingId,
dhw, thw, ttc, class
```

约定:
- `width` 列 = 沿 heading 的长度(纵向,米)
- `height` 列 = 垂直 heading 的宽度(横向,米)
- `heading` = 罗盘方位角(°),`0 = +y / north`,`90 = +x / east`,顺时针为正
- `class`: `0=car, 1=truck, 2=bus, 3=pedestrian, 4=bicycle, 5=tricycle, 6=motorcycle`

`meter_per_pixel` 默认按"每个 case 的米/像素"读取;命令行/UI 里也可手动设置。

## 安装

```bash
git clone https://github.com/zzi4/vrud-viewer.git
cd vrud-viewer
pip install -e .
```

或仅安装运行依赖:

```bash
pip install -r requirements.txt
```

## 启动

```bash
python -m uvicorn vrud_viewer.app:app --host 0.0.0.0 --port 8012
```

打开 [http://127.0.0.1:8012](http://127.0.0.1:8012),"扫描路径"填上面那个"输出根目录",侧栏即可看到所有 case。

可选环境变量:

| 变量 | 作用 |
| --- | --- |
| `VRUD_VIEWER_NDS_ROOT` | 指向 `nds_code` 所在仓库(只有需要 OpenDRIVE 地图解析或从 `nds_code/configs/*.yaml` 自动推断 `meter_per_pixel` 时设置)。**未设置时** `/api/map` 不可用,其它功能不受影响 — UI 上手动输入米/像素即可。 |

## 功能一览

### 视图模式

- **BEV** 模式(默认):画布上画 OpenDRIVE 路网 + 半透明 bbox + 轨迹尾。
- **视频对照** 模式:视频作底,canvas 上画半透明 bbox。视频随画布缩放/平移联动,每个 case 自动记忆标定(局部 `localStorage`)。

### 选中目标

- 单击 bbox / 圆形 = 单选;`Ctrl+点击` = 多选;空白处单击 = 清空。
- 已选目标可执行:**删除该轨迹**、**裁剪该轨迹**(只保留 `[起始帧, 结束帧]`)、**改类别**、**Heading 插值**(锚点 + 多关键帧最短路径插值)、**轨迹连接**(把另一条 ID 并入)、**补全轨迹**(在该轨迹首/末帧之外补关键点,自动判断向前/向后)。

### 整文件操作

- **整文件裁剪**:丢弃首/尾时长。
- **坐标范围筛除**:筛除 `(x, y)` 不在指定矩形内的所有行。
- **新建轨迹**:在画面单击关键点,系统线性插值生成整条轨迹(`x, y, heading, lonVelocity, latVelocity, lonAcceleration, latAcceleration` 一并计算)。
  - 类别可选 0~6,选 `行人` 时按圆形渲染。
  - 默认长/宽按类别走 `CLASS_PROFILES`(轿车 4.5×1.8 米、卡车 9×2.5 米、巴士 12×2.5 米…)。

### 修改批次

- 所有操作先入"修改批次"队列,顺序应用为:
  `trim_file → trim_track → delete_track → edit_class → edit_heading_interp → merge_tracks → trim_xy_bounds → create_track / extend_track`
- **统计剩余**(`POST /api/correct/preview`):走后端实际计算,返回剩余 track/行 数。
- **保存修改并替换原文件**(`POST /api/correct/save`):首次保存自动把 `*.csv` 备份为 `*.csv.bak`。
- **撤销当前批次**:清空未保存的操作并重新加载磁盘文件。
- **从 .bak 回退磁盘**:把 `*.bak` 还原。

## 主要 HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET`  | `/api/scan?path=...` | 扫描输出根目录,返回所有 case |
| `GET`  | `/api/case?path=...` | 读取标准化轨迹 + META + 视频 + 地图 |
| `GET`  | `/api/map?path=...`  | 解析 OpenDRIVE(需要 `VRUD_VIEWER_NDS_ROOT`) |
| `POST` | `/api/correct/preview` | 预览批次效果(不写盘) |
| `POST` | `/api/correct/save`    | 持久化(自动备份) |
| `POST` | `/api/correct/restore` | 从 `*.bak` 恢复 |
| `GET`/`HEAD` | `/api/video?path=...` | 流式视频(支持 Range) |

`POST` 请求体示例:

```json
{
  "std_path": "/path/to/xxx_STD_TRK.csv",
  "fps": 29.97,
  "operations": [
    {"type": "delete_track", "track_id": 12},
    {"type": "trim_track", "track_id": 7, "start_frame": 30, "end_frame": 320},
    {"type": "trim_file", "start_frame": 0, "end_frame": 1500},
    {"type": "edit_class", "track_id": 5, "class_id": 3},
    {"type": "edit_heading_interp", "track_id": 18,
     "start_frame": 100, "end_frame": 200,
     "key_frames": [140, 170], "key_headings": [88.0, 92.5]},
    {"type": "merge_tracks", "track_id": 142, "source_id": 181},
    {"type": "trim_xy_bounds", "x_min": -50.0, "x_max": 80.0,
                                  "y_min": -30.0, "y_max": 30.0},
    {"type": "create_track", "class_id": 0, "width": 4.5, "height": 1.8,
     "points": [
       {"frame": 100, "x": 10.0, "y": 0.0, "heading": 90},
       {"frame": 130, "x": 25.0, "y": 0.0},
       {"frame": 160, "x": 40.0, "y": 0.5}
     ]},
    {"type": "extend_track", "track_id": 1,
     "points": [{"frame": 181, "x": 62.0, "y": -2.0}]}
  ]
}
```

## 设计要点

- 前后端语义对齐:每个 `op.type` 在 `vrud_viewer/app.py::_apply_operations` 内部都有对应实现,前端 `buildOpsCache` 还会复刻同样的数学做客户端实时预览(`create_track` / `extend_track` 也包含逐帧插值预览),无需点 "统计剩余" 即可看到结果。
- 视频对照模式的坐标对齐:**米/像素 + object-fit 几何 + 用户标定 (X/Y 偏移 + 缩放倍数 + Y 翻转)**;拖拽 / 滚轮缩放后会回写到标定并 `localStorage` 持久化,每个 case 各自记一份。
- 行人按 `class.kind === 'pedestrian'` 渲染为圆 (`CLASS_PROFILES.pedestrian.radius`)。

## 许可

[MIT](LICENSE)
