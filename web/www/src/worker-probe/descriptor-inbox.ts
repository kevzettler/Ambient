import type { DescriptorSet, SharedMirrorSource } from "./shared-mirror";
// Complete manifests may replace each other; already-issued lifecycle events may not.
// Keep only the newest manifest while the renderer acknowledges the current one.
export class DescriptorInbox {
    private pending: DescriptorSet | undefined;
    private resetPending = false;
    constructor(private mirror: SharedMirrorSource, private synchronized: () => boolean) {}
    reset(): void { this.pending = undefined; this.resetPending = true; this.flush(); }
    accept(descriptors: DescriptorSet): void {
        if (!Number.isSafeInteger(descriptors.revision) || descriptors.revision < 0) throw new Error("Invalid descriptor revision");
        if (!this.resetPending && descriptors.revision <= this.mirror.descriptorRevision) return;
        if (!this.pending || descriptors.revision > this.pending.revision) this.pending = descriptors;
        this.flush();
    }
    flush(): void {
        if (!this.synchronized()) return;
        if (this.resetPending) {
            this.resetPending = false; this.mirror.resetDescriptorStream();
            if (!this.synchronized()) return;
        }
        if (this.pending) {
            const next = this.pending; this.pending = undefined; this.mirror.acceptDescriptors(next);
        }
    }
}
