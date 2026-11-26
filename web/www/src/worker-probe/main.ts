import { freezeSourceDiagnostics } from "./source-diagnostics";
import { uiCpuDelta } from "./ui-cpu-profile";
import { readRenderSize } from "./probe-size";
import { SOURCE_ROOTS, SOURCE_CAMERA_SLOT } from "./source-layout";
import { MAX_ENTITIES } from "./protocol";
import { ComparisonSuite } from "./comparison-suite";
import { AllocationComparison, type ComparisonTarget } from "./allocation-comparison";
import { createBuffers, TripleBuffer } from "./triple-buffer";
import { decodeTelemetry, TELEMETRY_FLOATS } from "./telemetry";
export interface ProbeOptions {
    mode?: "scene" | "raw";
    sourceMode?: "fixture" | "replicated";
    topology?: "same-window-client";
    connectSource?: (port: MessagePort) => void;
}
export function mountWorkerProbe(root: HTMLElement, options: ProbeOptions = {}): () => void {
    const listeners: (() => void)[] = [];
    const listen = (target: Window | Document, event: string, callback: () => void) => {
        target.addEventListener(event, callback);
        listeners.push(() => target.removeEventListener(event, callback));
    };
    let resize: ResizeObserver | undefined;
    const mode = options.mode ?? (new URLSearchParams(location.search).get("renderer") === "scene" ? "scene" : "raw");
    const gpuTimingRequested = new URLSearchParams(location.search).get("gpuTiming") === "1";
    const sourceMode = options.sourceMode ?? (new URLSearchParams(location.search).get("source") === "replicated" ? "replicated" : "fixture");
    const topology = options.topology ?? (sourceMode === "replicated" ? "popup-client" : "standalone-fixture");
    const sourceToggle = root.querySelector<HTMLInputElement>("#source-rendering")!;
    sourceToggle.closest("label")!.style.display = sourceMode === "replicated" && mode === "scene" ? "inline-flex" : "none";
    const sourceInfo = root.querySelector<HTMLElement>("#source-info")!;
    sourceInfo.textContent = sourceMode === "replicated" ? "Replicated mirror: enable ?workerMirror=1 on the normal client at this same origin. Models/cubes and a perspective camera are mirrored; gameplay and UI stay in the normal client." : "Local fixture producer. Model loading includes wall-time and attachment CPU measurements.";
    root.querySelector<HTMLElement>("#fixture-population")!.style.display = sourceMode === "fixture" ? "" : "none";
    root.querySelector<HTMLButtonElement>('[data-producer-command="populate"]')!.hidden = sourceMode !== "fixture";
    const fixtureCount = root.querySelector<HTMLSelectElement>("#fixture-root-count")!;
    const canvas = root.querySelector<HTMLCanvasElement>("#scene")!;
    const status = root.querySelector<HTMLElement>("#status")!;
    const stall = root.querySelector<HTMLButtonElement>("#stall")!;
    const sourceStall = root.querySelector<HTMLButtonElement>("#source-stall")!;
    sourceStall.hidden = sourceMode !== "replicated";
    const replayToggle = root.querySelector<HTMLInputElement>("#pose-replay")!;
    replayToggle.closest("label")!.style.display = sourceMode === "replicated" ? "inline-flex" : "none";
    const replayInfo = root.querySelector<HTMLElement>("#pose-replay-info")!;
    let poseReplay = { active: false, pending: false, id: 0, capturedAtEpochMs: 0, sourceSequence: 0, descriptorRevision: -1, checksum: 0, fovy: 0, near: 0 };
    const poseReplayHistory: (typeof poseReplay & { atEpochMs: number })[] = [];
    const lifecycleButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-producer-command]")];
    const retention = root.querySelector<HTMLSelectElement>("#pressure-retention")!;
    const comparisonButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-comparison]")];
    const cancelComparison = root.querySelector<HTMLButtonElement>("#cancel-comparison")!;
    const comparisonStatus = root.querySelector<HTMLElement>("#comparison-status")!;
    const comparisonResults = root.querySelector<HTMLElement>("#comparison-results")!;
    const suiteButton = root.querySelector<HTMLButtonElement>("#comparison-suite")!;
    const exportButton = root.querySelector<HTMLButtonElement>("#export-comparison")!;
    root.querySelector<HTMLElement>("#allocation-comparison")!.hidden = mode !== "scene";
    if (sourceMode === "replicated") {
        comparisonButtons.forEach(button => { button.hidden = button.dataset.comparison !== "baseline"; });
        retention.parentElement!.style.display = "none";
        suiteButton.hidden = true;
        root.querySelector<HTMLElement>("#comparison-actions")!.append(sourceStall, replayToggle.closest("label")!);
        root.querySelector<HTMLElement>("#comparison-description")!.textContent = "Live mirror sample: keep scene, canvas, interpolation and source 3D setting fixed for 15 seconds. This measures callbacks and synchronous CPU; optional gpuTiming=1 adds sparse GPU encoder queries. Display presentation remains unmeasured.";
    }
    root.querySelector<HTMLElement>("#comparison-actions")!.style.cssText = "position:fixed;top:8px;right:8px;z-index:10;background:#142638;padding:4px 8px;border:1px solid #435267;max-width:calc(100vw - 32px)";
    let sourceRenderingState = true;
    let sourceWork = { mode: 0, requestedMode: 0, gpuSyncFrames: 0, uiFrames: 0, uiCpuProfile: [] as number[] };
    const sourceWorkHistory: (typeof sourceWork & { atEpochMs: number })[] = [];
    let diagnosticSequence = 0;
    let diagnostic: { id: number; elapsedMs?: number; revision: number; context: string } | undefined;
    let diagnosticTimer: ReturnType<typeof setTimeout> | undefined;
    const sourceDiagnostics: { elapsedMs: number; stats: ReturnType<typeof decodeTelemetry>; context: string }[] = [];
    const sourceDiagnosticText = root.querySelector<HTMLElement>("#source-diagnostic")!;
    function cancelDiagnostic(reason: string) {
        if (!diagnostic) return;
        diagnostic = undefined; clearTimeout(diagnosticTimer);
        render?.postMessage({ type: "measurement-resume" }); sourceDiagnosticText.textContent = reason;
    }
    let suite: ComparisonSuite | undefined;
    let comparison: AllocationComparison | undefined;
    let producer: Worker | undefined;
    let render: Worker | undefined;
    let telemetryTimer: ReturnType<typeof setInterval> | undefined;
    function stop(message: string) {
        cancelDiagnostic(message);
        suite?.cancel("Worker stopped; suite discarded");
        comparison?.cancel("Worker stopped; sample discarded");
        suiteButton.disabled = true; exportButton.disabled = true;
        comparisonButtons.forEach(button => { button.disabled = true; }); cancelComparison.disabled = true;
        status.textContent = message;
        stall.disabled = true; sourceStall.disabled = true;
        sourceToggle.disabled = true;
        lifecycleButtons.forEach(button => { button.disabled = true; });
        clearInterval(telemetryTimer);
        producer?.terminate(); render?.terminate();
    }
    try {
        if (!crossOriginIsolated || typeof SharedArrayBuffer === "undefined") throw new Error("Shared memory requires COOP/COEP isolation headers.");
        if (!canvas.transferControlToOffscreen) throw new Error("OffscreenCanvas is unavailable.");
        if (!("gpu" in navigator)) throw new Error("WebGPU is unavailable. Open this page in a WebGPU-capable browser on localhost or HTTPS.");
        const buffers = createBuffers();
        const telemetryBuffers = createBuffers(TELEMETRY_FLOATS);
        const telemetry = new TripleBuffer(telemetryBuffers, TELEMETRY_FLOATS);
        const telemetryPacket = new Float64Array(TELEMETRY_FLOATS);
        let resources: { slot: number; status: string; load_wall_ms: number; attach_cpu_ms: number }[] = [];
        const fixedSize = readRenderSize(new URLSearchParams(location.search));
        const dimensions = () => fixedSize ?? ({
            width: Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio)),
            height: Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio)),
        });
        const initial = dimensions();
        canvas.width = initial.width; canvas.height = initial.height;
        producer = new Worker(new URL("./producer.worker.ts", import.meta.url), { type: "module" });
        render = new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
        for (const worker of [producer, render]) worker.onerror = event => stop(`Worker failed: ${event.message}`);
        let producerReady = false;
        let renderReady = false;
        let latestStats: ReturnType<typeof decodeTelemetry> | undefined;
        const updateControls = () => {
            const sampling = !!comparison?.running || !!suite?.active || !!diagnostic;
            replayToggle.disabled = sampling || !producerReady || !renderReady || !latestStats?.modelsReady || sourceMode !== "replicated";
            stall.disabled = !(producerReady && renderReady) || sampling;
            const canSample = producerReady && renderReady && !poseReplay.pending && sourceWork.mode === sourceWork.requestedMode && latestStats?.modelsReady && latestStats.activeCount > 0 && latestStats.age !== null && latestStats.age < 1000 && mode === "scene";
            sourceStall.disabled = stall.disabled || sourceMode !== "replicated" || !canSample;
            comparisonButtons.forEach(button => { button.disabled = !canSample || sampling || !!comparison?.coolingDown || (sourceMode !== "fixture" && button.dataset.comparison !== "baseline"); });
            suiteButton.disabled = !canSample || sampling || !!comparison?.coolingDown;
            exportButton.disabled = (!comparison?.results.length && !sourceDiagnostics.length) || sampling;
            fixtureCount.disabled = sampling || sourceMode !== "fixture";
            cancelComparison.disabled = !sampling; retention.disabled = sampling;
            root.querySelector<HTMLButtonElement>("#reset")!.disabled = sampling;
            root.querySelector<HTMLInputElement>("#interpolate")!.disabled = sampling;
            root.querySelector<HTMLInputElement>("#subject-visible")!.disabled = sampling;
            if (canSample && comparisonStatus.textContent === "Wait for a ready scene.") comparisonStatus.textContent = "Ready. Sample baseline first; keep the same scene and canvas for comparisons.";
            lifecycleButtons.forEach(button => { button.disabled = stall.disabled || sourceMode === "replicated"; });
        };
        comparison = new AllocationComparison({
            send: (actor, message) => (actor === "producer" ? producer : render)?.postMessage(message),
            retainedBatches: () => Number(retention.value),
            context: () => {
                const size = dimensions();
                return `${topology}; ${size.width}x${size.height} px; interpolation ${root.querySelector<HTMLInputElement>("#interpolate")!.checked ? "on" : "off"}; retention ${retention.value} batches; source3D ${sourceRenderingState ? "on" : "off"}; gameGPU ${sourceWork.mode}/${sourceWork.requestedMode}; poseReplay ${poseReplay.active ? poseReplay.id : "live"}`;
            },
            captureDiagnostics: stats => sourceMode === "replicated" ? freezeSourceDiagnostics(sourceWorkHistory, poseReplay, stats.reportedAtEpochMs, stats.seconds) : undefined,
            capture: () => {
                telemetry.readLatestInto(telemetryPacket);
                return decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now());
            },
            update: message => {
                comparisonStatus.textContent = message; updateControls();
                comparisonResults.textContent = [
                    "target | roots/world | lifecycle | canvas/settings | seconds | frames | skips | p95 ms | p99 ms | max ms | late | objects | bursts | pressure seconds | retained peak objects | max burst ms | callback Hz | >16.667 ms | >17.667 ms | >33.333 ms | longest >budget run | execution p99 ms | execution max ms | callback CPU p99 ms | callback CPU max ms",
                    ...comparison!.results.map(result => `${result.target} | ${result.stats.activeCount}/${result.stats.worldEntities} | ${result.stats.lifecycleRevision} | ${result.context} | ${result.stats.seconds.toFixed(2)} | ${result.stats.frames} | ${result.stats.skipped} | ${result.stats.p95.toFixed(2)} | ${result.stats.p99.toFixed(2)} | ${result.stats.max.toFixed(2)} | ${result.stats.late} | ${result.pressure?.objects ?? 0} | ${result.pressure?.bursts ?? 0} | ${((result.pressure?.elapsedMs ?? 0) / 1000).toFixed(2)} | ${result.pressure?.peakRetainedObjects ?? 0} | ${(result.pressure?.maxBurstMs ?? 0).toFixed(2)} | ${result.stats.budget.callbackHz?.toFixed(2) ?? "n/a"} | ${result.stats.budget.overBudget} | ${result.stats.budget.overBudgetPlus1} | ${result.stats.budget.overTwoBudgets} | ${result.stats.budget.longestOverBudgetRun} | ${result.stats.execution.p99.toFixed(2)} | ${result.stats.execution.max.toFixed(2)} | ${result.stats.callbackCpu.p99.toFixed(2)} | ${result.stats.callbackCpu.max.toFixed(2)}`),
                ].join("\n");
            },
        });
        suite = new ComparisonSuite({
            resultCount: () => comparison!.results.length, running: () => comparison!.running, coolingDown: () => comparison!.coolingDown,
            start: target => {
                telemetry.readLatestInto(telemetryPacket);
                comparison!.start(target, decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now()));
            },
            cancel: reason => comparison!.cancel(reason), status: message => { comparisonStatus.textContent = message; updateControls(); },
        });
        suiteButton.onclick = () => { suite!.start(); updateControls(); };
        exportButton.onclick = () => {
            const payload = { schemaVersion: 1, exportedAt: new Date().toISOString(), mode, sourceMode, topology,
                measurement: "render-worker requestAnimationFrame callback intervals; not GPU completion or display presentation",
                targetHz: 60, devicePixelRatio, userAgent: navigator.userAgent, sourceWorkHistory, poseReplayHistory, sourceDiagnostics, samples: comparison!.results };
            const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
            const link = document.createElement("a"); link.href = url; link.download = "ambient-worker-comparison.json"; link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        comparisonButtons.forEach(button => {
            button.onclick = () => {
                if (!latestStats) return;
                try {
                    telemetry.readLatestInto(telemetryPacket);
                    latestStats = decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now());
                    comparison!.start(button.dataset.comparison as ComparisonTarget, latestStats);
                } catch (error) { comparisonStatus.textContent = String(error); updateControls(); }
            };
        });
        cancelComparison.onclick = () => { cancelDiagnostic("Source-stall diagnostic cancelled"); suite?.cancel("Suite cancelled"); comparison!.cancel("Sample cancelled; no result retained"); };
        producer.onmessage = ({ data }) => {
            comparison?.receive("producer", data);
            if (data.type === "error") { stop(data.message); return; }
            if (data.type === "progress" || data.type === "notice") status.textContent = data.message;
            if (data.type === "source-stall-finished" && diagnostic && diagnostic.id === data.id) {
                diagnostic.elapsedMs = data.elapsedMs;
                setTimeout(() => { if (diagnostic && diagnostic.id === data.id) render?.postMessage({ type: "measurement-end", id: data.id }); }, 750);
            }
            if (data.type === "pose-replay-state") {
                cancelDiagnostic("Pose replay changed; diagnostic discarded"); comparison?.cancel("Pose replay changed; sample discarded");
                poseReplay = { active: data.active, pending: data.pending, id: data.id, capturedAtEpochMs: data.capturedAtEpochMs, sourceSequence: data.sourceSequence, descriptorRevision: data.descriptorRevision, checksum: data.checksum, fovy: data.fovy, near: data.near };
                poseReplayHistory.push({ ...poseReplay, atEpochMs: performance.timeOrigin + performance.now() });
                if (poseReplayHistory.length > 64) poseReplayHistory.shift();
                replayToggle.checked = data.active || data.pending;
                replayInfo.textContent = data.active ? `Pinned diagnostic pose ${data.id}, captured ${new Date(data.capturedAtEpochMs).toISOString()}. Live simulation/capture continue; scene changes retire this replay.` : data.pending ? "Waiting to pin a complete pose…" : "Live poses; replay off.";
                updateControls();
            }
            if (data.type === "source-work-stats") {
                if (data.mode !== sourceWork.mode || data.requestedMode !== sourceWork.requestedMode) {
                    cancelDiagnostic("Source GPU work changed; diagnostic discarded"); comparison?.cancel("Source GPU work changed; sample discarded");
                }
                if (sourceWork.uiCpuProfile.length && data.uiCpuProfile[0] > sourceWork.uiCpuProfile[0]) {
                    try {
                        const phases = uiCpuDelta(sourceWork.uiCpuProfile, data.uiCpuProfile);
                        root.querySelector<HTMLElement>("#ui-cpu-info")!.textContent = `Source UI CPU averages since last report: ${phases.map(p => `${p.phase} ${p.averageMs.toFixed(3)} ms`).join(" | ")}. CPU only; GPU time unmeasured.`;
                    } catch { root.querySelector<HTMLElement>("#ui-cpu-info")!.textContent = "UI CPU counters reset; waiting for a complete interval."; }
                }
                sourceWork = { mode: data.mode, requestedMode: data.requestedMode, gpuSyncFrames: data.gpuSyncFrames, uiFrames: data.uiFrames, uiCpuProfile: data.uiCpuProfile };
                sourceWorkHistory.push({ ...sourceWork, atEpochMs: performance.timeOrigin + performance.now() });
                if (sourceWorkHistory.length > 256) sourceWorkHistory.shift();
                root.querySelector<HTMLElement>("#source-work-info")!.textContent = `Source game GPU mode ${data.mode} (requested ${data.requestedMode}); GPU sync frames ${data.gpuSyncFrames}; UI draw frames ${data.uiFrames}. Outer application GPU work continues.`;
            }
            if (data.type === "source-stats") {
                if (data.sourceRendering !== sourceRenderingState) {
                    cancelDiagnostic("Source 3D state changed; source diagnostic discarded");
                    comparison?.cancel("Source 3D state changed; sample discarded");
                }
                sourceRenderingState = data.sourceRendering;
                sourceToggle.checked = data.sourceRendering; sourceToggle.disabled = !!comparison?.running;
                sourceInfo.textContent = `Replicated client: ${data.roots} roots, ${data.omitted} omitted, camera ${data.camera ? "available" : "waiting"}. Source 3D ${data.sourceRendering ? "on" : "off"}; source frames ${data.sourceFrames}, world draws ${data.sourceDraws}. Gameplay, input and UI remain in the original client.`;
            }
            if (data.type === "source-rendering-state") {
                sourceToggle.checked = data.enabled; sourceToggle.disabled = false;
                if (data.reason) sourceInfo.textContent = data.reason;
            }
            if (data.type === "source-closed") { cancelDiagnostic("Source disconnected; diagnostic discarded"); sourceToggle.checked = true; sourceToggle.disabled = true; sourceInfo.textContent = "Source client disconnected"; }
            if (data.type === "ready") { producerReady = true; updateControls(); }
        };
        render.onmessage = ({ data }) => {
            if (data.type === "gpu-timing-status") root.querySelector<HTMLElement>("#gpu-timing-status")!.textContent = data.message;
            if (diagnostic && diagnostic.id === data.id && data.type === "measurement-begun") {
                producer?.postMessage({ type: "source-stall", milliseconds: 1000, id: data.id });
            } else if (diagnostic && diagnostic.id === data.id && data.type === "measurement-ended") {
                telemetry.readLatestInto(telemetryPacket);
                const stats = decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now());
                if (stats.lifecycleRevision === diagnostic.revision && stats.frames > 0 && Number.isFinite(diagnostic.elapsedMs)) {
                    sourceDiagnostics.push({ elapsedMs: diagnostic.elapsedMs!, stats, context: diagnostic.context });
                    if (sourceDiagnostics.length > 16) sourceDiagnostics.shift();
                    sourceDiagnosticText.textContent = `Source main blocked ${diagnostic.elapsedMs!.toFixed(1)} ms; rendered ${stats.frames} frames over ${stats.seconds.toFixed(2)} s; largest execution-arrival gap ${stats.execution.max.toFixed(2)} ms. Diagnostic only; presentation unmeasured.`;
                } else sourceDiagnosticText.textContent = "Source-stall diagnostic invalid or scene changed; no result retained";
                diagnostic = undefined; clearTimeout(diagnosticTimer); render?.postMessage({ type: "measurement-resume" }); updateControls();
            }
            comparison?.receive("render", data);
            if (data.type === "progress" || data.type === "notice") status.textContent = data.message;
            if (data.type === "error") { stop(data.message); return; }
            if (data.type === "ready") { renderReady = true; updateControls(); status.textContent = "Workers ready; collecting frame intervals…"; }
            if (data.type === "resource-details") {
                cancelDiagnostic("Resource state changed; source diagnostic discarded"); suite?.cancel("Resource state changed; suite stopped"); comparison?.cancel("Resource state changed; sample discarded"); resources = data.resources;
            }
        };
        const displayTelemetry = () => {
            if (telemetry.readLatestInto(telemetryPacket)) {
                const data = decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now());
                latestStats = data; updateControls();
                if (sourceMode === "replicated" && mode === "scene" && data.renderedSinceReport > 0 && data.activeCount > 0
                    && data.age !== null && data.age < 1000 && data.modelsReady) {
                    producer?.postMessage({ type: "consumer-alive", lifecycleRevision: data.lifecycleRevision });
                }
                status.textContent = [
                `Renderer: ${mode === "scene" ? "Ambient ECS scene" : "raw wgpu"} | Rendered: ${data.frames} frames over ${data.seconds.toFixed(1)} s | surface skips: ${data.skipped}`,
                `Callback intervals (last 3600): median ${data.p50.toFixed(2)} ms | p95 ${data.p95.toFixed(2)} ms | p99 ${data.p99.toFixed(2)} ms | max ${data.max.toFixed(2)} ms`,
                `60 Hz callback budget (16.667 ms): above ${data.budget.overBudget}/${data.intervalCount} (${data.budget.overBudgetPercent?.toFixed(1) ?? "n/a"}%) | above budget + 1 ms: ${data.budget.overBudgetPlus1} | above 33.333 ms: ${data.budget.overTwoBudgets}`,
                `Callback rate: ${data.budget.callbackHz?.toFixed(2) ?? "n/a"} Hz | longest consecutive above-budget run: ${data.budget.longestOverBudgetRun} | > 1.5× estimated cadence (legacy): ${data.late}`,
                `Actual callback execution intervals: p99 ${data.execution.p99.toFixed(2)} ms | max ${data.execution.max.toFixed(2)} ms | above 16.667 ms: ${data.execution.budget.overBudget}/${data.execution.count}`,
                `Synchronous callback CPU: p99 ${data.callbackCpu.p99.toFixed(2)} ms | max ${data.callbackCpu.max.toFixed(2)} ms (excludes telemetry, async work outside callback, and GPU execution)`,
                `Callback thresholds are diagnostics; presentation misses and GPU completion are not measured. A +1 ms threshold is reported separately, not treated as meeting the 60 Hz budget.`,
                `Producer: ${sourceMode === "replicated" ? "replicated client mirror" : "Ambient ECS fixture"} | lifecycle revision ${data.lifecycleRevision} | active ${data.activeCount}/${sourceMode === "replicated" ? SOURCE_ROOTS : MAX_ENTITIES} | render-world entities ${data.worldEntities ?? "raw"} | rejected stale snapshots: ${data.ignoredSnapshots}`,
                `Slots: ${data.entities.join(", ") || "empty"}`,
                `Models: ${resources.map((resource: { slot: number; status: string; load_wall_ms: number; attach_cpu_ms: number }) => `${resource.slot}: ${resource.status} (load wall ${resource.load_wall_ms.toFixed(1)} ms, attach CPU ${resource.attach_cpu_ms.toFixed(1)} ms)`).join(" | ") || "none"}`,
                `GPU diagnostic: ${data.gpu.requested ? data.gpu.supported ? `${data.gpu.samples} samples; GPU encoder span (includes markers) max ${data.gpu.maxEncoderSpanMs.toFixed(2)} ms; submit-to-map latency max ${data.gpu.maxCompletionLatencyMs.toFixed(2)} ms; errors ${data.gpu.errors}; busy skips ${data.gpu.busySkips}` : "timestamp queries unavailable" : "off (enable ?gpuTiming=1)"}. Sparse instrumented encoder samples; not presentation timing.`,
                `Frame CPU maxima: ${data.cpuProfile ? data.cpuProfile[1].map((ms: number, i: number) => `${["acquire", "systems", "GPU sync", "encode", "submit", "total"][i]} ${ms.toFixed(2)} ms`).join(" | ") : "raw mode"}`,
                `Snapshots consumed: ${data.consumed} | superseded: ${data.dropped} | latest age: ${data.age === null ? "waiting" : `${data.age.toFixed(0)} ms`}`,
            ].join("\n");
            }
            const fresh = latestStats && decodeTelemetry(telemetryPacket, performance.timeOrigin + performance.now());
            suite?.tick(!!fresh?.modelsReady && fresh.activeCount > 0 && fresh.age !== null && fresh.age < 1000);
        };
        telemetryTimer = setInterval(displayTelemetry, 500);
        const offscreen = canvas.transferControlToOffscreen();
        const lifecycleChannel = new MessageChannel();
        render.postMessage({ type: "init", canvas: offscreen, buffers, telemetry: telemetryBuffers, mode, gpuTiming: gpuTimingRequested, cameraSlot: sourceMode === "replicated" ? SOURCE_CAMERA_SLOT : undefined, contentBaseUrl: new URL("/worker-assets/", location.href).href, lifecyclePort: lifecycleChannel.port1 }, [offscreen, lifecycleChannel.port1]);
        producer.postMessage({ type: "init", buffers, sourceMode, channel: new URLSearchParams(location.search).get("channel") ?? "ambient-worker-mirror", lifecyclePort: lifecycleChannel.port2, modelUrl: new URL(new URLSearchParams(location.search).get("model") ?? "/worker-assets/fighter01.glb/models/main.json", location.href).href }, [lifecycleChannel.port2]);
        if (sourceMode === "replicated") {
            if (options.connectSource) {
                const sourceChannel = new MessageChannel();
                producer.postMessage({ type: "source-connect", port: sourceChannel.port1 }, [sourceChannel.port1]);
                options.connectSource(sourceChannel.port2);
            } else if (!window.opener) {
                sourceInfo.textContent = "Open this mirror using the source client's Open worker mirror button to connect shared memory.";
            } else {
                const sourceChannel = new MessageChannel();
                producer.postMessage({ type: "source-connect", port: sourceChannel.port1 }, [sourceChannel.port1]);
                window.opener.postMessage({ type: "mirror-connect" }, location.origin, [sourceChannel.port2]);
            }
        }
        lifecycleButtons.forEach(button => {
            button.onclick = () => producer?.postMessage({ type: button.dataset.producerCommand, count: Number(fixtureCount.value) });
        });
        resize = new ResizeObserver(() => {
            cancelDiagnostic("Canvas resized; source diagnostic discarded"); suite?.cancel("Canvas resized; suite stopped"); comparison?.cancel("Canvas resized; sample discarded");
            render?.postMessage({ type: "resize", ...dimensions() });
        });
        resize.observe(canvas);
        // Also catch pixel-density changes where the CSS dimensions remain unchanged.
        listen(window, "resize", () => render?.postMessage({ type: "resize", ...dimensions() }));
        replayToggle.onchange = () => producer?.postMessage({ type: "pose-replay", enabled: replayToggle.checked });
        sourceToggle.onchange = () => { comparison?.cancel("Source rendering changed; sample discarded"); sourceToggle.disabled = true; producer?.postMessage({ type: "source-rendering", enabled: sourceToggle.checked }); };
        sourceStall.onclick = () => {
            if (diagnostic || !latestStats) return;
            diagnostic = { id: -(++diagnosticSequence), revision: latestStats.lifecycleRevision,
                context: `${dimensions().width}x${dimensions().height} px; source3D ${sourceRenderingState ? "on" : "off"}` };
            sourceDiagnosticText.textContent = "Measuring source main-thread stall…";
            diagnosticTimer = setTimeout(() => { cancelDiagnostic("Source-stall acknowledgement timed out; no result retained"); updateControls(); }, 8000);
            render?.postMessage({ type: "measurement-begin", id: diagnostic.id }); updateControls();
        };
        stall.onclick = () => producer?.postMessage({ type: "stall", milliseconds: 2000 });
        root.querySelector<HTMLButtonElement>("#reset")!.onclick = () => render?.postMessage({ type: "reset" });
        root.querySelector<HTMLInputElement>("#interpolate")!.onchange = event => render?.postMessage({ type: "interpolate", enabled: (event.target as HTMLInputElement).checked });
        root.querySelector<HTMLInputElement>("#subject-visible")!.onchange = event => producer?.postMessage({ type: "visibility", visible: (event.target as HTMLInputElement).checked });
        listen(document, "visibilitychange", () => {
            if (document.hidden) { cancelDiagnostic("Page hidden; source diagnostic discarded"); suite?.cancel("Page hidden; suite stopped"); comparison?.cancel("Page hidden; sample discarded"); }
            render?.postMessage({ type: "visible", visible: !document.hidden });
        });
        render.postMessage({ type: "visible", visible: !document.hidden });
        listen(window, "pagehide", () => dispose());
    } catch (error) { stop(String(error)); }

    function dispose() {
        stop("Worker probe closed");
        resize?.disconnect();
        for (const remove of listeners.splice(0)) remove();
    }
    return dispose;
}
