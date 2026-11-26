import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { FrameIntervals, TELEMETRY_FLOATS, TELEMETRY_INTERVAL_COUNT, TELEMETRY_INTERVAL_START, decodeTelemetry, summarizeFrameBudget, TARGET_FRAME_MS, TELEMETRY_EXECUTION_COUNT, TELEMETRY_EXECUTION_START, TELEMETRY_CPU_COUNT, TELEMETRY_CPU_START, TELEMETRY_GPU_START } = await import(await moduleURL(new URL('./telemetry.ts', import.meta.url)));
const { createBuffers, TripleBuffer } = await import(await moduleURL(new URL('./triple-buffer.ts', import.meta.url)));
test('fixed interval history wraps and resets without retaining discarded measurements', () => {
    const ring = new FrameIntervals(3), packet = new Float64Array(TELEMETRY_FLOATS);
    for (let i = 0; i < 100000; i++) ring.append(i);
    assert.equal(ring.writeTo(packet, TELEMETRY_INTERVAL_START), 3);
    assert.deepEqual([...packet.slice(TELEMETRY_INTERVAL_START, TELEMETRY_INTERVAL_START + 3)], [99997, 99998, 99999]);
    ring.clear(); assert.equal(ring.writeTo(packet, TELEMETRY_INTERVAL_START), 0);
    ring.append(16.7); assert.equal(ring.writeTo(packet, TELEMETRY_INTERVAL_START), 1);
    assert.equal(packet[TELEMETRY_INTERVAL_START], 16.7);
    assert.throws(() => new FrameIntervals(0), /capacity/);
});
test('shared telemetry keeps generations, CPU phases and timing samples coherent', () => {
    const buffers = createBuffers(TELEMETRY_FLOATS), writer = new TripleBuffer(buffers, TELEMETRY_FLOATS), reader = new TripleBuffer(buffers, TELEMETRY_FLOATS);
    const packet = new Float64Array(TELEMETRY_FLOATS), received = new Float64Array(TELEMETRY_FLOATS);
    packet.set([100, 30, 2, 50, 4, 0, 12, 3, 28, 10, 100, 1, 1000, 100]);
    packet.set([1, 2, 3, 4, 5, 6], 14); packet[20] = 21; packet[22] = 1;
    const ring = new FrameIntervals();
    for (const value of [16, 16, 16, 16, 48]) ring.append(value);
    packet[TELEMETRY_INTERVAL_COUNT] = ring.writeTo(packet, TELEMETRY_INTERVAL_START);
    writer.publish(packet); packet.fill(999);
    assert.equal(reader.readLatestInto(received), true);
    const stats = decodeTelemetry(received, 1250);
    assert.equal(stats.frames, 100); assert.equal(stats.age, 350); assert.equal(stats.modelsReady, true);
    assert.deepEqual(stats.entities, ['0:g21', '2:g1']);
    assert.deepEqual(stats.cpuProfile, [100, [1, 2, 3, 4, 5, 6]]);
    assert.equal(stats.p50, 16); assert.equal(stats.p95, 48); assert.equal(stats.max, 48); assert.equal(stats.late, 1);
    assert.equal(reader.readLatestInto(received), false);
});
test('delayed page polls cannot refresh stale heartbeat readiness; empty/raw telemetry is explicit', () => {
    const packet = new Float64Array(TELEMETRY_FLOATS);
    packet[8] = -1; packet[10] = -1; packet[12] = 1000;
    const empty = decodeTelemetry(packet, 1000);
    assert.equal(empty.age, null); assert.equal(empty.worldEntities, null); assert.equal(empty.cpuProfile, null); assert.equal(empty.p99, 0);
    packet[8] = 28; packet[10] = 100; packet[11] = 1;
    assert.equal(decodeTelemetry(packet, 4000).age, 3100);
    packet[TELEMETRY_INTERVAL_COUNT] = 3601;
    assert.throws(() => decodeTelemetry(packet, 4000), /interval count/);
});

test('60 Hz diagnostics expose budget overruns even when legacy late count is zero', () => {
    const packet = new Float64Array(TELEMETRY_FLOATS);
    packet.set([16, 17.68, 16, 17.69], TELEMETRY_INTERVAL_START); packet[TELEMETRY_INTERVAL_COUNT] = 4;
    const stats = decodeTelemetry(packet, 0);
    assert.equal(stats.late, 0); assert.equal(stats.budget.overBudget, 2);
    assert.equal(stats.budget.overBudgetPlus1, 2); assert.equal(stats.budget.overBudgetPercent, 50);
    assert.equal(stats.budget.longestOverBudgetRun, 1);
    assert.deepEqual(stats.budget.buckets, [2, 0, 2, 0]);
});
test('budget boundaries, chronological runs, refresh rates and empty history remain explicit', () => {
    const b = TARGET_FRAME_MS;
    const result = summarizeFrameBudget([b, b + 1, b * 2, b * 2 + 1, 8.33]);
    assert.deepEqual(result.buckets, [2, 1, 1, 1]);
    assert.equal(result.longestOverBudgetRun, 3); assert.equal(result.overTwoBudgets, 1);
    assert.ok(Math.abs(summarizeFrameBudget([b, b]).callbackHz - 60) < 1e-10);
    assert.equal(summarizeFrameBudget([1000 / 120]).overBudget, 0);
    assert.equal(summarizeFrameBudget([1000 / 30]).overBudget, 1);
    assert.equal(summarizeFrameBudget([]).callbackHz, null);
    assert.equal(summarizeFrameBudget([]).overBudgetPercent, null);
});

test('scheduled timestamps, execution arrivals and CPU scopes stay independent and chronological', () => {
    const packet = new Float64Array(TELEMETRY_FLOATS);
    packet[TELEMETRY_INTERVAL_COUNT] = 2; packet.set([16, 17], TELEMETRY_INTERVAL_START);
    packet[TELEMETRY_EXECUTION_COUNT] = 2; packet.set([21, 12], TELEMETRY_EXECUTION_START);
    packet[TELEMETRY_CPU_COUNT] = 3; packet.set([2, 18, 4], TELEMETRY_CPU_START);
    const stats = decodeTelemetry(packet, 0);
    assert.deepEqual(stats.intervalsMs, [16, 17]); assert.deepEqual(stats.execution.samplesMs, [21, 12]);
    assert.equal(stats.max, 17); assert.equal(stats.execution.max, 21);
    assert.equal(stats.callbackCpu.max, 18); assert.equal(stats.callbackCpu.budget.overBudget, 1);
    assert.equal(stats.execution.count, 2); assert.equal(stats.callbackCpu.count, 3);
    packet[TELEMETRY_CPU_COUNT] = 3601; assert.throws(() => decodeTelemetry(packet, 0), /series count/);
});

test('generation telemetry at the last render slot does not overwrite interval counts', () => {
    const packet = new Float64Array(TELEMETRY_FLOATS);
    packet[20 + 255] = 9; packet[TELEMETRY_INTERVAL_COUNT] = 1; packet[TELEMETRY_INTERVAL_START] = 16;
    const stats = decodeTelemetry(packet, 0);
    assert.ok(stats.entities.includes('255:g9')); assert.equal(stats.intervalCount, 1); assert.equal(stats.p99, 16);
});

test('optional GPU telemetry preserves sparse sample scope, pending work and partial coverage', () => {
    const packet = new Float64Array(TELEMETRY_FLOATS), start = TELEMETRY_GPU_START;
    packet.set([1, 1, 1, 6, 6, 12, 12, 0, 0, 3, 1, 1], start);
    packet.set([1000, 1012, 6, 4, 12, 2, 1], start + 12);
    const stats = decodeTelemetry(packet, 0);
    assert.equal(stats.gpu.requested, true); assert.equal(stats.gpu.supported, true);
    assert.equal(stats.gpu.pendingReadbacks, 1); assert.equal(stats.gpu.rawSamples.length, 1);
    assert.equal(stats.gpu.rawSamples[0].encoderSpanMs, 6); assert.equal(stats.gpu.rawSamples[0].partialCoverage, true);
});
