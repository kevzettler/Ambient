import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { uiCpuDelta, UI_CPU_FLOATS, UI_CPU_STRIDE } = await import(await moduleURL(new URL('./ui-cpu-profile.ts', import.meta.url)));
test('interval summaries use cumulative differences and histogram bounds, not lifetime maxima', () => {
    const a = Array(UI_CPU_FLOATS).fill(0), b = [...a]; a[0]=10; b[0]=110;
    for (let i=0;i<7;i++) { const o=1+i*UI_CPU_STRIDE; a[o]=100; b[o]=249.5; a[o+1]=b[o+1]=100; b[o+3]=99; b[o+10]=1; }
    const result = uiCpuDelta(a,b); assert.equal(result.length,7);
    assert.equal(result[0].averageMs,1.495); assert.equal(result[0].p99UpperBoundMs,.5);
    b[1+10]=2; b[1+3]=98; assert.equal(uiCpuDelta(a,b)[0].p99UpperBoundMs,null);
});
test('counter resets, truncated layouts, and inconsistent histograms are rejected', () => {
    const a=Array(UI_CPU_FLOATS).fill(0), b=[...a];
    assert.throws(()=>uiCpuDelta(a,b),/reset/); assert.throws(()=>uiCpuDelta([],b),/layout/);
    b[0]=10; assert.throws(()=>uiCpuDelta(a,b),/Invalid/);
});
