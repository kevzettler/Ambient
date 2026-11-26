import { denyGpuRequests } from './gpu-policy';
import { RUNTIME_VERSION, RUNTIME_FLOATS, validateRuntime, INPUT_LEFT, INPUT_RIGHT, INPUT_FORWARD, INPUT_BACK } from './protocol';
import { TripleBuffer, type SnapshotBuffers } from '../worker-probe/triple-buffer';
import { WasmSnapshot } from '../worker-probe/wasm-snapshot';
import type { WorkerRuntimeGame } from 'ambient_web';
const host = self as unknown as { onmessage: (event: MessageEvent) => void; postMessage: (message: unknown) => void };
const fail = (error: unknown) => host.postMessage({ type: 'error', actor: 'simulation', message: String(error) });
denyGpuRequests(navigator, 'simulation', fail);
let game: WorkerRuntimeGame | undefined, initialized = false, revision = 0, acknowledged = 0, sequence = 0, stallUntil = 0;
host.onmessage = ({ data }) => {
    try {
        if (data.type === 'init' && !initialized) {
            initialized = true;
            validateRuntime(data.version, data.floats);
            if (!Number.isInteger(data.roots) || data.roots < 1 || data.roots > 256 || !(data.input instanceof SharedArrayBuffer) || data.input.byteLength !== 4) throw new Error('Invalid simulation initialization');
            const writer = new TripleBuffer(data.buffers as SnapshotBuffers, RUNTIME_FLOATS), input = new Int32Array(data.input as SharedArrayBuffer);
            const port = data.lifecyclePort as MessagePort;
            port.onmessage = ({ data: ack }) => { if (ack.type === 'ack') acknowledged = Math.max(acknowledged, ack.revision); }; port.start();
            void import('ambient_web').then(wasm => {
                if (wasm.worker_runtime_snapshot_floats() !== RUNTIME_FLOATS) throw new Error('Runtime WASM/layout mismatch');
                game = wasm.WorkerRuntimeGame.create();
                game.set_static_scene(data.staticScene === true);
                const snapshot = new WasmSnapshot(wasm.worker_mirror_memory(), game.snapshot_ptr(), RUNTIME_FLOATS);
                for (let slot = 0;slot < data.roots;slot++) {
                    const message = game.spawn_entity(slot, slot === 0 && data.modelUrl ? data.modelUrl : undefined);
                    revision = message.revision; port.postMessage(message);
                }
                setInterval(() => {
                    try {
                        if (!game || performance.now() < stallUntil) return;
                        const flags = Atomics.load(input, 0);
                        game.set_movement((flags & INPUT_RIGHT ? 1 : 0) - (flags & INPUT_LEFT ? 1 : 0), (flags & INPUT_FORWARD ? 1 : 0) - (flags & INPUT_BACK ? 1 : 0));
                        game.tick_in_place(performance.timeOrigin + performance.now(), sequence + 1);
                        if (acknowledged !== revision) return;
                        sequence++; writer.publish(snapshot.current());
                    } catch (error) { fail(error); }
                }, 1000 / 30);
                host.postMessage({ type: 'ready', actor: 'simulation', gpuPolicy: 'denied', version: RUNTIME_VERSION });
            }).catch(fail);
        } else if (data.type === 'damage') game?.damage();
        else if (data.type === 'restore-health') game?.restore_health();
        else if (data.type === 'stall') stallUntil = performance.now() + 2000;
    } catch (error) { fail(error); }
};
self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => fail(event.reason));
