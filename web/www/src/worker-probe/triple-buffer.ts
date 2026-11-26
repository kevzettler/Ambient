// Single producer / single consumer. Three slots, one atomic ownership word.
// Bits 0..1: reader; 2..3: writer; 4..5: pending; bit 6: unpublished-to-reader data.
// Only snapshots may be dropped. Entity/resource lifecycle messages must use a reliable channel.
import { SNAPSHOT_FLOATS } from "./protocol";
export { SNAPSHOT_FLOATS } from "./protocol";
const DIRTY = 0x40;
export interface SnapshotBuffers { flags: SharedArrayBuffer; data: SharedArrayBuffer }
export function createBuffers(floats = SNAPSHOT_FLOATS): SnapshotBuffers {
    const flags = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(flags), 0, 2 | (1 << 2));
    return { flags, data: new SharedArrayBuffer(3 * floats * 8) };
}
export class TripleBuffer {
    private flags: Int32Array;
    private data: Float64Array;
    private views: Float64Array[];
    constructor(buffers: SnapshotBuffers, private floats = SNAPSHOT_FLOATS) {
        this.flags = new Int32Array(buffers.flags);
        this.data = new Float64Array(buffers.data);
        this.views = Array.from({ length: 3 }, (_, slot) =>
            new Float64Array(buffers.data, slot * floats * 8, floats));
    }
    publish(snapshot: ArrayLike<number>): void {
        if (snapshot.length !== this.floats) throw new Error("Invalid snapshot size");
        let old = Atomics.load(this.flags, 0);
        this.data.set(snapshot, ((old >> 2) & 3) * this.floats);
        for (;;) {
            const next = (old & 3) | (((old >> 4) & 3) << 2) | (((old >> 2) & 3) << 4) | DIRTY;
            const actual = Atomics.compareExchange(this.flags, 0, old, next);
            if (actual === old) return;
            old = actual;
        }
    }
    // Copy into caller-owned storage before the next read releases this shared slot.
    // Views and destination are allocated once; no borrowed shared view escapes.
    readLatestInto(destination: Float64Array): boolean {
        if (destination.length !== this.floats || destination.buffer === this.data.buffer)
            throw new Error("Invalid snapshot destination");
        let old = Atomics.load(this.flags, 0);
        for (;;) {
            if (!(old & DIRTY)) return false;
            const next = ((old >> 4) & 3) | (old & 0x0c) | ((old & 3) << 4);
            const actual = Atomics.compareExchange(this.flags, 0, old, next);
            if (actual === old) {
                destination.set(this.views[next & 3]);
                return true;
            }
            old = actual;
        }
    }
}
