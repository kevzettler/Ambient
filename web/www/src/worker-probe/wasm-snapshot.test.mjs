import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { WasmSnapshot } = await import(await moduleURL(new URL('./wasm-snapshot.ts', import.meta.url)));
const { TripleBuffer, createBuffers } = await import(await moduleURL(new URL('./triple-buffer.ts', import.meta.url)));
test('WASM producer view is reused, refreshes on growth and publishes owned coherent snapshots', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const snapshot = new WasmSnapshot(memory, 64, 20);
    const buffers = createBuffers(20), writer = new TripleBuffer(buffers, 20), reader = new TripleBuffer(buffers, 20);
    const out = new Float64Array(20), first = snapshot.current();
    for (let i = 0; i < 100000; i++) {
        assert.equal(snapshot.current(), first); first.fill(i); writer.publish(snapshot.current());
    }
    assert.equal(reader.readLatestInto(out), true); assert.equal(out.every(x => x === 99999), true);
    memory.grow(1); assert.equal(first.length, 0);
    const next = snapshot.current(); assert.notEqual(next, first); assert.equal(snapshot.current(), next);
    assert.equal(next.every(x => x === 99999), true);
    next.fill(7); writer.publish(next); next.fill(8);
    assert.equal(reader.readLatestInto(out), true); assert.equal(out.every(x => x === 7), true);
});
