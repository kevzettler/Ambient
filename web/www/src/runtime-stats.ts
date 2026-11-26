import Stats from "./vendor/stats-js/Stats.js";

/** Called by Rust after an actual outer App present() call, never by an independent RAF. */
export function installRuntimeStats(setCallback: (callback: (gameSubmissions: number, shadowCascades: number, deliberateSkips: number) => void) => void, setShadows: (enabled: boolean) => number, getView: () => Float32Array, setDropping: (enabled: boolean) => boolean, getHealth: () => Float64Array, getPrediction: (begin: boolean) => Float64Array) {
    const stats = new Stats();
    stats.showPanel(0);
    stats.dom.style.top = "auto";
    stats.dom.style.bottom = "8px";
    document.body.append(stats.dom);
    const panel = document.createElement("aside");
    panel.style.cssText = "position:fixed;right:8px;bottom:8px;z-index:10001;padding:10px;background:#101923ed;color:white;font:12px monospace;max-width:440px";
    panel.innerHTML = `<strong>Game render submissions — not display FPS</strong><p>stats.js counts game renders; App presents are tracked separately. Close DevTools before measuring.</p><button id="meter-dropping">Frame skipping ON—switch</button><br><button id="meter-shadows" disabled>Waiting for shadows…</button> <select id="meter-kind" aria-label="Capture scenario"><option value="fixed">Fixed view</option><option value="gameplay">Flight + firing</option></select><br><button id="meter-toggle">Hide stats.js graph</button> <button id="meter-sample">Capture 15s</button> <button id="meter-export" disabled>Export JSON</button><pre id="meter-status">Warming up…</pre>`;
    document.body.append(panel);
    const dropping = panel.querySelector<HTMLButtonElement>("#meter-dropping")!;
    let droppingEnabled = true, skips = 0;
    const skipCounts = new Float64Array(4096);
    const shadows = panel.querySelector<HTMLButtonElement>("#meter-shadows")!;
    const kind = panel.querySelector<HTMLSelectElement>("#meter-kind")!;
    let shadowCascades = -1;
    const toggle = panel.querySelector<HTMLButtonElement>("#meter-toggle")!;
    const sample = panel.querySelector<HTMLButtonElement>("#meter-sample")!;
    const download = panel.querySelector<HTMLButtonElement>("#meter-export")!;
    const status = panel.querySelector<HTMLElement>("#meter-status")!;
    const timestamps = new Float64Array(4096);
    const gameCounts = new Float64Array(4096);
    const results: unknown[] = [];
    let visible = true, active = false, invalid = false, overflow = false, count = 0;
    let frames = 0, previousFrames = 0, previousPoll = performance.now(), lastToggle = previousPoll;
    let started = 0, initialWidth = 0, initialHeight = 0;
    let gameFrames = 0, previousGame = 0, initialGame = 0;
    const canvas = () => document.querySelector<HTMLCanvasElement>("#instance-container canvas");
    function frame(gameSubmissions: number, observedCascades: number, deliberateSkips: number) {
        skips = deliberateSkips;
        shadowCascades = observedCascades;
        const changed = gameSubmissions !== gameFrames;
        gameFrames = gameSubmissions;
        frames++;
        if (active) {
            if (count < timestamps.length) { timestamps[count] = performance.now(); gameCounts[count] = gameFrames; skipCounts[count++] = skips; }
            else overflow = true;
        }
        if (visible && changed) stats.update();
    }
    setCallback(frame);
    const poll = setInterval(() => {
        const now = performance.now(), hz = (frames - previousFrames) * 1000 / (now - previousPoll);
        const gameHz = (gameFrames - previousGame) * 1000 / (now - previousPoll);
        previousGame = gameFrames; previousFrames = frames; previousPoll = now;
        sample.disabled = active || frames < 120 || now - lastToggle < 10000;
        dropping.disabled = active;
        dropping.textContent = `Frame skipping ${droppingEnabled ? "ON" : "OFF"}—switch (${skips} skips)`;
        shadows.disabled = active || shadowCascades < 0;
        shadows.textContent = shadowCascades < 0 ? "Waiting for shadows…" : `Shadows ${shadowCascades ? "ON" : "OFF"} (${shadowCascades} cascades)—switch`;
        sample.disabled ||= shadowCascades < 0;
        if (!active) status.textContent = `${gameHz.toFixed(1)} game renders/sec; ${hz.toFixed(1)} App presents/sec; graph ${visible ? "visible" : "hidden"}\n${results.length} retained samples; ${canvas()?.width ?? 0}×${canvas()?.height ?? 0} px`;
    }, 1000);
    dropping.onclick = () => {
        if (active) return;
        if (setDropping(!droppingEnabled)) { droppingEnabled = !droppingEnabled; lastToggle = performance.now(); sample.disabled = true; }
    };
    shadows.onclick = () => {
        if (active) return;
        try { shadowCascades = setShadows(shadowCascades === 0); lastToggle = performance.now(); sample.disabled = true; }
        catch (error) { status.textContent = String(error); }
    };
    toggle.onclick = () => {
        if (active) return;
        visible = !visible; lastToggle = performance.now();
        stats.dom.style.display = visible ? "block" : "none";
        toggle.textContent = visible ? "Hide stats.js graph" : "Show stats.js graph";
    };
    const invalidate = () => { if (active) invalid = true; };
    document.addEventListener("visibilitychange", invalidate);
    window.addEventListener("resize", invalidate);
    sample.onclick = () => {
        const c = canvas(); if (!c || sample.disabled) return;
        let viewStart: number[];
        try { viewStart = Array.from(getView()); } catch (error) { status.textContent = String(error); return; }
        const networkStart = Array.from(getHealth()), initialSkips = skips;
        getPrediction(true);
        const captureKind = kind.value, captureCascades = shadowCascades;
        kind.disabled = true; shadows.disabled = true;
        active = true; invalid = document.hidden; overflow = false; count = 0;
        started = performance.now(); initialGame = gameFrames; initialWidth = c.width; initialHeight = c.height;
        sample.disabled = true; toggle.disabled = true; download.disabled = true;
        status.textContent = captureKind === "fixed" ? "Measuring fixed view for 15s. Keep the parked ship and camera still." : "Measuring gameplay for 15s. Fly, boost, strafe and fire normally.";
        setTimeout(() => {
            const ended = performance.now(), c = canvas();
            const prediction = Array.from(getPrediction(false));
            const predictionHealth = { samples: prediction[0], inactiveFrames: prediction[1],
                epochChanges: prediction[2], firstEpoch: prediction[3], lastEpoch: prediction[4],
                maxSnapshotAgeMs: prediction[5], maxBacklogMs: prediction[6], maxPending: prediction[7] };
            active = false; toggle.disabled = false; kind.disabled = false; shadows.disabled = false;
            if (invalid || overflow || shadowCascades !== captureCascades || !c || c.width !== initialWidth || c.height !== initialHeight || count < 2 || Math.abs(ended - started - 15000) > 500) {
                status.textContent = "Capture invalid (visibility, size, duration or history); retry.";
            } else {
                // All summary/export allocations occur after the measured interval.
                let viewEnd: number[];
                try { viewEnd = Array.from(getView()); } catch (error) { status.textContent = `Capture failed: ${error}`; download.disabled = !results.length; return; }
                const times = Array.from(timestamps.subarray(0, count));
                const intervals = times.slice(1).map((t, i) => t - times[i]);
                const sorted = intervals.slice().sort((a, b) => a - b);
                const gameTimes = times.filter((_, i) => gameCounts[i] > (i ? gameCounts[i - 1] : initialGame));
                const gameIntervals = gameTimes.slice(1).map((t, i) => t - gameTimes[i]);
                const sortedGame = gameIntervals.slice().sort((a, b) => a - b);
                const networkEnd = Array.from(getHealth());
                const result = { predictionHealth, networkStart, networkEnd, initialDeliberateSkips: initialSkips, deliberateSkips: skips - initialSkips, deliberateSkipCounts: Array.from(skipCounts.subarray(0,count)), captureKind, shadowCascades: captureCascades, viewStart, viewEnd, graphVisible: visible, seconds: (ended - started) / 1000,
                    dimensions: { width: initialWidth, height: initialHeight }, presentCalls: count,
                    presentCallsPerSecond: count * 1000 / (ended - started), timestampsMs: times,
                    initialGameSubmissions: initialGame, gameSubmissionCounts: Array.from(gameCounts.subarray(0, count)),
                    gameRenderSubmissions: gameFrames - initialGame, gameRendersPerSecond: (gameFrames - initialGame) * 1000 / (ended - started),
                    gameIntervalsMs: gameIntervals,
                    gameP99Ms: sortedGame[Math.floor(sortedGame.length * .99)] ?? null,
                    gameMaxMs: sortedGame[sortedGame.length - 1] ?? null,
                    gameOver33_333Ms: gameIntervals.filter(t => t > 1000 / 30).length,
                    intervalsMs: intervals, p99Ms: sorted[Math.floor(sorted.length * .99)],
                    maxMs: sorted[sorted.length - 1], over33_333Ms: intervals.filter(t => t > 1000 / 30).length };
                results.push(result);
                status.textContent = JSON.stringify(result, (key, value) => key === "deliberateSkipCounts" || key === "timestampsMs" || key === "gameIntervalsMs" || key === "gameSubmissionCounts" || key === "intervalsMs" ? undefined : value, 2);
            }
            download.disabled = !results.length;
        }, 15000);
    };
    download.onclick = () => {
        const data = { schemaVersion: 3, measurement: "actual outer App present() calls; not compositor/display FPS",
            entry: "normal Wing Rivals /", url: location.href, userAgent: navigator.userAgent, devicePixelRatio,
            observer: "stats.js 0.17.0; one Rust-to-JS callback per outer present; fixed history; 1Hz DOM status",
            results };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = "wingrivals-runtime-stats.json"; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    window.addEventListener("pagehide", () => clearInterval(poll), { once: true });
}
