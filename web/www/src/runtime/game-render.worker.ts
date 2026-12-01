// Sole GPU owner for real game presentation. Receives no network payloads.
import { GameCapture } from './game-capture';
import { observeRenderDevice } from './gpu-policy';
import { TripleBuffer } from '../worker-probe/triple-buffer';
import { SnapshotHistory } from '../worker-probe/protocol';
import { LifecycleState, type LifecycleMessage } from '../worker-probe/lifecycle';
import { CommandQueue } from '../worker-probe/command-queue';
import { WasmFrameInput } from '../worker-probe/wasm-frame-input';
import type { GameRenderer } from 'ambient_web';
import { GAME_VERSION, GAME_ENTITIES as MAX, GAME_FLOATS as FLOATS, GAME_RENDER_FLOATS as RENDER_FLOATS, GAME_CAMERA as CAMERA, gameOffset, writeGameFrame } from './game-protocol';
const latest = new Float64Array(FLOATS), state = new Float32Array(RENDER_FLOATS), poses = new Float32Array(MAX * 8);
const histories = Array.from({ length: MAX }, () => new SnapshotHistory());
const lifecycle = new LifecycleState(), commands = new CommandQueue<LifecycleMessage>();
const host = self as unknown as { postMessage: (value: unknown) => void; requestAnimationFrame: (callback: (time: number) => void) => void };
let renderer: GameRenderer | undefined, input: WasmFrameInput, snapshots: TripleBuffer;
let lifecyclePort: MessagePort, layoutRevision = 0;
let diagnostics = false, ready = false, width = 0, height = 0;
let initialized = false, frames = 0, sequence = 0, cameraPresent = false, lastReport = 0;
let resize: { width: number; height: number } | undefined;
const fail = (error: unknown) => host.postMessage({ type: 'error', actor: 'render', message: String(error) });
const capture = new GameCapture();
const ownership = observeRenderDevice(navigator, fail);
const now = () => performance.now();
function apply(message: LifecycleMessage) {
    if (!renderer) throw new Error('Game renderer unavailable');
    if (!lifecycle.apply(message)) return;
    histories[message.slot].clear();
    if (message.type === 'spawn') renderer.spawn_entity(message.slot, new Float32Array(message.scale),
        new Float32Array(message.color), message.modelUrl ?? undefined, message.primitive, new Float32Array(message.primitiveParams ?? [0, 0, 0]), message.ui ?? null);
    else renderer.despawn_entity(message.slot);
}
function frame(time: number) {
    const began = capture.active ? performance.now() : 0;
    try {
        commands.drain(apply, now);
        if (resize) { width = resize.width; height = resize.height; renderer!.resize(width, height); resize = undefined; }
        if (snapshots.readLatestInto(latest)) {
            sequence = latest[1];
            for (let slot = 0; slot < CAMERA; slot++) {
                if (lifecycle.matches(latest, slot, gameOffset(slot))) histories[slot].append(latest, slot, gameOffset(slot));
                else if (latest[gameOffset(slot) + 9] === 0) histories[slot].clear();
            }
            cameraPresent = latest[gameOffset(CAMERA) + 9] === 1;
            if (cameraPresent) histories[CAMERA].append(latest, CAMERA, gameOffset(CAMERA));
        }
        // One simulation tick of presentation interpolation; remote network history
        // is already resolved by the simulation actor. Rendering never waits for it.
        const target = performance.timeOrigin + performance.now() - 1000 / 60;
        for (let slot = 0; slot < MAX; slot++) histories[slot].sample(slot, target, poses);
        writeGameFrame(latest, poses, state);
        input.write(state);
        if (cameraPresent && renderer!.frame_from_input(time / 1000, CAMERA, latest[FLOATS - 2], latest[FLOATS - 1])) {
            frames++;
            if (capture.active) capture.record(performance.now(), performance.now() - began);
        }
        const currentLayout = renderer!.layout_revision();
        if (currentLayout !== layoutRevision) {
            for (const metric of renderer!.drain_layout_metrics()) {
                const source = lifecycle.entities.get(metric.slot);
                if (source?.active) lifecyclePort.postMessage({ type: 'layout', slot: metric.slot, generation: source.generation,
                    width: metric.width, height: metric.height });
            }
            layoutRevision = currentLayout;
        }
        if (capture.active && capture.expired(performance.now())) {
            const result = capture.end(performance.now());
            self.postMessage({ ...result, width, height, roots: lifecycle.activeCount, layoutRevision, resourcesReady: renderer!.resources_ready(), gpuDevices: ownership.devices },
                { transfer: [result.timestampsMs.buffer, result.cpuMs.buffer] });
        }
        if (!ready && frames > 0 && renderer!.resources_ready()) {
            ready = true; host.postMessage({ type: 'ready', actor: 'render', gpuDevices: ownership.devices });
        }
        if (diagnostics && performance.now() - lastReport >= 1000) {
            host.postMessage({ type: 'render-status', frames, snapshotSequence: sequence, entities: renderer!.world_entity_count(),
                roots: lifecycle.activeCount, layoutRevision, resourcesReady: renderer!.resources_ready(), gpuDevices: ownership.devices });
            lastReport = performance.now();
        }
        host.requestAnimationFrame(frame);
    } catch (error) { fail(error); }
}
self.onmessage = ({ data }) => {
    if (data.type === 'capture-begin') { capture.begin(data.id, performance.now()); return; }
    if (data.type === 'resize') { resize = { width: data.width, height: data.height }; return; }
    if (data.type !== 'init' || initialized) return;
    initialized = true; diagnostics = data.diagnostics === true;
    width = data.canvas.width; height = data.canvas.height;
    if (data.version !== GAME_VERSION) { fail('Game protocol version mismatch'); return; }
    snapshots = new TripleBuffer(data.buffers, FLOATS);
    const port = data.lifecyclePort as MessagePort; lifecyclePort = port;
    port.onmessage = ({ data }) => { try { commands.enqueue(data); } catch (error) { fail(error); } }; port.start();
    void (async () => {
        const wasm = await import('ambient_web');
        renderer = await wasm.GameRenderer.create(data.canvas, () => {}, data.contentBaseUrl);
        if (renderer.input_floats() !== RENDER_FLOATS) throw new Error('Game render/WASM layout mismatch');
        input = new WasmFrameInput(wasm.worker_mirror_memory(), renderer.input_ptr(), RENDER_FLOATS);
        host.requestAnimationFrame(frame);
    })().catch(fail);
};
self.addEventListener('unhandledrejection', event => fail(event.reason));
