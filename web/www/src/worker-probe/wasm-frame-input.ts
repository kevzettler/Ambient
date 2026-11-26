// Owned by one render-worker realm. Never share this raw WASM view across workers.
// Scene frames consume the input synchronously; only memory growth replaces the view.
export class WasmFrameInput {
    private view: Float32Array;
    constructor(private memory: WebAssembly.Memory, private pointer: number, private length: number) {
        this.view = new Float32Array(memory.buffer, pointer, length);
    }
    write(state: Float32Array): void {
        if (state.length !== this.length) throw new Error("Invalid renderer input size");
        if (this.view.buffer !== this.memory.buffer) this.view = new Float32Array(this.memory.buffer, this.pointer, this.length);
        this.view.set(state);
    }
}
