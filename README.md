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


## 四场地数据回放工具

仓库另附只读网页回放工具，支持四场地轨迹、OpenDRIVE 图层、场景筛选和交互式桑基图。项目内置合成示例；真实轨迹及场景标注须通过 VRUD 数据申请获取。详见 [回放工具使用说明](replay/README.md)。原有轨迹纠正平台保持独立。

## 输入文件结构

扫描入口靠 `root.rglob("Tracksfiles")` 找到所有含 `*_STD_TRK.csv` 的目录,所以只要遵循下面两种布局之一,直接把目录路径填进 UI 的"扫描路径"即可识别。**两种模式可以混在同一根目录下并存**。

### 模式 A · 轨迹数据 (STD only)

未做交互/场景提取的纯轨迹数据。每段录制只有一份完整 STD_TRK。

```
<输出根目录>/
└── <分组名>/
    └── <视频名>/                                  (recording_dir)
        ├── Tracksfiles/
        │   ├── <视频名>_STD_TRK.csv               必需
        │   ├── <视频名>_STD_TRK_META.csv          可选 · 每条 track 一行的统计
        │   └── <视频名>_RAW_TRK.json              可选 · 原始未对齐轨迹
        └── Video4Visualization/                   可选 · 视频对照模式用
            └── <视频名>_STB_ALN.MP4
```

### 模式 B · 场景数据 (含 ego.json + events.csv)

由场景提取器(VTTC / criticality)切出来的"每个 ego 一个 scenario"目录。每个 scenario 自带 `ego.json` 标识主车,`events.csv` 给出每帧每 TP 的交互指标,前端用它们做:
- ego 金色光晕 + ego-frame 锁定视角
- TP 按 `interaction_type` 上色的光晕 (NEAR_COLLISION / OPPOSING / CROSSING / PET_CROSSING / FOLLOWING / LEADING)
- 顶部"交互类型"图例
- 切换字段实时显示每 TP 的 VTTC / criticality / THW / PET / 距离 / 航向差

```
<输出根目录>/
└── <视频名>/
    ├── Video4Visualization/                       可选 · 视频在 recording 级,不在 scenario 级
    │   └── <视频名>_STB_ALN.MP4
    └── <视频名>_egoNNNN/                          (recording_dir for the scanner)
        ├── ego.json                              必需 · scenario 元信息(下方 schema)
        ├── events.csv                            可选 · 逐帧交互指标(下方 schema)
        └── Tracksfiles/
            ├── <视频名>_egoNNNN_STD_TRK.csv      必需
            ├── <视频名>_egoNNNN_STD_TRK_META.csv 可选
            └── <视频名>_egoNNNN_RAW_TRK.json     可选
```

`ego.json` 加载位置 = `Tracksfiles/ego.json`;`events.csv` 加载位置 = scenario 目录下(即 `Tracksfiles/` 的父目录)。任一缺失都不影响 BEV / 视频对照 / 所有编辑功能,只是少了对应的交互可视化层。

### `STD_TRK.csv` 列约定(两种模式共用)

最少需要 `id, frame, x, y, heading` 五列;典型完整 schema:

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

### `ego.json` schema(场景模式)

```jsonc
{
  "ego_id": 76,                       // 该 scenario 主车在 STD_TRK 中的 id
  "ego_class_id": 0,
  "ego_class_name": "car",
  "tp_ids": [38, 59, 72],             // 与 ego 交互的 target participant id 列表
  "interaction_start_frame": 282,
  "interaction_end_frame": 328,
  "interaction_windows": [            // 可选 · 多窗口时给完整列表;单窗口可省略
    { "interaction_start_frame": 282, "interaction_end_frame": 328 }
  ],
  "severity": "warning",              // 可选 · "warning" / "critical" 等
  "min_vttc_s": 2.81,                 // 可选 · 整段 scenario 的最小 VTTC
  "min_criticality_s": 2.81,
  "interaction_types": ["OPPOSING"],  // 出现过的交互类型集合
  "vttc_threshold_s": 1.53,           // 可选 · 算 severity 用的阈值
  "severity_critical_s": 0.7
}
```

### `events.csv` schema(场景模式)

逐帧逐 TP 一行(每个 `frame × tp_id` 最多一行;重复行以 criticality 更低 = 更严重者为准)。

```
frame, ego_id, ego_class, tp_id, tp_class,
vttc_s, distance_m, rel_speed_mps,
min_approach_m, min_pred_dist_m, time_to_min_dist_s,
thw_s, pet_s, heading_diff_deg,
interaction_type, criticality_s, scenario_id
```

前端读取的字段(用于 halo 着色 / 强度调制 / 切换标签):
`vttc_s` `criticality_s` `thw_s` `pet_s` `distance_m` `heading_diff_deg` `interaction_type` `rel_speed_mps` `min_pred_dist_m` `time_to_min_dist_s` `min_approach_m`。

`interaction_type` 取值与前端配色映射:

| 取值 | 含义 | halo 颜色 |
|---|---|---|
| `NEAR_COLLISION` | VTTC 低于阈值 | 红 |
| `OPPOSING` | 迎面(航向差 > 135°) | 蓝紫 |
| `CROSSING` | 5s 内预测最近距 < 阈值的横穿 | 橙 |
| `PET_CROSSING` | PET 时差让行 | 品红 |
| `FOLLOWING` | TP 跟随 ego(自身在前) | 青 |
| `LEADING` | ego 跟随 TP(自身在后) | 浅绿 |

### `meter_per_pixel`

默认按"每个 case 的米/像素"读取(从 yaml 配置自动推断,需 `VRUD_VIEWER_NDS_ROOT`);任何情况下也可以在 UI 的"米/像素"输入框 / `videoMpp` 标定字段里手动设。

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
