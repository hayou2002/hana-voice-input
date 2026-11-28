#!/usr/bin/env node
/**
 * 给 Hana 主窗口补上 autoplayPolicy:"no-user-gesture-required"，
 * 让语音条在用户没有先点页面时也能自动播放。
 *
 * 做法：解开 app.asar → 改 desktop/main.bundle.cjs → node --check → 重新打包 →
 * 写回 app.asar。写回前把原始 app.asar 备份到
 * %HANA_HOME%\app-backups\hana-autoplay-policy-20261128\app.asar。
 *
 * asar 模块全部在本机查找（不走 npx / 不联网），找不到时明确报错。
 * 结束前向 stdout 打印一行 PATCH_RESULT {...}；失败时退出码 1。
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const MARKER = 'autoplayPolicy:"no-user-gesture-required"';
const TARGET =
  "webPreferences:{preload:S.join(__dirname,\"preload.bundle.cjs\"),contextIsolation:!0,nodeIntegration:!1,webviewTag:!0,backgroundThrottling:!1}";
/*
 * autoplayPolicy 是 webPreferences 的选项，必须写在 webPreferences 内部才生效。
 * 老版本脚本把它拼在了 webPreferences 外面（PATCHED_OUTSIDE），Electron 会忽略，
 * 所以这里既要写对位置，也要能修掉之前拼错位置的包。
 */
const PATCHED = TARGET.replace(
  "backgroundThrottling:!1}",
  'backgroundThrottling:!1,autoplayPolicy:"no-user-gesture-required"}',
);
const PATCHED_OUTSIDE = `${TARGET},autoplayPolicy:"no-user-gesture-required"`;
const BACKUP_DIR_NAME = "hana-autoplay-policy-20261128";
const MAIN_BUNDLE_REL = ["desktop", "main.bundle.cjs"];
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
/*
 * 优先用 asar v3（`npx asar` 装的就是它）：v3 会按原样写出每个文件，
 * 打出来的包和宿主原来的 app.asar 字节规模一致；@electron/asar v4 会对
 * 内容相同的文件做去重、共用 offset，虽然文件不缺，但和原包不一致。
 */
const MODULE_NAMES = ["asar", "@electron/asar"];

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

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function listDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/** 判断补丁位置：inside=写在 webPreferences 内（生效），outside=写在外部（Electron 忽略）。 */
function markerPlacement(text) {
  if (text.includes(PATCHED)) return "inside";
  if (text.includes(PATCHED_OUTSIDE)) return "outside";
  return "none";
}

/** 直接在 app.asar 原始字节里判断补丁位置，不需要解包。 */
function asarPlacement(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return "unknown";
  }
  if (buffer.includes(Buffer.from(PATCHED))) return "inside";
  if (buffer.includes(Buffer.from(PATCHED_OUTSIDE))) return "outside";
  return "none";
}

/**
 * 可还原的原始备份候选，和 index.js 的 findAutoplayBackup() 保持一致：
 * 固定备份优先，其次 app-backups 里手工留的 app-before-autoplay-policy*.asar。
 * 只接受「不含补丁标记」的包，已打补丁的备份不能用来还原。
 */
function restoreCandidates(hanaHome, asarPath) {
  const backupRoot = path.join(hanaHome, "app-backups");
  const files = [path.join(backupRoot, BACKUP_DIR_NAME, "app.asar")];
  try {
    for (const name of fs.readdirSync(backupRoot)) {
      if (/^app-before-autoplay-policy.*\.asar$/i.test(name) || /^app\.asar\.before-/i.test(name)) {
        files.push(path.join(backupRoot, name));
      }
    }
  } catch {
    /* 没有 app-backups 时只用固定备份 */
  }
  return files
    .map((file) => path.resolve(file))
    .filter((file) => file !== path.resolve(asarPath))
    .filter((file) => isFile(file) && asarPlacement(file) === "none");
}

/** 收集本机可能存放 asar 模块的 node_modules 目录。 */
function nodeModulesCandidates(home, asarPath) {
  const dirs = [];
  const push = (dir) => {
    if (dir && isDir(dir)) dirs.push(path.resolve(dir));
  };

  let cursor = SCRIPT_DIR;
  for (let depth = 0; depth < 6; depth += 1) {
    push(path.join(cursor, "node_modules"));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const localAppData = process.env.LOCALAPPDATA || "";
  const appData = process.env.APPDATA || "";
  push(path.join(appData, "npm", "node_modules"));
  push(path.join(localAppData, "npm-cache", "lib", "node_modules"));
  push(path.join(home, "node_modules"));

  for (const dir of listDirs(path.join(localAppData, "pi-node", "current"))) {
    push(path.join(dir, "node_modules"));
  }
  for (const dir of listDirs(path.join(localAppData, "npm-cache", "_npx"))) {
    push(path.join(dir, "node_modules"));
  }
  for (const dir of listDirs(path.join(appData, "npm-cache", "_npx"))) {
    push(path.join(dir, "node_modules"));
  }

  // Hana 自带/解包目录里的 asar 模块：resources/app.asar.unpacked、resources/app 等。
  for (const resources of [asarPath ? path.dirname(asarPath) : "", path.dirname(asarPathOf())]) {
    if (!resources) continue;
    push(path.join(resources, "app.asar.unpacked", "node_modules"));
    push(path.join(resources, "app", "node_modules"));
    push(path.join(resources, "node_modules"));
    for (const dir of listDirs(path.join(resources, "app.asar.unpacked"))) {
      push(path.join(dir, "node_modules"));
    }
  }

  return [...new Set(dirs)];
}

function asarPathOf() {
  return path.join(path.dirname(process.execPath || ""), "resources", "app.asar");
}

/**
 * 解包/打包的工作目录。优先用 App 目录下的 patch/hana-asar-work；
 * App 目录只读（例如安装在受保护位置）时退回到 HANA_HOME，保证仍能安装。
 */
function resolveWorkRoot(appDir, home) {
  const preferred = path.join(appDir, "patch", "hana-asar-work");
  try {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    return path.join(home, "app-backups", BACKUP_DIR_NAME, "hana-asar-work");
  }
}

function resolveEntry(dir) {
  const pkgFile = path.join(dir, "package.json");
  if (!isFile(pkgFile)) return null;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  } catch {
    return null;
  }
  let entry = typeof pkg.main === "string" ? pkg.main : "index.js";
  if (typeof pkg.exports === "string") {
    entry = pkg.exports;
  } else if (pkg.exports && typeof pkg.exports === "object") {
    const dot = pkg.exports["."];
    if (typeof dot === "string") entry = dot;
    else if (dot && typeof dot === "object") {
      entry = dot.import || dot.require || dot.default || entry;
    }
  }
  const file = path.resolve(dir, entry);
  return isFile(file) ? file : null;
}

/** 在本机找到可用的 asar 模块；返回 {dir, entry}。 */
function findAsarModule(home, asarPath) {
  const candidates = nodeModulesCandidates(home, asarPath);
  const searched = [];
  // 先按模块名优先级整体找一遍（asar v3 优先），再退回其它候选目录。
  for (const name of MODULE_NAMES) {
    for (const nodeModules of candidates) {
      const dir = path.join(nodeModules, name);
      if (!isDir(dir)) continue;
      const entry = resolveEntry(dir);
      if (entry) return { dir, entry, searched };
      searched.push(dir);
    }
  }
  return { dir: null, entry: null, searched };
}

async function loadAsar(home, asarPath) {
  const found = findAsarModule(home, asarPath);
  if (!found.entry) {
    const hint = found.searched.length ? `（已检查：${found.searched.join("；")}）` : "";
    fail(`未找到 asar 模块，请先安装 @electron/asar${hint}`);
  }
  let mod;
  try {
    mod = await import(pathToFileURL(found.entry).href);
  } catch (error) {
    fail(
      `asar 模块加载失败（${found.entry}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const api = mod?.default && typeof mod.default === "object" ? { ...mod.default, ...mod } : mod;
  const extractAll = api.extractAll;
  const createPackage = api.createPackage || api.createPackageWithOptions;
  if (typeof extractAll !== "function" || typeof createPackage !== "function") {
    fail(`asar 模块缺少 extractAll/createPackage：${found.entry}`);
  }
  return { extractAll, createPackage, listPackage: api.listPackage, dir: found.dir };
}

/** 递归统计目录里的普通文件数量，用来核对打包前后没有丢文件。 */
function countFiles(dir) {
  let total = 0;
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(current, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) total += 1;
    }
  };
  walk(dir);
  return total;
}

function writeError(error, file) {
  const code = error && typeof error === "object" ? error.code : "";
  const message = error instanceof Error ? error.message : String(error);
  if (["EPERM", "EACCES", "EBUSY", "EROFS"].includes(code)) {
    return `需要管理员权限：无法写入 ${file}（${code}）。请以管理员身份运行 Hana 后重试，或手动把补丁包复制过去。`;
  }
  return `写入 ${file} 失败：${message}`;
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const hanaHome = path.resolve(args.home || path.join(process.env.USERPROFILE || ".", ".hanako"));
  const appDir = path.resolve(args.app || SCRIPT_DIR);
  const backupRoot = path.join(hanaHome, "app-backups", BACKUP_DIR_NAME);
  const stableBackup = path.join(backupRoot, "app.asar");

  const candidates = [
    args.asar,
    process.env.HANA_ASAR_PATH,
    path.join(path.dirname(process.execPath || ""), "resources", "app.asar"),
    "C:\\Program Files\\HanaAgent\\resources\\app.asar",
    "/Applications/HanaAgent.app/Contents/Resources/app.asar",
    "/opt/HanaAgent/resources/app.asar",
  ].filter(Boolean);
  const asarPath = candidates.find(isFile);
  if (!asarPath) fail("没有找到 Hana 的 app.asar；当前平台需要手动指定 --asar。");

  if (args.restore) {
    const candidates = restoreCandidates(hanaHome, asarPath);
    if (!candidates.length) {
      fail(
        `找不到未打补丁的 app.asar 备份，无法还原；请手动把原始包放到 ${stableBackup}`,
      );
    }
    const source = candidates[0];
    try {
      fs.copyFileSync(source, asarPath);
    } catch (error) {
      fail(writeError(error, asarPath));
    }
    if (asarPlacement(asarPath) !== "none") fail("还原后 app.asar 仍检测到自动播放补丁标记。");
    emit({
      ok: true,
      installed: false,
      changed: 1,
      alreadyPatched: false,
      detail: `已从备份 ${source} 还原 ${asarPath}`,
    });
    return;
  }

  const current = asarPlacement(asarPath);
  if (current === "inside") {
    emit({
      ok: true,
      installed: true,
      changed: 0,
      alreadyPatched: true,
      detail: isFile(stableBackup)
        ? "已安装自动播放补丁，无需重复操作"
        : "已安装自动播放补丁，但找不到未打补丁的备份，暂不能自动还原",
    });
    return;
  }

  const asar = await loadAsar(hanaHome, asarPath);

  /*
   * 只有当前包完全未打补丁时才写稳定备份；已有有效原始备份不覆盖，
   * 保证重复执行不破坏备份。当前包是「补丁位置写错」时，包里已经带了标记，
   * 不能拿它当原始备份，这里直接跳过备份、只修位置。
   */
  if (current === "none") {
    try {
      fs.mkdirSync(backupRoot, { recursive: true });
      if (!isFile(stableBackup) || asarPlacement(stableBackup) !== "none") {
        fs.copyFileSync(asarPath, stableBackup);
      }
    } catch (error) {
      fail(`无法备份 app.asar，已停止安装以避免无法还原：${oneLine(error instanceof Error ? error.message : error)}`);
    }
    if (asarPlacement(stableBackup) !== "none") fail("备份中仍检测到自动播放补丁，不能作为原始备份。");
  }

  const workRoot = resolveWorkRoot(appDir, hanaHome);
  const extractDir = path.join(workRoot, "app");
  const packedPath = path.join(workRoot, "app-patched.asar");
  fs.rmSync(extractDir, { recursive: true, force: true });

  try {
    await asar.extractAll(asarPath, extractDir);
  } catch (error) {
    fail(`解开 app.asar 失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const mainPath = path.join(extractDir, ...MAIN_BUNDLE_REL);
  if (!isFile(mainPath)) fail(`解包后找不到 ${path.join(...MAIN_BUNDLE_REL)}。`);

  let source = fs.readFileSync(mainPath, "utf8");
  let changed = 0;
  const placement = markerPlacement(source);
  if (placement === "none") {
    if (!source.includes(TARGET)) {
      fail("main.bundle.cjs 里找不到主窗口 webPreferences 文本；Hana 可能已升级，补丁未写入。");
    }
    source = source.replace(TARGET, PATCHED);
    changed = 1;
  } else if (placement === "outside") {
    // 修掉旧脚本把 autoplayPolicy 拼在 webPreferences 外面的包。
    source = source.replace(PATCHED_OUTSIDE, PATCHED);
    changed = 1;
  }
  if (changed) fs.writeFileSync(mainPath, source, "utf8");

  try {
    execFileSync(process.execPath, ["--check", mainPath], { stdio: "pipe" });
  } catch (error) {
    const raw = error && error.stderr ? String(error.stderr) : "";
    fail(`main.bundle.cjs 语法检查未通过，已中止打包。${oneLine(raw)}`);
  }

  fs.rmSync(packedPath, { force: true });
  try {
    await asar.createPackage(extractDir, packedPath);
  } catch (error) {
    fail(`重新打包 app.asar 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isFile(packedPath) || asarPlacement(packedPath) !== "inside") {
    fail("打包结果里没有检测到写在 webPreferences 内的自动播放补丁。");
  }

  // 打包结果必须至少和磁盘上解出来的文件一样多，防止 asar 版本差异悄悄漏文件。
  const diskFiles = countFiles(extractDir);
  if (typeof asar.listPackage === "function") {
    let packedFiles = 0;
    try {
      packedFiles = asar
        .listPackage(packedPath, { isPack: false })
        .filter((rel) => rel && !rel.endsWith("/")).length;
    } catch (error) {
      fail(`无法校验打包结果：${error instanceof Error ? error.message : String(error)}`);
    }
    if (packedFiles < diskFiles) {
      fail(`打包结果只含 ${packedFiles} 个条目，少于解包的 ${diskFiles} 个文件，已中止写入。`);
    }
  }

  try {
    fs.copyFileSync(packedPath, asarPath);
  } catch (error) {
    fail(writeError(error, asarPath));
  }
  if (asarPlacement(asarPath) !== "inside") {
    fail("写入后复核失败：app.asar 里的 autoplayPolicy 不在 webPreferences 内。");
  }

  emit({
    ok: true,
    installed: true,
    changed,
    alreadyPatched: false,
    detail: `已写入 ${asarPath}，重启 Hana 后生效`,
  });
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
