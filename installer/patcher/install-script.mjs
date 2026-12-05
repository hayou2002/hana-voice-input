#!/usr/bin/env node
/**
 * 把麦克风脚本注入 Hana 聊天页。
 *
 * 定位、幂等、写后校验都在共用组件 `patch/hana-patch.mjs` 里，
 * 这里只声明「语音输入」独有的三件事：脚本名、注入标记、版本号。
 *
 * 与「语音朗读」完全分开，两个 App 各自安装、各自卸载，互不覆盖：
 *   语音输入 → data-hana-voice-input-mic / hana-voice-input-mic.js
 *   语音朗读 → data-hana-voice-reader-icon / voice-reader-icon.js
 *
 * 用法：
 *   node install-script.mjs --home <hana-home> --app <app-dir> [--remove]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyInjection, removeInjection, resolveHanaHome } from "../../patch/hana-patch.mjs";

const MARKER = "data-hana-voice-input-mic";
const SCRIPT_NAME = "hana-voice-input-mic.js";
const SOURCE_REL = path.join("installer", "assets", "voice-mic.js");
const HERE = path.dirname(fileURLToPath(import.meta.url));

function sourceVersion(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex")
    .slice(0, 12);
}

function readArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    if (key === "--remove") {
      args.remove = true;
      continue;
    }
    args[key.slice(2)] = argv[index + 1];
    index += 1;
  }
  return args;
}

function main() {
  const args = readArgs(process.argv.slice(2));
  const appDir = path.resolve(args.app || path.dirname(path.dirname(HERE)));
  const hanaHome = resolveHanaHome(args.home);
  if (!hanaHome) {
    console.error("找不到 Hana 主目录，请用 --home 指定。");
    process.exit(2);
  }

  try {
    if (args.remove) {
      const result = removeInjection({ hanaHome, scriptName: SCRIPT_NAME, marker: MARKER });
      console.log(`已移除注入脚本（${result.changed} 处改动）`);
      return;
    }
    const sourceFile = path.join(appDir, SOURCE_REL);
    const version = sourceVersion(sourceFile);
    const result = applyInjection({
      hanaHome,
      appDir,
      sourceFile,
      scriptName: SCRIPT_NAME,
      marker: MARKER,
      version,
    });
    console.log(
      `已注入 ${SCRIPT_NAME}（版本 ${version}，${result.renderers} 个渲染器，${result.changed} 处改动）`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

main();
