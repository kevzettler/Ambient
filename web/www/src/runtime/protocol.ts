import { MAX_ENTITIES, SNAPSHOT_FLOATS } from '../worker-probe/protocol';
import { TELEMETRY_FLOATS } from '../worker-probe/telemetry';
export const RUNTIME_VERSION = 1;
export const HUD_OFFSET = SNAPSHOT_FLOATS;
export const RUNTIME_FLOATS = SNAPSHOT_FLOATS + 2;
export const RENDER_FLOATS = MAX_ENTITIES * 8 + 2;
export const RUNTIME_TELEMETRY_FLOATS = TELEMETRY_FLOATS + 2;
export const INPUT_LEFT = 1, INPUT_RIGHT = 2, INPUT_FORWARD = 4, INPUT_BACK = 8;
export function applyHud(snapshot: Float64Array, render: Float32Array) {
    const health = snapshot[HUD_OFFSET], energy = snapshot[HUD_OFFSET + 1];
    if (snapshot.length !== RUNTIME_FLOATS || render.length !== RENDER_FLOATS || !Number.isFinite(health) || !Number.isFinite(energy)
        || health < 0 || health > 1 || energy < 0 || energy > 1) throw new Error('Invalid runtime HUD snapshot');
    render[MAX_ENTITIES * 8] = health; render[MAX_ENTITIES * 8 + 1] = energy;
}
export function validateRuntime(version: number, floats: number) {
    if (version !== RUNTIME_VERSION || floats !== RUNTIME_FLOATS) throw new Error('Runtime layout mismatch; rebuild/reload');
}
