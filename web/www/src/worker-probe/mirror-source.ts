import { SOURCE_ROOTS, SOURCE_CAMERA_SLOT } from "./source-layout";
import { SNAPSHOT_FLOATS, entityOffset } from "./protocol";
import type { LifecycleMessage, SpawnMessage } from "./lifecycle";
export interface MirrorEntity {
    entityId: string; primitive: "cube" | "model"; modelUrl?: string | null;
    scale: number[]; color: number[]; position: number[]; rotation: number[]; visible: boolean;
}
export interface MirrorCamera { position: number[]; rotation: number[]; fovy: number; near: number }
export interface MirrorFrame { timestamp: number; entities: MirrorEntity[]; camera?: MirrorCamera | null; omitted: number; sourceRendering?: boolean; sourceFrames?: number; sourceDraws?: number }
// The last fixed slot carries the camera pose, sampled at the same timestamp as geometry.
export const MIRROR_CAMERA_SLOT = SOURCE_CAMERA_SLOT;
export class MirrorSource {
    revision = 0;
    private snapshot = new Float64Array(SNAPSHOT_FLOATS);
    latest: MirrorFrame | undefined;
    private slots = new Map<string, { slot: number; signature: string; entity: MirrorEntity }>();
    private usedSlots = new Uint8Array(SOURCE_ROOTS);
    private generations = new Array<number>(SOURCE_ROOTS).fill(0);
    constructor(private send: (message: LifecycleMessage) => void) {}
    accept(frame: MirrorFrame): void {
        if (frame.entities.length > SOURCE_ROOTS || new Set(frame.entities.map(entity => entity.entityId)).size !== frame.entities.length)
            throw new Error("Invalid mirror entity capacity or duplicate identity");
        const next = new Map(frame.entities.map(entity => [entity.entityId, entity]));
        const signature = (entity: MirrorEntity) => JSON.stringify([entity.primitive, entity.modelUrl, entity.scale.map(value => Math.round(value * 10000) / 10000), entity.color.map(value => Math.round(value * 10000) / 10000)]);
        for (const [id, previous] of this.slots) {
            if (!next.has(id) || signature(next.get(id)!) !== previous.signature) {
                this.send({ type: "despawn", slot: previous.slot, generation: this.generations[previous.slot], entityId: id, revision: ++this.revision });
                this.slots.delete(id);
            }
        }
        this.usedSlots.fill(0);
        for (const entry of this.slots.values()) this.usedSlots[entry.slot] = 1;
        for (const [id, entity] of next) {
            const previous = this.slots.get(id);
            if (previous) { previous.entity = entity; continue; }
            let slot = 0;
            while (slot < SOURCE_ROOTS && this.usedSlots[slot]) slot++;
            if (slot === SOURCE_ROOTS) throw new Error("Mirror slot capacity exceeded");
            this.usedSlots[slot] = 1;
            const generation = ++this.generations[slot];
            this.slots.set(id, { slot, signature: signature(entity), entity });
            this.send({ ...entity, type: "spawn", slot, generation, revision: ++this.revision } satisfies SpawnMessage);
        }
        this.latest = frame;
    }
    slotForEntity(id: string): number | undefined { return this.slots.get(id)?.slot; }
    generationAt(slot: number): number { return this.generations[slot]; }
    packet(sequence: number, visible: boolean): Float64Array | undefined {
        if (!this.latest) return undefined;
        // Borrowed until the next packet() call. TripleBuffer.publish copies synchronously.
        const packet = this.snapshot;
        packet.fill(0);
        packet[0] = this.latest.timestamp; packet[1] = sequence; packet[2] = this.revision;
        for (const entry of this.slots.values()) {
            const { slot, entity } = entry;
            this.writePose(entityOffset(slot), this.generations[slot], entity.position, entity.rotation, visible && entity.visible);
        }
        const camera = this.latest.camera;
        if (camera) this.writePose(entityOffset(MIRROR_CAMERA_SLOT), 1, camera.position, camera.rotation, true);
        return packet;
    }
    private writePose(offset: number, generation: number, position: number[], rotation: number[], visible: boolean): void {
        const packet = this.snapshot;
        packet[offset] = generation;
        for (let i = 0; i < 3; i++) packet[offset + 1 + i] = position[i];
        for (let i = 0; i < 4; i++) packet[offset + 4 + i] = rotation[i];
        packet[offset + 8] = visible ? 1 : 0;
        packet[offset + 9] = 1;
    }
}
