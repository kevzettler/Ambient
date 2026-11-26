import { installGpuTiming } from "./gpu-timing";
import { CommandQueue } from "./command-queue";
import { PressureRunner } from "./allocation-pressure";
import { MAX_ENTITIES, SNAPSHOT_FLOATS, SnapshotHistory, entityOffset } from "./protocol";
import type { WorkerRenderProbe, WorkerSceneProbe } from "ambient_web";
import { LifecycleState, type LifecycleMessage } from "./lifecycle";
import { TripleBuffer, type SnapshotBuffers } from "./triple-buffer";
import { WasmFrameInput } from "./wasm-frame-input";
import { FrameIntervals, TELEMETRY_FLOATS, TELEMETRY_INTERVAL_COUNT, TELEMETRY_INTERVAL_START, TELEMETRY_EXECUTION_COUNT, TELEMETRY_EXECUTION_START, TELEMETRY_CPU_COUNT, TELEMETRY_CPU_START, TELEMETRY_GPU_START } from "./telemetry";
// Avoid mixing DOM and WebWorker ambient library declarations in the existing application.
const worker = self as unknown as {
    onmessage: (event: MessageEvent) => void;
    addEventListener: (type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void) => void;
    postMessage: (message: unknown) => void;
    requestAnimationFrame: (callback: (time: number) => void) => number;
};
const pressure = new PressureRunner(message => worker.postMessage(message), "render");
let telemetryFrozen = false;
type Command = { type: "init"; canvas: OffscreenCanvas; buffers: SnapshotBuffers; mode: "raw" | "scene"; gpuTiming?: boolean; telemetry: SnapshotBuffers; contentBaseUrl: string; cameraSlot?: number; lifecyclePort: MessagePort }
    | { type: "resize"; width: number; height: number }
    | { type: "interpolate"; enabled: boolean }
    | { type: "pressure-start"; id: number; durationMs: number; retainedBatches: number } | { type: "pressure-stop" }
    | { type: "measurement-begin" | "measurement-end"; id: number } | { type: "measurement-resume" }
    | { type: "reset" }
    | { type: "visible"; visible: boolean };
let cameraSlot: number | undefined;
let cameraConfig = { fovy: 1, near: 0.1 };
let gpuTiming: ReturnType<typeof installGpuTiming> | undefined;
let renderer: WorkerRenderProbe | WorkerSceneProbe | undefined;
let buffer: TripleBuffer;
let size: { width: number; height: number } | undefined;
const histories = Array.from({ length: MAX_ENTITIES }, () => new SnapshotHistory());
const latest = new Float64Array(SNAPSHOT_FLOATS);
let inputMemory: WebAssembly.Memory | undefined;
let frameInput: WasmFrameInput | undefined;
let profilePointer = 0;
let profileView: Float64Array | undefined;
let telemetry: TripleBuffer;
const telemetryPacket = new Float64Array(TELEMETRY_FLOATS);
let resourceRevision = -1;
const renderState = new Float32Array(MAX_ENTITIES * 8);
const lifecycle = new LifecycleState();
let lifecyclePort: MessagePort;
const lifecycleCommands = new CommandQueue<LifecycleMessage>();
const clockNow = () => performance.now();
let ignoredSnapshots = 0;
let interpolate = true;
let visible = true;
const intervals = new FrameIntervals();
const executionIntervals = new FrameIntervals();
const callbackCpu = new FrameIntervals();
let lastExecution = 0;
let lastFrame = 0;
let lastReport = 0;
let frames = 0;
let reportedFrames = 0;
let skipped = 0;
let consumed = 0;
let sequence = 0;
let dropped = 0;
let resetAt = 0;
let startupStage = "Loading WASM";
let lastDiagnostic = "";
// Preserve Rust's panic-hook detail before the host terminates a failed worker.
const originalConsoleError = console.error.bind(console);
console.error = (...messages: unknown[]) => {
    lastDiagnostic = messages.map(String).join("\n").slice(0, 4000);
    originalConsoleError(...messages);
};
function reset() {
    gpuTiming?.reset();
    intervals.clear(); executionIntervals.clear(); callbackCpu.clear(); lastExecution = 0; frames = 0; reportedFrames = 0; skipped = 0; consumed = 0; dropped = 0; ignoredSnapshots = 0;
    lastFrame = 0; resetAt = performance.now();
    if (renderer && "reset_profile" in renderer) renderer.reset_profile();
}
function fail(error: unknown) {
    worker.postMessage({ type: "error", message: `${startupStage}: ${String(error)}${lastDiagnostic ? `\n${lastDiagnostic}` : ""}` });
}
// A JS exception during a Rust async poll can leave its exported Promise pending.
// Surface that failure rather than leaving the page on its startup message.
worker.addEventListener("unhandledrejection", event => fail(event.reason));
worker.onmessage = ({ data }: MessageEvent<Command>) => {
    if (data.type === "init") {
        buffer = new TripleBuffer(data.buffers);
        telemetry = new TripleBuffer(data.telemetry, TELEMETRY_FLOATS);
        cameraSlot = data.cameraSlot;
        if (data.gpuTiming && data.mode === "scene") gpuTiming = installGpuTiming(globalThis,
            message => worker.postMessage({ type: "gpu-timing-status", message }));

        lifecyclePort = data.lifecyclePort;
        lifecyclePort.onmessage = ({ data }: MessageEvent<LifecycleMessage | { type: "camera"; fovy: number; near: number }>) => {
            try {
                if (data.type === "camera") cameraConfig = data;
                else lifecycleCommands.enqueue(data);
            } catch (error) { fail(error); }
        };
        lifecyclePort.start();
        // Install the listener before loading WASM: module top-level await can
        // otherwise leave the initial message without a handler during startup.
        void import("ambient_web").then<WorkerRenderProbe | WorkerSceneProbe>(({ WorkerRenderProbe, WorkerSceneProbe, worker_mirror_memory, worker_snapshot_floats }) => {
            if (worker_snapshot_floats() !== SNAPSHOT_FLOATS) throw new Error("Worker WASM/layout mismatch; rebuild and reload");
            inputMemory = worker_mirror_memory();
            return data.mode === "scene" ? WorkerSceneProbe.create(data.canvas,
                (message: string) => { startupStage = message; worker.postMessage({ type: "progress", message }); }, data.contentBaseUrl) : WorkerRenderProbe.create(data.canvas);
        }).then(value => {
            renderer = value;
            if ("input_ptr" in value) {
                frameInput = new WasmFrameInput(inputMemory!, value.input_ptr(), renderState.length);
                profilePointer = value.profile_ptr();
                profileView = new Float64Array(inputMemory!.buffer, profilePointer, 6);
            }
            reset();
            worker.postMessage({ type: "ready" });
            worker.requestAnimationFrame(frame);
        }).catch(fail);
    } else if (data.type === "resize") size = data;
    else if (data.type === "interpolate") interpolate = data.enabled;
    else if (data.type === "pressure-start") pressure.start(data.id, data.durationMs, data.retainedBatches);
    else if (data.type === "pressure-stop") pressure.stop();
    else if (data.type === "measurement-begin") {
        reset(); telemetryFrozen = false;
        worker.postMessage({ type: "measurement-begun", id: data.id });
    } else if (data.type === "measurement-end") {
        telemetryFrozen = true; reportTelemetry(performance.now());
        worker.postMessage({ type: "measurement-ended", id: data.id });
    } else if (data.type === "measurement-resume") telemetryFrozen = false;
    else if (data.type === "reset") reset();
    else if (data.type === "visible") { visible = data.visible; reset(); }
};
function applyLifecycle(message: LifecycleMessage) {
    if (!renderer) throw new Error("Renderer unavailable for lifecycle application");
    if (lifecycle.apply(message)) {
        histories[message.slot].clear();
        if ("spawn_entity" in renderer) {
            if (message.type === "spawn") renderer.spawn_entity(message.slot, new Float32Array(message.scale), new Float32Array(message.color), message.modelUrl ?? undefined);
            else renderer.despawn_entity(message.slot);
        }
    }
    lifecyclePort.postMessage({ type: "ack", revision: message.revision });
}
function frame(time: number) {
    const executionStart = performance.now();
    try {
        if (renderer && visible) {
            lifecycleCommands.drain(applyLifecycle, clockNow);
            if (size) { renderer.resize(size.width, size.height); size = undefined; }
            if (buffer.readLatestInto(latest)) {
                dropped += sequence ? Math.max(0, latest[1] - sequence - 1) : 0;
                sequence = latest[1];
                consumed++;
                for (let slot = 0; slot < MAX_ENTITIES; slot++) {
                    if (slot === cameraSlot && latest[entityOffset(slot) + 9] !== 1) histories[slot].clear();
                    if (lifecycle.matches(latest, slot) || (slot === cameraSlot && latest[entityOffset(slot) + 9] === 1)) {
                        histories[slot].append(latest, slot);
                    } else if (lifecycle.entities.get(slot)?.active) ignoredSnapshots++;
                }
            }
            const now = performance.timeOrigin + performance.now();
            const target = now - (interpolate ? 100 : 0);
            for (let slot = 0; slot < MAX_ENTITIES; slot++) histories[slot].sample(slot, target, renderState);
            let drawn: boolean;
            gpuTiming?.beginFrame();
            if ("frame_from_input" in renderer) {
                frameInput!.write(renderState);
                drawn = renderer.frame_from_input(time / 1000, cameraSlot ?? -1, cameraConfig.fovy, cameraConfig.near);
            } else {
                drawn = renderer.frame(renderState[0] / 6, Math.atan2(renderState[5], renderState[6]) * 2, time / 1000, renderState[7] > 0.5);
            }
            gpuTiming?.endFrame();
            if (drawn) frames++; else skipped++;
            if (lastFrame) intervals.append(time - lastFrame);
            lastFrame = time;
            if (lastExecution) executionIntervals.append(executionStart - lastExecution);
            lastExecution = executionStart;
            // CPU scope includes snapshot/interpolation and synchronous render submission,
            // excludes telemetry publication, async tasks outside the callback and GPU execution.
            callbackCpu.append(performance.now() - executionStart);
            if (!telemetryFrozen && time - lastReport >= 500) reportTelemetry(time);
        }
        worker.requestAnimationFrame(frame);
    } catch (error) { fail(error); }
}

// Explicit measurement boundaries freeze the final numeric packet until the page
// captures it. Rendering continues; only periodic telemetry is paused until resume.
function reportTelemetry(time: number) {
    if (!renderer) return;
    const now = performance.timeOrigin + performance.now();
    let latestTimestamp = -Infinity;
    for (let slot = 0; slot < MAX_ENTITIES; slot++) latestTimestamp = Math.max(latestTimestamp, histories[slot].latestTimestamp);
    telemetryPacket[0] = frames; telemetryPacket[1] = frames - reportedFrames;
    telemetryPacket[2] = skipped; telemetryPacket[3] = consumed; telemetryPacket[4] = dropped;
    telemetryPacket[5] = ignoredSnapshots; telemetryPacket[6] = lifecycle.revision; telemetryPacket[7] = lifecycle.activeCount;
    telemetryPacket[8] = "world_entity_count" in renderer ? renderer.world_entity_count() : -1;
    telemetryPacket[9] = (performance.now() - resetAt) / 1000;
    telemetryPacket[10] = Number.isFinite(latestTimestamp) ? now - latestTimestamp : -1;
    telemetryPacket[11] = lifecycleCommands.length === 0 && "resources_ready" in renderer && renderer.resources_ready() ? 1 : 0;
    telemetryPacket[12] = now;
    if ("profile_ptr" in renderer) {
        if (profileView!.buffer !== inputMemory!.buffer) profileView = new Float64Array(inputMemory!.buffer, profilePointer, 6);
        telemetryPacket[13] = renderer.profile_frames();
        for (let phase = 0; phase < 6; phase++) telemetryPacket[14 + phase] = profileView![phase];
        const revision = renderer.resource_revision();
        if (revision !== resourceRevision) {
            resourceRevision = revision;
            worker.postMessage({ type: "resource-details", resources: renderer.resource_status() });
        }
    }
    for (let slot = 0; slot < MAX_ENTITIES; slot++) {
        const entity = lifecycle.entities.get(slot);
        telemetryPacket[20 + slot] = entity?.active ? entity.generation : 0;
    }
    telemetryPacket[TELEMETRY_INTERVAL_COUNT] = intervals.writeTo(telemetryPacket, TELEMETRY_INTERVAL_START);
    telemetryPacket[TELEMETRY_EXECUTION_COUNT] = executionIntervals.writeTo(telemetryPacket, TELEMETRY_EXECUTION_START);
    telemetryPacket[TELEMETRY_CPU_COUNT] = callbackCpu.writeTo(telemetryPacket, TELEMETRY_CPU_START);
    gpuTiming?.writeTo(telemetryPacket, TELEMETRY_GPU_START);
    telemetry.publish(telemetryPacket);
    reportedFrames = frames;
    lastReport = time;
}
