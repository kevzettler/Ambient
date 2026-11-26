import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { LifecycleState } = await import(await moduleURL(new URL('./lifecycle.ts', import.meta.url)));
const { MAX_ENTITIES, SNAPSHOT_FLOATS, entityOffset } = await import(await moduleURL(new URL('./protocol.ts', import.meta.url)));
const spawn = (revision, generation, slot = 0, entityId = `entity-${slot}-${generation}`) => ({ type: 'spawn', revision, slot, generation, entityId, primitive: 'cube', scale: [0.8, 0.8, 0.8], color: [0.2, 0.8, 1, 1] });
const despawn = (revision, generation, slot = 0, entityId = `entity-${slot}-${generation}`) => ({ type: 'despawn', revision, slot, generation, entityId });
function snapshot(revision, entities) {
    const state = new Float64Array(SNAPSHOT_FLOATS); state[2] = revision;
    for (const [slot, generation] of entities) { const i = entityOffset(slot); state[i] = generation; state[i + 9] = 1; }
    return state;
}
test('independent slots survive other-slot churn; removed/reused slots reject stale batches', () => {
    const state = new LifecycleState();
    assert.equal(state.matches(snapshot(1, [[0, 1]]), 0), false);
    state.apply(spawn(1, 1)); state.apply(spawn(2, 1, 1));
    const batch = snapshot(2, [[0, 1], [1, 1]]);
    assert.equal(state.matches(batch, 0), true); assert.equal(state.matches(batch, 1), true);
    state.apply(despawn(3, 1));
    assert.equal(state.matches(batch, 0), false); assert.equal(state.matches(batch, 1), true);
    state.apply(spawn(4, 2));
    assert.equal(state.matches(batch, 0), false); assert.equal(state.matches(batch, 1), true);
    assert.equal(state.matches(snapshot(4, [[0, 2]]), 0), true);
    assert.equal(state.matches(snapshot(5, [[0, 2]]), 0), false);
    assert.equal(state.activeCount, 2);
});
test('duplicates are harmless; gaps, wrong identities, out-of-capacity slots, and invalid model descriptors fail', () => {
    const state = new LifecycleState(); state.apply(spawn(1, 1));
    assert.equal(state.apply(spawn(1, 1)), false);
    assert.throws(() => state.apply(despawn(3, 1)), /revision gap/);
    assert.throws(() => state.apply(despawn(2, 1, 0, 'wrong')), /identity/);
    assert.throws(() => state.apply(spawn(2, 1, MAX_ENTITIES)), /slot/);
    assert.throws(() => state.apply({ ...spawn(2, 1, 1), primitive: 'model' }), /URL/);
    assert.equal(state.revision, 1);
    state.apply(despawn(2, 1));
    assert.throws(() => state.apply(spawn(3, 1)), /generation/);
});
test('queued MessagePort startup and 20 replacements preserve unrelated identities and ordered acknowledgements', { timeout: 5000 }, async () => {
    const { port1: producer, port2: renderer } = new MessageChannel();
    const state = new LifecycleState();
    const messages = [spawn(1, 1), spawn(2, 1, 1)];
    for (let generation = 1; generation <= 20; generation++) {
        messages.push(despawn(generation * 2 + 1, generation), spawn(generation * 2 + 2, generation + 1));
    }
    try {
        for (const message of messages) producer.postMessage(message);
        let acknowledged = 0;
        await new Promise((resolve, reject) => {
            producer.on('message', ack => {
                try { assert.equal(ack.revision, ++acknowledged); if (acknowledged === messages.length) resolve(); }
                catch (error) { reject(error); }
            });
            renderer.on('message', message => {
                try { state.apply(message); renderer.postMessage({ revision: state.revision }); }
                catch (error) { reject(error); }
            });
        });
        assert.equal(state.revision, 42); assert.equal(state.entities.get(0).generation, 21);
        assert.equal(state.entities.get(1).generation, 1); assert.equal(state.activeCount, 2);
        assert.equal(state.matches(snapshot(42, [[0, 21], [1, 1]]), 0), true);
    } finally { producer.close(); renderer.close(); }
});

test('last fixed-capacity slot survives replacement and cannot overlap telemetry header storage', () => {
    const state = new LifecycleState(); const slot = MAX_ENTITIES - 1;
    state.apply(spawn(1, 1, slot)); const old = snapshot(1, [[slot, 1]]);
    assert.equal(state.matches(old, slot), true);
    state.apply(despawn(2, 1, slot)); state.apply(spawn(3, 2, slot));
    assert.equal(state.matches(old, slot), false);
    assert.equal(state.matches(snapshot(3, [[slot, 2]]), slot), true);
});
