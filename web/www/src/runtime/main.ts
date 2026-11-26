// Independent bootstrap: deliberately no ambient_web import and no legacy App startup.
import { denyGpuRequests } from './gpu-policy';
import { RUNTIME_VERSION, RUNTIME_FLOATS, RUNTIME_TELEMETRY_FLOATS, INPUT_LEFT, INPUT_RIGHT, INPUT_FORWARD, INPUT_BACK } from './protocol';
import { createBuffers, TripleBuffer } from '../worker-probe/triple-buffer';
import { decodeTelemetry, TELEMETRY_FLOATS } from '../worker-probe/telemetry';
import { AllocationComparison } from '../worker-probe/allocation-comparison';
import { readRenderSize } from '../worker-probe/probe-size';
const status = document.querySelector<HTMLElement>('#status')!, progress = document.querySelector<HTMLElement>('#progress')!, ownership = document.querySelector<HTMLElement>('#ownership')!;
const canvas = document.querySelector<HTMLCanvasElement>('#scene')!, sampleButton = document.querySelector<HTMLButtonElement>('#sample')!, exportButton = document.querySelector<HTMLButtonElement>('#export')!;
let simulation: Worker | undefined, render: Worker | undefined, timer: ReturnType<typeof setInterval> | undefined, comparison: AllocationComparison | undefined, observer: ResizeObserver | undefined;
let flags = 0, stopped = false;
let clearInput = () => { };
function stop(message: string) { if (stopped) return; stopped = true; comparison?.cancel(message); clearInterval(timer); observer?.disconnect(); clearInput(); simulation?.terminate(); render?.terminate(); status.textContent = message; sampleButton.disabled = true; document.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true; }); }
try {
    denyGpuRequests(navigator, 'main', stop);
    if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined' || !canvas.transferControlToOffscreen) throw new Error('Runtime requires isolation headers and OffscreenCanvas');
    const inputBuffer = new SharedArrayBuffer(4), input = new Int32Array(inputBuffer);
    clearInput = () => { flags = 0; Atomics.store(input, 0, 0); };
    const params = new URLSearchParams(location.search), roots = Number(params.get('roots') ?? 16), scene = params.get('scene') ?? 'cubes';
    if (!Number.isInteger(roots) || roots < 1 || roots > 256 || !['cubes', 'model'].includes(scene)) throw new Error('Use roots=1..256 and scene=cubes|model');
    const staticScene = params.get('static') === '1';
    if (staticScene) canvas.style.height = '439px';
    const fixed = readRenderSize(params), dimensions = () => fixed ?? { width: Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio)), height: Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio)) };
    let size = dimensions(); canvas.width = size.width; canvas.height = size.height;
    const buffers = createBuffers(RUNTIME_FLOATS), telemetryBuffers = createBuffers(RUNTIME_TELEMETRY_FLOATS), reader = new TripleBuffer(telemetryBuffers, RUNTIME_TELEMETRY_FLOATS), packet = new Float64Array(RUNTIME_TELEMETRY_FLOATS);
    let simReady = false, renderReady = false, observedDevices = 0, latest: ReturnType<typeof decodeTelemetry> | undefined;
    const capture = () => { reader.readLatestInto(packet); return { ...decodeTelemetry(packet, performance.timeOrigin + performance.now()), hud: { health: packet[TELEMETRY_FLOATS], energy: packet[TELEMETRY_FLOATS + 1] } }; };
    const updateControls = () => { for (const id of ['damage','heal','stall']) document.querySelector<HTMLButtonElement>(`#${id}`)!.disabled = !simReady || !renderReady || stopped; const ready = simReady && renderReady && latest?.modelsReady && latest.activeCount === roots && latest.age !== null && latest.age < 1000; sampleButton.disabled = !ready || !!comparison?.running || !!comparison?.coolingDown; exportButton.disabled = !comparison?.results.length || !!comparison?.running; };
    simulation = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' }); render = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
    for (const actor of [simulation, render]) actor.onerror = event => stop(event.message);
    comparison = new AllocationComparison({
        send: (actor, message) => (actor === 'producer' ? simulation : render)?.postMessage(message), capture,
        context: () => `runtime-v${RUNTIME_VERSION}; static=${staticScene}; ${scene}; ${roots} roots; ${dimensions().width}x${dimensions().height} px; native HUD; single GPU owner`,
        update: message => { progress.textContent = message; updateControls(); document.querySelector<HTMLElement>('#samples')!.textContent = JSON.stringify(comparison!.results.map(r => ({ frames: r.stats.frames, seconds: r.stats.seconds, callbackHz: r.stats.budget.callbackHz, executionP99Ms: r.stats.execution.p99, executionMaxMs: r.stats.execution.max })), null, 2); },
    });
    const receive = (actor: 'simulation' | 'render', data: any) => {
        if (data.type === 'error') { stop(`${actor}: ${data.message}`); return; }
        if (data.type === 'ready') {
            if (actor === 'simulation') simReady = true; else { if (data.gpuDevices !== 1) { stop('Expected exactly one render device'); return; } observedDevices = data.gpuDevices; renderReady = true; }
            ownership.textContent = `GPU owner: render worker (${renderReady ? 'ready' : 'starting'}). Main and simulation GPU adapter requests are forbidden. Simulation ${simReady ? 'ready' : 'starting'}. No legacy client, source renderer, mirror or popup.`;
        }
        if (data.type === 'progress') progress.textContent = data.message;
        if (actor === 'render') comparison!.receive('render', data);
        updateControls();
    };
    simulation.onmessage = ({ data }) => receive('simulation', data); render.onmessage = ({ data }) => receive('render', data);
    const channel = new MessageChannel();
    const offscreen = canvas.transferControlToOffscreen();
    render.postMessage({ type: 'init', version: RUNTIME_VERSION, floats: RUNTIME_FLOATS, canvas: offscreen, staticScene, buffers, telemetry: telemetryBuffers, contentBaseUrl: new URL('/worker-assets/', location.href).href, lifecyclePort: channel.port1 }, [offscreen, channel.port1]);
    simulation.postMessage({ type: 'init', version: RUNTIME_VERSION, floats: RUNTIME_FLOATS, buffers, input: inputBuffer, roots, staticScene, modelUrl: scene === 'model' ? new URL('/worker-assets/fighter01.glb/models/main.json', location.href).href : undefined, lifecyclePort: channel.port2 }, [channel.port2]);
    sampleButton.onclick = () => { if (!latest) return; try { comparison!.start('baseline', capture()); } catch (error) { progress.textContent = String(error); } };
    exportButton.onclick = () => {
        const data = { schemaVersion: 1, pipeline: 'independent-worker-runtime', version: RUNTIME_VERSION, scene, roots, staticScene, fixture: staticScene && scene === 'cubes' ? 'static-cubes-native-hud-v1' : undefined, dimensions: dimensions(), ownership: { gpu: 'render-worker', gpuDevices: observedDevices, main: 'GPU requests denied', simulation: 'GPU requests denied', legacyClientStarted: false }, measurement: 'worker callback timing; not presentation', userAgent: navigator.userAgent, devicePixelRatio, exportedAt: new Date().toISOString(), samples: comparison!.results };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), link = document.createElement('a'); link.href = url; link.download = 'ambient-runtime-results.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    for (const [id, type] of [['damage', 'damage'], ['heal', 'restore-health'], ['stall', 'stall']]) document.querySelector<HTMLButtonElement>(`#${id}`)!.onclick = () => { comparison?.cancel('Simulation control changed; sample discarded'); simulation?.postMessage({ type }); };
    const keys: Record<string, number> = { a: INPUT_LEFT, d: INPUT_RIGHT, w: INPUT_FORWARD, s: INPUT_BACK };
    function key(event: KeyboardEvent, down: boolean) { const bit = keys[event.key.toLowerCase()]; if (staticScene || !bit || event.metaKey || event.ctrlKey || event.altKey) return; event.preventDefault(); comparison?.cancel('Input changed; sample discarded'); flags = down ? flags | bit : flags & ~bit; Atomics.store(input, 0, flags); }
    window.addEventListener('keydown', event => key(event, true)); window.addEventListener('keyup', event => key(event, false));
    window.addEventListener('blur', () => { flags = 0; Atomics.store(input, 0, 0); });
    const resize = () => { const next = dimensions(); if (next.width === size.width && next.height === size.height) return; comparison?.cancel('Canvas resized; sample discarded'); size = next; render?.postMessage({ type: 'resize', ...size }); };
    observer = new ResizeObserver(resize); observer.observe(canvas); window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', () => { comparison?.cancel('Visibility changed; sample discarded'); flags = 0; Atomics.store(input, 0, 0); render?.postMessage({ type: 'visible', visible: !document.hidden }); });
    render.postMessage({ type: 'visible', visible: !document.hidden });
    timer = setInterval(() => {
        if (reader.readLatestInto(packet)) {
            latest = decodeTelemetry(packet, performance.timeOrigin + performance.now()); updateControls();
            status.textContent = `${latest.activeCount} roots / ${latest.worldEntities} ECS entities; assets ${latest.modelsReady ? 'ready' : 'loading'}; snapshot age ${latest.age?.toFixed(0) ?? 'waiting'} ms\nNative HUD: health ${packet[TELEMETRY_FLOATS].toFixed(2)}, energy ${packet[TELEMETRY_FLOATS + 1].toFixed(2)}\n${latest.frames} rendered frames; ${latest.skipped} surface skips; callbacks ${latest.budget.callbackHz?.toFixed(2) ?? 'n/a'} Hz\nExecution p99/max ${latest.execution.p99.toFixed(2)}/${latest.execution.max.toFixed(2)} ms; callback CPU p99 ${latest.callbackCpu.p99.toFixed(2)} ms\nCallback intervals over 16.667/33.333 ms: ${latest.budget.overBudget}/${latest.budget.overTwoBudgets}. Presentation unmeasured.`;
        }
    }, 500);
    window.addEventListener('pagehide', () => stop('Runtime closed'), { once: true });
} catch (error) { stop(String(error)); }
