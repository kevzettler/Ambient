// Test-only workload. It must never be invoked by normal gameplay or steady-state publication.
export const PRESSURE_OBJECTS_PER_BURST = 8192;
export const PRESSURE_RETAINED_BATCHES = 4;
export const PRESSURE_LONG_RETAINED_BATCHES = 64;
export const PRESSURE_INTERVAL_MS = 16;
export const PRESSURE_MAX_MS = 15000;
type PressureObject = { serial: number; payload: number[] };
export class AllocationPressure {
    active = false;
    bursts = 0;
    objects = 0;
    checksum = 0;
    peakRetainedObjects = 0;
    startedAt = 0;
    endedAt = 0;
    private deadline = 0;
    private retained: (PressureObject[] | undefined)[];
    constructor(readonly retainedBatches = PRESSURE_RETAINED_BATCHES) {
        if (retainedBatches !== PRESSURE_RETAINED_BATCHES && retainedBatches !== PRESSURE_LONG_RETAINED_BATCHES)
            throw new Error("Invalid retention preset");
        this.retained = new Array(retainedBatches);
    }
    start(now: number, durationMs: number): void {
        if (this.active) throw new Error("Allocation pressure is already running");
        if (!Number.isFinite(now) || !Number.isFinite(durationMs) || durationMs <= 0 || durationMs > PRESSURE_MAX_MS)
            throw new Error("Invalid allocation pressure duration");
        this.retained.fill(undefined); this.bursts = 0; this.objects = 0; this.checksum = 0; this.peakRetainedObjects = 0;
        this.startedAt = now; this.endedAt = now; this.deadline = now + durationMs; this.active = true;
    }
    step(now: number): boolean {
        if (!this.active) return false;
        if (now >= this.deadline) { this.stop(now); return false; }
        const batch = new Array<PressureObject>(PRESSURE_OBJECTS_PER_BURST);
        for (let i = 0; i < batch.length; i++) {
            const serial = this.objects + i;
            batch[i] = { serial, payload: [serial, i, this.bursts, serial * 0.5] };
        }
        this.retained[this.bursts % this.retainedBatches] = batch;
        this.checksum += batch[batch.length - 1].payload[0];
        this.bursts++; this.objects += batch.length;
        this.peakRetainedObjects = Math.max(this.peakRetainedObjects, this.retainedObjects);
        return true;
    }
    stop(now: number): void {
        if (this.active) this.endedAt = now;
        this.active = false; this.retained.fill(undefined);
    }
    get retainedObjects(): number { return this.active ? Math.min(this.bursts, this.retainedBatches) * PRESSURE_OBJECTS_PER_BURST : 0; }
}
export class PressureRunner {
    private workload = new AllocationPressure();
    private timer: ReturnType<typeof setInterval> | undefined;
    private id = 0;
    private maxBurstMs = 0;
    private mark = "";
    constructor(private send: (message: unknown) => void, private realm = "worker") {}
    start(id: number, durationMs: number, retainedBatches = PRESSURE_RETAINED_BATCHES): void {
        if (this.workload.active) throw new Error("Allocation pressure is already running");
        const workload = new AllocationPressure(retainedBatches);
        workload.start(performance.now(), durationMs); this.workload = workload;
        this.mark = `ambient-pressure:${this.realm}:${id}:${retainedBatches}-batches`;
        performance.mark(`${this.mark}:start`);
        this.id = id; this.maxBurstMs = 0;
        this.timer = setInterval(() => {
            const start = performance.now();
            if (!this.workload.step(start)) { this.finish("completed"); return; }
            this.maxBurstMs = Math.max(this.maxBurstMs, performance.now() - start);
        }, PRESSURE_INTERVAL_MS);
        this.send({ type: "pressure-started", id });
    }
    stop(): void {
        if (!this.workload.active) return;
        this.workload.stop(performance.now()); this.finish("cancelled");
    }
    private finish(reason: string): void {
        clearInterval(this.timer); this.timer = undefined;
        performance.mark(`${this.mark}:end`);
        performance.measure(this.mark, `${this.mark}:start`, `${this.mark}:end`);
        performance.clearMarks(`${this.mark}:start`); performance.clearMarks(`${this.mark}:end`); performance.clearMeasures(this.mark);
        this.send({ type: "pressure-ended", id: this.id, reason, bursts: this.workload.bursts, objects: this.workload.objects,
            retainedBatches: this.workload.retainedBatches, peakRetainedObjects: this.workload.peakRetainedObjects,
            elapsedMs: this.workload.endedAt - this.workload.startedAt, maxBurstMs: this.maxBurstMs, checksum: this.workload.checksum });
    }
}
