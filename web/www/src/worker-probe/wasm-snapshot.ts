// Same-realm synchronous read only. Copy into SAB before the next producer mutation.
export class WasmSnapshot {
    private view: Float64Array;
    constructor(private memory: WebAssembly.Memory, private pointer: number, private length: number) {
        this.view = new Float64Array(memory.buffer, pointer, length);
    }
    current(): Float64Array {
        if (this.view.buffer !== this.memory.buffer)
            this.view = new Float64Array(this.memory.buffer, this.pointer, this.length);
        return this.view;
    }
}
