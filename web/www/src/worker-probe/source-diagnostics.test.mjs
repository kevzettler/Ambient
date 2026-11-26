import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { freezeSourceDiagnostics } = await import(await moduleURL(new URL('./source-diagnostics.ts', import.meta.url)));
test('a completed sample keeps owned evidence after live history rolls over and replay changes', () => {
    const history = [1000,5000,10000,12000].map(atEpochMs=>({atEpochMs,mode:0,uiCpuProfile:[atEpochMs,42]}));
    const replay={active:true,id:7,checksum:123}; const frozen=freezeSourceDiagnostics(history,replay,10000,5);
    assert.deepEqual(frozen.sourceWorkHistory.map(x=>x.atEpochMs),[5000,10000]);
    history[1].uiCpuProfile[1]=999; history.splice(0); replay.active=false; replay.id=8;
    assert.equal(frozen.sourceWorkHistory[0].uiCpuProfile[1],42); assert.equal(frozen.poseReplay.id,7); assert.equal(frozen.poseReplay.active,true);
});
test('invalid interval metadata cannot silently produce empty evidence',()=>{
    assert.throws(()=>freezeSourceDiagnostics([],{},NaN,5),/Invalid/);
    assert.throws(()=>freezeSourceDiagnostics([],{},1000,0),/Invalid/);
});
