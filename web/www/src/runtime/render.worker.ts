import { observeRenderDevice } from "./gpu-policy";
// New pipeline's sole GPU owner. Does not start ClientGameState, an App window or a mirror.
import { RUNTIME_VERSION, RUNTIME_FLOATS, RENDER_FLOATS, RUNTIME_TELEMETRY_FLOATS, applyHud, validateRuntime } from './protocol';
import { MAX_ENTITIES, SnapshotHistory } from '../worker-probe/protocol';
import { TripleBuffer } from '../worker-probe/triple-buffer';
import { LifecycleState, type LifecycleMessage } from '../worker-probe/lifecycle';
import { CommandQueue } from '../worker-probe/command-queue';
import { WasmFrameInput } from '../worker-probe/wasm-frame-input';
import {
    FrameIntervals, TELEMETRY_FLOATS, TELEMETRY_INTERVAL_COUNT, TELEMETRY_INTERVAL_START,
    TELEMETRY_EXECUTION_COUNT, TELEMETRY_EXECUTION_START, TELEMETRY_CPU_COUNT, TELEMETRY_CPU_START
} from '../worker-probe/telemetry';
import type { WorkerRuntime } from 'ambient_web';
const host = self as unknown as { onmessage: (event: MessageEvent) => void; postMessage: (message: unknown) => void; requestAnimationFrame: (callback: (time: number) => void) => number };
let owner: WorkerRuntime | undefined, memory: WebAssembly.Memory, input: WasmFrameInput, stats: TripleBuffer, snapshots: TripleBuffer, port: MessagePort;
const histories = Array.from({ length: MAX_ENTITIES }, () => new SnapshotHistory());
const latest = new Float64Array(RUNTIME_FLOATS), state = new Float32Array(RENDER_FLOATS), packet = new Float64Array(RUNTIME_TELEMETRY_FLOATS);
const lifecycle = new LifecycleState(), commands = new CommandQueue<LifecycleMessage>();
const clockNow = () => performance.now();
const intervals = new FrameIntervals(), execution = new FrameIntervals(), cpu = new FrameIntervals();
let staticScene = false;
let initialized = false, visible = true, frozen = false, size: { width: number; height: number } | undefined;
let frames = 0, skipped = 0, consumed = 0, dropped = 0, sequence = 0, reported = 0, lastTime = 0, lastExecution = 0, lastReport = 0, resetAt = 0, latestAt = 0;
let profile: Float64Array, profilePtr = 0;
const fail = (error: unknown) => host.postMessage({ type: 'error', actor: 'render', message: String(error) });
const gpuOwnership = observeRenderDevice(navigator, fail);
function reset() { intervals.clear(); execution.clear(); cpu.clear(); frames = skipped = consumed = dropped = reported = 0; lastTime = lastExecution = 0; resetAt = performance.now(); owner?.reset_profile(); }
function report() {
    if (!owner) return;
    const now = performance.timeOrigin + performance.now();
    packet[0] = frames; packet[1] = frames - reported; packet[2] = skipped; packet[3] = consumed; packet[4] = dropped;
    packet[6] = lifecycle.revision; packet[7] = lifecycle.activeCount; packet[8] = owner.world_entity_count(); packet[9] = (performance.now() - resetAt) / 1000;
    packet[10] = latestAt ? now - latestAt : -1; packet[11] = commands.length === 0 && owner.resources_ready() ? 1 : 0; packet[12] = now; packet[13] = owner.profile_frames();
    if (profile.buffer !== memory.buffer) profile = new Float64Array(memory.buffer, profilePtr, 6);
    for (let i = 0;i < 6;i++)packet[14 + i] = profile[i];
    for (let slot = 0;slot < MAX_ENTITIES;slot++)packet[20 + slot] = lifecycle.entities.get(slot)?.active ? lifecycle.entities.get(slot)!.generation : 0;
    packet[TELEMETRY_INTERVAL_COUNT] = intervals.writeTo(packet, TELEMETRY_INTERVAL_START);
    packet[TELEMETRY_EXECUTION_COUNT] = execution.writeTo(packet, TELEMETRY_EXECUTION_START);
    packet[TELEMETRY_CPU_COUNT] = cpu.writeTo(packet, TELEMETRY_CPU_START);
    // Actual UI component values in this GPU-owning world, not DOM HUD substitutes.
    packet[TELEMETRY_FLOATS] = owner.hud_health(); packet[TELEMETRY_FLOATS + 1] = owner.hud_energy();
    stats.publish(packet); reported = frames; lastReport = performance.now();
}
function apply(message: LifecycleMessage) {
    if (!owner) throw new Error('Render owner unavailable');
    if (lifecycle.apply(message)) {
        histories[message.slot].clear();
        if (message.type === 'spawn') owner.spawn_entity(message.slot, new Float32Array(message.scale), new Float32Array(message.color), message.modelUrl ?? undefined);
        else owner.despawn_entity(message.slot);
    }
    port.postMessage({ type: 'ack', revision: message.revision });
}
function frame(time: number) {
    const started = performance.now();
    try {
        if (owner && visible) {
            commands.drain(apply, clockNow);
            if (size) { owner.resize(size.width, size.height); size = undefined; }
            if (snapshots.readLatestInto(latest)) {
                dropped += sequence ? Math.max(0, latest[1] - sequence - 1) : 0; sequence = latest[1]; consumed++; latestAt = latest[0];
                for (let slot = 0;slot < MAX_ENTITIES;slot++)if (lifecycle.matches(latest, slot)) histories[slot].append(latest, slot);
            }
            const target = performance.timeOrigin + performance.now() - 100;
            for (let slot = 0;slot < MAX_ENTITIES;slot++)histories[slot].sample(slot, target, state);
            applyHud(latest, state); input.write(state);
            if (owner.frame_from_input(staticScene ? 0 : time / 1000, -1, 1, .1)) frames++; else skipped++;
            if (lastTime) intervals.append(time - lastTime); lastTime = time;
            if (lastExecution) execution.append(started - lastExecution); lastExecution = started;
            cpu.append(performance.now() - started);
            if (!frozen && performance.now() - lastReport >= 250) report();
        }
        host.requestAnimationFrame(frame);
    } catch (error) { fail(error); }
}
host.onmessage = ({ data }) => {
    try {
        if (data.type === 'init' && !initialized) {
            initialized = true; staticScene = data.staticScene === true; validateRuntime(data.version, data.floats);
            snapshots = new TripleBuffer(data.buffers, RUNTIME_FLOATS); stats = new TripleBuffer(data.telemetry, RUNTIME_TELEMETRY_FLOATS);
            port = data.lifecyclePort; port.onmessage = ({ data: message }) => { try { commands.enqueue(message); } catch (error) { fail(error); } }; port.start();
            void import('ambient_web').then(async wasm => {
                if (wasm.worker_runtime_snapshot_floats() !== RUNTIME_FLOATS) throw new Error('Runtime WASM/layout mismatch');
                memory = wasm.worker_mirror_memory();
                owner = await wasm.WorkerRuntime.create(data.canvas, (message: string) => host.postMessage({ type: 'progress', message }), data.contentBaseUrl);
                input = new WasmFrameInput(memory, owner.input_ptr(), RENDER_FLOATS); profilePtr = owner.profile_ptr(); profile = new Float64Array(memory.buffer, profilePtr, 6);
                reset(); host.postMessage({ type: 'ready', actor: 'render', gpuPolicy: 'sole owner', gpuDevices: gpuOwnership.devices, version: RUNTIME_VERSION }); host.requestAnimationFrame(frame);
            }).catch(fail);
        } else if (data.type === 'resize') size = { width: data.width, height: data.height };
        else if (data.type === 'visible') { visible = data.visible; reset(); }
        else if (data.type === 'measurement-begin') { reset(); frozen = false; host.postMessage({ type: 'measurement-begun', id: data.id }); }
        else if (data.type === 'measurement-end') { frozen = true; report(); host.postMessage({ type: 'measurement-ended', id: data.id }); }
        else if (data.type === 'measurement-resume') frozen = false;
    } catch (error) { fail(error); }
};
self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => fail(event.reason));
