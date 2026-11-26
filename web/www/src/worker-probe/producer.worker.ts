import { PoseReplay } from "./pose-replay";
import { DescriptorInbox } from "./descriptor-inbox";
import { validateSourceInit } from "./source-layout";
import { populateFixture } from "./fixture-population";
import { consumerMatchesScene } from "./source-readiness";
import { PressureRunner } from "./allocation-pressure";
import { SharedMirrorSource, SOURCE_FLOATS, SOURCE_HEADER, SOURCE_CAMERA_SLOT, type DescriptorSet } from "./shared-mirror";
import type { WorkerGameProbe } from "ambient_web";
import { WasmSnapshot } from "./wasm-snapshot";
import { MAX_ENTITIES, SNAPSHOT_FLOATS } from "./protocol";
import type { LifecycleAck, LifecycleMessage } from "./lifecycle";
import { TripleBuffer, type SnapshotBuffers } from "./triple-buffer";
const worker = self as unknown as {
    onmessage: (event: MessageEvent) => void;
    addEventListener: (type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void) => void;
    postMessage: (message: unknown) => void;
};
const pressure = new PressureRunner(message => worker.postMessage(message), "producer");
type Command = { type: "init"; buffers: SnapshotBuffers; lifecyclePort: MessagePort; modelUrl: string; sourceMode: "fixture" | "replicated"; channel: string }
    | { type: "pressure-start"; id: number; durationMs: number; retainedBatches: number } | { type: "pressure-stop" }
    | { type: "stall"; milliseconds: number } | { type: "visibility"; visible: boolean }
    | { type: "source-connect"; port: MessagePort }
    | { type: "source-stall"; milliseconds: number; id: number }
    | { type: "consumer-alive"; lifecycleRevision: number } | { type: "source-rendering"; enabled: boolean }
    | { type: "pose-replay"; enabled: boolean }
    | { type: "populate"; count: number }
    | { type: "spawn" } | { type: "despawn" } | { type: "cycle" }
    | { type: "load-remove-model" } | { type: "add-cube" } | { type: "add-model" } | { type: "remove-last" };
let buffer: TripleBuffer;
let source: WorkerGameProbe | undefined;
let port: MessagePort;
let sequence = 0;
let initialized = false;
let visible = true;
let revision = 0;
let modelUrl = "";
let acknowledged = 0;
let lastDiagnostic = "";
let mirror: SharedMirrorSource | undefined;
let descriptors: DescriptorInbox | undefined;
let sourceInitialized = false;
let sourcePort: MessagePort | undefined;
let sourceBuffer: TripleBuffer | undefined;
const sourceSnapshot = new Float64Array(SOURCE_FLOATS);
let receivedSource = false;
let publishedSourceSequence = 0;
let forcePublish = false;
let lastStatsAt = -Infinity;
let previousFovy = NaN, previousNear = NaN;
const replay = new PoseReplay();
function reportReplay() { worker.postMessage({ type: "pose-replay-state", active: replay.active, pending: replay.pending, id: replay.id, capturedAtEpochMs: replay.capturedAtEpochMs, sourceSequence: replay.sourceSequence, descriptorRevision: replay.descriptorRevision, checksum: replay.checksum, fovy: replay.fovy, near: replay.near }); }
function publishMirror() {
    if (!mirror || !receivedSource || acknowledged !== revision) return;
    if (!forcePublish && sourceSnapshot[1] === publishedSourceSequence) return;
    const packet = mirror.packet(sourceSnapshot, sequence + 1, visible);
    if (!packet) return;
    const wasActive = replay.active, wasPending = replay.pending;
    replay.apply(packet, sourceSnapshot[2], sourceSnapshot[8], sourceSnapshot[9]);
    if (wasActive !== replay.active || wasPending !== replay.pending) reportReplay();
    sequence++; buffer.publish(packet); publishedSourceSequence = sourceSnapshot[1]; forcePublish = false;
    const fovy = replay.active ? replay.fovy : sourceSnapshot[8], near = replay.active ? replay.near : sourceSnapshot[9];
    if (sourceSnapshot[SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10 + 9] === 1
        && (previousFovy !== fovy || previousNear !== near)) {
        previousFovy = fovy; previousNear = near;
        port.postMessage({ type: "camera", fovy: previousFovy, near: previousNear });
    }
}
function pollSource() {
    try {
        if (sourceBuffer?.readLatestInto(sourceSnapshot)) receivedSource = true;
        publishMirror();
        if (receivedSource && performance.now() - lastStatsAt >= 500) {
            lastStatsAt = performance.now();
            worker.postMessage({ type: "source-stats", omitted: sourceSnapshot[3], roots: sourceSnapshot[4],
                camera: sourceSnapshot[SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10 + 9] === 1,
                sourceRendering: sourceSnapshot[5] === 1, sourceFrames: sourceSnapshot[6], sourceDraws: sourceSnapshot[7] });
        }
    } catch (error) { fail(error); }
}
function connectSource(connection: MessagePort) {
    replay.clear(); reportReplay();
    sourcePort?.close(); sourcePort = connection;
    sourceBuffer = undefined; receivedSource = false; sourceInitialized = false;
    sourceSnapshot.fill(0); publishedSourceSequence = 0; forcePublish = false;
    previousFovy = NaN; previousNear = NaN;
    descriptors!.reset();
    connection.onmessage = ({ data }: MessageEvent<{ type: string; mode: number; requestedMode: number; gpuSyncFrames: number; uiFrames: number; id: number; elapsedMs: number; version: number; floats: number; buffers: SnapshotBuffers; descriptors: DescriptorSet; enabled: boolean; reason: string }>) => {
        try {
            if (sourcePort !== connection) return;
            if (data.type === "source-init") {
                validateSourceInit(data.version, data.floats, data.buffers);
                sourceBuffer = new TripleBuffer(data.buffers, SOURCE_FLOATS); sourceInitialized = true;
            }
            else if (data.type === "descriptors") {
                if (!sourceInitialized) throw new Error("Source descriptors preceded layout negotiation");
                descriptors!.accept(data.descriptors); publishMirror();
            }
            else if (data.type === "source-work-stats") worker.postMessage(data);
            else if (data.type === "source-stall-finished") worker.postMessage({ type: data.type, id: data.id, elapsedMs: data.elapsedMs });
            else if (data.type === "rendering-state") worker.postMessage({ type: "source-rendering-state", enabled: data.enabled, reason: data.reason });
            else if (data.type === "closed") {
                replay.clear(); reportReplay();
                sourceBuffer = undefined; receivedSource = false;
                sourceInitialized = false; descriptors!.reset();
                worker.postMessage({ type: "source-closed" });
            }
        } catch (error) { fail(error); }
    };
    connection.start();
}
const originalConsoleError = console.error.bind(console);
console.error = (...messages: unknown[]) => {
    lastDiagnostic = messages.map(String).join("\n").slice(0, 4000);
    originalConsoleError(...messages);
};
function fail(error: unknown) {
    worker.postMessage({ type: "error", message: `Ambient ECS producer: ${String(error)}\n${lastDiagnostic}` });
}
worker.addEventListener("unhandledrejection", event => fail(event.reason));
function sendLifecycle(message: LifecycleMessage) {
    revision = message.revision;
    port.postMessage(message);
}
function spawn(slot = 0, url?: string) {
    if (source && !source.has_entity(slot)) sendLifecycle(source.spawn_entity(slot, url) as LifecycleMessage);
}
function despawn(slot = 0) {
    if (source?.has_entity(slot)) sendLifecycle(source.despawn_entity(slot) as LifecycleMessage);
}
function add(model: boolean) {
    for (let slot = 0; slot < MAX_ENTITIES; slot++) if (!source?.has_entity(slot)) {
        spawn(slot, model ? modelUrl : undefined); return;
    }
    worker.postMessage({ type: "notice", message: `Capacity reached (${MAX_ENTITIES} entities)` });
}
worker.onmessage = ({ data }: MessageEvent<Command>) => {
    try {
        if (data.type === "init" && !initialized) {
            initialized = true;
            modelUrl = data.modelUrl;
            buffer = new TripleBuffer(data.buffers);
            port = data.lifecyclePort;
            port.onmessage = ({ data: ack }: MessageEvent<LifecycleAck>) => {
                if (ack.type === "ack") { acknowledged = Math.max(acknowledged, ack.revision); descriptors?.flush(); publishMirror(); }
            };
            port.start();
            if (data.sourceMode === "replicated") {
                mirror = new SharedMirrorSource(sendLifecycle);
                descriptors = new DescriptorInbox(mirror, () => acknowledged === revision);
                setInterval(pollSource, 1000 / 60);
                worker.postMessage({ type: "ready" });
                return;
            }
            worker.postMessage({ type: "progress", message: "Loading Ambient ECS producer" });
            // Register the event listener before asynchronously loading the WASM module.
            void import("ambient_web").then(({ WorkerGameProbe, worker_mirror_memory, worker_snapshot_floats }) => {
                if (worker_snapshot_floats() !== SNAPSHOT_FLOATS) throw new Error("Worker WASM/layout mismatch; rebuild and reload");
                source = WorkerGameProbe.create();
                const snapshot = new WasmSnapshot(worker_mirror_memory(), source.snapshot_ptr(), SNAPSHOT_FLOATS);
                source.set_visible(visible);
                spawn(0); spawn(1); spawn(2);
                setInterval(() => {
                    try {
                        // Simulation keeps advancing even while identity acknowledgement is pending.
                        // Only publication is gated; neither simulation nor rendering waits on the other.
                        if (!source) return;
                        source.tick_in_place(performance.timeOrigin + performance.now(), sequence + 1);
                        if (acknowledged !== revision) return;
                        sequence++;
                        buffer.publish(snapshot.current());
                    } catch (error) { fail(error); }
                }, 1000 / 30);
                worker.postMessage({ type: "ready" });
            }).catch(fail);
        } else if (data.type === "pressure-start") pressure.start(data.id, data.durationMs, data.retainedBatches);
        else if (data.type === "pressure-stop") pressure.stop();
        else if (data.type === "source-connect") {
            connectSource(data.port);
        } else if (data.type === "consumer-alive") {
            if (mirror && receivedSource && consumerMatchesScene(data.lifecycleRevision, revision, acknowledged,
                sourceSnapshot[2], mirror.descriptorRevision)) {
                sourcePort?.postMessage({ type: "consumer-alive", descriptorRevision: mirror.descriptorRevision });
            }
        } else if (data.type === "source-rendering" || data.type === "source-stall") {
            sourcePort?.postMessage(data);
        } else if (data.type === "pose-replay") {
            replay.request(data.enabled); reportReplay(); forcePublish = true; publishMirror();
        } else if (data.type === "visibility") {
            replay.clear(); reportReplay();
            visible = data.visible;
            source?.set_visible(visible);
            if (mirror) { forcePublish = true; publishMirror(); }
        } else if (data.type === "populate") {
            if (!source) throw new Error("Fixture producer is unavailable");
            populateFixture(data.count, MAX_ENTITIES, slot => source!.has_entity(slot), slot => spawn(slot), slot => despawn(slot));
        } else if (data.type === "spawn") spawn();
        else if (data.type === "despawn") despawn();
        else if (data.type === "load-remove-model") {
            for (let slot = 0; slot < MAX_ENTITIES; slot++) if (!source?.has_entity(slot)) { spawn(slot, modelUrl); despawn(slot); break; }
        }
        else if (data.type === "add-cube") add(false);
        else if (data.type === "add-model") add(true);
        else if (data.type === "remove-last") {
            for (let slot = MAX_ENTITIES - 1; slot >= 0; slot--) if (source?.has_entity(slot)) { despawn(slot); break; }
        }
        else if (data.type === "cycle") {
            for (let i = 0; i < 20; i++) { despawn(); spawn(); }
        } else if (data.type === "stall") {
            // Intentional CPU stall, confined to this test worker.
            const end = performance.now() + Math.min(5000, Math.max(0, data.milliseconds));
            while (performance.now() < end) { /* emulate blocked simulation */ }
        }
    } catch (error) { fail(error); }
};
