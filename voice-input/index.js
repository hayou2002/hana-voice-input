import {defineApp} from './sdk/server-client.js';
import {live,batch} from './asr.mjs';
import {transport} from './transport.mjs';
import {open} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
export async function* wav(file,signal){
 const fd=await open(file.realPath||file.filePath,'r');
 try{
  const {size}=await fd.stat();
  async function read(n,pos){signal.throwIfAborted();const b=Buffer.alloc(n);if((await fd.read(b,0,n,pos)).bytesRead!==n)throw Error('WAV 不完整');return b}
  const head=await read(12,0);let format;
  if(head.toString('ascii',0,4)!=='RIFF'||head.toString('ascii',8)!=='WAVE')throw Error('请先转成 PCM16 WAV 格式');
  for(let pos=12;pos+8<=size;){
   const header=await read(8,pos),len=header.readUInt32LE(4),kind=header.toString('ascii',0,4);pos+=8;
   if(pos+len>size)throw Error('WAV 数据截断');
   if(kind==='fmt '&&len>=16)format=await read(16,pos);
   if(kind==='data'&&format){
    const channels=format.readUInt16LE(2),rate=format.readUInt32LE(4),stride=channels*2;
    if(format.readUInt16LE()!==1||format.readUInt16LE(14)!==16||![1,2].includes(channels)||rate<8000||rate>96000||len%stride)throw Error('仅支持 8–96 kHz 单声道或双声道 PCM16 WAV');
    for(let off=0;off<len;off+=stride*rate){
     const b=await read(Math.min(stride*rate,len-off),pos+off),out=new Int16Array(Math.ceil(b.length/stride*16000/rate));
     for(let j=0;j<out.length;j++){const k=Math.floor(j*rate/16000)*stride;out[j]=channels===1?b.readInt16LE(k):(b.readInt16LE(k)+b.readInt16LE(k+2))/2}
     yield out;
    }return;
   }
   pos+=len+len%2;
  }throw Error('缺少 WAV 音频数据');
 }finally{await fd.close()}
}
export default defineApp(async sdk=>{
 const active=new Set(),connections=new Map();
 const connector=port=>{if(!connections.has(port))connections.set(port,transport(sdk,port));return connections.get(port)};
 let ready=false,revision=0;
 async function preheat(){
  const rev=revision;
  let elapsed;
  try{
   const cfg=await settings();
   if(!ready||!cfg.consent||rev!==revision)return;
   elapsed=await connector(cfg.proxyPort).check();
  }catch(e){
   const reason=/^语音运行时启动失败/.test(e.message)?e.message:'请检查运行时授权或运行状态';
   if(rev===revision)try{await sdk.logger?.warn('ASR warmup failed: '+reason)}catch{}
   return;
  }
  if(rev===revision)try{await sdk.logger?.info('ASR local service ready in '+elapsed+' ms')}catch{}
 }
 function retire(port){const previous=connections.get(port);connections.delete(port);if(previous)void previous.stop()}

 const settings=async()=>{
  const {proxyPort,consent}=await sdk.storage.global.getAll();
  return {proxyPort:proxyPort??7890,consent:consent===true};
 };
 await sdk.routes.register(app=>{
  app.get('/settings',async c=>c.json({...await settings(),ready}));
  app.post('/health',async c=>{
   const cfg=await settings();
   if(!ready||!cfg.consent)return c.json({error:'请先授权媒体能力并确认语音数据发送范围'});
   try{return c.json({ms:await connector(cfg.proxyPort).check()})}
   catch(e){return c.json({error:/^(语音运行时启动失败|识别服务异常 HTTP)/.test(e.message)?e.message:'本地服务检查失败，请核对运行时授权'})}
  });
  app.post('/settings',async c=>{
   const patch=await c.req.json();
   if(!patch||typeof patch!=='object'||Object.keys(patch).some(k=>k==='proxyPort'?!(patch[k]===0||Number.isInteger(patch[k])&&patch[k]>=1024&&patch[k]<=65535):k==='consent'?typeof patch[k]!=='boolean':true))return c.json({error:'无效设置'},400);
   const current=await settings();
   for(const k of Object.keys(patch))if(current[k]!==patch[k]){
    for(let attempt=0;;attempt++){
     try{await sdk.storage.global.set(k,patch[k]);break}
     catch(e){if(e.code!=='EPERM'||attempt>=2)throw e;await wait(100*(attempt+1))}
    }
   }
   const next=await settings();
   if(next.consent!==current.consent||next.proxyPort!==current.proxyPort){
    revision++;
    if(!next.consent){
     for(const job of active)job.abort();
     for(const port of connections.keys())retire(port);
    }else{
     if(!active.size&&next.proxyPort!==current.proxyPort)retire(current.proxyPort);
     void preheat();
    }
   }
   return c.json({...next,ready});
  });
 });
 const grants=await sdk.bus.request('app:capabilities',{}).catch(e=>{
  if(String(e.message).includes('No handler registered for') && String(e.message).includes('app:capabilities'))return null;
  throw e;
 });
 if(!grants?.capabilities?.some(g=>g.capability==='app/media.provide'&&['always','session'].includes(g.status)))return;
 async function job(signal){
  const ctl=new AbortController();active.add(ctl);
  try{const cfg=await settings();if(!cfg.consent)throw Error('请先在语音输入确认语音数据发送范围');
   return {cfg,signal:signal?AbortSignal.any([signal,ctl.signal]):ctl.signal,release:()=>{if(active.delete(ctl)&&!active.size&&connections.size>1){const rev=revision;void settings().then(now=>{if(rev===revision&&!active.size)for(const p of connections.keys())if(p!==now.proxyPort)retire(p)}).catch(()=>{})}}};
  }catch(e){active.delete(ctl);throw e}
 }
 await sdk.media.registerAdapter({id:'voice-input-live',protocolId:'voice-input-live',types:['speechRecognition'],targetSampleRate:16000,transcribe,
  async openSession(input,events){const j=await job(input.signal);try{
   const s=await live(connector(j.cfg.proxyPort),{...input,signal:j.signal},{...events,onPartial:p=>events.onPartial(p),onFinal:p=>{j.release();events.onFinal(p)},onError:e=>{j.release();events.onError(e)}});
   return {...s,close(){j.release();s.close()}};
  }catch(e){j.release();throw e}}
 });
 await sdk.media.registerAdapter({id:'voice-input-file',protocolId:'voice-input-file',types:['speechRecognition'],transcribe});
 async function transcribe({file,signal}){
  const j=await job(signal);let samples=0;
  try{const text=await batch(wav(file,j.signal),async({pcm,end},cancel)=>{
   samples=Math.max(samples,end);const local=new AbortController();const stream=await connector(j.cfg.proxyPort)({signal:AbortSignal.any([cancel,local.signal]),onText(){},onFailure:e=>local.abort(e)});
   try{const started=Date.now();for(let i=0;i<pcm.length;i+=3200){await stream.write(new Uint8Array(pcm.buffer,i*2,Math.min(pcm.length-i,3200)*2));await wait(Math.max(0,started+Math.min(i+3200,pcm.length)/16-Date.now()),null,{signal:cancel})}return await stream.finish()}finally{stream.close()}
  },{signal:j.signal,concurrency:2});return {text,durationMs:Math.round(samples/16)}}finally{j.release()}
 }
 ready=true;
 void preheat();
});
