// Turning off the original world view is permitted only while a ready mirror is alive.
// Loss of the mirror automatically restores normal source rendering.
export class SourceRenderLease {
    enabled = true;
    private lastAlive = -Infinity;
    constructor(readonly timeoutMs = 2500) {}
    heartbeat(now: number): void { this.lastAlive = now; }
    ready(now: number): boolean { return now - this.lastAlive < this.timeoutMs; }
    request(enabled: boolean, now: number): boolean {
        if (!enabled && !this.ready(now)) return false;
        this.enabled = enabled;
        return true;
    }
    invalidate(): boolean {
        const restored = !this.enabled;
        this.enabled = true; this.lastAlive = -Infinity;
        return restored;
    }
    expire(now: number): boolean {
        if (!this.enabled && !this.ready(now)) { this.enabled = true; return true; }
        return false;
    }
}
