import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { PoseReplay } = await import(await moduleURL(new URL('./pose-replay.ts', import.meta.url)));
const { SNAPSHOT_FLOATS } = await import(await moduleURL(new URL('./protocol.ts', import.meta.url)));
test('pinned poses remain owned and stable while publication headers advance without new views', () => {
    const replay = new PoseReplay(), packet = new Float64Array(SNAPSHOT_FLOATS);
    packet.set([1000, 10, 3, 1, 42]); replay.request(true); replay.apply(packet, 7, 1.2, .1);
    const storage = replay.storage, poses = replay.poses, checksum = replay.checksum;
    for (let i = 11; i < 10011; i++) {
        packet.fill(9); packet.set([1000+i, i, 3]); assert.equal(replay.apply(packet, 7, 2, .2), true);
        assert.equal(packet[0], 1000+i); assert.equal(packet[1], i); assert.equal(packet[4], 42);
        assert.equal(replay.storage, storage); assert.equal(replay.poses, poses);
    }
    assert.equal(replay.checksum,checksum);
    assert.deepEqual(Array.from(packet.subarray(3)), Array.from(storage.subarray(3)));
    assert.equal(replay.capturedAtEpochMs, 1000); assert.equal(replay.sourceSequence, 10);
    assert.equal(replay.fovy, 1.2); assert.equal(replay.near, .1);
});
test('descriptor or lifecycle changes retire replay before stale poses can be applied', () => {
    for (const changedDescriptor of [false, true]) {
        const r = new PoseReplay(), p = new Float64Array(SNAPSHOT_FLOATS); p.set([1000, 1, 2, 1, 42]);
        r.request(true); r.apply(p, 3, 1, .1); p[4] = 999;
        if (!changedDescriptor) p[2] = 4;
        assert.equal(r.apply(p, changedDescriptor ? 4 : 3, 1, .1), false);
        assert.equal(r.active, false); assert.equal(p[4], 999);
    }
});
test('recapture creates a new replay identity and clear cancels a pending pin', () => {
    const r = new PoseReplay(), p = new Float64Array(SNAPSHOT_FLOATS); p.set([1000,1,2,1,42]);
    r.request(true); r.clear(); r.apply(p, 3, 1, .1); assert.equal(r.active, false);
    r.request(true); r.apply(p,3,1,.1); assert.equal(r.id,1);
    r.request(false); p[4]=999; r.request(true); r.apply(p,3,1,.1); assert.equal(r.id,2); assert.equal(r.storage[4],999);
});
