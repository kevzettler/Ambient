import assert from 'node:assert/strict';
import test from 'node:test';
import {moduleURL} from '../worker-probe/test-loader.mjs';
const p=await import(await moduleURL(new URL('./game-protocol.ts',import.meta.url)));
const {SnapshotHistory}=await import(await moduleURL(new URL('../worker-probe/protocol.ts',import.meta.url)));
const {LifecycleState}=await import(await moduleURL(new URL('../worker-probe/lifecycle.ts',import.meta.url)));
test('real-game extended stride preserves last entity, camera and numeric animation without lifecycle churn',()=>{
 const packet=new Float64Array(p.GAME_FLOATS), poses=new Float32Array(p.GAME_ENTITIES*8), out=new Float32Array(p.GAME_RENDER_FLOATS);
 const life=new LifecycleState(),history=new SnapshotHistory();
 const slot=p.GAME_CAMERA-1,offset=p.gameOffset(slot);
 life.apply({type:'spawn',revision:1,slot,generation:3,entityId:'projectile',primitive:'sphere',scale:[1,1,1],color:[1,0,0,1]});
 packet[0]=100;packet[1]=1;packet[2]=1;
 packet.set([3,10,20,30,0,0,0,1,1,1,2,3,4,.2,.3,.4,1],offset);
 packet[p.GAME_FLOATS-2]=1.2;packet[p.GAME_FLOATS-1]=.1;
 assert.equal(life.matches(packet,slot,offset),true);
 history.append(packet,slot,offset);history.sample(slot,100,poses);
 p.writeGameFrame(packet,poses,out);
 assert.deepEqual(Array.from(out.slice(slot*38,slot*38+3)),[10,20,30]);
 assert.deepEqual(Array.from(out.slice(slot*38+8,slot*38+11)),[2,3,4]);
 // A growing projectile changes scale/color in the numeric snapshot, while its
 // identity and asset generation stay fixed and the adjacent camera is untouched.
 for(let i=0;i<10000;i++){packet[offset+10]=i;packet[offset+13]=i/10000;p.writeGameFrame(packet,poses,out);}
 assert.equal(out[slot*38+8],9999);assert.equal(life.revision,1);assert.equal(life.activeCount,1);
 assert.equal(out[p.GAME_CAMERA*38],0);assert.equal(packet[p.GAME_FLOATS-2],1.2);
 assert.throws(()=>p.writeGameFrame(new Float64Array(1),poses,out),/layout/);
});

test('UI geometry, border and image tint stay separate at the last root boundary',()=>{
 const packet=new Float64Array(p.GAME_FLOATS),poses=new Float32Array(p.GAME_ENTITIES*8),out=new Float32Array(p.GAME_RENDER_FLOATS);
 const root=p.GAME_CAMERA-1,offset=p.gameOffset(root),render=root*38;
 packet.set([120,30,1,2,3,4,5,6,7,8],offset+17);
 packet.set([1,2,3,4,.1,.2,.3,.4,2],offset+27);
 packet.set([1,1,1,1],offset+36);
 // A transparent rectangle background must not zero the tint of its image.
 packet.set([0,0,0,0],offset+13);
 packet[p.gameOffset(p.GAME_CAMERA)+10]=99;
 p.writeGameFrame(packet,poses,out);
 assert.deepEqual(Array.from(out.slice(render+15,render+25)),[120,30,1,2,3,4,5,6,7,8]);
 assert.deepEqual(Array.from(out.slice(render+11,render+15)),[0,0,0,0]);
 assert.deepEqual(Array.from(out.slice(render+34,render+38)),[1,1,1,1]);
 assert.equal(out[render+33],2);assert.equal(out[p.GAME_CAMERA*38+8],99);
});
test('hidden assets retain identity and restore through SAB without lifecycle respawn',()=>{
 const packet=new Float64Array(p.GAME_FLOATS),poses=new Float32Array(p.GAME_ENTITIES*8),out=new Float32Array(p.GAME_RENDER_FLOATS);
 const slot=5,offset=p.gameOffset(slot),life=new LifecycleState(),history=new SnapshotHistory();
 life.apply({type:'spawn',revision:1,slot,generation:9,entityId:'ship',primitive:'model',modelUrl:'https://example.invalid/models/main.json',scale:[1,1,1],color:[1,1,1,1]});
 packet[2]=1;packet.set([9,1,2,3,0,0,0,1,0,1,1,1,1,1,1,1,1],offset);
 // Hidden before asset installation; then show, hide, and restore. Resource
 // identity stays fixed, while the history copies the visibility boundary.
 for(const [time,visible] of [[0,0],[20,1],[40,0],[60,1]]){
  packet[0]=time;packet[offset+8]=visible;
  assert.equal(life.matches(packet,slot,offset),true);
  history.append(packet,slot,offset);history.sample(slot,time,poses);
  p.writeGameFrame(packet,poses,out);
  assert.equal(out[slot*38+7],visible);
  assert.equal(life.revision,1);assert.equal(life.activeCount,1);
 }
 life.apply({type:'despawn',revision:2,slot,generation:9,entityId:'ship'});
 assert.equal(life.matches(packet,slot,offset),false);
});
