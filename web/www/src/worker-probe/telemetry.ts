import { GPU_TIMING_FLOATS, GPU_HEADER_FLOATS, GPU_SAMPLE_CAPACITY, GPU_SAMPLE_FIELDS } from "./gpu-timing";
import { MAX_ENTITIES } from "./protocol";
// Render-worker telemetry is numeric shared storage. Sorting/formatting belongs to the page.
export const INTERVAL_CAPACITY = 3600;
export const TELEMETRY_INTERVAL_COUNT = 20 + MAX_ENTITIES;
export const TELEMETRY_INTERVAL_START = TELEMETRY_INTERVAL_COUNT + 1;
export const TELEMETRY_EXECUTION_COUNT = TELEMETRY_INTERVAL_START + INTERVAL_CAPACITY;
export const TELEMETRY_EXECUTION_START = TELEMETRY_EXECUTION_COUNT + 1;
export const TELEMETRY_CPU_COUNT = TELEMETRY_EXECUTION_START + INTERVAL_CAPACITY;
export const TELEMETRY_CPU_START = TELEMETRY_CPU_COUNT + 1;
export const TELEMETRY_GPU_START = TELEMETRY_CPU_START + INTERVAL_CAPACITY;
export const TELEMETRY_FLOATS = TELEMETRY_GPU_START + GPU_TIMING_FLOATS;
export class FrameIntervals {
    private values: Float64Array;
    private head = 0;
    private count = 0;
    constructor(readonly capacity = INTERVAL_CAPACITY) {
        if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Invalid interval capacity");
        this.values = new Float64Array(capacity);
    }
    clear(): void { this.head = 0; this.count = 0; }
    append(value: number): void {
        this.values[(this.head + this.count) % this.capacity] = value;
        if (this.count === this.capacity) this.head = (this.head + 1) % this.capacity;
        else this.count++;
    }
    writeTo(packet: Float64Array, offset: number): number {
        for (let i = 0; i < this.count; i++) packet[offset + i] = this.values[(this.head + i) % this.capacity];
        return this.count;
    }
}
export const TARGET_FRAME_MS = 1000 / 60;
// Callback diagnostics only: crossing a threshold does not prove a missed presentation.
export function summarizeFrameBudget(intervals: readonly number[]) {
    let overBudget = 0, overBudgetPlus1 = 0, overTwoBudgets = 0, longestOverBudgetRun = 0, run = 0, total = 0;
    const buckets = [0, 0, 0, 0]; // <= budget, (budget, budget+1], (budget+1, 2*budget], >2*budget
    for (const value of intervals) {
        total += value;
        if (value > TARGET_FRAME_MS) { overBudget++; run++; longestOverBudgetRun = Math.max(longestOverBudgetRun, run); }
        else run = 0;
        if (value > TARGET_FRAME_MS + 1) overBudgetPlus1++;
        if (value > TARGET_FRAME_MS * 2) overTwoBudgets++;
        buckets[value <= TARGET_FRAME_MS ? 0 : value <= TARGET_FRAME_MS + 1 ? 1 : value <= TARGET_FRAME_MS * 2 ? 2 : 3]++;
    }
    return { targetFrameMs: TARGET_FRAME_MS, overBudget, overBudgetPlus1, overTwoBudgets, longestOverBudgetRun, buckets,
        callbackHz: total > 0 ? intervals.length * 1000 / total : null,
        overBudgetPercent: intervals.length ? overBudget * 100 / intervals.length : null };
}
// Main-page code only: these allocations must never be moved into the render callback.
export function decodeTelemetry(packet: Float64Array, now: number) {
    const count = packet[TELEMETRY_INTERVAL_COUNT];
    if (!Number.isInteger(count) || count < 0 || count > INTERVAL_CAPACITY) throw new Error("Invalid telemetry interval count");
    const chronological = Array.from(packet.subarray(TELEMETRY_INTERVAL_START, TELEMETRY_INTERVAL_START + count));
    const budget = summarizeFrameBudget(chronological);
    const sorted = chronological.slice().sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    const readSeries = (countOffset: number, start: number) => {
        const length = packet[countOffset];
        if (!Number.isInteger(length) || length < 0 || length > INTERVAL_CAPACITY) throw new Error("Invalid telemetry series count");
        const samplesMs = Array.from(packet.subarray(start, start + length));
        const sorted = samplesMs.slice().sort((a, b) => a - b);
        return { count: length, samplesMs, p95: sorted[Math.min(length - 1, Math.floor(length * .95))] ?? 0,
            p99: sorted[Math.min(length - 1, Math.floor(length * .99))] ?? 0, max: sorted[length - 1] ?? 0,
            budget: summarizeFrameBudget(samplesMs) };
    };
    const execution = readSeries(TELEMETRY_EXECUTION_COUNT, TELEMETRY_EXECUTION_START);
    const callbackCpu = readSeries(TELEMETRY_CPU_COUNT, TELEMETRY_CPU_START);
    const cadence = percentile(0.2);
    const gpuOffset = TELEMETRY_GPU_START;
    const gpuCount = packet[gpuOffset + GPU_HEADER_FLOATS];
    if (!Number.isInteger(gpuCount) || gpuCount < 0 || gpuCount > GPU_SAMPLE_CAPACITY) throw new Error("Invalid GPU sample count");
    const gpuSamples = [];
    for (let i = 0; i < gpuCount; i++) {
        const row = gpuOffset + GPU_HEADER_FLOATS + 1 + i * GPU_SAMPLE_FIELDS;
        gpuSamples.push({ encodedAtEpochMs: packet[row], completedAtEpochMs: packet[row + 1], encoderSpanMs: packet[row + 2],
            markerSumMs: packet[row + 3], completionLatencyMs: packet[row + 4], markerPassCount: packet[row + 5], partialCoverage: packet[row + 6] === 1 });
    }
    const gpu = { method: "encoder-compute-markers-v1", requested: packet[gpuOffset] === 1, supported: packet[gpuOffset + 1] === 1,
        samples: packet[gpuOffset + 2], lastEncoderSpanMs: packet[gpuOffset + 3], maxEncoderSpanMs: packet[gpuOffset + 4],
        lastCompletionLatencyMs: packet[gpuOffset + 5], maxCompletionLatencyMs: packet[gpuOffset + 6],
        errors: packet[gpuOffset + 7], busySkips: packet[gpuOffset + 8], epoch: packet[gpuOffset + 9], pendingReadbacks: packet[gpuOffset + 10], rawSamples: gpuSamples };
    const entities: string[] = [];
    for (let slot = 0; slot < MAX_ENTITIES; slot++) if (packet[20 + slot]) entities.push(`${slot}:g${packet[20 + slot]}`);
    return {
        frames: packet[0], renderedSinceReport: packet[1], skipped: packet[2], consumed: packet[3], dropped: packet[4], ignoredSnapshots: packet[5],
        lifecycleRevision: packet[6], activeCount: packet[7], worldEntities: packet[8] < 0 ? null : packet[8], seconds: packet[9],
        // A delayed page poll must not turn an old "ready" report into a fresh heartbeat.
        age: packet[10] < 0 ? null : packet[10] + Math.max(0, now - packet[12]), modelsReady: packet[11] === 1,
        cpuProfile: packet[8] < 0 ? null : [packet[13], Array.from(packet.subarray(14, 20))] as [number, number[]],
        gpu, reportedAtEpochMs: packet[12], execution, callbackCpu, intervalCount: count, intervalsMs: chronological, budget, entities, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: sorted[sorted.length - 1] ?? 0,
        late: sorted.filter(value => cadence > 0 && value > cadence * 1.5).length,
    };
}
