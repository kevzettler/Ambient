import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from '../worker-probe/test-loader.mjs';
const p=await import(await moduleURL(new URL('./protocol.ts',import.meta.url)));
const {denyGpuRequests}=await import(await moduleURL(new URL('./gpu-policy.ts',import.meta.url)));
test('HUD occupies its own fixed tail without overwriting pose inputs',()=>{
 const snapshot=new Float64Array(p.RUNTIME_FLOATS), render=new Float32Array(p.RENDER_FLOATS).fill(42);
 snapshot[p.HUD_OFFSET]=.5; snapshot[p.HUD_OFFSET+1]=.75;
 for(let i=0;i<10000;i++) p.applyHud(snapshot,render);
 assert.equal(render[0],42); assert.equal(render[p.RENDER_FLOATS-3],42);
 assert.equal(render[p.RENDER_FLOATS-2],.5); assert.equal(render[p.RENDER_FLOATS-1],.75);
 snapshot[p.HUD_OFFSET]=NaN; assert.throws(()=>p.applyHud(snapshot,render),/HUD/);
 snapshot[p.HUD_OFFSET]=2; assert.throws(()=>p.applyHud(snapshot,render),/HUD/);
 assert.throws(()=>p.validateRuntime(0,p.RUNTIME_FLOATS),/layout/);
});
test('non-render realms reject GPU creation rather than silently recreating a legacy renderer',async()=>{
 let requests=0;const notices=[], nav={gpu:{requestAdapter(){requests++;}}};
 denyGpuRequests(nav,'simulation',message=>notices.push(message));
 await assert.rejects(nav.gpu.requestAdapter(),/ownership/);assert.equal(requests,0);assert.equal(notices.length,1);
});
test('render-owner observer counts the real device and rejects a second one',async()=>{
 const {observeRenderDevice}=await import(await moduleURL(new URL('./gpu-policy.ts',import.meta.url)));
 let created=0;const failures=[],adapter={requestDevice:async()=>{created++;return {addEventListener(){}};}},nav={gpu:{requestAdapter:async()=>adapter}};
 const state=observeRenderDevice(nav,message=>failures.push(message));const a=await nav.gpu.requestAdapter();await a.requestDevice();
 assert.equal(state.devices,1);await assert.rejects(a.requestDevice(),/second/);assert.equal(created,1);assert.equal(failures.length,1);
});
test('concurrent device requests cannot race the single-owner startup guard',async()=>{
 const {observeRenderDevice}=await import(await moduleURL(new URL('./gpu-policy.ts',import.meta.url)));
 let resolve,created=0;const adapter={requestDevice:()=>{created++;return new Promise(done=>{resolve=done;});}},nav={gpu:{requestAdapter:async()=>adapter}};
 const state=observeRenderDevice(nav,()=>{}),a=await nav.gpu.requestAdapter(),first=a.requestDevice();
 await assert.rejects(a.requestDevice(),/second/);assert.equal(created,1);assert.equal(state.devices,0);
 resolve({addEventListener(){}});await first;assert.equal(state.devices,1);
});
