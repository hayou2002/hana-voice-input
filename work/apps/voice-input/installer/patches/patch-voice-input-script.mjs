import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const rendererRoot = process.argv[2];
if (!rendererRoot || !fs.existsSync(rendererRoot)) {
  console.error("Usage: node patch-voice-input-script.mjs <renderer-root> [--revert]");
  process.exit(2);
}

const revert = process.argv.includes("--revert");
const htmlFile = path.join(rendererRoot, "index.html");
const scriptName = "voice-input-enhance.js";
const scriptTarget = path.join(rendererRoot, scriptName);
const legacyScriptNames = ["voice-enhance-tts.js"];
const source = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "voice-input.js",
);

if (!fs.existsSync(source)) {
  console.error(`Voice input script not found: ${source}`);
  process.exit(1);
}
if (!fs.existsSync(htmlFile)) {
  console.error(`Hana renderer index.html not found: ${htmlFile}`);
  process.exit(1);
}

const backup = `${htmlFile}.voice-input-script.bak`;

function removeScriptTag(html, name) {
  return html.replace(
    new RegExp(`\\s*<script src="\\./${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"></script>`),
    "",
  );
}

if (revert) {
  if (fs.existsSync(backup)) fs.copyFileSync(backup, htmlFile);
  fs.rmSync(scriptTarget, { force: true });
  for (const name of legacyScriptNames) {
    fs.rmSync(path.join(rendererRoot, name), { force: true });
  }
  console.log(`Reverted voice input script: ${htmlFile}`);
  process.exit(0);
}

if (!fs.existsSync(backup)) fs.copyFileSync(htmlFile, backup);
fs.copyFileSync(source, scriptTarget);

const syntax = spawnSync(process.execPath, ["--check", scriptTarget], {
  stdio: "pipe",
  encoding: "utf8",
});
if (syntax.status !== 0) {
  console.error(syntax.stderr || syntax.stdout || "Voice input script syntax check failed");
  process.exit(1);
}

let html = fs.readFileSync(htmlFile, "utf8");
for (const name of legacyScriptNames) {
  html = removeScriptTag(html, name);
  fs.rmSync(path.join(rendererRoot, name), { force: true });
}
html = removeScriptTag(html, scriptName);
if (!html.includes("</body>")) {
  console.error("index.html has no closing body tag");
  process.exit(1);
}
html = html.replace(
  "</body>",
  `  <script src="./${scriptName}"></script>\n</body>`,
);
fs.writeFileSync(htmlFile, html, "utf8");
console.log(`Patched voice input shortcut into ${htmlFile}`);
