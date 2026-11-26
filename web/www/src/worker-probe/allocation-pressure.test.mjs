import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { AllocationPressure, PressureRunner, PRESSURE_OBJECTS_PER_BURST, PRESSURE_RETAINED_BATCHES, PRESSURE_LONG_RETAINED_BATCHES, PRESSURE_MAX_MS } = await import(await moduleURL(new URL('./allocation-pressure.ts', import.meta.url)));
test('allocation pressure retains bounded escaping objects and releases them at its deadline', () => {
    const pressure = new AllocationPressure();
    pressure.start(1000, 100);
    for (let i = 0; i < 10; i++) assert.equal(pressure.step(1000 + i), true);
    assert.equal(pressure.objects, 10 * PRESSURE_OBJECTS_PER_BURST);
    assert.equal(pressure.retainedObjects, PRESSURE_RETAINED_BATCHES * PRESSURE_OBJECTS_PER_BURST);
    assert.ok(pressure.checksum > 0);
    assert.equal(pressure.step(1100), false);
    assert.equal(pressure.active, false); assert.equal(pressure.retainedObjects, 0);
    assert.equal(pressure.endedAt, 1100); assert.equal(pressure.step(1200), false);
});
test('invalid or overlapping pressure is rejected and cancellation permits a clean restart', () => {
    const pressure = new AllocationPressure();
    for (const duration of [0, -1, Infinity, NaN, PRESSURE_MAX_MS + 1]) assert.throws(() => pressure.start(0, duration), /duration/);
    pressure.start(0, PRESSURE_MAX_MS); pressure.step(1);
    assert.throws(() => pressure.start(1, 100), /already running/);
    pressure.stop(10); assert.equal(pressure.retainedObjects, 0); assert.equal(pressure.endedAt, 10);
    pressure.start(20, 100); assert.equal(pressure.objects, 0); assert.equal(pressure.bursts, 0);
    assert.equal(pressure.step(120), false); assert.equal(pressure.objects, 0);
});

test('pressure runner cancels timers and retained data even during a start callback', async () => {
    const messages = [];
    let runner;
    runner = new PressureRunner(message => {
        messages.push(message);
        if (message.type === 'pressure-started') runner.stop();
    });
    runner.start(7, 100);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(messages.map(message => message.type), ['pressure-started', 'pressure-ended']);
    assert.equal(messages[1].reason, 'cancelled'); assert.equal(messages[1].objects, 0);
});

test('longer-lived preset is capped and records the actual retained peak after release', () => {
    const pressure = new AllocationPressure(PRESSURE_LONG_RETAINED_BATCHES);
    pressure.start(0, PRESSURE_MAX_MS);
    for (let i = 0; i < 65; i++) pressure.step(i * 16);
    assert.equal(pressure.retainedObjects, 524288);
    assert.equal(pressure.peakRetainedObjects, 524288);
    assert.equal(pressure.objects, 65 * PRESSURE_OBJECTS_PER_BURST);
    pressure.stop(2000);
    assert.equal(pressure.retainedObjects, 0); assert.equal(pressure.peakRetainedObjects, 524288);
    for (const size of [0, 8, 65, Infinity, NaN]) assert.throws(() => new AllocationPressure(size), /preset/);
});
test('pressure reports the selected retention and clears trace markers after cancellation', () => {
    const messages = [];
    let runner;
    runner = new PressureRunner(message => { messages.push(message); if (message.type === 'pressure-started') runner.stop(); }, 'producer');
    runner.start(9, 100, 64);
    assert.equal(messages[1].retainedBatches, 64); assert.equal(messages[1].peakRetainedObjects, 0);
    assert.equal(performance.getEntriesByName('ambient-pressure:producer:9:64-batches').length, 0);
    assert.equal(performance.getEntriesByName('ambient-pressure:producer:9:64-batches:start').length, 0);
});
