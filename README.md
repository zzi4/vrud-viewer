# VRUD Viewer

VRUD Viewer 是面向四场地 VRUD 轨迹数据的只读网页回放工具。它以鸟瞰图播放交通参与者轨迹，结合航拍底图和 OpenDRIVE 地图，支持从交互场景库中筛选、查看 Ego 与周围交通参与者的动态关系。

本仓库仅提供工具代码，不附带回放数据。请通过 [VRUD 申请页面](https://lab.autozyx.com/vrud.zh.html) 获取数据。轨迹、场景标注、航拍底图和地图辅助文件按授权范围单独提供。

## 功能

- **轨迹回放**：按场地和录制记录浏览，支持播放、暂停、逐帧、时间轴、缩放和平移。Recordings 默认 2 倍速，Scenarios 默认 1 倍速，均可调整。
- **参与者展示**：不同类别使用不同颜色，并在地图右上角显示图例；机动车以半透明边界框展示，VRU 以中心点展示，骑行类目标附有朝向标记。
- **速度与轨迹**：可显示目标速度（km/h）、短时历史轨迹和录制中的后续轨迹；选中目标可查看其位置、朝向及速度。
- **地图图层**：可切换航拍底图和 OpenDRIVE 地图。使用这两类图层需要放入匹配版本的授权辅助文件。
- **场景筛选**：按关系类别、Ego 类别、交互对象类别及场景内最大同时交互对象数查找场景，并可在地图中高亮 Ego 和当前匹配的交互对象。
- **交互式桑基图**：查看筛选结果中 Ego、关系和交互对象类别的联系；点击节点可继续筛选，使用撤销按钮逐级返回。

## 快速开始

需要 Python 3.9 及以上版本和现代浏览器。先安装依赖并创建轨迹目录：

```bash
git clone https://github.com/zzi4/vrud-viewer.git
cd vrud-viewer
python3 -m pip install pyarrow
mkdir -p replay/data/trajectories
```

将至少一个场地的 `VRUD_trajectories_site_*.zip` 放入 `replay/data/trajectories/`，保留文件名，无需解压。也可以使用解压后的目录，如 `replay/data/trajectories/A/<录制名>/actors.parquet`。然后启动服务：

```bash
python3 replay/viewer/server.py
```

打开 [http://127.0.0.1:8765/viewer/](http://127.0.0.1:8765/viewer/)。页面会播放已安装的录制记录，优先使用本浏览器中通过 **Set as start** 保存的记录。未找到轨迹时，页面会提示数据放置位置。添加文件后刷新即可，也可用 **Open local replay** 打开本地回放 JSON。按 `Ctrl+C` 停止服务。

### 安装 OpenDRIVE 地图和航拍底图

从数据发布包中获取以下三个文件，放在同一个下载目录：

- `VRUD_viewer_maps_backgrounds.zip`：四个场地的底图、配准参数、OpenDRIVE 文件及网页地图几何。
- `VRUD_viewer_maps_backgrounds_README.txt`：安装说明。
- `VRUD_viewer_maps_backgrounds_SHA256SUMS.txt`：完整性校验文件。

将下面命令中的 `/path/to/download` 替换为实际下载目录，在仓库根目录执行：

```bash
(cd /path/to/download && sha256sum -c VRUD_viewer_maps_backgrounds_SHA256SUMS.txt)
unzip /path/to/download/VRUD_viewer_maps_backgrounds.zip -d replay/
python3 replay/viewer/server.py
```

打开网页并选择真实记录，即可使用 **Aerial** 和 **OpenDRIVE** 图层。仅有 `.xodr` 文件时，网页不会自动生成地图几何 JSON。地图与底图包不包含轨迹数据、场景标注或原始视频；场景筛选还需要单独的场景目录。

完整目录结构、辅助文件安装方法和场景统计口径见[回放工具使用说明](replay/README.md)。这些数据目录已加入 `.gitignore`，避免误提交受限数据。

## 局域网访问

在可信局域网内，可指定监听地址：

```bash
python3 replay/viewer/server.py --bind 0.0.0.0 --port 8765
```

其他设备通过 `http://服务器IP:8765/viewer/` 访问。此服务没有账号认证，应通过防火墙或认证网关限制访问范围。

## 数据说明

- 场景中的 Ego 需要在该场景片段内相对起点位移至少 2 米；车辆行驶途中临时停止仍会保留。
- 速度由原始纵向和横向速度合成。为减少遮挡，部分重叠的速度标签会隐藏；选择目标后仍可在右侧查看速度。
- 回放默认每三帧取一帧。短于采样间隔的观测或交互可能不显示，原始数据不会改变；未来轨迹表示录制中的后续观测，并非模型预测。
- 关系和目标类别筛选必须匹配同一条关系。桑基图统计不同的“场景—关系—目标”组合，同一组合的重复区间只计一次。

## 验证

```bash
node replay/viewer/test_geometry.mjs
node replay/viewer/test_scenarios.mjs
python3 -m unittest discover -s replay/viewer -p 'test_import_tracks.py'
```

代码采用 [MIT 许可证](LICENSE)。
