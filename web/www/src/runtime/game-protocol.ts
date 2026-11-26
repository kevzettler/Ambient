// Keep game_presentation.rs in sync. Numeric presentation lives in SAB; only
// entity/resource creation and retirement use the reliable lifecycle port.
export const GAME_VERSION = 2;
export const GAME_ENTITIES = 256;
export const GAME_CAMERA = GAME_ENTITIES - 1;
export const GAME_ENTITY_FLOATS = 40; // gen/pose/visibility (10), scale/color (7), UI geometry/material/tint (23)
export const GAME_FLOATS = 3 + GAME_ENTITIES * GAME_ENTITY_FLOATS + 2; // final fovy, near
export const GAME_RENDER_FLOATS = GAME_ENTITIES * 38; // pose/visible (8) + numeric presentation (30)
export const gameOffset = (slot: number) => 3 + slot * GAME_ENTITY_FLOATS;

export function writeGameFrame(latest: Float64Array, poses: Float32Array, output: Float32Array): void {
    if (latest.length !== GAME_FLOATS || poses.length !== GAME_ENTITIES * 8 || output.length !== GAME_RENDER_FLOATS) throw new Error('Game frame layout mismatch');
    for (let slot = 0; slot < GAME_ENTITIES; slot++) {
        for (let i = 0; i < 8; i++) output[slot * 38 + i] = poses[slot * 8 + i];
        for (let i = 0; i < 30; i++) output[slot * 38 + 8 + i] = latest[gameOffset(slot) + 10 + i];
    }
}
