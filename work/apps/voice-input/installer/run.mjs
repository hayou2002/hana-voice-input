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
const patcher = path.join(appDir, "installer", "patcher", "apply.mjs");

function readRendererStatus() {
  const root = path.join(hanaHome, "artifacts", "renderer");
  if (!fs.existsSync(root)) return { patched: false, file: null };
  const candidates = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const assets = path.join(root, entry.name, "assets");
    if (!fs.existsSync(assets)) continue;
    const card = fs
      .readdirSync(assets)
      .filter((file) => /^CardShell-.*\.js$/.test(file))
      .map((file) => path.join(assets, file))
      .find((file) => fs.readFileSync(file, "utf8").includes("audio-recording-card"));
    if (card) candidates.push({ card, mtime: fs.statSync(card).mtimeMs });
  }
  candidates.sort((left, right) => right.mtime - left.mtime);
  const latest = candidates[0];
  if (!latest) return { patched: false, file: null };
  const source = fs.readFileSync(latest.card, "utf8");
  const shortcutScript = path.join(
    path.dirname(path.dirname(latest.card)),
    "voice-input-enhance.js",
  );
  return {
    patched:
      source.includes("__hnaOn") &&
      source.includes("__hnaLive") &&
      fs.existsSync(shortcutScript) &&
      fs.readFileSync(shortcutScript, "utf8").includes("__hnaVoiceShortcut"),
    file: latest.card,
    shortcut: fs.existsSync(shortcutScript),
  };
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
  log("[..] 检查渲染层锚点");
  const check = spawnSync(
    process.execPath,
    withPermission(patcher, ["--check"], { childProcess: true }),
    {
    cwd: appDir,
    stdio: "inherit",
    env: { ...process.env, HANA_HOME: hanaHome },
    },
  );
  if (check.status !== 0) {
    throw new Error("补丁检查失败：当前 Hana 版本需要适配锚点");
  }
  log("[..] 应用渲染层补丁");
  const apply = spawnSync(
    process.execPath,
    withPermission(patcher, [], { childProcess: true }),
    {
    cwd: appDir,
    stdio: "inherit",
    env: { ...process.env, HANA_HOME: hanaHome },
    },
  );
  if (apply.status !== 0) {
    throw new Error("补丁应用失败，已自动恢复备份");
  }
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
      service,
      autostart,
    }),
  );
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
