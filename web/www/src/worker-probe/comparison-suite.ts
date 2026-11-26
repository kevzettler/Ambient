import type { ComparisonTarget } from "./allocation-comparison";
export const COMPARISON_ORDER: readonly ComparisonTarget[] = ["baseline", "producer", "render", "render", "producer", "baseline"];
// Page-owned scheduler: pressure and measurement lifetimes remain in AllocationComparison.
export class ComparisonSuite {
    active = false;
    private index = 0;
    private expectedResults = 0;
    private awaiting = false;
    constructor(private driver: {
        resultCount: () => number; running: () => boolean; coolingDown: () => boolean;
        start: (target: ComparisonTarget) => void; cancel: (reason: string) => void;
        status: (message: string) => void;
    }) {}
    start(): void {
        if (this.active || this.driver.running()) throw new Error("Comparison already running");
        this.index = 0; this.awaiting = false; this.expectedResults = this.driver.resultCount(); this.active = true;
    }
    tick(ready: boolean): void {
        if (!this.active) return;
        if (this.awaiting) {
            if (this.driver.running()) return;
            if (this.driver.resultCount() !== this.expectedResults + 1) { this.cancel("Suite stopped: sample discarded"); return; }
            this.expectedResults++; this.index++; this.awaiting = false;
            if (this.index === COMPARISON_ORDER.length) { this.active = false; this.driver.status("Six-sample comparison complete; export measurements. Presentation remains unmeasured."); return; }
        }
        if (!ready) { this.cancel("Suite stopped: scene no longer ready"); return; }
        if (this.driver.coolingDown()) return;
        try {
            this.driver.start(COMPARISON_ORDER[this.index]); this.awaiting = true;
        } catch (error) { this.cancel(`Suite stopped: ${String(error)}`); }
    }
    cancel(reason: string): void {
        if (!this.active) return;
        this.active = false; this.driver.cancel(reason); this.driver.status(reason);
    }
}
