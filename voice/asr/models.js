/**
 * 本地 ASR 模型与运行时下载器。
 *
 * 运行时用 sherpa-onnx 的纯 WASM Node 包（约 16MB），避免为 Windows/macOS/Linux
 * 各带一份原生 addon。模型仍使用官方 `asr-models` Release 的 tar.bz2。
 *
 * 所有文件都在 App dataDir 内；下载先写 .part，解压到临时目录，校验必需文件后
 * 原子改名。任何一步失败都不留下“看起来已安装”的半成品。
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { LOCAL_ASR_MODELS, LOCAL_ASR_BY_ID } from "../asr-catalog.js";

const RUNTIME_VERSION = "2.0.3";
const RUNTIME_TARBALL = `https://registry.npmjs.org/sherpa-onnx/-/sherpa-onnx-${RUNTIME_VERSION}.tgz`;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

const downloads = new Map();
/** 运行时下载/解压是全局共享资源，必须串行，避免两个模型互相删同一份归档。 */
let runtimeTask = null;
/** 已删除模型的取消标记；后台任务在关键步骤前后检查，避免“删了又被装回来”。 */
const cancelled = new Set();

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function requiredFilesPresent(dir, definition) {
  try {
    return definition.requiredFiles.every((file) => {
      const target = path.join(dir, file);
      const stat = fs.statSync(target);
      return stat.isFile() && stat.size > 0;
    });
  } catch {
    return false;
  }
}

export function modelsDir(dataDir) {
  return path.join(dataDir, "asr-models");
}

export function runtimeDir(dataDir) {
  return path.join(dataDir, "asr-runtime", `sherpa-onnx-${RUNTIME_VERSION}`);
}

export function modelInstalled(dataDir, modelId) {
  const definition = LOCAL_ASR_BY_ID.get(modelId);
  if (!definition) return false;
  return requiredFilesPresent(path.join(modelsDir(dataDir), modelId), definition);
}

export function runtimeInstalled(dataDir) {
  try {
    const root = runtimeDir(dataDir);
    return ["index.js", "sherpa-onnx-wasm-nodejs.js", "sherpa-onnx-wasm-nodejs.wasm", "sherpa-onnx-asr.js"]
      .every((file) => {
        const stat = fs.statSync(path.join(root, file));
        return stat.isFile() && stat.size > 0;
      });
  } catch {
    return false;
  }
}

export function localStatus(dataDir) {
  return {
    runtimeInstalled: runtimeInstalled(dataDir),
    runtimeVersion: RUNTIME_VERSION,
    models: LOCAL_ASR_MODELS.map((model) => ({
      ...model,
      installed: modelInstalled(dataDir, model.id),
      download: downloads.get(model.id) || null,
    })),
  };
}

function runTar(args, { cwd, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    let output = "";
    const append = (chunk) => {
      output = `${output}${String(chunk)}`.slice(-8000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error(`解压超时（${Math.round(timeoutMs / 1000)} 秒）。`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`无法启动 tar：${error.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`解压失败（tar exit ${code}）：${output.slice(-600)}`));
    });
  });
}

const RANGE_CHUNK_BYTES = 16 * 1024 * 1024;
const RANGE_ATTEMPTS = 3;

function contentRangeTotal(value) {
  const match = /\/(\d+)\s*$/.exec(String(value || ""));
  return match ? Number(match[1]) : 0;
}

function appendChunk(temp, chunk, onProgress, state) {
  const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
  if (!bytes.length) return;
  fs.appendFileSync(temp, bytes);
  state.received += bytes.length;
  onProgress?.(state.received, state.total);
}

/**
 * 分块下载。
 *
 * Hana 的 App 网络层会把响应整包缓冲后按 32MiB 切片交给子进程，
 * 单个响应超过 32MiB 会直接拒绝（APP_HTTP_CHUNK_TOO_LARGE）。
 * GitHub Release 支持 Range，所以按 16MiB 请求，服务端忽略 Range
 * 时明确报错，而不是留下一个半截文件。
 */
async function downloadToFile(sdk, url, target, onProgress) {
  const temp = `${target}.part`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(temp, { force: true });
  const state = { received: 0, total: 0 };
  const request = (range) =>
    sdk.network.fetch(url, {
      method: "GET",
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxResponseBytes: RANGE_CHUNK_BYTES + 1024 * 1024,
      ...(range ? { headers: { Range: `bytes=${range.start}-${range.end}` } } : {}),
    });

  try {
    const first = await request({ start: 0, end: RANGE_CHUNK_BYTES - 1 });
    if (!first.ok) throw new Error(`下载失败：HTTP ${first.status}`);
    const rangeTotal = contentRangeTotal(first.headers?.get?.("content-range"));
    const length = Number(first.headers?.get?.("content-length")) || 0;

    if (first.status === 200) {
      // 服务端忽略了 Range：只有小文件能安全一次读完。
      if (length > RANGE_CHUNK_BYTES) {
        throw new Error(
          "下载源不支持分段请求，文件超过 Hana 单次响应上限（32MiB）。请检查网络代理，或改用支持 Range 的下载地址。",
        );
      }
      state.total = length;
      appendChunk(temp, await first.arrayBuffer(), onProgress, state);
    } else if (first.status === 206 && rangeTotal > 0) {
      state.total = rangeTotal;
      appendChunk(temp, await first.arrayBuffer(), onProgress, state);
      let next = state.received;
      while (next < state.total) {
        const end = Math.min(state.total - 1, next + RANGE_CHUNK_BYTES - 1);
        let lastError = null;
        for (let attempt = 1; attempt <= RANGE_ATTEMPTS; attempt += 1) {
          try {
            const response = await request({ start: next, end });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const chunk = new Uint8Array(await response.arrayBuffer());
            if (!chunk.length) throw new Error("分段响应为空。");
            const range = response.headers?.get?.("content-range");
            if (range) {
              const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(range).trim());
              if (match) {
                const start = Number(match[1]);
                const end = Number(match[2]);
                if (start !== next || end !== Math.min(state.total - 1, next + RANGE_CHUNK_BYTES - 1)) {
                  throw new Error(`分段范围不匹配：请求 ${next}-${end}，服务端返回 ${start}-${end}。`);
                }
                const expected = end - start + 1;
                if (chunk.length !== expected) {
                  throw new Error(`分段长度不匹配：预期 ${expected} 字节，收到 ${chunk.length} 字节。`);
                }
              }
            }
            appendChunk(temp, chunk, onProgress, state);
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < RANGE_ATTEMPTS) {
              await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
            }
          }
        }
        if (lastError) {
          throw new Error(
            `分段下载失败（${Math.round((next / state.total) * 100)}%）：${
              lastError instanceof Error ? lastError.message : String(lastError)
            }`,
          );
        }
        next = state.received;
      }
    } else {
      throw new Error(`下载源返回了意外的分段响应：HTTP ${first.status}`);
    }

    if (!state.received) throw new Error("下载结果为空。");
    if (state.total && state.received !== state.total) {
      throw new Error(`下载不完整：收到 ${state.received} 字节，预期 ${state.total} 字节。`);
    }
    fs.renameSync(temp, target);
    return state.received;
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** 下载 sherpa-onnx WASM 运行时。 */
export async function ensureRuntime(sdk, dataDir, { force = false } = {}) {
  if (!force && runtimeInstalled(dataDir)) return { ok: true, skipped: true };
  if (runtimeTask) return runtimeTask;
  runtimeTask = (async () => {
  const root = path.join(dataDir, "asr-runtime");
  fs.mkdirSync(root, { recursive: true });
  const archive = path.join(root, `sherpa-onnx-${RUNTIME_VERSION}.tgz`);
  const temp = path.join(root, `.extract-${Date.now()}`);
  fs.rmSync(temp, { recursive: true, force: true });
  fs.mkdirSync(temp, { recursive: true });
  try {
    await downloadToFile(sdk, RUNTIME_TARBALL, archive, (received, total) => {
      downloads.set("__runtime__", { received, total, phase: "downloading" });
    });
    await runTar(["-xzf", archive, "-C", temp], { cwd: temp });
    const packageDir = path.join(temp, "package");
    if (!fs.statSync(path.join(packageDir, "index.js")).isFile()) {
      throw new Error("运行时压缩包里没有 index.js。");
    }
    const target = runtimeDir(dataDir);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(packageDir, target);
    fs.rmSync(archive, { force: true });
    downloads.delete("__runtime__");
    return { ok: true, bytes: fs.statSync(path.join(target, "package.json")).size };
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
    downloads.delete("__runtime__");
    throw error;
  }
  })().finally(() => {
    runtimeTask = null;
  });
  return runtimeTask;
}

/** 后台下载并安装一个模型。返回时仅表示任务已开始。 */
export function startModelDownload(sdk, dataDir, modelId) {
  const definition = LOCAL_ASR_BY_ID.get(modelId);
  if (!definition) throw new Error("未知的本地模型。");
  cancelled.delete(modelId);
  if (modelInstalled(dataDir, modelId)) return { ok: true, installed: true };
  if (downloads.get(modelId)?.phase === "downloading" || downloads.get(modelId)?.phase === "extracting") {
    return { ok: true, alreadyRunning: true };
  }
  downloads.set(modelId, {
    phase: "downloading",
    received: 0,
    total: definition.downloadBytes || 0,
    startedAt: Date.now(),
  });

  Promise.resolve()
    .then(async () => {
      await ensureRuntime(sdk, dataDir);
      if (cancelled.has(modelId)) {
        downloads.delete(modelId);
        return;
      }
      const root = modelsDir(dataDir);
      fs.mkdirSync(root, { recursive: true });
      const archive = path.join(root, `.${modelId}.tar.bz2`);
      const temp = path.join(root, `.extract-${modelId}-${Date.now()}`);
      fs.rmSync(temp, { recursive: true, force: true });
      fs.mkdirSync(temp, { recursive: true });
      try {
        await downloadToFile(sdk, definition.url, archive, (received, total) => {
          if (cancelled.has(modelId)) throw new Error("下载已取消。");
          downloads.set(modelId, {
            phase: "downloading",
            received,
            total: total || definition.downloadBytes || 0,
            startedAt: downloads.get(modelId)?.startedAt || Date.now(),
          });
        });
        if (cancelled.has(modelId)) {
          downloads.delete(modelId);
          return;
        }
        downloads.set(modelId, { phase: "extracting", received: definition.downloadBytes, total: definition.downloadBytes });
        await runTar(["-xjf", archive, "-C", temp], { cwd: temp });
        const entries = fs.readdirSync(temp, { withFileTypes: true }).filter((entry) => entry.isDirectory());
        const extracted = entries.length === 1
          ? path.join(temp, entries[0].name)
          : temp;
        if (!requiredFilesPresent(extracted, definition)) {
          throw new Error("模型压缩包里缺少必需文件。");
        }
        if (cancelled.has(modelId)) {
          downloads.delete(modelId);
          return;
        }
        const target = path.join(root, modelId);
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(extracted, target);
        fs.rmSync(archive, { force: true });
        downloads.set(modelId, { phase: "installed", received: definition.downloadBytes, total: definition.downloadBytes });
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
        fs.rmSync(archive, { force: true });
      }
    })
    .catch((error) => {
      if (cancelled.has(modelId)) {
        downloads.delete(modelId);
        return;
      }
      downloads.set(modelId, {
        phase: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    });

  return { ok: true, started: true };
}

export function removeModel(dataDir, modelId) {
  const target = path.join(modelsDir(dataDir), modelId);
  if (!target.startsWith(trimSlash(modelsDir(dataDir)) + path.sep)) {
    throw new Error("模型路径越界。");
  }
  cancelled.add(modelId);
  fs.rmSync(target, { recursive: true, force: true });
  downloads.delete(modelId);
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* 临时垃圾清理                                                        */
/* ------------------------------------------------------------------ */

const ASR_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const TMP_WAV_RE = /^asr-.*\.wav$/i;
const PART_RE = /\.part$/i;
const EXTRACT_RE = /^\.extract-/i;
const ARCHIVE_RE = /^\.(?:.+\.tar\.bz2|.+\.tgz|.+\.tar\.gz)$/i;

function pathSize(target, stat) {
  if (!stat || stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(target);
  } catch {
    return 0;
  }
  for (const name of entries) {
    total += pathSize(path.join(target, name), lstatOrNull(path.join(target, name)));
  }
  return total;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * 清理 ASR 临时垃圾：
 *   - `<dataDir>/tmp/asr-*.wav`（进程崩溃或被 kill 后残留的录音）
 *   - `<dataDir>/asr-models/.part`、`.extract-*`、旧 tar.bz2 下载
 *   - `<dataDir>/asr-runtime/.extract-*`、旧 tgz/part 下载
 *
 * 默认只删 6 小时前的文件，避免把正在进行的下载/识别当垃圾清掉。
 * `maxAgeMs: 0` 可在测试或手动维护时清掉全部匹配项。
 */
export function cleanupAsrArtifacts(dataDir, { maxAgeMs = ASR_TEMP_MAX_AGE_MS, now = Date.now() } = {}) {
  const result = { removed: 0, bytes: 0 };
  if (!dataDir) return result;

  const stale = (stat) => {
    if (!stat) return false;
    if (!(maxAgeMs > 0)) return true;
    return now - stat.mtimeMs >= maxAgeMs;
  };

  const remove = (target, stat) => {
    if (!stat || stat.isSymbolicLink() || !stale(stat)) return;
    const bytes = pathSize(target, stat);
    try {
      fs.rmSync(target, { recursive: stat.isDirectory(), force: true });
      result.removed += 1;
      result.bytes += bytes;
    } catch {
      /* 单个条目删不掉就继续 */
    }
  };

  const tmpDir = path.join(dataDir, "tmp");
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      if (!TMP_WAV_RE.test(name)) continue;
      const target = path.join(tmpDir, name);
      const stat = lstatOrNull(target);
      if (stat?.isFile()) remove(target, stat);
    }
  } catch {
    /* 没有 tmp 目录 */
  }

  const modelRoot = modelsDir(dataDir);
  try {
    for (const name of fs.readdirSync(modelRoot)) {
      if (!PART_RE.test(name) && !EXTRACT_RE.test(name) && !ARCHIVE_RE.test(name)) continue;
      const target = path.join(modelRoot, name);
      remove(target, lstatOrNull(target));
    }
  } catch {
    /* 没有模型目录 */
  }

  const runtimeRoot = path.join(dataDir, "asr-runtime");
  try {
    for (const name of fs.readdirSync(runtimeRoot)) {
      if (!PART_RE.test(name) && !EXTRACT_RE.test(name) && !/\.tgz$/i.test(name)) continue;
      const target = path.join(runtimeRoot, name);
      remove(target, lstatOrNull(target));
    }
  } catch {
    /* 没有运行时目录 */
  }

  return result;
}

