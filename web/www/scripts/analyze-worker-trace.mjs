import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node scripts/analyze-worker-trace.mjs <trace.json[.gz]> <summary.json>');
const bytes = await readFile(input);
const trace = JSON.parse((input.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8'));
const events = trace.traceEvents;
if (!Array.isArray(events)) throw new Error('Missing traceEvents');
const marks = events.filter(e => /^ambient-pressure:.*:start$/.test(e.name ?? ''));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? null;
const summary = { schemaVersion: 1, traceSha256: createHash('sha256').update(bytes).digest('hex'), eventCount: events.length,
    interpretation: 'Trace event wall durations and actual callback start intervals. Instrumented runs; no one-to-one OffscreenCanvas presentation or GPU completion attribution.', windows: [] };
for (const mark of marks) {
    const endName = mark.name.replace(/:start$/, ':end');
    const end = events.find(e => e.name === endName && e.pid === mark.pid && e.tid === mark.tid && e.ts >= mark.ts);
    if (!end) throw new Error(`Incomplete pressure window: ${mark.name}`);
    const inWindow = events.filter(e => e.ts >= mark.ts && e.ts <= end.ts);
    const workers = events.filter(e => e.name === 'TracingSessionIdForWorker').map(e => ({ pid: e.pid, tid: e.args?.data?.workerThreadId, url: e.args?.data?.url }));
    const threads = new Map();
    for (const worker of workers) threads.set(`${worker.pid}:${worker.tid}`, worker);
    const main = events.find(e => e.name === 'thread_name' && e.pid === mark.pid && e.args?.name === 'CrRendererMain');
    if (main) threads.set(`${main.pid}:${main.tid}`, { pid: main.pid, tid: main.tid, url: 'main page' });
    const window = { marker: mark.name, durationMs: (end.ts - mark.ts) / 1000, pressureThread: { pid: mark.pid, tid: mark.tid }, threads: [], compositorEvents: {} };
    for (const thread of threads.values()) {
        const own = inWindow.filter(e => e.pid === thread.pid && e.tid === thread.tid);
        const gc = {};
        // Top-level scopes only; never sum nested V8 detail events into these totals.
        for (const name of ['MinorGC', 'MajorGC', 'V8.GCIncrementalMarking']) {
            const found = own.filter(e => e.name === name && e.ph === 'X');
            gc[name] = { count: found.length, maxWallMs: Math.max(0, ...found.map(e => e.dur / 1000)), totalWallMs: found.reduce((s, e) => s + e.dur / 1000, 0) };
        }
        const heap = own.filter(e => e.name === 'UpdateCounters').map(e => e.args?.data?.jsHeapSizeUsed).filter(Number.isFinite);
        const callbacks = own.filter(e => e.name === 'FireAnimationFrame' && e.ph === 'X').sort((a, b) => a.ts - b.ts);
        const intervals = callbacks.slice(1).map((e, i) => (e.ts - callbacks[i].ts) / 1000);
        window.threads.push({ ...thread, role: thread.url?.includes("producer.worker") ? "producer" : thread.url?.includes("render.worker") ? "render" : "page", gc, sampledJsHeapBytes: heap.length ? { min: Math.min(...heap), max: Math.max(...heap) } : null,
            callbackExecution: { count: callbacks.length, startIntervalP99Ms: percentile(intervals, .99), startIntervalMaxMs: intervals.length ? Math.max(...intervals) : null,
                startIntervalsOverBudget: intervals.filter(x => x > 1000 / 60).length, startIntervalsOverBudgetPlus1: intervals.filter(x => x > 1000 / 60 + 1).length,
                maxEventWallMs: callbacks.length ? Math.max(...callbacks.map(e => e.dur / 1000)) : null } });
    }
    for (const event of inWindow) {
        if (event.name === 'AnimationFrame::Presentation') window.compositorEvents.presentationEvents = (window.compositorEvents.presentationEvents ?? 0) + 1;
        if (event.name === 'PipelineReporter' && event.ph === 'b') {
            const state = event.args?.frame_reporter?.state ?? 'unknown';
            window.compositorEvents[state] = (window.compositorEvents[state] ?? 0) + 1;
        }
    }
    summary.windows.push(window);
}
await writeFile(output, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`Analyzed ${summary.eventCount} events across ${summary.windows.length} marked windows. Presentation attribution remains unverified.`);
