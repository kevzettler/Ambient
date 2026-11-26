import { MAX_ENTITIES, ENTITY_FLOATS } from "./protocol";
// Version 3 expands capture to the fixed render capacity. Older peers must reload.
export const SOURCE_PROTOCOL_VERSION = 3;
export const SOURCE_HEADER = 10;
export const SOURCE_ROOTS = MAX_ENTITIES - 1;
export const SOURCE_CAMERA_SLOT = SOURCE_ROOTS;
export const SOURCE_FLOATS = SOURCE_HEADER + MAX_ENTITIES * ENTITY_FLOATS;

export function validateSourceInit(version: number, floats: number, buffers: { flags: SharedArrayBuffer; data: SharedArrayBuffer }): void {
    if (version !== SOURCE_PROTOCOL_VERSION || floats !== SOURCE_FLOATS
        || !(buffers?.flags instanceof SharedArrayBuffer) || !(buffers?.data instanceof SharedArrayBuffer)
        || buffers.flags.byteLength !== 4 || buffers.data.byteLength !== 3 * SOURCE_FLOATS * 8)
        throw new Error("Shared mirror protocol/layout mismatch; reload both windows");
}
