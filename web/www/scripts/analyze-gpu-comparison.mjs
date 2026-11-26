import { readFile } from 'node:fs/promises';
const files = process.argv.slice(2);
if (!files.length) throw new Error('Usage: node scripts/analyze-gpu-comparison.mjs <export.json> [...]');
console.log('# Sparse GPU encoder diagnostic — October 30, 2026\n');
console.log('Opt-in instrumented runs. These measure worker callbacks and selected GPU encoders, including two compute markers. They do not measure presentation or establish causation.\n');
console.log('| Source | Roots/entities | Callback Hz | Execution p99/max ms | Callback CPU p99/max ms | GPU samples | Encoder span median/max ms | Submit-to-map max ms | Partial samples | Errors/busy/pending |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const file of files) {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data.schemaVersion !== 1) throw new Error('Unsupported export schema');
    for (const { stats: s } of data.samples) {
        const g = s.gpu;
        if (g?.method !== 'encoder-compute-markers-v1') throw new Error('Unsupported GPU method');
        const rows = g.rawSamples;
        if (rows.length !== g.samples) throw new Error('Truncated sample ring; report retained and total counts separately');
        for (const row of rows) {
            for (const field of ['encoderSpanMs', 'markerSumMs', 'completionLatencyMs'])
                if (!Number.isFinite(row[field]) || row[field] < 0) throw new Error('Invalid GPU timing');
            if (row.markerPassCount !== 2 || row.markerSumMs > row.encoderSpanMs + 1e-6) throw new Error('Invalid marker coverage');
        }
        const sorted = rows.map(row => row.encoderSpanMs).sort((a, b) => a - b);
        const fixed = value => Number.isFinite(value) ? value.toFixed(3) : 'n/a';
        const hz = s.intervalsMs.length * 1000 / s.intervalsMs.reduce((a, b) => a + b, 0);
        console.log(`| ${data.sourceMode} | ${s.activeCount}/${s.worldEntities} | ${fixed(hz)} | ${fixed(s.execution.p99)}/${fixed(s.execution.max)} | ${fixed(s.callbackCpu.p99)}/${fixed(s.callbackCpu.max)} | ${rows.length} | ${fixed(sorted[Math.floor(sorted.length / 2)])}/${fixed(sorted.at(-1))} | ${fixed(g.maxCompletionLatencyMs)} | ${rows.filter(row => row.partialCoverage).length} | ${g.errors}/${g.busySkips}/${g.pendingReadbacks} |`);
    }
}
