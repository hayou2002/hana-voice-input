/**
 * 应用自己的语音服务配置。
 *
 * v3 起分成三块：
 *   - 朗读通用设置（autoSpeak / speed / 选区）
 *   - speech：朗读策略、情绪增强、缓存策略
 *   - schemes：用户添加的 TTS 方案
 *
 * 识别（ASR）不在这里：它属于「语音输入」扩展的职责。
 *
 * 设计约束：
 *   - 只有用户自己添加的方案才会登记到 Hana 的模型列表。
 *   - apiKey 只存在本机配置文件里，设置页读到的是脱敏版本；
 *     保存时留空表示「沿用旧密钥」，显式 clearApiKey 才删除。
 *   - 归一化必须幂等：写回再读出不能改变语义。
 */

import { SERVICE_BY_ID, TTS_SERVICES } from "./tts-catalog.js";
import { DEFAULT_EMOTION, DEFAULT_STRATEGY } from "./speech-text.js";
import { PERSONA_IDS, QUIRK_MODES } from "./emotion.js";

const CONFIG_KEY = "voice-config-v3";
const LEGACY_KEYS = ["voice-config-v2", "voice-config-v1"];

/**
 * 供应商 id 必须等于 App id；宿主运行时能力源在找不到 entry 归属时，
 * 用「调用方 pluginId === providerId」判定是否越权。
 *
 * 这里不能用 `app:<appId>:<localId>` 形式：能力源归属检查在 entry 尚未
 * 带 pluginId 时会回退到 providerId 本身（见宿主 XAt），`app:` 形式必然
 * 与调用方 pluginId 不等，注册会被拒。裸 id 与 manifest 的
 * contributes.providers[0].id 保持一致。
 */
export const PROVIDER_ID = "voice-reader";

/**
 * 需要纠正归属的历史供应商 id（旧版本曾用别的名字登记凭据）。
 * `app:` 两项是历史上误写进 Provider Catalog 的形式，保留在此以便识别，
 * 但当前注册路径仍用裸 id。
 */
const LEGACY_PROVIDER_IDS = new Set([
  "voice-reader-speech",
  "app:voice-reader:voice-reader",
  "app:voice-reader:tts",
]);

/* ── 默认配置 ── */

export const DEFAULT_CACHE = {
  enabled: true,
  maxMB: 200,
  maxAgeDays: 7,
  maxEntries: 2000,
};

export const DEFAULT_CONFIG = {
  autoSpeak: true,
  stopOnSessionSwitch: true,
  speed: 1,
  maxChunkLength: 100,
  selectionMode: "fullText",
  activeSchemeId: "",
  schemes: [],
  speech: {
    strategy: { ...DEFAULT_STRATEGY },
    emotion: { ...DEFAULT_EMOTION },
    persona: { mode: "", custom: "", quirk: "off" },
  },
  cache: { ...DEFAULT_CACHE },
};

/* ── 基础工具 ── */

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function intInRange(value, min, max, fallback) {
  return Math.round(clampNumber(value, min, max, fallback));
}

function str(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

let schemeSeq = 0;

export function newSchemeId() {
  schemeSeq += 1;
  return `sch_${Date.now().toString(36)}${schemeSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ── TTS 方案 ── */

/** 一个方案在某个协议下的默认值。 */
export function schemeDefaults(serviceId) {
  const service = SERVICE_BY_ID.get(serviceId) || TTS_SERVICES[0];
  return {
    serviceId: service.id,
    name: service.label,
    baseUrl: service.defaultBaseUrl || "",
    model: service.defaultModel || "",
    voice: service.defaultVoice || "",
    format: service.formats?.[0] || "mp3",
    speed: "",
    apiKey: "",
    language: service.id === "vr-azure" ? "zh-CN" : "",
    emotion: "",
    pitch: "",
    volume: "",
    languageBoost: "",
    instruction: "",
    outputFormat: service.id === "vr-elevenlabs" ? "mp3_44100_128" : "",
    hostProviderId: service.hostProviderId || "",
    enabled: true,
  };
}

export function normalizeScheme(raw) {
  if (!raw || typeof raw !== "object") return null;
  const service = SERVICE_BY_ID.get(raw.serviceId);
  if (!service) return normalizeLegacyScheme(raw);
  const base = schemeDefaults(service.id);
  const scheme = {
    ...base,
    ...raw,
    id: str(raw.id) || newSchemeId(),
    name: (str(raw.name).trim() || base.name).slice(0, 60),
    baseUrl: str(raw.baseUrl).trim() || base.baseUrl,
    model: str(raw.model).trim() || base.model,
    voice: str(raw.voice).trim(),
    apiKey: str(raw.apiKey),
    hostProviderId: str(raw.hostProviderId).trim(),
    enabled: raw.enabled !== false,
  };
  // 空值表示「跟随通用语速」，不能当成 0 再夹到下限。
  scheme.speed =
    scheme.speed === "" || scheme.speed === null || scheme.speed === undefined
      ? undefined
      : clampNumber(scheme.speed, service.speed?.[0] ?? 0.25, service.speed?.[1] ?? 4, 1);
  if (!service.formats?.includes(scheme.format)) scheme.format = service.formats?.[0] || "mp3";
  scheme.language = str(scheme.language).trim();
  scheme.emotion = str(scheme.emotion).trim();
  scheme.pitch = str(scheme.pitch).trim();
  scheme.volume = str(scheme.volume).trim();
  scheme.languageBoost = str(scheme.languageBoost).trim();
  scheme.instruction = str(scheme.instruction).trim();
  scheme.outputFormat = str(scheme.outputFormat).trim();
  return scheme;
}

/**
 * 未知 serviceId 的旧方案。
 *
 * 目录里删掉/改名某个服务时，旧方案以前会被 `normalizeScheme` 直接判成
 * null 静默消失，用户看到的就是「方案没了」。这里改为原样保留，只打上
 * `legacyServiceId` 标记，让设置页能提示用户重新选服务，而不是把数据
 * 抹掉。协议字段按通用兜底填，保证读取幂等。
 */
function normalizeLegacyScheme(raw) {
  const serviceId = str(raw.serviceId).trim();
  if (!serviceId) return null;
  const fallback = TTS_SERVICES[0];
  const scheme = {
    ...raw,
    id: str(raw.id) || newSchemeId(),
    serviceId,
    legacyServiceId: serviceId,
    name: (str(raw.name).trim() || serviceId).slice(0, 60),
    baseUrl: str(raw.baseUrl).trim(),
    model: str(raw.model).trim(),
    voice: str(raw.voice).trim(),
    format: str(raw.format).trim() || fallback?.formats?.[0] || "mp3",
    apiKey: str(raw.apiKey),
    hostProviderId: str(raw.hostProviderId).trim(),
    enabled: raw.enabled !== false,
  };
  scheme.speed =
    scheme.speed === "" || scheme.speed === null || scheme.speed === undefined
      ? undefined
      : clampNumber(scheme.speed, 0.25, 4, 1);
  for (const field of [
    "language",
    "emotion",
    "pitch",
    "volume",
    "languageBoost",
    "instruction",
    "outputFormat",
  ]) {
    scheme[field] = str(scheme[field]).trim();
  }
  return scheme;
}

function migrateLegacySchemes(legacy) {
  const services = legacy?.services;
  if (!services || typeof services !== "object") return [];
  const out = [];
  for (const service of TTS_SERVICES) {
    const saved = services[service.id];
    if (!saved || typeof saved !== "object") continue;
    const apiKey = str(saved.apiKey).trim();
    // 没有密钥的旧条目迁移过来只会变成一个点了就报错的死方案，不如不迁移。
    if (!apiKey) continue;
    const base = schemeDefaults(service.id);
    const scheme = normalizeScheme({
      ...base,
      ...saved,
      id: newSchemeId(),
      name: service.label,
      apiKey,
      enabled: saved.enabled === true,
    });
    if (scheme) out.push(scheme);
  }
  return out;
}

/* ── 整体配置 ── */

export function normalizeConfig(raw) {
  const input = raw && typeof raw === "object" ? raw : {};

  const seenSchemes = new Set();
  const schemes = [];
  for (const item of Array.isArray(input.schemes) ? input.schemes : []) {
    const scheme = normalizeScheme(item);
    if (!scheme || seenSchemes.has(scheme.id)) continue;
    seenSchemes.add(scheme.id);
    schemes.push(scheme);
  }

  const activeSchemeId = schemes.some((scheme) => scheme.id === input.activeSchemeId)
    ? input.activeSchemeId
    : schemes[0]?.id || "";

  const selectionMode = oneOf(
    input.selectionMode,
    ["fullText", "quotedOnly", "outsideParentheses", "italicOnly", "nonItalic"],
    "fullText",
  );

  const strategyRaw = input.speech?.strategy && typeof input.speech.strategy === "object"
    ? input.speech.strategy
    : {};
  const strategy = {
    enabled: bool(strategyRaw.enabled, DEFAULT_STRATEGY.enabled),
    codeMode: oneOf(strategyRaw.codeMode, ["announce", "skip", "read"], DEFAULT_STRATEGY.codeMode),
    technicalMode: oneOf(strategyRaw.technicalMode, ["pronoun", "literal", "skip"], DEFAULT_STRATEGY.technicalMode),
    skipUrls: bool(strategyRaw.skipUrls, DEFAULT_STRATEGY.skipUrls),
    skipEmoji: bool(strategyRaw.skipEmoji, DEFAULT_STRATEGY.skipEmoji),
    numberMode: oneOf(strategyRaw.numberMode, ["smart", "literal"], DEFAULT_STRATEGY.numberMode),
    paragraphPauseMs: intInRange(strategyRaw.paragraphPauseMs, 0, 1200, DEFAULT_STRATEGY.paragraphPauseMs),
    sentencePauseMs: intInRange(strategyRaw.sentencePauseMs, 0, 600, DEFAULT_STRATEGY.sentencePauseMs),
    emphasis: oneOf(strategyRaw.emphasis, ["off", "moderate", "strong"], DEFAULT_STRATEGY.emphasis),
    breathMode: oneOf(strategyRaw.breathMode, ["natural", "reduce", "off"], "reduce"),
    maxChars: intInRange(strategyRaw.maxChars, 200, 50000, DEFAULT_STRATEGY.maxChars),
  };

  const emotionRaw = input.speech?.emotion && typeof input.speech.emotion === "object"
    ? input.speech.emotion
    : {};
  const emotion = {
    enabled: bool(emotionRaw.enabled, DEFAULT_EMOTION.enabled),
    intensity: intInRange(emotionRaw.intensity, 0, 2, DEFAULT_EMOTION.intensity),
    sceneMode: oneOf(
      emotionRaw.sceneMode,
      ["auto", "chat", "work", "project", "study", "neutral"],
      DEFAULT_EMOTION.sceneMode,
    ),
  };

  const cacheRaw = input.cache && typeof input.cache === "object" ? input.cache : {};
  const cache = {
    enabled: bool(cacheRaw.enabled, DEFAULT_CACHE.enabled),
    maxMB: intInRange(cacheRaw.maxMB, 20, 4000, DEFAULT_CACHE.maxMB),
    maxAgeDays: intInRange(cacheRaw.maxAgeDays, 1, 90, DEFAULT_CACHE.maxAgeDays),
    maxEntries: intInRange(cacheRaw.maxEntries, 50, 20000, DEFAULT_CACHE.maxEntries),
  };

  /*
   * 性格（persona）与即兴搞怪（quirk）。
   *
   * 两者都属于「表演层」，不进情绪枚举：
   *   - persona 是一段稳定人设，作为 instruction 前缀，每段重复；
   *   - quirk 是按配额放行的即兴语气。
   */
  const personaRaw = input.speech?.persona && typeof input.speech.persona === "object"
    ? input.speech.persona
    : {};
  const persona = {
    mode: PERSONA_IDS.has(str(personaRaw.mode)) ? str(personaRaw.mode) : "",
    custom: str(personaRaw.custom).trim().slice(0, 160),
    quirk: oneOf(personaRaw.quirk, QUIRK_MODES, "off"),
  };

  return {
    autoSpeak: input.autoSpeak !== false,
    stopOnSessionSwitch: input.stopOnSessionSwitch !== false,
    speed: clampNumber(input.speed, 0.5, 2, 1),
    maxChunkLength: intInRange(input.maxChunkLength, 40, 1200, 100),
    selectionMode,
    activeSchemeId,
    schemes,
    speech: { strategy, emotion, persona },
    cache,
  };
}

export async function readConfig(sdk) {
  const stored = await sdk.storage.global.get(CONFIG_KEY, null);
  if (stored) return normalizeConfig(stored);

  let legacy = null;
  for (const key of LEGACY_KEYS) {
    legacy = await sdk.storage.global.get(key, null);
    if (legacy) break;
  }
  if (!legacy) return normalizeConfig(DEFAULT_CONFIG);

  const migrated = normalizeConfig({
    ...legacy,
    schemes: Array.isArray(legacy.schemes)
      ? legacy.schemes
      : migrateLegacySchemes(legacy),
  });
  await sdk.storage.global.set(CONFIG_KEY, migrated);
  return migrated;
}

/**
 * 保存配置。
 *
 * UI 发回的密钥是脱敏的：空字符串 + hasApiKey=true 表示沿用旧密钥。
 * `clearApiKey: true` 才真正删除，避免“留空保存”把密钥清掉。
 */
export async function writeConfig(sdk, patch, { preserveSecrets = true } = {}) {
  const current = await readConfig(sdk);
  const incoming = patch && typeof patch === "object" ? patch : {};
  const nextRaw = {
    ...current,
    ...incoming,
    speech: { ...current.speech, ...(incoming.speech || {}) },
    cache: { ...current.cache, ...(incoming.cache || {}) },
  };

  if (preserveSecrets) {
    const currentSchemes = new Map((current.schemes || []).map((item) => [item.id, item]));
    nextRaw.schemes = (Array.isArray(incoming.schemes) ? incoming.schemes : current.schemes || []).map((item) => {
      const previous = currentSchemes.get(item?.id);
      if (!previous) {
        const copy = { ...item };
        delete copy.hasApiKey;
        return copy;
      }
      const copy = { ...item };
      if (copy.clearApiKey === true) {
        copy.apiKey = "";
        delete copy.clearApiKey;
      } else if (!str(copy.apiKey).trim()) {
        copy.apiKey = previous.apiKey || "";
      }
      delete copy.hasApiKey;
      return copy;
    });

  }

  const next = normalizeConfig(nextRaw);
  await sdk.storage.global.set(CONFIG_KEY, next);
  return next;
}

/** 给设置页的脱敏视图：不含明文密钥，只告诉 UI 是否已配置。 */
export function toPublicConfig(config) {
  const clone = JSON.parse(JSON.stringify(config || {}));
  clone.schemes = (clone.schemes || []).map((scheme) => ({
    ...scheme,
    hasApiKey: Boolean(str(scheme.apiKey).trim()),
    apiKey: "",
  }));
  return clone;
}

export function schemeService(scheme) {
  return SERVICE_BY_ID.get(scheme?.serviceId) || null;
}

export function enabledSchemes(config) {
  return (config?.schemes || []).filter((scheme) => scheme.enabled && schemeService(scheme));
}

export function findScheme(config, id) {
  if (!id) return null;
  return (config?.schemes || []).find((scheme) => scheme.id === id) || null;
}

export { CONFIG_KEY, LEGACY_PROVIDER_IDS };
