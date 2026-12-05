import { defineApp } from "./sdk/app-contract/server-client.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ASR_PRESETS, LOCAL_ASR_BY_ID } from "./voice/asr-catalog.js";
import { transcribeProfile } from "./voice/asr/adapters.js";
import {
  localStatus,
  modelInstalled,
  ensureRuntime,
  startModelDownload,
  removeModel,
  cleanupAsrArtifacts,
} from "./voice/asr/models.js";
import {
  readAsrConfig,
  writeAsrConfig,
  toPublicAsr,
  findAsrProfile,
  enabledAsrProfiles,
} from "./voice/asr-store.js";
import { loadSettings, saveSettings } from "./voice/settings-store.js";

export const name = "voice-input";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const STATUS_TTL_MS = 8000;
const INSTALL_TIMEOUT_MS = 180000;
const STATUS_TIMEOUT_MS = 15000;
const LOG_LIMIT = 400;
const ASR_JOB_TTL_MS = 10 * 60 * 1000;
const ASR_JOB_LIMIT = 4;
const ASR_MAX_AUDIO_BASE64 = 44 * 1024 * 1024;
const ASR_JOBS = new Map();

function pruneAsrJobs(now = Date.now()) {
  const cutoff = now - ASR_JOB_TTL_MS;
  for (const [id, job] of ASR_JOBS) {
    if (job.createdAt < cutoff) ASR_JOBS.delete(id);
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error || "");
}

/**
 * 检测一个识别方案是否「看起来可用」。
 * 只做格式/下载/连通性检查，不真的发一段录音：
 *   - 云端：校验地址、模型、密钥格式。
 *   - 本地：校验模型与运行时都已下载。
 *   - 豆包：访问 /health。
 *   - 系统：说明当前没有文件转写入口。
 */
async function probeAsrProfile(profile, dataDir, sdk) {
  const category = profile.category;
  if (category === "cloud") {
    if (profile.presetId === "openai-realtime") {
      const wsUrl =
        profile.options?.websocketUrl || profile.websocketUrl || profile.baseUrl || "";
      if (!/^wss?:\/\/\S+/i.test(wsUrl)) {
        return { ok: false, error: "OpenAI Realtime 需要 wss:// 开头的接口地址。" };
      }
      if (!profile.model) return { ok: false, error: "还没有填写模型 ID。" };
      if (!profile.apiKey) return { ok: false, error: "还没有填写接口密钥。" };
      return { ok: true, message: "WebSocket 地址、模型和密钥格式正确。" };
    }
    let url;
    try {
      url = new URL(profile.baseUrl);
    } catch {
      return { ok: false, error: "接口地址格式无效。" };
    }
    if (!/^https?:$/.test(url.protocol)) {
      return { ok: false, error: "云端识别需要 http/https 接口地址。" };
    }
    if (!profile.model) return { ok: false, error: "还没有填写模型 ID。" };
    if (!profile.apiKey) return { ok: false, error: "还没有填写接口密钥。" };
    return {
      ok: true,
      message: "地址、模型和密钥格式都正确；实际转写会在第一次使用时验证密钥。",
    };
  }
  if (category === "local") {
    const status = localStatus(dataDir);
    const installed = modelInstalled(dataDir, profile.localModelId);
    return {
      ok: installed && status.runtimeInstalled,
      message: !profile.localModelId
        ? "还没有选择本地模型。"
        : !installed
          ? "本地模型还没有下载。"
          : status.runtimeInstalled
            ? "本地模型与 sherpa-onnx 运行时都已安装。"
            : "模型已下载，但识别运行时还没有安装；请先安装运行时。",
    };
  }
  if (profile.presetId === "doubao-ime") {
    const base = String(profile.baseUrl || "http://127.0.0.1:41999").replace(/\/+$/, "");
    const startedAt = Date.now();
    try {
      const doFetch = typeof sdk?.network?.fetch === "function" ? sdk.network.fetch : fetch;
      const response = await doFetch(`${base}/health`, {
        method: "GET",
        timeoutMs: 4000,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        return { ok: false, error: `本机语音输入服务返回 HTTP ${response.status}。` };
      }
      const running = payload?.running !== false;
      return {
        ok: running,
        latencyMs: Date.now() - startedAt,
        engine: payload?.engine || "",
        message: running
          ? `本机语音输入服务已连接${payload?.engine ? `（${payload.engine}）` : ""}。`
          : "本机语音输入服务已启动，但当前没有可用引擎。",
      };
    } catch (error) {
      return {
        ok: false,
        error: `连不上本机语音输入服务（${base}）：${errorText(error)}`,
      };
    }
  }
  if (profile.presetId === "system") {
    return {
      ok: false,
      error: "系统语音识别在当前 Hana 没有文件转写入口；请使用本地模型或云端方案。",
    };
  }
  return { ok: true, message: "配置已保存。" };
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readTail(file, limit = LOG_LIMIT) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

function appendLog(file, message) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${message}\n`, "utf8");
  } catch {
    // Logging is best effort; the API response still carries the message.
  }
}

function stamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours(),
  )}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function isNodeRuntime(candidate) {
  const name = path.basename(candidate || "").toLowerCase();
  if (!name.startsWith("node")) return false;
  if (name.includes("hana-server")) return false;
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

async function findNode(sdk) {
  // Hana launches app hosts with its own managed Node runtime, so the
  // current executable is the most portable source across platforms.
  const runtime = (process.env.HANA_NODE_RUNTIME || "").trim();
  if (runtime && isNodeRuntime(runtime)) return runtime;
  if (isNodeRuntime(process.execPath)) return process.execPath;

  try {
    const info = await sdk.process?.resolveExecutable?.({
      candidates: ["node", "node.exe"],
    });
    if (info?.path) return info.path;
  } catch {
    // Capability may not be granted; fall through to common install paths.
  }

  const candidates = [
    process.env.HANA_NODE,
    process.env.NODE,
    process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "",
    process.platform === "win32"
      ? "C:\\Program Files (x86)\\nodejs\\node.exe"
      : "",
    process.platform === "darwin" ? "/opt/homebrew/bin/node" : "",
    process.platform === "darwin" ? "/usr/local/bin/node" : "",
    process.platform === "linux" ? "/usr/bin/node" : "",
    process.platform === "linux" ? "/usr/local/bin/node" : "",
  ].filter(Boolean);

  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const piRoot = path.join(process.env.LOCALAPPDATA, "pi-node", "current");
    try {
      for (const entry of fs.readdirSync(piRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const candidate = path.join(piRoot, entry.name, "node.exe");
          if (fs.existsSync(candidate)) candidates.push(candidate);
        }
      }
    } catch {
      // Optional local Node installations.
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.basename(candidate).toLowerCase().includes("hana-server")) continue;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function permissionArgs() {
  return [
    "--no-warnings",
    "--permission",
    `--allow-fs-read=${os.homedir()}`,
    `--allow-fs-read=${os.tmpdir()}`,
    `--allow-fs-write=${os.homedir()}`,
    `--allow-fs-write=${os.tmpdir()}`,
    "--allow-child-process",
  ];
}

function statusPermissionArgs() {
  return [
    "--no-warnings",
    "--permission",
    `--allow-fs-read=${os.homedir()}`,
    `--allow-fs-read=${os.tmpdir()}`,
    "--allow-child-process",
  ];
}

function childEnv(hanaHome) {
  const env = { ...process.env, HANA_HOME: hanaHome };
  delete env.NODE_OPTIONS;
  return env;
}

function killTree(child) {
  if (!child || child.killed) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).on("error", () => {});
      return;
    } catch {
      // Fall through to a direct kill.
    }
  }
  try {
    process.kill(-child.pid, "SIGKILL");
    return;
  } catch {
    // The child may not own a process group.
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

function spawnNode(node, args, options = {}) {
  return spawn(node, args, {
    cwd: appDir,
    windowsHide: true,
    detached: process.platform !== "win32",
    ...options,
  });
}

function runInstaller(sdk, hanaHome, mode, logFile) {
  return new Promise(async (resolve) => {
    const node = await findNode(sdk);
    if (!node) {
      const error =
        "未找到 Node.js。请先安装 Node.js 20+，或在系统 PATH 中提供 node；安装后重试。";
      appendLog(logFile, `[${stamp()}] [error] ${error}`);
      resolve({ ok: false, error, logs: "" });
      return;
    }

    const args = [
      ...permissionArgs(),
      path.join(appDir, "installer", "run.mjs"),
      "--app-dir",
      appDir,
      "--hana-home",
      hanaHome,
      "--mode",
      mode,
    ];

    let child;
    try {
      child = spawnNode(node, args, { env: childEnv(hanaHome) });
    } catch (error) {
      const message =
        `无法启动安装器：${error.message}。` +
        "请在扩展权限中允许“运行本机命令”，然后重启 Hana 再试。";
      appendLog(logFile, `[${stamp()}] [error] ${message}`);
      resolve({ ok: false, error: message, logs: "" });
      return;
    }

    let logs = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const body = logs.trim();
      if (body) {
        appendLog(logFile, `[${stamp()}] [install:${mode}] 开始`);
        appendLog(logFile, body);
        appendLog(
          logFile,
          `[${stamp()}] [install:${mode}] ${result.ok ? "完成" : `失败：${result.error}`}`,
        );
      }
      resolve({ ...result, logs: body });
    };

    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, error: "安装超时（180 秒），已终止安装进程，请查看日志" });
    }, INSTALL_TIMEOUT_MS);

    child.stdout.on("data", (data) => {
      logs += data.toString();
    });
    child.stderr.on("data", (data) => {
      logs += data.toString();
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        error:
          `安装器启动失败：${error.message}。` +
          "请在扩展权限中允许“运行本机命令”，然后重启 Hana 再试。",
      });
    });
    child.on("close", (code) => {
      finish({
        ok: code === 0,
        code,
        error: code === 0 ? null : "安装器返回失败，请查看日志",
      });
    });
  });
}

function probeInstallerStatus(sdk, hanaHome) {
  return new Promise(async (resolve) => {
    const fallback = {
      platform: process.platform,
      node: await findNode(sdk),
      provider: null,
      patch: null,
      service: null,
      probe: { ok: false, error: null },
    };
    if (!fallback.node) {
      resolve({
        ...fallback,
        probe: { ok: false, error: "未找到 Node.js，无法运行状态检测" },
      });
      return;
    }

    const args = [
      ...statusPermissionArgs(),
      path.join(appDir, "installer", "run.mjs"),
      "--app-dir",
      appDir,
      "--hana-home",
      hanaHome,
      "--mode",
      "status",
    ];

    let child;
    try {
      child = spawnNode(fallback.node, args, { env: childEnv(hanaHome) });
    } catch (error) {
      resolve({
        ...fallback,
        probe: { ok: false, error: `状态检测无法启动：${error.message}` },
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish({
        ...fallback,
        probe: { ok: false, error: "状态检测超时，请点刷新重试" },
      });
    }, STATUS_TIMEOUT_MS);

    child.stdout.on("data", (data) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    child.on("error", (error) => {
      finish({
        ...fallback,
        probe: { ok: false, error: `状态检测失败：${error.message}` },
      });
    });
    child.on("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/);
      let parsed = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim();
        if (!line.startsWith("{")) continue;
        try {
          parsed = JSON.parse(line);
          break;
        } catch {
          // Keep scanning for the JSON summary line.
        }
      }
      if (!parsed) {
        finish({
          ...fallback,
          probe: {
            ok: false,
            error:
              (stderr || stdout).trim().split(/\r?\n/).slice(-3).join(" ") ||
              `状态检测无输出（退出码 ${code}）`,
          },
        });
        return;
      }
      finish({
        ...fallback,
        ...parsed,
        probe: { ok: true, error: null },
      });
    });
  });
}

export default defineApp(async (sdk) => {
  const serviceDir = path.join(sdk.dataDir, "service");
  const statusFile = path.join(serviceDir, "service-status.json");
  const pauseFile = path.join(serviceDir, "service-paused");
  const installLogFile = path.join(sdk.dataDir, "install.log");
  const hanaHome = path.resolve(sdk.dataDir, "..", "..");
  /* 识别配置、本地模型与临时文件放在独立的 asr 目录，不碰话筒服务目录。 */
  const asrDataDir = path.join(sdk.dataDir, "asr");
  let busy = null;
  let statusCache = null;
  let statusInflight = null;
  let serviceStartPending = 0;

  const readServiceStatus = () => {
    const status = readJson(statusFile, null);
    if (!status) {
      return {
        ok: false,
        engine: "doubao-ime",
        running: false,
        error: "豆包本地服务未运行",
      };
    }
    const alive = Number.isInteger(status.pid) ? isPidAlive(status.pid) : null;
    return {
      ...status,
      ok: status?.ok !== false && alive !== false,
      running: status?.running === true && alive !== false,
      ...(alive === false ? { error: "服务进程已退出，请点“启动服务”" } : {}),
    };
  };

  const readStatus = async (fresh = false) => {
    const now = Date.now();
    if (!fresh && statusCache && now - statusCache.at < STATUS_TTL_MS) {
      return statusCache.value;
    }
    if (!fresh && statusInflight) return statusInflight;
    const probe = probeInstallerStatus(sdk, hanaHome)
      .then((probed) => {
        const value = {
          ...probed,
          service: probed.service || readServiceStatus(),
          checkedAt: new Date().toISOString(),
        };
        statusCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (statusInflight === probe) statusInflight = null;
      });
    statusInflight = probe;
    return probe;
  };

  const claim = (label) => {
    if (busy) return false;
    busy = label;
    return true;
  };

  const release = () => {
    busy = null;
    statusCache = null;
  };

  const runExclusive = async (c, label, task) => {
    if (!claim(label)) {
      return c.json({ ok: false, error: `正在${busy}，请稍候再试` }, 409);
    }
    try {
      return c.json(await task());
    } catch (error) {
      return c.json({ ok: false, error: error?.message || String(error) }, 500);
    } finally {
      release();
    }
  };

  await sdk.routes.register((app) => {
    app.get("/settings", async (c) => {
      const config = await loadSettings(sdk);
      return c.json({
        ...config,
        service: readServiceStatus(),
      });
    });

    app.post("/settings", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "请求内容不是合法 JSON" }, 400);
      }
      const patch = {};
      const changed = [];
      const assign = (key, value, label) => {
        if (value === undefined) return;
        patch[key] = value;
        changed.push(label);
      };
      if (typeof body.streaming === "boolean") {
        assign("streaming", body.streaming, "边说边显示");
      }
      if (["split", "native"].includes(body.buttonMode)) {
        assign("buttonMode", body.buttonMode, "按钮模式");
      }
      if (["auto", "zh", "en"].includes(body.language)) {
        assign("language", body.language, "识别语言");
      }
      if (["cursor", "append"].includes(body.insertMode)) {
        assign("insertMode", body.insertMode, "文字插入位置");
      }
      if (!changed.length) {
        return c.json({ ok: false, error: "没有可保存的设置项" }, 400);
      }
      await saveSettings(sdk, patch);
      statusCache = null;
      return c.json({ ok: true, changed });
    });

    app.get("/status", async (c) => {
      const fresh = c.req.query("fresh") === "1";
      try {
        return c.json(await readStatus(fresh));
      } catch (error) {
        return c.json(
          {
            platform: process.platform,
            node: null,
            provider: null,
            patch: null,
            service: readServiceStatus(),
            probe: { ok: false, error: error?.message || String(error) },
            checkedAt: new Date().toISOString(),
          },
          200,
        );
      }
    });

    app.get("/logs", async (c) => {
      const limit = Math.min(
        Math.max(Number(c.req.query("limit")) || 120, 20),
        LOG_LIMIT,
      );
      const service = readServiceStatus();
      const installer = readTail(installLogFile, limit);
      const serviceLog = service.logFile ? readTail(service.logFile, limit) : [];
      return c.json({
        installer,
        service: serviceLog,
        files: { installer: installLogFile, service: service.logFile || null },
      });
    });

    app.post("/logs/clear", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const source = body?.source === "service" ? "service" : "installer";
      if (source === "service") {
        const service = readServiceStatus();
        if (!service.logFile) {
          return c.json({ ok: false, error: "本地服务还没有日志文件" }, 409);
        }
        try {
          fs.writeFileSync(service.logFile, "", "utf8");
        } catch (error) {
          return c.json({ ok: false, error: error.message }, 500);
        }
        return c.json({ ok: true });
      }
      try {
        fs.rmSync(installLogFile, { force: true });
      } catch (error) {
        return c.json({ ok: false, error: error.message }, 500);
      }
      return c.json({ ok: true });
    });

    app.post("/install", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const mode = ["all", "patch", "service", "provider"].includes(body.mode)
        ? body.mode
        : "all";
      return runExclusive(c, "安装", () =>
        runInstaller(sdk, hanaHome, mode, installLogFile),
      );
    });

    /*
     * 补丁状态：把「当前这一版有没有打上」直接告诉卡片，
     * 用户不用翻设置页或看日志才知道话筒为什么没了。
     */
    app.get("/patch", async (c) => {
      const status = await readStatus(c.req.query("fresh") === "1");
      return c.json({
        ok: true,
        patch: status?.patch || { patched: false, file: null },
        state: status?.patchState || {},
        stale: status?.patchStale || { needed: true, reason: "状态未知" },
      });
    });

    app.post("/patch/repair", async (c) => {
      return runExclusive(c, "修复补丁", () =>
        runInstaller(sdk, hanaHome, "patch-if-stale", installLogFile),
      );
    });

    app.get("/service", async (c) => {
      return c.json(readServiceStatus());
    });

    app.post("/service/start", async (c) => {
      return runExclusive(c, "启动服务", async () => {
        fs.rmSync(pauseFile, { force: true });
        serviceStartPending += 1;
        try {
          return await runInstaller(sdk, hanaHome, "service", installLogFile);
        } finally {
          serviceStartPending = Math.max(0, serviceStartPending - 1);
        }
      });
    });

    app.post("/service/stop", async (c) => {
      if (!claim("停止服务")) {
        return c.json({ ok: false, error: `正在${busy}，请稍候再试` }, 409);
      }
      try {
        if (serviceStartPending > 0) {
          return c.json({ ok: false, error: "服务正在启动，请稍后再停止" }, 409);
        }
        try {
          fs.writeFileSync(pauseFile, new Date().toISOString(), "utf8");
        } catch (error) {
          return c.json({ ok: false, error: `无法写入暂停标记：${error.message}` }, 500);
        }
        const status = readServiceStatus();
        if (!status.running || !Number.isInteger(status.pid) || status.pid <= 0) {
          return c.json({ ok: true, stopped: false });
        }
        const health = await fetchHealth(status.pid);
        if (health.hasPid && !health.matches) {
          return c.json(
            {
              ok: false,
              error: "端口上的服务与状态文件不是同一个进程，已暂停自启；请点“启动服务”重建",
            },
            409,
          );
        }
        try {
          process.kill(status.pid);
        } catch (error) {
          return c.json({ ok: false, error: `停止失败：${error.message}` }, 500);
        }
        appendLog(installLogFile, `[${stamp()}] [service] 已请求停止 pid ${status.pid}`);
        return c.json({ ok: true, stopped: true });
      } finally {
        release();
      }
    });

    app.post("/reset-device", async (c) => {
      return runExclusive(c, "重置设备", async () => {
        const credentialFile = path.join(serviceDir, "doubao-credentials.json");
        try {
          fs.rmSync(credentialFile, { force: true });
        } catch (error) {
          throw new Error(error.message);
        }
        appendLog(installLogFile, `[${stamp()}] [device] 已清除豆包设备凭据`);
        return { ok: true, service: readServiceStatus() };
      });
    });

    /* ── 语音识别方案 ── */

    app.get("/asr/config", async (c) => {
      try {
        const config = await readAsrConfig(sdk);
        const local = localStatus(asrDataDir);
        return c.json({
          ok: true,
          config: toPublicAsr(config),
          presets: ASR_PRESETS,
          localModels: local.models,
          runtimeInstalled: local.runtimeInstalled,
        });
      } catch (error) {
        return c.json({ ok: false, error: `读取识别配置失败：${errorText(error)}` }, 500);
      }
    });

    app.post("/asr/config", async (c) => {
      let body;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "请求内容不是合法 JSON" }, 400);
      }
      if (!body || typeof body !== "object") {
        return c.json({ ok: false, error: "缺少要保存的识别配置" }, 400);
      }
      try {
        const patch = { ...body };
        if (patch.profile && typeof patch.profile === "object") {
          const current = await readAsrConfig(sdk);
          const next = current.profiles.filter((item) => item.id !== patch.profile.id);
          next.push(patch.profile);
          patch.profiles = next;
          delete patch.profile;
        }
        const config = await writeAsrConfig(sdk, patch);
        void fetch("http://127.0.0.1:41999/gateway/sync-models", {
          method: "POST",
          signal: AbortSignal.timeout(8000),
        }).catch(() => {});
        return c.json({ ok: true, config: toPublicAsr(config) });
      } catch (error) {
        return c.json({ ok: false, error: `保存识别配置失败：${errorText(error)}` }, 500);
      }
    });

    app.post("/asr/test", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      try {
        const config = await readAsrConfig(sdk);
        const profile = findAsrProfile(config, String(body?.profileId || ""));
        if (!profile) return c.json({ ok: false, error: "找不到这个识别方案。" }, 404);
        return c.json(await probeAsrProfile(profile, asrDataDir, sdk));
      } catch (error) {
        return c.json({ ok: false, error: `检测失败：${errorText(error)}` }, 500);
      }
    });

    app.get("/asr/models", async (c) => {
      try {
        const status = localStatus(asrDataDir);
        return c.json({
          ok: true,
          models: status.models,
          runtimeInstalled: status.runtimeInstalled,
          runtimeVersion: status.runtimeVersion,
        });
      } catch (error) {
        return c.json({ ok: false, error: `读取本地模型失败：${errorText(error)}` }, 500);
      }
    });

    app.post("/asr/models/download", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const modelId = String(body?.modelId || "");
      if (!LOCAL_ASR_BY_ID.has(modelId)) {
        return c.json({ ok: false, error: "未知的本地模型。" }, 400);
      }
      try {
        const result = startModelDownload(sdk, asrDataDir, modelId);
        return c.json({ ok: true, ...result, ...localStatus(asrDataDir) });
      } catch (error) {
        return c.json({ ok: false, error: `启动下载失败：${errorText(error)}` }, 500);
      }
    });

    app.post("/asr/models/remove", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const modelId = String(body?.modelId || "");
      if (!LOCAL_ASR_BY_ID.has(modelId)) {
        return c.json({ ok: false, error: "未知的本地模型。" }, 400);
      }
      try {
        const config = await readAsrConfig(sdk);
        const inUse = config.profiles.some(
          (profile) => profile.category === "local" && profile.localModelId === modelId,
        );
        if (inUse) {
          return c.json(
            { ok: false, error: "这个模型正被识别方案使用，请先改用别的模型或删除方案。" },
            409,
          );
        }
        removeModel(asrDataDir, modelId);
        return c.json({ ok: true, ...localStatus(asrDataDir) });
      } catch (error) {
        return c.json({ ok: false, error: `删除模型失败：${errorText(error)}` }, 500);
      }
    });

    app.post("/asr/runtime", async (c) => {
      try {
        const result = await ensureRuntime(sdk, asrDataDir);
        return c.json({ ok: true, ...result, ...localStatus(asrDataDir) });
      } catch (error) {
        return c.json({ ok: false, error: `安装识别运行时失败：${errorText(error)}` }, 500);
      }
    });

    /**
     * 把 Hana 的默认语音识别模型切到本 App 的网关。
     * 浏览器侧不能直接带 host token，所以由本地服务代劳。
     */
    app.post("/asr/activate", async (c) => {
      try {
        const response = await fetch("http://127.0.0.1:41999/gateway/activate", {
          method: "POST",
          signal: AbortSignal.timeout(15000),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload?.ok) {
          return c.json(
            { ok: false, error: payload?.error || "切换识别模型失败，请确认本地服务已启动。" },
            502,
          );
        }
        return c.json({ ok: true, config: payload.config || null });
      } catch (error) {
        return c.json(
          { ok: false, error: `切换识别模型失败：${errorText(error)}` },
          500,
        );
      }
    });

    app.post("/asr/host-transcribe", async (c) => {
      let body;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "请求内容不是合法 JSON" }, 400);
      }
      const base64Data = String(body?.base64Data || "");
      if (!base64Data) return c.json({ ok: false, error: "缺少音频数据。" }, 400);
      if (base64Data.length > ASR_MAX_AUDIO_BASE64) {
        return c.json({ ok: false, error: "录音文件超过 32MB，无法转写。" }, 413);
      }
      try {
        const config = await readAsrConfig(sdk);
        const wanted = String(body?.profileId || "");
        const profile =
          findAsrProfile(config, wanted) ||
          findAsrProfile(config, config.activeProfileId) ||
          enabledAsrProfiles(config)[0] ||
          null;
        if (!profile) return c.json({ ok: false, error: "还没有可用的语音识别方案。" }, 404);
        if (profile.enabled !== true) {
          return c.json({ ok: false, error: "这个语音识别方案已停用。" }, 409);
        }

        pruneAsrJobs();
        const running = [...ASR_JOBS.values()].filter((job) => job.status === "running").length;
        if (running >= ASR_JOB_LIMIT) {
          return c.json({ ok: false, error: "同时进行的识别任务过多，请稍后再试。" }, 429);
        }

        const bytes = new Uint8Array(Buffer.from(base64Data, "base64"));
        if (!bytes.length) return c.json({ ok: false, error: "音频数据为空。" }, 400);
        const file = {
          filename: String(body?.name || "recording.wav"),
          mime: String(body?.mime || ""),
          sessionPath: String(body?.sessionPath || ""),
          ...(bytes.length ? { bytes } : {}),
        };

        const jobId = crypto.randomUUID();
        const job = { status: "running", createdAt: Date.now() };
        ASR_JOBS.set(jobId, job);
        void (async () => {
          try {
            const result = await transcribeProfile(
              profile,
              {
                file,
                language: String(body?.language || profile.language || ""),
                fetch: (url, init) => sdk.network.fetch(url, init),
              },
              { sdk, dataDir: asrDataDir, appDir },
            );
            Object.assign(job, {
              status: "done",
              text: String(result?.text || ""),
              ...(result?.language ? { language: result.language } : {}),
              ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
              finishedAt: Date.now(),
            });
          } catch (error) {
            Object.assign(job, {
              status: "error",
              error: errorText(error),
              finishedAt: Date.now(),
            });
          }
        })();

        return c.json({ ok: true, jobId, status: "running" }, 202);
      } catch (error) {
        return c.json({ ok: false, error: `启动转写失败：${errorText(error)}` }, 500);
      }
    });

    app.get("/asr/host-transcribe/:jobId", async (c) => {
      pruneAsrJobs();
      const job = ASR_JOBS.get(String(c.req.param("jobId") || ""));
      if (!job) return c.json({ ok: false, error: "识别任务不存在或已过期。" }, 404);
      if (job.status === "running") return c.json({ ok: true, status: "running" }, 202);
      if (job.status === "error") {
        return c.json({ ok: false, status: "error", error: job.error }, 200);
      }
      return c.json({
        ok: true,
        status: "done",
        text: job.text,
        ...(job.language ? { language: job.language } : {}),
        ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
      });
    });

    app.post("/asr/reset-artifacts", async (c) => {
      try {
        const result = cleanupAsrArtifacts(asrDataDir);
        return c.json({ ok: true, ...result });
      } catch (error) {
        return c.json({ ok: false, error: `清理识别临时文件失败：${errorText(error)}` }, 500);
      }
    });
  });

  /**
   * 启动 Hana 时把豆包本地服务拉起来。
   *
   * `service-paused` 是用户手动停止服务时留下的标记；有它时不自动拉起，
   * 否则用户每次重启都会被违背一次“我刚刚点了停止”。
   */
  async function syncGatewayModels() {
    try {
      await fetch("http://127.0.0.1:41999/gateway/sync-models", {
        method: "POST",
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      /* 服务没起来或还没就绪时留给下一次 */
    }
  }

  async function ensureServiceOnStartup() {
    if (fs.existsSync(pauseFile)) return;
    const current = readServiceStatus();
    if (!current.running) {
      serviceStartPending += 1;
      try {
        await runInstaller(sdk, hanaHome, "service", installLogFile);
        appendLog(installLogFile, `[${stamp()}] [service] Hana 启动时已自动拉起豆包服务`);
      } catch (error) {
        appendLog(
          installLogFile,
          `[${stamp()}] [service] 启动时自动拉起失败：${error?.message || String(error)}`,
        );
        return;
      } finally {
        serviceStartPending = Math.max(0, serviceStartPending - 1);
      }
    }
    await syncGatewayModels();
  }

  /**
   * Hana 升级后，旧补丁会被新构建覆盖，话筒与实时转写会一起消失。
   *
   * 这里只在「这一版确实没打上」时才重打：安装器会先做锚点检查，
   * 锚点对不上就整体放弃并保留原文件，不会把界面改坏。
   */
  async function ensureRendererPatchOnStartup() {
    try {
      const result = await runInstaller(sdk, hanaHome, "patch-if-stale", installLogFile);
      if (result?.ok === false && result?.error) {
        appendLog(installLogFile, `[${stamp()}] [patch] 自动修复跳过：${result.error}`);
      }
    } catch (error) {
      appendLog(
        installLogFile,
        `[${stamp()}] [patch] 自动修复异常：${error?.message || String(error)}`,
      );
    }
  }

  void ensureServiceOnStartup();
  setTimeout(() => {
    void ensureRendererPatchOnStartup();
  }, 2500).unref?.();


  await sdk.logger.info("voice-input settings loaded");
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function fetchHealth(expectedPid) {
  try {
    const response = await fetch("http://127.0.0.1:41999/health", {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return { reachable: false, matches: false };
    const health = await response.json();
    const running = health?.running === true && health?.engine === "doubao-ime";
    const hasPid = Number.isInteger(health?.pid);
    const matches = running && hasPid && health.pid === expectedPid;
    return { reachable: running, matches, hasPid, health };
  } catch {
    return { reachable: false, matches: false };
  }
}
