import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const dir = process.argv[2];
if (!dir) {
  console.error("Usage: node patch-voice-ui-v2.mjs <renderer-assets-dir> [--revert]");
  process.exit(2);
}

function findOne(prefix) {
  const matches = fs
    .readdirSync(dir)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".js"));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one ${prefix}*.js in ${dir}, found ${matches.length}`,
    );
  }
  return path.join(dir, matches[0]);
}

function findOneByMarker(prefix, markers) {
  const matches = fs
    .readdirSync(dir)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".js"))
    .filter((file) => {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      return markers.some((marker) => source.includes(marker));
    });
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one ${prefix}*.js containing ${markers.join(" / ")}, found ${matches.length}`,
    );
  }
  return path.join(dir, matches[0]);
}

const planFile = findOneByMarker("PlanModeButton-", [
  "input.stopRecording",
  "onStartRecording",
]);
const cardFile = findOne("CardShell-");
const planBackup = `${planFile}.voice-ui-v2.bak`;
const cardBackup = `${cardFile}.voice-ui-v2.bak`;
const revert = process.argv.includes("--revert");

function restore(file, backup) {
  if (!fs.existsSync(backup)) {
    console.error(`Backup not found: ${backup}`);
    return false;
  }
  fs.copyFileSync(backup, file);
  console.log(`Restored ${file}`);
  return true;
}

if (revert) {
  restore(planFile, planBackup);
  restore(cardFile, cardBackup);
  process.exit(0);
}

function replaceOnce(source, from, to, label) {
  const first = source.indexOf(from);
  if (first < 0) throw new Error(`[${label}] anchor missing`);
  if (source.indexOf(from, first + 1) >= 0) throw new Error(`[${label}] anchor is not unique`);
  return source.slice(0, first) + to + source.slice(first + from.length);
}

let plan = fs.readFileSync(planFile, "utf8");
if (!plan.includes("__hnaRecElapsed")) {
  plan = replaceOnce(
    plan,
    'function fe({isStreaming:s,hasInput:o,disabled:c,onSend:a,onSteer:r,onStop:d,voiceAvailable:u=!1,recording:h=!1,recordingBusy:n=!1,onStartRecording:p,onStopRecording:x,appearance:l="default"}){const{t:m}=b(),j=L(),t=Q(',
    'function fe({isStreaming:s,hasInput:o,disabled:c,onSend:a,onSteer:r,onStop:d,voiceAvailable:u=!1,recording:h=!1,recordingBusy:n=!1,onStartRecording:p,onStopRecording:x,appearance:l="default"}){const{t:m}=b(),j=L(),[__hnaRecElapsed,__hnaRecSet]=_.useState(0);_.useEffect(()=>{if(!h){__hnaRecSet(0);return}const __hnaRecStart=Date.now();__hnaRecSet(0);const __hnaRecTimer=window.setInterval(()=>__hnaRecSet(Date.now()-__hnaRecStart),250);return()=>window.clearInterval(__hnaRecTimer)},[h]);const t=Q(',
    "recording timer hooks",
  );
  plan = replaceOnce(
    plan,
    't==="recording"&&e.jsx(X,{})',
    't==="recording"&&e.jsxs(e.Fragment,{children:[e.jsx(X,{}),e.jsx("span",{style:{marginLeft:"3px",fontSize:"11px",fontVariantNumeric:"tabular-nums",lineHeight:1},children:`${Math.floor(__hnaRecElapsed/6e4)}:${String(Math.floor(__hnaRecElapsed/1e3)%60).padStart(2,"0")}`})]})',
    "recording timer label",
  );
  fs.writeFileSync(planFile, plan, "utf8");
  console.log(`Patched ${planFile}`);
}

let card = fs.readFileSync(cardFile, "utf8");
if (!card.includes("__hnaMicConstraints")) {
  card = replaceOnce(
    card,
    "const __hnaLive={",
    'async function __hnaPickBluetoothMic(){try{const saved=localStorage.getItem("hana-voice-bluetooth-device")||"";const devices=await navigator.mediaDevices.enumerateDevices();const inputs=devices.filter(d=>d.kind==="audioinput"&&d.deviceId);const hit=inputs.find(d=>/蓝牙|Bluetooth|耳机|Headset|Hands-Free|AirPods|Beats|Bose|Jabra|Galaxy Buds|FreeBuds|WH-1000|Buds|荣耀|HONOR/i.test(d.label||""));if(hit?.deviceId){localStorage.setItem("hana-voice-bluetooth-device",hit.deviceId);return hit.deviceId}return saved||null}catch{return null}}async function __hnaMicConstraints(){const id=await __hnaPickBluetoothMic();return{echoCancellation:!0,noiseSuppression:!0,...id?{deviceId:{ideal:id}}:{}}}const __hnaLive={',
    "automatic bluetooth-first microphone",
  );
  card = replaceOnce(
    card,
    'try{if(g=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:!0,noiseSuppression:!0}}),h&&!h())',
    "try{if(g=await navigator.mediaDevices.getUserMedia({audio:await __hnaMicConstraints()}),h&&!h())",
    "mic constraints",
  );
  card = replaceOnce(
    card,
    "if(!c||c.engine!==\"doubao\"||c.streaming!==!0||c.serviceOk!==!0||!this.editor||!this.range)return!1;",
    "if(!c||c.engine!==\"doubao\"||c.streaming!==!0||!this.editor||!this.range)return!1;",
    "live begin condition",
  );
  card = replaceOnce(
    card,
    "window.__hnaVoiceConfig={engine:__hnaEngine,streaming:__hnaStreaming,language:__hnaRef.current.language,serviceUrl:\"http://127.0.0.1:41999\",serviceOk:__hnaServiceOk}",
    "window.__hnaVoiceConfig={engine:__hnaEngine,streaming:__hnaStreaming,language:__hnaRef.current.language,serviceUrl:\"http://127.0.0.1:41999\",serviceOk:__hnaServiceOk,microphone:\"auto\"}",
    "voice config automatic microphone",
  );
  card = replaceOnce(
    card,
    'Th&&ge&&u.jsxs("div",{className:be["audio-recording-card"]',
    '!1&&Th&&ge&&u.jsxs("div",{className:be["audio-recording-card"]',
    "hide floating recording card",
  );
  fs.writeFileSync(cardFile, card, "utf8");
  console.log(`Patched ${cardFile}`);
}

console.log("Done. Restart Hana to load the patched renderer.");
