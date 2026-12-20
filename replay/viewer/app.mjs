import { filterScenarios, scenarioFlows, activeScenarioTargets } from './scenarios.mjs';
import { compassOffset, displayPose, futureSegments, sampleIndex, trailSegments, parseCsv, smoothMarkerHeading } from './geometry.mjs';

const byId = id => document.getElementById(id);
const canvas = byId('map');
const context = canvas.getContext('2d');
const baseCanvas = byId('base-map');
const baseContext = baseCanvas.getContext('2d');
const layerCache = new Map();
const realUrl = '../data/real/';
const timeline = byId('timeline');
const playbackSpeeds = {scenarios: '1', recordings: '2'};
const classes = new Map([
    ['car', ['Car', '#4ca7ee', '小汽车']], ['truck', ['Truck', '#f0a13e', '卡车']],
    ['bus', ['Bus', '#42c780', '公交车']], ['pedestrian', ['Pedestrian', '#f6da52', '行人']],
    ['bicycle', ['Bicycle', '#43d8df', '自行车']], ['tricycle', ['Tricycle', '#cf8af1', '三轮车']],
    ['motorcycle', ['Motorcycle', '#f16e82', '摩托车']], ['engineering_vehicle', ['Engineering vehicle', '#c0c8d1', '工程车辆']],
]);
const startKey = 'vrud-viewer-start-recording-v2';
const preferredRecordings = {
    A: 'DJI_20240919093709_0003_V', B: 'DJI_20240919152453_0009_V',
    C: 'DJI_20261017111501_0004_V', D: 'DJI_20260302153041_0002_V',
};
function storedStart() { try { return localStorage.getItem(startKey); } catch (_) { return null; } }
function updateStartButton() {
    const button = byId('set-start');
    button.hidden = !state.scene?.id?.startsWith('full_');
    button.textContent = storedStart() === state.scene?.id ? 'Start recording ✓' : 'Set as start';
}
const relationColor = relation => /cross/i.test(relation) ? '#ffc174' : /oppos|oncoming/i.test(relation) ? '#e4baff' : '#91e0ff';
const state = {
    recordings: [], catalogUnavailable: false, scene: null, frame: 0, playing: false, selected: null,
    hidden: new Set(), view: {zoom: 1, dx: 0, dy: 0}, request: 0, paperRequest: 0,
    bounds: null, dots: [], papers: null, animation: 0, cursor: 0,
    baseKey: '', layers: null, mode: 'full', loadController: null, scenarioCatalog: null, scenarioPage: 0,
};

function element(tag, content, cssClass) {
    const node = document.createElement(tag);
    if (content != null) node.textContent = content;
    if (cssClass) node.className = cssClass;
    return node;
}

function status(message = '') {
    const node = byId('status');
    node.textContent = message;
    node.hidden = !message;
}

async function resource(path, format, signal) {
    const response = await fetch(path, {signal});
    if (!response.ok) throw new Error(`Could not open ${path} (HTTP ${response.status}).`);
    return response[format]();
}

function validateScene(scene) {
    if (scene?.schema !== 'vrud-preview/v1' || typeof scene.title !== 'string' ||
        !Number.isFinite(scene.fps) || scene.fps <= 0 ||
        !Number.isSafeInteger(scene.start_frame) || !Number.isSafeInteger(scene.end_frame) ||
        scene.end_frame < scene.start_frame || !Array.isArray(scene.tracks) || !scene.tracks.length) {
        throw new Error('Choose a valid vrud-preview/v1 replay JSON.');
    }
    const ids = new Set();
    for (const track of scene.tracks) {
        if (!Number.isSafeInteger(track.id) || ids.has(track.id) || !classes.has(track.class_name) ||
            !Number.isFinite(track.length_m) || track.length_m <= 0 ||
            !Number.isFinite(track.width_m) || track.width_m <= 0 ||
            !Array.isArray(track.samples) || !track.samples.length) {
            throw new Error('A track has an invalid ID, category, footprint or samples.');
        }
        ids.add(track.id);
        let previous = scene.start_frame - 1;
        for (const sample of track.samples) {
            if (!Array.isArray(sample) || ![4, 5].includes(sample.length) || !sample.every(Number.isFinite) ||
                (sample.length === 5 && sample[4] < 0) ||
                !Number.isSafeInteger(sample[0]) || sample[0] <= previous || sample[0] > scene.end_frame) {
                throw new Error('Track frames must be finite, unique, in range and sorted.');
            }
            previous = sample[0];
        }
    }
    scene.map ??= {roads: [], markings: []};
    for (const key of ['roads', 'markings']) {
        if (!Array.isArray(scene.map[key]) || scene.map[key].some(item =>
            !Array.isArray(item?.points) || item.points.length < 2 ||
            item.points.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) ||
            (key === 'roads' && (!Number.isFinite(item.width) || item.width <= 0)))) {
            throw new Error('Map geometry must use finite local metric points.');
        }
    }
    scene.events ??= [];
    if (!Array.isArray(scene.events) || scene.events.some(event =>
        !ids.has(event?.target_id) || typeof event.relation !== 'string' ||
        !Number.isSafeInteger(event.start_frame) || !Number.isSafeInteger(event.end_frame) ||
        event.start_frame < scene.start_frame || event.end_frame > scene.end_frame ||
        event.end_frame < event.start_frame)) {
        throw new Error('An interaction has an invalid target or frame range.');
    }
    scene.ego_states ??= [];
    if (!Array.isArray(scene.ego_states) || scene.ego_states.some(interval =>
        typeof interval?.state !== 'string' ||
        !Number.isSafeInteger(interval.start_frame) || !Number.isSafeInteger(interval.end_frame) ||
        interval.start_frame < scene.start_frame || interval.end_frame > scene.end_frame ||
        interval.end_frame < interval.start_frame)) {
        throw new Error('An ego state has an invalid label or frame range.');
    }
    return scene;
}

function getBounds(scene) {
    const bounds = {minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity};
    function add(x, y, margin = 0) {
        bounds.minX = Math.min(bounds.minX, x - margin);
        bounds.maxX = Math.max(bounds.maxX, x + margin);
        bounds.minY = Math.min(bounds.minY, y - margin);
        bounds.maxY = Math.max(bounds.maxY, y + margin);
    }
    for (const track of scene.tracks) {
        for (const [, x, y] of track.samples) add(x, y);
    }
    for (const road of scene.source === 'recorded' ? [] : scene.map.roads) {
        for (const [x, y] of road.points) add(x, y, road.width / 2);
    }
    return bounds;
}

function setStageEmpty(empty) {
    byId('stage').classList.toggle('is-empty', empty);
    byId('empty-replay').hidden = !empty;
    for (const control of document.querySelectorAll('.controls :is(button, input, select), .scene-options fieldset')) {
        control.disabled = empty;
    }
}

function clearScene(title, hint, showAccess = false) {
    state.request++;
    state.loadController?.abort();
    pause();
    status();
    state.scene = state.layers = state.selected = null;
    state.dots = [];
    setStageEmpty(true);
    byId('empty-title').textContent = title;
    byId('empty-hint').textContent = hint;
    byId('data-access').hidden = !showAccess;
    byId('scene-source').textContent = 'VRUD';
    byId('scene-title').textContent = state.mode === 'scenarios' ? 'Scenarios' : 'Recordings';
    byId('frame-meta').textContent = '';
    timeline.min = timeline.value = 0;
    timeline.max = 1;
    byId('time').textContent = '—';
    for (const id of ['frame-details', 'classes', 'events', 'scene-description', 'track-detail']) {
        byId(id).replaceChildren();
    }
    for (const id of ['ego-state-panel', 'cruise-timeline', 'ego-follow-label', 'set-start', 'xodr-file']) {
        byId(id).hidden = true;
    }
}

function displayScene(input, localFile = false) {
    const scene = validateScene(input);
    byId('replay-tab').click();
    pause();
    state.scene = scene;
    setStageEmpty(false);
    updateStartButton();
    state.layers = null;
    state.baseKey = '';
    state.bounds = getBounds(scene);
    state.selected = scene.ego_id ?? null;
    state.hidden.clear();
    state.view = {zoom: 1, dx: 0, dy: 0};
    byId('scene-title').textContent = scene.title;
    const sourceLabel = localFile ? 'Local replay'
        : scene.ego_id != null ? 'Recorded scenario' : 'Recorded trajectories';
    byId('scene-source').textContent = `Site ${scene.site || '–'} · ${sourceLabel}`;
    byId('scene-description').textContent = scene.description || '';
    timeline.min = scene.start_frame;
    timeline.max = scene.end_frame;
    for (const button of byId('scenes').querySelectorAll('button')) {
        button.setAttribute('aria-current', String(!localFile && button.dataset.id === scene.id));
    }
    const counts = new Map();
    for (const track of scene.tracks) counts.set(track.class_name, (counts.get(track.class_name) || 0) + 1);
    const legend = byId('classes');
    const mapLegend = byId('map-legend-items');
    legend.replaceChildren();
    mapLegend.replaceChildren();
    for (const [key, [label, color, chinese]] of classes) {
        if (!counts.has(key) && key === 'engineering_vehicle') continue;
        const mapItem = element('div', null, 'map-legend-item');
        const mapSwatch = element('i', null, 'map-legend-swatch');
        mapSwatch.style.setProperty('--color', color);
        mapItem.append(mapSwatch, element('span', `${chinese} · ${label}`));
        mapLegend.append(mapItem);
        const item = element('label');
        const checkbox = element('input');
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) state.hidden.delete(key);
            else state.hidden.add(key);
            mapItem.classList.toggle('is-hidden', !checkbox.checked);
            render();
        });
        const swatch = element('i', null, 'swatch');
        swatch.style.setProperty('--color', color);
        item.append(checkbox, swatch, element('span', label), element('span', counts.get(key) || 0, 'muted-number'));
        legend.append(item);
    }
    byId('ego-follow').checked = false;
    byId('ego-follow-label').hidden = scene.ego_id == null;
    byId('ego-state-panel').hidden = scene.ego_id == null || !scene.ego_states.length;
    updateLayerControls();
    buildCruiseTimeline(scene);
    const midpoint = Math.floor((scene.start_frame + scene.end_frame) / 2);
    setFrame(scene.initial_frame ?? (scene.source === 'local' ? scene.start_frame : midpoint));
}

function updateLayerControls() {
    const {layers, scene} = state;
    byId('aerial-toggle').disabled = !layers?.aerial;
    byId('map-toggle').disabled = !(layers?.map || scene?.map?.roads.length);
    const download = byId('xodr-file');
    download.hidden = !layers?.map?.xodr;
    if (!download.hidden) download.href = `${realUrl}maps/${layers.map.xodr}`;
}

function imageAt(url) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error(`Could not open ${url}.`));
        image.src = url;
    });
}

function siteLayers(site) {
    if (!/^[A-D]$/.test(site)) return Promise.resolve({});
    if (layerCache.has(site)) return layerCache.get(site);
    const stem = `site_${site.toLowerCase()}`;
    const aerial = async () => {
        const data = await resource(`${realUrl}backgrounds/${stem}.json`, 'json');
        if (!Array.isArray(data.world_from_image) || data.world_from_image.length !== 6 ||
            !data.world_from_image.every(Number.isFinite)) throw new Error('Invalid aerial transform.');
        const image = await imageAt(`${realUrl}backgrounds/${data.image}`);
        return {...data, image};
    };
    const promise = Promise.allSettled([aerial(), resource(`${realUrl}maps/${stem}.json`, 'json')])
        .then(([a, m]) => ({aerial: a.value, map: m.value, failed: [a, m].filter(part => part.status === 'rejected').length}));
    layerCache.set(site, promise);
    return promise;
}

async function loadScene(entry) {
    const request = ++state.request;
    state.loadController?.abort();
    const controller = new AbortController();
    state.loadController = controller;
    pause();
    for (const button of byId('scenes').querySelectorAll('button')) {
        button.setAttribute('aria-current', String(button.dataset.id === entry.id));
    }
    status(`Loading ${entry.title}…`);
    try {
        const scene = await resource(entry.url, 'json', controller.signal);
        if (request !== state.request) return;
        status();
        if (entry.kind === 'scenario') {
            const filter = scenarioFilter();
            const targetClass = new Map(scene.tracks.map(track => [track.id, track.class_name]));
            const matchingEvent = scene.events.find(event =>
                (!filter.relation || event.relation === filter.relation) &&
                (!filter.target || targetClass.get(event.target_id) === filter.target));
            if (matchingEvent) scene.initial_frame = Math.floor((matchingEvent.start_frame + matchingEvent.end_frame) / 2);
        }
        displayScene(scene);
        if (scene.source === 'recorded') {
            const layers = await siteLayers(scene.site);
            if (request !== state.request) return;
            state.layers = layers;
            state.baseKey = '';
            updateLayerControls();
            if (!layers.aerial && layers.map) byId('map-toggle').checked = true;
            if (layers.failed) status('The replay loaded. An aerial or OpenDRIVE layer could not be opened.');
            render();
        }
        if (request === state.request) play();
    } catch (error) {
        if (request === state.request && error.name !== 'AbortError') clearScene('无法打开回放', error.message);
    }
}

function stroke(points, project, color, width, dash = [], ctx = context) {
    if (points.length < 2) return;
    ctx.beginPath();
    points.forEach(([x, y], i) => {
        const [screenX, screenY] = project(x, y);
        if (i === 0) ctx.moveTo(screenX, screenY);
        else ctx.lineTo(screenX, screenY);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
}

function mapSurface(surface, project) {
    const rings = [surface.points, ...(surface.holes || [])];
    baseContext.beginPath();
    for (const ring of rings) {
        if (!ring || ring.length < 3) continue;
        for (const [i, [x, y]] of ring.entries()) {
            const [u, v] = project(x, y);
            if (i === 0) baseContext.moveTo(u, v);
            else baseContext.lineTo(u, v);
        }
        baseContext.closePath();
    }
    baseContext.fillStyle = surface.kind === 'sidewalk' ? '#c7cfd4' : '#b3bdc4';
    baseContext.fill('evenodd');
    baseContext.strokeStyle = '#a0acb4';
    baseContext.lineWidth = 1;
    baseContext.stroke();
}

function drawBase(project, width, height, dpr, scale, cx, cy) {
    const aerial = byId('aerial-toggle').checked ? state.layers?.aerial : null;
    const roadMap = byId('map-toggle').checked ? state.layers?.map || state.scene.map : null;
    const key = [state.scene.id, width, height, dpr, scale, cx, cy, state.view.dx, state.view.dy, Boolean(aerial), Boolean(roadMap)].join('|');
    if (key === state.baseKey) return;
    state.baseKey = key;
    baseCanvas.width = canvas.width;
    baseCanvas.height = canvas.height;
    baseContext.setTransform(dpr, 0, 0, dpr, 0, 0);
    baseContext.clearRect(0, 0, width, height);
    baseContext.lineCap = 'round';
    baseContext.lineJoin = 'round';
    if (aerial) {
        const [a, b, c, d, e, f] = aerial.world_from_image;
        const [u, v] = project(c, f);
        baseContext.save();
        baseContext.transform(scale * a, -scale * d, scale * b, -scale * e, u, v);
        baseContext.drawImage(aerial.image, 0, 0);
        baseContext.fillStyle = 'rgba(16,27,35,.12)';
        baseContext.fillRect(0, 0, aerial.width, aerial.height);
        baseContext.restore();
    }
    if (roadMap) {
        const surfaces = roadMap.surfaces || [];
        if (!aerial && surfaces.length) {
            for (const surface of surfaces) mapSurface(surface, project);
        } else if (!aerial) {
            for (const road of roadMap.roads || []) stroke(road.points, project, '#acb7bd', road.width * scale + 2, [], baseContext);
            for (const road of roadMap.roads || []) stroke(road.points, project, '#c9d2d7', road.width * scale, [], baseContext);
        }
        for (const lane of roadMap.lanes || []) {
            if (lane.kind !== 'driving') continue;
            stroke(lane.points, project, aerial ? '#b8eeff' : '#eef8fc', 1.1, [3, 4], baseContext);
        }
        for (const marking of roadMap.markings || []) {
            const color = aerial ? (marking.kind === 'crosswalk' ? '#e4fff3' : '#b2ebf9') : '#fcfdfe';
            const dash = marking.kind === 'dashed' ? [Math.max(2, scale * 1.8), Math.max(2, scale * 1.5)] : [];
            if (marking.shape === 'polygon') {
                baseContext.save();
                baseContext.globalAlpha = .65;
                stroke([...marking.points, marking.points[0]], project, color, 2.2, [], baseContext);
                baseContext.restore();
            } else stroke(marking.points, project, color, marking.kind === 'crosswalk' ? 2.2 : 1.2, dash, baseContext);
        }
    }
    if (!aerial && !roadMap?.roads?.length && !roadMap?.surfaces?.length) {
        const spacing = scale * (scale >= 4 ? 10 : 25);
        const [originX, originY] = project(0, 0);
        for (let x = ((originX % spacing) + spacing) % spacing; x < width; x += spacing) {
            stroke([[x, 0], [x, height]], (u, v) => [u, v], '#d5dbdf', 1, [], baseContext);
        }
        for (let y = ((originY % spacing) + spacing) % spacing; y < height; y += spacing) {
            stroke([[0, y], [width, y]], (u, v) => [u, v], '#d5dbdf', 1, [], baseContext);
        }
    }
    byId('map-area').classList.toggle('has-aerial', Boolean(aerial));
}

function draw() {
    const scene = state.scene;
    if (!scene || byId('replay').hidden) return [];
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    const {minX, maxX, minY, maxY} = state.bounds;
    const scale = state.view.zoom * Math.min((width - 28) / Math.max(12, maxX - minX), (height - 28) / Math.max(12, maxY - minY));
    if (scale <= 0) return [];
    let cx = (minX + maxX) / 2;
    let cy = (minY + maxY) / 2;
    const fraction = state.cursor - state.frame;
    if (byId('ego-follow').checked) {
        const ego = scene.tracks.find(track => track.id === scene.ego_id);
        const index = ego ? sampleIndex(ego.samples, state.frame) : -1;
        if (index >= 0) [, cx, cy] = displayPose(ego.samples, index, fraction);
    }
    const project = (x, y) => [
        width / 2 + (x - cx) * scale + state.view.dx,
        height / 2 - (y - cy) * scale + state.view.dy,
    ];
    drawBase(project, width, height, dpr, scale, cx, cy);
    context.lineCap = 'round';
    context.lineJoin = 'round';
    const active = [];
    for (const track of scene.tracks) {
        const index = sampleIndex(track.samples, state.frame);
        if (index < 0 || state.hidden.has(track.class_name)) continue;
        const [, x, y, heading] = displayPose(track.samples, index, fraction);
        const [sx, sy] = project(x, y);
        const selected = track.id === state.selected;
        const ego = track.id === scene.ego_id;
        const color = classes.get(track.class_name)[1];
        if (byId('trails-toggle').checked) {
            const windowFrames = Math.round(scene.fps * 2);
            const history = trailSegments(track.samples, index, state.frame - windowFrames);
            const future = futureSegments(track.samples, index, state.frame + windowFrames);
            for (const [segments, dash] of [[history, []], [future, [4, 4]]]) {
                context.globalAlpha = selected || ego ? .94 : .60;
                for (const line of segments) {
                    const points = line.map(point => [point[1], point[2]]);
                    if (selected || ego || state.layers?.aerial) stroke(points, project, '#f2f7ff', selected || ego ? 3.6 : 2.1, dash);
                    stroke(points, project, color, selected || ego ? 2.1 : 1.3, dash);
                }
            }
            context.globalAlpha = 1;
        }
        active.push({track, x, y, heading, sx, sy, ego, selected, color, speedKmh: track.samples[index][4]});
    }
    const ego = active.find(item => item.ego);
    const scenarioMode = state.mode === 'scenarios' && scene.ego_id != null;
    const filter = scenarioMode ? scenarioFilter() : {};
    const targetClasses = scenarioMode ? new Map(scene.tracks.map(track => [track.id, track.class_name])) : null;
    const highlighted = scenarioMode ? activeScenarioTargets(scene.events, state.frame, targetClasses, filter) : new Set();
    if (ego) {
        for (const event of scene.events) {
            if (event.start_frame > state.frame || event.end_frame < state.frame) continue;
            if (scenarioMode && !highlighted.has(event.target_id)) continue;
            if (scenarioMode && filter.relation && event.relation !== filter.relation) continue;
            const target = active.find(item => item.track.id === event.target_id);
            if (target) {
                const link = [[ego.x, ego.y], [target.x, target.y]];
                stroke(link, project, '#344651', 3.1, [5, 4]);
                stroke(link, project, relationColor(event.relation), 1.6, [5, 4]);
            }
        }
    }
    // Draw the glow beneath the original category-coloured glyphs.
    if (scenarioMode) for (const item of active) {
        if (!item.ego && !highlighted.has(item.track.id)) continue;
        const halo = item.ego ? '#7df3ff' : '#ffe167';
        context.save();
        context.strokeStyle = halo;
        context.shadowColor = halo;
        context.shadowBlur = 13;
        context.lineWidth = 3;
        context.globalAlpha = .95;
        context.beginPath();
        if (['pedestrian', 'bicycle', 'motorcycle', 'tricycle'].includes(item.track.class_name)) {
            context.arc(item.sx, item.sy, 7, 0, Math.PI * 2);
        } else {
            const length = Math.max(item.track.length_m, 5 / scale) / 2 + 2.5 / scale;
            const width = Math.max(item.track.width_m, 3 / scale) / 2 + 2.5 / scale;
            for (const [i, [forward, right]] of [[length,-width],[length,width],[-length,width],[-length,-width]].entries()) {
                const [dx, dy] = compassOffset(item.heading, forward, right);
                const [px, py] = project(item.x + dx, item.y + dy);
                if (i === 0) context.moveTo(px, py); else context.lineTo(px, py);
            }
            context.closePath();
        }
        context.stroke();
        context.restore();
    }
    const speedLabelBoxes = [];
    for (const item of active) {
        const {track, x, y, heading, sx, sy, selected, ego, color} = item;
        const vru = ['pedestrian', 'bicycle', 'motorcycle', 'tricycle'].includes(track.class_name);
        if (vru) {
            if (track.class_name !== 'pedestrian') {
                // A short centred circular average affects the marker only, not the data.
                const index = sampleIndex(track.samples, state.frame);
                const smooth = smoothMarkerHeading(track.samples, index, state.cursor - state.frame);
                const [dx, dy] = compassOffset(smooth, 1, 0);
                const angle = Math.atan2(-dy, dx);
                const halfLength = Math.max(13, track.length_m * scale / 2);
                const front = halfLength;
                const rear = Math.max(9, halfLength * .72);
                context.save();
                context.translate(sx, sy);
                context.rotate(angle);
                context.strokeStyle = color;
                context.globalAlpha = .8;
                context.lineWidth = selected || ego ? 2 : 1.5;
                // The forward arc indicates heading; the shorter rear mark stays closer to the centre.
                const radius = 3.3;
                context.beginPath();
                context.arc(front - radius * .7, 0, radius, -Math.PI * .28, Math.PI * .28);
                context.moveTo(-rear, 0);
                context.lineTo(-Math.max(5, rear - 4.5), 0);
                context.stroke();
                context.restore();
            }
            context.beginPath();
            context.arc(sx, sy, 3.5, 0, Math.PI * 2);
            context.fillStyle = color;
            context.globalAlpha = .8;
            context.fill();
            context.globalAlpha = 1;
            context.strokeStyle = '#f8fafc';
            context.lineWidth = selected ? 2 : 1;
            context.stroke();
        } else {
            context.fillStyle = color;
            context.strokeStyle = '#f8fafc';
            context.lineWidth = selected ? 2.25 : 1.3;
            context.beginPath();
            const length = Math.max(track.length_m, 5 / scale) / 2;
            const width = Math.max(track.width_m, 3 / scale) / 2;
            for (const [i, [forward, right]] of [[length,-width],[length,width],[-length,width],[-length,-width]].entries()) {
                const [dx, dy] = compassOffset(heading, forward, right);
                const [px, py] = project(x + dx, y + dy);
                if (i === 0) context.moveTo(px, py);
                else context.lineTo(px, py);
            }
            context.closePath();
            context.globalAlpha = selected || ego ? .72 : .48;
            context.fill();
            context.globalAlpha = selected || ego ? 1 : .86;
            context.stroke();
            context.globalAlpha = 1;
        }
        if (byId('speed-labels-toggle').checked && Number.isFinite(item.speedKmh)) {
            const speedText = `${item.speedKmh.toFixed(0)} km/h`;
            context.font = '600 10px system-ui';
            context.lineWidth = 3;
            context.strokeStyle = 'rgba(12, 19, 23, .9)';
            context.fillStyle = '#fff';
            const left = sx + 6, top = sy + 3;
            const box = {left, top, right: left + context.measureText(speedText).width + 3, bottom: top + 12};
            const overlaps = speedLabelBoxes.some(other => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top);
            if (!overlaps || selected || ego) {
                context.strokeText(speedText, left, sy + 13);
                context.fillText(speedText, left, sy + 13);
                speedLabelBoxes.push(box);
            }
        }
        if (ego || selected) {
            if (!vru) {
                const [dx, dy] = compassOffset(heading, Math.max(1.2, track.length_m / 2) + .8, 0);
                stroke([[x, y], [x + dx, y + dy]], project, color, 2);
            }
            context.font = '600 11px system-ui';
            context.lineWidth = 3;
            context.strokeStyle = '#fff';
            const label = ego ? `Ego · ${track.id}` : `Track ${track.id}`;
            context.strokeText(label, sx + 8, sy - 8);
            context.fillStyle = color;
            context.fillText(label, sx + 8, sy - 8);
        }
    }
    const metreLength = scale >= 11 ? 5 : scale >= 2.8 ? 10 : 25;
    const end = 14 + metreLength * scale;
    const bar = [[14,height-19],[end,height-19]];
    stroke(bar, (x,y) => [x,y], '#fcfdfd', 4);
    stroke(bar, (x,y) => [x,y], '#48535f', 1.5);
    context.font = '11px system-ui';
    context.lineWidth = 3;
    context.strokeStyle = '#fcfdfd';
    context.strokeText(`${metreLength} m`, 14, height - 24);
    context.fillStyle = '#39454f';
    context.fillText(`${metreLength} m`, 14, height - 24);
    return active;
}

function buildCruiseTimeline(scene) {
    byId('cruise-timeline').hidden = !scene.events.length;
    const families = [
        ['Crossing', /^local_crossing$/, '#aa5f22'],
        ['Longitudinal', /^(follow_lead|approach_lead|approach_static|close_obj_behind|rear_obj_approaching)$/, '#42768f'],
        ['Oncoming', /^(local_oncoming_passage|approach_oncoming)$/, '#855b9e'],
        ['Side', /^(neighbour|passing|passed)_[lr]$/, '#4d7564'],
        ['Entry / exit', /^local_corridor_(entry|exit)_[lr]$/, '#727b82'],
        ['Other', /.*/, '#727b82'],
    ];
    const groups = new Map();
    for (const event of scene.events) {
        const [label, , color] = families.find(([, pattern]) => pattern.test(event.relation));
        if (!groups.has(label)) groups.set(label, {color, events: []});
        groups.get(label).events.push(event);
    }
    const denominator = scene.end_frame - scene.start_frame + 1;
    const list = byId('intervals');
    list.replaceChildren();
    for (const [label] of families) {
        if (!groups.has(label)) continue;
        const {color, events} = groups.get(label);
        const row = element('div', null, 'interval-row');
        const band = element('div', null, 'interval-band');
        for (const event of events) {
            const bar = element('span');
            bar.style.left = `${100 * (event.start_frame - scene.start_frame) / denominator}%`;
            bar.style.width = `${100 * (event.end_frame - event.start_frame + 1) / denominator}%`;
            bar.style.backgroundColor = color;
            band.append(bar);
        }
        row.append(element('span', label), band);
        list.append(row);
    }
    list.onclick = event => {
        const band = event.target.closest('.interval-band');
        if (!band) return;
        const bounds = band.getBoundingClientRect();
        seek(scene.start_frame + Math.floor((event.clientX - bounds.left) / bounds.width * denominator));
    };
}

function render() {
    if (!state.scene || byId('replay').hidden) return;
    const {scene, frame, selected} = state;
    state.dots = draw();
    const now = (frame - scene.start_frame) / scene.fps;
    const duration = (scene.end_frame - scene.start_frame) / scene.fps;
    const progress = 100 * (frame - scene.start_frame) / Math.max(1, scene.end_frame - scene.start_frame + 1);
    byId('intervals').style.setProperty('--cursor', `${progress}%`);
    byId('time').textContent = `${now.toFixed(1)} / ${duration.toFixed(1)} s`;
    byId('frame-meta').textContent = `${scene.fps.toFixed(2)} Hz playback`;
    const metrics = [[scene.native_frame_stride ? 'Native frame' : 'Frame', frame * (scene.native_frame_stride || 1)], ['Displayed tracks', state.dots.length], ['Total tracks', scene.tracks.length]];
    byId('frame-details').replaceChildren(...metrics.map(([label, value]) => {
        const row = element('div');
        row.append(element('dt', label), element('dd', value));
        return row;
    }));
    const track = scene.tracks.find(item => item.id === selected);
    const pose = state.dots.find(item => item.track.id === selected);
    const info = byId('track-detail');
    if (!track) info.textContent = 'Select a road user in the map.';
    else {
        const details = pose
            ? `x ${pose.x.toFixed(1)} m · y ${pose.y.toFixed(1)} m · ${pose.heading.toFixed(0)}°${Number.isFinite(pose.speedKmh) ? ` · ${pose.speedKmh.toFixed(1)} km/h` : ''}`
            : state.hidden.has(track.class_name) ? 'Hidden by the road-user filter.' : 'No recorded observation at this frame.';
        info.replaceChildren(element('strong', `${classes.get(track.class_name)[0]} · ${track.id}`), element('br'),
            document.createTextNode(details));
    }
    const egoState = scene.ego_states?.find(interval => interval.start_frame <= frame && frame <= interval.end_frame);
    const label = egoState?.state?.replaceAll('_', ' ');
    byId('ego-state').textContent = label === 'unknown' ? 'Unclassified' : (label || 'No state annotation at this frame.');
    const active = scene.events.filter(event => event.start_frame <= frame && frame <= event.end_frame);
    const events = byId('events');
    events.replaceChildren();
    if (!active.length) events.textContent = scene.events.length ? 'No active interactions at this frame.' : 'No interaction annotations in this replay.';
    for (const event of active) {
        const button = element('button', `${event.relation.replaceAll('_', ' ')} · ${event.target_id}`);
        button.type = 'button';
        button.style.setProperty('--relation-color', relationColor(event.relation));
        button.addEventListener('click', () => {
            pause();
            state.selected = event.target_id;
            render();
        });
        events.append(button);
    }
}

function setFrame(frame) {
    if (!state.scene) return;
    state.cursor = Math.max(state.scene.start_frame, Math.min(state.scene.end_frame, frame));
    state.frame = Math.floor(state.cursor);
    timeline.value = state.frame;
    render();
}

function pause() {
    state.playing = false;
    cancelAnimationFrame(state.animation);
    byId('play').textContent = 'Play';
}

function play() {
    if (!state.scene) return;
    if (state.playing) {
        pause();
        return;
    }
    if (state.frame === state.scene.end_frame) setFrame(state.scene.start_frame);
    state.playing = true;
    byId('play').textContent = 'Pause';
    let cursor = state.cursor;
    let last = performance.now();
    function tick(time) {
        cursor += (time - last) * state.scene.fps * Number(byId('speed').value) / 1000;
        last = time;
        if (Math.floor(cursor) !== state.frame) setFrame(cursor);
        else {
            state.cursor = cursor;
            state.dots = draw();
        }
        if (state.frame === state.scene.end_frame) pause();
        if (state.playing) state.animation = requestAnimationFrame(tick);
    }
    state.animation = requestAnimationFrame(tick);
}

function seek(frame) {
    pause();
    setFrame(frame);
}

function changeZoom(multiplier) {
    state.view.zoom = Math.max(.3, Math.min(9, state.view.zoom * multiplier));
    render();
}

let drag = null;
canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !state.scene) return;
    pause();
    drag = {x: event.clientX, y: event.clientY, dx: state.view.dx, dy: state.view.dy, moved: false};
    canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) <= 4) return;
    drag.moved = true;
    state.view.dx = drag.dx + dx;
    state.view.dy = drag.dy + dy;
    render();
});
canvas.addEventListener('pointerup', event => {
    if (drag && !drag.moved) {
        const bounds = canvas.getBoundingClientRect();
        const x = event.clientX - bounds.left;
        const y = event.clientY - bounds.top;
        let nearest = null;
        let distance = 15;
        for (const item of state.dots) {
            const candidate = Math.hypot(item.sx - x, item.sy - y);
            if (candidate < distance) {
                distance = candidate;
                nearest = item.track.id;
            }
        }
        state.selected = nearest;
        render();
    }
    drag = null;
});
canvas.addEventListener('pointercancel', () => { drag = null; });

const paperFile = byId('paper-file');
async function showSourceTable() {
    const item = state.papers.find(paper => paper.file === paperFile.value);
    if (!item) return;
    const request = ++state.paperRequest;
    const holder = byId('paper-table');
    const link = byId('paper-download');
    const note = byId('paper-note');
    const path = `../data/paper/${item.file}`;
    link.hidden = true;
    holder.textContent = 'Loading source data…';
    note.textContent = item.description.replaceAll(String.fromCharCode(96), '');
    try {
        const [header, ...rows] = parseCsv(await resource(path, 'text'));
        if (request !== state.paperRequest) return;
        const table = element('table');
        const headings = table.createTHead().insertRow();
        headings.append(...header.map(cell => element('th', cell.replaceAll('_', ' '))));
        const body = table.createTBody();
        for (const row of rows.slice(0, 100)) {
            const tr = body.insertRow();
            tr.append(...row.map(cell => element('td', cell || '—', cell && Number.isFinite(Number(cell)) ? 'number' : '')));
        }
        holder.replaceChildren(table);
        link.href = path;
        link.hidden = false;
        if (rows.length > 100) note.textContent += ` Previewing 100 of ${rows.length.toLocaleString()} rows.`;
    } catch (error) {
        if (request === state.paperRequest) holder.textContent = error.message;
    }
}

async function preparePapers() {
    if (state.papers) return;
    const [sourceText, inventoryText] = await Promise.all([
        resource('../data/paper/SOURCES.md', 'text'),
        resource('../data/paper/section_03_04_vrud_inventory.csv', 'text'),
    ]);
    const items = [];
    for (const line of sourceText.split('\n')) {
        if (!line.startsWith('| ')) continue;
        const [, reference, files, description] = line.split('|').map(cell => cell.trim());
        for (const match of (files || '').matchAll(/`([a-z0-9_]+\.csv)`/g)) {
            items.push({reference, file: match[1], description});
        }
    }
    if (!items.length) throw new Error('No paper data sources were listed.');
    state.papers = items;
    paperFile.replaceChildren(...items.map(item => {
        const label = item.file.replace(/^(?:figure_\d+[a-z]?(?:_[a-f]){0,3}|table_\d+|section_\d+(?:_\d+)?)_/, '').replace(/\.csv$/, '').replaceAll('_', ' ');
        const option = element('option', `${item.reference} · ${label}`);
        option.value = item.file;
        return option;
    }));
    const [header, ...rows] = parseCsv(inventoryText);
    const inventory = rows.find(row => row[0] === 'VRUD');
    if (inventory) {
        const panels = [
            ['recordings', 'Recordings'],
            ['recording_hours', 'Recording hours'],
            ['total_seven_class_tracks', 'Seven-class tracks'],
            ['mobile_tracks', 'Mobile tracks ≥ 2 m'],
        ];
        byId('inventory').replaceChildren(...panels.map(([key, label]) => {
            const panel = element('div');
            const value = Number(inventory[header.indexOf(key)]);
            panel.append(element('strong', value.toLocaleString(undefined, {maximumFractionDigits: 2, minimumFractionDigits: key === 'recording_hours' ? 2 : 0})), element('span', label));
            return panel;
        }));
    }
    const siteRows = rows.filter(row => /^Site [A-D]$/.test(row[0]));
    byId('composition').replaceChildren(...siteRows.map(row => {
        const mobile = Number(row[header.indexOf('mobile_tracks')]);
        const vru = Number(row[header.indexOf('mobile_vru_tracks')]);
        const percent = 100 * vru / mobile;
        const line = element('li');
        const bar = element('div', null, 'composition-bar');
        const share = element('span');
        share.style.width = `${percent}%`;
        bar.setAttribute('aria-label', `${vru.toLocaleString()} vulnerable road-user tracks and ${(mobile - vru).toLocaleString()} motor-vehicle tracks`);
        bar.setAttribute('role', 'img');
        bar.append(share);
        line.append(element('span', row[0]), bar, element('strong', `${percent.toFixed(1)}%`), element('span', mobile.toLocaleString(), 'composition-count'));
        return line;
    }));
    await showSourceTable();
}

byId('replay-tab').addEventListener('click', () => {
    byId('replay').hidden = false;
    byId('paper').hidden = true;
    byId('replay-tab').setAttribute('aria-pressed', 'true');
    byId('paper-tab').setAttribute('aria-pressed', 'false');
    render();
});
// The optional paper-data tab is enabled only when its source index is installed.
fetch('../data/paper/SOURCES.md', {method: 'HEAD'})
    .then(response => { byId('paper-tab').hidden = !response.ok; })
    .catch(() => { byId('paper-tab').hidden = true; });

byId('paper-tab').addEventListener('click', async () => {
    pause();
    status();
    byId('replay').hidden = true;
    byId('paper').hidden = false;
    byId('replay-tab').setAttribute('aria-pressed', 'false');
    byId('paper-tab').setAttribute('aria-pressed', 'true');
    try { await preparePapers(); } catch (error) { status(error.message); }
});
paperFile.addEventListener('change', showSourceTable);
byId('play').addEventListener('click', play);
byId('previous').addEventListener('click', () => seek(state.frame - 1));
byId('next').addEventListener('click', () => seek(state.frame + 1));
timeline.addEventListener('input', () => seek(Number(timeline.value)));
byId('zoom-in').addEventListener('click', () => changeZoom(1.25));
byId('zoom-out').addEventListener('click', () => changeZoom(.8));
byId('fit').addEventListener('click', () => {
    state.view = {zoom: 1, dx: 0, dy: 0};
    render();
});
byId('open-local').addEventListener('click', () => byId('import-file').click());
byId('import-file').addEventListener('change', async event => {
    const file = event.target.files[0];
    if (!file) return;
    const request = ++state.request;
    pause();
    status();
    try {
        const scene = JSON.parse(await file.text());
        if (request === state.request) displayScene(scene, true);
    } catch (error) {
        if (request === state.request) status(`Could not import replay. ${error.message}`);
    } finally {
        event.target.value = '';
    }
});
byId('trails-toggle').addEventListener('change', event => {
    byId('trail-key').hidden = !event.target.checked;
});
for (const id of ['aerial-toggle', 'map-toggle', 'trails-toggle', 'speed-labels-toggle', 'ego-follow']) {
    byId(id).addEventListener('change', render);
}
new ResizeObserver(render).observe(byId('map-area'));

function renderLibrary(mode, openFirst) {
    if (mode === 'scenarios' && state.mode !== 'scenarios') {
        const current = scenarioFilter();
        if (!scenarioCurrent || JSON.stringify(current) !== JSON.stringify(scenarioCurrent)) {
            scenarioHistory.length = 0;
            scenarioCurrent = current;
        }
        updateScenarioUndo();
    }
    if (mode !== state.mode) {
        const previous = state.mode === 'scenarios' ? 'scenarios' : 'recordings';
        const next = mode === 'scenarios' ? 'scenarios' : 'recordings';
        playbackSpeeds[previous] = byId('speed').value;
        byId('speed').value = playbackSpeeds[next];
    }
    state.mode = mode;
    for (const button of byId('library-mode').querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    }
    const siteFilter = byId('site-filter');
    siteFilter.hidden = mode === 'full' && !state.recordings.length;
    byId('scenario-filters').hidden = mode !== 'scenarios';
    byId('scenario-pages').hidden = mode !== 'scenarios';
    byId('scenario-flow').hidden = mode !== 'scenarios';
    byId('replay').classList.toggle('scenario-layout', mode === 'scenarios');
    if (mode === 'scenarios') return renderScenarioLibrary(openFirst);
    const recordings = state.recordings.filter(entry => !siteFilter.value || entry.site === siteFilter.value);
    const list = byId('scenes');
    list.replaceChildren();
    if (!recordings.length && openFirst) {
        if (state.catalogUnavailable) {
            clearScene('无法连接回放服务', '请在仓库根目录运行 python3 replay/viewer/server.py，然后打开 http://127.0.0.1:8765/viewer/。也可以使用 Open local replay 打开本地 JSON。');
        } else if (state.recordings.length) {
            clearScene(`Site ${siteFilter.value} 暂无轨迹`, '请选择其他场地，或添加该场地的轨迹包后刷新页面。');
        } else {
            clearScene('未找到轨迹数据', '将 VRUD_trajectories_site_*.zip 放入 replay/data/trajectories/ 后刷新页面，或使用 Open local replay 打开本地 JSON。', true);
        }
        return;
    }
    for (const entry of recordings) {
        const button = element('button');
        button.type = 'button';
        button.dataset.id = entry.id;
        button.setAttribute('aria-current', String(state.scene?.id === entry.id));
        button.append(element('strong', `Site ${entry.site}`), element('span', entry.title));
        button.addEventListener('click', () => loadScene(entry));
        list.append(button);
    }
    if (openFirst) {
        const site = siteFilter.value || state.scene?.site;
        return loadScene(recordings.find(entry => entry.site === site) || recordings[0]);
    }
}

const relationNames = {
    follow_lead: '跟随前车', approach_lead: '接近前车', approach_static: '接近静止目标',
    close_obj_behind: '后方近距离', rear_obj_approaching: '后方接近',
    local_oncoming_passage: '对向通行', approach_oncoming: '对向接近', local_crossing: '横穿',
    neighbour_l: '左侧邻近', neighbour_r: '右侧邻近', passing_l: '左侧超越', passing_r: '右侧超越',
    passed_l: '左侧被超越', passed_r: '右侧被超越',
    local_corridor_entry_l: '左侧进入', local_corridor_entry_r: '右侧进入',
    local_corridor_exit_l: '左侧离开', local_corridor_exit_r: '右侧离开',
};
const scenarioLabel = value => relationNames[value] || classes.get(value)?.[2] || value;
function scenarioFilter() {
    return {site: byId('site-filter').value, relation: byId('scenario-relation').value,
        ego: byId('scenario-ego').value, target: byId('scenario-target').value, count: byId('scenario-count').value};
}
let scenarioCurrent = null;
const scenarioHistory = [];
function updateScenarioUndo() {
    byId('scenario-undo').disabled = scenarioHistory.length === 0;
}
function trackScenarioChange() {
    const next = scenarioFilter();
    if (scenarioCurrent && JSON.stringify(scenarioCurrent) !== JSON.stringify(next)) {
        scenarioHistory.push(scenarioCurrent);
        if (scenarioHistory.length > 100) scenarioHistory.shift();
    }
    scenarioCurrent = next;
    updateScenarioUndo();
}
function svgNode(name, attrs = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
}
function drawScenarioFlow(scenes, filter) {
    const holder = byId('scenario-sankey');
    holder.replaceChildren();
    const {left, right} = scenarioFlows(scenes, filter);
    if (!left.size) { holder.append(element('p', '当前筛选没有已标注的交互关系。', 'note')); return; }
    const entries = map => [...map].map(([key, value]) => {const [source, target] = key.split('|'); return {source, target, value};});
    const edges = [entries(left), entries(right)];
    const nodeMaps = [new Map(), new Map(), new Map()];
    for (const edge of edges[0]) {
        nodeMaps[0].set(edge.source, (nodeMaps[0].get(edge.source) || 0) + edge.value);
        nodeMaps[1].set(edge.target, (nodeMaps[1].get(edge.target) || 0) + edge.value);
    }
    for (const edge of edges[1]) nodeMaps[2].set(edge.target, (nodeMaps[2].get(edge.target) || 0) + edge.value);
    const total = [...nodeMaps[0].values()].reduce((a, b) => a + b, 0);
    const largest = Math.max(...nodeMaps.map(map => map.size));
    const height = Math.max(340, largest * 28 + 45);
    const gap = 17, top = 24, scale = (height - top - 10 - gap * (largest - 1)) / total;
    const columns = nodeMaps.map(map => {
        let y = top;
        return new Map([...map].sort((a, b) => b[1] - a[1]).map(([key, value]) => {
            const node = {key, value, y, height: value * scale, incoming: 0, outgoing: 0};
            y += node.height + gap; return [key, node];
        }));
    });
    const xs = [5, 145, 285];
    const svg = svgNode('svg', {viewBox: `0 0 425 ${height}`, role: 'img', 'aria-label': 'Ego to relation to target class flow'});
    for (const [index, title] of ['Ego', '关系 / Relation', '对象 / Target'].entries()) {
        const label = svgNode('text', {x: xs[index], y: 12, class: 'flow-heading'}); label.textContent = title; svg.append(label);
    }
    for (const [stage, links] of edges.entries()) {
        for (const edge of links) {
            const source = columns[stage].get(edge.source), target = columns[stage + 1].get(edge.target);
            const width = edge.value * scale;
            const y1 = source.y + source.outgoing + width / 2, y2 = target.y + target.incoming + width / 2;
            source.outgoing += width; target.incoming += width;
            const x1 = xs[stage] + 6, x2 = xs[stage + 1];
            const path = svgNode('path', {d: `M ${x1} ${y1} C ${x1 + 58} ${y1}, ${x2 - 58} ${y2}, ${x2} ${y2}`,
                fill: 'none', stroke: stage === 0 ? '#75c8ba' : '#e8b977', 'stroke-opacity': '.28', 'stroke-width': width});
            const title = svgNode('title'); title.textContent = `${scenarioLabel(edge.source)} → ${scenarioLabel(edge.target)}: ${edge.value.toLocaleString()}`; path.append(title); svg.append(path);
        }
    }
    columns.forEach((nodes, index) => {
        const filterId = ['scenario-ego', 'scenario-relation', 'scenario-target'][index];
        for (const node of nodes.values()) {
            const selected = byId(filterId).value === node.key;
            const group = svgNode('g', {class: 'flow-node', role: 'button', tabindex: '0',
                'aria-label': `${scenarioLabel(node.key)}，${node.value.toLocaleString()} 个组合，${selected ? '取消筛选' : '点击筛选'}`,
                'aria-pressed': String(selected), 'data-filter': filterId, 'data-value': node.key});
            const labelY = node.y + Math.min(Math.max(node.height / 2 + 3, 8), 12);
            const hit = svgNode('rect', {x: xs[index], y: node.y - 3, width: 136, height: Math.max(17, node.height + 3), class: 'flow-hit'});
            const rect = svgNode('rect', {x: xs[index], y: node.y, width: 5, height: Math.max(.5, node.height), fill: index === 2 ? '#e8b977' : '#7cd1c2'});
            const text = svgNode('text', {x: xs[index] + 8, y: labelY, class: 'flow-label'});
            text.textContent = `${scenarioLabel(node.key)} ${node.value.toLocaleString()}`;
            const title = svgNode('title'); title.textContent = `${scenarioLabel(node.key)}：${node.value.toLocaleString()} 个组合；${selected ? '点击取消筛选' : '点击筛选'}`;
            group.append(title, hit, rect, text);
            function selectNode() {
                const control = byId(filterId);
                control.value = control.value === node.key ? '' : node.key;
                trackScenarioChange();
                state.scenarioPage = 0;
                renderScenarioLibrary(true);
                const replacement = [...holder.querySelectorAll('.flow-node')].find(item =>
                    item.getAttribute('data-filter') === filterId && item.getAttribute('data-value') === node.key);
                replacement?.focus();
            }
            group.addEventListener('click', selectNode);
            group.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode(); }
            });
            svg.append(group);
        }
    });
    holder.append(svg);
}
async function renderScenarioLibrary(openFirst = false) {
    const list = byId('scenes');
    if (!state.scenarioCatalog) {
        list.replaceChildren(element('p', '正在加载场景目录…', 'note'));
        try {
            const result = await resource('/api/scenarios', 'json');
            if (result.schema !== 'vrud-scenario-catalog/v1') throw new Error('Invalid scenario catalog');
            state.scenarioCatalog = result.scenes;
            const labels = new Set(), targets = new Set();
            for (const scene of result.scenes) for (const [relation, target] of scene.pairs) { labels.add(relation); targets.add(target); }
            for (const [id, values] of [['scenario-relation', labels], ['scenario-target', targets]]) {
                for (const value of [...values].sort()) {
                    const option = element('option', `${scenarioLabel(value)} · ${value.replaceAll('_', ' ')}`); option.value = value; byId(id).append(option);
                }
            }
        } catch {
            if (state.mode === 'scenarios') {
                list.replaceChildren();
                clearScene('场景目录未安装或无法读取', '请按 replay/README.md 放置匹配的场景标注，或切换到 Recordings 查看轨迹。');
            }
            return;
        }
    }
    if (state.mode !== 'scenarios') return;
    const filter = scenarioFilter(), matching = filterScenarios(state.scenarioCatalog, filter);
    const pageSize = 50, pages = Math.max(1, Math.ceil(matching.length / pageSize));
    state.scenarioPage = Math.min(state.scenarioPage, pages - 1);
    byId('scenario-results').textContent = `${matching.length.toLocaleString()} 个场景 · Ego 位移 ≥ 2 m · 数量为最大同时对象数`;
    byId('scenario-page').textContent = `${state.scenarioPage + 1} / ${pages}`;
    byId('scenario-prev').disabled = state.scenarioPage === 0;
    byId('scenario-next').disabled = state.scenarioPage >= pages - 1;
    list.replaceChildren();
    for (const scene of matching.slice(state.scenarioPage * pageSize, (state.scenarioPage + 1) * pageSize)) {
        const button = element('button'); button.type = 'button'; button.dataset.id = scene.scene_id;
        button.setAttribute('aria-current', String(state.scene?.id === scene.scene_id));
        button.append(element('strong', `Site ${scene.site} · ${scene.scene_id}`), element('span', `Ego ${scenarioLabel(scene.ego_class)} · 同时最多 ${scene.max_concurrent_targets} 个`));
        button.addEventListener('click', () => loadScene({id:scene.scene_id, kind:'scenario', site:scene.site, title:scene.scene_id, url:`/api/scenario?id=${encodeURIComponent(scene.scene_id)}`}));
        list.append(button);
    }
    drawScenarioFlow(matching, filter);
    if (openFirst && matching.length) list.querySelector('button')?.click();
    else if (openFirst) clearScene('没有符合条件的场景', '请调整筛选条件。');
}
for (const id of ['scenario-relation', 'scenario-ego', 'scenario-target', 'scenario-count']) {
    byId(id).addEventListener('change', () => {trackScenarioChange(); state.scenarioPage = 0; renderScenarioLibrary(true);});
}
byId('scenario-reset').addEventListener('click', () => {
    for (const id of ['scenario-relation', 'scenario-ego', 'scenario-target', 'scenario-count']) byId(id).value = '';
    trackScenarioChange();
    state.scenarioPage = 0; renderScenarioLibrary(true);
});
byId('scenario-undo').addEventListener('click', () => {
    const previous = scenarioHistory.pop();
    if (!previous) return;
    for (const [key, id] of Object.entries({site:'site-filter', relation:'scenario-relation', ego:'scenario-ego', target:'scenario-target', count:'scenario-count'})) {
        byId(id).value = previous[key];
    }
    scenarioCurrent = previous;
    updateScenarioUndo();
    state.scenarioPage = 0;
    renderScenarioLibrary(true);
});
for (const [id, delta] of [['scenario-prev', -1], ['scenario-next', 1]]) {
    byId(id).addEventListener('click', () => {state.scenarioPage += delta; renderScenarioLibrary(false);});
}

byId('library-mode').addEventListener('click', event => {
    const button = event.target.closest('button[data-mode]');
    if (button && button.dataset.mode !== state.mode) renderLibrary(button.dataset.mode, true);
});
byId('site-filter').addEventListener('change', () => { if (state.mode === 'scenarios') trackScenarioChange(); state.scenarioPage = 0; renderLibrary(state.mode, true); });
byId('set-start').addEventListener('click', () => {
    if (!state.scene?.id?.startsWith('full_')) return;
    try {
        localStorage.setItem(startKey, state.scene.id);
        updateStartButton();
        status('Start recording saved in this browser.');
    } catch (_) { status('Could not save this browser preference.'); }
});
try {
    const {recordings} = await resource('/api/recordings', 'json');
    state.recordings = recordings.sort((a, b) => a.site.localeCompare(b.site)
        || Number(b.title === preferredRecordings[b.site]) - Number(a.title === preferredRecordings[a.site])
        || a.title.localeCompare(b.title));
} catch {
    state.catalogUnavailable = true;
}
if (state.mode === 'full') {
    const start = storedStart();
    const saved = state.recordings.find(entry => entry.id === start);
    byId('site-filter').value = saved?.site || state.recordings[0]?.site || '';
    renderLibrary('full', !saved && state.request === 0);
    if (saved && state.request === 0) loadScene(saved);
}
