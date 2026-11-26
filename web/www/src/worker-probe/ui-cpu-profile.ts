// Keep dimensions in sync with network/src/ui_cpu_profile.rs. WASM validates total size.
export const UI_CPU_PHASES = ['setup', 'culling', 'updates', 'globals/shadows', 'draw/copies', 'post/outlines', 'full UI call'];
export const UI_CPU_LIMITS = [.25, .5, 1, 2, 4, 8, 16, 32];
export const UI_CPU_STRIDE = 11;
export const UI_CPU_FLOATS = 78;
export const SOURCE_WORK_FLOATS = 3 + UI_CPU_FLOATS;
export function uiCpuDelta(before: number[], after: number[]) {
    if (before.length !== UI_CPU_FLOATS || after.length !== UI_CPU_FLOATS) throw new Error('UI CPU profile layout mismatch');
    const frames = after[0] - before[0];
    if (!Number.isSafeInteger(frames) || frames <= 0) throw new Error('No UI CPU frames or counters reset');
    return UI_CPU_PHASES.map((phase, index) => {
        const offset = 1 + index * UI_CPU_STRIDE;
        const sumMs = after[offset] - before[offset];
        const buckets = Array.from({ length: 9 }, (_, i) => after[offset + 2 + i] - before[offset + 2 + i]);
        if (!Number.isFinite(sumMs) || sumMs < 0 || buckets.some(x => !Number.isSafeInteger(x) || x < 0)
            || buckets.reduce((a,b) => a+b,0) !== frames) throw new Error('Invalid UI CPU profile counters');
        let count = 0, p99Bucket = 8;
        for (let i = 0; i < 9; i++) { count += buckets[i]; if (count >= Math.ceil(frames * .99)) { p99Bucket = i; break; } }
        return { phase, frames, averageMs: sumMs / frames, p99UpperBoundMs: UI_CPU_LIMITS[p99Bucket] ?? null, buckets };
    });
}
