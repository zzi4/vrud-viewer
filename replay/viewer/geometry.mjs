// Compass and Cartesian conventions adapted from vrud-viewer, MIT (see LICENSE).
export function compassOffset(heading, forward, right) {
    const radians = heading * Math.PI / 180;
    return [
        forward * Math.sin(radians) + right * Math.cos(radians),
        forward * Math.cos(radians) - right * Math.sin(radians),
    ];
}

export function sampleIndex(samples, frame) {
    let left = 0;
    let right = samples.length - 1;
    while (left <= right) {
        const index = Math.floor((left + right) / 2);
        if (samples[index][0] === frame) return index;
        if (samples[index][0] < frame) left = index + 1;
        else right = index - 1;
    }
    return -1;
}

export function trailSegments(samples, index, firstFrame) {
    const lines = [[]];
    for (let i = index; i >= 0 && samples[i][0] >= firstFrame; i--) {
        if (i < index && samples[i + 1][0] - samples[i][0] !== 1) lines.push([]);
        lines.at(-1).push(samples[i]);
    }
    return lines.reverse().map(line => line.reverse());
}

export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '"') {
            if (quoted && text[i + 1] === '"') {
                field += '"';
                i++;
            } else quoted = !quoted;
        } else if (!quoted && char === ',') {
            row.push(field);
            field = '';
        } else if (!quoted && char === '\n') {
            row.push(field.replace(/\r$/, ''));
            rows.push(row);
            row = [];
            field = '';
        } else field += char;
    }
    if (row.length || field) rows.push([...row, field]);
    return rows;
}

export function futureSegments(samples, index, lastFrame) {
    const lines = [[]];
    for (let i = index; i < samples.length && samples[i][0] <= lastFrame; i++) {
        if (i > index && samples[i][0] - samples[i - 1][0] !== 1) lines.push([]);
        lines.at(-1).push(samples[i]);
    }
    return lines;
}

export function displayPose(samples, index, fraction) {
    const point = samples[index];
    const next = samples[index + 1];
    if (!fraction || !next || next[0] !== point[0] + 1) return point;
    const delta = ((next[3] - point[3] + 540) % 360) - 180;
    return [
        point[0],
        point[1] + (next[1] - point[1]) * fraction,
        point[2] + (next[2] - point[2]) * fraction,
        ((point[3] + delta * fraction) % 360 + 360) % 360,
    ];
}

// Smooth only the rendered direction, preserving the recorded heading and gaps.
export function smoothMarkerHeading(samples, index, fraction = 0) {
    function mean(at) {
        const centre = samples[at];
        let x = 0, y = 0;
        for (let offset = -2; offset <= 2; offset++) {
            const point = samples[at + offset];
            if (!point || point[0] !== centre[0] + offset) continue;
            let contiguous = true;
            for (let step = Math.min(0, offset); step <= Math.max(0, offset); step++) {
                if (!samples[at + step] || samples[at + step][0] !== centre[0] + step) contiguous = false;
            }
            if (!contiguous) continue;
            const weight = 3 - Math.abs(offset);
            const angle = point[3] * Math.PI / 180;
            x += Math.cos(angle) * weight;
            y += Math.sin(angle) * weight;
        }
        return Math.hypot(x, y) < 1e-8 ? centre[3] : (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }
    const current = mean(index);
    if (!fraction || !samples[index + 1] || samples[index + 1][0] !== samples[index][0] + 1) return current;
    const next = mean(index + 1);
    const delta = ((next - current + 540) % 360) - 180;
    return (current + delta * fraction + 360) % 360;
}
