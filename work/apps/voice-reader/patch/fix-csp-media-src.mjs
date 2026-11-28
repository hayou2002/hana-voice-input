#!/usr/bin/env node
/**
 * 修复宿主渲染器 CSP 缺少 media-src 的问题。
 *
 * 症状：语音合成接口返回 200、音频数据也正常，但点了完全没声音，
 * 宿主自带的豆包 TTS 也一样。渲染器日志里能看到：
 *
 *   Loading media from 'data:audio/wav;base64,...' violates the following
 *   Content Security Policy directive: "default-src 'self'".
 *   Note that 'media-src' was not explicitly set, so 'default-src' is used
 *   as a fallback. The action has been blocked.
 *
 * 原因：宿主把音频以 data: URL 交给 <audio>，但 CSP 里没有 media-src，
 * 于是回退到 default-src 'self'，data: 音频被整体拦截。
 *
 * 用法：
 *   node fix-csp-media-src.mjs --home <HANA_HOME>           # 打补丁
 *   node fix-csp-media-src.mjs --home <HANA_HOME> --restore # 还原
 *
 * 结束前向 stdout 打印一行 PATCH_RESULT {...}，供 App 主进程解析；
 * 失败时输出 ok:false 并以退出码 1 结束。脚本自身不启动子进程，
 * 不需要 --permission / --allow-child-process。
 */

import fs from "node:fs";
import path from "node:path";

const MODULE_MARKER = '"media-src"';
const MEDIA_SRC_FULL = "media-src 'self' data: blob: file: http://127.0.0.1:*";
const PRIMARY_BACKUP_NAME = "hana-csp-media-src";
const BACKUP_NAME_RE = /^hana-csp-media-src/;
const TARGETS = [
  { rel: ["modules", "connection-csp.js"], kind: "module" },
  { rel: ["mobile.html"], kind: "html" },
  { rel: ["quick-chat.html"], kind: "html" },
];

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

function parseArgs(argv) {
  const out = { home: "", restore: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") out.home = argv[i + 1] || "";
    else if (arg === "--restore") out.restore = true;
  }
  return out;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function mtimeOf(dir) {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

/** 找到当前在用的渲染器目录（artifacts/renderer/<版本>）。 */
function findRendererDir(home) {
  const root = path.join(home, "artifacts", "renderer");
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, "index.html")));
  if (!dirs.length) return null;
  dirs.sort((a, b) => mtimeOf(b) - mtimeOf(a));
  return dirs[0];
}

function cspPolicyOf(html) {
  const match = /Content-Security-Policy"\s+content="([^"]*)"/.exec(html);
  return match ? match[1] : "";
}

function isPatched(kind, text) {
  if (typeof text !== "string") return false;
  if (kind === "module") return text.includes(MODULE_MARKER);
  const policy = cspPolicyOf(text);
  if (!policy) return false;
  return /media-src[^;]*\bdata:/.test(policy);
}

/** 备份目录：固定目录优先，其次兼容历史命名的 hana-csp-media-src-* 目录。 */
function backupDirs(home) {
  const root = path.join(home, "app-backups");
  const dirs = [path.join(root, PRIMARY_BACKUP_NAME)];
  try {
    for (const name of fs.readdirSync(root)) {
      if (!BACKUP_NAME_RE.test(name)) continue;
      const dir = path.join(root, name);
      try {
        if (fs.statSync(dir).isDirectory()) dirs.push(dir);
      } catch {
        /* 忽略读不到的目录 */
      }
    }
  } catch {
    /* 没有 app-backups 时只用固定目录 */
  }
  return [...new Set(dirs)];
}

/**
 * 备份文件统一平铺在备份目录里（connection-csp.js / mobile.html / quick-chat.html），
 * 与 index.js 的 cspBackupCount() 约定一致，不要改成 modules/ 子目录。
 */
function findOriginalBackup(home, name, kind) {
  for (const dir of backupDirs(home)) {
    const file = path.join(dir, name);
    const text = readText(file);
    if (text !== null && !isPatched(kind, text)) return file;
  }
  return null;
}

/**
 * 写入/修正固定备份目录里的原始文件。
 * 只在目标文件尚未打补丁时调用，因此写进去的一定是原始内容；
 * 已有的有效备份绝不覆盖，重复执行不会破坏备份。
 */
function ensurePrimaryBackup(home, name, kind, targetText) {
  const dir = path.join(home, "app-backups", PRIMARY_BACKUP_NAME);
  const file = path.join(dir, name);
  const existing = readText(file);
  if (existing !== null && !isPatched(kind, existing)) return file;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const alt = findOriginalBackup(home, name, kind);
  if (alt && path.resolve(alt) !== path.resolve(file)) {
    fs.copyFileSync(alt, file);
  } else {
    fs.writeFileSync(file, targetText, "utf8");
  }
  return file;
}

function patchModule(text) {
  if (text.includes(MODULE_MARKER)) return { changed: false, reason: "already patched" };
  const anchor = /(\r?\n)([ \t]*)"img-src": \[[^\]]*\],/.exec(text);
  if (!anchor) return { changed: false, reason: "anchor not found" };

  const br = anchor[1];
  const indent = anchor[2];
  const inserted =
    `${br}${indent}// 语音合成与语音条回放把音频以 data: URL 交给 <audio>。` +
    `${br}${indent}// 没有 media-src 时会回退到 default-src 'self'，data: 音频会被整体拦截，` +
    `${br}${indent}// 表现为「合成成功、接口 200、但点了没有任何声音」。` +
    `${br}${indent}"media-src": ["'self'", "data:", "blob:", "file:", "http://127.0.0.1:*"],`;
  const end = anchor.index + anchor[0].length;
  return { changed: true, text: text.slice(0, end) + inserted + text.slice(end) };
}

function patchHtml(text) {
  const match = /(Content-Security-Policy"\s+content=")([^"]*)(")/.exec(text);
  if (!match) return { changed: false, reason: "no inline CSP" };
  const policy = match[2];
  if (/media-src[^;]*\bdata:/.test(policy)) return { changed: false, reason: "already patched" };

  let next;
  const directive = /media-src\s+([^;]*)/.exec(policy);
  if (directive) {
    const value = directive[1].trim();
    next =
      policy.slice(0, directive.index) +
      `media-src ${value} data:` +
      policy.slice(directive.index + directive[0].length);
  } else {
    next = `${policy.replace(/[;\s]+$/, "")}; ${MEDIA_SRC_FULL}`;
  }

  const start = match.index + match[1].length;
  return { changed: true, text: text.slice(0, start) + next + text.slice(start + policy.length) };
}

function install(home) {
  const renderer = findRendererDir(home);
  if (!renderer) fail("找不到渲染器目录（artifacts/renderer/<版本>/index.html）。");

  let changed = 0;
  const skipped = [];
  for (const target of TARGETS) {
    const name = target.rel[target.rel.length - 1];
    const file = path.join(renderer, ...target.rel);
    const text = readText(file);
    if (text === null) {
      skipped.push(`${name} 不存在`);
      continue;
    }
    if (isPatched(target.kind, text)) {
      skipped.push(`${name} 已打补丁`);
      continue;
    }
    ensurePrimaryBackup(home, name, target.kind, text);
    const result = target.kind === "module" ? patchModule(text) : patchHtml(text);
    if (!result.changed) {
      skipped.push(`${name} 跳过（${result.reason}）`);
      continue;
    }
    fs.writeFileSync(file, result.text, "utf8");
    if (!isPatched(target.kind, readText(file))) fail(`写入后复核失败：${name}`);
    changed += 1;
  }

  const installed = TARGETS.some((target) =>
    isPatched(target.kind, readText(path.join(renderer, ...target.rel))),
  );
  const detail = changed
    ? `改动 ${changed} 个文件，重开一次 Hana 窗口生效`
    : skipped.join("；") || "无需改动";
  /*
   * `changed === 0` 不代表失败：目标文件已经是打过补丁的内容时，
   * 这里必须明确报 installed，App 端才不会把「无需改动」判成「没装上」。
   */
  emit({
    ok: true,
    installed,
    changed,
    alreadyPatched: Boolean(installed && changed === 0),
    detail: oneLine(detail),
  });
}

function restore(home) {
  const renderer = findRendererDir(home);
  if (!renderer) fail("找不到渲染器目录（artifacts/renderer/<版本>/index.html）。");

  let changed = 0;
  for (const target of TARGETS) {
    const file = path.join(renderer, ...target.rel);
    const text = readText(file);
    if (text === null || !isPatched(target.kind, text)) continue;
    const original = findOriginalBackup(home, target.rel[target.rel.length - 1], target.kind);
    if (!original) continue;
    fs.copyFileSync(original, file);
    // 顺手把固定备份目录里的脏数据（曾经存成已打补丁的版本）修回原始内容。
    ensurePrimaryBackup(home, target.rel[target.rel.length - 1], target.kind, readText(file));
    changed += 1;
  }

  const stillPatched = TARGETS.filter((target) =>
    isPatched(target.kind, readText(path.join(renderer, ...target.rel))),
  ).map((target) => target.rel[target.rel.length - 1]);
  if (stillPatched.length) {
    fail(`还原失败：找不到原始备份（${stillPatched.join("、")}）`);
  }
  emit({
    ok: true,
    installed: false,
    changed,
    alreadyPatched: false,
    detail: changed ? `还原 ${changed} 个文件` : "没有需要还原的 CSP 补丁",
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.home) fail("用法: node fix-csp-media-src.mjs --home <HANA_HOME> [--restore]");
  if (args.restore) restore(args.home);
  else install(args.home);
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
