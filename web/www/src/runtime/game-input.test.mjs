import assert from 'node:assert/strict';
import test from 'node:test';
import {moduleURL} from '../worker-probe/test-loader.mjs';
const {createGameInput,GameInputProducer,GameInputConsumer}=await import(await moduleURL(new URL('./game-input.ts',import.meta.url)));
test('held repeat is suppressed and ordered short taps survive between simulation ticks',()=>{
 const b=createGameInput(),p=new GameInputProducer(b),c=new GameInputConsumer(b),edges=[];
 p.edge(0,true); for(let i=0;i<1000;i++)assert.equal(p.edge(0,true),false);
 p.edge(0,false);p.edge(0,true);p.edge(0,false);
 c.drain((...e)=>edges.push(e),()=>assert.fail('unexpected reset'));
 assert.deepEqual(edges,[[0,true],[0,false],[0,true],[0,false]]);
 for(let i=0;i<10000;i++){p.edge(2,true);p.edge(2,false);c.drain(()=>{},()=>assert.fail('unexpected reset'));}
 assert.equal(c.overflows,0);
});
test('blur invalidates old edges while retaining fresh presses after focus returns',()=>{
 const b=createGameInput(),p=new GameInputProducer(b),c=new GameInputConsumer(b),edges=[],focus=[];
 p.edge(0,true);p.focus(false);p.focus(true);p.edge(3,true);
 c.drain((...e)=>edges.push(e),v=>focus.push(v));
 assert.deepEqual(focus,[false,true]);assert.deepEqual(edges,[[3,true]]);
});
test('overflow resets neutral rather than losing a release and recovers after draining',()=>{
 const b=createGameInput(),p=new GameInputProducer(b),c=new GameInputConsumer(b),edges=[],focus=[];
 for(let i=0;i<64;i++)p.edge(0,i%2===0);
 assert.equal(p.edge(1,true),false);assert.equal(c.overflows,1);
 c.drain((...e)=>edges.push(e),v=>focus.push(v));
 assert.deepEqual(edges,[]);assert.deepEqual(focus,[false,true]);
 p.edge(1,true);p.edge(1,false);c.drain((...e)=>edges.push(e),()=>{});
 assert.deepEqual(edges,[[1,true],[1,false]]);
 p.cursor(.25,.75);assert.equal(c.x,.25);assert.equal(c.y,.75);
});
test('a concurrent reset interrupts draining and keeps later-generation edges queued',()=>{
 const b=createGameInput(),p=new GameInputProducer(b),c=new GameInputConsumer(b),edges=[],focus=[];
 p.edge(0,true);p.edge(0,false);
 c.drain((...e)=>{edges.push(e);p.focus(false);p.focus(true);p.edge(3,true);},v=>focus.push(v));
 c.drain((...e)=>edges.push(e),v=>focus.push(v));
 assert.deepEqual(edges,[[0,true],[3,true]]);assert.deepEqual(focus,[false,true]);
});
