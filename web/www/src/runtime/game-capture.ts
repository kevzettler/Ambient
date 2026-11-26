// Explicit diagnostic capture only. Fixed storage, no hot-path arrays/messages.
export class GameCapture {
    private timestamps = new Float64Array(4096);
    private cpu = new Float64Array(4096);
    private count = 0;
    private id = 0;
    private began = 0;
    private deadline = 0;
    active = false;
    begin(id: number, now: number): void {
        if (this.active) throw new Error('Capture already active');
        this.count = 0; this.id = id; this.began = now; this.deadline = now + 15000; this.active = true;
    }
    record(now: number, cpuMs: number): void {
        if (!this.active) return;
        if (this.count === this.timestamps.length) throw new Error('Capture capacity exceeded');
        this.timestamps[this.count] = now; this.cpu[this.count] = cpuMs; this.count++;
    }
    expired(now: number): boolean { return this.active && now >= this.deadline; }
    end(now: number) {
        if (!this.active) throw new Error('Capture is not active');
        this.active = false;
        return { type: 'capture-result', id: this.id, beganMs: this.began, endedMs: now,
            timestampsMs: this.timestamps.slice(0, this.count), cpuMs: this.cpu.slice(0, this.count) };
    }
}
