import { readFile } from 'node:fs/promises';
const files = process.argv.slice(2);
if (!files.length) throw new Error('Usage: node scripts/analyze-source-work-comparison.mjs <export.json> [...] (last sample in each file)');
console.log('# Source game-world GPU isolation — October 30, 2026\n');
console.log('| Mode | Callback Hz | Execution p99/max ms | Callback CPU p99/max ms | GPU sync counter delta | UI draw counter delta | Counter observations |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const file of files) {
    const data = JSON.parse(await readFile(file, 'utf8')), sample = data.samples.at(-1), s = sample.stats;
    const match = sample.context.match(/gameGPU ([012])\/([012])/);
    if (!match || match[1] !== match[2] || data.topology !== 'same-window-client' || s.gpu.requested
        || s.activeCount !== 8 || s.worldEntities !== 28 || !sample.context.includes('2000x878 px')
        || !sample.context.includes('source3D off')) throw new Error('Unmatched conditions');
    const mode = Number(match[1]);
    // Exclude transition edges: diagnostic counters are sampled independently at 2 Hz.
    const history = data.sourceWorkHistory.filter(row => row.atEpochMs > s.reportedAtEpochMs - (s.seconds - 1) * 1000
        && row.atEpochMs < s.reportedAtEpochMs - 1000);
    if (history.length < 10 || history.some(row => row.mode !== mode || row.requestedMode !== mode)) throw new Error('Missing stable applied-mode history');
    const delta = key => history.at(-1)[key] - history[0][key];
    const sync = delta('gpuSyncFrames'), ui = delta('uiFrames');
    if ((mode === 2 ? sync !== 0 : sync <= 0) || (mode === 0 ? ui <= 0 : ui !== 0)) throw new Error('Counter evidence disagrees with requested isolation');
    const values = s.intervalsMs;
    if (values.length !== s.intervalCount || values.some(v => !Number.isFinite(v) || v <= 0)) throw new Error('Invalid raw intervals');
    const f = n => n.toFixed(3);
    console.log(`| ${mode} | ${f(values.length * 1000 / values.reduce((a,b) => a+b,0))} | ${f(s.execution.p99)}/${f(s.execution.max)} | ${f(s.callbackCpu.p99)}/${f(s.callbackCpu.max)} | ${sync} | ${ui} | ${history.length} |`);
}
