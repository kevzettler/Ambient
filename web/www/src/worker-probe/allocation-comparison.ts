import { PRESSURE_MAX_MS, PRESSURE_RETAINED_BATCHES, PRESSURE_LONG_RETAINED_BATCHES } from "./allocation-pressure";
import type { decodeTelemetry } from "./telemetry";
type Stats = ReturnType<typeof decodeTelemetry>;
export type ComparisonTarget = "baseline" | "producer" | "render";
export interface ComparisonResult {
    target: ComparisonTarget; stats: Stats; context?: string;
    /** Optional page-specific evidence, captured with the frozen result. */
    diagnostics?: unknown;
    pressure?: { bursts: number; objects: number; elapsedMs: number; maxBurstMs: number; retainedBatches: number; peakRetainedObjects: number };
}
interface Driver {
    send: (actor: "producer" | "render", message: unknown) => void;
    capture: () => Stats;
    captureDiagnostics?: (stats: Stats) => unknown;
    update: (status: string) => void;
    schedule?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
    unschedule?: (timer: ReturnType<typeof setTimeout>) => void;
    now?: () => number;
    context?: () => string;
    retainedBatches?: () => number;
}
export class AllocationComparison {
    running = false;
    readonly results: ComparisonResult[] = [];
    private cooldownUntil = 0;
    private now: () => number;
    get coolingDown(): boolean { return this.now() < this.cooldownUntil; }
    private id = 0;
    private target: ComparisonTarget = "baseline";
    private phase = "idle";
    private timer: ReturnType<typeof setTimeout> | undefined;
    private guard: ReturnType<typeof setTimeout> | undefined;
    private initial: Stats | undefined;
    private pressure: ComparisonResult["pressure"];
    private pressureFinished = false;
    private context: string | undefined;
    private retainedBatches = PRESSURE_RETAINED_BATCHES;
    private schedule: NonNullable<Driver["schedule"]>;
    private unschedule: NonNullable<Driver["unschedule"]>;
    constructor(private driver: Driver) {
        this.schedule = driver.schedule ?? ((callback, ms) => setTimeout(callback, ms));
        this.unschedule = driver.unschedule ?? (timer => clearTimeout(timer));
        this.now = driver.now ?? (() => performance.now());
    }
    start(target: ComparisonTarget, initial: Stats): void {
        if (this.running) throw new Error("Comparison sample is already running");
        if (this.coolingDown) throw new Error("Allow five seconds of recovery before another sample");
        if (!initial.modelsReady || initial.activeCount < 1 || initial.age === null || initial.age >= 1000) throw new Error("Wait for a ready scene before sampling");
        this.retainedBatches = this.driver.retainedBatches?.() ?? PRESSURE_RETAINED_BATCHES;
        if (this.retainedBatches !== PRESSURE_RETAINED_BATCHES && this.retainedBatches !== PRESSURE_LONG_RETAINED_BATCHES) throw new Error("Invalid retention preset");
        this.context = this.driver.context?.();
        this.running = true; this.id++; this.target = target; this.initial = initial;
        this.pressure = undefined; this.pressureFinished = false;
        this.guard = this.schedule(() => this.cancel("Sample timed out; no result retained"), PRESSURE_MAX_MS + 10000);
        this.driver.update(`Starting ${target} sample (up to 15 seconds)…`);
        if (target === "baseline") this.begin();
        else { this.phase = "pressure-starting"; this.driver.send(target, { type: "pressure-start", id: this.id, durationMs: PRESSURE_MAX_MS, retainedBatches: this.retainedBatches }); }
    }
    receive(actor: "producer" | "render", data: { type: string; id?: number; reason?: string; bursts?: number; objects?: number; elapsedMs?: number; maxBurstMs?: number; retainedBatches?: number; peakRetainedObjects?: number }): void {
        if (!this.running || data.id !== this.id) return;
        if (data.type === "pressure-started" && actor === this.target && this.phase === "pressure-starting") this.begin();
        else if (data.type === "measurement-begun" && actor === "render" && this.phase === "beginning") {
            this.phase = "measuring"; this.driver.update(`Measuring ${this.target} sample…`);
            if (this.target === "baseline") this.timer = this.schedule(() => this.finish(), PRESSURE_MAX_MS);
            else if (this.pressureFinished) this.finish();
        } else if (data.type === "pressure-ended" && actor === this.target) {
            if (data.reason !== "completed") { this.cancel("Pressure cancelled; no result retained"); return; }
            if (data.retainedBatches !== this.retainedBatches) { this.cancel("Pressure settings mismatch; sample discarded"); return; }
            this.pressure = { retainedBatches: data.retainedBatches, peakRetainedObjects: data.peakRetainedObjects!, bursts: data.bursts!, objects: data.objects!, elapsedMs: data.elapsedMs!, maxBurstMs: data.maxBurstMs! };
            this.pressureFinished = true;
            if (this.phase === "measuring") this.finish();
        } else if (data.type === "measurement-ended" && actor === "render" && this.phase === "finishing") {
            const stats = this.driver.capture();
            if (stats.lifecycleRevision !== this.initial!.lifecycleRevision || stats.activeCount !== this.initial!.activeCount || !stats.modelsReady || stats.frames === 0 || stats.age === null || stats.age >= 1000) {
                this.cancel("Scene changed or no successful frames; no result retained"); return;
            }
            if (Math.abs(stats.seconds - PRESSURE_MAX_MS / 1000) > 0.5 || this.driver.context?.() !== this.context) {
                this.cancel("Sample duration or canvas/settings changed; sample discarded"); return;
            }
            if (stats.intervalCount < stats.frames + stats.skipped - 1
                || stats.execution.count < stats.frames + stats.skipped - 1 || stats.callbackCpu.count < stats.frames + stats.skipped) {
                this.cancel("Interval history capacity exceeded; sample discarded"); return;
            }
            this.results.push({ target: this.target, stats, pressure: this.pressure, context: this.context, diagnostics: this.driver.captureDiagnostics?.(stats) });
            this.cleanup(); this.driver.update(`${this.target} sample complete. Allow recovery before starting another sample.`);
        }
    }
    cancel(reason: string): void {
        if (!this.running) return;
        this.cleanup(); this.driver.update(reason);
    }
    private begin(): void { this.phase = "beginning"; this.driver.send("render", { type: "measurement-begin", id: this.id }); }
    private finish(): void { this.phase = "finishing"; this.driver.send("render", { type: "measurement-end", id: this.id }); }
    private cleanup(): void {
        this.running = false; this.phase = "idle"; this.cooldownUntil = this.now() + 5000;
        if (this.timer !== undefined) this.unschedule(this.timer);
        if (this.guard !== undefined) this.unschedule(this.guard);
        this.timer = this.guard = undefined;
        this.driver.send("producer", { type: "pressure-stop" }); this.driver.send("render", { type: "pressure-stop" });
        this.driver.send("render", { type: "measurement-resume" });
    }
}
