import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { AllocationComparison } = await import(await moduleURL(new URL('./allocation-comparison.ts', import.meta.url)));
const { PRESSURE_MAX_MS } = await import(await moduleURL(new URL('./allocation-pressure.ts', import.meta.url)));
const stats = () => ({ modelsReady: true, activeCount: 3, age: 0, lifecycleRevision: 3, frames: 900, skipped: 0, intervalCount: 899, execution: { count: 899 }, callbackCpu: { count: 900 }, seconds: 15 });
function harness(retainedBatches = 4, captureDiagnostics) {
    const sent = [], timers = new Map(), messages = [];
    let nextTimer = 0, final = stats(), now = 0;
    const sample = new AllocationComparison({
        send: (actor, message) => sent.push({ actor, ...message }), capture: () => final,
        retainedBatches: () => retainedBatches, captureDiagnostics,
        update: message => messages.push(message), now: () => now,
        schedule: (callback, ms) => { const id = ++nextTimer; timers.set(id, { callback, ms }); return id; },
        unschedule: id => timers.delete(id),
    });
    return { sample, sent, timers, messages, setFinal: value => { final = value; }, setNow: value => { now = value; } };
}
test('baseline brackets sampling with renderer acknowledgements and resumes reporting', () => {
    const { sample, sent, timers } = harness();
    sample.start('baseline', stats()); const id = sent[0].id;
    assert.equal(sent[0].type, 'measurement-begin');
    assert.throws(() => sample.start('producer', stats()), /already running/);
    sample.receive('render', { type: 'measurement-begun', id });
    [...timers.values()].find(timer => timer.ms === PRESSURE_MAX_MS).callback();
    assert.equal(sent.at(-1).type, 'measurement-end');
    sample.receive('render', { type: 'measurement-ended', id });
    assert.equal(sample.results.length, 1); assert.equal(sample.results[0].target, 'baseline');
    assert.equal(sample.running, false); assert.equal(timers.size, 0);
    assert.deepEqual(sent.slice(-3).map(message => message.type), ['pressure-stop', 'pressure-stop', 'measurement-resume']);
});
test('producer and render samples use the same workload and retain actual pressure counts', () => {
    for (const target of ['producer', 'render']) {
        const { sample, sent } = harness(); sample.start(target, stats());
        const id = sent[0].id;
        assert.equal(sent[0].actor, target); assert.equal(sent[0].durationMs, PRESSURE_MAX_MS);
        sample.receive(target, { type: 'pressure-started', id });
        assert.equal(sent.at(-1).type, 'measurement-begin');
        // Completion can precede the measurement acknowledgement under heavy scheduling delays.
        sample.receive(target, { type: 'pressure-ended', id, reason: 'completed', retainedBatches: 4, peakRetainedObjects: 32768, bursts: 700, objects: 700 * 8192, elapsedMs: 15020, maxBurstMs: 12 });
        sample.receive('render', { type: 'measurement-begun', id });
        assert.equal(sent.at(-1).type, 'measurement-end');
        sample.receive('render', { type: 'measurement-ended', id });
        assert.equal(sample.results[0].pressure.objects, 700 * 8192);
    }
});
test('timeouts, hidden-page cancellation and changed scenes discard results and stop pressure', () => {
    for (const reason of ['timeout', 'hidden', 'changed']) {
        const { sample, sent, timers, setFinal } = harness(); sample.start('baseline', stats()); const id = sent[0].id;
        if (reason === 'timeout') [...timers.values()][0].callback();
        else if (reason === 'hidden') sample.cancel('Page hidden');
        else {
            sample.receive('render', { type: 'measurement-begun', id });
            [...timers.values()].find(timer => timer.ms === PRESSURE_MAX_MS).callback();
            setFinal({ ...stats(), lifecycleRevision: 4 }); sample.receive('render', { type: 'measurement-ended', id });
        }
        assert.equal(sample.results.length, 0); assert.equal(sample.running, false); assert.equal(timers.size, 0);
        assert.equal(sent.at(-1).type, 'measurement-resume');
        sample.receive('render', { type: 'measurement-ended', id }); assert.equal(sample.results.length, 0);
    }
    const { sample } = harness(); assert.throws(() => sample.start('baseline', { ...stats(), modelsReady: false }), /ready scene/);
    assert.throws(() => sample.start('baseline', { ...stats(), age: 2000 }), /ready scene/);
});

test('recovery interval and sample IDs prevent immediate restarts and stale completion', () => {
    const { sample, sent, setNow } = harness();
    sample.start('producer', stats()); const first = sent[0].id;
    sample.cancel('operator cancelled'); assert.equal(sample.coolingDown, true);
    assert.throws(() => sample.start('baseline', stats()), /recovery/);
    setNow(5000); assert.equal(sample.coolingDown, false);
    sample.start('baseline', stats());
    sample.receive('render', { type: 'measurement-ended', id: first });
    assert.equal(sample.running, true); assert.equal(sample.results.length, 0);
});

test('truncated high-refresh-rate histories are discarded rather than reported as full samples', () => {
    const { sample, sent, timers, setFinal } = harness();
    sample.start('baseline', stats()); const id = sent[0].id;
    sample.receive('render', { type: 'measurement-begun', id });
    [...timers.values()].find(timer => timer.ms === PRESSURE_MAX_MS).callback();
    setFinal({ ...stats(), frames: 4000, intervalCount: 3600 });
    sample.receive('render', { type: 'measurement-ended', id });
    assert.equal(sample.results.length, 0); assert.equal(sample.running, false);
});

test('selected retention is sent to the worker and mismatched reports are rejected', () => {
    const { sample, sent } = harness(64);
    sample.start('producer', stats()); const id = sent[0].id;
    assert.equal(sent[0].retainedBatches, 64);
    sample.receive('producer', { type: 'pressure-started', id });
    sample.receive('render', { type: 'measurement-begun', id });
    sample.receive('producer', { type: 'pressure-ended', id, reason: 'completed', retainedBatches: 4 });
    assert.equal(sample.running, false); assert.equal(sample.results.length, 0);
    const invalid = harness(1000); assert.throws(() => invalid.sample.start('producer', stats()), /preset/);
});

test('stale final readiness and truncated measurement windows cannot pass as matched samples', () => {
    for (const changed of [{ age: 1001 }, { age: null }, { seconds: 10 }, { seconds: 17 }]) {
        const { sample, sent, timers, setFinal } = harness(); sample.start('baseline', stats());
        const id = sent[0].id; sample.receive('render', { type: 'measurement-begun', id });
        [...timers.values()].find(timer => timer.ms === PRESSURE_MAX_MS).callback();
        setFinal({ ...stats(), ...changed }); sample.receive('render', { type: 'measurement-ended', id });
        assert.equal(sample.results.length, 0); assert.equal(sample.running, false);
    }
});

test('incomplete execution and CPU histories cannot pass as full samples', () => {
    for (const changed of [{ execution: { count: 898 } }, { callbackCpu: { count: 899 } }]) {
        const { sample, sent, timers, setFinal } = harness(); sample.start('baseline', stats());
        const id = sent[0].id; sample.receive('render', { type: 'measurement-begun', id });
        [...timers.values()].find(timer => timer.ms === PRESSURE_MAX_MS).callback();
        setFinal({ ...stats(), ...changed }); sample.receive('render', { type: 'measurement-ended', id });
        assert.equal(sample.results.length, 0);
    }
});

test('diagnostic evidence is frozen only once after a valid renderer completion', () => {
    for (const valid of [true, false]) {
        const captures=[];
        const h=harness(4, final => { captures.push(final.frames); return { pin: 7 }; });
        h.sample.start('baseline',stats()); const id=h.sent[0].id;
        h.sample.receive('render',{type:'measurement-begun',id});
        [...h.timers.values()].find(timer=>timer.ms===PRESSURE_MAX_MS).callback();
        assert.deepEqual(captures,[]);
        if (!valid) h.setFinal({...stats(),lifecycleRevision:4});
        h.sample.receive('render',{type:'measurement-ended',id});
        h.sample.receive('render',{type:'measurement-ended',id});
        assert.deepEqual(captures,valid?[900]:[]);
        if (valid) assert.deepEqual(h.sample.results[0].diagnostics,{pin:7});
    }
});
