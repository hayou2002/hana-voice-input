import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { defineApp } from "./sdk/app-contract/server-client.js";
import { synthesize, hasImplementation, VOICE_LISTING } from "./voice/tts-adapters.js";
import { DEFAULT_CHUNK_CHARS, SERVICE_BY_ID, TTS_SERVICES } from "./voice/tts-catalog.js";
import { builtinVoicesFor, listModels, listVoices } from "./voice/tts/voice-listing.js";
import { combineWavWithGaps, concatBytes } from "./voice/audio.js";
import { planSpeech, SPEECH_POLICY_VERSION } from "./voice/speech-text.js";
import { capabilityForService, emotionParamFor } from "./voice/emotion.js";
import { runSpeechChunks } from "./voice/speech-runner.js";
import {
  cachedSynthesize,
  pruneDiskCache,
  cacheStats,
  clearDiskCache,
  clearMemoryCache,
  configureCachePolicy,
} from "./voice/cache.js";
import { canTimeStretch, timeStretchWav } from "./voice/time-stretch.js";
import {
  findScheme,
  newSchemeId,
  toPublicConfig,
  normalizeConfig,
  PROVIDER_ID,
  readConfig,
  schemeService,
  writeConfig,
} from "./voice/store.js";
import { playAudioFile, startStreamPlayback, stopPlayback } from "./voice/player.js";

export const name = "voice-reader";

const ADAPTER_ID = "voice-reader-tts";
/**
 * manifest 里那条静态模型的 id（`contributes.providers[0]` 内）。
 * 它让供应商在「零方案」时也能出现在多媒体里；宿主把静态模型 id 原样
 * 传回来时，这里据此挑 MiMo 方案，而不是误用别的供应商。
 */
const STATIC_MODEL_ID = "seed-tts-2.0-standard";
const AUDIO_LIMIT_BYTES = 7.5 * 1024 * 1024;
/** 过小的音频通常意味着 TTS 返回了空帧或静音，不能当成功播掉。 */
const MIN_AUDIO_BYTES = 400;

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const HANA_HOME = path.resolve(APP_DIR, "..", "..");
const DATA_DIR = path.join(HANA_HOME, "app-data", "voice-reader");
const CACHE_DIR = path.join(DATA_DIR, "cache");
const PLAYBACK_DIR = path.join(DATA_DIR, "playback");
const PATCH_STATE_PATH = path.join(DATA_DIR, "icon-patch.json");
const DIAG_LOG_PATH = path.join(DATA_DIR, "playback-diag.log");
const APPLY_SCRIPT = path.join(APP_DIR, "patch", "apply.mjs");
const RESTORE_SCRIPT = path.join(APP_DIR, "patch", "restore.mjs");
const CSP_SCRIPT = path.join(APP_DIR, "patch", "fix-csp-media-src.mjs");
const AUTOPLAY_SCRIPT = path.join(APP_DIR, "patch", "fix-autoplay-policy.mjs");
const PATCH_REPORT_PATH = path.join(DATA_DIR, "patch-report.json");
const PATCH_TIMEOUT_MS = 120000;
const PATCH_OUTPUT_LIMIT = 12000;
const PATCH_KINDS = new Set(["icon", "csp", "autoplay"]);
const ICON_MARKER = "data-hana-voice-reader-icon";
const AUTOPLAY_MARKER = 'autoplayPolicy:"no-user-gesture-required"';
function resolveHanaAsarPath() {
  const candidates = [
    process.env.HANA_ASAR_PATH,
    process.resourcesPath ? path.join(process.resourcesPath, "app.asar") : "",
    path.join(path.dirname(process.execPath || ""), "resources", "app.asar"),
    "C:\\Program Files\\HanaAgent\\resources\\app.asar",
    "/Applications/HanaAgent.app/Contents/Resources/app.asar",
    "/opt/HanaAgent/resources/app.asar",
    "/usr/lib/hanaagent/resources/app.asar",
    path.join(process.env.HOME || process.env.USERPROFILE || "", ".local", "share", "HanaAgent", "resources", "app.asar"),
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || candidates[0] || "";
}

const APP_ASAR_PATH = resolveHanaAsarPath();
const CSP_BACKUP_DIR = path.join(HANA_HOME, "app-backups", "hana-csp-media-src");
const AUTOPLAY_SCRIPT_BACKUP = path.join(
  HANA_HOME,
  "app-backups",
  "hana-autoplay-policy-20261128",
  "app.asar",
);
const AUTOPLAY_STABLE_BACKUP = path.join(DATA_DIR, "patch-backups", "autoplay", "app.asar");
const APP_VERSION = "0.1.0";



function textResult(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

function schemeOf(config, id) {
  if (!id) return null;
  return (config.schemes || []).find((scheme) => scheme.id === id) || null;
}

/**
 * 宿主传进来、但扩展侧已经找不到的方案 id。
 * 只用来在设置页给出「Hana 里还留着旧方案记录」的提示，不写回任何配置。
 */
const observedMissingModels = new Set();

/**
 * 一次合成用哪个方案：显式指定 > 默认方案 > 第一个启用的方案。
 * 只在用户自己添加的方案里挑，不隐式回退到内置目录。
 */
function pickScheme(config, requested) {
  const direct = schemeOf(config, requested);
  if (direct) return direct;
  // 静态默认模型被选中时，优先挑豆包方案；没有就用默认/第一个。
  if (requested === STATIC_MODEL_ID) {
    const volc = (config.schemes || []).find(
      (scheme) => scheme.enabled && scheme.serviceId === "vr-volcengine",
    );
    if (volc) return volc;
  }
  /*
   * 宿主偏好里可能还记着扩展侧已经丢掉的方案 id（拆分 ASR 时丢过一次）。
   * 宿主把那个 id 传进来时它既不是方案、也不是静态模型，这里记下来，
   * 由 `/config` 的 meta 如实告诉设置页，而不是假装一切正常。
   */
  if (typeof requested === "string" && requested.startsWith("sch_")) {
    observedMissingModels.add(requested);
  }
  const active = schemeOf(config, config.activeSchemeId);
  if (active && active.enabled) return active;
  return (config.schemes || []).find((scheme) => scheme.enabled) || active || null;
}

function resolveOptions(scheme, config, overrides = {}) {
  const service = schemeService(scheme);
  /*
   * 音色以扩展方案为主。宿主的 providerDefaults 由同步桥回写到 scheme，
   * 不直接用宿主请求里的旧值盖掉扩展设置。
   */
  const voice = String(overrides.voice || scheme.voice || "").trim();
  /*
   * 语速规则（用户确认）：
   *   - 「跟随通用」= scheme.speed 为空 → 永远用 config.speed，宿主传来的
   *     旧 speed 不参与，保证全局语速优先；
   *   - 取消勾选后，才允许方案自己的 speed / 宿主本次请求的 speed。
   */
  const followsGlobal =
    scheme.speed === undefined || scheme.speed === null || scheme.speed === "";
  const globalSpeed = Number(config.speed);
  const ownSpeed = Number(scheme.speed);
  const requestSpeed = Number(overrides.speed);
  const rawSpeed = followsGlobal
    ? (Number.isFinite(globalSpeed) && globalSpeed > 0 ? globalSpeed : 1)
    : (Number.isFinite(requestSpeed) && requestSpeed > 0
        ? requestSpeed
        : Number.isFinite(ownSpeed) && ownSpeed > 0
          ? ownSpeed
          : Number.isFinite(globalSpeed) && globalSpeed > 0
            ? globalSpeed
            : 1);
  const rateScale = Number(overrides.speedScale);
  const scaledSpeed =
    Number.isFinite(rateScale) && rateScale > 0
      ? rawSpeed * Math.min(1.1, Math.max(0.9, rateScale))
      : rawSpeed;
  const speed = Number.isFinite(scaledSpeed) && scaledSpeed > 0 ? scaledSpeed : 1;
  const format = service?.formats?.includes(scheme.format)
    ? scheme.format
    : service?.formats?.[0] || "mp3";
  const requestedFormat = String(overrides.format || "").trim();
  const effectiveFormat = service?.formats?.includes(requestedFormat)
    ? requestedFormat
    : format;
  const baseInstruction = String(scheme.instruction || "").trim();
  const extraInstruction = capabilityForService(service.id) === "instruction"
    ? String(overrides.instruction || overrides.style || "").trim()
    : "";
  const breathInstruction =
    capabilityForService(service.id) === "instruction" &&
    config.speech?.strategy?.breathMode !== "off"
      ? "保持自然、安静的呼吸，不要加入明显的吸气声、喘息或额外换气声。"
      : "";
  const instruction = [baseInstruction, extraInstruction, breathInstruction]
    .filter(Boolean)
    .filter((value, index, list) => list.indexOf(value) === index)
    .join("\n")
    .trim();
  return {
    protocolId: service.protocolId,
    label: scheme.name || service.label,
    model: String(overrides.model || scheme.model || service.defaultModel || "").trim(),
    voice,
    speed,
    format: effectiveFormat,
    config: {
      baseUrl: scheme.baseUrl || service.defaultBaseUrl,
      apiKey: scheme.apiKey || "",
      language: scheme.language || "",
      emotion: capabilityForService(service.id) === "emotion"
        ? (emotionParamFor(service.id, String(overrides.emotion || scheme.emotion || "").trim()) || "")
        : "",
      pitch: scheme.pitch || "",
      volume: scheme.volume || "",
      languageBoost: scheme.languageBoost || "",
      instruction,
      outputFormat: scheme.outputFormat || "",
    },
  };
}

/**
 * 一段文字按「用户设置」和「协议硬上限」里更小的那个切段。
 * Groq 单次 200 字符、Step 1000 字符这类限制是服务端的，超过会直接 400，
 * 所以不能只信用户的 maxChunkLength。
 */
function chunkLimitFor(scheme, config) {
  const userLimit = Number(config.maxChunkLength) || DEFAULT_CHUNK_CHARS;
  const protocolLimit = Number(schemeService(scheme)?.maxCharsPerRequest) || Infinity;
  return Math.max(2, Math.min(userLimit, protocolLimit));
}

function cachePolicy(config) {
  const cache = config.cache || {};
  return {
    enabled: cache.enabled !== false,
    maxBytes: (Number(cache.maxMB) || 200) * 1024 * 1024,
    maxAgeMs: (Number(cache.maxAgeDays) || 7) * 24 * 60 * 60 * 1000,
    maxEntries: Number(cache.maxEntries) || 2000,
  };
}

function keyPartsFor(options, chunk) {
  const apiKey = String(options.config.apiKey || "");
  return {
    protocolId: options.protocolId,
    baseUrl: options.config.baseUrl,
    model: options.model,
    voice: options.voice,
    speed: options.speed,
    format: options.format,
    language: options.config.language,
    emotion: options.config.emotion,
    pitch: options.config.pitch,
    volume: options.config.volume,
    languageBoost: options.config.languageBoost,
    instruction: options.config.instruction,
    outputFormat: options.config.outputFormat,
    preprocessVersion: `speech-${SPEECH_POLICY_VERSION}`,
    styleVersion: "style-2-breath",
    apiKeyHash: apiKey
      ? crypto.createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 16)
      : "",
    text: chunk,
  };
}

/**
 * 合成一段，并保证「语速」真的生效。
 *
 * 不少生成式 TTS 的协议里没有语速参数（MiMo、Gemini、Qwen、Groq、
 * xAI、DeepSeek、OpenAI Realtime 都没有），用户调了语速却毫无反应。
 *   - 协议自己支持 → 直接把 speed 发给服务商，音质最好；
 *   - 协议不支持 → 先按原速合成，再在本地做 WSOLA 变速不变调。
 *
 * 只对 WAV 做本地变速；MP3/Ogg 不重编码就改不了时长，只能保持原样。
 */
async function synthesizeWithSpeed(options, chunk, fetch) {
  const service = TTS_SERVICES.find((item) => item.protocolId === options.protocolId) || null;
  const nativeSpeed = service?.supportsSpeed === true;
  const speed = Number(options.speed) || 1;
  const wantsSpeed = Math.abs(speed - 1) >= 0.01;

  if (nativeSpeed || !wantsSpeed) {
    return synthesize(options.protocolId, options.config, chunk, {
      fetch,
      model: options.model,
      voice: options.voice,
      speed: nativeSpeed ? speed : 1,
      format: options.format,
    });
  }

  const result = await synthesize(options.protocolId, options.config, chunk, {
    fetch,
    model: options.model,
    voice: options.voice,
    speed: 1,
    format: options.format,
  });
  if (result.format !== "wav" || !canTimeStretch(result.bytes)) return result;
  return { ...result, bytes: timeStretchWav(result.bytes, speed) };
}

/** 校验单段音频的最小可用长度，避免“合成成功但没声音”被当成正常段。 */
function ensureAudioBytes(part, label = "音频") {
  const bytes = part?.bytes;
  const size =
    typeof bytes?.byteLength === "number"
      ? bytes.byteLength
      : typeof bytes?.length === "number"
        ? bytes.length
        : -1;
  if (size < MIN_AUDIO_BYTES) {
    throw new Error(`${label}音频数据过小（${size} 字节），请重试或更换模型。`);
  }
  return part;
}

function writeAudioFile(generatedDir, bytes, format) {
  const ext = format === "wav" ? "wav" : format === "ogg_opus" || format === "opus" ? "ogg" : format === "flac" ? "flac" : "mp3";
  const fileName = `speech-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const target = path.join(generatedDir, fileName);
  fs.mkdirSync(generatedDir, { recursive: true });
  fs.writeFileSync(target, bytes);
  return fileName;
}

/**
 * 多段音频拼成一份：WAV 合并数据块，其余按字节相接。
 *
 * pauses[i] 是第 i 段之后的停顿；WAV 逐段合并时使用该值。
 * 字符串分段没有 pause 信息时沿用 120ms 的默认换句间隔。
 */
function mergeAudio(parts, { pauses = [] } = {}) {
  if (parts.length === 1) return parts[0];
  const allWav = parts.every((part) => part.format === "wav");
  if (allWav) {
    let bytes = parts[0].bytes;
    for (let index = 1; index < parts.length; index += 1) {
      const requested = Number(pauses[index - 1]);
      const silenceMs = Number.isFinite(requested) ? Math.max(0, requested) : 120;
      bytes = combineWavWithGaps([bytes, parts[index].bytes], { silenceMs });
    }
    return {
      bytes,
      mime: "audio/wav",
      format: "wav",
    };
  }
  return {
    bytes: concatBytes(parts.map((part) => part.bytes)),
    mime: parts[0].mime,
    format: parts[0].format,
  };
}

/** 字符串数组兼容旧的调用方式；对象数组携带情绪、指令和段末停顿。 */
function normalizeSpeechChunk(chunk) {
  if (typeof chunk === "string") return { text: chunk };
  if (!chunk || typeof chunk !== "object") return { text: "" };
  return {
    text: String(chunk.text ?? chunk.value ?? ""),
    instruction: chunk.instruction,
    emotion: chunk.emotion,
    intensity: chunk.intensity,
    speedScale: chunk.speedScale,
    pauseAfterMs: chunk.pauseAfterMs,
  };
}

function chunkOverrides(base, chunk) {
  const merged = { ...base };
  const instruction = String(chunk?.instruction || "").trim();
  if (instruction) merged.instruction = instruction;
  if (chunk?.emotion && Number(chunk?.intensity) > 0) merged.emotion = chunk.emotion;
  const speedScale = Number(chunk?.speedScale);
  if (Number.isFinite(speedScale) && speedScale > 0) merged.speedScale = speedScale;
  return merged;
}

/* ── 朗读按钮图标补丁 ── */

function readPatchState() {
  try {
    const raw = fs.readFileSync(PATCH_STATE_PATH, "utf8");
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : { installed: false };
  } catch {
    return { installed: false };
  }
}

/**
 * 补丁脚本需要访问的宿主路径。
 *
 * 补丁改的是宿主文件（渲染器、app.asar、备份目录），都在 App 自己的
 * `--allow-fs-*` 之外。子进程如果不显式放开这些目录，脚本第一步读目录
 * 就会报 `Access to this API has been restricted`。
 */
function patchHostPaths() {
  const reads = [HANA_HOME, APP_DIR];
  const writes = [HANA_HOME];
  /*
   * 自动播放补丁要写 Program Files 下的 app.asar。这里不能只依赖
   * APP_ASAR_PATH：App 进程在权限模型里连 statSync 都会抛错，
   * `resolveHanaAsarPath()` 的探测全部失败后留下的往往是
   * `artifacts/server/<版本>/resources/app.asar` 这种不存在的路径。
   * 所以按平台把候选安装目录全部列出来，存在的那个自然生效，
   * 不存在的条目留在 allow 列表里也无害。
   */
  for (const resources of hanaResourcesDirs()) {
    reads.push(resources);
    writes.push(resources);
  }
  /*
   * 自动播放补丁要在本机找 asar 模块（不联网、不走 npx），
   * npm 的全局与缓存目录也要可读，否则会误报「未找到 asar 模块」。
   */
  for (const dir of [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "npm-cache") : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "pi-node") : "",
  ]) {
    if (dir) reads.push(dir);
  }
  return { reads: uniquePaths(reads), writes: uniquePaths(writes) };
}

/** Hana 安装目录下 resources/ 的候选位置（含 app.asar）。 */
function hanaResourcesDirs() {
  const dirs = [];
  const push = (value) => {
    if (value) dirs.push(path.dirname(path.resolve(value)));
  };
  push(APP_ASAR_PATH);
  if (process.resourcesPath) dirs.push(path.resolve(process.resourcesPath));
  if (process.execPath) dirs.push(path.join(path.dirname(process.execPath), "resources"));
  if (process.platform === "win32") {
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (base) dirs.push(path.join(base, "HanaAgent", "resources"));
    }
    dirs.push("C:\\Program Files\\HanaAgent\\resources");
  } else if (process.platform === "darwin") {
    dirs.push("/Applications/HanaAgent.app/Contents/Resources");
  } else {
    dirs.push("/opt/HanaAgent/resources", "/usr/lib/hanaagent/resources");
  }
  return dirs;
}

/**
 * 自动播放补丁要修改的 app.asar。
 *
 * App 进程在权限模型里没法 `statSync` 宿主目录，`resolveHanaAsarPath()`
 * 的探测会全部失败，最后退回的可能是 `artifacts/server/.../resources/app.asar`
 * 这种不存在的位置。直接把这种「明显不是安装目录」的路径交给脚本，
 * 会得到一个无意义的失败。这里按平台重新挑一次真实安装位置，
 * 只保留看起来像 Hana 安装目录的候选。
 */
function resolvePatchAsarPath() {
  const candidates = hanaResourcesDirs()
    .map((dir) => path.join(dir, "app.asar"))
    .filter((file) => /[\\/]HanaAgent[\\/]|[\\/]hanaagent[\\/]/i.test(file));
  if (process.platform === "win32") {
    candidates.unshift("C:\\Program Files\\HanaAgent\\resources\\app.asar");
  }
  const existing = candidates.find((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  return existing || candidates[0] || APP_ASAR_PATH;
}

function uniquePaths(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const resolved = path.resolve(item);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/**
 * 运行补丁脚本。
 *
 * 关键点：**不叠 `--permission`，只追加 `--allow-fs-*`**。
 *
 * Node 的权限模型在进程启动时就固定了，而且会把父进程的 `--permission`
 * 通过 `NODE_OPTIONS` 重新注入子进程——所以单纯删掉 `NODE_OPTIONS` 并不能
 * 让子进程跳出沙箱，它照样只拥有 App 那几条 `--allow-fs-read`。
 * 正确做法是在 argv 里补上目标目录：同一进程里重复给 `--allow-fs-read`
 * 是累加的，等于「继承父进程边界 + 额外放开补丁需要的路径」，
 * 也不会触发 `[PERM0002]` 那种「再叠一层权限模型」的告警。
 */
function patchChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  /* 宿主注入的 `--permission` 会经环境变量传给子进程，这里清掉。 */
  delete env.NODE_OPTIONS;
  return env;
}

function patchChildArgs(script, args, { reads = [], writes = [], childProcess = false } = {}) {
  const argv = ["--no-warnings"];
  /*
   * `--allow-fs-*` 只有父进程本来就开了权限模型时才有意义；在没有
   * `--permission` 的普通 Node 里单独给它们会直接抛 ERR_MISSING_OPTION。
   * 这里按父进程的实际情况决定要不要补，避免在非 Hana 环境里把脚本跑挂。
   */
  const sandboxed = typeof process.permission === "object" && process.permission !== null;
  if (sandboxed) {
    for (const dir of uniquePaths(reads)) argv.push(`--allow-fs-read=${dir}`);
    for (const dir of uniquePaths(writes)) argv.push(`--allow-fs-write=${dir}`);
    if (childProcess) argv.push("--allow-child-process");
  }
  argv.push(script, ...args);
  return argv;
}

function runNodeScript(script, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || PATCH_TIMEOUT_MS;
  const host = patchHostPaths();
  const argv = patchChildArgs(script, args, {
    reads: [...host.reads, ...(options.reads || [])],
    writes: [...host.writes, ...(options.writes || [])],
    childProcess: options.childProcess === true,
  });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, {
      windowsHide: true,
      env: patchChildEnv(options.env),
    });
    let output = "";
    let outputTruncated = false;
    let settled = false;
    const appendOutput = (chunk) => {
      if (outputTruncated) return;
      const text = String(chunk);
      const remaining = PATCH_OUTPUT_LIMIT - output.length;
      if (text.length <= remaining) {
        output += text;
        return;
      }
      output += text.slice(0, Math.max(0, remaining));
      outputTruncated = true;
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({
        ok: false,
        output: `${output.trim()}\n超时（${Math.round(timeoutMs / 1000)} 秒）`.trim(),
        timedOut: true,
        outputTruncated,
      });
    }, timeoutMs);
    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);
    child.on("error", (error) => {
      finish({
        ok: false,
        output: error instanceof Error ? error.message : String(error),
        outputTruncated,
      });
    });
    child.on("exit", (code) => {
      finish({
        ok: code === 0,
        output: output.trim(),
        code,
        timedOut: false,
        outputTruncated,
      });
    });
  });
}

function readTextFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function rendererDirs() {
  const rendererRoot = path.join(HANA_HOME, "artifacts", "renderer");
  try {
    return fs
      .readdirSync(rendererRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const dir = path.join(rendererRoot, entry.name);
        const stat = fs.statSync(dir);
        return { dir, mtimeMs: stat.mtimeMs };
      })
      .filter((entry) => fs.existsSync(path.join(entry.dir, "index.html")))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map((entry) => entry.dir);
  } catch {
    return [];
  }
}

function currentRendererDir() {
  return rendererDirs()[0] || null;
}

function iconMarkerIn(dir) {
  if (!dir) return false;
  return ["index.html", "mobile.html", "pad.html"].some((page) =>
    readTextFile(path.join(dir, page)).includes(ICON_MARKER),
  );
}

function cspMarkerIn(dir) {
  if (!dir) return { modulePatched: false, htmlPatched: false };
  const moduleText = readTextFile(path.join(dir, "modules", "connection-csp.js"));
  return {
    modulePatched: moduleText.includes('"media-src"'),
    htmlPatched: ["mobile.html", "quick-chat.html"].some((page) => {
      const html = readTextFile(path.join(dir, page));
      const policy = /Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] || "";
      return /media-src[^;]*\bdata:/.test(policy);
    }),
  };
}

function cspBackupCount() {
  try {
    return fs
      .readdirSync(CSP_BACKUP_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .length;
  } catch {
    return 0;
  }
}

/**
 * 分块搜索 app.asar 里的补丁标记，避免每次打开设置页都把 60MB 整包读进内存。
 */
function fileContains(file, marker) {
  const needle = Buffer.from(marker);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const chunkSize = 1024 * 1024;
    let carry = Buffer.alloc(0);
    let position = 0;
    while (position < size) {
      const length = Math.min(chunkSize, size - position);
      const chunk = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, chunk, 0, length, position);
      if (!read) break;
      const combined = Buffer.concat([carry, chunk.subarray(0, read)]);
      if (combined.indexOf(needle) >= 0) return true;
      const keep = Math.max(0, needle.length - 1);
      carry = combined.subarray(Math.max(0, combined.length - keep));
      position += read;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function autoplayBackupCandidates() {
  const candidates = [AUTOPLAY_STABLE_BACKUP, AUTOPLAY_SCRIPT_BACKUP];
  try {
    const backupRoot = path.join(HANA_HOME, "app-backups");
    for (const name of fs.readdirSync(backupRoot)) {
      if (/^app-before-autoplay-policy.*\.asar$/i.test(name) || /^app\.asar\.before-/i.test(name)) {
        candidates.push(path.join(backupRoot, name));
      }
    }
  } catch {
    /* 没有额外备份目录时只用固定位置 */
  }
  return [...new Set(candidates.map((item) => path.resolve(item)))];
}

function findAutoplayBackup() {
  for (const file of autoplayBackupCandidates()) {
    if (file === path.resolve(APP_ASAR_PATH)) continue;
    /*
     * `fs.existsSync` 在权限模型下遇到未授权路径会直接抛 ERR_ACCESS_DENIED，
     * 不是返回 false。备份目录有一部分在 App 的授权范围之外，这里逐个兜住，
     * 否则 /patch-status 或还原会被一个读不到的候选路径带崩。
     */
    try {
      if (!fs.existsSync(file)) continue;
      if (!fileContains(file, AUTOPLAY_MARKER)) return file;
    } catch {
      continue;
    }
  }
  return null;
}

function iconPatchStatus() {
  const state = readPatchState();
  const dir = currentRendererDir();
  const marker = dir ? iconMarkerIn(dir) : false;
  const scriptsReady =
    fs.existsSync(APPLY_SCRIPT) &&
    fs.existsSync(RESTORE_SCRIPT) &&
    fs.existsSync(path.join(APP_DIR, "patch", "speaker-icon.js"));
  /*
   * Hana 的 App 文件权限只覆盖 App 自己的目录；渲染器目录在宿主的
   * artifacts 下，App 进程可能读不到。读不到不等于不可用：apply/restore
   * 脚本由子进程执行，仍可完成。状态退化为「按上次记录推断」。
   */
  const available = scriptsReady;
  const installed = Boolean(dir ? marker : state.installed === true);
  const restorable = Boolean(installed && available);
  let message = "";
  if (!scriptsReady) {
    message = "补丁脚本不完整，无法安装或还原。";
  } else if (!dir) {
    message = installed
      ? "上次记录显示已安装，但当前 App 进程读不到渲染器目录，无法现场核验；还原会交给子进程执行。"
      : "当前 App 进程读不到渲染器目录，无法核验安装状态；安装/还原会交给子进程执行。";
  } else if (installed) {
    message = "已替换朗读按钮图标，重开 Hana 窗口后生效。";
  } else if (state.installed === true) {
    message = "状态文件记录已安装，但当前渲染器没有标记；可能 Hana 升级后失效，请重新安装。";
  } else {
    message = "未安装。安装或还原后需要重开一次 Hana 窗口。";
  }
  const patchState = !scriptsReady ? "unavailable" : dir ? (installed ? "installed" : "absent") : "restricted";
  return {
    id: "icon",
    label: "喇叭图标",
    installed,
    available,
    restorable,
    message,
    backupCount: 0,
    state: patchState,
  };
}

function cspPatchStatus() {
  const dir = currentRendererDir();
  const markers = dir ? cspMarkerIn(dir) : { modulePatched: false, htmlPatched: false };
  const backupCount = cspBackupCount();
  const scriptReady = fs.existsSync(CSP_SCRIPT);
  const report = reportedInstalled("csp");
  const installed = Boolean(
    dir ? markers.modulePatched || markers.htmlPatched : report || backupCount > 0,
  );
  const available = scriptReady;
  const restorable = Boolean(available && (installed || !dir));
  let message = "";
  if (!scriptReady) {
    message = "CSP 补丁脚本缺失，无法安装或还原。";
  } else if (!dir) {
    message = report
      ? "已按上次安装记录显示为已安装；当前 App 进程读不到渲染器目录，无法现场核验。"
      : "当前 App 进程读不到渲染器目录，无法核验安装状态；安装/还原会交给子进程执行。";
  } else if (installed) {
    const parts = [];
    if (markers.modulePatched) parts.push("CSP 模块");
    if (markers.htmlPatched) parts.push("内联 CSP 页面");
    const partial = !(markers.modulePatched && markers.htmlPatched);
    const prefix = partial ? "部分安装：只检测到" : "已检测到";
    message =
      backupCount > 0
        ? `${prefix} ${parts.join("、")}的 media-src，备份可还原。`
        : `${prefix} ${parts.join("、")}的 media-src，但找不到脚本备份，暂不能自动还原。`;
  } else if (backupCount > 0) {
    message = "当前渲染器未检测到补丁；发现旧备份，可能来自之前版本，重装后再还原更安全。";
  } else {
    message = "未安装。补丁会允许 data:/blob: 音频播放。";
  }
  /*
   * 四态：未安装 / 已安装 / 部分安装 / 状态读取受限。
   * CSP 会分别改模块和两处内联页面，只打上一部分时要说清「部分安装」，
   * 不能让用户以为整条补丁都生效了。
   */
  let patchState;
  if (!scriptReady) patchState = "unavailable";
  else if (!dir) patchState = "restricted";
  else if (!installed) patchState = "absent";
  else if (markers.modulePatched && markers.htmlPatched) patchState = "installed";
  else patchState = "partial";
  return {
    id: "csp",
    label: "媒体 CSP 补丁",
    installed,
    available,
    restorable,
    message,
    backupCount,
    verified: Boolean(dir),
    state: patchState,
    modulePatched: markers.modulePatched,
    htmlPatched: markers.htmlPatched,
  };
}

function autoplayPatchStatus() {
  const scriptReady = fs.existsSync(AUTOPLAY_SCRIPT);
  let asarReadable = false;
  let installed = false;
  let readError = "";
  const report = reportedInstalled("autoplay");
  try {
    if (fs.existsSync(APP_ASAR_PATH)) {
      fs.accessSync(APP_ASAR_PATH, fs.constants.R_OK);
      asarReadable = true;
      installed = fileContains(APP_ASAR_PATH, AUTOPLAY_MARKER);
    }
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }
  let backup = null;
  try {
    backup = findAutoplayBackup();
  } catch {
    backup = null;
  }
  /*
   * App 进程受 Hana 文件权限模型限制，读不到 Program Files 下的 app.asar。
   * 这时不能把「读不到」当成「不可用」：安装脚本由子进程执行，仍可能成功。
   * 状态只能标为不可判定，按钮保留。
   */
  const available = Boolean(scriptReady);
  if (!installed && report && !asarReadable) installed = true;
  const restorable = Boolean(available && (installed || !asarReadable));
  let message = "";
  if (!scriptReady) {
    message = "自动播放补丁脚本缺失，无法安装或还原。";
  } else if (!asarReadable) {
    message =
      report
        ? "已按上次安装记录显示为已安装；当前 App 进程读不到 Hana 应用包，无法现场核验。"
        : "当前 App 进程没有读取 Hana 应用包的权限，无法判断安装状态；安装/还原会交给子进程执行，可能弹出系统权限提示。";
  } else if (installed) {
    message = backup
      ? "已允许自动播放；已保留可还原的应用包备份。"
      : "已允许自动播放，但找不到未打补丁的应用包备份，暂不能自动还原。";
  } else {
    message = "未安装。补丁会修改 Program Files 下的 Hana 应用包，可能因权限失败。";
  }
  const patchState = !scriptReady
    ? "unavailable"
    : !asarReadable
      ? "restricted"
      : installed
        ? "installed"
        : "absent";
  return {
    id: "autoplay",
    label: "自动播放策略补丁",
    installed,
    available,
    restorable,
    message,
    backupCount: backup ? 1 : 0,
    verified: asarReadable,
    state: patchState,
  };
}

function clipText(value, limit = 3000) {
  const text = String(value || "").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…（输出已截断）`;
}

/**
 * 汇总三类宿主补丁的状态。
 *
 * 每一项都可能因为 App 进程读不到宿主目录而抛错，所以逐个包一层：
 * 单项失败只把那一项标成「状态读取受限」，不影响其它两项，
 * 更不能让整个 /patch-status 变成 500。
 */
function patchStatusAll() {
  const safe = (id, label, read) => {
    try {
      return read();
    } catch (error) {
      return {
        id,
        label,
        installed: false,
        available: true,
        restorable: false,
        state: "restricted",
        message: `状态读取受限：${error instanceof Error ? error.message : String(error)}`,
        backupCount: 0,
      };
    }
  };

  const platform = process.platform;
  const icon = safe("icon", "喇叭图标", iconPatchStatus);
  const csp = safe("csp", "媒体 CSP 补丁", cspPatchStatus);
  const autoplay = safe("autoplay", "自动播放策略补丁", autoplayPatchStatus);

  let rendererReady = false;
  try {
    rendererReady = fs.existsSync(path.join(HANA_HOME, "artifacts", "renderer"));
  } catch {
    rendererReady = platform === "win32" || platform === "darwin";
  }
  let asarReady = platform === "win32";
  try {
    asarReady = platform === "win32" || fs.existsSync(APP_ASAR_PATH);
  } catch {
    asarReady = platform === "win32";
  }

  icon.platformSupported = rendererReady;
  icon.platform = platform;
  csp.platformSupported = rendererReady;
  csp.platform = platform;
  autoplay.platformSupported = asarReady;
  autoplay.platform = platform;
  if (!asarReady) {
    autoplay.available = false;
    autoplay.restorable = false;
    autoplay.message = "当前平台没有找到 Hana 应用包，自动播放补丁不可用。";
  }

  return { ok: true, icon, csp, autoplay, patches: { icon, csp, autoplay } };
}

function patchStatusFor(kind) {
  if (kind === "icon") return iconPatchStatus();
  if (kind === "csp") return cspPatchStatus();
  if (kind === "autoplay") return autoplayPatchStatus();
  return null;
}

function permissionHint(output) {
  return /EACCES|EPERM|access is denied|permission denied|拒绝访问|需要管理员/i.test(output);
}

/**
 * 只影响观感、不影响结果的运行时噪声。
 *
 * `[PERM0002]` 是宿主给 App 进程开 `--allow-child-process` 时的固定安全提醒，
 * 只要脚本成功它照样会打；`ExperimentalWarning` 与 `--trace-warnings` 提示同理。
 * 这些行既不能判失败，也不该原样甩给用户。
 */
const PATCH_NOISE_RE =
  /\[PERM\d+\]|SecurityWarning|ExperimentalWarning|--trace-warnings|DeprecationWarning|\(Use `[^`]*` to show where the warning was created\)/i;

function stripPatchNoise(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !PATCH_NOISE_RE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 补丁脚本会以单行 `PATCH_RESULT {json}` 自报结果。
 *
 * App 进程常常读不到渲染器/服务端目录，自己再猜一遍状态容易得出相反结论
 * （脚本明明装好了，界面却显示「未安装」）。脚本是唯一真正动过文件的人，
 * 以它的自报为准，读不到时才退回本地探测。
 */
function parsePatchResult(output) {
  const text = String(output || "");
  const index = text.lastIndexOf("PATCH_RESULT ");
  if (index < 0) return null;
  const line = text.slice(index + "PATCH_RESULT ".length).split(/\r?\n/)[0].trim();
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** 去掉机器可读行，只把给人看的输出留给界面。 */
function stripPatchResult(output) {
  return String(output || "")
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("PATCH_RESULT "))
    .join("\n")
    .trim();
}

/**
 * 一次补丁操作的唯一判定入口。
 *
 * 规则（按优先级）：
 *   1. 脚本自报了 `PATCH_RESULT` → 完全以它为准，stderr 里的告警/警告不参与判定；
 *   2. 没有自报结果 → 才看退出码，非 0 视为失败；
 *   3. `changed === 0` 且 `installed`/`already patched` → 成功，文案是「已安装（无需改动）」。
 *
 * 之所以强调自报优先：子进程继承的是宿主的权限边界，`[PERM0002]` 这类
 * 安全提醒每次都会出现在 stderr 上，按输出关键字判失败会把「已经装好」
 * 误报成「安装失败」——这正是用户看到的问题。
 */
function judgePatchResult(kind, result, { action = "apply" } = {}) {
  const rawOutput = String(result?.output || "");
  const report = parsePatchResult(rawOutput);
  const cleanOutput = stripPatchNoise(stripPatchResult(rawOutput));
  const label = PATCH_LABELS[kind] || "补丁";

  if (result?.timedOut) {
    return {
      ok: false,
      report,
      changed: null,
      installed: null,
      message: `${label}操作超时（${Math.round(PATCH_TIMEOUT_MS / 1000)} 秒）。${cleanOutput ? `\n${cleanOutput}` : ""}`,
      detail: "",
    };
  }

  if (report) {
    const failed = report.ok === false || (report.ok !== true && report.installed === undefined);
    if (failed) {
      const reason = String(report.error || report.detail || "").trim();
      return {
        ok: false,
        report,
        changed: numberOrNull(report.changed),
        installed: null,
        message: patchFailureText(kind, label, reason || cleanOutput),
        detail: reason,
      };
    }
    const changed = numberOrNull(report.changed);
    const installed = report.installed === true;
    const alreadyPatched =
      installed && (changed === 0 || /already patched|已打补丁|无需改动|无需重复操作/i.test(String(report.detail || cleanOutput)));
    return {
      ok: true,
      report,
      changed,
      installed,
      alreadyPatched,
      message: patchSuccessText(kind, label, { action, installed, changed, alreadyPatched, report }),
      detail: String(report.detail || cleanOutput || "").trim(),
    };
  }

  if (result?.ok) {
    /*
     * 脚本没自报结果但退出码为 0：只有在确实能核对到「已安装」时才算成功，
     * 否则宁可报失败让用户看到原因，也不假装装好了。
     */
    let verified = false;
    try {
      verified = action === "apply" ? patchStatusFor(kind)?.installed === true : patchStatusFor(kind)?.installed === false;
    } catch {
      verified = false;
    }
    if (verified) {
      return {
        ok: true,
        report: null,
        changed: null,
        installed: action === "apply",
        alreadyPatched: false,
        message: action === "apply" ? `${label}已安装。` : `${label}已还原。`,
        detail: cleanOutput,
      };
    }
    return {
      ok: false,
      report: null,
      changed: null,
      installed: null,
      message: `${label}脚本没有返回结果，无法确认是否成功。${cleanOutput ? `\n${cleanOutput}` : ""}`,
      detail: cleanOutput,
    };
  }

  return {
    ok: false,
    report: null,
    changed: null,
    installed: null,
    message: patchFailureText(kind, label, cleanOutput),
    detail: cleanOutput,
  };
}

const PATCH_LABELS = {
  icon: "喇叭图标",
  csp: "媒体 CSP 补丁",
  autoplay: "自动播放策略补丁",
};

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function patchFailureText(kind, label, reason) {
  const text = String(reason || "").trim();
  if (permissionHint(text)) {
    return (
      `无法写入 Hana 安装目录（${label}）。请以管理员身份重新打开 Hana 后再试，` +
      `或手动处理。${text ? `\n原始输出：${text}` : ""}`
    );
  }
  return text ? `${label}操作失败：${text}` : `${label}操作失败，脚本没有返回原因。`;
}

function patchSuccessText(kind, label, { action, installed, changed, alreadyPatched, report }) {
  if (action === "restore") {
    const count = numberOrNull(changed);
    if (count === 0) return `${label}已还原（无需改动）。`;
    return count ? `${label}已还原，改动 ${count} 个文件。重开一次 Hana 窗口生效。` : `${label}已还原。重开一次 Hana 窗口生效。`;
  }
  if (alreadyPatched) return `${label}已安装（无需改动）。重开一次 Hana 窗口生效。`;
  if (changed === 0) return `${label}已安装（无需改动）。重开一次 Hana 窗口生效。`;
  if (installed) {
    return changed
      ? `${label}已安装，改动 ${changed} 个文件。重开一次 Hana 窗口生效。`
      : `${label}已安装。重开一次 Hana 窗口生效。`;
  }
  const detail = String(report?.detail || "").trim();
  return detail || `${label}已处理。重开一次 Hana 窗口生效。`;
}

/**
 * 记录脚本自报的安装状态。
 *
 * 只用来补足「App 进程读不到目录」的那一格：真实文件状态优先，
 * 读不到时才拿这份记录兜底，并在界面上标明是「按上次记录」。
 */
function readPatchReport() {
  try {
    const value = JSON.parse(fs.readFileSync(PATCH_REPORT_PATH, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writePatchReport(kind, report) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const current = readPatchReport();
    current[kind] = { ...report, at: new Date().toISOString() };
    fs.writeFileSync(PATCH_REPORT_PATH, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  } catch {
    /* 记录写不进去不影响补丁本身 */
  }
}

function reportedInstalled(kind) {
  const entry = readPatchReport()[kind];
  return entry && entry.installed === true ? entry : null;
}

function patchFailureMessage(kind, result, status) {
  const label = status?.label || {
    icon: "喇叭图标",
    csp: "媒体 CSP",
    autoplay: "自动播放策略",
  }[kind] || "补丁";
  /*
   * 操作函数现在会把判定结论写进 `message`，路由层直接用它，
   * 不能再套一层「xxx 操作失败：」，否则用户会看到两遍原因。
   */
  if (typeof result?.message === "string" && result.message.trim()) {
    return clipText(result.message);
  }
  const raw = clipText(stripPatchNoise(result?.output || result?.error || ""));
  if (result?.timedOut) {
    return `${label}操作超时（120 秒）。${raw ? `\n${raw}` : ""}`;
  }
  if (permissionHint(raw)) {
    return `无法写入 Hana 安装目录。请以管理员身份重新打开 Hana 后再试，或手动处理。${raw ? `\n原始输出：${raw}` : ""}`;
  }
  if (result?.error) return String(result.error);
  if (status && status.available === false) return status.message || `${label}不可用。`;
  return raw ? `${label}操作失败：\n${raw}` : `${label}操作失败，脚本没有返回原因。`;
}

function ensureAutoplayBackup() {
  /*
   * 这一步只是「读得到就顺手备份一次」的优化，**不能**作为安装的前置门槛。
   *
   * App 进程的文件授权只覆盖自己的目录，Program Files 下的 app.asar 一律
   * ERR_ACCESS_DENIED——连 existsSync 都会抛错。以前这里直接 throw，结果
   * 自动播放补丁在真正调用脚本之前就被判失败，用户看到的就是
   * 「Access to this API has been restricted」。
   *
   * 备份与「备份是否被污染」的校验本来就由 fix-autoplay-policy.mjs 负责：
   * 它在写包之前把原始 app.asar 复制到 app-backups，并拒绝使用带补丁的备份。
   * 所以这里读不到就静默跳过，交给子进程脚本完成。
   */
  try {
    if (!fs.existsSync(APP_ASAR_PATH)) return;
    if (fileContains(APP_ASAR_PATH, AUTOPLAY_MARKER)) return;
    if (fs.existsSync(AUTOPLAY_STABLE_BACKUP) && !fileContains(AUTOPLAY_STABLE_BACKUP, AUTOPLAY_MARKER)) {
      return;
    }
    fs.mkdirSync(path.dirname(AUTOPLAY_STABLE_BACKUP), { recursive: true });
    fs.copyFileSync(APP_ASAR_PATH, AUTOPLAY_STABLE_BACKUP);
    if (fileContains(AUTOPLAY_STABLE_BACKUP, AUTOPLAY_MARKER)) {
      throw new Error("备份中仍检测到自动播放补丁，不能作为原始备份。");
    }
  } catch (error) {
    if (/不能作为原始备份/.test(error instanceof Error ? error.message : String(error))) {
      throw error;
    }
    /* 读不到/写不进 Program Files：交给带 --allow-fs 的子进程脚本处理。 */
  }
}

async function applyIconPatch() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const result = await runNodeScript(APPLY_SCRIPT, [
    "--home", HANA_HOME,
    "--app", APP_DIR,
    "--state", PATCH_STATE_PATH,
  ]);
  const verdict = judgePatchResult("icon", result, { action: "apply" });
  if (verdict.ok) {
    const report = verdict.report;
    const match = /installed\s+(\d+)\s+renderers/.exec(result.output);
    fs.writeFileSync(
      PATCH_STATE_PATH,
      `${JSON.stringify({
        installed: true,
        renderers: match ? Number(match[1]) : numberOrNull(report?.renderers),
        at: new Date().toISOString(),
      }, null, 2)}\n`,
      "utf8",
    );
    writePatchReport("icon", { installed: true, changed: verdict.changed });
  }
  return {
    ...result,
    output: verdict.message,
    message: verdict.message,
    detail: verdict.detail,
    changed: verdict.changed,
    installed: verdict.installed,
    alreadyPatched: Boolean(verdict.alreadyPatched),
    ok: verdict.ok,
    status: iconPatchStatus(),
    patch: readPatchState(),
  };
}

async function restoreIconPatch() {
  const result = await runNodeScript(RESTORE_SCRIPT, ["--home", HANA_HOME, "--state", PATCH_STATE_PATH]);
  const verdict = judgePatchResult("icon", result, { action: "restore" });
  if (verdict.ok) {
    fs.writeFileSync(
      PATCH_STATE_PATH,
      `${JSON.stringify({ installed: false, at: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
    writePatchReport("icon", { installed: false });
  }
  const status = iconPatchStatus();
  return {
    ...result,
    output: verdict.message,
    message: verdict.message,
    detail: verdict.detail,
    changed: verdict.changed,
    installed: verdict.installed,
    ok: verdict.ok,
    status,
    patch: readPatchState(),
  };
}

async function applyCspPatch() {
  const result = await runNodeScript(CSP_SCRIPT, ["--home", HANA_HOME]);
  const verdict = judgePatchResult("csp", result, { action: "apply" });
  if (verdict.ok) writePatchReport("csp", { installed: true, changed: verdict.changed });
  return {
    ...result,
    output: verdict.message,
    message: verdict.message,
    detail: verdict.detail,
    changed: verdict.changed,
    installed: verdict.installed,
    alreadyPatched: Boolean(verdict.alreadyPatched),
    ok: verdict.ok,
    status: cspPatchStatus(),
  };
}

async function restoreCspPatch() {
  const before = cspPatchStatus();
  if (!before.installed && !reportedInstalled("csp")) {
    return { ok: false, output: "当前渲染器没有检测到媒体 CSP 补丁，无需还原。", status: before };
  }
  if (before.backupCount === 0) {
    return { ok: false, output: "找不到 CSP 补丁的脚本备份，无法自动还原。", status: before };
  }
  const result = await runNodeScript(CSP_SCRIPT, ["--home", HANA_HOME, "--restore"]);
  const verdict = judgePatchResult("csp", result, { action: "restore" });
  if (verdict.ok) writePatchReport("csp", { installed: false });
  return {
    ...result,
    output: verdict.message,
    message: verdict.message,
    detail: verdict.detail,
    changed: verdict.changed,
    installed: verdict.installed,
    ok: verdict.ok,
    status: cspPatchStatus(),
  };
}

async function applyAutoplayPatch() {
  const before = autoplayPatchStatus();
  if (before.installed) {
    return {
      ok: true,
      output: "自动播放策略补丁已安装（无需改动）。重开一次 Hana 窗口生效。",
      message: "自动播放策略补丁已安装（无需改动）。重开一次 Hana 窗口生效。",
      changed: 0,
      installed: true,
      alreadyPatched: true,
      status: before,
    };
  }
  try {
    ensureAutoplayBackup();
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
      status: autoplayPatchStatus(),
    };
  }
  const result = await runNodeScript(AUTOPLAY_SCRIPT, [
    "--home", HANA_HOME,
    "--app", APP_DIR,
    "--asar", resolvePatchAsarPath(),
  ], {
    /* 脚本内部会用 `node --check` 校验改过的 main.bundle.cjs，需要能起子进程。 */
    childProcess: true,
  });
  const verdict = judgePatchResult("autoplay", result, { action: "apply" });
  if (verdict.ok) writePatchReport("autoplay", { installed: true, changed: verdict.changed });
  return {
    ...result,
    output: verdict.message,
    message: verdict.message,
    detail: verdict.detail,
    changed: verdict.changed,
    installed: verdict.installed,
    alreadyPatched: Boolean(verdict.alreadyPatched),
    ok: verdict.ok,
    status: autoplayPatchStatus(),
  };
}

function restoreAutoplayPatch() {
  const before = autoplayPatchStatus();
  if (!before.installed && !reportedInstalled("autoplay")) {
    return { ok: false, output: "当前 Hana 应用包里没有检测到自动播放补丁，无需还原。", status: before };
  }
  const backup = findAutoplayBackup();
  if (!backup) {
    return { ok: false, output: "找不到未打补丁的 app.asar 备份，无法自动还原。", status: before };
  }
  try {
    const rollbackDir = path.join(DATA_DIR, "patch-backups", "autoplay");
    fs.mkdirSync(rollbackDir, { recursive: true });
    const rollbackPath = path.join(
      rollbackDir,
      `app.patched-${new Date().toISOString().replace(/[:.]/g, "-")}.asar`,
    );
    fs.copyFileSync(APP_ASAR_PATH, rollbackPath);
    fs.copyFileSync(backup, APP_ASAR_PATH);
    writePatchReport("autoplay", { installed: false });
  } catch (error) {
    return {
      ok: false,
      output: `还原 Hana 应用包失败：${error instanceof Error ? error.message : String(error)}`,
      status: autoplayPatchStatus(),
    };
  }
  const status = autoplayPatchStatus();
  return {
    ok: Boolean(!status.installed),
    output: status.installed
      ? "已复制备份，但应用包里仍检测到自动播放补丁标记。"
      : `已从备份还原 Hana 应用包：${backup}`,
    status,
  };
}

async function runPatchOperation(action, kind) {
  if (action === "apply") {
    if (kind === "icon") return applyIconPatch();
    if (kind === "csp") return applyCspPatch();
    return applyAutoplayPatch();
  }
  if (kind === "icon") return restoreIconPatch();
  if (kind === "csp") return restoreCspPatch();
  return restoreAutoplayPatch();
}

function patchResponse(kind, result) {
  let status = result?.status;
  if (!status) {
    try {
      status = patchStatusFor(kind);
    } catch (error) {
      status = {
        id: kind,
        label: kind,
        installed: false,
        available: true,
        restorable: false,
        message: `状态读取受限：${error instanceof Error ? error.message : String(error)}`,
        backupCount: 0,
      };
    }
  }
  return {
    ok: result?.ok === true,
    kind,
    output: String(result?.output || ""),
    message: String(result?.message || result?.output || ""),
    changed: result?.changed ?? null,
    installed: result?.installed ?? status?.installed === true,
    alreadyPatched: result?.alreadyPatched === true,
    status,
    patch: status,
  };
}

export default defineApp(async (sdk) => {
  let config = await readConfig(sdk);

  // 启动后延迟清理一次，之后每天一次；unref 避免拖住 App 退出。
  setTimeout(() => {
    try {
      pruneDiskCache(CACHE_DIR, cachePolicy(config));
    } catch (error) {
      sdk.logger.warn(`缓存清理失败：${error?.message || error}`);
    }
  }, 8000).unref?.();
  setInterval(() => {
    try {
      pruneDiskCache(CACHE_DIR, cachePolicy(config));
    } catch {
      /* 静默，避免定时器刷日志 */
    }
  }, 24 * 60 * 60 * 1000).unref?.();

  async function reloadConfig() {
    config = await readConfig(sdk);
    return config;
  }

  async function hostSpeechProviders() {
    try {
      const result = await sdk.bus.request("provider:media-providers", {
        capability: "speech_generation",
      });
      return result?.providers && typeof result.providers === "object" ? result.providers : {};
    } catch (error) {
      await sdk.logger.warn(
        `读取 Hana 语音合成供应商失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return {};
    }
  }

  /**
   * 首次安装时如果用户已有 Hana 内置豆包凭证，自动建一个可直接用的默认方案。
   * 只建一次，之后完全由用户管理；不会覆盖已有方案。
   */
  async function ensureDefaultScheme() {
    const current = await reloadConfig();
    if ((current.schemes || []).length) return current;
    const providers = await hostSpeechProviders();
    const host =
      providers["volcengine-tts"] ||
      Object.values(providers).find((item) =>
        String(item?.displayName || "").includes("豆包"),
      );
    if (!host?.providerId || host.hasCredentials === false) return current;
    const model =
      (Array.isArray(host.models) ? host.models : []).find(
        (item) => item?.id === "seed-tts-2.0-standard",
      ) ||
      (Array.isArray(host.models) ? host.models : [])[0];
    const voices = Array.isArray(model?.voices) ? model.voices.filter((item) => item?.id) : [];
    const voice =
      voices.find((item) => item.id === "zh_female_vv_uranus_bigtts")?.id ||
      String(model?.defaultVoiceId || voices[0]?.id || "");
    const scheme = {
      id: newSchemeId(),
      serviceId: "vr-volcengine",
      name: "豆包语音合成",
      baseUrl: "https://openspeech.bytedance.com",
      model: String(model?.id || "seed-tts-2.0-standard"),
      voice,
      format: "mp3",
      speed: "",
      hostProviderId: host.providerId,
      enabled: true,
    };
    const next = await writeConfig(sdk, {
      ...current,
      schemes: [scheme],
      activeSchemeId: scheme.id,
      autoSpeak: current.autoSpeak !== false,
    });
    await sdk.logger.info(`已创建默认豆包语音方案，复用宿主供应商 ${host.providerId}`);
    return next;
  }

  config = await ensureDefaultScheme();
  configureCachePolicy(cachePolicy(config));

  /**
   * 复用 Hana 里已经配好的供应商凭证，避免把同一把密钥再抄一遍。
   * 只在本地方案没有 apiKey 且声明了 hostProviderId 时查询宿主编排器。
   */
  async function hostCredentialOverrides(scheme) {
    const providerId = String(scheme?.hostProviderId || "").trim();
    if (!providerId || String(scheme?.apiKey || "").trim()) return {};
    try {
      const credentials = await sdk.bus.request("provider:credentials", { providerId });
      return {
        ...(typeof credentials?.apiKey === "string" && credentials.apiKey.trim()
          ? { apiKey: credentials.apiKey.trim() }
          : {}),
        ...(typeof credentials?.baseUrl === "string" && credentials.baseUrl.trim()
          ? { baseUrl: credentials.baseUrl.trim() }
          : {}),
      };
    } catch (error) {
      await sdk.logger.warn(
        `读取宿主凭证失败（${providerId}）：${error instanceof Error ? error.message : String(error)}`,
      );
      return {};
    }
  }

  async function playGenerated(result) {
    const fileName = writeAudioFile(PLAYBACK_DIR, result.bytes, result.format);
    const filePath = path.join(PLAYBACK_DIR, fileName);
    try {
      await playAudioFile(filePath);
    } catch (error) {
      await sdk.logger.warn(
        `朗读播放失败：${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    // 目录只用于当前播放；超过两小时的旧文件在下次播放时清理。
    try {
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(PLAYBACK_DIR)) {
        const target = path.join(PLAYBACK_DIR, name);
        if (fs.statSync(target).mtimeMs < cutoff) fs.unlinkSync(target);
      }
    } catch {
      /* 清理失败不影响播放 */
    }
    return filePath;
  }

  const lastAutoEntry = new Map();
  const lastManualText = new Map();
  let autoReadController = null;

  function rememberManualRead(sessionPath, text) {
    if (!sessionPath || !text) return;
    lastManualText.set(sessionPath, String(text).trim());
  }

  async function readAssistantInBackground(raw, sessionPath) {
    const controller = new AbortController();
    autoReadController = controller;
    let queueDir = "";
    try {
      /* 新回复到来时先停掉上一段，只读最新一条。 */
      stopPlayback();
      const current = await reloadConfig();
      const scheme = pickScheme(current, current.activeSchemeId);
      if (!scheme) return;
      const limit = chunkLimitFor(scheme, current);
      const plan = planSpeech(raw, {
        selectionMode: current.selectionMode,
        strategy: current.speech?.strategy,
        emotion: current.speech?.emotion,
        persona: current.speech?.persona,
        quirkMode: current.speech?.persona?.quirk || "off",
        context: {
          sessionPath: sessionPath || "",
        },
        maxChunkChars: Math.min(100, limit),
        hardMaxChars: limit,
      });
      const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
      if (!chunks.length) return;
      const indexedChunks = chunks.map((chunk, index) => ({ ...chunk, _index: index }));
      const effectiveScheme = { ...scheme, ...(await hostCredentialOverrides(scheme)) };
      queueDir = path.join(PLAYBACK_DIR, `auto-${Date.now()}`);
      const doneFile = path.join(queueDir, "done");
      fs.mkdirSync(queueDir, { recursive: true });
      const player = startStreamPlayback(queueDir, doneFile);
      const fetch = (url, init) => sdk.network.fetch(url, init);
      const synthesizeOne = async (chunk) => {
        const index = Number(chunk._index);
        const options = resolveOptions(effectiveScheme, config, chunkOverrides({}, chunk));
        const value = await cachedSynthesize(
          { cacheDir: CACHE_DIR, policy: cachePolicy(config) },
          keyPartsFor(options, chunk.text),
          () => synthesizeWithSpeed(options, chunk.text, fetch),
        );
        ensureAudioBytes(value, chunk.text);
        const ext = value.format === "wav" ? "wav" : value.format === "ogg_opus" || value.format === "opus" ? "ogg" : value.format === "flac" ? "flac" : "mp3";
        fs.writeFileSync(path.join(queueDir, `${String(index + 1).padStart(4, "0")}.${ext}`), value.bytes);
        return value;
      };
        await runSpeechChunks(indexedChunks, synthesizeOne, {
        concurrency: 3,
        budgetBytes: AUDIO_LIMIT_BYTES,
        deadlineMs: 90000,
        signal: controller.signal,
      });
      fs.writeFileSync(doneFile, "");
      await player;
    } catch (error) {
      await sdk.logger.warn(
        `自动朗读失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (autoReadController === controller) autoReadController = null;
      try {
        fs.rmSync(queueDir, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响朗读 */
      }
    }
  }

  /** 合成一个已经切好的短段；流式朗读每段单独返回，先到先播。 */
  async function speakOne(scheme, chunk, overrides = {}) {
    const item = normalizeSpeechChunk(chunk);
    item.text = item.text.trim();
    const effectiveScheme = { ...scheme, ...(await hostCredentialOverrides(scheme)) };
    const options = resolveOptions(effectiveScheme, config, chunkOverrides(overrides, item));
    const fetch = (url, init) => sdk.network.fetch(url, init);
    const value = await cachedSynthesize(
        { cacheDir: CACHE_DIR, policy: cachePolicy(config) },
        keyPartsFor(options, item.text),
        () => synthesizeWithSpeed(options, item.text, fetch),
      );
    return ensureAudioBytes(value, item.text);
  }

  /**
   * App 进程没有 DNS 与出站能力，所有外部请求都走宿主受控网络通道。
   *
   * 并发合成是这里的关键：宿主给消息按钮的硬时限只有 30 秒，
   * 串行逐段合成一条 500 字的回复要 40 秒以上，必然 504。
   * 分段并发后同样的内容能在 15 秒量级交回，且段序仍然正确。
   */
  async function speakChunks(scheme, chunks, overrides, runtime = {}) {
    const list = (Array.isArray(chunks) ? chunks : [])
      .map(normalizeSpeechChunk)
      .map((chunk) => ({ ...chunk, text: chunk.text.trim() }))
      .filter((chunk) => chunk.text);
    const effectiveScheme = { ...scheme, ...(await hostCredentialOverrides(scheme)) };
    const label = resolveOptions(effectiveScheme, config, overrides).label;
    const fetch = (url, init) => sdk.network.fetch(url, init);
    const synthesizeOne = async (chunk) => {
      const options = resolveOptions(effectiveScheme, config, chunkOverrides(overrides, chunk));
      const value = await cachedSynthesize(
          { cacheDir: CACHE_DIR, policy: cachePolicy(config) },
          keyPartsFor(options, chunk.text),
          () => synthesizeWithSpeed(options, chunk.text, fetch),
        );
      return ensureAudioBytes(value, chunk.text);
    };

    const result = await runSpeechChunks(list, synthesizeOne, {
      concurrency: 3,
      budgetBytes: AUDIO_LIMIT_BYTES,
      deadlineMs: Number(runtime.deadlineMs) || 20000,
      signal: runtime.signal,
    });

    if (!result.parts.length) {
      const first = result.failures?.[0]?.error;
      if (first instanceof Error) throw first;
      if (typeof first === "string" && first.trim()) throw new Error(first);
      if (first && typeof first === "object") {
        const message = first.message || first.error || JSON.stringify(first);
        if (message) throw new Error(String(message));
      }
      if (result.truncated) {
        throw new Error("这段回复太长，合成结果超出单次播放上限，已停止。请缩短内容后重试。");
      }
      throw new Error("语音合成没有返回任何音频。");
    }

    if (result.failures?.length) {
      const first = result.failures[0];
      const message = first?.error instanceof Error
        ? first.error.message
        : String(first?.error || "未知错误");
      throw new Error(`第 ${Number(first?.index || 0) + 1} 段合成失败，已停止朗读：${message}`);
    }

    const merged = mergeAudio(result.parts, {
      pauses: list.map((chunk) => chunk.pauseAfterMs),
    });
    /*
     * 字节预算或 30 秒 deadline 会让结果只包含前面几段。
     * 这种“成功但少读了正文”必须显式告诉调用方，否则按钮看起来正常、
     * 实际静默丢内容。调用方可以选择整轮报错或展示提示。
     */
    if (result.truncated) {
      const notice =
        `只朗读了前 ${result.spoken || result.parts.length}/${result.total || list.length} 段，` +
        "剩余内容因单次播放上限或时间限制没有合成。";
      if (runtime.throwOnTruncate) throw new Error(notice);
      merged.warning = notice;
    }
    return {
      ...merged,
      label,
      truncated: result.truncated,
      spoken: result.spoken,
      total: result.total,
    };
  }

  function requireScheme(requested) {
    const scheme = pickScheme(config, requested);
    if (!scheme) {
      throw new Error("还没有可用的语音方案。请到「设置 → 语音朗读」里添加一个 TTS 模型。");
    }
    return scheme;
  }

  /* ── 媒体适配器：让 Hana 自己的语音合成管道能调用这些方案 ── */

  await sdk.media.registerAdapter({
    id: ADAPTER_ID,
    name: "语音朗读",
    displayName: "语音朗读",
    types: ["speech"],
    protocolIds: TTS_SERVICES.map((service) => service.protocolId),
    capabilities: {
      formats: [...new Set(TTS_SERVICES.flatMap((service) => service.formats || []))],
      speedMin: 0.25,
      speedMax: 4,
    },
    async submit(params = {}, ctx = {}) {
      const scheme = pickScheme(config, params.modelId || params.providerId) || requireScheme();
      const text = String(params.text ?? params.prompt ?? "");
      if (!text.trim()) throw new Error("要朗读的文字是空的。");
      const limit = chunkLimitFor(scheme, config);
      const plan = planSpeech(text, {
        selectionMode: config.selectionMode,
        strategy: config.speech?.strategy,
        emotion: config.speech?.emotion,
        persona: config.speech?.persona,
        quirkMode: config.speech?.persona?.quirk || "off",
        maxChunkChars: Math.min(100, limit),
        hardMaxChars: limit,
      });
      const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
      if (!chunks.length) throw new Error("没有可朗读的句子。");
      const result = await speakChunks(scheme, chunks, {
        voice: params.voice,
        speed: params.speed,
        format: params.format,
      });
      const fileName = writeAudioFile(ctx.generatedDir, result.bytes, result.format);
      return { files: [fileName] };
    },
    async checkAuth() {
      const usable = (config.schemes || []).filter((scheme) => scheme.enabled && schemeService(scheme));
      if (!usable.length) {
        return { ok: false, message: "还没有添加语音方案。" };
      }
      return { ok: true, message: "已配置" };
    },
  });

  /* ── 能力源：用户添加的方案出现在 Hana 的模型列表里 ── */

  /**
   * manifest 里那条静态模型（与 contributes.providers 保持一致）。
   *
   * 它的作用是让供应商在「一个方案都没有」时也能出现在多媒体里：
   * 宿主 getMediaProviders 会丢掉零模型的供应商，而运行时能力源
   * 只有在有方案时才注册——两者叠加就成了死循环。静态模型打破这个循环。
   *
   * 一旦运行时能力源注册成功，宿主会用运行时快照**替换**静态模型列表
   * （见宿主 getMediaModels 的 `i && !u.has(d.id)` 分支），所以这里必须把
   * 静态模型也放进运行时快照，否则用户加第一个方案时它会突然消失。
   */
  function staticSpeechModel() {
    const service = SERVICE_BY_ID.get("vr-volcengine");
    if (!service) return null;
    const voices = [];
    const seen = new Set();
    for (const voice of [...(service.voices || []), ...builtinVoicesFor(service.id)]) {
      const id = String(voice?.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      voices.push({
        id,
        displayName: voice.displayName || id,
        ...(voice.language ? { language: voice.language } : {}),
        source: "preset",
      });
    }
    return {
      id: STATIC_MODEL_ID,
      displayName: "豆包语音合成（内置）",
      protocolId: service.protocolId,
      inputs: ["text"],
      outputs: ["audio"],
      defaultVoiceId: service.defaultVoice || "zh_female_vv_uranus_bigtts",
      ...(voices.length ? { voices } : {}),
      modes: [
        {
          id: "text2speech",
          label: "文本转语音",
          parameterSchema: {
            type: "object",
            properties: {
              voice: { type: "string" },
              speed: {
                type: "number",
                minimum: service.speed?.[0] ?? 0.5,
                maximum: service.speed?.[1] ?? 2,
                default: 1,
              },
              format: {
                type: "string",
                enum: service.formats || ["wav"],
                default: service.formats?.[0] || "wav",
              },
            },
          },
          defaults: { speed: 1, format: service.formats?.[0] || "wav" },
        },
      ],
    };
  }

  const capabilitySource = {
    refresh() {
      const speechModels = (config.schemes || [])
        .filter((scheme) => scheme.enabled && schemeService(scheme))
        .map((scheme) => {
          const service = schemeService(scheme);
          // 模板音色 + 内置清单合并去重：模板只列了常用几项，
          // 内置清单才是完整的可选集合，缺了它下拉框会少一大半。
          const seen = new Set();
          const voices = [];
          for (const voice of [...(service.voices || []), ...builtinVoicesFor(scheme.serviceId)]) {
            const id = String(voice?.id || "").trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            voices.push({
              id,
              displayName: voice.displayName || id,
              ...(voice.language ? { language: voice.language } : {}),
              source: "preset",
            });
          }
          if (scheme.voice && !voices.some((voice) => voice.id === scheme.voice)) {
            voices.unshift({ id: scheme.voice, displayName: scheme.voice, source: "preset" });
          }
          const effectiveSpeed =
            scheme.speed === undefined || scheme.speed === null || scheme.speed === ""
              ? config.speed
              : scheme.speed;
          return {
            id: scheme.id,
            displayName: scheme.name,
            protocolId: service.protocolId,
            inputs: ["text"],
            outputs: ["audio"],
            defaultVoiceId: scheme.voice || service.defaultVoice || undefined,
            ...(voices.length ? { voices } : {}),
            modes: [
              {
                id: "text2speech",
                label: "文本转语音",
                parameterSchema: {
                  type: "object",
                  properties: {
                    voice: { type: "string" },
                    speed: {
                      type: "number",
                      minimum: service.speed?.[0] ?? 0.25,
                      maximum: service.speed?.[1] ?? 4,
                      default: effectiveSpeed || 1,
                    },
                    format: {
                      type: "string",
                      enum: service.formats || ["mp3"],
                      default: scheme.format || service.formats?.[0] || "mp3",
                    },
                  },
                },
                defaults: {
                  speed: effectiveSpeed || 1,
                  format: scheme.format || service.formats?.[0] || "mp3",
                },
              },
            ],
          };
        });

      /*
       * 运行时快照会整体替换 manifest 里的静态模型，所以把静态模型也带上，
       * 保证用户加第一个方案时它不会突然从多媒体里消失。用户方案若与静态
       * 模型同 id，以用户方案为准（排在后面覆盖）。
       */
      const merged = [];
      const byId = new Map();
      const staticModel = staticSpeechModel();
      if (staticModel) byId.set(staticModel.id, staticModel);
      for (const model of speechModels) byId.set(model.id, model);
      merged.push(...byId.values());
      const defaultModelId =
        (config.activeSchemeId && byId.has(config.activeSchemeId) ? config.activeSchemeId : "") ||
        merged[0]?.id ||
        "";
      const snapshot = {
        media: {
          ...(merged.length
            ? { speechGeneration: { ...(defaultModelId ? { defaultModelId } : {}), models: merged } }
            : {}),
        },
      };
      return snapshot;
    },
  };

  /**
   * 宿主规定能力源至少要返回一个模型，否则整条供应商会被判成刷新失败。
   * 所以没有方案时干脆不注册，用户加第一个方案时再挂上去。
   *
   * 注册失败的原因以前直接 `throw`，但启动路径没人接，用户只能看到
   * 「多媒体里没有这个供应商」却不知道为什么。现在改成记日志 + 存进
   * 内存，由 `/config` 的 meta 交给设置页显示。
   */
  let sourceRegistered = false;
  let capabilityError = null;
  /**
   * 扩展侧没有方案时，宿主偏好里可能还留着旧方案的 id。
   *
   * App 进程的权限被限制在 installDir / dataDir，读不到
   * `~/.hanako/user/preferences.json`（实测 ERR_ACCESS_DENIED），也没有
   * 公开的偏好读取接口，所以这里只能报告「扩展侧为空」这个事实，由设置页
   * 提示用户重新添加，不伪造方案。
   */
  function hostDefaultHint() {
    const hasSchemes = (config.schemes || []).length > 0;
    if (hasSchemes) return null;
    const missing = [...observedMissingModels];
    return {
      empty: true,
      missingModelIds: missing,
      message: missing.length
        ? `Hana 里还留着旧方案 ${missing.join("、")}，但扩展侧配置已丢失，请重新添加。`
        : "扩展侧没有语音方案；如果 Hana 里还留着旧方案记录，请在这里重新添加。",
    };
  }
  async function syncCapabilitySource() {
    const hasModels = (config.schemes || []).some(
      (scheme) => scheme.enabled && schemeService(scheme),
    );
    if (hasModels && !sourceRegistered) {
      try {
        const result = await sdk.media.registerCapabilitySource(PROVIDER_ID, capabilitySource);
        sourceRegistered = true;
        capabilityError = null;
        await sdk.logger.info(`能力源已注册：${PROVIDER_ID} ${JSON.stringify(result || {})}`);
      } catch (error) {
        sourceRegistered = false;
        capabilityError = String(error?.message || error || "未知错误");
        await sdk.logger.error(`能力源注册失败：${PROVIDER_ID}：${capabilityError}`);
      }
      return;
    }
    if (!hasModels && sourceRegistered) {
      try {
        await sdk.media.unregisterCapabilitySource(PROVIDER_ID);
        sourceRegistered = false;
      } catch (error) {
        capabilityError = String(error?.message || error || "未知错误");
        await sdk.logger.warn(`能力源注销失败：${PROVIDER_ID}：${capabilityError}`);
      }
    }
  }

  /**
   * 方案变化时必须让宿主重新取一次模型，否则多媒体里还是旧的音色/
   * 默认参数。registerCapabilitySource 不是“可重复刷新”的，先注销再挂。
   */
  async function refreshCapabilitySource() {
    if (sourceRegistered) {
      try {
        await sdk.media.unregisterCapabilitySource(PROVIDER_ID);
      } catch {
        /* 宿主可能已经自行移除 */
      }
      sourceRegistered = false;
    }
    await syncCapabilitySource();
  }

  await syncCapabilitySource();

  /* ── 朗读按钮：AI 回复下方的小喇叭 ── */

  await sdk.tools.register({
    name: "read_message",
    description: "朗读一条 AI 回复。用于消息下方的朗读按钮，不需要模型主动调用。",
    parameters: {
      type: "object",
      properties: {
        scheme: { type: "string", description: "指定语音方案 id；省略时用当前默认方案。" },
        voice: { type: "string", description: "临时指定音色。" },
      },
      additionalProperties: false,
    },
    sessionPermission: { readOnly: true },
    execute: async (args, context = {}) => {
      const raw = String(
        context?.messageText ||
        args?.context?.messageText ||
        "",
      ).trim();
      if (!raw) throw new Error("这条消息没有可朗读的文字。");

      const scheme = requireScheme(args?.scheme);
      const plan = planSpeech(raw, {
        selectionMode: config.selectionMode,
        strategy: config.speech?.strategy,
        emotion: config.speech?.emotion,
        persona: config.speech?.persona,
        quirkMode: config.speech?.persona?.quirk || "off",
        context: {
          sessionTitle: context?.sessionTitle || context?.title || args?.context?.sessionTitle || "",
          sessionPath: context?.sessionPath || args?.context?.sessionPath || "",
        },
        maxChunkChars: Math.min(100, chunkLimitFor(scheme, config)),
        hardMaxChars: chunkLimitFor(scheme, config),
      });
      const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
      if (!chunks.length) throw new Error("没有可朗读的句子。");

      const result = await speakChunks(scheme, chunks, { voice: args?.voice });
      if (result.bytes.length > AUDIO_LIMIT_BYTES) {
        throw new Error("这段回复太长，合成结果超过 8MB。请缩短内容或调大单段字数后重试。");
      }
      rememberManualRead(context?.sessionPath || args?.context?.sessionPath || "", raw);
      // 手动按钮交给 Hana 自己的音频播放器；自动朗读才走 App 本地播放。
      const played = false;
      return textResult(
        `${result.warning ? `${result.warning}\n` : ""}${
          result.label ? `已用「${result.label}」开始朗读。` : "已开始朗读。"
        }`,
        {
          audio: { mimeType: result.mime, dataBase64: Buffer.from(result.bytes).toString("base64") },
        },
      );
    },
  });

  /* ── 让 Agent 也能主动朗读一段文字 ── */

  await sdk.tools.register({
    name: "speak_text",
    description: "把一段文字用语音合成读出来，返回可播放的音频。适合用户要求「读给我听」时使用。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要朗读的文字。" },
        scheme: { type: "string", description: "语音方案 id，省略时用当前默认方案。" },
        voice: { type: "string", description: "音色 id。" },
        speed: { type: "number", description: "语速，1 为原速。" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    sessionPermission: { readOnly: true },
    execute: async (args) => {
      const scheme = requireScheme(args?.scheme);
      const raw = String(args?.text || "").trim();
      if (!raw) throw new Error("要朗读的文字是空的。");
      const plan = planSpeech(raw, {
        selectionMode: "fullText",
        strategy: config.speech?.strategy,
        emotion: config.speech?.emotion,
        persona: config.speech?.persona,
        quirkMode: config.speech?.persona?.quirk || "off",
        maxChunkChars: Math.min(100, chunkLimitFor(scheme, config)),
        hardMaxChars: chunkLimitFor(scheme, config),
      });
      const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
      if (!chunks.length) throw new Error("没有可朗读的句子。");
      const result = await speakChunks(scheme, chunks, {
        voice: args?.voice,
        speed: args?.speed,
      });
      if (result.bytes.length > AUDIO_LIMIT_BYTES) throw new Error("合成结果超过 8MB，请缩短文字。");
      const played = false;
      return textResult(
        `${result.warning ? `${result.warning}\n` : ""}已用「${result.label}」开始朗读。`,
        {
          audio: { mimeType: result.mime, dataBase64: Buffer.from(result.bytes).toString("base64") },
        },
      );
    },
  });

  await sdk.tools.register({
    name: "toggle_auto_speak",
    description: "切换 AI 回复自动朗读开关。",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "指定开关状态；省略时切换当前状态。" },
      },
      additionalProperties: false,
    },
    sessionPermission: { readOnly: true },
    execute: async (args = {}) => {
      const current = await reloadConfig();
      const enabled = typeof args.enabled === "boolean" ? args.enabled : current.autoSpeak === false;
      const next = await writeConfig(sdk, { ...current, autoSpeak: enabled });
      config = next;
      return textResult(enabled ? "自动朗读已开启。" : "自动朗读已关闭。");
    },
  });

  /**
   * 自动朗读只认「这一轮真正结束后的最后一条 assistant 正文」。
   * 不监听 DOM、不注入宿主脚本；读取会话历史由 Hana 的 sessions 能力完成。
   */
  await sdk.hooks.on("agent/settled", async ({ session }) => {
    try {
      const current = await readConfig(sdk);
      if (current.autoSpeak === false) return;
      const sessionPath = String(session?.sessionPath || "").trim();
      if (!sessionPath) return;
      // 让宿主先把最终 assistant 消息落盘，避免读到工具调用前的中间态。
      await new Promise((resolve) => setTimeout(resolve, 350));
      const history = await sdk.sessions.history({
        sessionPath,
        scope: "all",
        limit: 16,
      });
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      const last = [...messages]
        .reverse()
        .find((item) => item?.role === "assistant" && String(item?.content || "").trim());
      if (!last) return;
      const text = String(last.content || "").trim();
      const entryId = String(last.entryId || "").trim();
      if (entryId && lastAutoEntry.get(sessionPath) === entryId) return;
      if (lastManualText.get(sessionPath) === text) {
        if (entryId) lastAutoEntry.set(sessionPath, entryId);
        return;
      }
      lastAutoEntry.set(sessionPath, entryId || `text-${Date.now()}`);
      const previous = autoReadController;
      if (previous) previous.abort();
      void readAssistantInBackground(text, sessionPath);
    } catch (error) {
      await sdk.logger.warn(
        `自动朗读检查失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  /* ── 设置页与状态接口 ── */

  await sdk.routes.register((app) => {
    app.get("/config", async (c) => {
      const current = await reloadConfig();
      return c.json({
        ok: true,
        config: toPublicConfig(current),
        meta: {
          protocols: TTS_SERVICES.map((service) => ({
            id: service.id,
            label: service.label,
            hint: service.hint,
            protocolId: service.protocolId,
            hostProviderId: service.hostProviderId || "",
            defaultBaseUrl: service.defaultBaseUrl,
            defaultModel: service.defaultModel,
            defaultVoice: service.defaultVoice || "",
            models: service.models || [],
            voices: service.voices || [],
            formats: service.formats || [],
            speed: service.speed || [0.25, 4],
            supportsSpeed: service.supportsSpeed === true,
            supportsInstruction: ["vr-openai", "vr-openai-realtime", "vr-mimo", "vr-step"].includes(service.id),
            supportsEmotion: service.id === "vr-minimax",
            fields: service.fields || [],
          })),
          cache: cacheStats(CACHE_DIR),
          patches: patchStatusAll(),
          capability: {
            providerId: PROVIDER_ID,
            registered: sourceRegistered,
            error: capabilityError,
            /*
             * 宿主还记着「默认 TTS 属于 voice-reader」，但扩展自己的 storage
             * 可能是空的（拆分 ASR 时丢过一次）。设置页据此提示用户重新添加，
             * 而不是静默显示「还没有方案」。
             */
            hostDefaultModel: hostDefaultHint(),
          },
          host: {
            providerId: PROVIDER_ID,
            platform: process.platform,
            appVersion: APP_VERSION,
          },
        },
      });
    });

    app.put("/config", async (c) => {
      let body;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "请求不是有效的 JSON。" }, 400);
      }
      const payload = body?.config && typeof body.config === "object" ? body.config : body;
      const next = await writeConfig(sdk, payload || {});
      config = next;
      configureCachePolicy(cachePolicy(config));
      await refreshCapabilitySource();
      return c.json({ ok: true, config: toPublicConfig(next) });
    });

    app.post("/test", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      try {
        const scheme = requireScheme(body?.scheme);
        const raw = String(body?.text || "你好，这是一段语音朗读测试。").slice(0, 4000);
        const limit = chunkLimitFor(scheme, config);
        const plan = planSpeech(raw, {
          selectionMode: "fullText",
          strategy: config.speech?.strategy,
          emotion: config.speech?.emotion,
          persona: config.speech?.persona,
          quirkMode: config.speech?.persona?.quirk || "off",
          context: { sessionTitle: "试听" },
          maxChunkChars: Math.min(100, limit),
          hardMaxChars: limit,
        });
        const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
        if (!chunks.length) throw new Error("没有可朗读的句子。");
        const result = await speakChunks(scheme, chunks, {
          voice: body?.voice,
          speed: body?.speed,
          format: body?.format,
        });
        return c.json({
          ok: true,
          scheme: scheme.id,
          label: result.label,
          mime: result.mime,
          bytes: result.bytes.length,
          chunks: chunks.length,
          truncated: result.truncated === true,
          warning: result.warning || "",
          warnings: plan.warnings || [],
          audio: Buffer.from(result.bytes).toString("base64"),
        });
      } catch (error) {
        // 试听失败时把真实原因带回去，否则前端只能看到 500。
        await sdk.logger.warn(`试听失败：${error instanceof Error ? error.message : String(error)}`);
        return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 200);
      }
    });

    /**
     * 长文分段计划。第一段短、后续段适中，渲染层拿到后可以边播边预取。
     */
    app.post("/plan-speech", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      try {
        const scheme = requireScheme(body?.scheme);
        const raw = String(body?.text || "").trim();
        const restMax = Math.max(24, Math.min(100, chunkLimitFor(scheme, config)));
        const plan = planSpeech(raw, {
          selectionMode: config.selectionMode,
          strategy: config.speech?.strategy,
          emotion: config.speech?.emotion,
          persona: config.speech?.persona,
          quirkMode: config.speech?.persona?.quirk || "off",
          context: {
            sessionTitle: body?.sessionTitle || "",
            sessionPath: body?.sessionPath || "",
            surface: body?.surface || "",
            mode: body?.mode || "",
          },
          firstMaxChars: 30,
          maxChunkChars: restMax,
          hardMaxChars: restMax,
        });
        if (!plan?.ok || !plan.chunks?.length) {
          return c.json({ ok: false, error: plan?.error || "没有可朗读的正文。" }, 200);
        }
        return c.json({
          ok: true,
          scheme: scheme.id,
          label: scheme.name,
          scene: plan.scene,
          chunks: plan.chunks,
          totalChars: plan.text.length,
          stats: plan.stats,
          warnings: plan.warnings || [],
        });
      } catch (error) {
        return c.json(
          { ok: false, error: error instanceof Error ? error.message : String(error) },
          200,
        );
      }
    });

    /** 合成单个短段；渲染层按顺序播放并预取后面的段。 */
    app.post("/speak-chunk", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      try {
        const source = body?.chunk && typeof body.chunk === "object" ? body.chunk : body;
        const text = String(source?.text || "").trim();
        if (!text) return c.json({ ok: false, error: "这一段是空的。" }, 200);
        const scheme = requireScheme(body?.scheme);
        const result = await speakOne(scheme, {
          text: text.slice(0, 1000),
          instruction: source?.instruction,
          emotion: source?.emotion,
          intensity: source?.intensity,
          speedScale: source?.speedScale,
          pauseAfterMs: source?.pauseAfterMs,
        }, {
          voice: body?.voice,
          speed: body?.speed,
          format: body?.format,
        });
        ensureAudioBytes(result, text.slice(0, 16));
        return c.json({
          ok: true,
          scheme: scheme.id,
          label: scheme.name,
          mime: result.mime,
          bytes: result.bytes.length,
          audio: Buffer.from(result.bytes).toString("base64"),
        });
      } catch (error) {
        return c.json(
          { ok: false, error: error instanceof Error ? error.message : String(error) },
          200,
        );
      }
    });

    /**
     * 渲染层直接朗读一段正文。
     *
     * 宿主的消息按钮在旧会话里可能拿不到 sourceEntryId，于是它自己直接
     * 放弃请求（不是合成失败）。这条路由让扩展从 DOM 取正文后直接合成，
     * 不再依赖宿主的 messageId；也不受 ui-action 30 秒超时限制。
     */
    app.post("/speak-text", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      try {
        const raw = String(body?.text || "").trim();
        if (!raw) return c.json({ ok: false, error: "没有可朗读的正文。" }, 200);
        const scheme = requireScheme(body?.scheme);
        const plan = planSpeech(raw, {
          selectionMode: config.selectionMode,
          strategy: config.speech?.strategy,
          emotion: config.speech?.emotion,
          persona: config.speech?.persona,
          quirkMode: config.speech?.persona?.quirk || "off",
          context: {
            sessionTitle: body?.sessionTitle || "",
            sessionPath: body?.sessionPath || "",
          },
          maxChunkChars: Math.min(100, chunkLimitFor(scheme, config)),
          hardMaxChars: chunkLimitFor(scheme, config),
        });
        const chunks = (plan.chunks || []).filter((chunk) => chunk.text);
        if (!chunks.length) return c.json({ ok: false, error: "没有可朗读的句子。" }, 200);
        const result = await speakChunks(scheme, chunks, {
          voice: body?.voice,
          speed: body?.speed,
        }, { deadlineMs: 90000 });
        if (result.bytes.length > AUDIO_LIMIT_BYTES) {
          return c.json({ ok: false, error: "这段回复太长，合成结果超过 8MB。" }, 200);
        }
        return c.json({
          ok: true,
          scheme: scheme.id,
          label: result.label,
          mime: result.mime,
          bytes: result.bytes.length,
          chunks: chunks.length,
          truncated: result.truncated === true,
          warning: result.warning || "",
          warnings: plan.warnings || [],
          audio: Buffer.from(result.bytes).toString("base64"),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await sdk.logger.warn(`直接朗读失败：${message}`);
        return c.json({ ok: false, error: message }, 200);
      }
    });

    /** 读取宿主里某个供应商已经保存的凭据，用于「复用现有供应商密钥」。 */
    app.post("/credential", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const providerId = String(body?.providerId || "").trim();
      if (!providerId) return c.json({ error: "需要 providerId。" }, 400);
      try {
        const credentials = await sdk.bus.request("provider:credentials", { providerId });
        return c.json({
          ok: true,
          apiKey: typeof credentials?.apiKey === "string" ? credentials.apiKey : "",
          baseUrl: typeof credentials?.baseUrl === "string" ? credentials.baseUrl : "",
          error: credentials?.error || null,
        });
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    });

    /**
     * 向服务商要一次模型清单，让用户在「模型」里直接挑，
     * 不用背模型 ID。拿不到就返回空列表，不阻断保存。
     */
    app.post("/models", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const current = await reloadConfig();
      const saved = findScheme(current, String(body?.schemeId || ""));
      const hostProviderId = String(
        body?.hostProviderId || saved?.hostProviderId || SERVICE_BY_ID.get(String(body?.serviceId || saved?.serviceId || ""))?.hostProviderId || "",
      ).trim();
      if (hostProviderId) {
        const providers = await hostSpeechProviders();
        const host = providers[hostProviderId];
        return c.json({
          models: (Array.isArray(host?.models) ? host.models : [])
            .map((item) => String(item?.id || "").trim())
            .filter(Boolean),
          source: "host",
          providerId: hostProviderId,
          ...(host ? {} : { error: "Hana 里没有找到这个内置供应商。" }),
        });
      }
      const baseUrl = String(body?.baseUrl || saved?.baseUrl || "").trim().replace(/\/+$/, "");
      const apiKey = String(body?.apiKey || saved?.apiKey || "").trim();
      if (!baseUrl) return c.json({ models: [] });
      const serviceId = String(body?.serviceId || saved?.serviceId || "").trim();
      let listingError = "";
      if (serviceId) {
        const listed = await listModels(
          serviceId,
          { baseUrl, apiKey },
          (url, init) => sdk.network.fetch(url, init),
        );
        if (listed.models?.length) {
          return c.json({
            models: listed.models,
            source: listed.source,
            ...(listed.error ? { error: listed.error } : {}),
          });
        }
        listingError = listed.error || "";
      }
      try {
        const response = await sdk.network.fetch(`${baseUrl}/models`, {
          method: "GET",
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        });
        if (!response.ok) {
          return c.json({
            models: [],
            error: listingError || `HTTP ${response.status}`,
          });
        }
        const payload = await response.json();
        const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
        const models = list
          .map((item) => (typeof item === "string" ? item : item?.id || item?.model || ""))
          .filter((id) => typeof id === "string" && id.trim())
          .slice(0, 500);
        return c.json({
          models,
          ...(listingError && !models.length ? { error: listingError } : {}),
        });
      } catch (error) {
        return c.json({
          models: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    /** 能列音色的服务商直接问一次，前端拿来做下拉候选。 */
    app.post("/voices", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const serviceId = String(body?.serviceId || "").trim();
      if (!serviceId) return c.json({ voices: [], supported: false, error: "缺少协议 id。" });

      const current = await reloadConfig();
      const saved = findScheme(current, String(body?.schemeId || ""));
      const hostProviderId = String(
        body?.hostProviderId || saved?.hostProviderId || SERVICE_BY_ID.get(serviceId)?.hostProviderId || "",
      ).trim();
      if (hostProviderId) {
        const providers = await hostSpeechProviders();
        const provider = providers[hostProviderId];
        const models = Array.isArray(provider?.models) ? provider.models : [];
        const model =
          models.find((item) => item?.id === String(body?.model || saved?.model || "")) ||
          models[0];
        const voices = (Array.isArray(model?.voices) ? model.voices : [])
          .filter((item) => item?.id)
          .map((item) => ({
            id: String(item.id),
            displayName: String(item.displayName || item.name || item.id),
            ...(item.language ? { language: String(item.language) } : {}),
            source: "host",
          }));
        if (voices.length) {
          return c.json({ voices, supported: true, source: "host", providerId: hostProviderId });
        }
        return c.json({
          voices: [],
          supported: true,
          source: "host",
          providerId: hostProviderId,
          error: "Hana 内置供应商没有返回音色，请手动填写音色 ID。",
        });
      }
      const voiceConfig = {
        baseUrl: String(body?.baseUrl || saved?.baseUrl || "").trim(),
        apiKey: String(body?.apiKey || saved?.apiKey || "").trim(),
      };

      // 老式 lister（例如 ElevenLabs 的旧实现）优先；失败后回退到统一清单。
      const lister = VOICE_LISTING[serviceId];
      if (lister) {
        try {
          const voices = await lister(voiceConfig, (url, init) => sdk.network.fetch(url, init));
          if (voices.length) return c.json({ voices, supported: true, source: "api" });
        } catch (error) {
          await sdk.logger.warn(
            `音色清单（${serviceId}）请求失败，改用内置清单：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      const result = await listVoices(serviceId, voiceConfig, (url, init) => sdk.network.fetch(url, init));
      return c.json({
        voices: result.voices,
        supported: true,
        source: result.source,
        ...(result.error ? { error: result.error } : {}),
      });
    });

    app.get("/status", async (c) => {
      const current = await reloadConfig();
      return c.json({
        providerId: PROVIDER_ID,
        iconPatch: readPatchState(),
        autoSpeak: current.autoSpeak !== false,
        stopOnSessionSwitch: current.stopOnSessionSwitch !== false,
        activeSchemeId: current.activeSchemeId,
        schemes: (current.schemes || []).map((scheme) => ({
          id: scheme.id,
          name: scheme.name,
          serviceId: scheme.serviceId,
          enabled: scheme.enabled,
          hasKey: Boolean(scheme.apiKey),
          adapter: hasImplementation(schemeService(scheme)?.protocolId || ""),
        })),
      });
    });

    app.get("/cache-stats", async (c) => {
      const current = await reloadConfig();
      return c.json({ ok: true, stats: cacheStats(CACHE_DIR), policy: cachePolicy(current) });
    });

    app.post("/cache-prune", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const current = await reloadConfig();
      const maxMB = Number(body?.maxMB ?? current.cache?.maxMB) || 200;
      const maxAgeDays = Number(body?.maxAgeDays ?? current.cache?.maxAgeDays) || 7;
      const result = pruneDiskCache(CACHE_DIR, {
        maxBytes: maxMB * 1024 * 1024,
        maxAgeMs: maxAgeDays * 24 * 60 * 60 * 1000,
        maxEntries: current.cache?.maxEntries || 2000,
      });
      return c.json({ ok: true, ...result, stats: cacheStats(CACHE_DIR) });
    });

    app.post("/cache-clear", async (c) => {
      clearMemoryCache();
      const result = clearDiskCache(CACHE_DIR);
      return c.json({ ok: true, ...result, stats: cacheStats(CACHE_DIR) });
    });

    function syncStateOf(current) {
      return {
        ok: true,
        globalSpeed: current.speed,
        activeSchemeId: current.activeSchemeId,
        stopOnSessionSwitch: current.stopOnSessionSwitch !== false,
        schemes: (current.schemes || []).map((scheme) => ({
          id: scheme.id,
          name: scheme.name,
          serviceId: scheme.serviceId,
          enabled: scheme.enabled,
          voice: scheme.voice || "",
          speed:
            scheme.speed === undefined || scheme.speed === null || scheme.speed === ""
              ? null
              : Number(scheme.speed),
          followGlobal:
            scheme.speed === undefined || scheme.speed === null || scheme.speed === "",
          format: scheme.format || "",
        })),
      };
    }

    /** 只给同步桥读的安全状态：不含任何密钥。 */
    app.get("/sync-state", async (c) => {
      const current = await reloadConfig();
      return c.json(syncStateOf(current));
    });

    /**
     * 同步桥从 Hana「多媒体」拉回参数时写这里。
     * 语音方案仍是核心；只更新明确给出的字段，不动密钥和其它设置。
     */
    app.post("/sync-host", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const current = await reloadConfig();
      const next = JSON.parse(JSON.stringify(current));
      let changed = false;
      const globalSpeed = Number(body?.globalSpeed);
      if (Number.isFinite(globalSpeed) && globalSpeed > 0 && globalSpeed !== next.speed) {
        next.speed = globalSpeed;
        changed = true;
      }
      if (Array.isArray(body?.schemes)) {
        for (const update of body.schemes) {
          const scheme = (next.schemes || []).find((item) => item.id === update?.id);
          if (!scheme) continue;
          if (update.followGlobal === true && scheme.speed !== undefined) {
            scheme.speed = "";
            changed = true;
          }
          if (typeof update.voice === "string" && update.voice.trim() && update.voice !== scheme.voice) {
            scheme.voice = update.voice.trim();
            changed = true;
          }
          if (typeof update.format === "string" && update.format.trim() && update.format !== scheme.format) {
            scheme.format = update.format.trim();
            changed = true;
          }
          const speed = Number(update.speed);
          if (Number.isFinite(speed) && speed > 0 && update.followGlobal !== true) {
            if (update.applyToGlobal === true) {
              if (speed !== next.speed) {
                next.speed = speed;
                changed = true;
              }
            } else if (speed !== scheme.speed) {
              scheme.speed = speed;
              changed = true;
            }
          }
        }
      }
      if (
        typeof body?.activeSchemeId === "string" &&
        body.activeSchemeId &&
        body.activeSchemeId !== next.activeSchemeId &&
        (next.schemes || []).some((scheme) => scheme.id === body.activeSchemeId)
      ) {
        next.activeSchemeId = body.activeSchemeId;
        changed = true;
      }
      if (!changed) return c.json(syncStateOf(current));

      try {
        config = await writeConfig(sdk, next);
      } catch (error) {
        return c.json(
          { ok: false, error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
      await refreshCapabilitySource();
      return c.json(syncStateOf(config));
    });

    /** 诊断：宿主多媒体里实际保存的语音模型参数（用于和扩展配置对齐）。 */
    app.get("/host-models", async (c) => {
      const type = String(c.req.query("type") || "speech_generation");
      const modelId = String(c.req.query("modelId") || config.activeSchemeId || "");
      const out = { type, modelId };
      try {
        out.models = await sdk.bus.request("provider:models-by-type", {
          type,
          providerId: PROVIDER_ID,
        });
      } catch (error) {
        out.modelsError = error instanceof Error ? error.message : String(error);
      }
      if (modelId) {
        try {
          out.resolved = await sdk.bus.request("provider:resolve-media-model", {
            providerId: PROVIDER_ID,
            modelId,
            capability: type,
          });
        } catch (error) {
          out.resolveError = error instanceof Error ? error.message : String(error);
        }
      }
      return c.json(out);
    });

    /**
     * 渲染层把「播放到底有没有真的开始」回报到这里。
     * 宿主的播放实现把 play() 的拒绝整个吞掉，没有这条日志就无法区分
     * 「没合成」「合成了但浏览器拒绝播放」和「播了但没声音」。
     */
    app.post("/diag", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const line = JSON.stringify({
        at: body?.at || new Date().toISOString(),
        event: String(body?.event || "").slice(0, 64),
        detail: body?.detail && typeof body.detail === "object"
          ? JSON.stringify(body.detail).slice(0, 4000)
          : body?.detail ?? null,
      });
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        try {
          const stat = fs.statSync(DIAG_LOG_PATH);
          if (stat.size > 1024 * 1024) {
            const rotated = `${DIAG_LOG_PATH}.1`;
            try {
              fs.rmSync(`${DIAG_LOG_PATH}.3`, { force: true });
              fs.renameSync(`${DIAG_LOG_PATH}.2`, `${DIAG_LOG_PATH}.3`);
              fs.renameSync(`${DIAG_LOG_PATH}.1`, `${DIAG_LOG_PATH}.2`);
              fs.renameSync(DIAG_LOG_PATH, rotated);
            } catch {
              fs.truncateSync(DIAG_LOG_PATH, 0);
            }
          }
        } catch {
          /* 文件还不存在 */
        }
        fs.appendFileSync(DIAG_LOG_PATH, `${line}\n`, "utf8");
      } catch {
        /* 日志写不进去不影响播放 */
      }
      return c.json({ ok: true });
    });

    app.get("/diag", async (c) => {
      let text = "";
      try {
        text = fs.readFileSync(DIAG_LOG_PATH, "utf8");
      } catch {
        text = "";
      }
      const lines = text.trim().split("\n").filter(Boolean).slice(-80);
      return c.json({ lines });
    });

    app.get("/patch-status", async (c) => c.json(patchStatusAll()));

    app.post("/patch-apply", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const kind = String(body?.kind || "").trim();
      if (!PATCH_KINDS.has(kind)) {
        return c.json({ error: "kind 仅支持 icon、csp、autoplay。" }, 400);
      }
      const result = await runPatchOperation("apply", kind);
      const payload = patchResponse(kind, result);
      if (!payload.ok) {
        const error = patchFailureMessage(kind, result, payload.status);
        await sdk.logger.warn(`安装${kind}补丁失败：${clipText(error, 800)}`);
        return c.json({ ...payload, error }, 500);
      }
      return c.json(payload);
    });

    app.post("/patch-restore", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const kind = String(body?.kind || "").trim();
      if (!PATCH_KINDS.has(kind)) {
        return c.json({ error: "kind 仅支持 icon、csp、autoplay。" }, 400);
      }
      const result = await runPatchOperation("restore", kind);
      const payload = patchResponse(kind, result);
      if (!payload.ok) {
        const error = patchFailureMessage(kind, result, payload.status);
        await sdk.logger.warn(`还原${kind}补丁失败：${clipText(error, 800)}`);
        return c.json({ ...payload, error }, 500);
      }
      return c.json(payload);
    });

    const applyIconRoute = async (c) => {
      const result = await applyIconPatch();
      return c.json(result, result.ok ? 200 : 500);
    };
    const restoreIconRoute = async (c) => {
      const result = await restoreIconPatch();
      return c.json(result, result.ok ? 200 : 500);
    };
    app.post("/icon/apply", applyIconRoute);
    app.post("/icon-apply", applyIconRoute);

    /** 顶栏喇叭开关：只改 autoSpeak 一个字段，不把整份配置（含密钥）交给渲染层。 */
    app.post("/auto-speak", async (c) => {
      let body = {};
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      const enabled = typeof body?.value === "boolean"
        ? body.value
        : body?.enabled === true;
      const current = await reloadConfig();
      const next = await writeConfig(sdk, { ...current, autoSpeak: enabled });
      config = next;
      return c.json({ autoSpeak: next.autoSpeak !== false });
    });

    app.post("/stop", async (c) => {
      stopPlayback();
      return c.json({ ok: true });
    });

    app.post("/icon/restore", restoreIconRoute);
    app.post("/icon-restore", restoreIconRoute);
  });

  await sdk.logger.info(
    `voice-reader 已加载：${config.schemes.length} 个语音方案`,
  );
});

