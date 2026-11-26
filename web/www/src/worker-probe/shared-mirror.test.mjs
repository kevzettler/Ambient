import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { SharedMirrorSource, SOURCE_HEADER, SOURCE_FLOATS, SOURCE_ROOTS, SOURCE_CAMERA_SLOT } = await import(await moduleURL(new URL('./shared-mirror.ts', import.meta.url)));
const { entityOffset } = await import(await moduleURL(new URL('./protocol.ts', import.meta.url)));
const { TripleBuffer, createBuffers } = await import(await moduleURL(new URL('./triple-buffer.ts', import.meta.url)));
const descriptor = entityId => ({ entityId, primitive: 'cube', scale: [1, 1, 1], color: [1, 1, 1, 1] });
function pose(packet, slot, x) { packet.set([1, x, 2, 3, 0, 0, 0, 1, 1, 1], SOURCE_HEADER + slot * 10); }
function input(revision) {
    const packet = new Float64Array(SOURCE_FLOATS);
    packet.set([1000, 1, revision, 0, 2, 1, 10, 9, 1.2, 0.1]);
    return packet;
}
test('shared capture survives descriptor/frame reordering without interpreting the wrong identities', () => {
    const messages = [], mirror = new SharedMirrorSource(message => messages.push(message));
    const snapshot = input(2); pose(snapshot, 0, 100); pose(snapshot, 1, 200); pose(snapshot, SOURCE_CAMERA_SLOT, 300);
    assert.equal(mirror.packet(snapshot, 1, true), undefined);
    mirror.acceptDescriptors({ revision: 1, entities: [descriptor('a'), descriptor('b')] });
    assert.equal(mirror.packet(snapshot, 1, true), undefined);
    mirror.acceptDescriptors({ revision: 2, entities: [descriptor('b'), descriptor('a')] });
    assert.equal(messages.length, 2); // reordering source rows does not recreate renderer resources
    const packet = mirror.packet(snapshot, 1, true);
    assert.equal(packet[entityOffset(0) + 1], 200);
    assert.equal(packet[entityOffset(1) + 1], 100);
    assert.equal(packet[entityOffset(SOURCE_CAMERA_SLOT) + 1], 300);
    assert.equal(packet[0], 1000); assert.equal(packet[2], 2);
    assert.equal(mirror.packet(snapshot, 2, false), packet); // output storage reused
    assert.equal(packet[entityOffset(0) + 8], 0);
    assert.equal(packet[entityOffset(SOURCE_CAMERA_SLOT) + 8], 1);
    mirror.acceptDescriptors({ revision: 1, entities: [] }); // delayed obsolete descriptor
    assert.equal(mirror.descriptorRevision, 2);
    snapshot[2] = 1; assert.equal(mirror.packet(snapshot, 3, true), undefined);
});
test('removed/replaced resources clear stale poses and advance generations', () => {
    const messages = [], mirror = new SharedMirrorSource(message => messages.push(message));
    const snapshot = input(1); pose(snapshot, 0, 100);
    mirror.acceptDescriptors({ revision: 1, entities: [descriptor('a')] });
    const output = mirror.packet(snapshot, 1, true);
    mirror.acceptDescriptors({ revision: 2, entities: [descriptor('replacement')] });
    snapshot[2] = 2;
    mirror.packet(snapshot, 2, true);
    assert.deepEqual(messages.map(message => message.type), ['spawn', 'despawn', 'spawn']);
    assert.equal(output[entityOffset(0)], 2);
    mirror.acceptDescriptors({ revision: 3, entities: [] }); snapshot[2] = 3;
    mirror.packet(snapshot, 3, true);
    assert.ok(output.slice(3).every(value => value === 0));
    assert.throws(() => mirror.acceptDescriptors({ revision: 4, entities: Array.from({ length: SOURCE_ROOTS + 1 }, () => descriptor('x')) }), /descriptors/);
});
test('source-sized atomic publication delivers numeric state without frame messages', () => {
    const buffers = createBuffers(SOURCE_FLOATS), writer = new TripleBuffer(buffers, SOURCE_FLOATS), reader = new TripleBuffer(buffers, SOURCE_FLOATS);
    const snapshot = input(1), destination = new Float64Array(SOURCE_FLOATS);
    for (let i = 1; i <= 10000; i++) { snapshot[1] = i; pose(snapshot, 0, i); writer.publish(snapshot); }
    assert.equal(reader.readLatestInto(destination), true);
    assert.equal(destination[1], 10000); assert.equal(destination[SOURCE_HEADER + 1], 10000);
    assert.equal(reader.readLatestInto(destination), false);
});

test('full source capacity keeps the final root distinct from camera and rejects duplicate identities', () => {
    const mirror = new SharedMirrorSource(() => {});
    mirror.acceptDescriptors({ revision: 1, entities: Array.from({ length: SOURCE_ROOTS }, (_, i) => descriptor(`id-${i}`)) });
    const packet = input(1); pose(packet, SOURCE_ROOTS - 1, 254); pose(packet, SOURCE_CAMERA_SLOT, 999);
    const output = mirror.packet(packet, 1, true);
    assert.equal(output[entityOffset(SOURCE_ROOTS - 1) + 1], 254);
    assert.equal(output[entityOffset(SOURCE_CAMERA_SLOT) + 1], 999);
    assert.equal(mirror.lifecycle.revision, SOURCE_ROOTS);
    assert.throws(() => mirror.acceptDescriptors({ revision: 2, entities: [descriptor('same'), descriptor('same')] }), /duplicate/);
});
