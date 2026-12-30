import {randomBytes,randomInt} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
const id=()=>randomBytes(16).toString('hex');
export function transport(sdk,proxyPort=0){
 let boot, current, disposed=false;
 async function acquire(){
  if(disposed)throw Error('服务已停用');
  if(current && sdk.runtime.get){
   const previous=current;
   const info=await sdk.runtime.get(previous.runtimeId);
   if(disposed)throw Error('服务已停用');
   if(current===previous && (!info||info.endedAt||['failed','stopped','exited'].includes(info.state))){current=null;boot=null}
  }
  if(!boot)boot=start().then(rt=>{current=rt;return rt}).catch(e=>{boot=null;throw e});
  return boot;
 }
 open.stop=async()=>{
  disposed=true;
  if(current)await sdk.runtime.stop(current.runtimeId).catch(()=>{});
  current=null;
 };
 async function start(){
  const port=randomInt(42000,60000),nonce=id(),key=id()+id(),file=path.join(sdk.dataDir,nonce+'.auth');
  await fs.writeFile(file,key,{mode:0o600,flag:'wx'});
  let info;
  try{
   info=await sdk.runtime.start({runtime:'node',entry:'runtime.mjs',profile:'native',network:'external',args:[sdk.dataDir,nonce,String(port),String(proxyPort)],service:{port,readyMarker:'VOICE_READY'}});
   const until=Date.now()+90000;
   while(info?.service?.state!=='ready'){
    if(disposed)throw Error('服务已停用');
    if(!info)throw Error('语音运行时启动失败：宿主未找到进程');
    if(info.endedAt||['failed','stopped','exited'].includes(info.state)||Date.now()>until){
     const stage=await fs.readFile(file+'.stage','utf8').catch(()=>'');
     const mark=/^(entry|auth|engine|listen|EADDRINUSE|EACCES|EPERM|ENOENT|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)$/.test(stage)?stage:'未报告启动阶段';
     const why=info.endedAt||['failed','stopped','exited'].includes(info.state)?`进程退出 ${Number.isInteger(info.exitCode)?info.exitCode:'未知'}`:'等待就绪超过 90 秒';
     throw Error(`语音运行时启动失败：${why}（${mark}）`);
    }
    await wait(350);info=await sdk.runtime.get(info.runtimeId);
   }
   if(disposed)throw Error('服务已停用');
   return {key,runtimeId:info.runtimeId};
  }catch(e){if(info)await sdk.runtime.stop(info.runtimeId).catch(()=>{});throw e}
  finally{await Promise.all([file,file+'.stage'].map(f=>fs.unlink(f).catch(()=>{})))}
 }
 async function open({signal,onText,onFailure}){
  signal.throwIfAborted();
  const pending=acquire();
  const sid=id();let stopped=false,rt,poll,requesting=false,finishing=false;
  async function call(op,bytes){
   if(op!=='close')signal.throwIfAborted();
   const res=await sdk.runtime.fetch(rt.runtimeId,`/${op}/${sid}`,{method:'POST',headers:{Authorization:'Bearer '+rt.key},body:bytes?Buffer.from(bytes).toString('base64'):'',timeoutMs:op==='open'?8700:3500});
   if(!res.ok){const err=await res.json().catch(()=>({}));throw Error(err.stage||'识别服务异常 HTTP '+res.status)}
   const data=await res.json();
   if(!stopped&&!data.done&&data.text)onText(data.text,data.unstable);
   return data;
  }
  function close(){
   if(stopped)return; stopped=true;clearInterval(poll);signal.removeEventListener('abort',close);
   if(rt)void call('close').catch(()=>{});

  }
  try{
   signal.throwIfAborted(); signal.addEventListener('abort',close,{once:true});
   let abort;
   const cancelled=new Promise((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true})});
   try{rt=await Promise.race([pending,cancelled])}finally{signal.removeEventListener('abort',abort)}
   signal.throwIfAborted();
   await call('open');if(stopped)void call('close').catch(()=>{});signal.throwIfAborted();
   poll=setInterval(async()=>{if(requesting||finishing||stopped)return;requesting=true;try{await call('read')}catch(e){if(!stopped)onFailure(e)}finally{requesting=false}},180);
   return {close,async write(bytes){while(requesting&&!stopped)await wait(5);requesting=true;try{await call('audio',bytes)}finally{requesting=false}},async finish(){
    finishing=true;clearInterval(poll);while(requesting&&!stopped)await wait(5);
    let v=await call('finish');const deadline=Date.now()+11000;
    while(!v.done){if(Date.now()>deadline)throw Error('等待定稿超时');await wait(80);v=await call('read')}
    return v.text;
   }};
  }catch(e){close();throw e}
 };
 open.check=async()=>{
  const startTime=Date.now();
  const rt=await acquire();
   const response=await sdk.runtime.fetch(rt.runtimeId,`/health/${id()}`,{method:'POST',headers:{Authorization:'Bearer '+rt.key},timeoutMs:3500});
   if(!response.ok||!(await response.json()).ready)throw Error('识别服务异常 HTTP '+response.status);
   return Date.now()-startTime;

 };
 return open;
}
