import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { populateFixture } = await import(await moduleURL(new URL('./fixture-population.ts', import.meta.url)));
test('population control preserves existing model identities, fills holes and retires excess roots', () => {
    const entities = new Map([[0, 'cube'], [3, 'fighter'], [250, 'old']]);
    const spawn = slot => entities.set(slot, 'new cube'), despawn = slot => entities.delete(slot);
    populateFixture(256, 256, slot => entities.has(slot), spawn, despawn);
    assert.equal(entities.size, 256); assert.equal(entities.get(3), 'fighter'); assert.equal(entities.get(250), 'old');
    populateFixture(16, 256, slot => entities.has(slot), spawn, despawn);
    assert.equal(entities.size, 16); assert.equal(entities.get(3), 'fighter'); assert.equal(entities.has(250), false);
    populateFixture(0, 256, slot => entities.has(slot), spawn, despawn); assert.equal(entities.size, 0);
});
test('invalid populations fail before issuing lifecycle mutations', () => {
    for (const count of [-1, 257, 1.5, NaN]) assert.throws(() => populateFixture(count, 256, () => true,
        () => assert.fail('spawned'), () => assert.fail('despawned')), /population/);
});
