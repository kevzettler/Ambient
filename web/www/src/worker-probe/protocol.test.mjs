import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { SNAPSHOT_FLOATS, MAX_ENTITIES, entityOffset, sampleEntity, SnapshotHistory } = await import(await moduleURL(new URL('./protocol.ts', import.meta.url)));
function record(time, slot, generation, x, q, visible = 1) {
    const batch = new Float64Array(SNAPSHOT_FLOATS); batch[0] = time;
    batch.set([generation, x, 2, 3, ...q, visible, 1], entityOffset(slot)); return batch;
}
test('batch positions and normalized shortest-arc quaternion interpolation are independent per slot', () => {
    const output = new Float32Array(MAX_ENTITIES * 8);
    const history = [record(0, 2, 1, 0, [0, 0, 0, 1]), record(100, 2, 1, 10, [0, 1, 0, 0])];
    sampleEntity(history, 2, 50, output);
    assert.equal(output[16], 5); assert.ok(Math.abs(output[20] - Math.SQRT1_2) < 1e-6);
    assert.ok(Math.abs(output[22] - Math.SQRT1_2) < 1e-6); assert.equal(output[23], 1);
    const opposite = [record(0, 0, 1, 0, [0, 0, 0, 1]), record(100, 0, 1, 0, [0, 0, 0, -1])];
    sampleEntity(opposite, 0, 50, output); assert.equal(output[6], 1);
    assert.equal(output[16], 5);
});
test('empty histories hide with valid identity rotations; stalls hold and generations never blend', () => {
    const output = new Float32Array(MAX_ENTITIES * 8);
    sampleEntity([], 0, 0, output); assert.equal(output[7], 0); assert.equal(output[6], 1);
    const history = [record(0, 0, 1, 2, [0, 0, 0, 1], 0), record(100, 0, 2, 8, [0, 0, 0, 1])];
    sampleEntity([...history], 0, 50, output); assert.equal(output[0], 2); assert.equal(output[7], 0);
    sampleEntity([...history], 0, 1000, output); assert.equal(output[0], 8); assert.equal(output[7], 1);
});

test('fixed history survives repeated wraparound, scratch reuse, clears and generation changes', () => {
    const history = new SnapshotHistory(4);
    const scratch = new Float64Array(SNAPSHOT_FLOATS);
    const output = new Float32Array(MAX_ENTITIES * 8);
    assert.throws(() => new SnapshotHistory(1), /capacity/);
    for (let i = 0; i < 100000; i++) {
        scratch[0] = i * 10;
        scratch.set([1, i, 0, 0, 0, 0, 0, 1, 1, 1], entityOffset(2));
        history.append(scratch, 2);
        scratch.fill(-100); // history owns its contents, never the scratch/shared view
        if (i > 0) {
            history.sample(2, i * 10 - 5, output);
            assert.equal(output[16], i - 0.5);
        }
        assert.ok(history.length <= 4);
    }
    assert.equal(history.latestTimestamp, 999990);
    history.sample(2, Infinity, output); assert.equal(output[16], 99999);
    history.clear(); history.sample(2, 0, output);
    assert.equal(output[23], 0); assert.equal(output[22], 1);
    const a = record(0, 2, 1, 2, [0, 0, 0, 1], 0);
    const b = record(100, 2, 2, 8, [0, 0, 0, 1]);
    history.append(a, 2); history.append(b, 2);
    history.sample(2, 50, output); assert.equal(output[16], 2); assert.equal(output[23], 0);
    history.sample(2, 1000, output); assert.equal(output[16], 8);
});
test('bounded history overwrites oldest records and matches array interpolation', () => {
    const ring = new SnapshotHistory(4);
    const records = [];
    const actual = new Float32Array(MAX_ENTITIES * 8), expected = new Float32Array(MAX_ENTITIES * 8);
    for (let i = 0; i < 20; i++) {
        const snapshot = record(i * 100, 0, 1, i, [0, Math.sin(i / 10), 0, Math.cos(i / 10)], i % 2);
        records.push(snapshot); if (records.length > 4) records.shift();
        ring.append(snapshot, 0);
    }
    for (const target of [0, 1650, 1750, 1850, 2000]) {
        sampleEntity([...records], 0, target, expected);
        ring.sample(0, target, actual);
        assert.deepEqual(actual, expected);
    }
});
