#!/usr/bin/env node
/**
 * 合成浏览器补丁：HanaSmartPatch 运行时 + 语音输入业务脚本。
 *
 * 工具链默认从工作区的 `toast/HANA` 读取；独立 clone 时用
 * `--toolkit <dir>` 或 `HANA_TOOLKIT` 指向 hana-toolkit。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const args = process.argv.slice(2);

function value(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] || "" : "";
}

function findToolkit() {
  const candidates = [
    value("--toolkit"),
    process.env.HANA_TOOLKIT,
    path.resolve(appDir, "../../../toast/HANA"),
    path.resolve(appDir, "../../toast/HANA"),
  ].filter(Boolean);
  return candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, "patch", "bundle-script.mjs")),
  );
}

const toolkit = findToolkit();
if (!toolkit) {
  console.error(
    "找不到 hana-toolkit。请用 --toolkit <dir> 或 HANA_TOOLKIT 指向包含 patch/bundle-script.mjs 的目录。",
  );
  process.exit(2);
}

const toolkitDir = path.resolve(toolkit);
const { bundleScripts } = await import(
  pathToFileURL(path.join(toolkitDir, "patch", "bundle-script.mjs")).href
);

const runtimeFile = path.join(toolkitDir, "patch", "smart-patch.js");
const appFile = path.join(appDir, "installer", "src", "voice-mic-app.js");
const outFile = path.join(appDir, "installer", "assets", "voice-mic.js");
const check = args.includes("--check");

const result = bundleScripts({
  runtimeFile,
  appFile,
  banner:
    "/* 由 scripts/build-patch.mjs 生成；请改 installer/src/voice-mic-app.js，不要手改本文件。 */",
});
const previous = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : null;
const changed = previous !== result.source;

if (!check && changed) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, result.source, "utf8");
}

console.log(
  `PATCH_BUILD ${JSON.stringify({
    ok: check ? !changed : true,
    check,
    toolkit: toolkitDir,
    out: outFile,
    changed,
    version: result.version,
    bytes: result.bytes,
  })}`,
);

if (check && changed) process.exit(1);
