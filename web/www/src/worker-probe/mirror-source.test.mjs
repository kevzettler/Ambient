import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { MirrorSource, MIRROR_CAMERA_SLOT } = await import(await moduleURL(new URL('./mirror-source.ts', import.meta.url)));
const { entityOffset } = await import(await moduleURL(new URL('./protocol.ts', import.meta.url)));
const { LifecycleState } = await import(await moduleURL(new URL('./lifecycle.ts', import.meta.url)));
const entity = (id, overrides = {}) => ({ entityId: id, primitive: 'model', modelUrl: 'http://localhost/assets/ship/models/main.json', scale: [1, 1, 1], color: [1, 1, 1, 1], position: [10, 20, 30], rotation: [0, 0, 0, 1], visible: true, ...overrides });
const frame = (timestamp, entities, camera = null) => ({ timestamp, entities, camera, omitted: 0 });
test('complete captured states reconcile dropped updates without losing lifecycle or identity', () => {
    const messages = [], mirror = new MirrorSource(message => messages.push(message)), lifecycle = new LifecycleState();
    mirror.accept(frame(1000, [entity('large-exact-id-a')]));
    mirror.accept(frame(1100, [entity('large-exact-id-a', { position: [50, 60, 70] })]));
    assert.equal(messages.length, 1);
    assert.equal(mirror.packet(2, true)[entityOffset(0) + 1], 50);
    mirror.accept(frame(1200, [entity('new-id-b')]));
    assert.deepEqual(messages.map(message => message.type), ['spawn', 'despawn', 'spawn']);
    assert.equal(messages[2].generation, 2);
    for (const message of messages) lifecycle.apply(message);
    assert.equal(lifecycle.matches(mirror.packet(3, true), 0), true);
    mirror.accept(frame(1300, []));
    assert.equal(mirror.packet(4, true)[entityOffset(0) + 9], 0);
});
test('numerical transform noise does not reload assets; real descriptor changes replace them', () => {
    const messages = [], mirror = new MirrorSource(message => messages.push(message));
    mirror.accept(frame(1000, [entity('a')]));
    mirror.accept(frame(1100, [entity('a', { scale: [1.0000001, 1, 1] })]));
    assert.equal(messages.length, 1);
    mirror.accept(frame(1200, [entity('a', { modelUrl: 'http://localhost/assets/new/models/main.json' })]));
    assert.equal(messages.length, 3); assert.equal(messages[2].generation, 2);
});
test('camera shares the geometry timestamp and reserved slot; geometry visibility cannot hide the camera', () => {
    const mirror = new MirrorSource(() => {});
    mirror.accept(frame(1234, Array.from({ length: 20 }, (_, i) => entity(`id-${i}`)), {
        position: [100, 200, 300], rotation: [0, 0, 0, 1], fovy: 1, near: 0.1,
    }));
    const packet = mirror.packet(7, false), camera = entityOffset(MIRROR_CAMERA_SLOT);
    assert.equal(packet[0], 1234); assert.equal(mirror.revision, 20);
    assert.equal(packet[entityOffset(0) + 8], 0);
    assert.deepEqual([...packet.slice(camera + 1, camera + 4)], [100, 200, 300]);
    assert.equal(packet[camera + 8], 1); assert.equal(packet[camera + 9], 1);
});

test('packet storage is reused and absent roots/camera leave no stale state', () => {
    const mirror = new MirrorSource(() => {});
    mirror.accept(frame(1000, [entity('a')], { position: [1, 2, 3], rotation: [0, 0, 0, 1], fovy: 1, near: 0.1 }));
    const packet = mirror.packet(1, true);
    mirror.accept(frame(2000, []));
    assert.equal(mirror.packet(2, true), packet);
    assert.equal(packet[0], 2000); assert.equal(packet[1], 2);
    assert.ok(packet.slice(3).every(value => value === 0));
});
