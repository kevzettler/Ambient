// Version 3. Keep worker_game.rs constants/layout in sync.
export const MAX_ENTITIES = 256;
export const HEADER_FLOATS = 3; // timestamp, sequence, lifecycle revision
export const ENTITY_FLOATS = 10; // generation, xyz, quaternion xyzw, visible, present
export const SNAPSHOT_FLOATS = HEADER_FLOATS + MAX_ENTITIES * ENTITY_FLOATS;
export const entityOffset = (slot: number) => HEADER_FLOATS + slot * ENTITY_FLOATS;

// Samples one entity's history into [xyz, quaternion xyzw, visible] for the Rust renderer.
// State cannot extrapolate or interpolate across generations; visibility stays discrete.
export function sampleEntity(history: Float64Array[], slot: number, target: number, output: Float32Array): void {
    if (!history.length) { clearSample(slot, output); return; }
    while (history.length > 2 && history[1][0] <= target) history.shift();
    let a = history[0];
    let b = history[1] ?? a;
    if (target >= history[history.length - 1][0]) a = b = history[history.length - 1];
    samplePair(a, b, entityOffset(slot), slot, target, output);
}

function clearSample(slot: number, output: Float32Array): void {
    output.fill(0, slot * 8, slot * 8 + 8);
    output[slot * 8 + 6] = 1;
}

// Fixed per-entity history: timestamp plus ten entity fields. Never retains a shared slot.
export class SnapshotHistory {
    private records: Float64Array[];
    private head = 0;
    private count = 0;
    constructor(readonly capacity = 32) {
        if (!Number.isInteger(capacity) || capacity < 2) throw new Error("History capacity must be at least two");
        this.records = Array.from({ length: capacity }, () => new Float64Array(1 + ENTITY_FLOATS));
    }
    clear(): void { this.head = 0; this.count = 0; }
    get length(): number { return this.count; }
    get latestTimestamp(): number { return this.count ? this.at(this.count - 1)[0] : -Infinity; }
    private at(index: number): Float64Array { return this.records[(this.head + index) % this.capacity]; }
    append(snapshot: Float64Array, slot: number, sourceOffset = entityOffset(slot)): void {
        const record = this.records[(this.head + this.count) % this.capacity];
        record[0] = snapshot[0];
        const start = sourceOffset;
        for (let i = 0; i < ENTITY_FLOATS; i++) record[i + 1] = snapshot[start + i];
        if (this.count === this.capacity) this.head = (this.head + 1) % this.capacity;
        else this.count++;
    }
    sample(slot: number, target: number, output: Float32Array): void {
        if (!this.count) { clearSample(slot, output); return; }
        while (this.count > 2 && this.at(1)[0] <= target) {
            this.head = (this.head + 1) % this.capacity;
            this.count--;
        }
        let a = this.at(0), b = this.at(Math.min(1, this.count - 1));
        if (target >= this.latestTimestamp) a = b = this.at(this.count - 1);
        samplePair(a, b, 1, slot, target, output);
    }
}

function samplePair(a: Float64Array, b: Float64Array, start: number, slot: number,
    target: number, output: Float32Array): void {
    const offset = slot * 8;
    clearSample(slot, output);
    if (a[start] !== b[start]) b = a; // callers also clear history when a lifecycle changes
    const t = b[0] > a[0] ? Math.max(0, Math.min(1, (target - a[0]) / (b[0] - a[0]))) : 0;
    for (let i = 0; i < 3; i++) output[offset + i] = a[start + 1 + i] + (b[start + 1 + i] - a[start + 1 + i]) * t;
    let dot = 0;
    for (let i = 0; i < 4; i++) dot += a[start + 4 + i] * b[start + 4 + i];
    const sign = dot < 0 ? -1 : 1;
    dot = Math.min(1, Math.abs(dot));
    let wa = 1 - t, wb = t;
    if (dot < 0.9995) {
        const angle = Math.acos(dot), sine = Math.sin(angle);
        wa = Math.sin((1 - t) * angle) / sine;
        wb = Math.sin(t * angle) / sine;
    }
    let norm = 0;
    for (let i = 0; i < 4; i++) {
        const value = a[start + 4 + i] * wa + b[start + 4 + i] * wb * sign;
        output[offset + 3 + i] = value; norm += value * value;
    }
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < 4; i++) output[offset + 3 + i] /= norm;
    else output[offset + 6] = 1;
    output[offset + 7] = a[start + 8];
}
