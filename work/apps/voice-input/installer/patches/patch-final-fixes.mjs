import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const cardFile = process.argv[2];
if (!cardFile || !fs.existsSync(cardFile)) {
  console.error("Usage: node patch-final-fixes.mjs <CardShell-*.js>");
  process.exit(2);
}

const backup = `${cardFile}.voice-input-final.bak`;
if (!fs.existsSync(backup)) fs.copyFileSync(cardFile, backup);

let source = fs.readFileSync(cardFile, "utf8");
let changed = false;

function replaceOptional(from, to, label) {
  if (!source.includes(from)) {
    console.log(`[skip] ${label}`);
    return;
  }
  source = source.replace(from, to);
  changed = true;
  console.log(`[ok] ${label}`);
}

replaceOptional(
  'serviceOk:__hnaServiceOk,microphone:"auto",buttonMode:__hnaCfg?.buttonMode==="native"?"native":"split"}',
  'serviceOk:__hnaServiceOk,microphone:"auto",buttonMode:__hnaCfg?.buttonMode==="native"?"native":"split"},(()=>{try{window.dispatchEvent(new CustomEvent("hana-voice-config",{detail:window.__hnaVoiceConfig}))}catch{}})()',
  "notify renderer of config changes",
);

replaceOptional(
  'serviceOk:__hnaServiceOk,microphone:"auto"}',
  'serviceOk:__hnaServiceOk,microphone:"auto",buttonMode:__hnaCfg?.buttonMode==="native"?"native":"split"},(()=>{try{window.dispatchEvent(new CustomEvent("hana-voice-config",{detail:window.__hnaVoiceConfig}))}catch{}})()',
  "pass button mode to renderer",
);

if (changed) {
  fs.writeFileSync(cardFile, source, "utf8");
  console.log(`Patched ${path.basename(cardFile)} (backup: ${path.basename(backup)})`);
} else {
  console.log("Nothing to change.");
}
