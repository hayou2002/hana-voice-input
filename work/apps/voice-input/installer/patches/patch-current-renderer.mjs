import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const file = process.argv[2];
const mode = process.argv[3] || "--check";
if (!file || !fs.existsSync(file)) {
  console.error("Usage: node patch-current-renderer.mjs <CardShell-*.js> [--check|--apply|--revert]");
  process.exit(2);
}

const backup = `${file}.voice-input.bak`;
const marker = "__hnaOn";
let source = fs.readFileSync(file, "utf8");

if (mode === "--revert") {
  if (!fs.existsSync(backup)) {
    console.error(`Backup not found: ${backup}`);
    process.exit(1);
  }
  fs.copyFileSync(backup, file);
  console.log(`Reverted ${file}`);
  process.exit(0);
}

if (source.includes(marker)) {
  const staleDeps = "[fe,e,nb,Yi,rb,Kd,Sc,f]";
  const fixedDeps = "[fe,e,nb,Yi,rb,Kd,Sc,ge,f]";
  if (source.includes(staleDeps)) {
    source = source.replace(staleDeps, fixedDeps);
    fs.writeFileSync(file, source, "utf8");
    console.log("Already patched; fixed recorder callback dependencies.");
    process.exit(0);
  }
  if (source.includes(fixedDeps)) {
    console.log("Already patched.");
    process.exit(0);
  }
  console.error("Patched marker found but recorder callback dependencies are unexpected.");
  process.exit(1);
}

function replaceOnce(from, to) {
  const first = source.indexOf(from);
  if (first < 0) throw new Error(`Patch anchor missing: ${from.slice(0, 120)}`);
  if (source.indexOf(from, first + 1) >= 0) throw new Error(`Patch anchor is not unique: ${from.slice(0, 120)}`);
  source = source.slice(0, first) + to + source.slice(first + from.length);
}

replaceOnce(
  'Pe=!Array.isArray(he?.input)||he.input.includes("image"),Ie=HG(he)==="native-audio",ge=Ie,',
  'Pe=!Array.isArray(he?.input)||he.input.includes("image"),Ie=HG(he)==="native-audio",[__hnaOn,__hnaSet]=m.useState(!1),__hnaRef=m.useRef({language:"auto",insertMode:"cursor"}),ge=__hnaOn,__hnaLoad=m.useCallback(async()=>{try{const[__hnaCfg,__hnaAsr]=await Promise.all([st("/api/apps/voice-input/routes/settings").then(__r=>__r.json()),st("/api/speech-recognition/providers").then(__r=>__r.json())]),__hnaP=__hnaAsr?.config?.defaultModel?.provider,__hnaM=__hnaAsr?.config?.defaultModel?.id,__hnaOk=__hnaCfg?.enabled===!0&&__hnaAsr?.config?.enabled===!0&&typeof __hnaP=="string"&&typeof __hnaM=="string"&&__hnaAsr?.providers?.[__hnaP]?.hasCredentials===!0&&(__hnaAsr.providers[__hnaP].models||[]).some(__x=>__x.id===__hnaM);__hnaRef.current={language:__hnaCfg?.language==="zh"||__hnaCfg?.language==="en"?__hnaCfg.language:"auto",insertMode:__hnaCfg?.insertMode==="append"?"append":"cursor"},__hnaSet(__hnaOk)}catch{__hnaSet(!1)}},[]),'
);

replaceOnce(
  'm.useEffect(()=>{Ie||jr==="idle"||(su({discard:!0}),vc(!1))},[jr,Ie,su]),',
  'm.useEffect(()=>{__hnaLoad();const __hnaTick=()=>{document.visibilityState==="visible"&&__hnaLoad()};window.addEventListener("focus",__hnaTick);const __hnaTimer=window.setInterval(__hnaTick,3e3);return()=>{window.removeEventListener("focus",__hnaTick),window.clearInterval(__hnaTimer)}},[__hnaLoad]),m.useEffect(()=>{ge||jr==="idle"||(su({discard:!0}),vc(!1))},[jr,ge,su]),'
);

replaceOnce(
  'if(Ot||!Ie||!O||jr!=="idle"||Gd())return;',
  'if(Ot||!ge||!O||jr!=="idle"||Gd())return;'
);

replaceOnce(
  'if(n!=="desktop"||!Ie||Ot||Ae||',
  'if(n!=="desktop"||!ge||Ot||Ae||'
);

replaceOnce(
  '},[Ot,Ae,Ie,n]);',
  '},[Ot,Ae,Ie,ge,n]);'
);

replaceOnce(
  '[fe,jr,O,Gd,Ot,Ie,Yd,f]',
  '[fe,jr,O,Gd,Ot,Ie,ge,Yd,f]'
);

replaceOnce(
  'Th&&Ie&&u.jsxs("div",{className:be["audio-recording-card"]',
  'Th&&ge&&u.jsxs("div",{className:be["audio-recording-card"]'
);

replaceOnce(
  'const{base64Data:Mt,waveform:Ct}=Ee,sn=ln.current+1;ln.current=sn;const Bn=f("input.recordedAudioName",{index:sn});at=$y();',
  'const{base64Data:Mt,waveform:Ct}=Ee,sn=ln.current+1;ln.current=sn;const Bn=f("input.recordedAudioName",{index:sn});if(ge){const __hnaSession=await nb(se);if(!Yt(se,k.getState()))return;const __hnaUp=await(await st("/api/upload-blob",{method:"POST",headers:{"Content-Type":"application/json","X-Hana-Input-Draft-Owner":se.connection.inputDraftOwner},body:JSON.stringify({name:Bn,base64Data:Mt,mimeType:"audio/wav",...__hnaSession.sessionId?{sessionId:__hnaSession.sessionId}:{},sessionPath:__hnaSession.sessionPath,presentation:"voice-input",...(Ct?{waveform:Ct}:{})}),serverConnection:se.connection})).json();const __hnaFile=__hnaUp?.uploads?.[0];if(!__hnaFile?.dest)throw new Error(__hnaFile?.error||"audio upload failed");const __hnaAsrBody={fileId:__hnaFile.fileId,...__hnaSession.sessionId?{sessionId:__hnaSession.sessionId}:{},sessionPath:__hnaSession.sessionPath,...(__hnaRef.current.language!=="auto"?{language:__hnaRef.current.language}:{})};const __hnaAsrRes=await(await st("/api/media/asr/transcribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(__hnaAsrBody),serverConnection:se.connection})).json();const __hnaTx=__hnaAsrRes?.transcription?.status==="ready"&&typeof __hnaAsrRes.transcription.text=="string"?__hnaAsrRes.transcription.text.trim():"";if(!__hnaTx)throw new Error(__hnaAsrRes?.error||__hnaAsrRes?.transcription?.error||"audio transcription failed");if(Ke){const __hnaCur=Ke.getText(),__hnaPos=__hnaRef.current.insertMode==="append"?Ke.state.doc.content.size:Ke.state.selection.from,__hnaText=`${__hnaCur.trim()?" ":""}${__hnaTx}`;Ke.commands.insertContentAt(__hnaPos,__hnaText),Ke.commands.focus()}vc(!1),kc(null);return}at=$y();'
);

replaceOnce(
  '[fe,e,nb,Yi,rb,Kd,Sc,f]',
  '[fe,e,nb,Yi,rb,Kd,Sc,ge,f]'
);

if (mode === "--check") {
  console.log("Patch anchors found.");
  process.exit(0);
}
if (mode !== "--apply") {
  console.error(`Unknown mode: ${mode}`);
  process.exit(2);
}

if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
fs.writeFileSync(file, source, "utf8");
console.log(`Patched ${file}`);
console.log(`Backup ${backup}`);
