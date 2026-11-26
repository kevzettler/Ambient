import { readFile } from 'node:fs/promises';
const files = process.argv.slice(2);
if (!files.length) throw new Error('Usage: node scripts/analyze-topology-comparison.mjs <export.json> [...]');
console.log('# Same-document and popup isolation — October 30, 2026\n');
console.log('| Topology/run | Callback Hz | Timestamp p99/max ms | Execution p99/max ms | Callback CPU p99/max ms | >33.333 ms | Surface skips |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const [index, file] of files.entries()) {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data.schemaVersion !== 1 || !data.topology) throw new Error('Missing topology export');
    for (const sample of data.samples) {
        const s = sample.stats;
        if (s.gpu.requested || s.activeCount !== 8 || s.worldEntities !== 28
            || !sample.context.includes('2000x878 px') || !sample.context.includes('source3D off')) throw new Error('Unmatched sample conditions');
        const values = s.intervalsMs;
        if (values.length !== s.intervalCount || values.some(v => !Number.isFinite(v) || v <= 0)) throw new Error('Invalid raw intervals');
        const late = values.filter(v => v > 2 * 1000 / 60).length;
        if (late !== s.budget.overTwoBudgets) throw new Error('Counter mismatch');
        const f = n => n.toFixed(3);
        console.log(`| ${data.topology} ${index + 1} | ${f(values.length * 1000 / values.reduce((a,b) => a+b, 0))} | ${f(s.p99)}/${f(s.max)} | ${f(s.execution.p99)}/${f(s.execution.max)} | ${f(s.callbackCpu.p99)}/${f(s.callbackCpu.max)} | ${late} | ${s.skipped} |`);
    }
    for (const diagnostic of data.sourceDiagnostics ?? []) console.log(`\nMain-stall diagnostic (${data.topology}): actual source block ${diagnostic.elapsedMs.toFixed(3)} ms; ${diagnostic.stats.frames} rendered frames over ${diagnostic.stats.seconds.toFixed(3)} s; execution max ${diagnostic.stats.execution.max.toFixed(3)} ms. Presentation unmeasured.`);
}
