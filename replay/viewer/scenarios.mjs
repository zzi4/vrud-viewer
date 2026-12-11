// The extracted labels are pairwise relations; counts use unique target/label pairs.
export function filterScenarios(scenes, filter) {
    return scenes.filter(scene => {
        // Unknown or nearly stationary egos are not eligible for scenario playback.
        if (!Number.isFinite(scene.ego_scene_displacement_m) || scene.ego_scene_displacement_m < 2) return false;
        if (filter.site && scene.site !== filter.site) return false;
        if (filter.ego && scene.ego_class !== filter.ego) return false;
        const n = scene.max_concurrent_targets;
        if (filter.count && (filter.count === '3+' ? n < 3 : n !== Number(filter.count))) return false;
        if ((filter.relation || filter.target) && !scene.pairs.some(([relation, target]) =>
            (!filter.relation || relation === filter.relation) && (!filter.target || target === filter.target))) return false;
        return true;
    });
}

export function scenarioFlows(scenes, filter) {
    const left = new Map(), right = new Map();
    for (const scene of scenes) {
        for (const [relation, target] of scene.pairs) {
            if (filter.relation && relation !== filter.relation) continue;
            if (filter.target && target !== filter.target) continue;
            const a = `${scene.ego_class}|${relation}`, b = `${relation}|${target}`;
            left.set(a, (left.get(a) || 0) + 1);
            right.set(b, (right.get(b) || 0) + 1);
        }
    }
    return {left, right};
}

// Highlight only relationships active now and satisfying both pairwise filters.
export function activeScenarioTargets(events, frame, targetClasses, filter) {
    return new Set(events.filter(event =>
        event.start_frame <= frame && frame <= event.end_frame &&
        (!filter.relation || event.relation === filter.relation) &&
        (!filter.target || targetClasses.get(event.target_id) === filter.target)
    ).map(event => event.target_id));
}
