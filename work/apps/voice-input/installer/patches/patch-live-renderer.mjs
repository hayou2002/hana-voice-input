import fs from "node:fs";
import process from "node:process";

const file = process.argv[2];
const mode = process.argv[3] || "--apply";
if (!file || !fs.existsSync(file)) {
  console.error("Usage: node patch-live-renderer.mjs <CardShell-*.js> [--apply|--revert]");
  process.exit(2);
}

const backup = `${file}.live-voice.bak`;
if (mode === "--revert") {
  if (!fs.existsSync(backup)) {
    console.error(`Backup not found: ${backup}`);
    process.exit(1);
  }
  fs.copyFileSync(backup, file);
  console.log(`Reverted ${file}`);
  process.exit(0);
}

let source = fs.readFileSync(file, "utf8");
if (source.includes("__hnaLive=")) {
  /*
   * 老版本按 provider 判断引擎，把同一供应商下的云端方案也当成豆包流式。
   * 现在改成按模型 id 判断，只让豆包模型走流式。
   */
  const legacyEngine =
    '__hnaEngine=__hnaAsr?.config?.defaultModel?.provider==="doubao-ime"?"doubao":"hana"';
  const fixedEngine =
    '__hnaEngine=__hnaAsr?.config?.defaultModel?.id==="doubao-ime-asr"?"doubao":"hana"';
  if (source.includes(legacyEngine)) {
    source = source.split(legacyEngine).join(fixedEngine);
    fs.writeFileSync(file, source, "utf8");
    console.log("Upgraded engine detection to model-id based.");
    process.exit(0);
  }
  console.log("Already patched.");
  process.exit(0);
}
if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);

function replaceOnce(from, to) {
  const first = source.indexOf(from);
  if (first < 0) throw new Error(`Patch anchor missing: ${from.slice(0, 140)}`);
  if (source.indexOf(from, first + 1) >= 0) throw new Error(`Patch anchor is not unique: ${from.slice(0, 140)}`);
  source = source.slice(0, first) + to + source.slice(first + from.length);
}

const live = `
const __hnaLive={active:!1,editor:null,insertMode:"cursor",range:null,ws:null,started:!1,pending:[],sourceRate:0,buf:new Float32Array(0),pos:0,finalPromise:null,resolveFinal:null,rejectFinal:null,finalText:"",partialText:"",failed:!1,done:!1,stopSent:!1,
prepare(t,e){this.active=!1;this.done=!1;this.stopSent=!1;this.started=!1;this.pending=[];this.buf=new Float32Array(0);this.pos=0;this.finalText="";this.partialText="";this.failed=!1;this.editor=t||null;this.insertMode=e==="append"?"append":"cursor";this.range=null;if(t){const r=this.insertMode==="append"?t.state.doc.content.size:t.state.selection.from;this.range={from:r,to:r}}},
begin(){const c=window.__hnaVoiceConfig;if(!c||c.engine!=="doubao"||c.streaming!==!0||c.serviceOk!==!0||!this.editor||!this.range)return!1;if(this.active)return!0;this.active=!0;this.done=!1;this.stopSent=!1;this.started=!1;this.pending=[];this.finalText="";this.partialText="";this.failed=!1;this.finalPromise=new Promise((t,e)=>{this.resolveFinal=t;this.rejectFinal=e});try{this.ws=new WebSocket(String(c.serviceUrl||"http://127.0.0.1:41999").replace(/^http/,"ws")+"/stream");this.ws.binaryType="arraybuffer";this.ws.onopen=()=>{try{this.ws.send(JSON.stringify({type:"start",language:c.language||"auto"}))}catch(t){this.fail("豆包流式连接失败")}};this.ws.onmessage=(t)=>{let e;try{e=JSON.parse(typeof t.data==="string"?t.data:new TextDecoder().decode(t.data))}catch{return};if(e.type==="started"){this.started=!0;for(const r of this.pending.splice(0)){try{this.ws.send(r)}catch{}}return}if(e.type==="partial"&&typeof e.text==="string"){this.insert(e.text);return}if(e.type==="final"&&typeof e.text==="string"){this.finalText=e.text;this.done=!0;this.resolveFinal?.(e.text);try{this.ws.close()}catch{}return}if(e.type==="error"){this.fail(e.message||"豆包识别失败")}};this.ws.onerror=()=>this.fail("豆包流式连接失败");this.ws.onclose=()=>{if(!this.done)this.fail("豆包流式连接中断")};setTimeout(()=>{if(!this.done&&!this.started)this.fail("豆包流式启动超时")},1e4)}catch(t){this.fail(t?.message||"豆包流式启动失败")}return!0},
start(t){if(this.active)this.sourceRate=t||48e3},
push(t,e){if(!this.active||this.done||!t?.length)return;if(e&&e!==this.sourceRate){this.sourceRate=e;this.buf=new Float32Array(0);this.pos=0}const r=new Float32Array(this.buf.length+t.length);r.set(this.buf),r.set(t,this.buf.length),this.buf=r;const s=(this.sourceRate||48e3)/16e3,o=[];while(this.pos+1<this.buf.length){const a=Math.floor(this.pos),l=Math.min(this.buf.length-1,a+1),c=this.buf[a]+(this.buf[l]-this.buf[a])*(this.pos-a);o.push(Math.max(-32768,Math.min(32767,Math.round(c*32767)))),this.pos+=s}if(o.length){const a=new Int16Array(o);this.sendPcm(a.buffer)}const a=Math.max(0,Math.floor(this.pos)-1);if(a>0){this.buf=this.buf.slice(a);this.pos-=a}},
sendPcm(t){if(!this.ws||this.ws.readyState!==WebSocket.OPEN||!this.started){this.pending.push(t);return}try{this.ws.send(t)}catch{}},
stop(){if(!this.active||this.done||this.stopSent)return;this.stopSent=!0;try{if(!this.ws||this.ws.readyState!==WebSocket.OPEN)throw new Error("stream not open");this.ws.send(JSON.stringify({type:"stop"}))}catch(t){this.fail(t?.message||"豆包流式停止失败")}},
async finish(){if(!this.active)return null;this.stop();let t=null;try{t=await Promise.race([this.finalPromise,new Promise(e=>setTimeout(()=>e(null),15e3))])}catch{}if(!t&&this.partialText)t=this.partialText;if(t)this.insert(t);this.cleanup();return t||null},
insert(t){if(!this.editor||!this.range)return;const e=String(t||"");let r="";try{if(this.insertMode==="append"&&e&&this.range.from>0){const s=this.editor.state.doc.textBetween(Math.max(0,this.range.from-1),this.range.from,"","");s&&!/\\s/.test(s)&&/[A-Za-z0-9]$/.test(s)&&/^[A-Za-z0-9]/.test(e)&&(r=" ")}}catch{}const s=r+e;try{this.editor.commands.insertContentAt({from:this.range.from,to:this.range.to},s),this.range.to=this.range.from+s.length,this.partialText=e}catch(s){console.warn("[input] live ASR insert failed",s)}},
abort(){if(this.active&&this.partialText)this.insert("");this.active=!1;this.done=!0;try{this.rejectFinal?.(new Error("aborted"))}catch{}this.cleanup()},
fail(t){if(this.done)return;this.done=!0;this.failed=!0;console.warn("[input] live ASR failed",t);try{this.rejectFinal?.(new Error(t))}catch{}},
cleanup(){this.active=!1;this.done=!0;this.started=!1;this.pending=[];this.buf=new Float32Array(0);this.pos=0;this.editor=null;this.range=null;try{this.ws?.close()}catch{}this.ws=null}};window.__hnaVoiceSink=__hnaLive;
`;

replaceOnce("function Z7(){", `${live}function Z7(){`);

replaceOnce(
  "w.onaudioprocess=S=>{n.current&&v.push(new Float32Array(S.inputBuffer.getChannelData(0)))},",
  "w.onaudioprocess=S=>{if(n.current){const __hnaChunk=new Float32Array(S.inputBuffer.getChannelData(0));v.push(__hnaChunk);try{window.__hnaVoiceSink?.push?.(__hnaChunk,b.sampleRate)}catch{}}},",
);

replaceOnce(
  "n.current={stream:g,audioContext:b,source:y,processor:w,silentGain:O,chunks:v,sampleRate:b.sampleRate},i(Date.now())",
  "n.current={stream:g,audioContext:b,source:y,processor:w,silentGain:O,chunks:v,sampleRate:b.sampleRate},window.__hnaVoiceSink?.start?.(b.sampleRate),i(Date.now())",
);

replaceOnce(
  "const g={chunks:p.chunks.slice(),sampleRate:p.sampleRate};return FQ(p),h?null:g",
  "const g={chunks:p.chunks.slice(),sampleRate:p.sampleRate};return window.__hnaVoiceSink?.stop?.(),FQ(p),h?null:g",
);

replaceOnce(
  "const h=n.current;h&&(n.current=null,FQ(h))",
  "const h=n.current;h&&(n.current=null,window.__hnaVoiceSink?.stop?.(),FQ(h))",
);

replaceOnce(
  "vc(!0),kc(null);try{await Yd(",
  "vc(!0),kc(null);try{__hnaLive.prepare(Ke,__hnaRef.current.insertMode),__hnaLive.begin(),await Yd(",
);

replaceOnce(
  '==="cancelled"&&(k.getState().finishInputWork(se),Ln.current=null,Gt.current=null)}',
  '==="cancelled"&&(__hnaLive.abort(),k.getState().finishInputWork(se),Ln.current=null,Gt.current=null)}',
);

replaceOnce(
  "catch(ke){k.getState().finishInputWork(se),Ln.current=null,Gt.current=null;",
  "catch(ke){__hnaLive.abort(),k.getState().finishInputWork(se),Ln.current=null,Gt.current=null;",
);

replaceOnce(
  "const et=Sc({discard:F});if(!et){ke&&k.getState().finishInputWork(ke),Kd();return}",
  'const et=Sc({discard:F});if(F)__hnaLive.abort();if(!et){__hnaLive.abort(),ke&&k.getState().finishInputWork(ke),Kd();return}if(__hnaLive.active){const __hnaLiveText=await __hnaLive.finish();if(__hnaLiveText){vc(!1),kc(null),ke&&k.getState().finishInputWork(ke),Kd();return}}',
);

replaceOnce(
  '__hnaRef.current={language:__hnaCfg?.language==="zh"||__hnaCfg?.language==="en"?__hnaCfg.language:"auto",insertMode:__hnaCfg?.insertMode==="append"?"append":"cursor"},__hnaSet(__hnaOk)',
  'const __hnaHealth=await fetch("http://127.0.0.1:41999/health",{signal:AbortSignal.timeout(800)}).then(r=>r.json()).catch(()=>null),__hnaEngine=__hnaAsr?.config?.defaultModel?.id==="doubao-ime-asr"?"doubao":"hana",__hnaStreaming=__hnaCfg?.streaming!==!1,__hnaServiceOk=__hnaHealth?.ok===!0&&__hnaHealth?.running===!0,__hnaFinalOk=__hnaOk&&(__hnaEngine!=="doubao"||__hnaServiceOk);__hnaRef.current={language:__hnaCfg?.language==="zh"||__hnaCfg?.language==="en"?__hnaCfg.language:"auto",insertMode:__hnaCfg?.insertMode==="append"?"append":"cursor",engine:__hnaEngine,streaming:__hnaStreaming,serviceUrl:"http://127.0.0.1:41999"},window.__hnaVoiceConfig={engine:__hnaEngine,streaming:__hnaStreaming,language:__hnaRef.current.language,serviceUrl:"http://127.0.0.1:41999",serviceOk:__hnaServiceOk},__hnaSet(__hnaFinalOk)',
);

fs.writeFileSync(file, source, "utf8");
console.log(`Patched live ASR into ${file}`);
console.log(`Backup ${backup}`);
