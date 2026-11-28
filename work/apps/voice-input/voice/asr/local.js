/**
 * 本地 ASR：调用独立 Node 子进程里的 sherpa-onnx WASM。
 *
 * 不把 16MB WASM 和识别计算塞进 App 主进程，避免一次长录音把设置页/朗读
 * 事件循环卡住；子进程退出后内存自然回收。
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadAudio } from "./adapters.js";
import { toWav16kMono } from "./audio-file.js";
import { modelsDir, runtimeDir, runtimeInstalled, modelInstalled } from "./models.js";
import { LOCAL_ASR_BY_ID } from "../asr-catalog.js";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "local-worker.cjs");
const TIMEOUT_MS = 180000;

function nodeRuntime() {
  return process.env.HANA_NODE_RUNTIME || process.execPath || "node";
}

/**
 * Hana 的 App 进程本身跑在 `--permission` 沙箱里，并且会把权限参数
 * 重新注入每个子进程的 NODE_OPTIONS。sherpa-onnx 的 WASM 初始化需要
 * process.binding，在权限模型下必然失败。
 *
 * 所以先落一个极小的启动器：它在真正启动 node 之前清掉 NODE_OPTIONS，
 * 让识别子进程回到普通 Node 环境。启动器由 cmd/sh 执行，不经过 Node
 * 的 spawn 包装。
 */
let launcherCounter = 0;

/**
 * 参数会被写进一次性启动脚本，因此拒绝能改变 shell 语义的字符。
 * 调用方传的都是内部路径和经过校验的语言码，正常不会命中。
 */
function assertShellSafe(value) {
  const text = String(value);
  if (/["\r\n&|<>^%]/.test(text)) {
    throw new Error("本地识别参数包含不支持的字符。");
  }
  return text;
}

function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    /* ignore */
  }
}

function runWorker(args, dataDir) {
  return new Promise((resolve, reject) => {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key.toLowerCase() === "node_options") continue;
      env[key] = value;
    }
    const win = process.platform === "win32";
    const dir = path.join(dataDir, "asr-runtime");
    fs.mkdirSync(dir, { recursive: true });
    launcherCounter += 1;
    const launcher = path.join(
      dir,
      `local-run-${process.pid}-${Date.now()}-${launcherCounter}${win ? ".cmd" : ".sh"}`,
    );
    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const safeArgs = [nodeRuntime(), WORKER, ...args].map(assertShellSafe);
    const commandLine = safeArgs.map(quote).join(" ");
    const body = win
      ? `@echo off\r\nset "NODE_OPTIONS="\r\n${commandLine}\r\n`
      : `#!/bin/sh\nunset NODE_OPTIONS\nexec ${commandLine}\n`;
    fs.writeFileSync(launcher, body, "utf8");
    if (!win) fs.chmodSync(launcher, 0o755);

    const child = spawn(win ? (process.env.ComSpec || "cmd.exe") : "/bin/sh", win ? ["/d", "/c", launcher] : [launcher], {
      windowsHide: true,
      env,
      execArgv: [],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.rmSync(launcher, { force: true });
      } catch {
        /* ignore */
      }
      fn();
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish(() => reject(new Error(`本地识别超时（${Math.round(TIMEOUT_MS / 1000)} 秒）。`)));
    }, TIMEOUT_MS);
    child.stdout?.on("data", (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-200000);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-8000);
    });
    child.on("error", (error) => {
      finish(() => reject(new Error(`无法启动本地识别进程：${error.message}`)));
    });
    child.on("exit", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let payload = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          payload = JSON.parse(lines[i]);
          break;
        } catch {
          /* 继续找最后一行 JSON */
        }
      }
      if (!payload) {
        finish(() =>
          reject(
            new Error(
              `本地识别没有返回结果${code ? `（exit ${code}）` : ""}${stderr ? `：${stderr.slice(-400)}` : ""}`,
            ),
          ),
        );
        return;
      }
      if (!payload.ok) {
        finish(() => reject(new Error(payload.error || "本地识别失败。")));
        return;
      }
      finish(() => resolve(payload));
    });
  });
}

export async function transcribeLocal(profile, input, deps = {}) {
  const dataDir = deps.dataDir;
  const modelId = String(profile?.localModelId || "").trim();
  const definition = LOCAL_ASR_BY_ID.get(modelId);
  if (!definition) throw new Error("还没有选择本地模型。");
  if (!runtimeInstalled(dataDir)) {
    throw new Error("本地识别运行时还没有安装。请到「识别 → 本地模型」点下载。");
  }
  if (!modelInstalled(dataDir, modelId)) {
    throw new Error("本地模型还没有下载完成。");
  }
  const audio = await loadAudio(input, deps.sdk);
  const wav = toWav16kMono(audio.bytes);
  if (!wav) {
    throw new Error("本地模型只接受 PCM16 WAV 录音；当前格式无法在本地转换。");
  }
  const tmpDir = path.join(dataDir, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const temp = path.join(tmpDir, `asr-${process.pid}-${Date.now()}.wav`);
  try {
    // 写文件也在 try 内：磁盘写一半失败时同样要清掉临时 WAV。
    fs.writeFileSync(temp, wav.bytes);
    const result = await runWorker([
      "--runtime", runtimeDir(dataDir),
      "--model-dir", path.join(modelsDir(dataDir), modelId),
      "--model-id", modelId,
      "--audio", temp,
      "--language", profile.language || "auto",
    ], dataDir);
    const text = String(result.text || "").trim();
    if (!text) throw new Error("本地模型没有识别出文字。");
    return { text, durationMs: wav.durationMs };
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

