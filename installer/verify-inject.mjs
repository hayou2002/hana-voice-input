/**
 * 校验渲染层注入结果：两个 App 的注入互不干扰，脚本内容是最新的。
 * 用法：node verify-inject.mjs [hana-home]
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const home = process.argv[2] || path.join(os.homedir(), ".hanako");
const root = path.join(home, "artifacts", "renderer");
const dirs = fs
  .readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => path.join(root, e.name));

let found = false;
for (const dir of dirs) {
  const page = path.join(dir, "index.html");
  if (!fs.existsSync(page)) continue;
  const html = fs.readFileSync(page, "utf8");
  if (!/assets\/main-[^"]+\.js/.test(html)) continue;
  found = true;
  console.log(`renderer: ${path.basename(dir)}`);
  console.log(`  voice-input  injected: ${html.includes("data-hana-voice-input-mic")}`);
  console.log(`  voice-reader injected: ${html.includes("data-hana-voice-reader-icon")}`);

  const mic = path.join(dir, "hana-voice-input-mic.js");
  if (fs.existsSync(mic)) {
    const src = fs.readFileSync(mic, "utf8");
    console.log(`  mic script bytes: ${src.length}`);
    console.log(`  shortcut wired: ${src.includes("installShortcut()")}`);
    console.log(`  ctrl+shift+m: ${src.includes('!== "m"')}`);
    console.log(`  streaming ws: ${src.includes('"/stream"')}`);
    console.log(`  pcm16 push: ${src.includes("Int16Array")}`);
    console.log(`  smart patch runtime: ${src.includes("HanaSmartPatch")}`);
    console.log(`  status diagnostics: ${src.includes("__hanaVoiceMic")}`);
  } else {
    console.log("  mic script missing");
  }
}
if (!found) console.log("no chat renderer found");
