# VRUD 四场地轨迹与场景回放

这是用于四场地轨迹与场景展示的**只读网页工具**。它支持四场地轨迹播放、类别图例、速度、OpenDRIVE 图层、交互场景筛选和可点击的桑基图。仓库不附带回放数据。轨迹、航拍底图和场景标注可通过 [VRUD 申请页面](https://lab.autozyx.com/vrud.zh.html) 按授权范围获取。

## 读取授权的四场地轨迹

需要 Python 3.9 及以上和现代浏览器。在仓库根目录执行：

```bash
python3 -m pip install pyarrow
mkdir -p replay/data/trajectories
```

将获授权的轨迹 ZIP 放到下面的固定位置，或解压后按 `A/<录制名>/actors.parquet` 的形式放置。ZIP 名称需保留数据发布时的 `VRUD_trajectories_site_*.zip` 命名；C、D 场地可使用完整包或相应的分组包。

```text
vrud-viewer/replay/
├── viewer/
└── data/
    ├── real/
    │   ├── backgrounds/                # 可选：授权航拍底图及配准 JSON
    │   └── maps/                       # 可选：授权 OpenDRIVE 及网页几何 JSON
    ├── scenarios/                      # 可选：授权场景目录和关系区间
    │   ├── catalog.json.gz
    │   └── events.json.gz
    ├── paper/                          # 可选：授权论文数据目录
    └── trajectories/
        ├── VRUD_trajectories_site_A.zip
        ├── VRUD_trajectories_site_B.zip
        ├── VRUD_trajectories_site_C_group01.zip
        └── ...                         # 其余 C、D 包
```

运行 `python3 replay/viewer/server.py`，打开 <http://127.0.0.1:8765/viewer/>。**Recordings** 自动发现轨迹并播放已安装的记录。目录为空时，页面会提示如何放置数据。添加轨迹后刷新即可，也可用 **Open local replay** 打开本地 `vrud-preview/v1` JSON。按 `Ctrl+C` 停止服务。

仅有轨迹 ZIP 时即可播放轨迹。航拍底图、OpenDRIVE 图层、论文数据和场景筛选分别需要上述对应的辅助文件。仅放置 `.xodr` 不会自动生成网页绘图所需的地图 JSON。缺失场景目录时点击 **Scenarios** 会提示未安装。

### 安装四场地地图和航拍底图

将 `VRUD_viewer_maps_backgrounds.zip`、`VRUD_viewer_maps_backgrounds_README.txt` 和 `VRUD_viewer_maps_backgrounds_SHA256SUMS.txt` 放在同一个下载目录。以下命令从仓库根目录执行，请将 `/path/to/download` 替换为实际路径：

```bash
(cd /path/to/download && sha256sum -c VRUD_viewer_maps_backgrounds_SHA256SUMS.txt)
unzip /path/to/download/VRUD_viewer_maps_backgrounds.zip -d replay/
python3 replay/viewer/server.py
```

压缩包会将四张航拍底图及其配准参数解压至 `replay/data/real/backgrounds/`，将 OpenDRIVE 和对应网页几何解压至 `replay/data/real/maps/`。选择真实记录后，勾选 **Aerial** 和 **OpenDRIVE** 即可显示；无须原开发机器上的本地辅助包。

此包不包含轨迹 ZIP、场景标注或原始视频。场景筛选需要另行提供匹配版本的 `data/scenarios/catalog.json.gz` 与 `events.json.gz`。数据、辅助文件和访问权限应属于同一个发布版本。仓库的 `.gitignore` 已排除这些目录，避免误提交受限数据。

## 播放与筛选

- Recordings 可按场地切换记录，默认 2 倍速；Scenarios 默认 1 倍速。两者均可调速。
- 场景可按关系、Ego 类别、目标类别和场景内最大同时交互对象数筛选。点击桑基图节点也能筛选；**撤销上次筛选**可逐级返回。
- 场景模式以青色标记 Ego，以金色标记当前帧符合筛选条件的交互对象。Ego 需在场景片段内相对起点位移至少 2 米；途中临时停车仍会保留。
- 速度由原始纵向和横向速度合成，单位为 km/h。为减少遮挡，重叠的速度标签可能隐藏；选择目标可在右侧查看速度。
- 默认每三帧取一帧以改善流畅度，短于采样间隔的观测或交互可能不显示；原始数据不会改变。未来轨迹为录制中的后续观测，并非模型预测。

## 局域网访问

在可信局域网中可运行 `python3 replay/viewer/server.py --bind 0.0.0.0 --port 8765`，并从其他设备访问 `http://服务器IP:8765/viewer/`。该服务**没有账号认证**，应通过防火墙或具备认证的网关限制访问，避免暴露受授权的数据。

## 场景目录来源

场景浏览器使用与轨迹相同冻结版本的离线关系标注。关系和目标类别筛选必须匹配同一条关系；数量筛选是整个场景的最大同时相关目标数。桑基图统计不同的“场景—关系—目标”组合，同一组合的重复区间只计一次。局部定义的关系不能直接当作原始 CRUISE 本体类别。`viewer/build_scenario_catalog.py` 和 `viewer/enrich_scenario_motion.py` 用于从相应的完整标注及轨迹重建辅助目录；后者还需要 NumPy。

## 开发验证

```bash
node replay/viewer/test_geometry.mjs
node replay/viewer/test_scenarios.mjs
python3 -m unittest discover -s replay/viewer -p 'test_import_tracks.py'
```

回放工具采用 [MIT 许可证](viewer/LICENSE)。
