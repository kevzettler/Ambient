import { SNAPSHOT_FLOATS, entityOffset } from "./protocol";
import { MirrorSource, type MirrorEntity } from "./mirror-source";
import type { LifecycleMessage } from "./lifecycle";
import { SOURCE_HEADER, SOURCE_ROOTS, SOURCE_CAMERA_SLOT } from "./source-layout";
export { SOURCE_FLOATS, SOURCE_HEADER, SOURCE_ROOTS, SOURCE_CAMERA_SLOT, SOURCE_PROTOCOL_VERSION } from "./source-layout";
export interface MirrorDescriptor {
    entityId: string; primitive: "cube" | "model"; modelUrl?: string | null;
    scale: number[]; color: number[];
}
export interface DescriptorSet { revision: number; entities: MirrorDescriptor[] }
export class SharedMirrorSource {
    readonly lifecycle: MirrorSource;
    descriptorRevision = -1;
    private slots = new Int32Array(SOURCE_ROOTS).fill(-1);
    private output = new Float64Array(SNAPSHOT_FLOATS);
    constructor(send: (message: LifecycleMessage) => void) { this.lifecycle = new MirrorSource(send); }
    resetDescriptorStream(): void {
        this.lifecycle.accept({ timestamp: 0, entities: [], omitted: 0 });
        this.slots.fill(-1); this.descriptorRevision = -1;
    }
    acceptDescriptors(descriptors: DescriptorSet): void {
        if (!Number.isSafeInteger(descriptors.revision) || descriptors.revision < 0 || descriptors.entities.length > SOURCE_ROOTS)
            throw new Error("Invalid mirror descriptors");
        if (descriptors.revision <= this.descriptorRevision) return;
        const entities: MirrorEntity[] = descriptors.entities.map(entity => ({ ...entity,
            position: [0, 0, 0], rotation: [0, 0, 0, 1], visible: true }));
        this.lifecycle.accept({ timestamp: 0, entities, omitted: 0 });
        this.slots.fill(-1);
        for (let source = 0; source < entities.length; source++) this.slots[source] = this.lifecycle.slotForEntity(entities[source].entityId)!;
        this.descriptorRevision = descriptors.revision;
    }
    packet(input: Float64Array, sequence: number, visible: boolean): Float64Array | undefined {
        // A complete numeric frame can outrun its reliable descriptor message. Hold it
        // until that exact revision arrives; never reinterpret it with another layout.
        if (input[2] !== this.descriptorRevision || !input[1]) return undefined;
        const output = this.output;
        output.fill(0);
        output[0] = input[0]; output[1] = sequence; output[2] = this.lifecycle.revision;
        for (let source = 0; source < SOURCE_ROOTS; source++) {
            const slot = this.slots[source];
            if (slot < 0) continue;
            const from = SOURCE_HEADER + source * 10, to = entityOffset(slot);
            if (input[from + 9] !== 1) continue;
            output[to] = this.lifecycle.generationAt(slot);
            for (let i = 1; i < 10; i++) output[to + i] = input[from + i];
            if (!visible) output[to + 8] = 0;
        }
        const from = SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10, to = entityOffset(SOURCE_CAMERA_SLOT);
        for (let i = 0; i < 10; i++) output[to + i] = input[from + i];
        return output;
    }
}
