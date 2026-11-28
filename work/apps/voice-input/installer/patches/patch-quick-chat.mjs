import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const assetsDir = process.argv[2];
if (!assetsDir || !fs.existsSync(assetsDir)) {
  console.error("Usage: node patch-quick-chat.mjs <renderer-assets-dir>");
  process.exit(2);
}

const htmlFileCandidates = [
  path.join(assetsDir, "quick-chat.html"),
  path.join(path.dirname(assetsDir), "quick-chat.html"),
];
const htmlFile = htmlFileCandidates.find((file) => fs.existsSync(file));
if (!htmlFile) {
  console.log("[skip] quick-chat.html not found in this Hana version");
  process.exit(0);
}

const scriptSource = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "quick-chat-voice.js",
);
if (!fs.existsSync(scriptSource)) {
  console.error(`quick-chat voice script not found: ${scriptSource}`);
  process.exit(1);
}

const htmlDir = path.dirname(htmlFile);
const scriptTarget = path.join(htmlDir, "quick-chat-voice.js");
fs.copyFileSync(scriptSource, scriptTarget);
const syntax = spawnSync(process.execPath, ["--check", scriptTarget], {
  stdio: "pipe",
  encoding: "utf8",
});
if (syntax.status !== 0) {
  console.error(syntax.stderr || syntax.stdout || "quick-chat voice syntax check failed");
  process.exit(1);
}

let html = fs.readFileSync(htmlFile, "utf8");
if (!html.includes("quick-chat-voice.js")) {
  const backup = `${htmlFile}.quick-chat-voice.bak`;
  if (!fs.existsSync(backup)) fs.copyFileSync(htmlFile, backup);
  if (!html.includes("</body>")) {
    console.error("quick-chat.html has no closing body tag");
    process.exit(1);
  }
  html = html.replace(
    "</body>",
    '  <script src="./quick-chat-voice.js"></script>\n</body>',
  );
  fs.writeFileSync(htmlFile, html, "utf8");
  console.log(`Patched quick chat microphone: ${htmlFile}`);
} else {
  console.log(`Quick chat microphone already installed: ${htmlFile}`);
}
console.log(`Voice script: ${scriptTarget}`);
