// Reliable control path: bounded references, budgeted application, no per-frame queue allocations.
export class CommandQueue<T> {
    private values: (T | undefined)[];
    private head = 0;
    private count = 0;
    constructor(readonly capacity = 1024) {
        if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Invalid command queue capacity");
        this.values = new Array<T | undefined>(capacity);
    }
    get length(): number { return this.count; }
    enqueue(value: T): void {
        if (this.count === this.capacity) throw new Error("Lifecycle command capacity exceeded");
        this.values[(this.head + this.count) % this.capacity] = value; this.count++;
    }
    drain(apply: (value: T) => void, now: () => number, budgetMs = 2, maxCommands = 4): number {
        const start = now();
        let applied = 0;
        while (this.count && applied < maxCommands) {
            const value = this.values[this.head]!;
            this.values[this.head] = undefined; this.head = (this.head + 1) % this.capacity; this.count--;
            apply(value); applied++;
            // Cooperative: one synchronous command can exceed the budget.
            if (now() - start >= budgetMs) break;
        }
        return applied;
    }
}
