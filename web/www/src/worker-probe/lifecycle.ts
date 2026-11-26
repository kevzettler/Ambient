import { MAX_ENTITIES, entityOffset } from "./protocol";
export type SpawnMessage = {
    type: "spawn"; revision: number; slot: number; generation: number; entityId: string;
    primitive: "cube" | "sphere" | "sky" | "model" | "rect" | "line" | "text"; modelUrl?: string | null; scale: number[]; color: number[]; primitiveParams?: number[]; ui?: unknown;
};
export type LifecycleMessage = SpawnMessage | {
    type: "despawn"; revision: number; slot: number; generation: number; entityId: string;
};
export interface LifecycleAck { type: "ack"; revision: number }
export interface EntityState { generation: number; entityId: string; active: boolean; spawnRevision: number }
export class LifecycleState {
    revision = 0;
    readonly entities = new Map<number, EntityState>();
    get activeCount(): number {
        let count = 0;
        for (let slot = 0; slot < MAX_ENTITIES; slot++) if (this.entities.get(slot)?.active) count++;
        return count;
    }
    apply(message: LifecycleMessage): boolean {
        if (message.revision <= this.revision) return false;
        if (message.revision !== this.revision + 1) throw new Error("Lifecycle revision gap");
        if (!Number.isInteger(message.slot) || message.slot < 0 || message.slot >= MAX_ENTITIES) throw new Error("Invalid entity slot");
        const previous = this.entities.get(message.slot);
        if (message.type === "spawn") {
            if (previous?.active || message.generation <= (previous?.generation ?? 0)) throw new Error("Invalid entity generation");
            if (!["cube", "sphere", "sky", "model", "rect", "line", "text"].includes(message.primitive) || message.scale.length !== 3 || message.color.length !== 4
                || [...message.scale, ...message.color].some(value => !Number.isFinite(value))) throw new Error("Invalid primitive descriptor");
            if (message.primitive === "model" && !message.modelUrl) throw new Error("Missing model URL");
            this.entities.set(message.slot, { generation: message.generation, entityId: message.entityId, active: true, spawnRevision: message.revision });
        } else {
            if (!previous?.active || message.generation !== previous.generation || message.entityId !== previous.entityId) throw new Error("Despawn identity mismatch");
            previous.active = false;
        }
        this.revision = message.revision;
        return true;
    }
    matches(snapshot: ArrayLike<number>, slot: number, offset = entityOffset(slot)): boolean {
        const entity = this.entities.get(slot);
        return !!entity?.active && snapshot[2] >= entity.spawnRevision && snapshot[2] <= this.revision
            && snapshot[offset] === entity.generation && snapshot[offset + 9] === 1;
    }
}
