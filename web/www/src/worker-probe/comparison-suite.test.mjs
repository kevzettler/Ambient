import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { ComparisonSuite, COMPARISON_ORDER } = await import(await moduleURL(new URL('./comparison-suite.ts', import.meta.url)));
function harness() {
    let results = 2, running = false, cooling = false;
    const starts = [], notices = [];
    const suite = new ComparisonSuite({ resultCount: () => results, running: () => running, coolingDown: () => cooling,
        start: target => { starts.push(target); running = true; }, cancel: () => { running = false; }, status: s => notices.push(s) });
    return { suite, starts, notices, complete: () => { results++; running = false; cooling = true; }, discard: () => { running = false; }, recover: () => { cooling = false; } };
}
test('suite runs forward/reverse conditions with recovery and no overlapping samples', () => {
    const h = harness(); h.suite.start();
    for (let i = 0; i < 6; i++) {
        h.suite.tick(true); assert.equal(h.starts.length, i + 1);
        h.suite.tick(true); assert.equal(h.starts.length, i + 1);
        h.complete(); h.suite.tick(true); assert.equal(h.starts.length, i + 1);
        h.recover();
    }
    assert.deepEqual(h.starts, COMPARISON_ORDER); assert.equal(h.suite.active, false);
});
test('discard, loss of readiness and cancellation cannot silently continue a suite', () => {
    for (const action of ['discard', 'not-ready', 'cancel']) {
        const h = harness(); h.suite.start(); h.suite.tick(true);
        if (action === 'discard') { h.discard(); h.suite.tick(true); }
        else if (action === 'not-ready') { h.complete(); h.suite.tick(false); }
        else h.suite.cancel('hidden');
        h.recover(); h.suite.tick(true);
        assert.equal(h.suite.active, false); assert.equal(h.starts.length, 1);
    }
});
