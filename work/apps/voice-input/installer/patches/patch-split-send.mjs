import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const planFile = process.argv[2];
if (!planFile || !fs.existsSync(planFile)) {
  console.error("Usage: node patch-split-send.mjs <PlanModeButton-*.js>");
  process.exit(2);
}

const backup = `${planFile}.split-send.bak`;
if (!fs.existsSync(backup)) fs.copyFileSync(planFile, backup);

let source = fs.readFileSync(planFile, "utf8");
const start = source.indexOf("function fe(");
const end = source.indexOf("const ke=_.memo(", start);
if (start < 0 || end < 0 || end <= start) {
  console.error("PlanModeButton SendButton function not found");
  process.exit(1);
}

const replacement = `function fe({isStreaming:s,hasInput:o,disabled:c,onSend:a,onSteer:r,onStop:d,voiceAvailable:u=!1,recording:h=!1,recordingBusy:n=!1,onStartRecording:p,onStopRecording:x,appearance:l="default"}){const{t:m}=b(),[__hnaButtonMode,__hnaSetButtonMode]=_.useState(window.__hnaVoiceConfig?.buttonMode==="native"?"native":"split");_.useEffect(()=>{const __hnaCfgListener=e=>__hnaSetButtonMode(e.detail?.buttonMode==="native"?"native":"split");window.addEventListener("hana-voice-config",__hnaCfgListener);return()=>window.removeEventListener("hana-voice-config",__hnaCfgListener)},[]);const[__hnaRecElapsed,__hnaRecSet]=_.useState(0);_.useEffect(()=>{if(!h){__hnaRecSet(0);return}const __hnaStart=Date.now();__hnaRecSet(0);const __hnaTimer=window.setInterval(()=>__hnaRecSet(Date.now()-__hnaStart),250);return()=>window.clearInterval(__hnaTimer)},[h]);const __hnaTime=String(Math.floor(__hnaRecElapsed/6e4))+":"+String(Math.floor(__hnaRecElapsed/1e3)%60).padStart(2,"0"),sMode=s?o?"steer":"stop":"send",voiceClass=i["send-btn"]+(h?" "+i["is-recording"]:" "+i["is-voice"]),voiceStyle=h?{minWidth:"34px",width:"34px",padding:0,height:"var(--input-send-height)"}:{minWidth:"34px",width:"34px",padding:0},voiceLabel=h?e.jsxs("span",{style:{display:"inline-flex",flexDirection:"column",alignItems:"center",gap:1,lineHeight:1},children:[e.jsx("svg",{width:"9",height:"9",viewBox:"0 0 24 24",fill:"currentColor","aria-hidden":"true",children:e.jsx("rect",{x:"5",y:"5",width:"14",height:"14",rx:"2"})}),e.jsx("span",{style:{fontSize:"8px",fontVariantNumeric:"tabular-nums"},children:__hnaTime})]}):e.jsx(V,{}),voiceTitle=h?m("input.stopRecording"):m("input.recordAudio"),voiceButton=e.jsx("button",{type:"button",className:voiceClass,style:voiceStyle,disabled:h?!1:n,onClick:h?()=>x?.():()=>p?.(),"data-mode":h?"recording":"voice","data-appearance":l,title:voiceTitle,"aria-label":voiceTitle,"aria-pressed":h?!0:void 0,"aria-busy":!h&&n?!0:void 0,children:e.jsx("span",{className:i["send-label"],children:voiceLabel})}),sendClass=i["send-btn"]+(sMode==="steer"?" "+i["is-steer"]:sMode==="stop"?" "+i["is-streaming"]:""),sendAction=sMode==="steer"?r:sMode==="stop"?d:a,sendTitle=sMode==="steer"?m("chat.steer"):sMode==="stop"?m("chat.stop"):void 0,sendLabel=sMode==="steer"?e.jsxs(e.Fragment,{children:[e.jsx("svg",{width:"14",height:"14",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round",children:e.jsx("polyline",{points:"15 18 9 12 15 6"})}),e.jsx("span",{children:m("chat.steer")})]}):sMode==="stop"?e.jsxs(e.Fragment,{children:[e.jsx("svg",{width:"14",height:"14",viewBox:"0 0 24 24",fill:"currentColor",children:e.jsx("rect",{x:"6",y:"6",width:"12",height:"12",rx:"2"})}),e.jsx("span",{children:m("chat.stop")})]}):e.jsxs(e.Fragment,{children:[e.jsx("svg",{className:i["send-enter-icon"],width:"14",height:"14",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"2",strokeLinecap:"round",strokeLinejoin:"round",children:[e.jsx("polyline",{points:"9 10 4 15 9 20"}),e.jsx("path",{d:"M20 4v7a4 4 0 0 1-4 4H4"})]}),e.jsx("span",{children:m("chat.send")})]}),sendButton=e.jsx("button",{type:"button",className:sendClass,disabled:c,onClick:sendAction,"data-mode":sMode,"data-appearance":l,title:sendTitle,"aria-label":sendTitle,children:e.jsx("span",{className:i["send-label"],children:sendLabel})});if(u&&!s){if(__hnaButtonMode==="native"){if(h)return voiceButton;if(!o)return voiceButton;return sendButton}return e.jsxs("div",{className:i["voice-send-split"],style:{display:"inline-flex",alignItems:"center",gap:"6px"},children:[voiceButton,sendButton]})}return u?(s?sendButton:h?voiceButton:sendButton):sendButton}
`;

source = source.slice(0, start) + replacement + source.slice(end);
fs.writeFileSync(planFile, source, "utf8");
console.log(`Patched split send button in ${path.basename(planFile)}`);
console.log(`Backup ${backup}`);
