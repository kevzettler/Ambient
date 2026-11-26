import { SNAPSHOT_FLOATS } from "./protocol";
// Owns poses; headers always describe the current publication. Diagnostic replay is
// explicitly labelled and never used as proof that a live pose reached the consumer.
export class PoseReplay {
    private storage = new Float64Array(SNAPSHOT_FLOATS);
    private poses = this.storage.subarray(3);
    private poseBytes = new Uint8Array(this.storage.buffer, 3 * 8);
    checksum = 0;
    active = false;
    pending = false;
    id = 0;
    capturedAtEpochMs = 0;
    sourceSequence = 0;
    descriptorRevision = -1;
    fovy = 0;
    near = 0;
    request(enabled: boolean) { this.active = false; this.pending = enabled; }
    clear() { this.active = this.pending = false; }
    apply(packet: Float64Array, descriptorRevision: number, fovy: number, near: number): boolean {
        if (this.active && (this.storage[2] !== packet[2] || this.descriptorRevision !== descriptorRevision)) {
            this.clear(); return false;
        }
        if (this.pending) {
            this.storage.set(packet);
            let hash = 2166136261;
            for (let i = 0; i < this.poseBytes.length; i++) hash = Math.imul(hash ^ this.poseBytes[i], 16777619);
            this.checksum = hash >>> 0;
            this.capturedAtEpochMs = packet[0]; this.sourceSequence = packet[1];
            this.descriptorRevision = descriptorRevision; this.fovy = fovy; this.near = near;
            this.id++; this.pending = false; this.active = true;
        }
        if (this.active) packet.set(this.poses, 3);
        return true;
    }
}
