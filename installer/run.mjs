import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] || fallback : fallback;
}

const appDir = path.resolve(arg("--app-dir", path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..")));
const hanaHome = path.resolve(arg("--hana-home", path.join(os.homedir(), ".hanako")));
const mode = arg("--mode", "all");
const nodePath = process.execPath;
const noAutostart = args.includes("--no-autostart");
const noStart = args.includes("--no-start");

const providerSource = path.join(appDir, "provider-plugin");
const providerTarget = path.join(hanaHome, "provider-plugins", "doubao-ime");
const serviceSource = path.join(appDir, "service");
const serviceTarget = path.join(hanaHome, "app-data", "voice-input", "service");
/*
 * 渲染层补丁只做「注入我们自己的脚本」。
 *
 * 旧做法是改写宿主的打包 JS（换变量名、插 React 逻辑），Hana 每次升级
 * 都会重排 chunk、重命名压缩变量，补丁随即变成悬空引用，直接把输入框打白。
 * 现在改成只往 index.html 加一行 `<script src="./hana-voice-input-mic.js">`，
 * 麦克风按钮由脚本自己在 DOM 上挂载，宿主代码一行都不动。
 */
const patcher = path.join(appDir, "installer", "patcher", "install-script.mjs");

/*
 * 补丁状态 = 主聊天页里有没有我们那一行注入。
 *
 * 不再去看宿主 JS 里的标记：现在补丁根本不碰宿主代码，
 * 唯一的事实来源就是 index.html 里的 `<script src="./hana-voice-input-mic.js">`
 * 以及这个文件本身在不在。
 */
function readRendererStatus() {
  const root = path.join(hanaHome, "artifacts", "renderer");
  if (!fs.existsSync(root)) return { patched: false, file: null };
  const candidates = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const page = path.join(dir, "index.html");
    if (!fs.existsSync(page)) continue;
    const html = fs.readFileSync(page, "utf8");
    if (!/src="\.\/assets\/main-[^"]+\.js"/.test(html)) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    candidates.push({ dir, page, html, mtime });
  }
  candidates.sort((left, right) => right.mtime - left.mtime);
  const latest = candidates[0];
  if (!latest) return { patched: false, file: null };
  /* 只认本 App 自己的注入标记与脚本名，不碰朗读的注入。 */
  const script = path.join(latest.dir, "hana-voice-input-mic.js");
  return {
    patched:
      latest.html.includes("data-hana-voice-input-mic") && fs.existsSync(script),
    file: latest.page,
    dir: latest.dir,
    shortcut: fs.existsSync(script),
  };
}

/**
 * 渲染层补丁的版本指纹。
 *
 * Hana 每次升级都会换渲染器目录名、重新压缩入口包。补丁打在旧构建上
 * 等于没打，所以把「目录名 + 入口包体积」记进状态文件；下次启动只要
 * 指纹变了，就说明宿主换了一版，需要重新打补丁。
 */
function patchFingerprint(pageFile) {
  try {
    const version = path.basename(path.dirname(pageFile));
    const size = fs.statSync(pageFile).size;
    return `${version}:${size}`;
  } catch {
    return "";
  }
}

const patchStateFile = path.join(hanaHome, "app-data", "voice-input", "renderer-patch.json");

function patchScriptFingerprint() {
  try {
    return crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(appDir, "installer", "assets", "voice-mic.js")))
      .digest("hex")
      .slice(0, 12);
  } catch {
    return "";
  }
}

function readPatchState() {
  try {
    const value = JSON.parse(fs.readFileSync(patchStateFile, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writePatchState(patch) {
  try {
    fs.mkdirSync(path.dirname(patchStateFile), { recursive: true });
    fs.writeFileSync(
      patchStateFile,
      `${JSON.stringify({ ...patch, at: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    /* 状态写不进去不影响补丁本身 */
  }
}

/**
 * 判断当前渲染器上的补丁是否「还是这一版的」。
 *
 * 三种情况都算过期：
 *   1. 状态文件里的指纹与当前构建不一致；
 *   2. 关键标记缺失（被宿主升级覆盖掉了）；
 *   3. 快捷脚本不见了。
 */
function patchNeedsRebuild() {
  const status = readRendererStatus();
  if (!status.patched || !status.file) return { needed: true, reason: "未安装或标记缺失" };
  const current = patchFingerprint(status.file);
  const saved = readPatchState();
  if (!current) return { needed: true, reason: "读不到当前渲染器" };
  if (saved.fingerprint && saved.fingerprint !== current) {
    return { needed: true, reason: `Hana 已升级（${saved.fingerprint} → ${current}）` };
  }
  const script = patchScriptFingerprint();
  if (saved.script && script && saved.script !== script) {
    return { needed: true, reason: `补丁脚本已更新（${saved.script} → ${script}）` };
  }
  return { needed: false, reason: "已是最新" };
}

function log(message) {
  console.log(message);
}

function withPermission(script, scriptArgs = [], options = {}) {
  return [
    "--no-warnings",
    "--permission",
    `--allow-fs-read=${os.homedir()}`,
    `--allow-fs-read=${os.tmpdir()}`,
    /*
     * App 自己可能在 Hana 目录之外（例如开发目录 D:\…）。
     * 补丁脚本要从这里读 speaker/anchors 模块，不给读权限会
     * 在 import 阶段就 ERR_ACCESS_DENIED。
     */
    `--allow-fs-read=${appDir}`,
    `--allow-fs-write=${os.homedir()}`,
    `--allow-fs-write=${os.tmpdir()}`,
    ...(options.childProcess ? ["--allow-child-process"] : []),
    script,
    ...scriptArgs,
  ];
}

function copyTree(source, target, options = {}) {
  if (!fs.existsSync(source)) throw new Error(`源目录不存在：${source}`);
  fs.mkdirSync(target, { recursive: true });
  const preserve = new Set(options.preserve || []);
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    dereference: true,
    filter: (entry) => !preserve.has(path.basename(entry)),
  });
}

function psQuote(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

function xmlEscape(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function installWindowsAutostart() {
  const hidden = path.join(serviceTarget, "start-hidden.ps1");
  fs.writeFileSync(
    hidden,
    [
      '$ErrorActionPreference = "SilentlyContinue"',
      "$root = Split-Path -Parent $MyInvocation.MyCommand.Path",
      `$node = ${psQuote(nodePath)}`,
      '$script = Join-Path $root "standalone.mjs"',
      '$pause = Join-Path $root "service-paused"',
      "while ($true) {",
      "  if (-not (Test-Path $pause)) {",
      "    & $node $script",
      "  }",
      "  Start-Sleep -Seconds 3",
      "}",
      "",
    ].join("\r\n"),
    "utf8",
  );
  const startup = path.join(
    process.env.APPDATA || "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
  );
  fs.mkdirSync(startup, { recursive: true });
  const legacyVbs = path.join(startup, "Hana-Doubao-ASR.vbs");
  try {
    fs.rmSync(legacyVbs, { force: true });
  } catch {
    // Old autostart entry is optional.
  }
  const vbs = path.join(startup, "Hana-Voice-Input-ASR.vbs");
  fs.writeFileSync(
    vbs,
    [
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${hidden}""", 0, False`,
      "",
    ].join("\r\n"),
    "utf8",
  );
  log(`[ok] Windows 自启动：${vbs}`);
}

function installMacAutostart() {
  const launchAgents = path.join(os.homedir(), "Library", "LaunchAgents");
  fs.mkdirSync(launchAgents, { recursive: true });
  const legacyPlist = path.join(launchAgents, "com.hana.doubao-asr.plist");
  try {
    fs.rmSync(legacyPlist, { force: true });
  } catch {
    // Old autostart entry is optional.
  }
  const plist = path.join(launchAgents, "com.hana.voice-input-asr.plist");
  const standalone = path.join(serviceTarget, "standalone.mjs");
  const logPath = path.join(serviceTarget, "doubao-service.log");
  fs.writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.hana.voice-input-asr</string>
  <key>ProgramArguments</key>
  <array><string>${xmlEscape(nodePath)}</string><string>${xmlEscape(standalone)}</string></array>
  <key>WorkingDirectory</key><string>${xmlEscape(serviceTarget)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`,
    "utf8",
  );
  log(`[ok] macOS LaunchAgent：${plist}`);
  log('    如未自动加载，运行：launchctl load -w "' + plist + '"');
}

function installLinuxAutostart() {
  const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
  fs.mkdirSync(unitDir, { recursive: true });
  const legacyUnit = path.join(unitDir, "hana-doubao-asr.service");
  try {
    fs.rmSync(legacyUnit, { force: true });
  } catch {
    // Old autostart entry is optional.
  }
  const unit = path.join(unitDir, "hana-voice-input-asr.service");
  fs.writeFileSync(
    unit,
    `[Unit]
Description=Hana Doubao IME ASR service
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${serviceTarget}
ExecStart="${nodePath}" "${path.join(serviceTarget, "standalone.mjs")}"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`,
    "utf8",
  );
  log(`[ok] Linux systemd user unit：${unit}`);
  log("    启用：systemctl --user daemon-reload && systemctl --user enable --now hana-voice-input-asr");
}

function installProvider() {
  copyTree(providerSource, providerTarget);
  log(`[ok] Provider：${providerTarget}`);
}

function installServiceFiles() {
  copyTree(serviceSource, serviceTarget, {
    preserve: ["doubao-credentials.json", "service-status.json", "doubao-service.log"],
  });
  log(`[ok] 服务文件：${serviceTarget}`);
}

function patchRenderer() {
  log("[..] 注入输入框麦克风脚本");
  const apply = spawnSync(
    process.execPath,
    withPermission(
      patcher,
      ["--home", hanaHome, "--app", appDir],
      { childProcess: false },
    ),
    {
    cwd: appDir,
    stdio: "inherit",
    env: { ...process.env, HANA_HOME: hanaHome },
    },
  );
  if (apply.status !== 0) {
    throw new Error("注入麦克风脚本失败");
  }
  const status = readRendererStatus();
  writePatchState({
    fingerprint: status.file ? patchFingerprint(status.file) : "",
    script: patchScriptFingerprint(),
    patched: status.patched === true,
  });
  log("[ok] 渲染层补丁完成，重启 Hana 后生效");
}

async function startService() {
  const standalone = path.join(serviceTarget, "standalone.mjs");
  const pauseFile = path.join(serviceTarget, "service-paused");
  try {
    fs.rmSync(pauseFile, { force: true });
  } catch {
    // Pause marker is optional.
  }
  const child = spawn(
    nodePath,
    withPermission(standalone, [], { childProcess: false }),
    {
    cwd: serviceTarget,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    },
  );
  child.unref();
  const waitForHealth = async () => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch("http://127.0.0.1:41999/health", {
          signal: AbortSignal.timeout(800),
        });
        if (response.ok) {
          const health = await response.json();
          if (health?.running === true) return true;
        }
      } catch {
        // Keep polling until the deadline.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  };
  const healthy = await waitForHealth();
  if (healthy) {
    log(`[ok] 服务已启动（pid ${child.pid}）`);
  } else {
    log(`[warn] 服务进程已拉起（pid ${child.pid}），但 6 秒内健康检查未通过`);
  }
}

log(`系统：${process.platform}`);
log(`Hana 目录：${hanaHome}`);
log(`Node：${nodePath}`);

if (mode === "status") {
  const provider = path.join(
    hanaHome,
    "provider-plugins",
    "doubao-ime",
    "providers",
    "doubao-ime.json",
  );
  let service = null;
  try {
    const response = await fetch("http://127.0.0.1:41999/health", {
      signal: AbortSignal.timeout(1500),
    });
    if (response.ok) service = await response.json();
  } catch {
    service = null;
  }
  let autostart = null;
  try {
    if (process.platform === "win32") {
      autostart = fs.existsSync(
        path.join(
          process.env.APPDATA || "",
          "Microsoft",
          "Windows",
          "Start Menu",
          "Programs",
          "Startup",
          "Hana-Voice-Input-ASR.vbs",
        ),
      );
    } else if (process.platform === "darwin") {
      autostart = fs.existsSync(
        path.join(os.homedir(), "Library", "LaunchAgents", "com.hana.voice-input-asr.plist"),
      );
    } else {
      autostart = fs.existsSync(
        path.join(os.homedir(), ".config", "systemd", "user", "hana-voice-input-asr.service"),
      );
    }
  } catch {
    autostart = null;
  }
  console.log(
    JSON.stringify({
      platform: process.platform,
      node: nodePath,
      provider: { installed: fs.existsSync(provider), file: provider },
      patch: readRendererStatus(),
      patchState: readPatchState(),
      patchStale: patchNeedsRebuild(),
      service,
      autostart,
    }),
  );
  process.exit(0);
}

/*
 * `--mode patch-if-stale`：只在这一版补丁确实过期时才重打。
 *
 * 这是 Hana 每次启动都会走的那条路：绝大多数时候什么都不做，
 * 只有宿主升级、标记被覆盖、脚本丢失时才真正写文件。
 */
if (mode === "patch-if-stale") {
  const stale = patchNeedsRebuild();
  if (!stale.needed) {
    log(`[skip] 渲染层补丁无需重建：${stale.reason}`);
    process.exit(0);
  }
  log(`[..] 渲染层补丁需要重建：${stale.reason}`);
  try {
    patchRenderer();
  } catch (error) {
    console.error(`[error] ${error.message}`);
    process.exit(1);
  }
  process.exit(0);
}

let failed = false;

try {
  if (mode === "all" || mode === "provider") installProvider();
  if (mode === "all" || mode === "service") {
    installServiceFiles();
    if (!noAutostart) {
      if (process.platform === "win32") installWindowsAutostart();
      else if (process.platform === "darwin") installMacAutostart();
      else installLinuxAutostart();
    }
    if (!noStart) await startService();
  }
  if (mode === "all" || mode === "patch") patchRenderer();
} catch (error) {
  failed = true;
  console.error(`[error] ${error.message}`);
}

if (failed) process.exit(1);
log("[done] 安装完成");
