import fs from "node:fs";
import path from "node:path";

const MARKER = "data-hana-voice-reader-icon";
const VERSION = "29";
const TAG = `<script src="./voice-reader-icon.js?v=${VERSION}" ${MARKER}></script>`;
const PAGES = ["index.html", "mobile.html", "pad.html"];

function readArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    args[key.slice(2)] = argv[index + 1];
    index += 1;
  }
  return args;
}

function fail(message) {
  console.log(`PATCH_RESULT ${JSON.stringify({ ok: false, installed: false, error: message })}`);
  console.error(message);
  process.exit(1);
}

function report(payload) {
  console.log(`PATCH_RESULT ${JSON.stringify(payload)}`);
}

const args = readArgs(process.argv.slice(2));
const home = args.home;
const appDir = args.app;
const statePath = args.state;

if (!home || !appDir || !statePath) {
  fail("usage: node apply.mjs --home <hana-home> --app <app-dir> --state <json>");
}

const rendererRoot = path.join(home, "artifacts", "renderer");
if (!fs.existsSync(rendererRoot)) fail(`renderer root not found: ${rendererRoot}`);

const dirs = fs
  .readdirSync(rendererRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(rendererRoot, entry.name))
  .filter((dir) => fs.existsSync(path.join(dir, "index.html")));

if (dirs.length === 0) fail(`no renderer directory under ${rendererRoot}`);

let patchedPages = 0;
for (const dir of dirs) {
  fs.copyFileSync(path.join(appDir, "patch", "speaker-icon.js"), path.join(dir, "voice-reader-icon.js"));
  for (const page of PAGES) {
    const file = path.join(dir, page);
    if (!fs.existsSync(file)) continue;
    let html = fs.readFileSync(file, "utf8");
    if (html.includes(MARKER)) {
      // 已经打过补丁：只把版本号推到最新，否则浏览器会一直用缓存里的旧脚本。
      const updated = html.replace(
        /<script src="\.\/voice-reader-icon\.js\?v=[^"]*"([^>]*)><\/script>/,
        `<script src="./voice-reader-icon.js?v=${VERSION}"$1></script>`,
      );
      if (updated !== html) fs.writeFileSync(file, updated, "utf8");
      continue;
    }
    const index = html.lastIndexOf("</body>");
    if (index < 0) continue;
    fs.writeFileSync(file, `${html.slice(0, index)}    ${TAG}\n${html.slice(index)}`, "utf8");
    patchedPages += 1;
  }
}

fs.writeFileSync(
  statePath,
  `${JSON.stringify({ installed: true, at: new Date().toISOString(), renderers: dirs.length, pages: patchedPages }, null, 2)}\n`,
  "utf8",
);

console.log(`installed ${dirs.length} renderers, ${patchedPages} pages`);
report({
  ok: true,
  installed: true,
  changed: patchedPages,
  version: VERSION,
  renderers: dirs.length,
});







