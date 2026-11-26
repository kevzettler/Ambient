import { readFile } from 'node:fs/promises';
const input = process.argv[2];
if (!input) throw new Error('Usage: node scripts/analyze-worker-comparison.mjs <export.json>');
const data = JSON.parse(await readFile(input, 'utf8'));
if (data.schemaVersion !== 1 || !Array.isArray(data.samples)) throw new Error('Unsupported comparison export');
console.log('Callback diagnostics only; GPU completion, presentation misses and GC attribution are unmeasured.\n');
console.log('| Condition | Intervals | Callback Hz | >16.667 ms | >17.667 ms | >33.333 ms | p99 ms | Max ms | Adjacent correlation | CPU total max ms |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
const budget = 1000 / 60;
for (const sample of data.samples) {
    const stats = sample.stats, values = stats.intervalsMs;
    if (!Array.isArray(values) || !values.length || values.length !== stats.intervalCount
        || values.some(value => !Number.isFinite(value) || value <= 0)) throw new Error('Missing or invalid raw intervals');
    const sorted = [...values].sort((a, b) => a - b);
    const count = threshold => values.filter(value => value > threshold).length;
    if (count(budget) !== stats.budget.overBudget || count(budget + 1) !== stats.budget.overBudgetPlus1
        || count(2 * budget) !== stats.budget.overTwoBudgets) throw new Error('Export counters disagree with raw intervals');
    const a = values.slice(0, -1), b = values.slice(1);
    const mean = array => array.reduce((sum, value) => sum + value, 0) / array.length;
    const ma = mean(a), mb = mean(b);
    const cross = a.reduce((sum, x, i) => sum + (x - ma) * (b[i] - mb), 0);
    const variance = array => array.reduce((sum, x) => sum + (x - mean(array)) ** 2, 0);
    const denom = Math.sqrt(variance(a) * variance(b));
    const correlation = denom > 0 ? (cross / denom).toFixed(3) : 'n/a';
    const p99 = sorted[Math.floor(sorted.length * .99)];
    console.log(`| ${sample.target} | ${values.length} | ${(1000 / mean(values)).toFixed(3)} | ${count(budget)} | ${count(budget + 1)} | ${count(2 * budget)} | ${p99.toFixed(3)} | ${sorted.at(-1).toFixed(3)} | ${correlation} | ${stats.cpuProfile?.[1]?.[5]?.toFixed(3) ?? 'n/a'} |`);
}
