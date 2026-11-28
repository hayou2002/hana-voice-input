#!/usr/bin/env node
/**
 * 还原喇叭图标补丁：删掉渲染页面里的图标标记行和 voice-reader-icon.js，
 * 并把 App 的补丁状态写回未安装。
 *
 * 用法：node restore.mjs --home <hana-home> --state <json>
 * 结束前向 stdout 打印一行 PATCH_RESULT {...}；失败时退出码 1。
 */

import fs from "node:fs";
import path from "node:path";

const MARKER = "data-hana-voice-reader-icon";
const STATE_DEFAULT = { installed: false };
const PAGES = ["index.html", "mobile.html", "pad.html"];

function oneLine(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function emit(result) {
  process.stdout.write(`PATCH_RESULT ${JSON.stringify(result)}\n`);
}

function fail(message) {
  emit({ ok: false, installed: false, error: oneLine(message) || "未知错误" });
  process.exit(1);
}

function readArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    if (key === "--restore") {
      args.restore = true;
      continue;
    }
    args[key.slice(2)] = argv[index + 1];
    index += 1;
  }
  return args;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function writeState(statePath) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(
    statePath,
    `${JSON.stringify({ ...STATE_DEFAULT, at: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
}

function main() {
  const args = readArgs(process.argv.slice(2));
  const home = args.home;
  const statePath = args.state;
  if (!home || !statePath) {
    fail("用法: node restore.mjs --home <hana-home> --state <json>");
  }

  const rendererRoot = path.join(home, "artifacts", "renderer");
  let changed = 0;
  let remaining = 0;

  let entries = [];
  try {
    entries = fs.readdirSync(rendererRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(rendererRoot, entry.name);

    for (const page of PAGES) {
      const file = path.join(dir, page);
      const html = readText(file);
      if (html === null || !html.includes(MARKER)) continue;
      const cleaned = html
        .split("\n")
        .filter((line) => !line.includes(MARKER))
        .join("\n");
      fs.writeFileSync(file, cleaned, "utf8");
      changed += 1;
      if ((readText(file) || "").includes(MARKER)) remaining += 1;
    }

    const script = path.join(dir, "voice-reader-icon.js");
    if (fs.existsSync(script)) {
      fs.rmSync(script, { force: true });
      changed += 1;
    }
  }

  if (remaining) fail(`还原后仍有 ${remaining} 个页面残留喇叭图标标记。`);

  try {
    writeState(statePath);
  } catch (error) {
    fail(`写入补丁状态失败：${error instanceof Error ? error.message : String(error)}`);
  }

  emit({
    ok: true,
    installed: false,
    changed,
    alreadyPatched: false,
    detail: changed ? `还原 ${changed} 处图标补丁` : "没有需要还原的图标补丁",
  });
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
