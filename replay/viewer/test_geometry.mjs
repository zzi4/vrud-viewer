import test from 'node:test';
import assert from 'node:assert/strict';
import { compassOffset, sampleIndex, trailSegments, parseCsv } from './geometry.mjs';

test('uses upstream compass convention and north-up screen conversion inputs', () => {
    const [east, north] = compassOffset(90, 2, 0);
    assert.ok(Math.abs(east - 2) < 1e-9);
    assert.ok(Math.abs(north) < 1e-9);
    assert.deepEqual(compassOffset(0, 2, 0), [0, 2]);
});

test('exact lookup preserves absent frames and splits the trail at real gaps', () => {
    const frames = [[10, 0, 0, 0], [11, 0, 1, 0], [15, 0, 3, 0], [16, 0, 4, 0]];
    assert.equal(sampleIndex(frames, 12), -1);
    assert.equal(sampleIndex(frames, 15), 2);
    assert.deepEqual(trailSegments(frames, 3, 10).map(s => s.map(p => p[0])), [[10, 11], [15, 16]]);
});

test('paper preview parses quoted commas, newlines and escaped quotes', () => {
    assert.deepEqual(parseCsv('a,b\r\n"yes, sir","a""b\nc"\r\n'), [['a','b'], ['yes, sir','a"b\nc']]);
});

test('interpolation takes the shortest turn while leaving observation gaps unfilled', async () => {
    const {displayPose, futureSegments} = await import('./geometry.mjs');
    const samples = [[10, 0, 0, 358], [11, 2, 4, 2], [15, 10, 7, 90], [16, 13, 11, 90]];
    assert.deepEqual(displayPose(samples, 0, .5), [10, 1, 2, 0]);
    assert.deepEqual(displayPose(samples, 1, .5), samples[1]);
    assert.deepEqual(futureSegments(samples, 0, 16).map(line => line.map(p => p[0])), [[10, 11], [15, 16]]);
    assert.deepEqual(futureSegments(samples, 0, 10).map(line => line.map(p => p[0])), [[10]]);
});

test('visual heading smoothing wraps at north and does not cross missing frames', async () => {
    const {smoothMarkerHeading} = await import('./geometry.mjs');
    const wrap = [[0, 0, 0, 358], [1, 0, 0, 2], [2, 0, 0, 0]];
    const angle = smoothMarkerHeading(wrap, 1);
    assert.ok(angle < 3 || angle > 357);
    assert.equal(smoothMarkerHeading([[0, 0, 0, 5], [2, 0, 0, 180]], 0), 5);
});
