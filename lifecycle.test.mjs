import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import app from './voice-input/index.js';
async function fixture(t,consent){
 const dataDir=await mkdtemp(join(import.meta.dirname,'lifecycle-'));t.after(()=>rmdir(dataDir));
 const cfg={consent};const routes={},live=new Set(),calls=[];let starts=0;
 const info=id=>({runtimeId:id,service:{state:'ready'}});
 await app.apply({dataDir,tools:{},hooks:{},models:{},providers:{},storage:{global:{getAll:()=>({...cfg}),set:(k,v)=>{cfg[k]=v}}},bus:{request:()=>({capabilities:[{capability:'app/media.provide',status:'always'}]})},routes:{register(f){f({get(){},post:(k,v)=>routes[k]=v});return {ready:Promise.resolve()}}},media:{registerAdapter(){}},runtime:{async start(){const id=String(++starts);live.add(id);return info(id)},async get(id){return live.has(id)?info(id):null},async stop(id){live.delete(id)},async fetch(id,url){assert.ok(live.has(id));calls.push(url.split('/')[1]);return Response.json({ready:true})}}});
 const call=(k,patch)=>routes[k]({req:{json:async()=>patch},json:x=>x});
 return {calls,live,count:()=>starts,check:()=>call('/health'),set:p=>call('/settings',p)};
}
test('同意后加载即预热，本地复用，进程消失后重新启动，撤权停机',async t=>{
 const f=await fixture(t,true);for(let n=0;!f.calls.length&&n<100;n++)await wait(10);
 assert.deepEqual(f.calls,['health']);await f.check();assert.equal(f.count(),1);f.live.clear();await Promise.all([f.check(),f.check()]);assert.equal(f.count(),2);
 await f.set({consent:false});assert.equal(f.live.size,0);assert.ok((await f.check()).error);assert.equal(f.count(),2);
});
test('未同意不启动，首次确认后启动，切换网络回收旧进程',async t=>{
 const f=await fixture(t,false);await wait(30);assert.equal(f.count(),0);await f.set({consent:true});await f.check();assert.equal(f.count(),1);await f.set({proxyPort:0});await f.check();assert.equal(f.count(),2);assert.equal(f.live.size,1);await f.set({consent:false});
});
