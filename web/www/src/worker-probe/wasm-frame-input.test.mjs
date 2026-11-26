import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { WasmFrameInput } = await import(await moduleURL(new URL('./wasm-frame-input.ts', import.meta.url)));
test('renderer input remains at its fixed address across memory growth and repeated writes', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const pointer = 128, state = new Float32Array(128), input = new WasmFrameInput(memory, pointer, state.length);
    for (let i = 0; i < state.length; i++) state[i] = i;
    input.write(state);
    const old = new Float32Array(memory.buffer, pointer, state.length);
    assert.deepEqual(old, state);
    memory.grow(1);
    assert.equal(old.length, 0);
    for (let frame = 0; frame < 100000; frame++) {
        state[0] = frame; state[127] = -frame;
        input.write(state);
    }
    const current = new Float32Array(memory.buffer, pointer, state.length);
    assert.equal(current[0], 99999); assert.equal(current[127], -99999);
    assert.equal(current[64], 64);
    assert.equal(new Float32Array(memory.buffer, 0, 32).every(value => value === 0), true);
});
test('malformed input cannot overwrite adjacent WASM storage', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const input = new WasmFrameInput(memory, 0, 128);
    assert.throws(() => input.write(new Float32Array(129)), /input size/);
    assert.equal(new Float32Array(memory.buffer).every(value => value === 0), true);
});
