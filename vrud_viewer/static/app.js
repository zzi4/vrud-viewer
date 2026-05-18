// 自然驾驶数据集标准化轨迹纠正平台 — 前端逻辑

const CLASS_ID_TO_NAME = {
    0: 'car',
    1: 'truck',
    2: 'bus',
    3: 'pedestrian',
    4: 'bicycle',
    5: 'tricycle',
    6: 'motorcycle',
};

const CLASS_PROFILES = {
    car:                 { kind: 'vehicle',    color: '#5d8bf4', defaultLength: 4.5,  defaultWidth: 1.8 },
    truck:               { kind: 'vehicle',    color: '#e34a4a', defaultLength: 9.0,  defaultWidth: 2.5 },
    bus:                 { kind: 'vehicle',    color: '#2fbd6f', defaultLength: 12.0, defaultWidth: 2.5 },
    trailer:             { kind: 'vehicle',    color: '#8a6b5a', defaultLength: 16.0, defaultWidth: 2.5 },
    engineering_vehicle: { kind: 'vehicle',    color: '#a39256', defaultLength: 8.0,  defaultWidth: 2.5 },
    blade_lifting_truck: { kind: 'vehicle',    color: '#7e6b9c', defaultLength: 25.0, defaultWidth: 3.0 },
    motorcycle:          { kind: 'vru', vruType: 'motorcycle', color: '#ff7e3a', length: 2.0, width: 0.8 },
    tricycle:            { kind: 'vru', vruType: 'tricycle',   color: '#3dd6e0', length: 2.5, width: 1.2 },
    bicycle:             { kind: 'vru', vruType: 'bicycle',    color: '#ffd54a', length: 1.8, width: 0.6 },
    pedestrian:          { kind: 'pedestrian', color: '#ff4dd2', radius: 0.3 },
};

const FALLBACK_PALETTE = ['#4f7cff', '#4ec189', '#e0a23a', '#9c6bff', '#3ec7d6', '#d97cd1', '#7dc257', '#e07a3a'];

// 渲染风格：dark 适配深色底图（默认），light 适配明亮底图（航拍 / 卫星图）
const STYLE_PROFILES = {
    dark: {
        // 深色画布：车体半透明填充让中心线透出 + 描边不透明强化轮廓
        bboxFillAlpha: '88', bboxFillAlphaSel: 'b8', bboxLineWidth: 1.4, bboxLineWidthSel: 2.2,
        circleFillAlpha: '80', circleFillAlphaSel: 'c0', circleLineWidth: 1.4, circleLineWidthSel: 2.2,
        dotRadius: 3, dotRadiusSel: 5,
        trailMinAlpha: 40, trailMaxAlpha: 240, trailLineWidth: 1.1, trailLineWidthSel: 1.8,
        labelColor: '#cdd5e8',
        labelColorSel: '#ff6f6f',
        labelHalo: 'rgba(8,11,18,0.78)',  // 深色 halo：覆盖底图上的浅色噪声
        labelHaloWidth: 2.5,
        labelFont: '11px sans-serif',
        labelFontSel: 'bold 12px sans-serif',
    },
    light: {
        // 浅色画布：填充浓但留透明度让中心线可见，描边粗压住底图
        bboxFillAlpha: 'c4', bboxFillAlphaSel: 'e8', bboxLineWidth: 2.6, bboxLineWidthSel: 3.8,
        circleFillAlpha: 'd0', circleFillAlphaSel: 'f0', circleLineWidth: 2.6, circleLineWidthSel: 3.6,
        dotRadius: 4, dotRadiusSel: 6,
        trailMinAlpha: 120, trailMaxAlpha: 255, trailLineWidth: 2.6, trailLineWidthSel: 3.6,
        labelColor: null,           // 仍用 track 自身 color
        labelColorSel: '#c2102e',
        labelHalo: 'rgba(255,255,255,0.92)',  // 白 halo 让深色字在亮底图上突出
        labelHaloWidth: 3.2,
        labelFont: 'bold 12px sans-serif',
        labelFontSel: 'bold 13px sans-serif',
    },
};
function currentStyle() { return STYLE_PROFILES[state.renderStyle] || STYLE_PROFILES.dark; }

const state = {
    rootPath: '',
    scanResults: {},
    currentCase: null,
    casePayload: null,
    workingStd: null,
    workingMeta: null,
    mapData: null,
    mapBounds: null,
    mapView: { offsetX: 0, offsetY: 0, scale: 1 },
    egoFrameView: false,  // 启用后：ego 锁定画面中心，世界按 ego heading 反向旋转（车头朝上）
    egoInfo: null,        // 来自 ego.json：{ ego_id, ego_class_id, ego_class_name, tp_ids, ... }
    vttcEvents: null,     // 来自 events.csv：{ frame: { tp_id: { vttc_s, distance_m, criticality_s, thw_s, pet_s, heading_diff_deg, interaction_type, ... } } }
    tpLabelField: '',     // 在交互 TP 旁实时展示的字段 id（空字符串 = 关闭，'vttc_s'/'criticality_s'/'thw_s'/'pet_s'/'distance_m'/'heading_diff_deg'）
    showInteractionLegend: true,  // 顶部是否显示交互类型图例
    fps: 30,
    totalFrames: 0,
    currentFrame: 0,
    isPlaying: false,
    selectedTrackIds: new Set(),
    operations: [],
    isPreview: false,
    panelSidebar: true,
    panelInspector: false,
    headingBindStart: false,
    headingBindEnd: false,
    headingKeyFrames: [],  // 中间关键帧 [{frame, heading}]，按 frame 升序唯一；heading 单位°，默认= 该帧原 heading，可被用户编辑
    headingStartHeading: null,  // 起始帧自定义角度（度）；null=用原值
    headingEndHeading: null,    // 结束帧自定义角度（度）；null=用原值
    headingFocusKeyIdx: null,   // 当前正在编辑角度的关键帧索引（用于实时预览高亮）
    headingFocusEndpoint: null, // 'start' / 'end' / null，当前正在编辑的端点（优先级高于中间键）
    headingPreview: null,  // { trackId, frame, x, y, heading } 实时预览的"幽灵 bbox" 角度
    xyBoundsDraft: { xMin: null, xMax: null, yMin: null, yMax: null },  // 范围筛除草案，加入操作前可视化
    bgImage: null,  // { img, name, width, height, mpp, visible, url }
    renderStyle: (typeof localStorage !== 'undefined' && localStorage.getItem('renderStyle')) || 'dark',
    // ---- 视频对照模式 ----
    viewMode: 'bev',           // 'bev' | 'video'
    videoSrcPath: null,        // 当前视频文件的服务器路径（用于持久化标定）
    videoLoaded: false,        // 视频 metadata 是否就绪
    videoBaseView: null,       // {scaleBase, offX0, offY0, videoLeft, videoTop, displayW, displayH}
    videoCal: {                // 单个 case 的手动标定参数
        mpp: null,             // 米/源像素，默认 = case payload meter_per_pixel
        offX: 0,               // 在 x 方向上额外平移多少 CSS 像素
        offY: 0,               // y 方向同上
        scaleMul: 1,           // 整体缩放倍数（在 mpp 基础上）
        yFlip: true,           // y 轴是否取反（与 BEV 一致：world+y 朝屏幕上 = -y_screen）
        boxAlpha: 0.55,        // 视频模式下框的整体不透明度
    },
    // ---- 新建轨迹 / 补全轨迹（共用同一套 UI + 采点流程）----
    // 注意：STD 的列约定 width = 沿 heading 的"长"，height = 垂直 heading 的"宽"。
    // 这里字段名跟 STD 对齐；表单文案"长/宽"和这两个变量的映射在 index.html 已对应好。
    createTrack: {
        mode: 'create',        // 'create' = 新建一条；'extend' = 给某条已有轨迹补帧
        extendTargetId: null,  // mode='extend' 时的目标轨迹 id（字符串）
        active: false,         // 采点模式：开启后画布单击 = 在当前帧加一个关键点
        classId: 0,            // 默认 car
        width: 5.0,            // 米 —— 沿 heading 的长度（写入 STD width 列）
        height: 1.96,          // 米 —— 垂直 heading 的宽度（写入 STD height 列）
        points: [],            // [{frame, x, y, heading|null}]，按 frame 排序
        focusIdx: null,        // 当前正在编辑朝向/帧的关键点索引（驱动高亮预览）
    },
};

const $ = (id) => document.getElementById(id);

// ---------- API ---------- //
async function apiGet(path, params) {
    const url = new URL(path, location.origin);
    if (params) Object.entries(params).forEach(([k, v]) => v != null && url.searchParams.set(k, v));
    const resp = await fetch(url.toString());
    if (!resp.ok) {
        const detail = await resp.json().catch(() => ({ detail: resp.statusText }));
        throw new Error(detail.detail || resp.statusText);
    }
    return resp.json();
}

async function apiPost(path, body) {
    const resp = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        const detail = await resp.json().catch(() => ({ detail: resp.statusText }));
        throw new Error(detail.detail || resp.statusText);
    }
    return resp.json();
}

// ---------- 扫描与列表 ---------- //
async function doScan() {
    const path = $('pathInput').value.trim();
    if (!path) {
        setStatus($('scanStatus'), '请输入扫描根目录');
        return;
    }
    setStatus($('scanStatus'), '扫描中...');
    try {
        const data = await apiGet('/api/scan', { path });
        state.scanResults = data.data || {};
        state.rootPath = path;
        renderCaseTree();
        const total = Object.values(state.scanResults).reduce((sum, v) => sum + (v.cases?.length || 0), 0);
        setStatus($('scanStatus'), `共 ${Object.keys(state.scanResults).length} 组，${total} 个 case`);
    } catch (err) {
        setStatus($('scanStatus'), `扫描失败：${err.message}`, true);
    }
}

function renderCaseTree() {
    const container = $('caseTree');
    container.innerHTML = '';
    const search = $('searchInput').value.trim().toLowerCase();
    const entries = Object.entries(state.scanResults).sort(([a], [b]) => a.localeCompare(b));
    for (const [videoName, info] of entries) {
        const matchVideo = !search || videoName.toLowerCase().includes(search);
        const matchedCases = info.cases.filter(c => !search || c.name.toLowerCase().includes(search) || matchVideo);
        if (!matchVideo && matchedCases.length === 0) continue;
        const group = document.createElement('div');
        group.className = 'video-group';
        const title = document.createElement('div');
        title.className = 'video-group-title';
        title.textContent = videoName;
        group.appendChild(title);
        const meta = document.createElement('div');
        meta.className = 'video-group-meta';
        meta.textContent = `${info.cases.length} case`;
        group.appendChild(meta);
        for (const c of matchedCases) {
            const item = document.createElement('div');
            item.className = 'case-item';
            if (state.currentCase && state.currentCase.std === c.std) item.classList.add('is-active');
            item.textContent = c.name;
            item.onclick = () => loadCase(c);
            group.appendChild(item);
        }
        container.appendChild(group);
    }
}

function setStatus(el, text, isError = false, isSuccess = false) {
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
    el.classList.toggle('is-success', !!isSuccess);
}

// ---------- 加载 case ---------- //
function showMapLoading(show, text) {
    const el = $('mapLoadingOverlay');
    if (!el) return;
    if (text) $('mapLoadingText').textContent = text;
    el.classList.toggle('hidden', !show);
}

async function loadCase(c) {
    if (state.operations.length > 0 && !confirm('当前 case 还有未保存的修改批次，切换将丢弃，确认？')) return;
    state.currentCase = c;
    state.operations = [];
    state.isPreview = false;
    state.workingStd = null;
    state.workingMeta = null;
    state.mapData = null;
    state.mapBounds = null;
    state.selectedTrackIds.clear();
    state.headingBindStart = false;
    state.headingBindEnd = false;
    state.headingKeyFrames = [];
    state.headingStartHeading = null;
    state.headingEndHeading = null;
    state.headingFocusKeyIdx = null;
    state.headingFocusEndpoint = null;
    state.headingPreview = null;
    state.xyBoundsDraft = { xMin: null, xMax: null, yMin: null, yMax: null };
    state._classOverridesCache = new Map();
    $('xyBoundsXMin').value = '';
    $('xyBoundsXMax').value = '';
    $('xyBoundsYMin').value = '';
    $('xyBoundsYMax').value = '';
    $('editClassSelect').value = '';
    updateHeadingBindUI();
    renderHeadingKeyFrames();
    showMapLoading(true, `加载中：${c.name}`);
    setStatus($('opStatus'), '加载中...');
    $('currentCaseTitle').textContent = c.name;
    renderCaseTree();
    scheduleRender();
    try {
        const data = await apiGet('/api/case', { path: c.std, root_hint: state.rootPath });
        state.casePayload = data;
        state.workingStd = data.std;
        state.workingMeta = data.meta;
        state.egoInfo = data.ego_info || null;
        // vttc_events: { frame_int_str: { tp_id_str: { vttc_s, distance_m? } } }
        state.vttcEvents = data.vttc_events || null;
        // 兼容旧 ego.json：补一个含全段的 interaction_windows
        if (state.egoInfo && !Array.isArray(state.egoInfo.interaction_windows)) {
            state.egoInfo.interaction_windows = [{
                interaction_start_frame: state.egoInfo.interaction_start_frame,
                interaction_end_frame: state.egoInfo.interaction_end_frame,
            }];
        }
        state.fps = data.video_info?.fps || 30;
        state.totalFrames = (data.std.frame_range?.[1] ?? 0) + 1;
        state.currentFrame = data.std.frame_range?.[0] ?? 0;

        $('frameSlider').min = data.std.frame_range?.[0] ?? 0;
        $('frameSlider').max = data.std.frame_range?.[1] ?? 0;
        $('frameSlider').value = state.currentFrame;
        $('trimFileStart').value = data.std.frame_range?.[0] ?? 0;
        $('trimFileEnd').value = data.std.frame_range?.[1] ?? 0;

        $('backupBadge').hidden = !data.has_backup;
        $('restoreBackupBtn').disabled = !data.has_backup;

        // 不再自动加载地图（前期加载较慢）。提示用户路径并保留手动载入按钮。
        if (data.xodr_path) {
            $('mapPathInput').value = data.xodr_path;
            $('mapStatusBadge').textContent = 'Map 未加载（手动载入）';
        } else {
            $('mapPathInput').value = '';
            $('mapStatusBadge').textContent = 'No Map';
        }
        $('mapClearBtn').disabled = true;

        rebuildTrackSelector();
        renderOperations();
        renderInteractionLegend();
        updateDirty();
        // 配置视频对照模式（若已处于视频模式则立刻加载视频流）
        if (typeof setupVideoForCase === 'function') setupVideoForCase(data);
        // 等下一帧画布尺寸生效后再适配视图，否则 boundingClientRect 可能仍是旧值
        requestAnimationFrame(() => fitMap());
        const t = data.timings_ms || {};
        const parts = Object.entries(t).map(([k, v]) => `${k.replace('_ms', '')}=${v}ms`).join(', ');
        setStatus($('opStatus'), parts ? `已加载（${parts}）` : '已加载');
    } catch (err) {
        setStatus($('opStatus'), `加载失败：${err.message}`, true);
        showMapLoading(true, `加载失败：${err.message}`);
        setTimeout(() => showMapLoading(false), 2500);
        return;
    }
    showMapLoading(false);
}

async function loadMap(path) {
    try {
        $('mapStatusBadge').textContent = '加载地图...';
        const data = await apiGet('/api/map', { path });
        state.mapData = data;
        state.mapBounds = data.bounds;
        $('mapStatusBadge').textContent = `Lanes ${data.lane_count}`;
        $('mapClearBtn').disabled = false;
        fitMap();
    } catch (err) {
        state.mapData = null;
        $('mapStatusBadge').textContent = 'Map 加载失败';
        $('mapClearBtn').disabled = true;
        setStatus($('opStatus'), err.message, true);
    }
}

function clearMap() {
    state.mapData = null;
    state.mapBounds = null;
    $('mapStatusBadge').textContent = $('mapPathInput').value.trim() ? 'Map 未加载（手动载入）' : 'No Map';
    $('mapClearBtn').disabled = true;
    // 已清除矢量地图，但保留底图与轨迹；重新适配视图避免视口悬空
    requestAnimationFrame(() => fitMap());
    scheduleRender();
}

// ---------- 可选底图（图像坐标系，原点在图像中心；切 case 时不清空） ---------- //
async function loadBgImage(path) {
    if (!path) return;
    const url = `/api/bg_image?path=${encodeURIComponent(path)}`;
    try {
        const img = await new Promise((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = () => reject(new Error('图像加载失败（路径不存在或格式不支持）'));
            im.src = url;
        });
        const mppInput = $('bgImageMpp');
        const mpp = parseFloat(mppInput?.value);
        state.bgImage = {
            img,
            name: path.split('/').pop() || path,
            path,
            width: img.naturalWidth,
            height: img.naturalHeight,
            mpp: isFinite(mpp) && mpp > 0 ? mpp : 0.035,
            visible: $('showBgImage')?.checked !== false,
        };
        updateBgImageStatus();
        // 若当前还没数据/地图，自动适配到底图范围
        if (!state.workingStd && !state.mapData) fitMap();
        scheduleRender();
    } catch (err) {
        alert(`底图载入失败：${err.message}`);
    }
}

function clearBgImage() {
    state.bgImage = null;
    updateBgImageStatus();
    scheduleRender();
}

function updateBgImageStatus() {
    const el = $('bgImageStatus');
    const clearBtn = $('bgImageClearBtn');
    if (state.bgImage?.img) {
        if (el) el.textContent = `${state.bgImage.name} · ${state.bgImage.width}×${state.bgImage.height} · ${state.bgImage.mpp.toFixed(4)} m/px`;
        if (clearBtn) clearBtn.disabled = false;
    } else {
        if (el) el.textContent = '未导入底图';
        if (clearBtn) clearBtn.disabled = true;
    }
}

function applyBgImageMpp() {
    const v = parseFloat($('bgImageMpp')?.value);
    if (!isFinite(v) || v <= 0) return;
    if (state.bgImage) {
        state.bgImage.mpp = v;
        updateBgImageStatus();
        scheduleRender();
    }
}

function computeBgImageBounds() {
    const bg = state.bgImage;
    if (!bg?.img) return null;
    const halfW = bg.width * bg.mpp / 2;
    const halfH = bg.height * bg.mpp / 2;
    return { min_x: -halfW, max_x: halfW, min_y: -halfH, max_y: halfH };
}

function drawBgImage() {
    const bg = state.bgImage;
    if (!bg?.img || bg.visible === false) return;
    const halfW = bg.width * bg.mpp / 2;
    const halfH = bg.height * bg.mpp / 2;
    if (_egoFrame.active) {
        // ego 模式下图像需随世界旋转：用四角变换 + 仿射重建
        const [ax, ay] = world2screen(-halfW,  halfH); // image (0,0)
        const [bx, by] = world2screen( halfW,  halfH); // image (W,0)
        const [dx, dy] = world2screen(-halfW, -halfH); // image (0,H)
        const W = bg.img.naturalWidth || bg.img.width;
        const H = bg.img.naturalHeight || bg.img.height;
        ctx.save();
        // canvas 仿射: a,b,c,d,e,f；将 (0,0)->A，(W,0)->B，(0,H)->D
        const m11 = (bx - ax) / W;
        const m12 = (by - ay) / W;
        const m21 = (dx - ax) / H;
        const m22 = (dy - ay) / H;
        ctx.transform(m11, m12, m21, m22, ax, ay);
        ctx.drawImage(bg.img, 0, 0);
        ctx.restore();
        return;
    }
    // 图像左上角对应世界坐标 (-halfW, +halfH)；右下角 (+halfW, -halfH)
    const [sx0, sy0] = world2screen(-halfW, halfH);
    const [sx1, sy1] = world2screen(halfW, -halfH);
    ctx.drawImage(bg.img, sx0, sy0, sx1 - sx0, sy1 - sy0);
}

// ---------- 视图：地图渲染 ---------- //
const canvas = $('mapCanvas');
const ctx = canvas.getContext('2d');
let renderQueued = false;

function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        renderMap();
    });
}

function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    canvas.width = rect.width * devicePixelRatio;
    canvas.height = rect.height * devicePixelRatio;
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
}

function fitMap() {
    // 视频模式下 mapView 由视频几何决定，不能被 BEV 的 fitMap 覆盖
    if (state.viewMode === 'video') {
        applyVideoView();
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w === 0 || h === 0) return;
    if (state.egoFrameView && state.egoInfo?.ego_id != null) {
        // ego 锁定模式：以 (0,0) 为中心，半径取注意力前向半轴 + 余量；保证 ego 居中
        const radius = 45;  // m，约 = attention_forward_m(35) + 余量
        const scale = Math.min(w, h) / (radius * 2) * 0.95;
        state.mapView.scale = scale;
        state.mapView.offsetX = w / 2;
        state.mapView.offsetY = h / 2;
        scheduleRender();
        return;
    }
    const b = state.mapBounds || computeTrackBounds() || computeBgImageBounds();
    if (!b) return;
    const dx = b.max_x - b.min_x || 1;
    const dy = b.max_y - b.min_y || 1;
    const pad = 0.95;
    const scale = Math.min(w / dx, h / dy) * pad;
    const cx = (b.min_x + b.max_x) / 2;
    const cy = (b.min_y + b.max_y) / 2;
    state.mapView.scale = scale;
    state.mapView.offsetX = w / 2 - cx * scale;
    state.mapView.offsetY = h / 2 + cy * scale;
    scheduleRender();
}

function computeTrackBounds() {
    if (!state.workingStd?.tracks) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let found = false;
    for (const track of Object.values(state.workingStd.tracks)) {
        const xs = track.x || [];
        const ys = track.y || [];
        for (let i = 0; i < xs.length; i++) {
            const x = xs[i], y = ys[i];
            if (x == null || y == null) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            found = true;
        }
    }
    if (!found) return null;
    return { min_x: minX, max_x: maxX, min_y: minY, max_y: maxY };
}

// Ego 视角变换缓存：每帧渲染前由 _refreshEgoFrame() 刷新
const _egoFrame = { active: false, x: 0, y: 0, cos: 1, sin: 0 };

function _refreshEgoFrame() {
    _egoFrame.active = false;
    if (!state.egoFrameView) return;
    const ego = state.egoInfo;
    if (!ego || ego.ego_id == null) return;
    const track = state.workingStd?.tracks?.[String(ego.ego_id)];
    if (!track) return;
    const idx = track.frames?.indexOf(state.currentFrame);
    if (idx == null || idx < 0) return;
    const ex = track.x?.[idx], ey = track.y?.[idx];
    if (ex == null || ey == null) return;
    // STD heading 为罗盘方位（0=+y，90=+x，CW）。让 ego 朝向对齐到屏幕"上"（世界 +y）
    // 等价于把世界相对坐标按 +heading_rad 做标准数学逆时针旋转。
    const h = track.heading?.[idx];
    const hRad = (h == null || !Number.isFinite(h)) ? 0 : h * Math.PI / 180.0;
    _egoFrame.active = true;
    _egoFrame.x = ex;
    _egoFrame.y = ey;
    _egoFrame.cos = Math.cos(hRad);
    _egoFrame.sin = Math.sin(hRad);
}

// 视频模式下若数据 y 方向与视频像素 y 方向"同向"（极少见），用户可在 UI 关闭 y 翻转。
// 默认 -1（与 BEV 一致：world +y 显示在屏幕上方）。
function _yMul() {
    if (state.viewMode === 'video' && state.videoCal && state.videoCal.yFlip === false) return 1;
    return -1;
}
function world2screen(x, y) {
    const m = _yMul();
    if (_egoFrame.active) {
        const dx = x - _egoFrame.x;
        const dy = y - _egoFrame.y;
        const rx = dx * _egoFrame.cos - dy * _egoFrame.sin;
        const ry = dx * _egoFrame.sin + dy * _egoFrame.cos;
        return [rx * state.mapView.scale + state.mapView.offsetX,
                m * ry * state.mapView.scale + state.mapView.offsetY];
    }
    return [x * state.mapView.scale + state.mapView.offsetX,
            m * y * state.mapView.scale + state.mapView.offsetY];
}
function screen2world(sx, sy) {
    const m = _yMul();
    const rx = (sx - state.mapView.offsetX) / state.mapView.scale;
    const ry = (sy - state.mapView.offsetY) / state.mapView.scale * m;
    if (_egoFrame.active) {
        const dx = rx * _egoFrame.cos + ry * _egoFrame.sin;
        const dy = -rx * _egoFrame.sin + ry * _egoFrame.cos;
        return [dx + _egoFrame.x, dy + _egoFrame.y];
    }
    return [rx, ry];
}

// ---------- 视频对照模式 ---------- //
const videoEl = $('caseVideo');
const mapWrapperEl = $('mapWrapper');

function _videoCalStorageKey() {
    return state.currentCase?.std ? `videoCal::${state.currentCase.std}` : null;
}
function loadVideoCalibration() {
    const k = _videoCalStorageKey();
    if (!k || typeof localStorage === 'undefined') return null;
    try {
        const v = JSON.parse(localStorage.getItem(k) || 'null');
        return (v && typeof v === 'object') ? v : null;
    } catch (_) { return null; }
}
function saveVideoCalibration() {
    const k = _videoCalStorageKey();
    if (!k || typeof localStorage === 'undefined') return;
    try { localStorage.setItem(k, JSON.stringify(state.videoCal)); } catch (_) {}
}

// 根据视频固有尺寸 + map-wrapper 实际尺寸 + meter_per_pixel 计算一组"默认对齐参数"。
// 假定：world (0,0) 对应 视频帧像素中心。出现偏差由用户用 offX/offY 微调。
function computeVideoBaseView() {
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return null;
    const rect = mapWrapperEl.getBoundingClientRect();
    const W = rect.width, H = rect.height;
    if (!W || !H) return null;
    const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
    const containerAR = W / H;
    const videoAR = vw / vh;
    let displayW, displayH;
    if (containerAR > videoAR) { displayH = H; displayW = H * videoAR; }
    else                       { displayW = W; displayH = W / videoAR; }
    const videoLeft = (W - displayW) / 2;
    const videoTop  = (H - displayH) / 2;
    const displayScale = displayW / vw;                       // CSS 像素 / 源像素
    const mpp = (state.videoCal.mpp != null && state.videoCal.mpp > 0)
        ? state.videoCal.mpp
        : (state.casePayload?.meter_per_pixel ?? null);
    if (!mpp || mpp <= 0) return null;
    const scaleBase = displayScale / mpp;                     // CSS 像素 / 米（k=1 时）
    return {
        scaleBase, displayScale, mpp,
        videoLeft, videoTop, displayW, displayH,
        wrapperW: W, wrapperH: H,
        offX0: W / 2,                                          // 默认 world(0,0) 在 wrapper 中心
        offY0: H / 2,
    };
}

// 把"标定参数"投到 state.mapView 上，并同步视频的 CSS transform。
function applyVideoView() {
    const base = computeVideoBaseView();
    if (!base) return;
    state.videoBaseView = base;
    const k = state.videoCal.scaleMul || 1;
    state.mapView.scale = base.scaleBase * k;
    state.mapView.offsetX = base.offX0 + (state.videoCal.offX || 0);
    state.mapView.offsetY = base.offY0 + (state.videoCal.offY || 0);
    syncVideoTransformFromMapView();
    scheduleRender();
}

// 每次渲染时根据当前 state.mapView 反推视频的 translate+scale。
// 推导: world(0,0) 当前应显示在 (offsetX, offsetY)；视频元素覆盖整个 wrapper，
//        变换前 world(0,0) 显示在 wrapper 中心 (W/2, H/2)；
//        变换 `translate(tx,ty) scale(K)` 以 transform-origin: 0 0 应用，
//        K = mapView.scale / scaleBase, tx = offsetX - W/2*K, ty = offsetY - H/2*K。
function syncVideoTransformFromMapView() {
    if (state.viewMode !== 'video') return;
    const base = state.videoBaseView || computeVideoBaseView();
    if (!base) return;
    state.videoBaseView = base;
    const K = state.mapView.scale / base.scaleBase;
    const tx = state.mapView.offsetX - base.wrapperW / 2 * K;
    const ty = state.mapView.offsetY - base.wrapperH / 2 * K;
    videoEl.style.transform = `translate(${tx}px, ${ty}px) scale(${K})`;
}

// 用户在视频模式下做拖拽/滚轮缩放后，把结果反写回 videoCal 并刷新标定输入框 +
// 持久化到 localStorage —— 否则下次 resize / 切换模式会丢失标定。
let _videoCalPersistTimer = null;
function snapshotMapViewToVideoCal() {
    if (state.viewMode !== 'video') return;
    const base = state.videoBaseView;
    if (!base) return;
    const scaleMul = state.mapView.scale / base.scaleBase;
    const offX = state.mapView.offsetX - base.offX0;
    const offY = state.mapView.offsetY - base.offY0;
    state.videoCal.scaleMul = scaleMul;
    state.videoCal.offX = offX;
    state.videoCal.offY = offY;
    const setVal = (id, v) => { const el = $(id); if (el != null) el.value = (typeof v === 'number' ? +v.toFixed(2) : v); };
    setVal('videoOffX', offX);
    setVal('videoOffY', offY);
    setVal('videoScaleMul', scaleMul);
    if (_videoCalPersistTimer) clearTimeout(_videoCalPersistTimer);
    _videoCalPersistTimer = setTimeout(() => { saveVideoCalibration(); }, 250);
}

function setVideoSource(url, path) {
    if (!videoEl) return;
    if (videoEl.dataset.srcPath === path) return;
    videoEl.dataset.srcPath = path || '';
    state.videoLoaded = false;
    state.videoBaseView = null;
    if (url) {
        videoEl.src = url;
        videoEl.load();
    } else {
        videoEl.removeAttribute('src');
        videoEl.load();
    }
}

function setupVideoForCase(data) {
    state.videoSrcPath = data?.paths?.video || null;
    const saved = loadVideoCalibration();
    state.videoCal = {
        mpp:      saved?.mpp ?? (data?.meter_per_pixel ?? null),
        offX:     saved?.offX ?? 0,
        offY:     saved?.offY ?? 0,
        scaleMul: saved?.scaleMul ?? 1,
        yFlip:    saved?.yFlip ?? true,
        boxAlpha: saved?.boxAlpha ?? 0.55,
    };
    // 同步标定 UI
    const setVal = (id, v) => { const el = $(id); if (el != null && v != null) el.value = v; };
    setVal('videoMpp', state.videoCal.mpp);
    setVal('videoOffX', state.videoCal.offX);
    setVal('videoOffY', state.videoCal.offY);
    setVal('videoScaleMul', state.videoCal.scaleMul);
    setVal('videoBoxAlpha', Math.round(state.videoCal.boxAlpha * 100));
    const yFlipEl = $('videoYFlip'); if (yFlipEl) yFlipEl.checked = !!state.videoCal.yFlip;
    setVal('videoOverlayPath', state.videoSrcPath || '');

    // 只在视频模式下立即加载视频流；BEV 模式下推迟到首次切换
    if (state.viewMode === 'video') {
        setVideoSource(data?.video_url || null, state.videoSrcPath);
        if (data?.video_url) setStatus($('videoOverlayStatus'), '视频加载中...');
        else setStatus($('videoOverlayStatus'), 'case 不含视频', true);
    } else {
        setStatus($('videoOverlayStatus'), data?.video_url ? '待加载' : 'case 不含视频');
    }
}

function setViewMode(mode) {
    if (mode === state.viewMode) return;
    state.viewMode = mode;
    const btn = $('viewModeBtn');
    if (btn) {
        btn.classList.toggle('is-active', mode === 'video');
        btn.textContent = mode === 'video' ? '🎬 视频对照' : '🎬 BEV 视图';
        btn.title = mode === 'video' ? '当前：视频对照（点击切回 BEV）' : '当前：BEV（点击切换到视频对照）';
    }
    mapWrapperEl.classList.toggle('video-mode', mode === 'video');
    const overlayBar = $('videoOverlayBar');
    if (overlayBar) overlayBar.classList.toggle('hidden', mode !== 'video');
    // BEV 专属控制栏在视频模式下隐藏
    document.querySelectorAll('.map-import-bar:not(.video-overlay-bar)').forEach(el => {
        el.classList.toggle('hidden', mode === 'video');
    });

    if (mode === 'video') {
        const url = state.casePayload?.video_url;
        if (url) {
            setVideoSource(url, state.videoSrcPath);
            if (state.videoLoaded) applyVideoView();
            setStatus($('videoOverlayStatus'), state.videoLoaded ? '已就绪' : '视频加载中...');
        } else {
            setStatus($('videoOverlayStatus'), 'case 不含视频，请手动输入路径', true);
        }
    } else {
        // 切回 BEV：清掉视频变换，恢复 BEV 视图
        if (videoEl) videoEl.style.transform = '';
        if (state.isPlaying) {
            // 视频正在播 → 停下，避免后台还在 advance currentTime
            try { videoEl.pause(); } catch (_) {}
        }
        requestAnimationFrame(() => fitMap());
    }
    scheduleRender();
}

if (videoEl) {
    videoEl.addEventListener('loadedmetadata', () => {
        state.videoLoaded = true;
        setStatus($('videoOverlayStatus'), `已就绪 ${videoEl.videoWidth}×${videoEl.videoHeight} @ ${(state.fps || 30)}fps`);
        if (state.viewMode === 'video') {
            applyVideoView();
            // 跳到当前帧
            videoSeekToFrame(state.currentFrame);
        }
    });
    videoEl.addEventListener('error', () => {
        state.videoLoaded = false;
        setStatus($('videoOverlayStatus'), '视频加载失败（路径或编码不可用）', true);
    });
}

function videoSeekToFrame(frame) {
    if (!videoEl || !videoEl.duration || !isFinite(videoEl.duration)) return;
    const fps = state.fps || 30;
    const t = Math.max(0, Math.min(videoEl.duration - 1e-3, frame / fps));
    if (Math.abs(videoEl.currentTime - t) > 1e-3) {
        try { videoEl.currentTime = t; } catch (_) {}
    }
}

let _videoRafId = null;
function videoPlaybackLoop() {
    if (state.viewMode !== 'video' || !state.isPlaying) { _videoRafId = null; return; }
    const fps = state.fps || 30;
    const fr = state.workingStd?.frame_range || [0, 0];
    const f = Math.round(videoEl.currentTime * fps);
    const clamped = Math.max(fr[0], Math.min(fr[1], f));
    if (clamped !== state.currentFrame) {
        state.currentFrame = clamped;
        $('frameSlider').value = state.currentFrame;
        updateTimeDisplay();
        syncBoundHeadingInputs();
    }
    if (clamped >= fr[1] && !videoEl.loop) {
        state.isPlaying = false;
        $('playBtn').textContent = '▶';
        try { videoEl.pause(); } catch (_) {}
        scheduleRender();
        return;
    }
    scheduleRender();
    _videoRafId = requestAnimationFrame(videoPlaybackLoop);
}

function renderMap() {
    resizeCanvas();
    _refreshEgoFrame();
    const rect = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);

    if (state.viewMode === 'video') {
        syncVideoTransformFromMapView();
        if (!state.workingStd) {
            $('frameDisplay').textContent = '-- / --';
            $('noMapHint').classList.toggle('hidden', false);
            return;
        }
        $('noMapHint').classList.toggle('hidden', true);
        // 视频底；canvas 半透明绘制框
        const alpha = (state.videoCal && typeof state.videoCal.boxAlpha === 'number')
            ? Math.max(0.05, Math.min(1, state.videoCal.boxAlpha))
            : 0.55;
        ctx.save();
        ctx.globalAlpha = alpha;
        drawTracks();
        ctx.restore();
        if (state.headingPreview) drawHeadingPreview();
        drawXyBounds();
        const fr = state.workingStd.frame_range || [0, 0];
        $('frameDisplay').textContent = `${state.currentFrame} / ${fr[1]}`;
        return;
    }

    // ---- BEV 模式（原行为）----
    const hasContent = state.workingStd || state.mapData || state.bgImage?.img;
    if (!hasContent) {
        $('frameDisplay').textContent = '-- / --';
        $('noMapHint').classList.toggle('hidden', false);
        return;
    }
    $('noMapHint').classList.toggle('hidden', true);

    if (state.bgImage?.img) drawBgImage();
    if (state.mapData) drawMap();
    if (state.workingStd) drawTracks();
    if (state.headingPreview) drawHeadingPreview();
    drawXyBounds();

    if (state.workingStd) {
        const fr = state.workingStd.frame_range || [0, 0];
        $('frameDisplay').textContent = `${state.currentFrame} / ${fr[1]}`;
    } else {
        $('frameDisplay').textContent = '-- / --';
    }
}

function drawMap() {
    const showLanes = $('showMapLanes').checked;
    const showMarks = $('showMapMarkings').checked;
    const isLight = state.renderStyle === 'light';
    const scale = state.mapView.scale || 1;       // 像素/米
    const widthMul = Math.max(0.7, Math.min(2.2, 1.0 + (10 - scale) * 0.04));  // scale 小→线粗一点

    // 1) 车道：按 lane.type 分色填充、不描边。覆盖 xodr 所有 lane 类型（driving/shoulder/biking/sidewalk/median/...）。
    //    不描边以避免相邻 lane 共享边重复描边导致的割裂感
    if (showLanes && state.mapData.lanes) {
        // dark 主题：稍暗、低饱和；light 主题：略亮、稍高饱和 — 都做半透明保证轨迹可见
        const LANE_FILL = isLight ? {
            driving:    'rgba(95, 108, 135, 0.22)',
            shoulder:   'rgba(146, 164, 122, 0.28)',  // 路肩 偏绿黄
            biking:     'rgba(120, 175, 130, 0.30)',  // 非机动车道 绿
            sidewalk:   'rgba(120, 165, 190, 0.30)',  // 人行道 蓝灰
            median:     'rgba(110, 160, 105, 0.32)',  // 中分带 深绿
            restricted: 'rgba(180, 145, 95, 0.28)',   // 限制区 偏橙
            parking:    'rgba(135, 130, 160, 0.25)',  // 停车 偏紫
            stop:       'rgba(180, 110, 90, 0.28)',   // 停车带 偏红
            border:     'rgba(95, 105, 95, 0.30)',
            curb:       'rgba(70, 80, 88, 0.40)',
            none:       'rgba(160, 160, 160, 0.15)',
            unknown:    'rgba(140, 140, 160, 0.18)',
        } : {
            driving:    'rgba(150, 158, 185, 0.14)',
            shoulder:   'rgba(140, 165, 130, 0.22)',
            biking:     'rgba(105, 175, 130, 0.25)',
            sidewalk:   'rgba(120, 175, 200, 0.22)',
            median:     'rgba(100, 165, 110, 0.28)',
            restricted: 'rgba(180, 138, 90, 0.22)',
            parking:    'rgba(155, 145, 195, 0.20)',
            stop:       'rgba(190, 110, 90, 0.22)',
            border:     'rgba(120, 132, 145, 0.22)',
            curb:       'rgba(80, 90, 102, 0.40)',
            none:       'rgba(180, 180, 200, 0.10)',
            unknown:    'rgba(160, 160, 180, 0.13)',
        };
        // driving 家族（匝道/出入口等）都按 driving 处理
        const drivingAliases = new Set([
            'driving', 'exit', 'entry', 'onramp', 'onRamp', 'offRamp', 'offramp',
            'connectingramp', 'connectingRamp', 'bidirectional',
        ]);

        ctx.save();
        const seenTypes = new Set();
        for (const lane of state.mapData.lanes) {
            if (!lane.polygon || lane.polygon.length < 3) continue;
            const raw = (lane.type || 'unknown');
            const tKey = drivingAliases.has(raw) ? 'driving' : raw;
            seenTypes.add(tKey);
            ctx.fillStyle = LANE_FILL[tKey] || LANE_FILL.unknown;
            ctx.beginPath();
            for (let i = 0; i < lane.polygon.length; i++) {
                const [sx, sy] = world2screen(lane.polygon[i][0], lane.polygon[i][1]);
                if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
            }
            ctx.closePath();
            ctx.fill();
        }
        ctx.restore();
        // 暴露当前帧出现过的 lane 类型供图例使用
        state._mapLaneTypesSeen = seenTypes;
    }

    // 2) 标线：分级绘制 + 去重共享 lane 分隔线
    if (showMarks && state.mapData.markings) {
        // 同一条 dashed 分隔线后端在两侧 lane 上各生成一份，按几何指纹去重
        const seen = new Set();
        const keyFor = (mk) => {
            const pts = mk.points;
            if (!pts || pts.length < 2) return null;
            const a = pts[0], b = pts[pts.length - 1];
            const r = (v) => Math.round(v * 10) / 10;
            const k1 = `${r(a[0])},${r(a[1])}|${r(b[0])},${r(b[1])}|${pts.length}`;
            const k2 = `${r(b[0])},${r(b[1])}|${r(a[0])},${r(a[1])}|${pts.length}`;
            return [k1, k2];
        };

        // 优先级低→高：dashed 在底，solid 中层，centerline 在最上层（最醒目）
        const order = ['dashed_white', 'solid_white', 'center_yellow'];
        const styleConf = {
            dashed_white: {
                color: isLight ? 'rgba(40,48,72,0.55)' : 'rgba(210,220,240,0.45)',
                lw: 1.4 * widthMul,
                dash: [Math.max(6, 6 * widthMul), Math.max(4, 4 * widthMul)],
            },
            solid_white: {
                color: isLight ? 'rgba(28,36,58,0.95)' : 'rgba(232,238,250,0.88)',
                lw: 2.2 * widthMul,
                dash: [],
            },
            center_yellow: {
                color: isLight ? '#c08416' : '#f4c14a',
                lw: 2.8 * widthMul,
                dash: [],
            },
        };

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (const tag of order) {
            const conf = styleConf[tag];
            ctx.strokeStyle = conf.color;
            ctx.lineWidth = conf.lw;
            ctx.setLineDash(conf.dash);
            for (const mk of state.mapData.markings) {
                if ((mk.style || 'dashed_white') !== tag) continue;
                if (!mk.points || mk.points.length < 2) continue;
                if (tag === 'dashed_white') {
                    // 去重：相邻 lane 共享同一条分隔线时仅画一次
                    const keys = keyFor(mk);
                    if (keys) {
                        if (seen.has(keys[0]) || seen.has(keys[1])) continue;
                        seen.add(keys[0]);
                    }
                }
                ctx.beginPath();
                for (let i = 0; i < mk.points.length; i++) {
                    const [sx, sy] = world2screen(mk.points[i][0], mk.points[i][1]);
                    if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
                }
                ctx.stroke();
            }
        }
        ctx.restore();
        ctx.setLineDash([]);
    }
}

function tailLength() {
    return Math.max(30, Math.round((state.fps || 30) * 2.0));
}

// 把一段连续帧（频段）的关键点（升序排好，至少 2 个）线性插值出每一帧 (x, y, heading)。
// 与后端 _segment_interp 同步。
function _interpKeysToFrames(keys) {
    // keys: [{frame, x, y, heading_resolved}]
    if (!keys || keys.length < 2) return [];
    const out = [];
    let seg = 0;
    const f0 = keys[0].frame, f1 = keys[keys.length - 1].frame;
    for (let f = f0; f <= f1; f++) {
        while (seg + 1 < keys.length - 1 && f > keys[seg + 1].frame) seg++;
        const a = keys[seg], b = keys[seg + 1];
        const denom = (b.frame - a.frame) || 1;
        const t = (f - a.frame) / denom;
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        const dh = ((b.heading - a.heading + 540) % 360) - 180;
        const h = ((a.heading + dh * t) % 360 + 360) % 360;
        out.push({ frame: f, x, y, heading: h });
    }
    return out;
}
function _resolveHeadingsForSeq(seq) {
    // seq: [{frame, x, y, heading?}] in frame-asc order
    return seq.map((p, i) => {
        if (p.heading != null && Number.isFinite(p.heading)) return ((p.heading % 360) + 360) % 360;
        const nb = (i + 1 < seq.length) ? seq[i + 1] : (i > 0 ? seq[i - 1] : null);
        if (!nb) return 0;
        const dx = (i + 1 < seq.length) ? (nb.x - p.x) : (p.x - nb.x);
        const dy = (i + 1 < seq.length) ? (nb.y - p.y) : (p.y - nb.y);
        if (dx === 0 && dy === 0) return 0;
        return ((Math.atan2(dx, dy) * 180 / Math.PI) % 360 + 360) % 360;
    });
}

// 给"补全轨迹"操作即时把扩展段并进现有轨迹（不修改 state.workingStd.tracks，返回新副本）。
function _materializeExtendTrackOp(op, currentTrackPayload) {
    if (!op.track_id || !op.points || op.points.length < 1) return null;
    const base = currentTrackPayload;
    if (!base || !base.frames?.length) return null;
    const initial = base.frames[0];
    const final = base.frames[base.frames.length - 1];
    const forwardPts = [];
    const backwardPts = [];
    for (const p of op.points) {
        const f = parseInt(p.frame, 10);
        if (!Number.isFinite(f) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (f > final) forwardPts.push({ frame: f, x: +p.x, y: +p.y, heading: (p.heading == null ? null : +p.heading) });
        else if (f < initial) backwardPts.push({ frame: f, x: +p.x, y: +p.y, heading: (p.heading == null ? null : +p.heading) });
        // 在范围内的点直接丢弃（前端预览不报错，后端会拒绝；让用户感知到不可补）
    }
    if (!forwardPts.length && !backwardPts.length) return null;

    forwardPts.sort((a, b) => a.frame - b.frame);
    backwardPts.sort((a, b) => a.frame - b.frame);

    const W = base.width?.[0] ?? 1.96;
    const H = base.height?.[0] ?? 5.0;
    const C = base.class?.[0] ?? 0;

    // 锚点（用现有轨迹的边界帧值）
    const lastIdx = base.frames.length - 1;
    const anchorFinal = {
        frame: final,
        x: base.x[lastIdx], y: base.y[lastIdx],
        heading: ((base.heading?.[lastIdx] ?? 0) % 360 + 360) % 360,
    };
    const anchorInitial = {
        frame: initial,
        x: base.x[0], y: base.y[0],
        heading: ((base.heading?.[0] ?? 0) % 360 + 360) % 360,
    };

    let prepend = [];
    let append = [];
    if (forwardPts.length) {
        const seq = [{ ...anchorFinal }, ...forwardPts];
        const hs = _resolveHeadingsForSeq(seq);
        seq.forEach((p, i) => { p.heading = hs[i]; });
        const filled = _interpKeysToFrames(seq);  // includes anchorFinal frame
        append = filled.slice(1);                 // 去掉锚点
    }
    if (backwardPts.length) {
        const seq = [...backwardPts, { ...anchorInitial }];
        const hs = _resolveHeadingsForSeq(seq);
        seq.forEach((p, i) => { p.heading = hs[i]; });
        const filled = _interpKeysToFrames(seq);  // includes anchorInitial frame as last
        prepend = filled.slice(0, -1);            // 去掉锚点
    }

    // 把现有轨迹 + 扩展段合在一起（按 frame 升序）
    const allRows = [
        ...prepend,
        ...base.frames.map((f, i) => ({
            frame: f,
            x: base.x[i], y: base.y[i],
            heading: base.heading?.[i] ?? 0,
        })),
        ...append,
    ];
    // 输出新 payload，列与现有 track 对齐
    const out = {
        frames: [], x: [], y: [], heading: [],
        width: [], height: [], class: [],
    };
    // 既有轨迹其它列（lonVelocity 等）只在原始帧范围内保留；扩展段填 NaN 由 drawTracks/getTrackProfile 忽略
    const extraCols = Object.keys(base).filter(k =>
        !['frames', 'x', 'y', 'heading', 'width', 'height', 'class'].includes(k));
    for (const c of extraCols) out[c] = [];
    const baseByFrame = new Map();
    base.frames.forEach((f, i) => baseByFrame.set(f, i));
    for (const row of allRows) {
        out.frames.push(row.frame);
        out.x.push(+row.x.toFixed(4));
        out.y.push(+row.y.toFixed(4));
        out.heading.push(+(((row.heading % 360) + 360) % 360).toFixed(4));
        const origIdx = baseByFrame.get(row.frame);
        out.width.push(origIdx != null ? base.width[origIdx] : W);
        out.height.push(origIdx != null ? base.height[origIdx] : H);
        out.class.push(origIdx != null ? (base.class?.[origIdx] ?? C) : C);
        for (const c of extraCols) {
            out[c].push(origIdx != null ? base[c][origIdx] : null);
        }
    }
    return {
        payload: out,
        forwardFrames: append.map(r => r.frame),
        backwardFrames: prepend.map(r => r.frame),
    };
}

// 给"新建轨迹"操作即时构造一条逐帧虚拟轨迹，让 drawTracks 立刻能看到它（不必等 /api/correct/preview）。
// 数学：与后端 _apply_create_track 同步——线性插值 x/y，heading 走 ±180° 最短路径。
function _materializeCreateTrackOp(op) {
    const pts = Array.isArray(op.points) ? op.points.slice() : [];
    if (pts.length < 2) return null;
    // 去重 + 按 frame 升序
    const byFrame = new Map();
    for (const p of pts) {
        const f = parseInt(p.frame, 10);
        if (!Number.isFinite(f) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        byFrame.set(f, p);
    }
    if (byFrame.size < 2) return null;
    const frames = [...byFrame.keys()].sort((a, b) => a - b);
    const ordered = frames.map(f => byFrame.get(f));
    // 解析每个关键点的 heading：用户填了取用户的；否则按相邻方向算
    const resolved = ordered.map((p, i) => {
        if (p.heading != null && Number.isFinite(p.heading)) return ((p.heading % 360) + 360) % 360;
        const nb = (i + 1 < ordered.length) ? ordered[i + 1] : (i > 0 ? ordered[i - 1] : null);
        if (!nb) return 0;
        const dx = (i + 1 < ordered.length) ? (nb.x - p.x) : (p.x - nb.x);
        const dy = (i + 1 < ordered.length) ? (nb.y - p.y) : (p.y - nb.y);
        if (dx === 0 && dy === 0) return 0;
        return ((Math.atan2(dx, dy) * 180 / Math.PI) % 360 + 360) % 360;
    });
    const f0 = frames[0], f1 = frames[frames.length - 1];
    const out = { frames: [], x: [], y: [], heading: [], width: [], height: [], class: [] };
    const W = +op.width || 1.96;
    const H = +op.height || 5.0;
    const C = Number.isFinite(+op.class_id) ? +op.class_id : 0;
    let seg = 0;
    for (let f = f0; f <= f1; f++) {
        while (seg + 1 < frames.length - 1 && f > frames[seg + 1]) seg++;
        const ka = frames[seg], kb = frames[seg + 1];
        const pa = ordered[seg], pb = ordered[seg + 1];
        const ha = resolved[seg], hb = resolved[seg + 1];
        const denom = (kb - ka) || 1;
        const t = (f - ka) / denom;
        const x = pa.x + (pb.x - pa.x) * t;
        const y = pa.y + (pb.y - pa.y) * t;
        const dh = ((hb - ha + 540) % 360) - 180;
        const h = ((ha + dh * t) % 360 + 360) % 360;
        out.frames.push(f);
        out.x.push(+x.toFixed(4));
        out.y.push(+y.toFixed(4));
        out.heading.push(+h.toFixed(4));
        out.width.push(W);
        out.height.push(H);
        out.class.push(C);
    }
    return out;
}

function buildOpsCache() {
    const deleted = new Set();
    const trackTrim = new Map();
    const fileTrim = [];
    const headingInterp = new Map();
    const merges = new Map();  // source_id -> keep_id（前端把 source 渲染成 keep 的别名）
    const xyBounds = [];  // [{xMin, xMax, yMin, yMax}] — AND 关系，逐帧筛除
    const classOverrides = new Map();  // resolvedTid(string) -> new class_id（后写覆盖前写）
    const createdTracks = {};      // 由 create_track op 实时生成的虚拟轨迹，key = 预测的新 id（与后端 max+1 同步）
    const extendedTracks = {};     // 由 extend_track op 把扩展段并进现有轨迹后的 payload，key = 目标 tid 字符串
    // 先扫一遍现有 id，用来给新增轨迹分配预测 id
    let _nextNewId = 0;
    if (state.workingStd?.tracks) {
        for (const k of Object.keys(state.workingStd.tracks)) {
            const v = parseInt(k, 10);
            if (Number.isFinite(v) && v > _nextNewId) _nextNewId = v;
        }
    }
    // 链式解析：若 id 已被并入某 keep，递归到最终的 keep
    const resolveAlias = (id) => {
        let cur = String(id);
        const seen = new Set([cur]);
        while (merges.has(cur) && !seen.has(merges.get(cur))) {
            cur = merges.get(cur);
            seen.add(cur);
        }
        return cur;
    };
    for (const op of state.operations) {
        if (op.type === 'delete_track') {
            deleted.add(resolveAlias(op.track_id));
        } else if (op.type === 'trim_track') {
            const k = resolveAlias(op.track_id);
            const arr = trackTrim.get(k) || [];
            arr.push({ s: op.start_frame, e: op.end_frame });
            trackTrim.set(k, arr);
        } else if (op.type === 'trim_file') {
            fileTrim.push({ s: op.start_frame, e: op.end_frame });
        } else if (op.type === 'edit_heading_interp') {
            const k = resolveAlias(op.track_id);
            const arr = headingInterp.get(k) || [];
            const rawKeys = Array.isArray(op.key_frames) ? op.key_frames : [];
            const rawHs = Array.isArray(op.key_headings) ? op.key_headings : [];
            const seen = new Set();
            const keys = [];
            rawKeys.forEach((kf, i) => {
                const f = parseInt(kf, 10);
                if (!Number.isFinite(f) || seen.has(f)) return;
                if (!(f > op.start_frame && f < op.end_frame)) return;
                seen.add(f);
                const rawH = rawHs[i];
                const h = (rawH != null && Number.isFinite(Number(rawH)))
                    ? ((Number(rawH) % 360) + 360) % 360 : null;
                keys.push({ frame: f, heading: h });
            });
            keys.sort((a, b) => a.frame - b.frame);
            const endH = (op.end_heading != null && Number.isFinite(Number(op.end_heading)))
                ? ((Number(op.end_heading) % 360) + 360) % 360
                : null;
            const startH = (op.start_heading != null && Number.isFinite(Number(op.start_heading)))
                ? ((Number(op.start_heading) % 360) + 360) % 360
                : null;
            arr.push({ s: op.start_frame, e: op.end_frame, keys, startH, endH });
            headingInterp.set(k, arr);
        } else if (op.type === 'merge_tracks') {
            const keep = resolveAlias(op.track_id);
            merges.set(String(op.source_id), keep);
        } else if (op.type === 'trim_xy_bounds') {
            xyBounds.push({
                xMin: op.x_min ?? null, xMax: op.x_max ?? null,
                yMin: op.y_min ?? null, yMax: op.y_max ?? null,
            });
        } else if (op.type === 'edit_class') {
            const k = resolveAlias(op.track_id);
            if (op.class_id != null && Number.isFinite(Number(op.class_id))) {
                classOverrides.set(k, Math.round(Number(op.class_id)));
            }
        } else if (op.type === 'create_track') {
            const track = _materializeCreateTrackOp(op);
            if (track) {
                _nextNewId += 1;
                op._previewId = _nextNewId;       // 标在 op 上方便 describeOp / 后续 lookup
                createdTracks[String(_nextNewId)] = track;
            }
        } else if (op.type === 'extend_track') {
            const tidStr = String(op.track_id);
            // 用前一次 extend 后的 payload 作为基准（同一 track 可多次扩展）；否则用 workingStd 原始 payload
            const base = extendedTracks[tidStr]?.payload || state.workingStd?.tracks?.[tidStr];
            if (base) {
                const ext = _materializeExtendTrackOp(op, base);
                if (ext) {
                    const prev = extendedTracks[tidStr];
                    extendedTracks[tidStr] = {
                        payload: ext.payload,
                        forwardFrames: (prev?.forwardFrames || []).concat(ext.forwardFrames),
                        backwardFrames: (prev?.backwardFrames || []).concat(ext.backwardFrames),
                    };
                }
            }
        }
    }
    // merges 在 op 处理过程中是增量构建的：若 heading_interp / trim_track 在 merge 之前写入，
    // 当时的 resolveAlias 还无法把 source 解析到最终 keep。这里再做一次最终 alias 重映射，
    // 使其与后端 `_apply_merge_tracks` "source 帧改名到 keep_id" 的语义保持一致。
    const remapTrackKeyedMap = (m) => {
        const moves = [];
        for (const oldK of m.keys()) {
            const newK = resolveAlias(oldK);
            if (newK !== oldK) moves.push([oldK, newK]);
        }
        for (const [oldK, newK] of moves) {
            const cur = m.get(newK) || [];
            // oldK 的条目在操作序列里早于 newK 的（因为发生在 merge 之前），按时间顺序前置
            m.set(newK, (m.get(oldK) || []).concat(cur));
            m.delete(oldK);
        }
    };
    remapTrackKeyedMap(headingInterp);
    // 注意：trackTrim 不在此处重映射 —— 后端语义是"trim 顺序应用，合并后到来的 source 新帧
    // 不受旧 trim 影响"。简单按 keep_id rekey 会让 keep 自身原始帧也被过滤，与后端不符。
    // 缓存给 getTrackClassId 使用，让 drawTracks/选中面板看到改写后的类别
    state._classOverridesCache = classOverrides;
    return { deleted, trackTrim, fileTrim, headingInterp, merges, xyBounds, classOverrides, createdTracks, extendedTracks };
}

function xyInBounds(x, y, boundsList) {
    if (!boundsList || !boundsList.length) return true;
    if (x == null || y == null) return false;
    for (const b of boundsList) {
        if (b.xMin != null && x < b.xMin) return false;
        if (b.xMax != null && x > b.xMax) return false;
        if (b.yMin != null && y < b.yMin) return false;
        if (b.yMax != null && y > b.yMax) return false;
    }
    return true;
}

function frameInRanges(frame, ranges) {
    if (!ranges || !ranges.length) return true;
    for (const r of ranges) {
        if (r.s != null && frame < r.s) return false;
        if (r.e != null && frame > r.e) return false;
    }
    return true;
}

function linearInterpVal(a, b, t) {
    if (a == null && b == null) return null;
    if (a == null) return b;
    if (b == null) return a;
    return +(Number(a) + (Number(b) - Number(a)) * t).toFixed(4);
}

function shortestHeadingInterp(a, b, t) {
    if (a == null && b == null) return null;
    if (a == null) return b;
    if (b == null) return a;
    const a0 = Number(a), a1 = Number(b);
    const delta = ((a1 - a0 + 540) % 360) - 180;
    return +(((a0 + delta * t) % 360 + 360) % 360).toFixed(4);
}

// 为每个 merge keep 构造一条虚拟轨迹：合并 keep+source 的 frames（重叠帧 keep 优先），
// 间隙帧线性插值 x/y/width/height/lonVelocity/latVelocity，heading 走最短路径。
// 与后端 _apply_merge_tracks 的合并 + 间隙插值口径一致。
function buildMergedTracks(merges) {
    if (!merges || merges.size === 0) return new Map();
    const tracks = state.workingStd?.tracks;
    if (!tracks) return new Map();
    const keepToSources = new Map();
    for (const [src, keep] of merges.entries()) {
        if (!keepToSources.has(keep)) keepToSources.set(keep, new Set([keep]));
        keepToSources.get(keep).add(src);
    }
    const result = new Map();
    for (const [keepId, srcSet] of keepToSources.entries()) {
        const keepTrack = tracks[keepId];
        if (!keepTrack) continue;
        const byFrame = new Map();  // frame -> { track, idx }
        const kf = keepTrack.frames || [];
        for (let i = 0; i < kf.length; i++) byFrame.set(kf[i], { track: keepTrack, idx: i });
        for (const sid of srcSet) {
            if (sid === keepId) continue;
            const st = tracks[sid];
            if (!st) continue;
            const sf = st.frames || [];
            for (let i = 0; i < sf.length; i++) {
                if (!byFrame.has(sf[i])) byFrame.set(sf[i], { track: st, idx: i });
            }
        }
        const knownFrames = [...byFrame.keys()].sort((a, b) => a - b);
        if (knownFrames.length === 0) continue;
        const fMin = knownFrames[0];
        const fMax = knownFrames[knownFrames.length - 1];
        const len = fMax - fMin + 1;
        const v = {
            frames: new Array(len),
            x: new Array(len), y: new Array(len),
            heading: new Array(len),
            width: new Array(len), height: new Array(len),
            class: keepTrack.class,
            lonVelocity: new Array(len), latVelocity: new Array(len),
        };
        for (let i = 0; i < len; i++) v.frames[i] = fMin + i;
        for (const fr of knownFrames) {
            const im = fr - fMin;
            const info = byFrame.get(fr);
            const t = info.track, j = info.idx;
            v.x[im] = t.x?.[j];
            v.y[im] = t.y?.[j];
            v.heading[im] = t.heading?.[j];
            v.width[im] = t.width?.[j];
            v.height[im] = t.height?.[j];
            v.lonVelocity[im] = t.lonVelocity?.[j];
            v.latVelocity[im] = t.latVelocity?.[j];
        }
        for (let p = 0; p < knownFrames.length - 1; p++) {
            const f0 = knownFrames[p], f1 = knownFrames[p + 1];
            if (f1 - f0 <= 1) continue;
            const i0 = f0 - fMin, i1 = f1 - fMin;
            for (let fm = f0 + 1; fm < f1; fm++) {
                const im = fm - fMin;
                const tt = (fm - f0) / (f1 - f0);
                v.x[im] = linearInterpVal(v.x[i0], v.x[i1], tt);
                v.y[im] = linearInterpVal(v.y[i0], v.y[i1], tt);
                v.heading[im] = shortestHeadingInterp(v.heading[i0], v.heading[i1], tt);
                v.width[im] = linearInterpVal(v.width[i0], v.width[i1], tt);
                v.height[im] = linearInterpVal(v.height[i0], v.height[i1], tt);
                v.lonVelocity[im] = linearInterpVal(v.lonVelocity[i0], v.lonVelocity[i1], tt);
                v.latVelocity[im] = linearInterpVal(v.latVelocity[i0], v.latVelocity[i1], tt);
            }
        }
        result.set(keepId, v);
    }
    return result;
}

function effectiveHeading(track, idx, headingRanges) {
    let h = track.heading?.[idx];
    if (h == null || !headingRanges || !headingRanges.length) return h;
    const frame = track.frames?.[idx];
    if (frame == null) return h;
    for (const r of headingRanges) {
        if (r.s == null || r.e == null || r.e <= r.s) continue;
        if (frame < r.s || frame > r.e) continue;
        // 构造锚点列表 [{frame, heading?}]：[s, ...keys, e]，端点 heading=null 表示用原值
        const anchorList = [{ frame: r.s, heading: r.startH != null ? r.startH : null }];
        for (const kf of (r.keys || [])) anchorList.push({ frame: kf.frame, heading: kf.heading });
        anchorList.push({ frame: r.e, heading: r.endH != null ? r.endH : null });
        let lo = anchorList[0], hi = anchorList[anchorList.length - 1];
        for (let i = 0; i < anchorList.length - 1; i++) {
            if (frame >= anchorList[i].frame && frame <= anchorList[i + 1].frame) {
                lo = anchorList[i]; hi = anchorList[i + 1]; break;
            }
        }
        let h0 = lo.heading;
        if (h0 == null) {
            const loIdx = track.frames.indexOf(lo.frame);
            if (loIdx < 0) continue;
            h0 = track.heading[loIdx];
        }
        let h1 = hi.heading;
        if (h1 == null) {
            const hiIdx = track.frames.indexOf(hi.frame);
            if (hiIdx < 0) continue;
            h1 = track.heading[hiIdx];
        }
        if (h0 == null || h1 == null) continue;
        let delta = h1 - h0;
        while (delta > 180) delta -= 360;
        while (delta < -180) delta += 360;
        const t = hi.frame === lo.frame ? 0 : (frame - lo.frame) / (hi.frame - lo.frame);
        h = ((h0 + delta * t) % 360 + 360) % 360;
    }
    return h;
}

function drawTracks() {
    const showBbox = $('showBbox').checked;
    const showTrail = $('showTrail').checked;
    const showLabels = $('showLabels').checked;
    const showSpeed = $('showSpeed').checked;
    if (!state.workingStd?.tracks) return;
    const tracks = state.workingStd.tracks;
    const f = state.currentFrame;
    const ops = buildOpsCache();
    if (!frameInRanges(f, ops.fileTrim)) return;  // 整文件裁剪：当前帧不在保留区间则不画
    const tailFrames = tailLength();
    const styleP = currentStyle();
    const mergedTracks = buildMergedTracks(ops.merges);

    // 光晕作为底层：在所有 bbox 之前绘制，让 bbox/箭头浮在光晕之上
    drawInteractionHalos();

    // 把已加入批次的"新建轨迹"叠到正常 tracks 之后一起画（id 是预测的 max+1，不会与现有冲突）
    const allTracks = ops.createdTracks && Object.keys(ops.createdTracks).length
        ? Object.assign({}, tracks, ops.createdTracks)
        : tracks;
    for (const [tid, rawTrack] of Object.entries(allTracks)) {
        const tidStr = String(tid);
        // 是合并 source（已并入某 keep）→ 不单独画
        if (ops.merges.has(tidStr)) continue;
        if (ops.deleted.has(tidStr)) continue;
        // extend_track 覆盖 > merge 虚拟轨迹 > 原始轨迹
        const track = (ops.extendedTracks && ops.extendedTracks[tidStr]?.payload)
            || mergedTracks.get(tidStr) || rawTrack;
        const idx = track.frames?.indexOf(f);
        if (idx === undefined || idx < 0) continue;
        const trackTrimRanges = ops.trackTrim.get(tidStr);
        // trim 仅约束 keep 自身原始帧；merge 后从 source 改名进来的帧不受旧 trim 影响
        // （镜像后端：trim 是顺序应用，merge 之后到来的新帧已晚于 trim 时刻）
        const rawFrameSet = mergedTracks.has(tidStr) ? new Set(rawTrack.frames || []) : null;
        const isFromMerge = rawFrameSet && !rawFrameSet.has(f);
        if (!isFromMerge && !frameInRanges(f, trackTrimRanges)) continue;
        // 当前帧 (x,y) 不在累计的 xy 范围内 → 跳过本帧的车体绘制（轨迹尾在下方各自判断）
        const curX = track.x?.[idx];
        const curY = track.y?.[idx];
        const xyOk = xyInBounds(curX, curY, ops.xyBounds);
        // 选中：自己被选 或 任一被并入的 source 被选
        let isSelected = state.selectedTrackIds.has(tidStr);
        if (!isSelected) {
            for (const sid of state.selectedTrackIds) {
                if (ops.merges.get(sid) === tidStr) { isSelected = true; break; }
            }
        }
        const profile = getTrackProfile(tidStr, track, idx);
        const baseColor = profile?.color || colorForId(parseInt(tidStr, 10));
        const color = isSelected ? '#ff6f6f' : baseColor;

        // 轨迹尾巴：从 (idx - tailFrames) 到 idx，alpha 渐变；尾段中超出裁剪/整文件区间的点跳过
        if (showTrail && track.x && track.y) {
            const startI = Math.max(0, idx - tailFrames);
            const span = idx - startI;
            if (span > 0) {
                for (let i = startI; i < idx; i++) {
                    const x1 = track.x[i], y1 = track.y[i];
                    const x2 = track.x[i + 1], y2 = track.y[i + 1];
                    if (x1 == null || y1 == null || x2 == null || y2 == null) continue;
                    const f1 = track.frames?.[i];
                    const f2 = track.frames?.[i + 1];
                    if (!frameInRanges(f1, ops.fileTrim) || !frameInRanges(f2, ops.fileTrim)) continue;
                    // trim 仅作用于原始帧；合并进来的帧不受约束
                    const f1FromMerge = rawFrameSet && !rawFrameSet.has(f1);
                    const f2FromMerge = rawFrameSet && !rawFrameSet.has(f2);
                    if (!f1FromMerge && !frameInRanges(f1, trackTrimRanges)) continue;
                    if (!f2FromMerge && !frameInRanges(f2, trackTrimRanges)) continue;
                    if (!xyInBounds(x1, y1, ops.xyBounds) || !xyInBounds(x2, y2, ops.xyBounds)) continue;
                    const t = (i - startI + 1) / span;
                    const aMin = styleP.trailMinAlpha, aMax = styleP.trailMaxAlpha;
                    const alpha = Math.round(aMin + t * (aMax - aMin));
                    const aHex = Math.max(0, Math.min(255, alpha)).toString(16).padStart(2, '0');
                    ctx.strokeStyle = color + aHex;
                    ctx.lineWidth = isSelected ? styleP.trailLineWidthSel : styleP.trailLineWidth;
                    const [sx1, sy1] = world2screen(x1, y1);
                    const [sx2, sy2] = world2screen(x2, y2);
                    ctx.beginPath();
                    ctx.moveTo(sx1, sy1);
                    ctx.lineTo(sx2, sy2);
                    ctx.stroke();
                }
            }
        }

        // 当前帧形状（heading 受 edit_heading_interp 操作影响实时插值）
        const x = track.x?.[idx]; const y = track.y?.[idx];
        const headingRanges = ops.headingInterp.get(tidStr);
        const heading = effectiveHeading(track, idx, headingRanges);
        if (x != null && y != null && xyOk) {
            if (showBbox) {
                drawShapeForClass(x, y, heading, profile, track, idx, color, isSelected);
            } else {
                drawDot(x, y, color, isSelected);
            }
            if (showLabels) drawLabel(x, y, tidStr, track, idx, color, isSelected, showSpeed);
        }
    }
    drawInteractionLabels();
}

const EGO_HALO_RGB = '255, 215, 0';     // 金 — 固定强度
const TP_HALO_RGB  = '255, 60, 60';     // 红 — 兜底色（events.csv 缺 interaction_type 或非 vttc 场景时）

// 与 nds_code/utils/step6_scenarioExtraction/vttc/extractor.py:_classify_interaction_type 优先级一致
// 高优先级覆盖低优先级：NEAR_COLLISION > OPPOSING > CROSSING > PET_CROSSING > FOLLOWING > LEADING
const INTERACTION_HALO_RGB = {
    NEAR_COLLISION: '255, 60, 60',    // 红     — VTTC < 阈值
    OPPOSING:       '110, 140, 255',  // 蓝紫   — 迎面（航向差 > 135°）
    CROSSING:       '255, 160, 40',   // 橙     — 横穿（5s 内预测最近距 < 阈值）
    PET_CROSSING:   '210, 80, 220',   // 品红   — PET 时差让行
    FOLLOWING:      '60, 200, 200',   // 青     — 自身在前（TP 跟随 ego）
    LEADING:        '80, 220, 140',   // 浅绿   — 自身在后（ego 跟随 TP）
};
const INTERACTION_LABEL_CN = {
    NEAR_COLLISION: '近碰撞 (VTTC)',
    OPPOSING:       '迎面',
    CROSSING:       '横穿',
    PET_CROSSING:   'PET 让行',
    FOLLOWING:      '跟车 (TP 在后)',
    LEADING:        '跟车 (TP 在前)',
};
const INTERACTION_ORDER = ['NEAR_COLLISION','OPPOSING','CROSSING','PET_CROSSING','FOLLOWING','LEADING'];

// 每个 interaction_type 的"自然时间尺度"：与 extractor 各判据阈值对齐。
// 用作 _vttcIntensity 的归一化分母，避免把 criticality≈3s 的 OPPOSING/CROSSING 也按 1.53s
// 去归一，导致全部被 clamp 到强度下限、光晕几乎不可见。
const INTERACTION_INTENSITY_SCALE_S = {
    NEAR_COLLISION: 1.53,  // VTTCConfig.vttc_threshold_s
    OPPOSING:       5.0,   // prediction_horizon_s（C5 走 C2 的预测视界）
    CROSSING:       5.0,   // prediction_horizon_s（C2）
    PET_CROSSING:   2.5,   // pet_threshold_s（C4）
    FOLLOWING:      3.0,   // thw_threshold_s（C3）
    LEADING:        3.0,
};

// TP 旁可切换的标签字段（值对应 events.csv 列名）。digits/unit 控制渲染格式。
const TP_LABEL_FIELDS = [
    { id: 'vttc_s',           name: 'VTTC',         unit: 's', digits: 2 },
    { id: 'criticality_s',    name: 'Criticality',  unit: 's', digits: 2 },
    { id: 'thw_s',            name: 'THW',          unit: 's', digits: 2 },
    { id: 'pet_s',            name: 'PET',          unit: 's', digits: 2 },
    { id: 'distance_m',       name: '距离',         unit: 'm', digits: 1 },
    { id: 'heading_diff_deg', name: '航向差',       unit: '°', digits: 0 },
];
const TP_LABEL_FIELD_BY_ID = Object.fromEntries(TP_LABEL_FIELDS.map(f => [f.id, f]));
function _formatLabelField(info, fieldId) {
    if (!fieldId || !info) return null;
    const spec = TP_LABEL_FIELD_BY_ID[fieldId];
    if (!spec) return null;
    const v = info[fieldId];
    if (v == null || !Number.isFinite(v)) return '—';
    return `${v.toFixed(spec.digits)} ${spec.unit}`;
}

function _trackPosAt(tid, frame) {
    const track = state.workingStd?.tracks?.[String(tid)];
    if (!track) return null;
    const idx = track.frames?.indexOf(frame);
    if (idx == null || idx < 0) return null;
    const x = track.x?.[idx], y = track.y?.[idx];
    if (x == null || y == null) return null;
    const w = track.width?.[idx] ?? null;
    const h = track.height?.[idx] ?? null;
    const heading = track.heading?.[idx] ?? null;
    return { track, idx, x, y, w, h, heading };
}

function _bboxScreenCorners(pos) {
    // pos: { x, y, w(=length 沿 heading), h(=widthLat), heading(deg, 罗盘) }
    if (!pos) return null;
    const length = pos.w, widthLat = pos.h;
    if (!Number.isFinite(length) || !Number.isFinite(widthLat) || length <= 0 || widthLat <= 0) return null;
    if (pos.heading == null || !Number.isFinite(pos.heading)) return null;
    const rad = pos.heading * Math.PI / 180;
    const fx = Math.sin(rad), fy = Math.cos(rad);     // 前向单位向量
    const sxw = Math.cos(rad), syw = -Math.sin(rad);  // 右向单位向量
    const hl = length / 2, hw = widthLat / 2;
    const cw = [
        [pos.x - fx * hl - sxw * hw, pos.y - fy * hl - syw * hw],
        [pos.x + fx * hl - sxw * hw, pos.y + fy * hl - syw * hw],
        [pos.x + fx * hl + sxw * hw, pos.y + fy * hl + syw * hw],
        [pos.x - fx * hl + sxw * hw, pos.y - fy * hl + syw * hw],
    ];
    return cw.map(([x, y]) => world2screen(x, y));
}

function _drawBboxGlow(pos, rgb, alpha) {
    // 沿 bbox 边界绘制柔和光晕：用 shadowBlur + 多次描边放大辉光，不画大片底色
    const corners = _bboxScreenCorners(pos);
    ctx.save();
    ctx.shadowColor = `rgba(${rgb}, ${Math.min(1, alpha + 0.25)})`;
    ctx.shadowBlur = 10 + 22 * alpha;                  // 强度越高，光晕越扩散
    ctx.strokeStyle = `rgba(${rgb}, ${Math.min(0.98, alpha + 0.35)})`;
    ctx.lineWidth = 3.0;
    ctx.lineJoin = 'round';
    if (corners) {
        ctx.beginPath();
        ctx.moveTo(corners[0][0], corners[0][1]);
        for (let i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1]);
        ctx.closePath();
    } else {
        // 无 bbox 信息（行人或缺失尺寸）：退化为小圆环
        const [sx, sy] = world2screen(pos.x, pos.y);
        const r = Math.max(8, ((pos.w ?? 1.5) + (pos.h ?? 1.5)) * Math.abs(state.mapView.scale) * 0.6);
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    // 多次描边让 shadowBlur 叠加得更明显（低强度 TP 也清晰可辨）
    ctx.stroke();
    ctx.stroke();
    ctx.stroke();
    ctx.restore();
}

function _vttcIntensity(info, fallbackThreshold) {
    // 越临界 → 光晕越浓。优先 criticality_s（融合多判据后的最小时间度量），缺失则回落 vttc_s。
    // 归一化分母按 interaction_type 取自然尺度（NEAR_COLLISION≈1.5s / CROSSING/OPPOSING≈5s / THW≈3s / PET≈2.5s），
    // 避免把 OPPOSING/CROSSING（criticality 常 2–5s）也用 1.53s 归一导致全部 clamp 在下限、光晕不可见。
    // lo 提到 0.55：即便最不临界的交互 TP 也明显可见（配合 _drawBboxGlow 的描边 alpha+0.35 与 3× 描边）；
    // hi 拉到 0.95 让最临界的几乎纯实色。
    const lo = 0.55, hi = 0.95;
    if (info == null) return lo;
    let v = info.criticality_s;
    if (v == null || !Number.isFinite(v)) v = info.vttc_s;
    if (v == null || !Number.isFinite(v)) return lo;
    const t = INTERACTION_INTENSITY_SCALE_S[info.interaction_type]
        || (fallbackThreshold > 0 ? fallbackThreshold : 1.53);
    const x = 1 - Math.max(0, v) / t;
    return Math.min(hi, Math.max(lo, x));
}

function _activeVttcEntries() {
    // 当前帧每个交互 TP 的 VTTC：优先用 events.csv，缺失时回退到 ego.tp_ids
    const out = new Map();  // tp_id_str -> { vttc_s }
    if (state.vttcEvents) {
        const bucket = state.vttcEvents[String(state.currentFrame)];
        if (bucket) {
            for (const [tp, info] of Object.entries(bucket)) out.set(String(tp), info);
        }
        return out;
    }
    const ego = state.egoInfo;
    if (!ego) return out;
    const windows = ego.interaction_windows || [{
        interaction_start_frame: ego.interaction_start_frame,
        interaction_end_frame: ego.interaction_end_frame,
    }];
    const inWindow = windows.some(w =>
        state.currentFrame >= (w.interaction_start_frame ?? -Infinity) &&
        state.currentFrame <= (w.interaction_end_frame ?? Infinity));
    if (!inWindow) return out;
    for (const tp of (ego.tp_ids || [])) out.set(String(tp), { vttc_s: NaN });
    return out;
}

// 在 bbox 之前绘制：沿 bbox 边界画光晕轮廓
function drawInteractionHalos() {
    const ego = state.egoInfo;
    if (!ego || ego.ego_id == null) return;
    // ego 光晕 — 固定强度
    const egoPos = _trackPosAt(ego.ego_id, state.currentFrame);
    if (egoPos) _drawBboxGlow(egoPos, EGO_HALO_RGB, 0.85);
    // 交互 TP 光晕 — 颜色按 interaction_type，强度按 criticality_s/vttc_s
    const threshold = ego.vttc_threshold_s || 1.53;
    for (const [tp, info] of _activeVttcEntries()) {
        if (String(tp) === String(ego.ego_id)) continue;
        const pos = _trackPosAt(tp, state.currentFrame);
        if (!pos) continue;
        const rgb = INTERACTION_HALO_RGB[info?.interaction_type] || TP_HALO_RGB;
        const intensity = _vttcIntensity(info, threshold);
        _drawBboxGlow(pos, rgb, intensity);
    }
}

// 把 label 放在该 track bbox 的"屏幕上方"（取 bbox 4 角 y 的最小值）
function _labelAnchorAbove(pos, fallbackPx) {
    const corners = _bboxScreenCorners(pos);
    const [sx, sy] = world2screen(pos.x, pos.y);
    if (!corners) return [sx, sy - fallbackPx];
    let yTop = Infinity;
    for (const [, cy] of corners) if (cy < yTop) yTop = cy;
    return [sx, yTop - 6];
}

// 在所有 bbox 之后绘制 ego 标签 + (可选) VTTC 标签
function drawInteractionLabels() {
    const ego = state.egoInfo;
    if (!ego || ego.ego_id == null) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const egoPos = _trackPosAt(ego.ego_id, state.currentFrame);
    if (egoPos) {
        const [ax, ay] = _labelAnchorAbove(egoPos, 26);
        const label = `EGO #${ego.ego_id}`;
        ctx.font = 'bold 13px sans-serif';
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(0,0,0,0.75)';
        ctx.fillRect(ax - tw / 2 - 5, ay - 18, tw + 10, 18);
        ctx.fillStyle = `rgb(${EGO_HALO_RGB})`;
        ctx.fillText(label, ax, ay - 4);
    }
    const labelField = state.tpLabelField;
    if (labelField && TP_LABEL_FIELD_BY_ID[labelField]) {
        ctx.font = 'bold 12px sans-serif';
        for (const [tp, info] of _activeVttcEntries()) {
            if (String(tp) === String(ego.ego_id)) continue;
            const pos = _trackPosAt(tp, state.currentFrame);
            if (!pos) continue;
            const text = _formatLabelField(info, labelField);
            if (text == null) continue;
            const [ax, ay] = _labelAnchorAbove(pos, 22);
            const tw = ctx.measureText(text).width;
            ctx.fillStyle = 'rgba(0,0,0,0.78)';
            ctx.fillRect(ax - tw / 2 - 5, ay - 16, tw + 10, 16);
            // 标签文字色复用该 TP 的交互类型色，便于一眼区分类别
            const rgb = INTERACTION_HALO_RGB[info?.interaction_type] || TP_HALO_RGB;
            ctx.fillStyle = `rgb(${rgb})`;
            ctx.fillText(text, ax, ay - 3);
        }
    }
    ctx.restore();
}

function drawShapeForClass(x, y, heading, profile, track, idx, color, isSelected) {
    if (profile?.kind === 'pedestrian') {
        drawCircleMeters(x, y, profile.radius, color, isSelected);
        return;
    }
    let length = null;
    let widthLat = null;
    if (profile?.kind === 'vru') {
        length = profile.length;
        widthLat = profile.width;
    } else {
        const dataLen = track.width?.[idx];
        const dataWid = track.height?.[idx];
        length = (dataLen != null && dataLen > 0) ? dataLen : (profile?.defaultLength ?? null);
        widthLat = (dataWid != null && dataWid > 0) ? dataWid : (profile?.defaultWidth ?? null);
    }
    if (length && widthLat && heading != null) {
        drawRotatedBbox(x, y, length, widthLat, heading, color, isSelected);
    } else {
        drawDot(x, y, color, isSelected);
    }
}

function drawCircleMeters(x, y, radiusMeters, color, isSelected) {
    const [sx, sy] = world2screen(x, y);
    const radiusPx = Math.max(3, radiusMeters * Math.abs(state.mapView.scale));
    const sp = currentStyle();
    ctx.beginPath();
    ctx.arc(sx, sy, radiusPx, 0, Math.PI * 2);
    ctx.closePath();
    ctx.fillStyle = color + (isSelected ? sp.circleFillAlphaSel : sp.circleFillAlpha);
    ctx.strokeStyle = color;
    ctx.lineWidth = isSelected ? sp.circleLineWidthSel : sp.circleLineWidth;
    ctx.fill();
    ctx.stroke();
}

function getTrackClassId(tid, track, idx) {
    // 客户端预览：若该 track 已被 edit_class 改写，优先返回新类别（避免重建 ops cache 死循环）
    const ov = state._classOverridesCache;
    if (ov && tid != null && ov.has(String(tid))) return ov.get(String(tid));
    const metaCls = state.workingMeta?.tracks?.[tid]?.class;
    if (metaCls != null && metaCls !== '') {
        const n = Number(metaCls);
        if (Number.isFinite(n)) return Math.round(n);
    }
    const stdCls = track?.class;
    if (Array.isArray(stdCls)) {
        const v = (idx != null && stdCls[idx] != null) ? stdCls[idx] : stdCls.find(x => x != null);
        if (v != null) {
            const n = Number(v);
            if (Number.isFinite(n)) return Math.round(n);
        }
    } else if (stdCls != null) {
        const n = Number(stdCls);
        if (Number.isFinite(n)) return Math.round(n);
    }
    return null;
}

function getTrackProfile(tid, track, idx) {
    const cid = getTrackClassId(tid, track, idx);
    if (cid == null) return null;
    const name = CLASS_ID_TO_NAME[cid];
    if (!name) return null;
    return CLASS_PROFILES[name] || null;
}

function drawRotatedBbox(cx, cy, length, widthLat, heading, color, isSelected) {
    const rad = heading * Math.PI / 180;
    const fx = Math.sin(rad);
    const fy = Math.cos(rad);
    const sxw = Math.cos(rad);
    const syw = -Math.sin(rad);
    const hl = length / 2;
    const hw = widthLat / 2;

    const cornersWorld = [
        [cx - fx * hl - sxw * hw, cy - fy * hl - syw * hw],
        [cx + fx * hl - sxw * hw, cy + fy * hl - syw * hw],
        [cx + fx * hl + sxw * hw, cy + fy * hl + syw * hw],
        [cx - fx * hl + sxw * hw, cy - fy * hl + syw * hw],
    ];
    const corners = cornersWorld.map(([x, y]) => world2screen(x, y));
    const sp = currentStyle();

    ctx.strokeStyle = color;
    ctx.lineWidth = isSelected ? sp.bboxLineWidthSel : sp.bboxLineWidth;
    ctx.fillStyle = color + (isSelected ? (sp.bboxFillAlphaSel || sp.bboxFillAlpha) : sp.bboxFillAlpha);
    ctx.beginPath();
    ctx.moveTo(corners[0][0], corners[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 中心方向线：与车体同色（透过半透明填充可见）
    const [csx, csy] = world2screen(cx, cy);
    const [fxs, fys] = world2screen(cx + fx * hl, cy + fy * hl);
    ctx.beginPath();
    ctx.moveTo(csx, csy);
    ctx.lineTo(fxs, fys);
    ctx.stroke();
}

function drawDot(x, y, color, isSelected) {
    const [sx, sy] = world2screen(x, y);
    const sp = currentStyle();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, isSelected ? sp.dotRadiusSel : sp.dotRadius, 0, Math.PI * 2);
    ctx.fill();
}

function trackSpeedKmh(track, idx) {
    const lon = track.lonVelocity?.[idx];
    const lat = track.latVelocity?.[idx];
    if (lon == null && lat == null) return null;
    const a = Number(lon) || 0;
    const b = Number(lat) || 0;
    return Math.sqrt(a * a + b * b) * 3.6;
}

function drawLabel(x, y, tid, track, idx, color, isSelected, showSpeed) {
    const [sx, sy] = world2screen(x, y);
    const sp = currentStyle();
    let label = `#${tid}`;
    if (showSpeed) {
        const v = trackSpeedKmh(track, idx);
        if (v != null) label += `  ${v.toFixed(1)} km/h`;
    }
    ctx.font = isSelected ? sp.labelFontSel : sp.labelFont;
    const fillColor = isSelected
        ? sp.labelColorSel
        : (sp.labelColor || color);
    if (sp.labelHalo && sp.labelHaloWidth > 0) {
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.lineWidth = sp.labelHaloWidth;
        ctx.strokeStyle = sp.labelHalo;
        ctx.strokeText(label, sx + 6, sy - 6);
    }
    ctx.fillStyle = fillColor;
    ctx.fillText(label, sx + 6, sy - 6);
}

function colorForId(id) {
    return FALLBACK_PALETTE[Math.abs(id) % FALLBACK_PALETTE.length];
}

function describeClass(classId) {
    if (classId == null) return '-';
    return CLASS_ID_TO_NAME[classId] || `cls${classId}`;
}

// ---------- 选中目标 / 多选 ---------- //
let dragging = null;
let lastDragMoved = false;

canvas.addEventListener('mousedown', (e) => {
    dragging = {
        x: e.clientX, y: e.clientY,
        ox: state.mapView.offsetX, oy: state.mapView.offsetY,
        moved: false,
    };
    lastDragMoved = false;
});
window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragging.x;
    const dy = e.clientY - dragging.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        dragging.moved = true;
        lastDragMoved = true;
    }
    state.mapView.offsetX = dragging.ox + dx;
    state.mapView.offsetY = dragging.oy + dy;
    scheduleRender();
});
window.addEventListener('mouseup', () => {
    const wasDragging = dragging && dragging.moved;
    dragging = null;
    if (wasDragging) snapshotMapViewToVideoCal();
});

canvas.addEventListener('click', (e) => {
    if (lastDragMoved) { lastDragMoved = false; return; }
    if (!state.workingStd) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    // 新建轨迹采点模式：单击 = 在当前帧加一个关键点（不再选中已有目标）
    if (state.createTrack.active) {
        const [wx, wy] = screen2world(sx, sy);
        addCreateTrackPoint({ frame: state.currentFrame, x: wx, y: wy, heading: null });
        return;
    }
    const f = state.currentFrame;
    let best = null;
    let bestDist = 30;
    for (const [tid, track] of Object.entries(state.workingStd.tracks)) {
        const idx = track.frames?.indexOf(f);
        if (idx === undefined || idx < 0) continue;
        const x = track.x?.[idx]; const y = track.y?.[idx];
        if (x == null || y == null) continue;
        const [tx, ty] = world2screen(x, y);
        const d = Math.hypot(tx - sx, ty - sy);
        if (d < bestDist) { bestDist = d; best = tid; }
    }
    if (best == null) {
        // 空白处单击（无 ctrl）清空选择
        if (!(e.ctrlKey || e.metaKey)) {
            state.selectedTrackIds.clear();
            refreshSelectedTrackPanel();
            scheduleRender();
        }
        return;
    }
    if (e.ctrlKey || e.metaKey) {
        toggleTrackSelection(best);
    } else {
        selectTrackSingle(best);
    }
});

function selectTrackSingle(tid) {
    state.selectedTrackIds.clear();
    state.selectedTrackIds.add(String(tid));
    $('trackSelector').value = String(tid);
    // 切换目标：清空仅对单条目标有意义的 heading 临时状态
    state.headingKeyFrames = [];
    state.headingStartHeading = null;
    state.headingEndHeading = null;
    state.headingFocusKeyIdx = null;
    state.headingFocusEndpoint = null;
    state.headingPreview = null;
    $('headingStart').value = '';
    $('headingEnd').value = '';
    $('headingStartOverride').value = '';
    $('headingEndOverride').value = '';
    renderHeadingKeyFrames();
    refreshSelectedTrackPanel();
    scheduleRender();
}

function toggleTrackSelection(tid) {
    const key = String(tid);
    if (state.selectedTrackIds.has(key)) state.selectedTrackIds.delete(key);
    else state.selectedTrackIds.add(key);
    if (state.selectedTrackIds.size === 1) {
        $('trackSelector').value = [...state.selectedTrackIds][0];
    } else {
        $('trackSelector').value = '';
    }
    refreshSelectedTrackPanel();
    scheduleRender();
}

function singleSelectedId() {
    if (state.selectedTrackIds.size !== 1) return null;
    return [...state.selectedTrackIds][0];
}

function rebuildTrackSelector() {
    const sel = $('trackSelector');
    sel.innerHTML = '';
    if (!state.workingStd?.tracks) return;
    const ids = Object.keys(state.workingStd.tracks).map(x => parseInt(x, 10)).sort((a, b) => a - b);
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = `— 选择目标（共 ${ids.length} 个）—`;
    sel.appendChild(empty);
    for (const id of ids) {
        const o = document.createElement('option');
        o.value = String(id);
        const meta = state.workingMeta?.tracks?.[String(id)];
        const cid = getTrackClassId(String(id), state.workingStd.tracks?.[String(id)], null);
        const clsLabel = describeClass(cid);
        o.textContent = meta
            ? `#${id}（${clsLabel}, frames=${meta.numFrames ?? '-'}）`
            : `#${id}（${clsLabel}）`;
        sel.appendChild(o);
    }
    populateMergeSelectors(ids);
    refreshSelectedTrackPanel();
}

function populateMergeSelectors(ids) {
    for (const sid of ['mergeKeepSelect', 'mergeSourceSelect']) {
        const el = $(sid);
        if (!el) continue;
        const prev = el.value;
        el.innerHTML = '';
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = '— 选择轨迹 —';
        el.appendChild(empty);
        for (const id of ids) {
            const o = document.createElement('option');
            o.value = String(id);
            const meta = state.workingMeta?.tracks?.[String(id)];
            const cid = getTrackClassId(String(id), state.workingStd.tracks?.[String(id)], null);
            const clsLabel = describeClass(cid);
            o.textContent = meta
                ? `#${id}（${clsLabel}, frames=${meta.numFrames ?? '-'}）`
                : `#${id}（${clsLabel}）`;
            el.appendChild(o);
        }
        if (prev && ids.includes(parseInt(prev, 10))) el.value = prev;
        else el.value = '';
    }
    refreshMergeBtnState();
}

function refreshMergeBtnState() {
    const k = $('mergeKeepSelect')?.value;
    const s = $('mergeSourceSelect')?.value;
    const btn = $('opMergeTracksBtn');
    if (btn) btn.disabled = !(k && s && k !== s);
}

function refreshSelectedTrackPanel() {
    const grid = $('selectedTrackMeta');
    grid.innerHTML = '';
    const info = $('selectionInfo');
    const count = state.selectedTrackIds.size;
    const tid = singleSelectedId();

    if (count > 1) {
        const ids = [...state.selectedTrackIds].sort((a, b) => Number(a) - Number(b));
        info.textContent = `已选 ${count} 条：${ids.map(x => '#' + x).join(', ')}（Ctrl+点击 增减）`;
        info.classList.add('is-multi');
    } else if (count === 1) {
        info.textContent = `已选 #${tid}（Ctrl+点击 可加入更多）`;
        info.classList.remove('is-multi');
    } else {
        info.textContent = '点击地图选中，Ctrl+点击 多选';
        info.classList.remove('is-multi');
    }

    $('opDeleteTrackBtn').disabled = count !== 1;
    $('opTrimTrackBtn').disabled = count !== 1;
    if ($('opExtendTrackBtn')) $('opExtendTrackBtn').disabled = count !== 1;
    $('opHeadingInterpBtn').disabled = count !== 1;
    $('opDeleteSelectedBtn').disabled = count === 0;
    $('clearSelectionBtn').disabled = count === 0;
    $('opDeleteSelectedBtn').textContent = `批量删除已选 (${count})`;
    $('editClassSelect').disabled = count !== 1;
    $('opEditClassBtn').disabled = count !== 1;

    if (!tid) {
        $('trimTrackForm').classList.add('hidden');
        $('editClassSelect').value = '';
        return;
    }
    const track = state.workingStd.tracks?.[tid];
    const meta = state.workingMeta?.tracks?.[tid];
    const frames = track?.frames || [];
    const init = frames.length ? frames[0] : '-';
    const final = frames.length ? frames[frames.length - 1] : '-';
    const cid = getTrackClassId(tid, track, null);
    const rows = [
        ['ID', tid],
        ['initialFrame', init],
        ['finalFrame', final],
        ['numFrames', frames.length],
        ['class', cid != null ? `${cid} · ${describeClass(cid)}` : (meta?.class ?? '-')],
        ['numLaneChanges', meta?.numLaneChanges ?? '-'],
    ];
    for (const [k, v] of rows) {
        const kEl = document.createElement('div'); kEl.className = 'key'; kEl.textContent = k;
        const vEl = document.createElement('div'); vEl.className = 'val'; vEl.textContent = String(v);
        grid.appendChild(kEl); grid.appendChild(vEl);
    }
    $('trimTrackStart').value = init !== '-' ? init : '';
    $('trimTrackEnd').value = final !== '-' ? final : '';
    if (!$('headingStart').value) $('headingStart').value = init !== '-' ? init : '';
    if (!$('headingEnd').value) $('headingEnd').value = final !== '-' ? final : '';
    $('editClassSelect').value = cid != null ? String(cid) : '';
    updateHeadingHints();
    updateHeadingPreview();
}

$('trackSelector').addEventListener('change', (e) => {
    if (e.target.value) selectTrackSingle(e.target.value);
});

// ---------- 操作管理 ---------- //
function addOperation(op) {
    state.operations.push(op);
    state.isPreview = false;
    renderOperations();
    updateDirty();
    scheduleRender();  // 客户端实时预览：加完操作画布立即反映
    setStatus($('opStatus'), `已加入：${describeOp(op)}`);
}

function removeOperation(idx) {
    state.operations.splice(idx, 1);
    state.isPreview = false;
    renderOperations();
    updateDirty();
    scheduleRender();
}

function describeOp(op) {
    if (op.type === 'delete_track') return `删除轨迹 #${op.track_id}`;
    if (op.type === 'trim_track') {
        const s = op.start_frame ?? '-∞';
        const e = op.end_frame ?? '+∞';
        return `裁剪轨迹 #${op.track_id} → 帧 [${s}, ${e}]`;
    }
    if (op.type === 'trim_file') {
        const s = op.start_frame ?? '-∞';
        const e = op.end_frame ?? '+∞';
        return `整文件裁剪 → 帧 [${s}, ${e}]`;
    }
    if (op.type === 'edit_heading_interp') {
        let ks = '';
        if (op.key_frames && op.key_frames.length) {
            const parts = op.key_frames.map((f, i) => {
                const h = op.key_headings?.[i];
                return (h != null && Number.isFinite(Number(h)))
                    ? `${f}@${Number(h).toFixed(1)}°` : `${f}`;
            });
            ks = `（关键: ${parts.join(', ')}）`;
        }
        const sh = (op.start_heading != null && Number.isFinite(Number(op.start_heading)))
            ? `，起始角=${Number(op.start_heading).toFixed(1)}°` : '';
        const eh = (op.end_heading != null && Number.isFinite(Number(op.end_heading)))
            ? `，结束角=${Number(op.end_heading).toFixed(1)}°` : '';
        return `Heading 插值 #${op.track_id} → [${op.start_frame}, ${op.end_frame}]${sh}${eh}${ks}`;
    }
    if (op.type === 'merge_tracks') {
        return `连接轨迹 #${op.source_id} → #${op.track_id}（保留 #${op.track_id}）`;
    }
    if (op.type === 'trim_xy_bounds') {
        const xMin = op.x_min != null ? Number(op.x_min).toFixed(1) : '-∞';
        const xMax = op.x_max != null ? Number(op.x_max).toFixed(1) : '+∞';
        const yMin = op.y_min != null ? Number(op.y_min).toFixed(1) : '-∞';
        const yMax = op.y_max != null ? Number(op.y_max).toFixed(1) : '+∞';
        return `坐标范围筛除 → x[${xMin}, ${xMax}], y[${yMin}, ${yMax}]`;
    }
    if (op.type === 'edit_class') {
        return `改类别 #${op.track_id} → ${op.class_id} · ${describeClass(op.class_id)}`;
    }
    if (op.type === 'create_track') {
        const pts = op.points || [];
        if (!pts.length) return `新建轨迹（类别 ${op.class_id}） · 无关键点`;
        const f0 = pts[0].frame;
        const f1 = pts[pts.length - 1].frame;
        return `新建轨迹（类别 ${op.class_id} · ${describeClass(op.class_id)}） · ${pts.length} 个关键点 · 帧 [${f0}, ${f1}]`;
    }
    if (op.type === 'extend_track') {
        const pts = op.points || [];
        const fs = pts.map(p => p.frame).filter(Number.isFinite);
        if (!fs.length) return `补全轨迹 #${op.track_id} · 无关键点`;
        const fmin = Math.min(...fs), fmax = Math.max(...fs);
        return `补全轨迹 #${op.track_id} · ${pts.length} 个关键点 · 帧 [${fmin}, ${fmax}]`;
    }
    return op.type;
}

function renderOperations() {
    const list = $('opList');
    list.innerHTML = '';
    $('opCountBadge').textContent = `${state.operations.length} 项`;
    $('opTabCount').textContent = String(state.operations.length);
    if (state.operations.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'op-list-empty';
        empty.textContent = '暂无修改';
        list.appendChild(empty);
    } else {
        state.operations.forEach((op, idx) => {
            const item = document.createElement('div');
            item.className = `op-item is-${op.type.replace(/_/g, '-')}`;
            const text = document.createElement('div');
            text.className = 'op-text';
            text.textContent = describeOp(op);
            const remove = document.createElement('button');
            remove.className = 'op-remove';
            remove.textContent = '×';
            remove.onclick = () => removeOperation(idx);
            item.appendChild(text);
            item.appendChild(remove);
            list.appendChild(item);
        });
    }
    const has = state.operations.length > 0;
    $('previewBtn').disabled = !has || !state.currentCase;
    $('saveBtn').disabled = !has || !state.currentCase;
    $('clearOpsBtn').disabled = !has;
}

function updateDirty() {
    const dirty = state.operations.length > 0 || state.isPreview;
    $('dirtyIndicator').classList.toggle('hidden', !dirty);
}

// ---------- 操作触发 ---------- //
$('opDeleteTrackBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) return;
    addOperation({ type: 'delete_track', track_id: parseInt(tid, 10) });
};

$('opDeleteSelectedBtn').onclick = () => {
    if (state.selectedTrackIds.size === 0) return;
    const ids = [...state.selectedTrackIds].map(x => parseInt(x, 10));
    for (const id of ids) addOperation({ type: 'delete_track', track_id: id });
    state.selectedTrackIds.clear();
    refreshSelectedTrackPanel();
    scheduleRender();
};

$('clearSelectionBtn').onclick = () => {
    state.selectedTrackIds.clear();
    refreshSelectedTrackPanel();
    scheduleRender();
};

$('opEditClassBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) return;
    const raw = $('editClassSelect').value;
    if (raw === '' || raw == null) { alert('请先选择目标类别'); return; }
    const newCid = parseInt(raw, 10);
    if (!Number.isFinite(newCid)) { alert('类别值无效'); return; }
    const curCid = getTrackClassId(tid, state.workingStd?.tracks?.[tid], null);
    if (curCid != null && curCid === newCid) {
        alert(`轨迹 #${tid} 当前已是 ${newCid} · ${describeClass(newCid)}，无需修改`);
        return;
    }
    addOperation({ type: 'edit_class', track_id: parseInt(tid, 10), class_id: newCid });
    refreshSelectedTrackPanel();
};

$('opTrimTrackBtn').onclick = () => {
    $('trimTrackForm').classList.toggle('hidden');
};
$('trimTrackUseCurrentEndBtn').onclick = () => { $('trimTrackEnd').value = state.currentFrame; };
$('trimTrackUseCurrentStartBtn').onclick = () => { $('trimTrackStart').value = state.currentFrame; };
$('trimTrackCancelBtn').onclick = () => { $('trimTrackForm').classList.add('hidden'); };
$('trimTrackConfirmBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) return;
    const s = parseFloat($('trimTrackStart').value);
    const e = parseFloat($('trimTrackEnd').value);
    const op = { type: 'trim_track', track_id: parseInt(tid, 10) };
    if (!Number.isNaN(s)) op.start_frame = Math.round(s);
    if (!Number.isNaN(e)) op.end_frame = Math.round(e);
    if (op.start_frame == null && op.end_frame == null) {
        alert('请至少填写起始帧或结束帧之一');
        return;
    }
    addOperation(op);
    $('trimTrackForm').classList.add('hidden');
};

function updateHeadingBindUI() {
    const sBtn = $('headingUseCurrentStartBtn');
    const eBtn = $('headingUseCurrentEndBtn');
    sBtn.classList.toggle('is-active', state.headingBindStart);
    eBtn.classList.toggle('is-active', state.headingBindEnd);
    sBtn.textContent = state.headingBindStart ? '起始帧 跟随中（再点解绑）' : '起始帧 = 当前帧';
    eBtn.textContent = state.headingBindEnd ? '结束帧 跟随中（再点解绑）' : '结束帧 = 当前帧';
}
$('headingUseCurrentStartBtn').onclick = () => {
    state.headingBindStart = !state.headingBindStart;
    if (state.headingBindStart) $('headingStart').value = state.currentFrame;
    updateHeadingBindUI();
};
$('headingUseCurrentEndBtn').onclick = () => {
    state.headingBindEnd = !state.headingBindEnd;
    if (state.headingBindEnd) $('headingEnd').value = state.currentFrame;
    updateHeadingBindUI();
};
function renderHeadingKeyFrames() {
    const el = $('headingKeyList');
    if (!el) return;
    el.innerHTML = '';
    if (!state.headingKeyFrames.length) {
        const p = document.createElement('span');
        p.className = 'key-chip-list-empty';
        p.textContent = '尚未添加中间关键帧';
        el.appendChild(p);
        return;
    }
    state.headingKeyFrames.forEach((kf, i) => {
        const chip = document.createElement('span');
        chip.className = 'key-chip';
        if (state.headingFocusKeyIdx === i) chip.classList.add('is-editing');
        chip.appendChild(document.createTextNode(`#${kf.frame}`));
        const sep = document.createElement('span');
        sep.className = 'key-chip-suffix';
        sep.textContent = '→';
        chip.appendChild(sep);
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.className = 'key-chip-angle-input';
        inp.step = '0.5';
        inp.min = '0';
        inp.max = '360';
        inp.value = Number.isFinite(kf.heading) ? Number(kf.heading).toFixed(1) : '';
        inp.title = '该关键帧的真实 heading 角度（度）';
        inp.addEventListener('focus', () => {
            state.headingFocusKeyIdx = i;
            state.headingFocusEndpoint = null;
            chip.classList.add('is-editing');
            updateHeadingPreview();
            scheduleRender();
        });
        inp.addEventListener('input', () => {
            const v = parseFloat(inp.value);
            if (Number.isFinite(v)) {
                state.headingKeyFrames[i].heading = ((v % 360) + 360) % 360;
            } else {
                state.headingKeyFrames[i].heading = null;
            }
            state.headingFocusKeyIdx = i;
            updateHeadingPreview();
            scheduleRender();
        });
        inp.addEventListener('blur', () => {
            // 失焦时若值为空，自动回填默认值
            if (!Number.isFinite(state.headingKeyFrames[i]?.heading)) {
                const tid = singleSelectedId();
                const def = tid ? getTrackHeadingAtFrame(tid, kf.frame) : null;
                if (def != null) {
                    state.headingKeyFrames[i].heading = def;
                    inp.value = def.toFixed(1);
                }
            }
            scheduleRender();
        });
        chip.appendChild(inp);
        const unit = document.createElement('span');
        unit.className = 'key-chip-suffix';
        unit.textContent = '°';
        chip.appendChild(unit);
        const x = document.createElement('button');
        x.className = 'key-chip-remove';
        x.type = 'button';
        x.title = '移除';
        x.textContent = '×';
        x.onclick = () => {
            state.headingKeyFrames.splice(i, 1);
            if (state.headingFocusKeyIdx === i) state.headingFocusKeyIdx = null;
            else if (state.headingFocusKeyIdx > i) state.headingFocusKeyIdx -= 1;
            state.headingPreview = null;
            renderHeadingKeyFrames();
            updateHeadingPreview();
            scheduleRender();
        };
        chip.appendChild(x);
        el.appendChild(chip);
    });
}

function getTrackHeadingAtFrame(tid, frame) {
    if (tid == null || !Number.isFinite(frame)) return null;
    const tracks = state.workingStd?.tracks;
    if (!tracks) return null;
    const ops = buildOpsCache();
    // 通过 alias 解析到真正的 keep
    let k = String(tid);
    const seen = new Set([k]);
    while (ops.merges.has(k) && !seen.has(ops.merges.get(k))) {
        k = ops.merges.get(k);
        seen.add(k);
    }
    const mergedTracks = buildMergedTracks(ops.merges);
    const track = mergedTracks.get(k) || tracks[k];
    if (!track || !Array.isArray(track.frames)) return null;
    const idx = track.frames.indexOf(parseInt(frame, 10));
    if (idx < 0) return null;
    const hr = ops.headingInterp.get(k);
    const h = effectiveHeading(track, idx, hr);
    if (h == null || !Number.isFinite(h)) return null;
    return ((h % 360) + 360) % 360;
}

function updateHeadingHints() {
    const tid = singleSelectedId();
    const s = parseInt($('headingStart').value, 10);
    const e = parseInt($('headingEnd').value, 10);
    const sH = $('headingStartHint');
    const eH = $('headingEndHint');
    const sOv = $('headingStartOverride');
    const eOv = $('headingEndOverride');
    if (sH) {
        const a = tid && Number.isFinite(s) ? getTrackHeadingAtFrame(tid, s) : null;
        sH.textContent = a != null ? `当前 ${a.toFixed(1)}°` : '';
        if (sOv) sOv.placeholder = a != null ? `留空 = ${a.toFixed(1)}°` : '留空 = 用现值';
    }
    if (eH) {
        const a = tid && Number.isFinite(e) ? getTrackHeadingAtFrame(tid, e) : null;
        eH.textContent = a != null ? `当前 ${a.toFixed(1)}°` : '';
        if (eOv) eOv.placeholder = a != null ? `留空 = ${a.toFixed(1)}°` : '留空 = 用现值';
    }
    // 同步更新关键帧 chip 上的角度
    renderHeadingKeyFrames();
}

function _previewAtFrame(tid, frame, heading) {
    if (tid == null || !Number.isFinite(frame) || !Number.isFinite(heading)) return null;
    const tracks = state.workingStd?.tracks;
    if (!tracks) return null;
    const ops = buildOpsCache();
    let k = String(tid);
    const seen = new Set([k]);
    while (ops.merges.has(k) && !seen.has(ops.merges.get(k))) {
        k = ops.merges.get(k);
        seen.add(k);
    }
    const mergedTracks = buildMergedTracks(ops.merges);
    const track = mergedTracks.get(k) || tracks[k];
    if (!track?.frames) return null;
    const i = track.frames.indexOf(frame);
    if (i < 0) return null;
    const x = track.x?.[i], y = track.y?.[i];
    if (x == null || y == null) return null;
    return { trackId: k, frame, x, y, heading: ((heading % 360) + 360) % 360 };
}

function updateHeadingPreview() {
    const tid = singleSelectedId();
    // 端点焦点优先
    if (state.headingFocusEndpoint === 'start' && state.headingStartHeading != null) {
        const sf = parseInt($('headingStart').value, 10);
        state.headingPreview = _previewAtFrame(tid, sf, state.headingStartHeading);
        return;
    }
    if (state.headingFocusEndpoint === 'end' && state.headingEndHeading != null) {
        const ef = parseInt($('headingEnd').value, 10);
        state.headingPreview = _previewAtFrame(tid, ef, state.headingEndHeading);
        return;
    }
    const idx = state.headingFocusKeyIdx;
    if (idx != null && state.headingKeyFrames[idx]) {
        const kf = state.headingKeyFrames[idx];
        if (Number.isFinite(kf.heading)) {
            state.headingPreview = _previewAtFrame(tid, kf.frame, kf.heading);
            return;
        }
    }
    state.headingPreview = null;
}

function drawXyBoundsRect(b, color, dashed) {
    const rect = canvas.getBoundingClientRect();
    const W = rect.width, H = rect.height;
    if (!W || !H) return;
    // 缺省侧夹到画布边缘外（让边界处线条不会落在画布边缘上被裁掉）
    const PAD = 6;  // 像素：让 stroke 至少在画布内能看见
    const sxLeftRaw = b.xMin != null ? world2screen(b.xMin, 0)[0] : -PAD;
    const sxRightRaw = b.xMax != null ? world2screen(b.xMax, 0)[0] : W + PAD;
    const syTopRaw = b.yMax != null ? world2screen(0, b.yMax)[1] : -PAD;     // yMax → 屏幕上方
    const syBottomRaw = b.yMin != null ? world2screen(0, b.yMin)[1] : H + PAD;  // yMin → 屏幕下方
    const x = Math.min(sxLeftRaw, sxRightRaw);
    const y = Math.min(syTopRaw, syBottomRaw);
    const w = Math.abs(sxRightRaw - sxLeftRaw);
    const h = Math.abs(syBottomRaw - syTopRaw);
    if (w <= 0 || h <= 0) return;

    // 1) 半透明填充（覆盖矩形内 — 即"保留区"）
    ctx.save();
    ctx.fillStyle = color + '22';  // ~13% alpha 填充，比之前更显眼
    ctx.fillRect(x, y, w, h);
    ctx.restore();

    // 2) 对被显式设置的边，画粗实/虚线；未设置的边不画，保持画布无边界感
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    if (dashed) ctx.setLineDash([10, 6]);
    ctx.beginPath();
    if (b.xMin != null) {
        const sx = world2screen(b.xMin, 0)[0];
        ctx.moveTo(sx, y); ctx.lineTo(sx, y + h);
    }
    if (b.xMax != null) {
        const sx = world2screen(b.xMax, 0)[0];
        ctx.moveTo(sx, y); ctx.lineTo(sx, y + h);
    }
    if (b.yMax != null) {
        const sy = world2screen(0, b.yMax)[1];
        ctx.moveTo(x, sy); ctx.lineTo(x + w, sy);
    }
    if (b.yMin != null) {
        const sy = world2screen(0, b.yMin)[1];
        ctx.moveTo(x, sy); ctx.lineTo(x + w, sy);
    }
    ctx.stroke();
    ctx.restore();

    // 3) 各边内侧标注边界值
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
    const labelBg = (text, lx, ly) => {
        const tw = ctx.measureText(text).width;
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(lx - 3, ly - 12, tw + 6, 15);
        ctx.fillStyle = color;
        ctx.fillText(text, lx, ly);
    };
    if (b.xMin != null) {
        const sx = world2screen(b.xMin, 0)[0];
        labelBg(`x≥${Number(b.xMin).toFixed(1)}`, sx + 4, Math.max(y + 14, 14));
    }
    if (b.xMax != null) {
        const sx = world2screen(b.xMax, 0)[0];
        const text = `x≤${Number(b.xMax).toFixed(1)}`;
        const tw = ctx.measureText(text).width;
        labelBg(text, sx - tw - 4, Math.max(y + 14, 14));
    }
    if (b.yMax != null) {
        const sy = world2screen(0, b.yMax)[1];
        labelBg(`y≤${Number(b.yMax).toFixed(1)}`, x + 6, Math.max(sy + 14, 14));
    }
    if (b.yMin != null) {
        const sy = world2screen(0, b.yMin)[1];
        labelBg(`y≥${Number(b.yMin).toFixed(1)}`, x + 6, sy - 4);
    }
    ctx.restore();
}

function drawXyBounds() {
    // 已加入操作的范围（深青色实线）
    const ops = buildOpsCache();
    for (const b of ops.xyBounds || []) {
        drawXyBoundsRect(b, '#22a39f', false);
    }
    // 草案范围（橙色虚线）
    const d = state.xyBoundsDraft;
    if (d && (d.xMin != null || d.xMax != null || d.yMin != null || d.yMax != null)) {
        drawXyBoundsRect(d, '#ff9f43', true);
        // 角落标注 4 个边界数值
        ctx.save();
        ctx.fillStyle = '#ff9f43';
        ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
        const labels = [];
        if (d.xMin != null) labels.push(`xMin=${Number(d.xMin).toFixed(1)}`);
        if (d.xMax != null) labels.push(`xMax=${Number(d.xMax).toFixed(1)}`);
        if (d.yMin != null) labels.push(`yMin=${Number(d.yMin).toFixed(1)}`);
        if (d.yMax != null) labels.push(`yMax=${Number(d.yMax).toFixed(1)}`);
        if (labels.length) {
            const text = labels.join('  ');
            const rect = canvas.getBoundingClientRect();
            ctx.fillStyle = 'rgba(0,0,0,0.55)';
            ctx.fillRect(8, rect.height - 26, ctx.measureText(text).width + 12, 20);
            ctx.fillStyle = '#ff9f43';
            ctx.fillText(text, 14, rect.height - 12);
        }
        ctx.restore();
    }
}

function drawHeadingPreview() {
    const p = state.headingPreview;
    if (!p) return;
    const tracks = state.workingStd?.tracks;
    if (!tracks) return;
    const track = tracks[p.trackId];
    if (!track) return;
    // 取该轨迹某帧的 width/height 估车体尺寸
    // 字段语义与 drawShapeForClass 保持一致：track.width = 纵向 length（沿 heading），track.height = 横向 widthLat
    const idx = (track.frames || []).indexOf(p.frame);
    let length = null, widthLat = null;
    if (idx >= 0) {
        length = track.width?.[idx];
        widthLat = track.height?.[idx];
    }
    if (length == null || !(length > 0)) length = track.width?.find?.((v) => v != null && v > 0) ?? 4;
    if (widthLat == null || !(widthLat > 0)) widthLat = track.height?.find?.((v) => v != null && v > 0) ?? 2;
    const rad = p.heading * Math.PI / 180;
    const fx = Math.sin(rad), fy = Math.cos(rad);
    const sxw = Math.cos(rad), syw = -Math.sin(rad);
    const hl = length / 2, hw = widthLat / 2;
    const corners = [
        [p.x - fx * hl - sxw * hw, p.y - fy * hl - syw * hw],
        [p.x + fx * hl - sxw * hw, p.y + fy * hl - syw * hw],
        [p.x + fx * hl + sxw * hw, p.y + fy * hl + syw * hw],
        [p.x - fx * hl + sxw * hw, p.y - fy * hl + syw * hw],
    ].map(([x, y]) => world2screen(x, y));
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = '#ff9f43';
    ctx.lineWidth = 2;
    ctx.fillStyle = 'rgba(255, 159, 67, 0.18)';
    ctx.beginPath();
    ctx.moveTo(corners[0][0], corners[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // 朝向箭头
    const [csx, csy] = world2screen(p.x, p.y);
    const [fxs, fys] = world2screen(p.x + fx * hl, p.y + fy * hl);
    ctx.beginPath();
    ctx.moveTo(csx, csy);
    ctx.lineTo(fxs, fys);
    ctx.stroke();
    // 文本：实时角度数值（带半透明底，提高可读性）
    ctx.setLineDash([]);
    const label = `帧 ${p.frame} → ${p.heading.toFixed(1)}°`;
    ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
    const tw = ctx.measureText(label).width;
    const lx = fxs + 6, ly = fys - 6;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(lx - 3, ly - 11, tw + 6, 14);
    ctx.fillStyle = '#ff9f43';
    ctx.fillText(label, lx, ly);
    ctx.restore();
}

function addHeadingKeyFrame(fr) {
    if (!Number.isFinite(fr)) { alert('请输入合法帧号'); return; }
    fr = Math.round(fr);
    const s = parseInt($('headingStart').value, 10);
    const e = parseInt($('headingEnd').value, 10);
    if (Number.isFinite(s) && fr <= s) { alert('关键帧必须严格大于起始帧'); return; }
    if (Number.isFinite(e) && fr >= e) { alert('关键帧必须严格小于结束帧'); return; }
    if (state.headingKeyFrames.some(k => k.frame === fr)) return;
    const tid = singleSelectedId();
    const def = tid ? getTrackHeadingAtFrame(tid, fr) : null;
    const heading = (def != null && Number.isFinite(def)) ? ((def % 360) + 360) % 360 : null;
    state.headingKeyFrames.push({ frame: fr, heading });
    state.headingKeyFrames.sort((a, b) => a.frame - b.frame);
    // 把焦点放到新添加的 chip，并立即触发预览
    const newIdx = state.headingKeyFrames.findIndex(k => k.frame === fr);
    state.headingFocusKeyIdx = newIdx;
    renderHeadingKeyFrames();
    updateHeadingPreview();
    scheduleRender();
}

['headingStart', 'headingEnd'].forEach((id) => {
    $(id).addEventListener('input', () => {
        updateHeadingHints();
        updateHeadingPreview();
        scheduleRender();
    });
});

function _bindEndpointHeadingInput(inputId, endpoint, stateKey) {
    const el = $(inputId);
    if (!el) return;
    el.addEventListener('focus', () => {
        state.headingFocusEndpoint = endpoint;
        state.headingFocusKeyIdx = null;
        updateHeadingPreview();
        scheduleRender();
    });
    el.addEventListener('input', () => {
        const v = parseFloat(el.value);
        state[stateKey] = Number.isFinite(v) ? ((v % 360) + 360) % 360 : null;
        state.headingFocusEndpoint = endpoint;
        state.headingFocusKeyIdx = null;
        updateHeadingPreview();
        scheduleRender();
    });
    el.addEventListener('blur', () => {
        // 失焦保留 preview 直到用户聚焦其它输入；不主动清除
    });
}
_bindEndpointHeadingInput('headingStartOverride', 'start', 'headingStartHeading');
_bindEndpointHeadingInput('headingEndOverride', 'end', 'headingEndHeading');

$('headingStartOverrideResetBtn').onclick = () => {
    $('headingStartOverride').value = '';
    state.headingStartHeading = null;
    if (state.headingFocusEndpoint === 'start') state.headingFocusEndpoint = null;
    updateHeadingPreview();
    scheduleRender();
};
$('headingEndOverrideResetBtn').onclick = () => {
    $('headingEndOverride').value = '';
    state.headingEndHeading = null;
    if (state.headingFocusEndpoint === 'end') state.headingFocusEndpoint = null;
    updateHeadingPreview();
    scheduleRender();
};

$('headingAddKeyBtn').onclick = () => {
    const v = parseInt($('headingKeyInput').value, 10);
    if (Number.isNaN(v)) { alert('请输入帧号'); return; }
    addHeadingKeyFrame(v);
    $('headingKeyInput').value = '';
};
$('headingAddCurrentKeyBtn').onclick = () => addHeadingKeyFrame(state.currentFrame);
$('headingKeyInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('headingAddKeyBtn').click(); }
});

$('opHeadingInterpBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) return;
    const s = parseInt($('headingStart').value, 10);
    const e = parseInt($('headingEnd').value, 10);
    if (Number.isNaN(s) || Number.isNaN(e)) { alert('请填写起始帧和结束帧'); return; }
    if (e <= s) { alert('结束帧必须大于起始帧'); return; }
    const kept = state.headingKeyFrames.filter(k => k.frame > s && k.frame < e);
    for (const k of kept) {
        if (!Number.isFinite(k.heading)) {
            alert(`关键帧 #${k.frame} 缺少 heading 角度，请填写`);
            return;
        }
    }
    const op = { type: 'edit_heading_interp', track_id: parseInt(tid, 10), start_frame: s, end_frame: e };
    if (kept.length) {
        op.key_frames = kept.map(k => k.frame);
        op.key_headings = kept.map(k => ((k.heading % 360) + 360) % 360);
    }
    if (state.headingStartHeading != null && Number.isFinite(state.headingStartHeading)) {
        op.start_heading = ((state.headingStartHeading % 360) + 360) % 360;
    }
    if (state.headingEndHeading != null && Number.isFinite(state.headingEndHeading)) {
        op.end_heading = ((state.headingEndHeading % 360) + 360) % 360;
    }
    addOperation(op);
    state.headingKeyFrames = [];
    state.headingStartHeading = null;
    state.headingEndHeading = null;
    state.headingFocusKeyIdx = null;
    state.headingFocusEndpoint = null;
    state.headingPreview = null;
    $('headingStartOverride').value = '';
    $('headingEndOverride').value = '';
    renderHeadingKeyFrames();
    updateHeadingHints();
};

$('mergeKeepSelect').onchange = refreshMergeBtnState;
$('mergeSourceSelect').onchange = refreshMergeBtnState;
$('mergeUseSelectedAsKeepBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) { alert('请先在地图或下拉中选中一个轨迹'); return; }
    $('mergeKeepSelect').value = String(tid);
    refreshMergeBtnState();
};
$('mergeUseSelectedAsSourceBtn').onclick = () => {
    const tid = singleSelectedId();
    if (!tid) { alert('请先在地图或下拉中选中一个轨迹'); return; }
    $('mergeSourceSelect').value = String(tid);
    refreshMergeBtnState();
};
$('opMergeTracksBtn').onclick = () => {
    const k = parseInt($('mergeKeepSelect').value, 10);
    const s = parseInt($('mergeSourceSelect').value, 10);
    if (Number.isNaN(k) || Number.isNaN(s)) { alert('请同时选择保留 ID 与源 ID'); return; }
    if (k === s) { alert('保留 ID 与源 ID 不能相同'); return; }
    addOperation({ type: 'merge_tracks', track_id: k, source_id: s });
    refreshMergeBtnState();
};

$('trimFileUseCurrentEndBtn').onclick = () => { $('trimFileEnd').value = state.currentFrame; };
$('trimFileResetBtn').onclick = () => {
    const fr = state.workingStd?.frame_range;
    if (fr) {
        $('trimFileStart').value = fr[0];
        $('trimFileEnd').value = fr[1];
    }
};
$('opTrimFileBtn').onclick = () => {
    const s = parseFloat($('trimFileStart').value);
    const e = parseFloat($('trimFileEnd').value);
    const op = { type: 'trim_file' };
    if (!Number.isNaN(s)) op.start_frame = Math.round(s);
    if (!Number.isNaN(e)) op.end_frame = Math.round(e);
    if (op.start_frame == null && op.end_frame == null) {
        alert('请至少填写起始帧或结束帧之一');
        return;
    }
    addOperation(op);
};

// ---------- 坐标范围筛除 ---------- //
function syncXyBoundsDraftFromInputs() {
    const parse = (id) => {
        const v = parseFloat($(id).value);
        return Number.isFinite(v) ? v : null;
    };
    state.xyBoundsDraft = {
        xMin: parse('xyBoundsXMin'),
        xMax: parse('xyBoundsXMax'),
        yMin: parse('xyBoundsYMin'),
        yMax: parse('xyBoundsYMax'),
    };
    scheduleRender();
}

function setXyBoundsInputs(b) {
    $('xyBoundsXMin').value = b.xMin != null ? Number(b.xMin).toFixed(2) : '';
    $('xyBoundsXMax').value = b.xMax != null ? Number(b.xMax).toFixed(2) : '';
    $('xyBoundsYMin').value = b.yMin != null ? Number(b.yMin).toFixed(2) : '';
    $('xyBoundsYMax').value = b.yMax != null ? Number(b.yMax).toFixed(2) : '';
    syncXyBoundsDraftFromInputs();
}

['xyBoundsXMin', 'xyBoundsXMax', 'xyBoundsYMin', 'xyBoundsYMax'].forEach((id) => {
    $(id).addEventListener('input', syncXyBoundsDraftFromInputs);
});

$('xyBoundsUseViewBtn').onclick = () => {
    const rect = canvas.getBoundingClientRect();
    const [wxA, wyA] = screen2world(0, 0);
    const [wxB, wyB] = screen2world(rect.width, rect.height);
    setXyBoundsInputs({
        xMin: Math.min(wxA, wxB),
        xMax: Math.max(wxA, wxB),
        yMin: Math.min(wyA, wyB),
        yMax: Math.max(wyA, wyB),
    });
};

$('xyBoundsUseDataBtn').onclick = () => {
    const tracks = state.workingStd?.tracks;
    if (!tracks) { alert('当前没有轨迹数据'); return; }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let found = false;
    for (const t of Object.values(tracks)) {
        const xs = t.x || [], ys = t.y || [];
        for (let i = 0; i < xs.length; i++) {
            const x = xs[i], y = ys[i];
            if (x == null || y == null) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            found = true;
        }
    }
    if (!found) { alert('未找到有效 xy 数据'); return; }
    setXyBoundsInputs({ xMin: minX, xMax: maxX, yMin: minY, yMax: maxY });
};

$('xyBoundsResetBtn').onclick = () => {
    setXyBoundsInputs({ xMin: null, xMax: null, yMin: null, yMax: null });
};

$('opTrimXyBoundsBtn').onclick = () => {
    const d = state.xyBoundsDraft || {};
    if (d.xMin == null && d.xMax == null && d.yMin == null && d.yMax == null) {
        alert('请至少填写一个边界值');
        return;
    }
    if (d.xMin != null && d.xMax != null && d.xMin >= d.xMax) {
        alert('xMin 必须小于 xMax');
        return;
    }
    if (d.yMin != null && d.yMax != null && d.yMin >= d.yMax) {
        alert('yMin 必须小于 yMax');
        return;
    }
    const op = { type: 'trim_xy_bounds' };
    if (d.xMin != null) op.x_min = d.xMin;
    if (d.xMax != null) op.x_max = d.xMax;
    if (d.yMin != null) op.y_min = d.yMin;
    if (d.yMax != null) op.y_max = d.yMax;
    addOperation(op);
    // 草案保留在面板里便于继续调整 / 再次加入；如不希望保留可在此清空
};

$('clearOpsBtn').onclick = () => {
    if (!confirm('撤销当前批次会丢弃所有未保存的操作。确认？')) return;
    state.operations = [];
    state.isPreview = false;
    renderOperations();
    updateDirty();
    scheduleRender();
    setStatus($('opStatus'), '已撤销批次');
};

$('previewBtn').onclick = async () => {
    if (!state.currentCase || state.operations.length === 0) return;
    showMapLoading(true, '统计中（向后端校验）...');
    setStatus($('opStatus'), '统计中...');
    try {
        const data = await apiPost('/api/correct/preview', {
            std_path: state.currentCase.std,
            operations: state.operations,
            fps: state.fps,
        });
        // 仅取 summary；workingStd 不替换（前端已实时预览）
        const s = data.summary;
        const parts = [];
        if (s.deleted_track_ids?.length) parts.push(`删除 ${s.deleted_track_ids.length} 条`);
        if (s.trimmed_track_ids?.length) parts.push(`裁剪 ${s.trimmed_track_ids.length} 条`);
        if (s.heading_edited_ids?.length) parts.push(`heading 插值 ${s.heading_edited_ids.length} 条`);
        if (s.file_trim) parts.push(`整文件裁剪 [${s.file_trim[0] ?? '-∞'}, ${s.file_trim[1] ?? '+∞'}]`);
        if (s.xy_bounds?.length) parts.push(`坐标范围筛除 ${s.xy_bounds.length} 段`);
        parts.push(`剩余 ${s.remaining_tracks} 条 / ${s.remaining_rows} 行`);
        setStatus($('opStatus'), `统计：${parts.join('；')}`, false, true);
    } catch (err) {
        setStatus($('opStatus'), `统计失败：${err.message}`, true);
    } finally {
        showMapLoading(false);
    }
};

$('saveBtn').onclick = async () => {
    if (!state.currentCase || state.operations.length === 0) return;
    if (!confirm('确认保存修改并替换原文件？\n首次保存会自动备份原文件为 *.bak。')) return;
    showMapLoading(true, '保存中：写入磁盘并替换原文件...');
    setStatus($('opStatus'), '保存中...');
    $('saveBtn').disabled = true;
    try {
        const data = await apiPost('/api/correct/save', {
            std_path: state.currentCase.std,
            operations: state.operations,
            fps: state.fps,
        });
        setStatus($('opStatus'), `已保存：剩余 ${data.summary.remaining_tracks} 条 / ${data.summary.remaining_rows} 行`, false, true);
        state.operations = [];
        state.isPreview = false;
        $('backupBadge').hidden = false;
        $('restoreBackupBtn').disabled = false;
        renderOperations();
        updateDirty();
        await loadCase(state.currentCase);  // loadCase 内部会切换遮罩为「加载中」并最终关闭
    } catch (err) {
        setStatus($('opStatus'), `保存失败：${err.message}`, true);
        showMapLoading(true, `保存失败：${err.message}`);
        setTimeout(() => showMapLoading(false), 2500);
        $('saveBtn').disabled = false;
    }
};

$('restoreBackupBtn').onclick = async () => {
    if (!state.currentCase) return;
    if (!confirm('从 *.bak 恢复磁盘上的原文件？\n这会覆盖当前已保存的修改，并删除 .bak 文件。')) return;
    showMapLoading(true, '恢复中：从 .bak 还原...');
    setStatus($('opStatus'), '恢复中...');
    try {
        await apiPost('/api/correct/restore', { std_path: state.currentCase.std });
        state.operations = [];
        state.isPreview = false;
        $('backupBadge').hidden = true;
        $('restoreBackupBtn').disabled = true;
        await loadCase(state.currentCase);  // loadCase 接管遮罩
        setStatus($('opStatus'), '已从备份恢复', false, true);
    } catch (err) {
        setStatus($('opStatus'), `恢复失败：${err.message}`, true);
        showMapLoading(true, `恢复失败：${err.message}`);
        setTimeout(() => showMapLoading(false), 2500);
    }
};

// ---------- 面板切换 ---------- //
function applyPanelState() {
    const layout = $('appLayout');
    layout.classList.toggle('has-sidebar', state.panelSidebar);
    layout.classList.toggle('has-inspector', state.panelInspector);
    $('toggleSidebarBtn').classList.toggle('is-active', state.panelSidebar);
    $('toggleInspectorBtn').classList.toggle('is-active', state.panelInspector);
    scheduleRender();
}
$('toggleSidebarBtn').onclick = () => { state.panelSidebar = !state.panelSidebar; applyPanelState(); };
$('toggleInspectorBtn').onclick = () => { state.panelInspector = !state.panelInspector; applyPanelState(); };

// ---------- 控件 ---------- //
function syncBoundHeadingInputs() {
    if (state.headingBindStart) $('headingStart').value = state.currentFrame;
    if (state.headingBindEnd) $('headingEnd').value = state.currentFrame;
}

$('frameSlider').addEventListener('input', (e) => {
    state.currentFrame = parseInt(e.target.value, 10);
    updateTimeDisplay();
    syncBoundHeadingInputs();
    if (state.viewMode === 'video') videoSeekToFrame(state.currentFrame);
    scheduleRender();
});
$('prevFrameBtn').onclick = () => seekFrame(-1);
$('nextFrameBtn').onclick = () => seekFrame(1);

function seekFrame(delta) {
    if (!state.workingStd) return;
    const fr = state.workingStd.frame_range || [0, 0];
    state.currentFrame = Math.max(fr[0], Math.min(fr[1], state.currentFrame + delta));
    $('frameSlider').value = state.currentFrame;
    updateTimeDisplay();
    syncBoundHeadingInputs();
    if (state.viewMode === 'video') videoSeekToFrame(state.currentFrame);
    scheduleRender();
}

function updateTimeDisplay() {
    const fr = state.workingStd?.frame_range || [0, 0];
    $('timeDisplay').textContent = `frame ${state.currentFrame} / ${fr[1]}`;
}

$('playBtn').onclick = () => {
    state.isPlaying = !state.isPlaying;
    $('playBtn').textContent = state.isPlaying ? '⏸' : '▶';
    if (state.viewMode === 'video') {
        if (state.isPlaying) {
            // 速度倍率应用到 video 上（避免和原 playLoop 的定时器抢权）
            const speed = parseFloat($('speedSelect').value) || 1;
            videoEl.playbackRate = speed;
            videoSeekToFrame(state.currentFrame);
            const playP = videoEl.play();
            if (playP && playP.catch) playP.catch(() => {});
            if (!_videoRafId) _videoRafId = requestAnimationFrame(videoPlaybackLoop);
        } else {
            try { videoEl.pause(); } catch (_) {}
        }
        return;
    }
    if (state.isPlaying) playLoop();
};
// 速度切换：视频模式下同步给 video 元素
$('speedSelect').addEventListener('change', () => {
    if (state.viewMode === 'video' && videoEl) {
        videoEl.playbackRate = parseFloat($('speedSelect').value) || 1;
    }
});
let lastPlayTime = 0;
function playLoop() {
    if (!state.isPlaying) return;
    const speed = parseFloat($('speedSelect').value) || 1;
    const interval = 1000 / (state.fps * speed);
    const now = performance.now();
    if (now - lastPlayTime >= interval) {
        const fr = state.workingStd?.frame_range || [0, 0];
        if (state.currentFrame >= fr[1]) {
            state.isPlaying = false;
            $('playBtn').textContent = '▶';
            return;
        }
        state.currentFrame += 1;
        $('frameSlider').value = state.currentFrame;
        updateTimeDisplay();
        syncBoundHeadingInputs();
        scheduleRender();
        lastPlayTime = now;
    }
    requestAnimationFrame(playLoop);
}

['showMapLanes', 'showMapMarkings', 'showBbox', 'showTrail', 'showLabels', 'showSpeed'].forEach(id => {
    $(id).addEventListener('change', scheduleRender);
});
$('showLegend').addEventListener('change', () => {
    $('classLegend').classList.toggle('hidden', !$('showLegend').checked);
});

const _egoFrameToggle = $('egoFrameView');
if (_egoFrameToggle) {
    _egoFrameToggle.addEventListener('change', () => {
        state.egoFrameView = !!_egoFrameToggle.checked;
        // 切换时重置视图：进入 ego 模式以 ego 为中心；退出时回到全局适配
        fitMap();
    });
}
const _tpLabelFieldSel = $('tpLabelField');
if (_tpLabelFieldSel) {
    _tpLabelFieldSel.value = state.tpLabelField || '';
    _tpLabelFieldSel.addEventListener('change', () => {
        state.tpLabelField = _tpLabelFieldSel.value || '';
        scheduleRender();
    });
}
const _interactionLegendToggle = $('showInteractionLegend');
if (_interactionLegendToggle) {
    _interactionLegendToggle.checked = !!state.showInteractionLegend;
    _interactionLegendToggle.addEventListener('change', () => {
        state.showInteractionLegend = !!_interactionLegendToggle.checked;
        renderInteractionLegend();
    });
}

// ---------- 视频对照视图：切换按钮 + 标定 UI ---------- //
$('viewModeBtn')?.addEventListener('click', () => {
    setViewMode(state.viewMode === 'video' ? 'bev' : 'video');
});

const _onVideoCalChange = (key, opts = {}) => (e) => {
    const v = parseFloat(e.target.value);
    if (!Number.isFinite(v)) return;
    if (opts.positive && !(v > 0)) return;       // mpp / scaleMul 必须 > 0，避免除零
    state.videoCal[key] = v;
    saveVideoCalibration();
    if (state.viewMode === 'video') applyVideoView();
};
$('videoMpp')?.addEventListener('input', _onVideoCalChange('mpp', { positive: true }));
$('videoOffX')?.addEventListener('input', _onVideoCalChange('offX'));
$('videoOffY')?.addEventListener('input', _onVideoCalChange('offY'));
$('videoScaleMul')?.addEventListener('input', _onVideoCalChange('scaleMul', { positive: true }));
$('videoBoxAlpha')?.addEventListener('input', (e) => {
    const pct = parseFloat(e.target.value);
    if (Number.isFinite(pct)) {
        state.videoCal.boxAlpha = Math.max(0.05, Math.min(1, pct / 100));
        saveVideoCalibration();
        scheduleRender();
    }
});
$('videoYFlip')?.addEventListener('change', (e) => {
    state.videoCal.yFlip = !!e.target.checked;
    saveVideoCalibration();
    scheduleRender();
});
$('videoOverlayResetBtn')?.addEventListener('click', () => {
    state.videoCal.offX = 0;
    state.videoCal.offY = 0;
    state.videoCal.scaleMul = 1;
    state.videoCal.yFlip = true;
    state.videoCal.boxAlpha = 0.55;
    state.videoCal.mpp = state.casePayload?.meter_per_pixel ?? null;
    saveVideoCalibration();
    $('videoOffX').value = 0;
    $('videoOffY').value = 0;
    $('videoScaleMul').value = 1;
    $('videoYFlip').checked = true;
    $('videoBoxAlpha').value = 55;
    if (state.videoCal.mpp != null) $('videoMpp').value = state.videoCal.mpp;
    if (state.viewMode === 'video') applyVideoView();
});
$('videoOverlayLoadBtn')?.addEventListener('click', () => {
    const path = $('videoOverlayPath').value.trim();
    if (!path) { setStatus($('videoOverlayStatus'), '请输入视频路径', true); return; }
    state.videoSrcPath = path;
    const url = `/api/video?path=${encodeURIComponent(path)}`;
    if (state.casePayload) state.casePayload.video_url = url;
    setVideoSource(url, path);
    setStatus($('videoOverlayStatus'), '视频加载中...');
    if (state.viewMode !== 'video') setViewMode('video');
});

// 浏览器尺寸变化时（不止视频模式）重新对齐：BEV 不受影响，视频模式重新算 base
window.addEventListener('resize', () => {
    if (state.viewMode === 'video') applyVideoView();
});

// 关键：sidebar / inspector 收起/展开会改变 mapWrapper 宽度，但不会触发 window.resize。
// 这种情况下 videoBaseView 必须重算，否则视频与框错位。用 ResizeObserver 直接盯 wrapper。
if (typeof ResizeObserver !== 'undefined' && mapWrapperEl) {
    let _vidResizeTimer = null;
    const _ro = new ResizeObserver(() => {
        if (state.viewMode !== 'video') return;
        // 合并连续多次回调（如动画过渡过程中），动画结束时再算一次
        if (_vidResizeTimer) clearTimeout(_vidResizeTimer);
        _vidResizeTimer = setTimeout(() => { applyVideoView(); }, 60);
    });
    _ro.observe(mapWrapperEl);
}

function renderClassLegend() {
    const el = $('classLegend');
    if (!el) return;
    el.innerHTML = '';
    const order = [0, 1, 2, 6, 5, 4, 3];
    for (const cid of order) {
        const name = CLASS_ID_TO_NAME[cid];
        const profile = CLASS_PROFILES[name];
        if (!profile) continue;
        const row = document.createElement('div');
        row.className = 'class-legend-row';
        const sw = document.createElement('span');
        sw.className = 'class-legend-swatch' + (profile.kind === 'pedestrian' ? ' is-circle' : '');
        sw.style.background = profile.color;
        const nm = document.createElement('span');
        nm.className = 'class-legend-name';
        nm.textContent = name;
        row.appendChild(sw);
        row.appendChild(nm);
        el.appendChild(row);
    }
}
renderClassLegend();

// VTTC 交互类型图例：只在场景含 events.csv (vttc 提取器输出) 时才显示
function renderInteractionLegend() {
    const el = $('interactionLegend');
    if (!el) return;
    // 仅当后端提供了 vttc_events 时显示，避免污染非 vttc 场景
    const enabled = state.showInteractionLegend && !!state.vttcEvents;
    el.classList.toggle('hidden', !enabled);
    if (!enabled) { el.innerHTML = ''; return; }
    // 仅展示当前场景实际出现过的类型，按预定义优先级排序
    const seen = new Set();
    for (const bucket of Object.values(state.vttcEvents || {})) {
        for (const info of Object.values(bucket || {})) {
            const t = info?.interaction_type;
            if (t && INTERACTION_HALO_RGB[t]) seen.add(t);
        }
    }
    const types = INTERACTION_ORDER.filter(t => seen.has(t));
    if (!types.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'class-legend-title';
    title.textContent = '交互类型';
    el.appendChild(title);
    for (const t of types) {
        const row = document.createElement('div');
        row.className = 'class-legend-row';
        const sw = document.createElement('span');
        sw.className = 'class-legend-swatch';
        const rgb = INTERACTION_HALO_RGB[t];
        sw.style.background = `rgb(${rgb})`;
        sw.style.boxShadow = `0 0 8px rgba(${rgb}, 0.85)`;
        const nm = document.createElement('span');
        nm.className = 'class-legend-name';
        nm.textContent = INTERACTION_LABEL_CN[t] || t;
        row.appendChild(sw);
        row.appendChild(nm);
        el.appendChild(row);
    }
}

$('fitMapBtn').onclick = fitMap;
$('mapLoadBtn').onclick = async () => {
    const path = $('mapPathInput').value.trim();
    if (!path) return;
    await loadMap(path);
};
$('mapClearBtn').onclick = clearMap;
function applyRenderStyle() {
    document.getElementById('appLayout').setAttribute('data-render-style', state.renderStyle);
    const btn = $('renderStyleBtn');
    if (btn) btn.textContent = `🎨 风格：${state.renderStyle === 'light' ? '浅' : '深'}`;
    scheduleRender();
}
$('renderStyleBtn').onclick = () => {
    state.renderStyle = state.renderStyle === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('renderStyle', state.renderStyle); } catch (_) {}
    applyRenderStyle();
};

$('bgImageLoadBtn').onclick = async () => {
    const path = $('bgImagePathInput').value.trim();
    if (!path) { alert('请输入底图路径'); return; }
    await loadBgImage(path);
};
$('bgImagePathInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('bgImageLoadBtn').click();
});
$('bgImageClearBtn').onclick = clearBgImage;
$('bgImageMpp').addEventListener('input', applyBgImageMpp);
$('showBgImage').addEventListener('change', () => {
    if (state.bgImage) state.bgImage.visible = $('showBgImage').checked;
    scheduleRender();
});
updateBgImageStatus();
applyRenderStyle();

canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const [wx, wy] = screen2world(mx, my);
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    state.mapView.scale *= factor;
    const [sx, sy] = world2screen(wx, wy);
    state.mapView.offsetX += mx - sx;
    state.mapView.offsetY += my - sy;
    scheduleRender();
    if (state.viewMode === 'video') snapshotMapViewToVideoCal();
}, { passive: false });

// ---------- 初始化 ---------- //
$('scanBtn').onclick = doScan;
$('pathInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doScan(); });
$('searchInput').addEventListener('input', renderCaseTree);

window.addEventListener('resize', () => scheduleRender());
window.addEventListener('beforeunload', (e) => {
    if (state.operations.length > 0) {
        e.preventDefault();
        e.returnValue = '';
    }
});

function setupInspectorTabs() {
    const tabs = document.querySelectorAll('.inspector-tab');
    const panels = document.querySelectorAll('.inspector-card[data-panel]');
    tabs.forEach((tab) => {
        tab.addEventListener('click', () => {
            const target = tab.dataset.tab;
            tabs.forEach((t) => t.classList.toggle('is-active', t === tab));
            panels.forEach((p) => p.classList.toggle('is-active', p.dataset.panel === target));
        });
    });
}

function switchInspectorTab(name) {
    const tab = document.querySelector(`.inspector-tab[data-tab="${name}"]`);
    if (tab) tab.click();
}

setupInspectorTabs();
applyPanelState();
renderOperations();
refreshSelectedTrackPanel();
renderHeadingKeyFrames();
renderCreateTrackPoints();
scheduleRender();

// ---------- 新建轨迹 ---------- //
function _sortCreateTrackPoints() {
    state.createTrack.points.sort((a, b) => a.frame - b.frame);
}

function addCreateTrackPoint(p) {
    if (!Number.isFinite(p.frame) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    // 同一帧已存在 → 用新坐标覆盖（用户可能想纠正之前点错的位置）
    const existing = state.createTrack.points.findIndex(q => q.frame === p.frame);
    const rec = { frame: p.frame|0, x: +p.x, y: +p.y, heading: (p.heading == null ? null : +p.heading) };
    if (existing >= 0) state.createTrack.points[existing] = rec;
    else state.createTrack.points.push(rec);
    _sortCreateTrackPoints();
    renderCreateTrackPoints();
    scheduleRender();
}

function removeCreateTrackPoint(frame) {
    const i = state.createTrack.points.findIndex(p => p.frame === frame);
    if (i >= 0) state.createTrack.points.splice(i, 1);
    renderCreateTrackPoints();
    scheduleRender();
}

function clearCreateTrackPoints() {
    state.createTrack.points = [];
    renderCreateTrackPoints();
    scheduleRender();
}

// 给某关键点解析最终 heading：若用户填了取用户的；否则取相邻点连线方向（compass: 0=+y, CW）。
function _resolveCreateTrackHeading(idx) {
    const pts = state.createTrack.points;
    const p = pts[idx];
    if (p.heading != null && Number.isFinite(p.heading)) return ((p.heading % 360) + 360) % 360;
    const nb = (idx + 1 < pts.length) ? pts[idx + 1] : (idx > 0 ? pts[idx - 1] : null);
    if (!nb) return 0;
    const dx = (idx + 1 < pts.length) ? (nb.x - p.x) : (p.x - nb.x);
    const dy = (idx + 1 < pts.length) ? (nb.y - p.y) : (p.y - nb.y);
    if (dx === 0 && dy === 0) return 0;
    return ((Math.atan2(dx, dy) * 180 / Math.PI) % 360 + 360) % 360;
}

function renderCreateTrackPoints() {
    const el = $('createTrackPoints');
    if (!el) return;
    el.innerHTML = '';
    const pts = state.createTrack.points;
    $('opCreateTrackBtn').disabled = pts.length < 2;
    const pickBtn = $('createTrackPickBtn');
    if (pickBtn) {
        pickBtn.textContent = state.createTrack.active ? '⏸ 退出采点模式' : '▶ 进入采点模式';
        pickBtn.classList.toggle('is-active', state.createTrack.active);
    }
    if (!pts.length) {
        const empty = document.createElement('div');
        empty.className = 'op-list-empty';
        empty.textContent = '尚无关键点。开启采点模式后单击画面添加。';
        el.appendChild(empty);
        return;
    }
    pts.forEach((p, i) => {
        const row = document.createElement('div');
        row.className = 'op-item';
        const main = document.createElement('div');
        main.className = 'op-item-main';
        const resolvedH = _resolveCreateTrackHeading(i);
        const hLabel = (p.heading != null && Number.isFinite(p.heading)) ? `${p.heading.toFixed(1)}°` : `${resolvedH.toFixed(1)}° (自动)`;
        const title = document.createElement('div');
        title.innerHTML = `<strong>#${i + 1}</strong> · 帧 ${p.frame} · (x=${p.x.toFixed(2)}, y=${p.y.toFixed(2)}) · 朝向 ${hLabel}`;
        main.appendChild(title);
        const ctrls = document.createElement('div');
        ctrls.className = 'form-row';
        ctrls.style.marginTop = '4px';
        // 帧 / heading 可编辑
        const frameLabel = document.createElement('label');
        frameLabel.innerHTML = '帧 ';
        const frameIn = document.createElement('input');
        frameIn.type = 'number'; frameIn.step = '1';
        frameIn.value = String(p.frame); frameIn.style.width = '80px';
        frameIn.addEventListener('change', () => {
            const v = parseInt(frameIn.value, 10);
            if (Number.isFinite(v)) {
                state.createTrack.points[i].frame = v;
                _sortCreateTrackPoints();
                renderCreateTrackPoints();
                scheduleRender();
            }
        });
        frameIn.addEventListener('focus', () => {
            state.createTrack.focusIdx = i;
            scheduleRender();
        });
        frameIn.addEventListener('blur', () => {
            if (state.createTrack.focusIdx === i) state.createTrack.focusIdx = null;
            scheduleRender();
        });
        frameLabel.appendChild(frameIn);
        const hdgLabel = document.createElement('label');
        hdgLabel.innerHTML = '朝向° ';
        const hdgIn = document.createElement('input');
        hdgIn.type = 'number'; hdgIn.step = '0.5';
        hdgIn.placeholder = '留空 = 自动';
        hdgIn.style.width = '90px';
        if (p.heading != null) hdgIn.value = String(p.heading);
        // input：每输入一个字符都即时更新 heading 并重画；change：兜底
        const _commitHeading = () => {
            const txt = hdgIn.value.trim();
            state.createTrack.points[i].heading = txt === '' ? null : parseFloat(txt);
            scheduleRender();
        };
        hdgIn.addEventListener('input', _commitHeading);
        hdgIn.addEventListener('change', () => {
            _commitHeading();
            // 输入完成后再 rerender list（带最新自动/手动标记）
            renderCreateTrackPoints();
        });
        hdgIn.addEventListener('focus', () => {
            state.createTrack.focusIdx = i;
            // 焦点定到该点：把视频/时间轴跳到这一帧，方便对照画面
            if (Number.isFinite(p.frame) && p.frame !== state.currentFrame) {
                state.currentFrame = p.frame;
                $('frameSlider').value = state.currentFrame;
                updateTimeDisplay();
                if (state.viewMode === 'video') videoSeekToFrame(state.currentFrame);
            }
            scheduleRender();
        });
        hdgIn.addEventListener('blur', () => {
            if (state.createTrack.focusIdx === i) state.createTrack.focusIdx = null;
            scheduleRender();
        });
        // ↑ / ↓ 微调（按住 Shift 步长 ×5）
        hdgIn.addEventListener('keydown', (ev) => {
            if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
            ev.preventDefault();
            const step = (ev.shiftKey ? 5 : 0.5) * (ev.key === 'ArrowUp' ? 1 : -1);
            const cur = parseFloat(hdgIn.value);
            const base = Number.isFinite(cur) ? cur : _resolveCreateTrackHeading(i);
            hdgIn.value = String(+(base + step).toFixed(2));
            _commitHeading();
        });
        hdgLabel.appendChild(hdgIn);
        const useCurBtn = document.createElement('button');
        useCurBtn.className = 'btn btn-small';
        useCurBtn.type = 'button';
        useCurBtn.textContent = '帧=当前';
        useCurBtn.onclick = () => {
            state.createTrack.points[i].frame = state.currentFrame;
            _sortCreateTrackPoints();
            renderCreateTrackPoints();
            scheduleRender();
        };
        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-small btn-danger-outline';
        delBtn.type = 'button';
        delBtn.textContent = '× 删除';
        delBtn.onclick = () => removeCreateTrackPoint(p.frame);
        ctrls.appendChild(frameLabel);
        ctrls.appendChild(hdgLabel);
        ctrls.appendChild(useCurBtn);
        ctrls.appendChild(delBtn);
        main.appendChild(ctrls);
        row.appendChild(main);
        el.appendChild(row);
    });
}

// 在当前画面上实时绘制新建轨迹：折线 + 中间幽灵 shape + 每个关键点的 shape/朝向。
// 形状按 createTrack.classId 走 CLASS_PROFILES：行人 = 圆；车辆/VRU = 矩形。
// 正在编辑朝向 (focusIdx) 的关键点用橙色高亮。
// 关键：矩形与朝向箭头都在 *世界坐标系* 算端点，再各自 world2screen，与 drawRotatedBbox 同款，
// 这样 BEV / 视频模式 (无论 y 翻转) 都正确。STD 约定：track.width = 沿 heading 的长度 (length)，
// track.height = 垂直 heading 的宽度 (widthLat)。compass heading：0=+y, 90=+x, CW。
function drawCreateTrackPreview() {
    const pts = state.createTrack.points;
    if (!pts.length) return;
    const ct = state.createTrack;
    const COLOR = '#39d98a';
    const FOCUS = '#ff9f43';
    const WHITE = 'rgba(255,255,255,0.85)';

    // 类别决定形状（pedestrian = 圆；其余 = 矩形）
    const className = CLASS_ID_TO_NAME[ct.classId];
    const profile = (className && CLASS_PROFILES[className]) || null;
    const isCircle = profile?.kind === 'pedestrian';
    const pedRadiusM = (profile?.radius != null && profile.radius > 0) ? profile.radius : 0.3;

    // 在世界系给定 (cx, cy, heading_deg) 的车体，算 4 个角点 + 中心 + 前端点（forward = heading 方向）
    const _bboxWorldPoints = (cx, cy, heading) => {
        const rad = heading * Math.PI / 180;
        const fx = Math.sin(rad);            // forward x
        const fy = Math.cos(rad);            // forward y
        const rx = Math.cos(rad);            // right x
        const ry = -Math.sin(rad);           // right y
        const hl = (+ct.width  || 0) / 2;    // 半长（沿 heading）
        const hw = (+ct.height || 0) / 2;    // 半宽（垂直 heading）
        // 4 角点：rear-right, front-right, front-left, rear-left（顺时针）
        return {
            corners: [
                [cx - fx * hl + rx * hw, cy - fy * hl + ry * hw],
                [cx + fx * hl + rx * hw, cy + fy * hl + ry * hw],
                [cx + fx * hl - rx * hw, cy + fy * hl - ry * hw],
                [cx - fx * hl - rx * hw, cy - fy * hl - ry * hw],
            ],
            front: [cx + fx * hl, cy + fy * hl],     // 车头中点（用于画方向线起点）
            arrowTip: [cx + fx * (hl + Math.max(1, hl * 0.6)), cy + fy * (hl + Math.max(1, hl * 0.6))],
            forwardUnit: [fx, fy],
            rightUnit:   [rx, ry],
        };
    };

    const drawShapeAt = (x, y, heading, alpha, outlineDashed, strokeColor) => {
        if (isCircle) {
            const [cx, cy] = world2screen(x, y);
            const r = Math.max(3, pedRadiusM * Math.abs(state.mapView.scale));
            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.fillStyle = COLOR;
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1.0;
            if (strokeColor) {
                if (outlineDashed) ctx.setLineDash([5, 3]);
                ctx.lineWidth = 1.8;
                ctx.strokeStyle = strokeColor;
                ctx.beginPath();
                ctx.arc(cx, cy, r, 0, Math.PI * 2);
                ctx.stroke();
                ctx.setLineDash([]);
            }
            ctx.restore();
            return { center: [cx, cy] };
        }
        // 矩形：4 个世界角点 → world2screen 各自映射，与 drawRotatedBbox 同款
        const geo = _bboxWorldPoints(x, y, heading);
        const cs = geo.corners.map(([wx, wy]) => world2screen(wx, wy));
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = COLOR;
        ctx.beginPath();
        ctx.moveTo(cs[0][0], cs[0][1]);
        for (let i = 1; i < 4; i++) ctx.lineTo(cs[i][0], cs[i][1]);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1.0;
        if (strokeColor) {
            if (outlineDashed) ctx.setLineDash([5, 3]);
            ctx.lineWidth = 1.8;
            ctx.strokeStyle = strokeColor;
            ctx.stroke();
            ctx.setLineDash([]);
        }
        ctx.restore();
        const center = world2screen(x, y);
        return { center, geo };
    };

    ctx.save();

    // 1) 折线
    if (pts.length >= 2) {
        ctx.beginPath();
        const [sx0, sy0] = world2screen(pts[0].x, pts[0].y);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < pts.length; i++) {
            const [sx, sy] = world2screen(pts[i].x, pts[i].y);
            ctx.lineTo(sx, sy);
        }
        ctx.strokeStyle = COLOR; ctx.lineWidth = 2.5;
        ctx.setLineDash([8, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    // 2) 中间幽灵 shape
    if (pts.length >= 2) {
        const total = pts.length - 1;
        const ghosts = Math.min(8, Math.max(3, Math.floor((pts[pts.length-1].frame - pts[0].frame) / 30)));
        for (let g = 0; g <= ghosts; g++) {
            const u = g / ghosts;
            const tt = u * total;
            const seg = Math.min(total - 1, Math.floor(tt));
            const local = tt - seg;
            const a = pts[seg], b = pts[seg + 1];
            const x = a.x + (b.x - a.x) * local;
            const y = a.y + (b.y - a.y) * local;
            const ha = _resolveCreateTrackHeading(seg);
            const hb = _resolveCreateTrackHeading(seg + 1);
            const dh = ((hb - ha + 540) % 360) - 180;
            const h = (ha + dh * local) % 360;
            drawShapeAt(x, y, h, 0.28, false, null);
        }
    }

    // 3) 每个关键点：shape + (车辆) 朝向箭头；focusIdx 的那个用橙色高亮
    ctx.font = '11px sans-serif';
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const isFocused = (i === ct.focusIdx);
        const isUserHeading = (p.heading != null && Number.isFinite(p.heading));
        const h = _resolveCreateTrackHeading(i);
        const baseColor = isFocused ? FOCUS : COLOR;
        const dimAlpha = isFocused ? 0.65 : 0.5;

        const shapeInfo = drawShapeAt(
            p.x, p.y, h,
            dimAlpha,
            !isUserHeading,                       // 未用户固定 heading → 虚线描边
            isFocused ? FOCUS : '#ffffff',
        );
        const [cx, cy] = shapeInfo.center;

        // 车辆/VRU：朝向箭头在 *世界坐标* 算端点，再各自 world2screen，与 drawRotatedBbox 的方向线同款。
        if (!isCircle && shapeInfo.geo) {
            const [frontWx, frontWy] = shapeInfo.geo.front;
            const [tipWx, tipWy] = shapeInfo.geo.arrowTip;
            const [fx, fy] = shapeInfo.geo.forwardUnit;
            const [rx, ry] = shapeInfo.geo.rightUnit;
            // 箭杆 = 中心 → 车头 → 外延 tip
            const [csx, csy] = world2screen(p.x, p.y);
            const [fsx, fsy] = world2screen(frontWx, frontWy);
            const [tsx, tsy] = world2screen(tipWx, tipWy);
            ctx.save();
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = isFocused ? FOCUS : '#ffffff';
            ctx.beginPath();
            ctx.moveTo(csx, csy);
            ctx.lineTo(tsx, tsy);
            ctx.stroke();
            // 箭头头：tip 往后 retract 一点点 + 左右两边
            const retractM = Math.max(0.3, (+ct.width || 1) * 0.15);
            const sideM    = Math.max(0.3, (+ct.height || 1) * 0.35);
            const [baseWx, baseWy] = [tipWx - fx * retractM, tipWy - fy * retractM];
            const [leftWx, leftWy] = [baseWx + rx * sideM, baseWy + ry * sideM];
            const [rightWx, rightWy] = [baseWx - rx * sideM, baseWy - ry * sideM];
            const [bsx, bsy] = world2screen(baseWx, baseWy);
            const [lsx, lsy] = world2screen(leftWx, leftWy);
            const [rsx, rsy] = world2screen(rightWx, rightWy);
            ctx.fillStyle = isFocused ? FOCUS : '#ffffff';
            ctx.beginPath();
            ctx.moveTo(tsx, tsy);
            ctx.lineTo(lsx, lsy);
            ctx.lineTo(rsx, rsy);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            // 防止未使用变量提示
            void fsx; void fsy; void bsx; void bsy;
        }

        // 关键点圆点 + 序号 / heading 文字标签（focus 时显示当前角度）
        ctx.beginPath();
        ctx.arc(cx, cy, 5, 0, Math.PI * 2);
        ctx.fillStyle = baseColor;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = WHITE;
        ctx.stroke();
        ctx.fillStyle = isFocused ? FOCUS : WHITE;
        const tag = isFocused
            ? (isCircle ? `${i + 1}@${p.frame}` : `${i + 1}@${p.frame}  ${h.toFixed(1)}°${isUserHeading ? '' : ' (自动)'}`)
            : `${i + 1}@${p.frame}`;
        ctx.fillText(tag, cx + 7, cy - 6);
    }
    ctx.restore();
}

// 在 renderMap 最后再叠一层预览
const _origRenderMapForCT = renderMap;
renderMap = function () {
    _origRenderMapForCT();
    if (state.workingStd && state.createTrack.points.length) {
        drawCreateTrackPreview();
    }
};

// UI 绑定
// 给一个类别返回合理的 (长, 宽) 默认值（米）。
// vehicle 走 defaultLength/defaultWidth；vru 走 length/width；pedestrian 把 radius * 2 作为占位
// 尺寸（实际渲染是圆，矩形尺寸不可见，但切回非行人时要有个合理回退）。
function _classDefaultDims(classId) {
    const name = CLASS_ID_TO_NAME[classId];
    const p = (name && CLASS_PROFILES[name]) || null;
    if (!p) return { length: 4.5, width: 1.8 };
    if (p.kind === 'pedestrian') {
        const r = (p.radius != null && p.radius > 0) ? p.radius : 0.3;
        return { length: +(r * 2).toFixed(2), width: +(r * 2).toFixed(2) };
    }
    if (p.kind === 'vru') {
        return { length: +p.length, width: +p.width };
    }
    return { length: +p.defaultLength, width: +p.defaultWidth };
}
function _applyClassDefaultsToCreateTrackForm(classId) {
    // 补全模式下，长宽应该沿用已有轨迹的值，不要被类别默认值覆盖
    if (state.createTrack.mode === 'extend') return;
    const d = _classDefaultDims(classId);
    state.createTrack.width = d.length;       // STD width 列 = 沿 heading 的长度
    state.createTrack.height = d.width;       // STD height 列 = 垂直 heading 的宽度
    const wEl = $('createTrackWidth');  if (wEl) wEl.value = d.length;
    const hEl = $('createTrackHeight'); if (hEl) hEl.value = d.width;
}

$('createTrackClassSelect')?.addEventListener('change', (e) => {
    state.createTrack.classId = parseInt(e.target.value, 10) || 0;
    _applyClassDefaultsToCreateTrackForm(state.createTrack.classId);
    scheduleRender();   // 类别变化要立刻反映到关键点形状（行人 = 圆）+ 新尺寸
});
// 初始化阶段把 state.createTrack 的默认 width/height 也按 classId=0 (car) 重写一遍
_applyClassDefaultsToCreateTrackForm(state.createTrack.classId);
$('createTrackWidth')?.addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    if (v > 0) state.createTrack.width = v;
    scheduleRender();
});
$('createTrackHeight')?.addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    if (v > 0) state.createTrack.height = v;
    scheduleRender();
});
$('createTrackPickBtn')?.addEventListener('click', () => {
    state.createTrack.active = !state.createTrack.active;
    if (state.createTrack.active) {
        switchInspectorTab('create');
        setStatus($('opStatus'), '采点模式已开启 · 单击画面在当前帧加关键点');
    } else {
        setStatus($('opStatus'), '采点模式已关闭');
    }
    renderCreateTrackPoints();
});
$('createTrackAddCurrentBtn')?.addEventListener('click', () => {
    const rect = canvas.getBoundingClientRect();
    const [wx, wy] = screen2world(rect.width / 2, rect.height / 2);
    addCreateTrackPoint({ frame: state.currentFrame, x: wx, y: wy, heading: null });
});
$('createTrackClearBtn')?.addEventListener('click', () => {
    if (state.createTrack.points.length && !confirm('清空所有关键点？')) return;
    clearCreateTrackPoints();
});
$('opCreateTrackBtn')?.addEventListener('click', () => {
    const pts = state.createTrack.points;
    if (pts.length < 2 && state.createTrack.mode !== 'extend') { alert('至少需要 2 个关键点'); return; }
    if (pts.length < 1) { alert('至少需要 1 个关键点'); return; }
    // 帧合法性
    const fr = state.workingStd?.frame_range || [0, 0];
    for (const p of pts) {
        if (p.frame < fr[0] || p.frame > fr[1]) {
            if (!confirm(`关键点帧 ${p.frame} 超出当前文件帧范围 [${fr[0]}, ${fr[1]}]，仍然继续？`)) return;
            break;
        }
    }
    let op;
    if (state.createTrack.mode === 'extend') {
        const tid = state.createTrack.extendTargetId;
        if (tid == null) { alert('没有选择补全目标轨迹'); return; }
        // 提前检查：所有点都必须落在现有 [initial, final] 之外
        const base = state.workingStd?.tracks?.[String(tid)];
        if (!base || !base.frames?.length) { alert(`轨迹 #${tid} 不存在`); return; }
        const iF = base.frames[0], fF = base.frames[base.frames.length - 1];
        const inside = pts.filter(p => p.frame >= iF && p.frame <= fF);
        if (inside.length === pts.length) {
            alert(`所有关键点都在轨迹 #${tid} 的现有帧范围 [${iF}, ${fF}] 内；补全只接受范围外的帧`);
            return;
        }
        if (inside.length) {
            if (!confirm(`有 ${inside.length} 个关键点落在 #${tid} 现有帧范围 [${iF}, ${fF}] 内，会被后端拒绝。继续提交其余点？`)) return;
        }
        op = {
            type: 'extend_track',
            track_id: parseInt(tid, 10),
            points: pts.filter(p => p.frame < iF || p.frame > fF).map(p => ({
                frame: p.frame,
                x: +p.x.toFixed(4),
                y: +p.y.toFixed(4),
                heading: (p.heading == null ? null : +p.heading),
            })),
        };
    } else {
        op = {
            type: 'create_track',
            class_id: state.createTrack.classId,
            width: state.createTrack.width,
            height: state.createTrack.height,
            points: pts.map(p => ({
                frame: p.frame,
                x: +p.x.toFixed(4),
                y: +p.y.toFixed(4),
                heading: (p.heading == null ? null : +p.heading),
            })),
        };
    }
    addOperation(op);
    clearCreateTrackPoints();
    state.createTrack.active = false;
    const label = state.createTrack.mode === 'extend' ? `补全轨迹 #${state.createTrack.extendTargetId}` : '新建轨迹';
    setExtendMode(false);  // 提交后回到创建模式，避免连续误操作
    renderCreateTrackPoints();
    setStatus($('opStatus'), `已加入操作：${label}（${pts.length} 个关键点）`);
});

// ---------- 补全轨迹（复用新建轨迹的采点 UI） ---------- //
function setExtendMode(on, targetId) {
    const ct = state.createTrack;
    ct.mode = on ? 'extend' : 'create';
    ct.extendTargetId = on ? (targetId != null ? String(targetId) : ct.extendTargetId) : null;
    // 更新 banner / 标题
    const banner = $('extendTrackBanner');
    const title = $('createTrackTitle');
    const btn = $('opCreateTrackBtn');
    if (banner) banner.classList.toggle('hidden', !on);
    if (title) {
        title.textContent = on ? '补全轨迹' : '新建轨迹';
        title.classList.toggle('is-extend', !!on);
    }
    if (btn) btn.textContent = on ? '加入操作（补全轨迹）' : '加入操作（生成轨迹）';
    if (on && ct.extendTargetId) {
        $('extendTrackTargetTag').textContent = `#${ct.extendTargetId}`;
        // 用现有轨迹的类别/宽长预填表单（仅作 UI 显示参考，后端会读现有轨迹的值）
        const base = state.workingStd?.tracks?.[ct.extendTargetId];
        if (base) {
            if (base.class?.[0] != null) {
                ct.classId = +base.class[0];
                const sel = $('createTrackClassSelect');
                if (sel) sel.value = String(ct.classId);
            }
            if (base.width?.[0] != null) {
                ct.width = +base.width[0];
                $('createTrackWidth').value = ct.width;
            }
            if (base.height?.[0] != null) {
                ct.height = +base.height[0];
                $('createTrackHeight').value = ct.height;
            }
        }
    }
    // 类别/宽长在补全模式下后端忽略，把输入禁用并提示
    const disableForm = !!on;
    ['createTrackClassSelect', 'createTrackWidth', 'createTrackHeight'].forEach((id) => {
        const el = $(id); if (el) el.disabled = disableForm;
    });
}

$('opExtendTrackBtn')?.addEventListener('click', () => {
    const ids = Array.from(state.selectedTrackIds);
    if (ids.length !== 1) { alert('请先选中一条目标轨迹'); return; }
    const tid = ids[0];
    if (state.createTrack.points.length && !confirm('当前关键点列表非空，进入补全模式会清空。继续？')) return;
    clearCreateTrackPoints();
    setExtendMode(true, tid);
    state.createTrack.active = true;
    switchInspectorTab('create');
    renderCreateTrackPoints();
    setStatus($('opStatus'), `已切换到"补全 #${tid}"模式，单击画面在当前帧加关键点`);
});

$('extendTrackSwitchBtn')?.addEventListener('click', () => {
    if (state.createTrack.points.length && !confirm('切回新建模式会清空当前关键点。继续？')) return;
    clearCreateTrackPoints();
    setExtendMode(false);
    renderCreateTrackPoints();
});

// ---------- 演示/截图编排器（仅在 ?demo=1 URL 下激活） ---------- //
(async function demoOrchestrator() {
    const params = new URLSearchParams(location.search);
    if (!params.has('demo')) return;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (cond, timeout = 8000) => {
        const t0 = Date.now();
        while (!cond()) {
            if (Date.now() - t0 > timeout) return false;
            await sleep(80);
        }
        return true;
    };
    try {
        const root = params.get('root');
        const casePath = params.get('case');
        const tab = params.get('tab');
        const trackId = params.get('track');
        const frame = params.get('frame');
        const open = params.get('open');
        const inspector = params.get('inspector');

        if (root) {
            $('pathInput').value = root;
            await doScan();
            await waitFor(() => Object.keys(state.scanResults).length > 0);
        }
        if (casePath) {
            let target = null;
            for (const info of Object.values(state.scanResults || {})) {
                for (const c of info.cases || []) if (c.std === casePath) { target = c; break; }
                if (target) break;
            }
            if (!target) target = { std: casePath, name: casePath.split('/').pop().replace('_STD_TRK.csv', '') };
            console.log('demo: loading case', target);
            await loadCase(target);
            await waitFor(() => state.workingStd != null, 15000);
            await sleep(200);
            requestAnimationFrame(() => fitMap());
        }
        if (frame) {
            const fr = parseInt(frame, 10);
            if (!Number.isNaN(fr)) {
                state.currentFrame = fr;
                $('frameSlider').value = String(fr);
                if (typeof updateTimeDisplay === 'function') updateTimeDisplay();
                scheduleRender();
            }
        }
        if (trackId) {
            selectTrackSingle(trackId);
        }
        if (inspector === '1' || open || tab) {
            if (!state.panelInspector) {
                $('toggleInspectorBtn').click();
            }
        }
        if (tab) switchInspectorTab(tab);
        if (open === 'trim_track') $('opTrimTrackBtn').click();
        if (open === 'load_map' && state.casePayload && state.casePayload.xodr_path) {
            await loadMap(state.casePayload.xodr_path);
        }
        await sleep(500);
        // 多次直接渲染（绕开 rAF，headless 下 rAF 可能被节流）
        for (let i = 0; i < 5; i++) {
            if (state.workingStd) {
                $('noMapHint').classList.add('hidden');
                try { fitMap(); } catch (e) {}
            }
            try { renderMap(); } catch (e) { console.error(e); }
            await sleep(150);
        }
        document.body.classList.add('demo-ready');
    } catch (err) {
        console.error('demo orchestrator failed', err);
    }
})();
