import assert from 'node:assert/strict';
import test from 'node:test';
import {moduleURL} from '../worker-probe/test-loader.mjs';
const {GameCapture}=await import(await moduleURL(new URL('./game-capture.ts',import.meta.url)));
test('capture retains actual arrival gaps and does not silently clip capacity or overlap sessions',()=>{
 const c=new GameCapture();c.begin(7,1000);assert.throws(()=>c.begin(8,1001),/active/);
 c.record(1010,2);c.record(1027,3);c.record(1094,40);
 assert.equal(c.expired(15999),false);assert.equal(c.expired(16000),true);
 const r=c.end(16001);assert.deepEqual(Array.from(r.timestampsMs),[1010,1027,1094]);
 assert.deepEqual(Array.from(r.cpuMs),[2,3,40]);assert.equal(r.id,7);assert.equal(c.active,false);
 c.begin(8,17000);for(let i=0;i<4096;i++)c.record(17001+i,1);
 assert.throws(()=>c.record(22000,1),/capacity/);
 assert.deepEqual(Array.from(r.timestampsMs),[1010,1027,1094]);
});
