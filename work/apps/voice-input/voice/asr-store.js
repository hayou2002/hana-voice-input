/**
 * 「语音输入」自己的语音识别方案配置。
 *
 * 结构沿用 voice-reader 的 asr 段，但存储键独立（voice-input-asr-v1），
 * 两个扩展同时安装时互不覆盖：
 *
 *   { enabled, activeProfileId, profiles: [...] }
 *
 * 设计约束：
 *   - apiKey 只存在本机配置里；设置页读到的是脱敏版本，只有 hasApiKey。
 *   - 保存时留空表示「沿用旧密钥」，显式 clearApiKey 才删除。
 *   - 归一化必须幂等：写回再读出不能改变语义。
 */

import { ASR_BY_ID, LOCAL_ASR_BY_ID } from "./asr-catalog.js";

export const ASR_CONFIG_KEY = "voice-input-asr-v1";

/**
 * 方案自身仍带一个 protocolId 字段用于展示与兼容旧配置，
 * 但真正被宿主调用的是本地网关暴露的 openai-audio-transcriptions。
 */
export const ASR_PROTOCOL_ID = "voice-input-asr";

export const DEFAULT_ASR_CONFIG = {
  enabled: false,
  activeProfileId: "",
  profiles: [],
};

/* ── 基础工具 ── */

function str(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

let profileSeq = 0;

export function newProfileId() {
  profileSeq += 1;
  return `asr_${Date.now().toString(36)}${profileSeq.toString(36)}${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

/* ── 单个方案 ── */

export function normalizeAsrProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const preset = ASR_BY_ID.get(raw.presetId);
  if (!preset) return null;
  const profile = {
    id: str(raw.id).trim() || newProfileId(),
    name: (str(raw.name).trim() || preset.label).slice(0, 60),
    presetId: preset.id,
    category: preset.category,
    protocolId: ASR_PROTOCOL_ID,
    baseUrl: str(raw.baseUrl).trim() || preset.baseUrl,
    model: str(raw.model).trim() || preset.model,
    apiKey: str(raw.apiKey),
    language: str(raw.language).trim(),
    streaming: raw.streaming === true,
    enabled: raw.enabled !== false,
    localModelId: str(raw.localModelId).trim(),
    options:
      raw.options && typeof raw.options === "object" && !Array.isArray(raw.options)
        ? { ...raw.options }
        : {},
  };
  if (profile.category === "local" && !LOCAL_ASR_BY_ID.has(profile.localModelId)) {
    profile.localModelId = "";
  }
  return profile;
}

/** 兼容旧版单方案结构：{ enabled, presetId, model }。 */
export function legacyAsrProfiles(asrRaw) {
  if (!asrRaw || typeof asrRaw !== "object") return [];
  if (Array.isArray(asrRaw.profiles)) {
    return asrRaw.profiles.map(normalizeAsrProfile).filter(Boolean);
  }
  if (!asrRaw.enabled || !asrRaw.presetId) return [];
  const legacyMap = {
    openai: "openai-whisper",
    mimo: "mimo",
    dashscope: "dashscope",
    volcengine: "volcengine",
  };
  const presetId = legacyMap[asrRaw.presetId] || (ASR_BY_ID.has(asrRaw.presetId) ? asrRaw.presetId : "");
  if (!presetId) return [];
  const profile = normalizeAsrProfile({
    id: newProfileId(),
    name: ASR_BY_ID.get(presetId)?.label,
    presetId,
    model: asrRaw.model,
    enabled: true,
  });
  return profile ? [profile] : [];
}

/* ── 整体配置 ── */

export function normalizeAsrConfig(raw) {
  const input = raw && typeof raw === "object" ? raw : {};

  const seen = new Set();
  const profiles = [];
  for (const item of legacyAsrProfiles(input)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    profiles.push(item);
  }

  const activeProfileId = profiles.some((profile) => profile.id === input.activeProfileId)
    ? input.activeProfileId
    : profiles[0]?.id || "";

  return {
    enabled: input.enabled === true,
    activeProfileId,
    profiles,
  };
}

export async function readAsrConfig(sdk) {
  let stored = null;
  try {
    stored = await sdk.storage.global.get(ASR_CONFIG_KEY, null);
  } catch {
    stored = null;
  }
  return normalizeAsrConfig(stored || DEFAULT_ASR_CONFIG);
}

/**
 * 保存识别配置。
 *
 * UI 发回的密钥是脱敏的：空字符串 + hasApiKey=true 表示沿用旧密钥；
 * `clearApiKey: true` 才真正删除。`removeProfileId` 用来显式删除方案，
 * 省略的 profile 也视为删除。
 */
export async function writeAsrConfig(sdk, patch) {
  const current = await readAsrConfig(sdk);
  const incoming = patch && typeof patch === "object" ? patch : {};

  const currentProfiles = new Map(current.profiles.map((item) => [item.id, item]));
  const removeId = str(incoming.removeProfileId).trim();
  const source = Array.isArray(incoming.profiles) ? incoming.profiles : current.profiles;

  const nextProfiles = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    if (removeId && item.id === removeId) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const previous = currentProfiles.get(item.id);
    const copy = { ...item };
    delete copy.hasApiKey;
    if (copy.clearApiKey === true) {
      copy.apiKey = "";
    } else if (previous && !str(copy.apiKey).trim()) {
      copy.apiKey = previous.apiKey || "";
    }
    delete copy.clearApiKey;
    nextProfiles.push(copy);
  }

  const next = normalizeAsrConfig({
    enabled:
      typeof incoming.enabled === "boolean" ? incoming.enabled : current.enabled,
    activeProfileId:
      typeof incoming.activeProfileId === "string"
        ? incoming.activeProfileId
        : current.activeProfileId,
    profiles: nextProfiles,
  });

  await sdk.storage.global.set(ASR_CONFIG_KEY, next);
  return next;
}

/** 给设置页的脱敏视图：不含明文密钥，只告诉 UI 是否已配置。 */
export function toPublicAsr(config) {
  const source = config && typeof config === "object" ? config : DEFAULT_ASR_CONFIG;
  return {
    enabled: source.enabled === true,
    activeProfileId: str(source.activeProfileId),
    profiles: (Array.isArray(source.profiles) ? source.profiles : []).map((profile) => ({
      ...profile,
      hasApiKey: Boolean(str(profile?.apiKey).trim()),
      apiKey: "",
    })),
  };
}

/* ── 查询 ── */

export function findAsrProfile(config, id) {
  if (!id) return null;
  return (config?.profiles || []).find((profile) => profile.id === id) || null;
}

export function enabledAsrProfiles(config) {
  return (config?.profiles || []).filter((profile) => profile.enabled);
}

