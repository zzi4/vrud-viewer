import test from 'node:test';
import assert from 'node:assert/strict';
import {filterScenarios, scenarioFlows} from './scenarios.mjs';

const scenes = [
    {site:'A', ego_class:'truck', ego_scene_displacement_m:12, max_concurrent_targets:3, pairs:[['follow_lead','car',10], ['local_crossing','pedestrian',11], ['local_crossing','pedestrian',12]]},
    {site:'A', ego_class:'truck', ego_scene_displacement_m:4, max_concurrent_targets:1, pairs:[['follow_lead','pedestrian',20], ['local_crossing','car',21]]},
    {site:'B', ego_class:'car', ego_scene_displacement_m:3, max_concurrent_targets:0, pairs:[]},
];
test('relation and target must match the same extracted relationship', () => {
    const filtered = filterScenarios(scenes, {site:'A', relation:'local_crossing', target:'pedestrian', ego:'truck', count:'3+'});
    assert.deepEqual(filtered, [scenes[0]]);
    const flows = scenarioFlows(filtered, {relation:'local_crossing', target:'pedestrian'});
    assert.equal(flows.left.get('truck|local_crossing'), 2);
    assert.equal(flows.right.get('local_crossing|pedestrian'), 2);
});
test('zero is a real simultaneous-count filter and scenes without events remain selectable', () => {
    assert.deepEqual(filterScenarios(scenes, {count:'0'}), [scenes[2]]);
    assert.equal(scenarioFlows([scenes[2]], {}).left.size, 0);
});

test('highlights only active matching target relationships', async () => {
    const {activeScenarioTargets} = await import('./scenarios.mjs');
    const events = [
        {target_id: 1, relation: 'local_crossing', start_frame: 2, end_frame: 4},
        {target_id: 2, relation: 'local_crossing', start_frame: 1, end_frame: 5},
        {target_id: 3, relation: 'follow_lead', start_frame: 1, end_frame: 5},
    ];
    const categories = new Map([[1, 'pedestrian'], [2, 'car'], [3, 'pedestrian']]);
    assert.deepEqual([...activeScenarioTargets(events, 3, categories, {relation:'local_crossing', target:'pedestrian'})], [1]);
    assert.deepEqual([...activeScenarioTargets(events, 5, categories, {relation:'local_crossing', target:'pedestrian'})], []);
});


test('stationary or unverified scene egos never enter the catalog results', () => {
    const samples = [
        {site:'A', ego_scene_displacement_m:0, pairs:[]},
        {site:'A', ego_scene_displacement_m:1.99, pairs:[]},
        {site:'A', ego_scene_displacement_m:null, pairs:[]},
        {site:'A', ego_scene_displacement_m:2, pairs:[]},
    ];
    assert.deepEqual(filterScenarios(samples, {}), [samples[3]]);
});
