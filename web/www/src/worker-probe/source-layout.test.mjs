import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { validateSourceInit, SOURCE_PROTOCOL_VERSION, SOURCE_FLOATS } = await import(await moduleURL(new URL('./source-layout.ts', import.meta.url)));
const { createBuffers } = await import(await moduleURL(new URL('./triple-buffer.ts', import.meta.url)));
test('source handshake validates version, declared dimensions and actual shared allocation', () => {
    const buffers = createBuffers(SOURCE_FLOATS);
    assert.doesNotThrow(() => validateSourceInit(SOURCE_PROTOCOL_VERSION, SOURCE_FLOATS, buffers));
    for (const [version, floats, storage] of [
        [2, SOURCE_FLOATS, buffers], [SOURCE_PROTOCOL_VERSION, 170, buffers],
        [SOURCE_PROTOCOL_VERSION, SOURCE_FLOATS, createBuffers(170)],
        [SOURCE_PROTOCOL_VERSION, SOURCE_FLOATS, { flags: new SharedArrayBuffer(8), data: buffers.data }],
        [SOURCE_PROTOCOL_VERSION, SOURCE_FLOATS, { flags: new ArrayBuffer(4), data: buffers.data }],
    ]) assert.throws(() => validateSourceInit(version, floats, storage), /protocol\/layout mismatch/);
});
