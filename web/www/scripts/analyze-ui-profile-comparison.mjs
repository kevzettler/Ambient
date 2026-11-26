import { readFile } from 'node:fs/promises';
import { moduleURL } from '../src/worker-probe/test-loader.mjs';
const { uiCpuDelta } = await import(await moduleURL(new URL('../src/worker-probe/ui-cpu-profile.ts', import.meta.url)));
const files = process.argv.slice(2);
if (!files.length) throw new Error('Usage: node scripts/analyze-ui-profile-comparison.mjs <export.json> [...] (last sample per file)');
console.log('# Fixed-pose source UI CPU profile — November 2, 2026\n');
let pin;
for (const file of files) {
    const d = JSON.parse(await readFile(file, 'utf8')), sample = d.samples.at(-1), s = sample.stats;
    const modeMatch = sample.context.match(/gameGPU ([012])\/([012])/), pinMatch = sample.context.match(/poseReplay (\d+)/);
    if (d.topology !== 'same-window-client' || !modeMatch || modeMatch[1] !== modeMatch[2] || !pinMatch || s.gpu.requested
        || !sample.context.includes('2000x878 px') || !sample.context.includes('source3D off')) throw new Error('Unmatched conditions');
    const replay = sample.diagnostics?.poseReplay ?? d.poseReplayHistory.filter(p => p.active && p.id === Number(pinMatch[1])).at(-1);
    if (!replay || replay.pending || !Number.isInteger(replay.checksum)) throw new Error('Missing pinned pose metadata');
    const identity = JSON.stringify([replay.id,replay.capturedAtEpochMs,replay.sourceSequence,replay.descriptorRevision,replay.checksum,replay.fovy,replay.near]);
    if (pin && pin !== identity) throw new Error('Different pinned poses'); pin = identity;
    const h = (sample.diagnostics?.sourceWorkHistory ?? d.sourceWorkHistory).filter(row => row.atEpochMs > s.reportedAtEpochMs - (s.seconds-1)*1000 && row.atEpochMs < s.reportedAtEpochMs-1000);
    const mode = Number(modeMatch[1]);
    if (h.length < 10 || h.some(row => row.mode !== mode || row.requestedMode !== mode)) throw new Error('Missing stable mode history');
    const before=h[0].uiCpuProfile, after=h.at(-1).uiCpuProfile;
    const sync = h.at(-1).gpuSyncFrames-h[0].gpuSyncFrames, ui=h.at(-1).uiFrames-h[0].uiFrames;
    if ((mode === 2 ? sync !== 0 : sync <= 0) || (mode === 0 ? ui <= 0 : ui !== 0)) throw new Error('Stage counters disagree');
    const values=s.intervalsMs;
    if (values.length !== s.intervalCount || values.some(v=>!Number.isFinite(v)||v<=0)) throw new Error('Invalid frame intervals');
    console.log(`\nMode ${mode}: ${(values.length*1000/values.reduce((a,b)=>a+b,0)).toFixed(3)} callback Hz; execution p99/max ${s.execution.p99.toFixed(3)}/${s.execution.max.toFixed(3)} ms; source GPU sync/UI counter deltas ${sync}/${ui}. Pinned pose checksum ${replay.checksum}.\n`);
    if (mode) { if (after[0] !== before[0]) throw new Error('UI CPU records advanced while UI disabled'); continue; }
    const phases=uiCpuDelta(before,after);
    if (phases[0].frames !== ui) throw new Error('UI profile count disagrees with draw counter');
    console.log('| UI CPU phase | Frames | Mean ms | p99 bucket upper bound ms | >16 ms | >32 ms |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const p of phases) console.log(`| ${p.phase} | ${p.frames} | ${p.averageMs.toFixed(4)} | ${p.p99UpperBoundMs ?? '>32 (unbounded tail)'} | ${p.buckets[7]+p.buckets[8]} | ${p.buckets[8]} |`);
}
