// Real replicated game + guest worker. No renderer and no synthetic scene.
import { GAME_VERSION } from './game-protocol';
import { denyGpuRequests } from './gpu-policy';
import { TripleBuffer } from '../worker-probe/triple-buffer';
import { GameInputConsumer } from './game-input';
import { WasmSnapshot } from '../worker-probe/wasm-snapshot';
import type { WorkerSimulation } from 'ambient_web';
let simulation: WorkerSimulation | undefined;
let ticker: ReturnType<typeof setInterval> | undefined;
let reporting: ReturnType<typeof setInterval> | undefined;
let started = false, ticks = 0, localEditor = false;
let drainInput: (() => void) | undefined;
let beginCapture: (() => void) | undefined, endCapture: (() => Float64Array) | undefined;
const stop = () => {
    clearInterval(ticker); clearInterval(reporting);
    simulation?.free(); simulation = undefined;
};
const fail = (error: unknown) => {
    // A WASM trap can leave its binding borrowed. Report the original failure
    // before the host terminates this realm; do not reenter Rust to free it.
    clearInterval(ticker); clearInterval(reporting);
    self.postMessage({ type: 'error', actor: 'simulation', message: String(error), stack: error instanceof Error ? error.stack : undefined });
};
denyGpuRequests(navigator, 'game-simulation', fail);
self.onmessage = ({ data }) => {
    if (data.type === 'inspect-world' || data.type === 'apply-world-diff') {
        if (!localEditor || !simulation) return;
        try {
            if (data.type === 'inspect-world') self.postMessage({ type: 'world-inspection', entities: simulation.inspect_entities() });
            else void simulation.apply_world_diff(data.diff).then(
                () => self.postMessage({ type: 'editor-result', message: 'Server diff applied' }),
                error => self.postMessage({ type: 'editor-result', message: String(error) }));
        } catch (error) { self.postMessage({ type: 'editor-result', message: String(error) }); }
        return;
    }
    if (data.type === 'input-wake') {
        try { drainInput?.(); } catch (error) { fail(error); }
        return;
    }
    if (data.type === 'capture-begin') { beginCapture?.(); return; }
    if (data.type === 'capture-end') {
        self.postMessage({ type: 'prediction-capture', id: data.id, values: endCapture?.() }); return;
    }
    if (data.type === 'resize') { simulation?.resize(data.width, data.height); return; }
    if (data.type === 'stop') { stop(); self.postMessage({ type: 'stopped' }); return; }
    if (data.type !== 'init' || started) return;
    started = true;
    localEditor = data.diagnostics === true && data.serverUrl === 'https://127.0.0.1:9000';
    if (data.version !== GAME_VERSION) { fail('Game protocol version mismatch'); return; }
    void (async () => {
        const wasm = await import('ambient_web');
        beginCapture = () => { wasm.runtime_review_prediction(true); };
        endCapture = () => wasm.runtime_review_prediction(false);
        simulation = await wasm.WorkerSimulation.connect(data.serverUrl, data.userId,
            data.certificateHash, data.width, data.height, data.allowVersionMismatch === true);
        const floats = simulation.snapshot_floats();
        if (floats !== data.floats) throw new Error('Real game snapshot layout mismatch');
        const publisher = new TripleBuffer(data.buffers, floats);
        const snapshot = new WasmSnapshot(wasm.worker_mirror_memory(), simulation.snapshot_ptr(), floats);
        const lifecyclePort = data.lifecyclePort as MessagePort;
        lifecyclePort.onmessage = ({ data }) => {
            if (data.type === 'layout') simulation?.apply_layout(data.slot, data.generation, data.width, data.height);
        }; lifecyclePort.start();
        let revision = 0, acceptsInput = false;
        const input = new GameInputConsumer(data.input);
        const edge = (code: number, pressed: boolean) => simulation!.input_edge(code, pressed);
        const focus = (focused: boolean) => simulation!.input_focus(focused);
        drainInput = () => {
            acceptsInput ||= simulation!.prediction_active();
            if (acceptsInput) input.drain(edge, focus);
        };
        ticker = setInterval(() => {
            try {
                drainInput!();
                simulation!.input_cursor(input.x, input.y);
                simulation!.tick(performance.timeOrigin + performance.now());
                const nextRevision = simulation!.presentation_revision();
                if (nextRevision !== revision) {
                    // Only entity/resource lifecycle allocates and uses reliable messages.
                    const changes = simulation!.drain_lifecycle();
                    for (const change of changes) lifecyclePort.postMessage(change);
                    revision = nextRevision;
                }
                publisher.publish(snapshot.current()); ticks++;
            } catch (error) { fail(error); }
        }, 1000 / 60);
        if (data.diagnostics) reporting = setInterval(() => {
            if (simulation) self.postMessage({ type: 'status', ticks,
                entities: simulation.entity_count(), predictionActive: simulation.prediction_active(), presentationRevision: simulation.presentation_revision(), inputOverflows: input.overflows });
        }, 1000);
        self.postMessage({ type: 'connected', gpuPolicy: 'denied', contentBaseUrl: simulation.content_base_url() });
    })().catch(fail);
};
self.addEventListener('unhandledrejection', event => fail(event.reason));
