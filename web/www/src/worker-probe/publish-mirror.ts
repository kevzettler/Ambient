import { SOURCE_WORK_FLOATS } from "./ui-cpu-profile";
import template from "./probe-template.html?raw";
import "./probe.css";
import { captureSupportsSuppression } from "./source-readiness";
import { SOURCE_FLOATS, SOURCE_PROTOCOL_VERSION, type DescriptorSet } from "./shared-mirror";
import { createBuffers, TripleBuffer } from "./triple-buffer";
import { SourceRenderLease } from "./source-render-lease";
// Opt-in observation plus reversible source presentation control. Gameplay stays in the client.
export function publishMirror(memory: WebAssembly.Memory, pointer: number, descriptors: () => DescriptorSet,
    name: string, setSourceRendering: (enabled: boolean) => void, sourceFloats: number, work: { pointer: number; floats: number; setMode: (mode: number) => void }): () => void {
    if (sourceFloats !== SOURCE_FLOATS) throw new Error("Source WASM/layout mismatch; rebuild and reload");
    if (work.floats !== SOURCE_WORK_FLOATS) throw new Error("Source diagnostic layout mismatch; rebuild and reload");
    let buffers = createBuffers(SOURCE_FLOATS);
    let writer = new TripleBuffer(buffers, SOURCE_FLOATS);
    let view = new Float64Array(memory.buffer, pointer, SOURCE_FLOATS);
    let sequence = 0, descriptorRevision = -1;
    let workView = new Float64Array(memory.buffer, work.pointer, SOURCE_WORK_FLOATS), lastWorkReport = -Infinity;
    let currentDescriptors: DescriptorSet | undefined;
    let port: MessagePort | undefined;
    let mirrorWindow: Window | null = null;
    let embeddedRoot: HTMLElement | undefined;
    let disposeEmbedded: (() => void) | undefined;
    let mountGeneration = 0;
    let lease = new SourceRenderLease();
    let previousRoots = -1, previousOmitted = -1;
    const controls = document.createElement("div");
    controls.style.cssText = "position:fixed;bottom:8px;left:8px;z-index:10000;display:flex;gap:8px;font:13px system-ui";
    const panel = document.createElement("a");
    const target = new URL("/worker-probe.html", location.href);
    target.search = new URLSearchParams({ renderer: "scene", source: "replicated", channel: name }).toString();
    if (new URLSearchParams(location.search).get("gpuTiming") === "1") target.searchParams.set("gpuTiming", "1");
    for (const key of ["renderWidth", "renderHeight"]) {
        const value = new URLSearchParams(location.search).get(key);
        if (value !== null) target.searchParams.set(key, value);
    }
    panel.href = target.href; panel.target = "_blank"; panel.rel = "opener";
    // Both windows must remain visible; background tabs can suspend the source frame loop.
    panel.onclick = event => { event.preventDefault(); closeEmbedded(); mirrorWindow = window.open(target.href, "ambient-worker-mirror", "popup,width=1100,height=800"); };
    panel.textContent = "Open worker mirror (waiting for client world)";
    panel.style.cssText = "background:#142638;color:white;padding:8px";
    const sourceButton = document.createElement("button");
    sourceButton.textContent = "Source 3D: on";
    sourceButton.style.cssText = "background:#142638;color:white;padding:8px;border:0;font:inherit";
    const embeddedButton = document.createElement("button");
    embeddedButton.textContent = "Open same-window mirror";
    embeddedButton.style.cssText = sourceButton.style.cssText;
    const workSelect = document.createElement("select");
    workSelect.title = "Experimental game-world GPU isolation; outer application GPU work continues";
    for (const [value, label] of [[0, "Game GPU: normal"], [1, "Game GPU: skip UI draw"], [2, "Game GPU: skip sync + UI"]] as const) {
        const option = document.createElement("option"); option.value = String(value); option.textContent = label; workSelect.append(option);
    }
    const resetWork = () => { workSelect.value = "0"; work.setMode(0); };
    workSelect.onchange = () => {
        if (lease.enabled || !lease.ready(performance.now())) resetWork();
        else work.setMode(Number(workSelect.value));
    };
    controls.append(workSelect);
    controls.append(panel, embeddedButton, sourceButton); document.body.append(controls);
    const refresh = () => {
        workSelect.disabled = lease.enabled || !lease.ready(performance.now());
        sourceButton.textContent = `Source 3D: ${lease.enabled ? "on" : "off"}`;
        sourceButton.disabled = lease.enabled && !lease.ready(performance.now());
        sourceButton.title = lease.ready(performance.now()) ? "Toggle original world drawing; simulation and UI continue" : "Open a ready worker mirror before disabling source 3D";
    };
    const completeCapture = () => captureSupportsSuppression(view, descriptorRevision);
    const invalidate = (reason: string) => {
        if (lease.invalidate()) {
            resetWork(); setSourceRendering(true);
            port?.postMessage({ type: "rendering-state", enabled: true, reason });
        }
        refresh();
    };
    const request = (enabled: boolean) => {
        if (!completeCapture()) invalidate("Source 3D stays on while capture is incomplete");
        const accepted = lease.request(enabled, performance.now());
        if (accepted) { if (lease.enabled) resetWork(); setSourceRendering(lease.enabled); }
        port?.postMessage({ type: "rendering-state", enabled: lease.enabled,
            reason: accepted ? "" : "Source 3D stays on until a ready worker mirror sends fresh heartbeats" });
        refresh();
    };
    sourceButton.onclick = () => request(!lease.enabled);
    const attach = (connection: MessagePort) => {
        port?.postMessage({ type: "closed" }); port?.close();
        port = connection;
        // One reader per triple buffer. A reconnect gets new storage so an old
        // worker cannot race the new consumer while its close message is pending.
        buffers = createBuffers(SOURCE_FLOATS); writer = new TripleBuffer(buffers, SOURCE_FLOATS);
        if (view.buffer !== memory.buffer) view = new Float64Array(memory.buffer, pointer, SOURCE_FLOATS);
        writer.publish(view);
        // A new consumer must prove readiness independently of a previous mirror.
        lease = new SourceRenderLease(); resetWork(); setSourceRendering(true);
        const connectedPort = port;
        port.onmessage = ({ data }) => {
            if (port !== connectedPort) return;
            if (data.type === "consumer-alive" && data.descriptorRevision === descriptorRevision && completeCapture()) {
                lease.heartbeat(performance.now()); refresh();
            }
            else if (data.type === "source-rendering" && typeof data.enabled === "boolean") request(data.enabled);
            else if (data.type === "source-stall" && Number.isFinite(data.milliseconds)) {
                // Explicit opt-in diagnostic: blocks this source page's main realm only.
                const start = performance.now();
                const end = start + Math.max(0, Math.min(1000, data.milliseconds));
                while (performance.now() < end) { /* expose main/worker scheduling coupling */ }
                connectedPort.postMessage({ type: "source-stall-finished", id: data.id, elapsedMs: performance.now() - start });
            }
        };
        port.start();
        port.postMessage({ type: "source-init", version: SOURCE_PROTOCOL_VERSION, floats: SOURCE_FLOATS, buffers });
        if (currentDescriptors) port.postMessage({ type: "descriptors", descriptors: currentDescriptors });
        refresh();
    };
    const connect = (event: MessageEvent) => {
        if (event.origin !== location.origin || !mirrorWindow || event.source !== mirrorWindow
            || event.data?.type !== "mirror-connect" || event.ports.length !== 1) return;
        attach(event.ports[0]);
    };
    function closeEmbedded() {
        mountGeneration++;
        embeddedButton.disabled = false;
        if (embeddedRoot) {
            disposeEmbedded?.(); disposeEmbedded = undefined;
            embeddedRoot.remove(); embeddedRoot = undefined;
            port?.postMessage({ type: "closed" }); port?.close(); port = undefined;
            lease.invalidate(); resetWork(); setSourceRendering(true); refresh();
        }
        embeddedButton.textContent = "Open same-window mirror";
    }
    embeddedButton.onclick = () => {
        if (embeddedRoot) { closeEmbedded(); return; }
        const generation = ++mountGeneration;
        embeddedButton.disabled = true;
        void import("./main").then(({ mountWorkerProbe }) => {
            if (generation !== mountGeneration) return;
            mirrorWindow = null;
            embeddedRoot = document.createElement("div"); embeddedRoot.id = "worker-probe";
            embeddedRoot.style.cssText = "position:fixed;inset:0;z-index:9000;overflow:auto";
            embeddedRoot.innerHTML = template; document.body.append(embeddedRoot);
            disposeEmbedded = mountWorkerProbe(embeddedRoot, { mode: "scene", sourceMode: "replicated",
                topology: "same-window-client", connectSource: attach });
            embeddedButton.textContent = "Close same-window mirror"; embeddedButton.disabled = false;
        }).catch(error => { if (generation === mountGeneration) { closeEmbedded(); console.error("Same-window mirror failed; source rendering remains on", error); } });
    };
    window.addEventListener("message", connect);
    refresh();
    const timer = setInterval(() => {
        if (lease.expire(performance.now())) {
            resetWork(); setSourceRendering(true);
            port?.postMessage({ type: "rendering-state", enabled: true, reason: "Source 3D restored after worker heartbeat expired" });
            refresh();
        }
        if (port && performance.now() - lastWorkReport >= 500) {
            lastWorkReport = performance.now();
            if (workView.buffer !== memory.buffer) workView = new Float64Array(memory.buffer, work.pointer, SOURCE_WORK_FLOATS);
            port.postMessage({ type: "source-work-stats", mode: workView[0], requestedMode: Number(workSelect.value), gpuSyncFrames: workView[1], uiFrames: workView[2], uiCpuProfile: Array.from(workView.subarray(3)) });
        }
        // Source WASM and publisher execute on the same main thread. No capture can
        // interleave with this synchronous copy. Refresh only after WASM memory growth.
        if (view.buffer !== memory.buffer) view = new Float64Array(memory.buffer, pointer, SOURCE_FLOATS);
        if (!view[1] || view[1] === sequence) return;
        sequence = view[1];
        if (view[2] !== descriptorRevision) {
            invalidate("Source 3D restored while scene resources change");
            currentDescriptors = descriptors(); descriptorRevision = currentDescriptors.revision;
            port?.postMessage({ type: "descriptors", descriptors: currentDescriptors });
        }
        writer.publish(view);
        if (!completeCapture()) invalidate("Source 3D restored: capture lacks a camera or exceeds capacity");
        const roots = view[4], omitted = view[3];
        if (roots !== previousRoots || omitted !== previousOmitted) {
            previousRoots = roots; previousOmitted = omitted;
            panel.textContent = `Open worker mirror (${roots} roots, ${omitted} omitted)`;
        }
    }, 1000 / 30);
    return () => { closeEmbedded(); clearInterval(timer); resetWork(); setSourceRendering(true); port?.postMessage({ type: "closed" }); port?.close(); window.removeEventListener("message", connect); controls.remove(); };
}
