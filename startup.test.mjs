import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rmdir,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {transport} from './voice-input/transport.mjs';
const fixture=async t=>{const d=await mkdtemp(join(import.meta.dirname,'runtime-test-'));t.after(()=>rmdir(d));return d};
test('听写取消后，转写复用同一次冷启动并检查健康状态',async t=>{
 const dataDir=await fixture(t);let starts=0,finish;const pending=new Promise(r=>finish=r);
 const open=transport({dataDir,runtime:{async start(){starts++;return pending},async fetch(id,url){assert.match(url,/^\/health\//);return Response.json({ready:true})}}});
 const c=new AbortController();const p=open({signal:c.signal});c.abort();await assert.rejects(p,/abort/i);
 const check=open.check();finish({runtimeId:'local',service:{state:'ready'}});assert.ok(await check>=0);assert.equal(starts,1);assert.deepEqual(await readdir(dataDir),[]);
});
test('退出码和启动阶段保留，不暴露临时凭据',async t=>{
 const dataDir=await fixture(t);const open=transport({dataDir,runtime:{async start({args}){await writeFile(join(dataDir,args[1]+'.auth.stage'),'EACCES');return {runtimeId:'local',state:'failed',exitCode:1}},async stop(){}}});
 await assert.rejects(open.check(),/进程退出 1（EACCES）/);assert.deepEqual(await readdir(dataDir),[]);
});
