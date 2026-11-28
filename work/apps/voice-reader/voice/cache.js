/**
 * 合成结果缓存（可治理版）。
 *
 * 为什么值得做：宿主给消息按钮 30 秒硬时限，超时后工具本身仍在跑，
 * 只是客户端拿不到结果。第一次点击超时的那次合成如果落了盘，
 * 用户第二次点就是秒出。
 *
 * 两层结构：
 *   - 内存层存 Promise，天然做「在途去重」：同一段文字连点两次只发一个请求；
 *   - 磁盘层跨进程复用，进程重启后仍能命中。
 *
 * 缓存键必须包含所有会影响音频字节的参数，否则换了音色/语速会拿到旧音频。
 * 磁盘只按「普通文件」治理，不跟随符号链接，也不碰缓存根目录本身。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 改分句策略、默认参数或 key 结构时递增，整体失效旧缓存。 */
const CACHE_VERSION = 2;

const MB = 1024 * 1024;
const MAX_FILE_BYTES = 8 * MB;
const MEMORY_MAX_ENTRIES = 128;
const MEMORY_MAX_BYTES = 64 * MB;
const MEMORY_TOUCH_MIN_INTERVAL_MS = 10 * 60 * 1000;

const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  maxBytes: 200 * MB,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxEntries: 2000,
});

let policy = { ...DEFAULT_POLICY };
/** key -> { bytes, mime, format }；只存已完成结果，在途请求放 inFlight。 */
const memory = new Map();
/** key -> Promise；同一段文字并发请求只发一次，完成或失败后删除。 */
const inFlight = new Map();
/** 内存层当前字节数。 */
let memoryBytes = 0;
let tempCounter = 0;

const metrics = {
  hits: 0,
  misses: 0,
  memoryHits: 0,
  diskHits: 0,
  coalesced: 0,
};

/* ------------------------------------------------------------------ */
/* 策略                                                                */
/* ------------------------------------------------------------------ */

function normalizeNumber(value, fallback) {
  if (value === undefined) return fallback;
  if (value === Infinity) return Infinity;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
}

function normalizeCount(value, fallback) {
  const number = normalizeNumber(value, fallback);
  return number === Infinity ? Infinity : Math.floor(number);
}

function mergePolicy(base, partial) {
  const next = { ...base };
  if (!partial || typeof partial !== "object") return next;
  if (partial.enabled !== undefined) next.enabled = Boolean(partial.enabled);
  if (partial.maxBytes !== undefined) {
    next.maxBytes = normalizeNumber(partial.maxBytes, base.maxBytes);
  }
  if (partial.maxAgeMs !== undefined) {
    next.maxAgeMs = normalizeNumber(partial.maxAgeMs, base.maxAgeMs);
  }
  if (partial.maxEntries !== undefined) {
    next.maxEntries = normalizeCount(partial.maxEntries, base.maxEntries);
  }
  return next;
}

/** 设置默认策略；缺省字段保留原值。 */
export function configureCachePolicy(nextPolicy) {
  policy = mergePolicy(policy, nextPolicy);
  return { ...policy };
}

function resolvePolicy(partial) {
  return mergePolicy(policy, partial);
}

/* ------------------------------------------------------------------ */
/* Key                                                                 */
/* ------------------------------------------------------------------ */

function textOf(value) {
  return value === undefined || value === null ? "" : String(value);
}

/** 只保留 SHA-256 前 16 位，不把明文写进 key。 */
function fingerprint(value) {
  const text = textOf(value);
  if (!text) return "";
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function canonicalJson(record) {
  return `{${Object.keys(record)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${JSON.stringify(record[name])}`)
    .join(",")}}`;
}

/**
 * 生成稳定的缓存键。
 *
 * 所有影响音频的字段都进 key；缺字段统一成空串，JSON 按字段名排序，
 * 因此调用方传参顺序不同不会产生不同 key。
 */
export function cacheKeyFor(keyParts = {}) {
  const record = {
    version: String(CACHE_VERSION),
    protocolId: textOf(keyParts.protocolId),
    baseUrl: textOf(keyParts.baseUrl),
    model: textOf(keyParts.model),
    voice: textOf(keyParts.voice),
    speed: textOf(keyParts.speed),
    format: textOf(keyParts.format),
    language: textOf(keyParts.language),
    emotion: textOf(keyParts.emotion),
    pitch: textOf(keyParts.pitch),
    volume: textOf(keyParts.volume),
    languageBoost: textOf(keyParts.languageBoost),
    instruction: textOf(keyParts.instruction),
    outputFormat: textOf(keyParts.outputFormat),
    preprocessVersion: textOf(keyParts.preprocessVersion),
    styleVersion: textOf(keyParts.styleVersion),
    text: textOf(keyParts.text),
    apiKeyHash: fingerprint(keyParts.apiKeyHash),
  };
  return crypto.createHash("sha256").update(canonicalJson(record), "utf8").digest("hex");
}

/**
 * 旧版 key（v1）只包含少数字段。升级后这些条目仍在同一目录布局里，
 * 当调用方没有提供新增字段时按旧 key 再查一次，避免旧缓存变成死文件。
 */
function legacyCacheKeyFor(keyParts = {}) {
  const payload = JSON.stringify({
    v: 1,
    protocolId: keyParts.protocolId || "",
    baseUrl: keyParts.baseUrl || "",
    model: keyParts.model || "",
    voice: keyParts.voice || "",
    speed: keyParts.speed ?? 1,
    format: keyParts.format || "",
    instruction: keyParts.instruction || "",
    text: keyParts.text || "",
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function hasExtendedKeyFields(keyParts = {}) {
  return [
    keyParts.language,
    keyParts.emotion,
    keyParts.outputFormat,
    keyParts.preprocessVersion,
    keyParts.styleVersion,
    keyParts.apiKeyHash,
  ].some((value) => textOf(value) !== "");
}

/* ------------------------------------------------------------------ */
/* 路径与格式                                                          */
/* ------------------------------------------------------------------ */

function extensionOf(format) {
  const value = textOf(format || "mp3").toLowerCase();
  if (value === "wav" || value === "pcm") return "wav";
  if (value === "ogg" || value === "ogg_opus" || value === "opus") return "ogg";
  if (value === "flac") return "flac";
  return "mp3";
}

function mimeOf(format) {
  switch (textOf(format).toLowerCase()) {
    case "wav":
    case "pcm":
      return "audio/wav";
    case "ogg":
    case "ogg_opus":
    case "opus":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    default:
      return "audio/mpeg";
  }
}

function bucketPath(cacheDir, key) {
  return path.join(cacheDir, key.slice(0, 2));
}

function isExpired(mtimeMs, maxAgeMs, now = Date.now()) {
  if (!Number.isFinite(maxAgeMs)) return false;
  return now - mtimeMs > maxAgeMs;
}

function isPlainRegularFile(stat) {
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function byteLengthOf(bytes) {
  if (!bytes) return 0;
  if (typeof bytes.byteLength === "number") return bytes.byteLength;
  if (typeof bytes.length === "number") return bytes.length;
  return 0;
}

function toBuffer(bytes) {
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  return Buffer.from(bytes);
}

/* ------------------------------------------------------------------ */
/* 内存层                                                              */
/* ------------------------------------------------------------------ */

function entryBytes(entry) {
  return entry ? byteLengthOf(entry.bytes) : 0;
}

function removeMemoryEntry(key) {
  const entry = memory.get(key);
  if (!entry) return;
  memoryBytes -= entryBytes(entry);
  memory.delete(key);
}

function trimMemory() {
  while (
    memory.size > 0 &&
    (memory.size > MEMORY_MAX_ENTRIES || memoryBytes > MEMORY_MAX_BYTES)
  ) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    removeMemoryEntry(oldest);
  }
  if (memoryBytes < 0) memoryBytes = 0;
}

/** 内存层：只存已完成结果，插入序当 LRU，写入或命中时挪到队尾。 */
function setMemoryEntry(key, entry) {
  removeMemoryEntry(key);
  memory.set(key, entry);
  memoryBytes += entryBytes(entry);
  trimMemory();
}

function touchMemory(key) {
  const entry = memory.get(key);
  if (!entry) return;
  memory.delete(key);
  memory.set(key, entry);
}

/** 清空内存缓存与在途去重表。 */
export function clearMemoryCache() {
  const size = memory.size + inFlight.size;
  memory.clear();
  inFlight.clear();
  memoryBytes = 0;
  return size;
}

/** 测试与诊断用：当前内存层条目数和字节数。 */
export function memoryCacheStats() {
  return { entries: memory.size, bytes: memoryBytes };
}

/** 命中统计。 */
export function cacheMetrics() {
  const total = metrics.hits + metrics.misses;
  return {
    ...metrics,
    hit: metrics.hits,
    miss: metrics.misses,
    hitRate: total > 0 ? metrics.hits / total : 0,
  };
}

export function resetCacheMetrics() {
  metrics.hits = 0;
  metrics.misses = 0;
  metrics.memoryHits = 0;
  metrics.diskHits = 0;
  metrics.coalesced = 0;
}

/* ------------------------------------------------------------------ */
/* 磁盘层                                                              */
/* ------------------------------------------------------------------ */

/**
 * 读取磁盘缓存。
 *
 * 先找请求扩展名对应的文件；如果没有，再看同目录下 `<hash>.*` 的实际文件。
 * 合成结果格式与请求格式不同时（例如请求 mp3、服务端回 wav），这样可以命中，
 * 不会每次都重新合成。
 */
function diskCandidates(cacheDir, key, requestedFormat, activePolicy) {
  if (!cacheDir || !activePolicy.enabled) return [];
  const bucket = bucketPath(cacheDir, key);
  const bucketStat = lstatOrNull(bucket);
  if (!bucketStat || !bucketStat.isDirectory() || bucketStat.isSymbolicLink()) return [];

  const targetName = `${key}.${extensionOf(requestedFormat)}`;
  const candidates = [];
  let names;
  try {
    names = fs.readdirSync(bucket);
  } catch {
    return [];
  }

  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(`${key}.`)) continue;
    if (name.endsWith(".tmp")) continue;
    const file = path.join(bucket, name);
    const stat = lstatOrNull(file);
    if (!isPlainRegularFile(stat) || stat.size === 0) continue;
    if (isExpired(stat.mtimeMs, activePolicy.maxAgeMs, now)) continue;
    candidates.push({
      name,
      file,
      mtimeMs: stat.mtimeMs,
      exact: name === targetName,
    });
  }

  if (!candidates.length) return [];
  candidates.sort((left, right) => {
    if (left.exact !== right.exact) return left.exact ? -1 : 1;
    return right.mtimeMs - left.mtimeMs;
  });
  return candidates;
}

function readDisk(cacheDir, key, requestedFormat, activePolicy) {
  const candidates = diskCandidates(cacheDir, key, requestedFormat, activePolicy);
  if (!candidates.length) return null;

  const chosen = candidates[0];
  try {
    const bytes = new Uint8Array(fs.readFileSync(chosen.file));
    if (!bytes.length) return null;
    const ext = path.extname(chosen.name).slice(1).toLowerCase() || extensionOf(requestedFormat);
    // 命中即视为使用一次：mtime 充当 lastUsedAt，供 LRU 清理排序。
    const touchedAt = Date.now() / 1000;
    try {
      fs.utimesSync(chosen.file, touchedAt, touchedAt);
    } catch {
      /* 更新时间失败不影响本次命中 */
    }
    return { bytes, mime: mimeOf(ext), format: ext };
  } catch {
    return null;
  }
}

/**
 * 内存命中时节流刷新磁盘 mtime。
 *
 * 热条目如果长期只命中内存，磁盘文件 mtime 会一直不变，每日清理可能
 * 把它当成 7 天未使用删掉。这里最多每 10 分钟写一次 mtime；读一次
 * stat 比每次扫描整个 bucket 便宜，先看目标扩展名文件，找不到再回退扫描。
 */
function touchDiskOnMemoryHit(cacheDir, key, requestedFormat, activePolicy) {
  if (!cacheDir || !activePolicy.enabled) return;
  const bucket = bucketPath(cacheDir, key);
  const bucketStat = lstatOrNull(bucket);
  if (!bucketStat || !bucketStat.isDirectory() || bucketStat.isSymbolicLink()) return;

  const exact = path.join(bucket, `${key}.${extensionOf(requestedFormat)}`);
  let stat = lstatOrNull(exact);
  let file = exact;
  if (!isPlainRegularFile(stat)) {
    const candidates = diskCandidates(cacheDir, key, requestedFormat, activePolicy);
    if (!candidates.length) return;
    file = candidates[0].file;
    stat = lstatOrNull(file);
    if (!isPlainRegularFile(stat)) return;
  }
  if (stat.size === 0) return;
  if (isExpired(stat.mtimeMs, activePolicy.maxAgeMs, Date.now())) return;
  if (Date.now() - stat.mtimeMs < MEMORY_TOUCH_MIN_INTERVAL_MS) return;
  const touchedAt = Date.now() / 1000;
  try {
    fs.utimesSync(file, touchedAt, touchedAt);
  } catch {
    /* ignore */
  }
}

/** 写入用「临时文件 + rename」，避免半截文件被当成命中。 */
function writeDisk(cacheDir, key, format, bytes, activePolicy) {
  if (!cacheDir || !activePolicy.enabled) return "";
  const length = byteLengthOf(bytes);
  if (length === 0 || length > MAX_FILE_BYTES) return "";

  const bucket = bucketPath(cacheDir, key);
  const bucketStat = lstatOrNull(bucket);
  if (bucketStat && (!bucketStat.isDirectory() || bucketStat.isSymbolicLink())) return "";

  try {
    fs.mkdirSync(bucket, { recursive: true });
  } catch {
    return "";
  }

  const target = path.join(bucket, `${key}.${extensionOf(format)}`);
  const temp = `${target}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
  tempCounter += 1;

  try {
    fs.writeFileSync(temp, toBuffer(bytes));
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      // Windows 上目标已存在时 rename 可能失败，先删旧文件再重试一次。
      if (error && (error.code === "EEXIST" || error.code === "EPERM" || error.code === "ENOTEMPTY")) {
        try {
          fs.rmSync(target, { force: true });
        } catch {
          /* ignore */
        }
        fs.renameSync(temp, target);
      } else {
        throw error;
      }
    }
    return target;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* ignore */
    }
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* 对外合成入口                                                        */
/* ------------------------------------------------------------------ */

/**
 * 包一层缓存合成。
 *
 * @param {{ cacheDir?: string, policy?: object }} deps
 * @param {object} keyParts
 * @param {() => Promise<{bytes: Uint8Array, mime: string, format: string}>} synthesize
 * @returns {Promise<{bytes: Uint8Array, mime: string, format: string}>}
 */
export async function cachedSynthesize(deps, keyParts, synthesize) {
  const cacheDir = deps?.cacheDir || "";
  const activePolicy = resolvePolicy(deps?.policy);
  const key = cacheKeyFor(keyParts);

  /*
   * 命中顺序：已完成内存 → 在途去重 → 磁盘。
   *
   * 在途请求单独放 inFlight，不占内存 LRU 名额；否则长文并发合成时，
   * 较早的在途条目可能被后面的结果挤掉，同一段又发一次请求。
   * 缓存禁用时仍用 inFlight 做并发去重，但不保留结果。
   */
  if (activePolicy.enabled) {
    const memoryEntry = memory.get(key);
    if (memoryEntry) {
      metrics.hits += 1;
      metrics.memoryHits += 1;
      touchMemory(key);
      touchDiskOnMemoryHit(cacheDir, key, keyParts?.format, activePolicy);
      return memoryEntry;
    }
  }

  const pending = inFlight.get(key);
  if (pending) {
    metrics.coalesced += 1;
    return pending;
  }

  if (activePolicy.enabled) {
    let disk = readDisk(cacheDir, key, keyParts?.format, activePolicy);
    if (!disk && !hasExtendedKeyFields(keyParts)) {
      const legacyKey = legacyCacheKeyFor(keyParts);
      if (legacyKey !== key) disk = readDisk(cacheDir, legacyKey, keyParts?.format, activePolicy);
    }
    if (disk) {
      metrics.hits += 1;
      metrics.diskHits += 1;
      const value = {
        bytes: disk.bytes,
        mime: disk.mime,
        format: disk.format,
      };
      setMemoryEntry(key, value);
      return value;
    }
  }

  metrics.misses += 1;
  const task = Promise.resolve().then(synthesize);
  inFlight.set(key, task);

  try {
    const value = await task;
    if (activePolicy.enabled && byteLengthOf(value?.bytes) > 0) {
      setMemoryEntry(key, value);
      const written = writeDisk(
        cacheDir,
        key,
        value?.format || keyParts?.format,
        value.bytes,
        activePolicy,
      );
      if (written) {
        try {
          // 写后立刻按当前策略清理一次，避免 45MB/50MB 上限被突破；
          // protectFile 保证刚写入的最新条目不会在容量极小时被反删。
          pruneDiskCache(cacheDir, {
            maxBytes: activePolicy.maxBytes,
            maxAgeMs: activePolicy.maxAgeMs,
            maxEntries: activePolicy.maxEntries,
            protectFile: written,
          });
        } catch {
          /* 清理失败不影响本次合成结果 */
        }
      }
    }
    return value;
  } catch (error) {
    throw error;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* 治理：清理与统计                                                     */
/* ------------------------------------------------------------------ */

function emptyBuckets(cacheDir) {
  let names;
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  for (const name of names) {
    const bucket = path.join(cacheDir, name);
    const stat = lstatOrNull(bucket);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    try {
      if (fs.readdirSync(bucket).length === 0) fs.rmdirSync(bucket);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按策略清理磁盘缓存。
 *
 * 返回：
 *   removed — 删除的文件数（含 tmp）
 *   bytes   — 删除释放的字节数
 *   files   — 清理后剩余的缓存文件数
 *   entries — 清理后剩余的缓存条目数（与 files 相同）
 */
export function pruneDiskCache(cacheDir, options) {
  const result = { removed: 0, bytes: 0, files: 0, entries: 0 };
  if (!cacheDir) return result;

  const activePolicy = mergePolicy(policy, options);
  const protectFile = options?.protectFile ? path.resolve(String(options.protectFile)) : "";
  let buckets;
  try {
    buckets = fs.readdirSync(cacheDir);
  } catch {
    return result;
  }

  const entries = [];
  const now = Date.now();

  for (const name of buckets) {
    const bucket = path.join(cacheDir, name);
    const bucketStat = lstatOrNull(bucket);
    if (!bucketStat || !bucketStat.isDirectory() || bucketStat.isSymbolicLink()) continue;

    let names;
    try {
      names = fs.readdirSync(bucket);
    } catch {
      continue;
    }

    for (const fileName of names) {
      const file = path.join(bucket, fileName);
      const stat = lstatOrNull(file);
      if (!isPlainRegularFile(stat)) continue;

      // 临时文件优先清掉，哪怕还没到过期时间。
      if (fileName.endsWith(".tmp")) {
        try {
          fs.unlinkSync(file);
          result.removed += 1;
          result.bytes += stat.size;
        } catch {
          /* ignore */
        }
        continue;
      }

      entries.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }

  const survivors = [];
  for (const entry of entries) {
    if (isExpired(entry.mtimeMs, activePolicy.maxAgeMs, now)) {
      try {
        fs.unlinkSync(entry.file);
        result.removed += 1;
        result.bytes += entry.size;
      } catch {
        survivors.push(entry);
      }
    } else {
      survivors.push(entry);
    }
  }

  survivors.sort((left, right) => {
    if (left.mtimeMs !== right.mtimeMs) return left.mtimeMs - right.mtimeMs;
    return left.file.localeCompare(right.file);
  });

  let count = survivors.length;
  let total = survivors.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of survivors) {
    if (count <= activePolicy.maxEntries && total <= activePolicy.maxBytes) break;
    if (protectFile && path.resolve(entry.file) === protectFile) continue;
    try {
      fs.unlinkSync(entry.file);
      count -= 1;
      total -= entry.size;
      result.removed += 1;
      result.bytes += entry.size;
    } catch {
      /* 单个文件删不掉就继续看下一个 */
    }
  }

  result.files = count;
  result.entries = count;
  emptyBuckets(cacheDir);
  return result;
}

/**
 * 清空磁盘缓存，保留 cacheDir 根目录。
 * 只删除普通文件，不跟随符号链接。
 */
export function clearDiskCache(cacheDir) {
  const result = { removed: 0, bytes: 0 };
  if (!cacheDir) return result;

  let names;
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return result;
  }

  for (const name of names) {
    const bucket = path.join(cacheDir, name);
    const bucketStat = lstatOrNull(bucket);
    if (!bucketStat || bucketStat.isSymbolicLink()) continue;

    if (bucketStat.isDirectory()) {
      let files;
      try {
        files = fs.readdirSync(bucket);
      } catch {
        continue;
      }
      for (const fileName of files) {
        const file = path.join(bucket, fileName);
        const stat = lstatOrNull(file);
        if (!isPlainRegularFile(stat)) continue;
        try {
          fs.unlinkSync(file);
          result.removed += 1;
          result.bytes += stat.size;
        } catch {
          /* ignore */
        }
      }
      emptyBuckets(cacheDir);
      continue;
    }

    // 根目录下偶尔出现的普通文件（例如旧版 tmp）也一并清掉。
    if (bucketStat.isFile()) {
      try {
        fs.unlinkSync(bucket);
        result.removed += 1;
        result.bytes += bucketStat.size;
      } catch {
        /* ignore */
      }
    }
  }

  emptyBuckets(cacheDir);
  return result;
}

/**
 * 扫描两层目录（bucket/file），忽略 tmp，统计缓存占用。
 * oldestMs/newestMs 为文件 mtime（epoch 毫秒），没有文件时为 null。
 */
export function cacheStats(cacheDir) {
  const result = {
    files: 0,
    bytes: 0,
    oldestMs: null,
    newestMs: null,
    buckets: 0,
    byFormat: {},
  };
  if (!cacheDir) return { ...result, ...cacheMetrics() };

  let names;
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return { ...result, ...cacheMetrics() };
  }

  const usedBuckets = new Set();
  for (const name of names) {
    const bucket = path.join(cacheDir, name);
    const bucketStat = lstatOrNull(bucket);
    if (!bucketStat || !bucketStat.isDirectory() || bucketStat.isSymbolicLink()) continue;

    let files;
    try {
      files = fs.readdirSync(bucket);
    } catch {
      continue;
    }

    for (const fileName of files) {
      if (fileName.endsWith(".tmp")) continue;
      const file = path.join(bucket, fileName);
      const stat = lstatOrNull(file);
      if (!isPlainRegularFile(stat)) continue;

      const rawExt = path.extname(fileName).slice(1).toLowerCase();
      const ext = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : "unknown";
      if (!result.byFormat[ext]) result.byFormat[ext] = { files: 0, bytes: 0 };
      result.byFormat[ext].files += 1;
      result.byFormat[ext].bytes += stat.size;

      result.files += 1;
      result.bytes += stat.size;
      result.oldestMs = result.oldestMs === null ? stat.mtimeMs : Math.min(result.oldestMs, stat.mtimeMs);
      result.newestMs = result.newestMs === null ? stat.mtimeMs : Math.max(result.newestMs, stat.mtimeMs);
      usedBuckets.add(name);
    }
  }

  result.buckets = usedBuckets.size;
  return { ...result, ...cacheMetrics() };
}
