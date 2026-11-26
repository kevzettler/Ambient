import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { moduleURL as loadModuleURL } from './test-loader.mjs';
const moduleURL = await loadModuleURL(new URL('./triple-buffer.ts', import.meta.url));
const { createBuffers, TripleBuffer, SNAPSHOT_FLOATS } = await import(moduleURL);

const sample = value => Array.from({ length: SNAPSHOT_FLOATS }, (_, i) => value * (i + 1));

test('empty reads, latest delivery, retained copies, and slot reuse', () => {
    const buffers = createBuffers();
    const writer = new TripleBuffer(buffers);
    const reader = new TripleBuffer(buffers);
    const destination = new Float64Array(SNAPSHOT_FLOATS);
    assert.equal(reader.readLatestInto(destination), false);
    assert.throws(() => writer.publish([1]), /snapshot size/);
    assert.throws(() => reader.readLatestInto(new Float64Array(1)), /destination/);
    assert.throws(() => reader.readLatestInto(new Float64Array(buffers.data, 0, SNAPSHOT_FLOATS)), /destination/);
    writer.publish(sample(1));
    const retained = new Float64Array(SNAPSHOT_FLOATS);
    assert.equal(reader.readLatestInto(retained), true);
    assert.deepEqual([...retained], sample(1));
    assert.equal(reader.readLatestInto(destination), false);
    for (let i = 2; i <= 1000; i++) writer.publish(sample(i));
    assert.equal(reader.readLatestInto(destination), true);
    assert.deepEqual([...destination], sample(1000));
    assert.deepEqual([...retained], sample(1));
});

test('concurrent snapshots stay coherent and monotonic', { timeout: 15000 }, async () => {
    const buffers = createBuffers();
    const reader = new TripleBuffer(buffers);
    const control = new Int32Array(new SharedArrayBuffer(4));
    const count = 200000;
    const producer = new Worker(`
        const { workerData } = require('node:worker_threads');
        (async () => {
            const { TripleBuffer, SNAPSHOT_FLOATS } = await import(workerData.moduleURL);
            const writer = new TripleBuffer(workerData.buffers);
            const control = new Int32Array(workerData.control);
            const snapshot = new Float64Array(SNAPSHOT_FLOATS);
            for (let i = 1; i <= workerData.count; i++) {
                for (let j = 0; j < SNAPSHOT_FLOATS; j++) snapshot[j] = i * (j + 1);
                writer.publish(snapshot);
                if (i % 1000 === 0) await new Promise(resolve => setImmediate(resolve));
            }
            Atomics.store(control, 0, 1);
        })().catch(error => { throw error; });
    `, { eval: true, workerData: { moduleURL, buffers, count, control: control.buffer } });
    let workerError;
    producer.on('error', error => { workerError = error; });
    let previous = 0;
    let reads = 0;
    const snapshot = new Float64Array(SNAPSHOT_FLOATS);
    const read = () => {
        if (!reader.readLatestInto(snapshot)) return;
        assert.ok(snapshot[0] > previous);
        for (let i = 0; i < SNAPSHOT_FLOATS; i++) assert.equal(snapshot[i], snapshot[0] * (i + 1));
        previous = snapshot[0]; reads++;
    };
    try {
        while (!Atomics.load(control, 0)) {
            if (workerError) throw workerError;
            for (let i = 0; i < 100; i++) read();
            await setImmediate();
        }
        read();
        assert.equal(previous, count);
        assert.ok(reads > 1);
    } finally { await producer.terminate(); }
});
