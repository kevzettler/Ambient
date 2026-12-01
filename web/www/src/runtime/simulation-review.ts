import { startGameRuntime, type GameSession } from './game-host';
const status = document.querySelector<HTMLPreElement>('#status')!;
const connect = document.querySelector<HTMLButtonElement>('#connect')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
const capture = document.querySelector<HTMLButtonElement>('#capture')!;
const exportCaptures = document.querySelector<HTMLButtonElement>('#export')!;
const results: any[] = [];
let nextCapture = 0, captureActive = false, pendingCapture: any, captureStarted = 0;
const predictionKeys = ['samples','inactiveFrames','epochChanges','firstEpoch','lastEpoch','maxSnapshotAgeMs','maxBacklogMs','maxPending'];
const percentile = (values: number[], p: number) => values[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;

let session: GameSession | undefined;
const health = { simulation: {}, render: {} };
const shutdown = () => { capture.disabled = true; captureActive = false; session?.stop(); session = undefined; connect.disabled = false; stop.disabled = true; };
connect.onclick = () => {
    connect.disabled = true; stop.disabled = false; health.simulation = {}; health.render = {};
    status.textContent = 'Connecting real game in independent workers…';
    const hash = import.meta.env.VITE_AMBIENT_CERT_SHA256 as string | undefined;
    const receive = (data: any) => {
        if (data.type === 'world-inspection') { showEntities(data.entities); return; }
        if (data.type === 'editor-result') { editorResult.textContent = data.message; return; }
        if (data.type === 'capture-result') {
            pendingCapture = data;
            return;
        }
        if (data.type === 'prediction-capture' && pendingCapture?.id === data.id) {
            const raw = Array.from(pendingCapture.timestampsMs) as number[];
            const intervals = raw.slice(1).map((t,i) => t-raw[i]), sorted = intervals.slice().sort((a,b)=>a-b);
            const predictionHealth = Object.fromEntries(predictionKeys.map((key,i)=>[key,data.values?.[i]]));
            const summary = { rendersPerSecond: intervals.length * 1000 / (raw[raw.length-1] - raw[0]),
                p99Ms: percentile(sorted,.99), maxMs: sorted[sorted.length-1], over25Ms: intervals.filter(v=>v>25).length,
                over33Ms: intervals.filter(v=>v>1000/30).length };
            results.push({ ...pendingCapture, timestampsMs: raw, cpuMs: Array.from(pendingCapture.cpuMs), predictionHealth, summary,
                startedUtc: new Date(captureStarted).toISOString(), width: pendingCapture.width, height: pendingCapture.height, dpr: devicePixelRatio });
            status.textContent = JSON.stringify({ invalidReason: pendingCapture.invalidReason, summary, predictionHealth, retainedCaptures: results.length },null,2);
            pendingCapture = undefined; captureActive = false; exportCaptures.disabled = false; capture.disabled = false; return;
        }
        if (data.type === 'render-status') health.render = data;
        else health.simulation = data;
        if (!captureActive) status.textContent = JSON.stringify(health, null, 2);
        capture.disabled = captureActive || !(health.simulation as any).predictionActive || !(health.render as any).resourcesReady;
        if (data.type === 'stopped' || data.type === 'error') shutdown();
    };
    session = startGameRuntime(document.getElementById('game-view')!, {
        serverUrl: 'https://127.0.0.1:9000', diagnostics: true, allowVersionMismatch: true,
        userId: new URLSearchParams(location.search).get('userId') ?? 'worker-cutover-review',
        certificateHash: hash ? Uint8Array.from(hash.match(/../g)!, byte => parseInt(byte,16)) : undefined,
        onEvent: receive,
    });
};
stop.onclick = () => { shutdown(); status.textContent = 'Stopped'; };

capture.onclick = () => {
    captureActive = true; capture.disabled = true; captureStarted = Date.now();
    status.textContent = 'Measuring actual render submissions for 15s. DevTools should be closed.';
    session?.capture(++nextCapture);
};
exportCaptures.onclick = () => {
    const blob = new Blob([JSON.stringify({ schemaVersion: 1, measurement: 'independent-worker actual render submissions, not display FPS', results },null,2)],{type:'application/json'});
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = 'wingrivals-worker-captures.json'; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
};

const entitySelect = document.querySelector<HTMLSelectElement>('#entities')!;
const entityData = document.querySelector<HTMLPreElement>('#entity-data')!;
const editorResult = document.querySelector<HTMLPreElement>('#editor-result')!;
let inspected: any[] = [];
function showEntities(entities: any[]) {
    inspected = entities;
    const selected = entitySelect.value; entitySelect.replaceChildren();
    for (const [id,name] of entities) { const option = new Option(`${name} (${id})`,id); entitySelect.add(option); }
    if (entities.some(([id])=>id===selected)) entitySelect.value = selected;
    entitySelect.dispatchEvent(new Event('change'));
}
entitySelect.onchange = () => {
    const row = inspected.find(([id])=>id===entitySelect.value);
    // serde_wasm_bindgen represents ECS maps as Map rather than plain objects.
    // Put gameplay/lifecycle values before large matrices in the inspector.
    const data = row?.[2];
    const entries = data instanceof Map ? [...data.entries()] : Object.entries(data ?? {});
    const priority = (key: string) => /::(user_id|current_hit_points|is_dead|visible|translation|hitpoints_owner_id|spawn_parent)$/.test(key) ? 0 : 1;
    entries.sort(([a],[b]) => priority(a)-priority(b));
    entityData.textContent = JSON.stringify(row ? [row[0],row[1],Object.fromEntries(entries)] : row,
        (_key,value)=>value instanceof Map ? Object.fromEntries(value) : value,2);
};
document.querySelector<HTMLButtonElement>('#inspect')!.onclick = () => session?.inspect();
document.querySelector<HTMLButtonElement>('#apply-diff')!.onclick = () => {
    try { session?.applyWorldDiff(JSON.parse(document.querySelector<HTMLTextAreaElement>('#diff')!.value)); }
    catch (error) { editorResult.textContent = String(error); }
};
