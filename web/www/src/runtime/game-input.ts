// Single DOM producer / simulation consumer. All continuous state and ordered
// edges stay in one preallocated SAB; no per-frame input messages or objects.
const CAPACITY = 64, HEADER = 8, STRIDE = 3;
const WRITE = 0, READ = 1, GENERATION = 2, FOCUS = 3, HELD = 4, X = 5, Y = 6, OVERFLOWS = 7;
export const INPUT_BYTES = (HEADER + CAPACITY * STRIDE) * 4;
export const GAME_KEYS = ['Space', 'KeyS', 'KeyA', 'KeyD', 'KeyB', 'ShiftLeft'] as const;
export function createGameInput(): SharedArrayBuffer {
    const buffer = new SharedArrayBuffer(INPUT_BYTES), words = new Int32Array(buffer);
    Atomics.store(words, FOCUS, 1); Atomics.store(words, X, 32768); Atomics.store(words, Y, 32768);
    return buffer;
}
export class GameInputProducer {
    private words: Int32Array;
    constructor(buffer: SharedArrayBuffer) {
        if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== INPUT_BYTES) throw new Error('Input layout mismatch');
        this.words = new Int32Array(buffer);
    }
    edge(code: number, pressed: boolean): boolean {
        if (!Number.isInteger(code) || code < 0 || code > 7) throw new Error('Invalid game input');
        if (!Atomics.load(this.words, FOCUS)) return false;
        const held = Atomics.load(this.words, HELD), mask = 1 << code;
        if (!!(held & mask) === pressed) return false;
        const write = Atomics.load(this.words, WRITE), read = Atomics.load(this.words, READ);
        if (((write - read) >>> 0) >= CAPACITY) {
            Atomics.add(this.words, OVERFLOWS, 1); this.reset(); return false;
        }
        const offset = HEADER + (write & (CAPACITY - 1)) * STRIDE;
        this.words[offset] = Atomics.load(this.words, GENERATION);
        this.words[offset + 1] = code; this.words[offset + 2] = pressed ? 1 : 0;
        Atomics.store(this.words, HELD, pressed ? held | mask : held & ~mask);
        Atomics.store(this.words, WRITE, (write + 1) | 0);
        return true;
    }
    cursor(x: number, y: number): void {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        Atomics.store(this.words, X, Math.round(Math.max(0, Math.min(1, x)) * 65536));
        Atomics.store(this.words, Y, Math.round(Math.max(0, Math.min(1, y)) * 65536));
    }
    private reset(): void {
        Atomics.store(this.words, HELD, 0);
        Atomics.add(this.words, GENERATION, 1);
    }
    focus(focused: boolean): void {
        Atomics.store(this.words, FOCUS, focused ? 1 : 0);
        if (!focused) this.reset();
    }
}
export class GameInputConsumer {
    private words: Int32Array;
    private generation = 0;
    private focused = true;
    constructor(buffer: SharedArrayBuffer) {
        if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== INPUT_BYTES) throw new Error('Input layout mismatch');
        this.words = new Int32Array(buffer);
    }
    drain(edge: (code: number, pressed: boolean) => void, focus: (focused: boolean) => void): void {
        const generation = Atomics.load(this.words, GENERATION);
        const focused = Atomics.load(this.words, FOCUS) !== 0;
        if (generation !== this.generation) {
            focus(false); this.generation = generation; this.focused = false;
        }
        if (focused !== this.focused) { focus(focused); this.focused = focused; }
        let read = Atomics.load(this.words, READ);
        const write = Atomics.load(this.words, WRITE);
        while (read !== write) {
            const offset = HEADER + (read & (CAPACITY - 1)) * STRIDE;
            // A reset can race this drain. Leave future-generation edges queued;
            // the next drain applies the neutral boundary before consuming them.
            if (Atomics.load(this.words, GENERATION) !== generation || ((this.words[offset] - generation) | 0) > 0) break;
            if (this.words[offset] === generation && focused) edge(this.words[offset + 1], this.words[offset + 2] !== 0);
            read = (read + 1) | 0;
            Atomics.store(this.words, READ, read);
        }
    }
    get x(): number { return Atomics.load(this.words, X) / 65536; }
    get y(): number { return Atomics.load(this.words, Y) / 65536; }
    get overflows(): number { return Atomics.load(this.words, OVERFLOWS); }
}
