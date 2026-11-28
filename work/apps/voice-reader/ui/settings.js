import { hana } from "./assets/sdk.js";

const $ = (id) => document.getElementById(id);

function announceReady() {
  try {
    hana.ready?.();
  } catch {
    try {
      window.parent?.postMessage(
        { protocol: "hana.plugin.ui", version: 1, kind: "event", type: "hana.ready" },
        "*",
      );
    } catch {
    }
  }
}

announceReady();
window.addEventListener("load", announceReady, { once: true });
window.setTimeout(announceReady, 300);

async function request(path, options = {}, { tolerateError = false } = {}) {
  const init = { ...options };
  if (init.body) {
    init.headers = { ...(init.headers || {}), "Content-Type": "application/json" };
  }
  const response = await hana.api.fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  if (!tolerateError && data?.ok === false) {
    const error = new Error(data?.error || "请求未完成。");
    error.status = response.status;
    error.data = data;
    throw error;
  }
  if (!tolerateError && data?.error) {
    const error = new Error(data.error);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

const DEFAULT_STRATEGY = {
  enabled: true,
  codeMode: "announce",
  technicalMode: "pronoun",
  skipUrls: true,
  skipEmoji: true,
  numberMode: "smart",
  paragraphPauseMs: 220,
  sentencePauseMs: 80,
  emphasis: "moderate",
  maxChars: 12000,
};

const DEFAULT_EMOTION = {
  enabled: true,
  intensity: 1,
  sceneMode: "auto",
};

const DEFAULT_CACHE = {
  enabled: true,
  maxMB: 200,
  maxAgeDays: 7,
  maxEntries: 2000,
};

const PATCH_KINDS = ["icon", "csp", "autoplay"];
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL_RE = /\b(?:https?:\/\/|wss?:\/\/)[^\s<>"'）)】]+/gi;
const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F/gu;
const HASH_RE = /\b[a-f0-9]{7,40}\b/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;

const state = {
  config: null,
  loaded: false,
  currentTab: "guide",
  protocols: [],
  protocolById: new Map(),
  cacheStats: {
    files: 0,
    bytes: 0,
    oldestMs: 0,
    newestMs: 0,
    hits: null,
    misses: null,
    memoryHits: null,
    diskHits: null,
    hitRate: null,
  },
  hasCacheStats: false,
  patches: { icon: null, csp: null, autoplay: null },
  hasPatches: false,
  patchNotes: { icon: null, csp: null, autoplay: null },
  patchError: "",
  patchBusy: "",
  schemeDialog: null,
  previewBusy: false,
  cacheBusy: false,
  diagLines: [],
  diagBusy: false,
  diagError: "",
  apiSupport: {
    test: true,
    models: true,
    voices: true,
    cacheStats: true,
    cachePrune: true,
    cacheClear: true,
    patches: true,
    diag: true,
    autoSpeak: true,
  },
  confirmResolver: null,
};

const saveState = $("save-state");
const pageError = $("page-error");
const pageErrorText = $("page-error-text");
const pageErrorRetry = $("page-error-retry");
const saveRetry = $("save-retry");

let editVersion = 0;
let savedVersion = 0;
let autoSpeakDirty = false;
let saveTimer = null;
let saveInFlight = null;
let errorMode = "";
let dialogReturnFocus = null;
let scrollSpyFrame = 0;
let activeSubnavRegion = "";

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asBool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function numberInRange(value, min, max, fallback, { integer = false } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const result = Math.min(max, Math.max(min, number));
  return integer ? Math.round(result) : result;
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function isUnsupported(error) {
  return error?.status === 404 || error?.status === 405;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function loadThemeStylesheet() {
  const params = new URLSearchParams(window.location.search);
  const appearance = params.get("hana-theme-appearance");
  const rawUrl =
    (appearance === "dark" ? params.get("hana-palette-dark-css") : params.get("hana-palette-light-css")) ||
    params.get("hana-css");
  if (!rawUrl) return;

  const session = params.get("appSurfaceSession");
  let cssUrl = rawUrl;
  try {
    const url = new URL(rawUrl);
    if (session && !url.searchParams.has("appSurfaceSession")) {
      url.searchParams.set("appSurfaceSession", session);
    }
    cssUrl = url.toString();
  } catch {
    return;
  }
  if (document.querySelector("style[data-voice-reader-theme]")) return;
  try {
    const response = await fetch(cssUrl, { credentials: "same-origin" });
    if (!response.ok) return;
    const css = await response.text();
    const style = document.createElement("style");
    style.setAttribute("data-voice-reader-theme", "");
    style.textContent = css;
    document.head.append(style);
  } catch {
  }
}

function normalizeProtocol(raw) {
  if (typeof raw === "string") {
    return {
      id: raw,
      label: raw,
      hint: "",
      fields: [],
      formats: ["mp3", "wav", "pcm"],
      models: [],
      voices: [],
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const id = asString(raw.id || raw.serviceId).trim();
  if (!id) return null;
  return {
    ...raw,
    id,
    label: asString(raw.label || raw.name, id),
    hint: asString(raw.hint),
    fields: Array.isArray(raw.fields) ? raw.fields.map(String) : [],
    formats: Array.isArray(raw.formats) && raw.formats.length ? raw.formats.map(String) : ["mp3"],
    models: Array.isArray(raw.models) ? raw.models : [],
    voices: Array.isArray(raw.voices) ? raw.voices : [],
    speed: Array.isArray(raw.speed) && raw.speed.length >= 2 ? raw.speed : [0.25, 4],
  };
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function readHitRate(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.endsWith("%")) {
      const percent = Number(trimmed.slice(0, -1));
      return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null;
    }
  }
  const number = optionalNumber(value);
  if (number === null) return null;
  return number <= 1 ? number * 100 : number;
}

function normalizeStats(raw) {
  const source = raw?.stats && typeof raw.stats === "object" ? raw.stats : raw;
  const hits = optionalNumber(source?.hits);
  const misses = optionalNumber(source?.misses);
  const memoryHits = optionalNumber(source?.memoryHits);
  const diskHits = optionalNumber(source?.diskHits);
  const total = hits !== null && misses !== null ? hits + misses : null;
  const explicitRate = readHitRate(source?.hitRate);
  const hitRate =
    explicitRate !== null
      ? explicitRate
      : total !== null && total > 0
        ? (hits / total) * 100
        : null;
  return {
    files: numberInRange(source?.files, 0, Number.MAX_SAFE_INTEGER, 0, { integer: true }),
    bytes: numberInRange(source?.bytes, 0, Number.MAX_SAFE_INTEGER, 0, { integer: true }),
    oldestMs: numberInRange(source?.oldestMs, 0, Number.MAX_SAFE_INTEGER, 0, { integer: true }),
    newestMs: numberInRange(source?.newestMs, 0, Number.MAX_SAFE_INTEGER, 0, { integer: true }),
    hits,
    misses,
    memoryHits,
    diskHits,
    hitRate,
  };
}

function normalizePatch(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    ...raw,
    installed: raw.installed === true,
    available: raw.available === true,
    restorable: raw.restorable === true,
    platformSupported:
      typeof raw.platformSupported === "boolean" ? raw.platformSupported : undefined,
    message: asString(raw.message),
  };
}

function applyMeta(data) {
  const meta = data?.meta && typeof data.meta === "object" ? data.meta : {};
  const protocols = Array.isArray(meta.protocols)
    ? meta.protocols
    : Array.isArray(data?.protocols)
      ? data.protocols
      : [];
  state.protocols = protocols.map(normalizeProtocol).filter(Boolean);
  state.protocolById = new Map(state.protocols.map((item) => [item.id, item]));

  if (meta.cache && typeof meta.cache === "object") {
    state.cacheStats = normalizeStats(meta.cache);
    state.hasCacheStats = true;
  }

  const patchSource =
    meta.patches && typeof meta.patches === "object"
      ? meta.patches
      : data?.patches && typeof data.patches === "object"
        ? data.patches
        : null;
  if (patchSource) {
    state.patches = {
      icon: normalizePatch(patchSource.icon || data?.iconPatch),
      csp: normalizePatch(patchSource.csp),
      autoplay: normalizePatch(patchSource.autoplay),
    };
    state.hasPatches = PATCH_KINDS.some((kind) => Boolean(state.patches[kind]));
  }
}

function normalizeScheme(raw) {
  if (!raw || typeof raw !== "object") return null;
  const serviceId = asString(raw.serviceId).trim();
  if (!serviceId) return null;
  const protocol = state.protocolById.get(serviceId);
  const hasStoredKey =
    raw.hasApiKey === true ||
    raw.apiKeyConfigured === true ||
    Boolean(asString(raw.apiKey).trim());
  const speedValue = raw.speed;
  const speed =
    speedValue === "" || speedValue === null || speedValue === undefined
      ? ""
      : numberInRange(speedValue, 0.25, 4, 1);
  const formats = protocol?.formats?.length ? protocol.formats : ["mp3", "wav", "pcm"];
  return {
    ...raw,
    id: asString(raw.id).trim() || makeId("sch"),
    serviceId,
    name: asString(raw.name).trim() || protocol?.label || serviceId,
    baseUrl: asString(raw.baseUrl).trim(),
    model: asString(raw.model).trim(),
    voice: asString(raw.voice).trim(),
    format: oneOf(raw.format, formats, formats[0]),
    speed,
    language: asString(raw.language).trim(),
    emotion: asString(raw.emotion).trim(),
    pitch: asString(raw.pitch).trim(),
    volume: asString(raw.volume).trim(),
    languageBoost: asString(raw.languageBoost).trim(),
    instruction: asString(raw.instruction).trim(),
    outputFormat: asString(raw.outputFormat).trim(),
    enabled: raw.enabled !== false,
    hasApiKey: hasStoredKey,
    apiKey: "",
    clearApiKey: false,
  };
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const strategyRaw =
    source.speech?.strategy && typeof source.speech.strategy === "object"
      ? source.speech.strategy
      : {};
  const emotionRaw =
    source.speech?.emotion && typeof source.speech.emotion === "object"
      ? source.speech.emotion
      : {};
  const cacheRaw = source.cache && typeof source.cache === "object" ? source.cache : {};

  const schemes = [];
  const seenSchemes = new Set();
  for (const rawScheme of Array.isArray(source.schemes) ? source.schemes : []) {
    const scheme = normalizeScheme(rawScheme);
    if (!scheme || seenSchemes.has(scheme.id)) continue;
    seenSchemes.add(scheme.id);
    schemes.push(scheme);
  }

  return {
    autoSpeak: source.autoSpeak !== false,
    stopOnSessionSwitch: source.stopOnSessionSwitch !== false,
    speed: numberInRange(source.speed, 0.5, 2, 1),
    maxChunkLength: numberInRange(source.maxChunkLength, 40, 1200, 220, { integer: true }),
    selectionMode: oneOf(
      source.selectionMode,
      ["fullText", "quotedOnly", "outsideParentheses", "italicOnly", "nonItalic"],
      "fullText",
    ),
    activeSchemeId: schemes.some((scheme) => scheme.id === source.activeSchemeId)
      ? source.activeSchemeId
      : schemes[0]?.id || "",
    schemes,
    speech: {
      strategy: {
        enabled: asBool(strategyRaw.enabled, DEFAULT_STRATEGY.enabled),
        codeMode: oneOf(strategyRaw.codeMode, ["announce", "skip", "read"], DEFAULT_STRATEGY.codeMode),
        technicalMode: oneOf(
          strategyRaw.technicalMode,
          ["pronoun", "literal", "skip"],
          DEFAULT_STRATEGY.technicalMode,
        ),
        skipUrls: asBool(strategyRaw.skipUrls, DEFAULT_STRATEGY.skipUrls),
        skipEmoji: asBool(strategyRaw.skipEmoji, DEFAULT_STRATEGY.skipEmoji),
        numberMode: oneOf(
          strategyRaw.numberMode,
          ["smart", "literal"],
          DEFAULT_STRATEGY.numberMode,
        ),
        paragraphPauseMs: numberInRange(
          strategyRaw.paragraphPauseMs,
          0,
          1200,
          DEFAULT_STRATEGY.paragraphPauseMs,
          { integer: true },
        ),
        sentencePauseMs: numberInRange(
          strategyRaw.sentencePauseMs,
          0,
          600,
          DEFAULT_STRATEGY.sentencePauseMs,
          { integer: true },
        ),
        emphasis: oneOf(
          strategyRaw.emphasis,
          ["off", "moderate", "strong"],
          DEFAULT_STRATEGY.emphasis,
        ),
        maxChars: numberInRange(strategyRaw.maxChars, 200, 50000, DEFAULT_STRATEGY.maxChars, {
          integer: true,
        }),
      },
      emotion: {
        enabled: asBool(emotionRaw.enabled, DEFAULT_EMOTION.enabled),
        intensity: numberInRange(emotionRaw.intensity, 0, 2, DEFAULT_EMOTION.intensity, {
          integer: true,
        }),
        sceneMode: oneOf(
          emotionRaw.sceneMode,
          ["auto", "chat", "work", "project", "study", "neutral"],
          DEFAULT_EMOTION.sceneMode,
        ),
      },
    },
    cache: {
      enabled: asBool(cacheRaw.enabled, DEFAULT_CACHE.enabled),
      maxMB: numberInRange(cacheRaw.maxMB, 20, 4000, DEFAULT_CACHE.maxMB, { integer: true }),
      maxAgeDays: numberInRange(cacheRaw.maxAgeDays, 1, 90, DEFAULT_CACHE.maxAgeDays, {
        integer: true,
      }),
      maxEntries: numberInRange(cacheRaw.maxEntries, 50, 20000, DEFAULT_CACHE.maxEntries, {
        integer: true,
      }),
    },
  };
}

function serializeScheme(scheme) {
  return {
    id: scheme.id,
    serviceId: scheme.serviceId,
    name: scheme.name,
    baseUrl: scheme.baseUrl,
    model: scheme.model,
    voice: scheme.voice,
    format: scheme.format,
    speed: scheme.speed === "" ? undefined : Number(scheme.speed),
    apiKey: scheme.apiKey || "",
    ...(scheme.clearApiKey ? { clearApiKey: true } : {}),
    language: scheme.language,
    emotion: scheme.emotion,
    pitch: scheme.pitch,
    volume: scheme.volume,
    languageBoost: scheme.languageBoost,
    instruction: scheme.instruction,
    outputFormat: scheme.outputFormat,
    enabled: scheme.enabled !== false,
  };
}

function serializeConfig(config) {
  return {
    autoSpeak: config.autoSpeak,
    stopOnSessionSwitch: config.stopOnSessionSwitch,
    speed: config.speed,
    maxChunkLength: config.maxChunkLength,
    selectionMode: config.selectionMode,
    activeSchemeId: config.activeSchemeId,
    schemes: config.schemes.map(serializeScheme),
    speech: {
      strategy: { ...config.speech.strategy },
      emotion: { ...config.speech.emotion },
    },
    cache: { ...config.cache },
  };
}

function clearSubmittedSecrets(snapshot) {
  const currentSchemes = new Map((state.config?.schemes || []).map((item) => [item.id, item]));
  for (const submitted of snapshot.schemes || []) {
    const current = currentSchemes.get(submitted.id);
    if (!current) continue;
    if (submitted.apiKey && current.apiKey === submitted.apiKey) {
      current.apiKey = "";
      current.hasApiKey = true;
    }
    if (submitted.clearApiKey) {
      current.clearApiKey = false;
      current.hasApiKey = false;
    }
  }
}

function markSaving() {
  saveState.textContent = "保存中…";
  saveState.dataset.state = "saving";
  saveState.removeAttribute("title");
  saveRetry.hidden = true;
}

function markSaved(text = "已保存") {
  saveState.textContent = text;
  saveState.dataset.state = "ok";
  saveState.removeAttribute("title");
  saveRetry.hidden = true;
}

function setPageError(message, mode = "save") {
  const text = asString(message).trim();
  pageErrorText.textContent = text;
  pageError.hidden = !text;
  errorMode = text ? mode : "";
  pageErrorRetry.textContent = mode === "load" ? "重新读取" : "重试保存";
}

function markFailed(message) {
  saveState.textContent = "保存失败";
  saveState.dataset.state = "error";
  saveRetry.hidden = false;
  setPageError(message, "save");
}

function touchConfig({ autoSpeak = false } = {}) {
  if (!state.config) return;
  editVersion += 1;
  if (autoSpeak) autoSpeakDirty = true;
  clearTimeout(saveTimer);
  markSaving();
  saveTimer = window.setTimeout(() => {
    saveLatest().catch(() => {});
  }, 500);
}

async function performSave(version) {
  markSaving();
  const autoSpeakValue = state.config.autoSpeak;
  const needsAutoSpeakSync = autoSpeakDirty;
  try {
    if (needsAutoSpeakSync && state.apiSupport.autoSpeak) {
      try {
        await request("/auto-speak", {
          method: "POST",
          body: JSON.stringify({ value: autoSpeakValue, enabled: autoSpeakValue }),
        });
      } catch (error) {
        if (isUnsupported(error)) {
          state.apiSupport.autoSpeak = false;
        } else {
          throw error;
        }
      }
    }

    const snapshot = serializeConfig(state.config);
    await request("/config", {
      method: "PUT",
      body: JSON.stringify({ config: snapshot }),
    });

    if (needsAutoSpeakSync && state.config.autoSpeak === autoSpeakValue) {
      autoSpeakDirty = false;
    }
    clearSubmittedSecrets(snapshot);
    savedVersion = Math.max(savedVersion, version);
    setPageError("");
    saveRetry.hidden = true;

    if (savedVersion < editVersion) {
      markSaving();
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        saveLatest().catch(() => {});
      }, 250);
    } else {
      markSaved();
    }
    return true;
  } catch (error) {
    markFailed(errorMessage(error));
    throw error;
  }
}

function saveLatest() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!state.config) {
    return Promise.reject(new Error("配置尚未读取完成。"));
  }
  if (saveInFlight) {
    const active = saveInFlight;
    return active.catch(() => {}).then(() => {
      if (savedVersion < editVersion || autoSpeakDirty) return saveLatest();
      return true;
    });
  }

  const version = editVersion;
  const run = performSave(version);
  saveInFlight = run;
  run.then(
    () => {
      if (saveInFlight === run) saveInFlight = null;
    },
    () => {
      if (saveInFlight === run) saveInFlight = null;
    },
  );
  return run;
}

function hasUnsavedChanges() {
  return Boolean(state.config) && (savedVersion < editVersion || autoSpeakDirty || saveTimer);
}

function setContentInteractive(enabled) {
  const main = document.querySelector(".settings-main");
  if (!main) return;
  main.inert = !enabled;
  main.setAttribute("aria-busy", String(!enabled));
}

function setSelectValue(select, value) {
  if (!select) return;
  const text = String(value ?? "");
  const hasOption = [...select.options].some((option) => option.value === text);
  select.value = hasOption ? text : select.options[0]?.value || "";
}

function fillSelect(select, items, selected) {
  if (!select) return;
  select.replaceChildren();
  for (const item of items) {
    const option = document.createElement("option");
    option.value = String(item.value ?? item.id ?? "");
    option.textContent = String(item.label ?? item.name ?? item.value ?? item.id ?? "");
    select.append(option);
  }
  const value = String(selected ?? "");
  if (value && !items.some((item) => String(item.value ?? item.id ?? "") === value)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `${value}（当前值）`;
    select.append(option);
  }
  setSelectValue(select, value);
}

function fillDatalist(datalist, items) {
  if (!datalist) return;
  datalist.replaceChildren();
  const seen = new Set();
  for (const item of items) {
    const value = String(item?.id ?? item?.value ?? item ?? "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const option = document.createElement("option");
    option.value = value;
    const label = String(item?.name ?? item?.displayName ?? item?.label ?? "").trim();
    if (label && label !== value) option.label = label;
    datalist.append(option);
  }
}

/**
 * 音色下拉。
 *
 * 以前用 `<input list>` + `<datalist>`，但 Chromium 的 datalist 会按输入框
 * 当前内容做前缀过滤：框里已经有 `mimo_default` 时，下拉只剩这一条，
 * 用户以为「没取到音色清单」。改成真正的 `<select>`，一展开就是全量。
 *
 * 末尾保留一个「自定义…」项，选中后露出文本框，兼容服务商返回清单里
 * 没有的音色 ID。
 */
const VOICE_CUSTOM_VALUE = "__custom__";

function fillVoiceSelect(select, voices, currentValue) {
  if (!select) return;
  const current = String(currentValue || "").trim();
  const seen = new Set();
  const options = [];
  for (const item of voices || []) {
    const value = String(item?.id ?? item?.value ?? item ?? "").trim();
    if (!value || seen.has(value) || value === VOICE_CUSTOM_VALUE) continue;
    seen.add(value);
    const label = String(item?.name ?? item?.displayName ?? item?.label ?? "").trim();
    options.push({ value, label: label && label !== value ? `${value} · ${label}` : value });
  }
  // 当前值不在清单里（旧方案、或服务商临时下架）时补进去，避免被静默改掉。
  if (current && !seen.has(current) && current !== VOICE_CUSTOM_VALUE) {
    options.unshift({ value: current, label: `${current}（当前）` });
  }
  options.push({ value: VOICE_CUSTOM_VALUE, label: "自定义音色 ID…" });
  fillSelect(select, options, current || options[0]?.value || VOICE_CUSTOM_VALUE);
  syncVoiceCustomVisibility();
}

function syncVoiceCustomVisibility() {
  const select = $("scheme-voice");
  const custom = $("scheme-voice-custom");
  if (!select || !custom) return;
  const isCustom = select.value === VOICE_CUSTOM_VALUE;
  custom.hidden = !isCustom;
  if (!isCustom) custom.value = "";
}

/** 当前生效的音色：选中「自定义…」时读文本框，否则读下拉。 */
function currentVoiceValue() {
  const select = $("scheme-voice");
  const custom = $("scheme-voice-custom");
  if (!select) return "";
  if (select.value === VOICE_CUSTOM_VALUE) return String(custom?.value || "").trim();
  return String(select.value || "").trim();
}

/** 把任意音色值写回下拉（必要时自动切到「自定义…」）。 */
function setVoiceValue(value) {
  const select = $("scheme-voice");
  const custom = $("scheme-voice-custom");
  if (!select) return;
  const target = String(value || "").trim();
  const hasOption = [...select.options].some((option) => option.value === target);
  if (target && hasOption) {
    select.value = target;
    syncVoiceCustomVisibility();
    return;
  }
  select.value = VOICE_CUSTOM_VALUE;
  syncVoiceCustomVisibility();
  if (custom) custom.value = target;
}

function createElement(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function createButton(text, className, onClick, options = {}) {
  const button = createElement("button", className, text);
  button.type = "button";
  if (options.title) button.title = options.title;
  if (options.disabled) button.disabled = true;
  button.addEventListener("click", onClick);
  return button;
}

function createSwitch(checked, label, onChange, options = {}) {
  const wrapper = createElement("label", "switch");
  if (options.title) wrapper.title = options.title;
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(checked);
  input.setAttribute("aria-label", label);
  input.disabled = options.disabled === true;
  input.addEventListener("change", onChange);
  const track = createElement("span", "switch-track");
  track.setAttribute("aria-hidden", "true");
  wrapper.append(input, track);
  return wrapper;
}

function setInlineStatus(element, message, tone = "") {
  if (!element) return;
  element.textContent = message || "";
  if (tone) element.dataset.state = tone;
  else delete element.dataset.state;
}

function setBadge(element, text, tone = "") {
  if (!element) return;
  element.textContent = text;
  element.classList.toggle("accent", tone === "accent");
  element.classList.toggle("warn", tone === "warn");
  element.classList.toggle("muted", tone === "muted");
}

function setDisabledReason(element, text) {
  if (!element) return;
  element.textContent = text || "";
  element.hidden = !text;
}

function setEmptyActionState(action, enabled, reason = "") {
  const trigger = document.querySelector(`[data-empty-action="${action}"]`);
  if (!trigger) return;
  trigger.hidden = !enabled;
  trigger.disabled = !enabled;
  trigger.title = enabled ? "" : reason;
}

function protocolOf(serviceId) {
  return state.protocolById.get(serviceId) || null;
}

function schemeDefaultsFor(serviceId) {
  const protocol = protocolOf(serviceId) || state.protocols[0];
  if (!protocol) return null;
  return {
    id: "",
    serviceId: protocol.id,
    name: protocol.label,
    baseUrl: protocol.defaultBaseUrl || "",
    model: protocol.defaultModel || "",
    voice: protocol.defaultVoice || protocol.voices?.[0]?.id || "",
    format: protocol.formats?.[0] || "mp3",
    speed: "",
    apiKey: "",
    hasApiKey: false,
    clearApiKey: false,
    language: protocol.defaultLanguage || (protocol.id === "vr-azure" ? "zh-CN" : ""),
    emotion: "",
    pitch: "",
    volume: "",
    languageBoost: "",
    instruction: "",
    outputFormat: protocol.defaultOutputFormat || (protocol.id === "vr-elevenlabs" ? "mp3_44100_128" : ""),
    enabled: true,
  };
}

function enabledSchemes() {
  return (state.config?.schemes || []).filter((scheme) => scheme.enabled);
}

function activeSchemeForPreview() {
  const schemes = enabledSchemes();
  return (
    schemes.find((scheme) => scheme.id === state.config?.activeSchemeId) ||
    schemes[0] ||
    null
  );
}

function schemeSummary(scheme) {
  const protocol = protocolOf(scheme.serviceId);
  return [protocol?.label || scheme.serviceId, scheme.model || "未填模型", scheme.voice || "未填音色"]
    .filter(Boolean)
    .join(" · ");
}

function renderSchemeAddState() {
  const button = $("add-scheme");
  const reason = $("add-scheme-reason");
  const ready = state.loaded && state.protocols.length > 0;
  button.disabled = !ready;
  button.title = ready ? "" : "后端未返回 TTS 协议清单，暂时无法添加。";
  setDisabledReason(
    reason,
    ready ? "" : state.loaded ? "后端未返回 TTS 协议清单，暂时无法添加模型。" : "正在读取协议清单…",
  );
  setEmptyActionState(
    "scheme",
    ready,
    state.loaded ? "后端未返回 TTS 协议清单，暂时无法添加模型。" : "正在读取协议清单…",
  );
}

function renderSchemes() {
  const host = $("schemes-list");
  const empty = $("schemes-empty");
  if (!host || !empty) return;
  host.replaceChildren();
  const schemes = state.config?.schemes || [];
  empty.hidden = schemes.length > 0;

  for (const scheme of schemes) {
    const active = scheme.id === state.config.activeSchemeId;
    const row = createElement("div", "entity-row");
    row.setAttribute("role", "listitem");
    row.dataset.inactive = String(!scheme.enabled);

    const main = createElement("div", "entity-main");
    const titleLine = createElement("div", "entity-title-line");
    const name = createElement("span", "entity-name", scheme.name);
    name.title = scheme.name;
    titleLine.append(name);
    if (active) {
      const badge = createElement("span", "badge accent", "默认");
      titleLine.append(badge);
    }
    if (!scheme.enabled) titleLine.append(createElement("span", "badge muted", "已停用"));
    if (!scheme.hasApiKey) titleLine.append(createElement("span", "badge warn", "未配置密钥"));

    const meta = createElement("p", "entity-meta", schemeSummary(scheme));
    meta.title = meta.textContent;
    main.append(titleLine, meta);

    const actions = createElement("div", "entity-actions");
    if (!active) {
      actions.append(
        createButton(
          "设为默认",
          "button tiny",
          () => {
            state.config.activeSchemeId = scheme.id;
            renderSchemes();
            renderPreview();
            touchConfig();
          },
          { disabled: !scheme.enabled, title: scheme.enabled ? "" : "先启用方案再设为默认" },
        ),
      );
    }
    actions.append(
      createSwitch(
        scheme.enabled,
        `启用 ${scheme.name}`,
        (event) => {
          scheme.enabled = event.target.checked;
          renderSchemes();
          renderPreview();
          touchConfig();
        },
      ),
    );

    const canEdit = Boolean(protocolOf(scheme.serviceId));
    const editButton = createButton(
      "编辑",
      "button tiny",
      () => openSchemeDialog(scheme.id),
      { disabled: !canEdit, title: canEdit ? "" : "协议清单中找不到这个协议，只能删除。" },
    );
    editButton.dataset.focusKey = `scheme:${scheme.id}`;
    actions.append(editButton, createButton("删除", "button tiny danger", () => deleteScheme(scheme.id)));

    row.append(main, actions);
    host.append(row);
  }

  renderSchemeAddState();
  renderPreview();
  renderGuideSummary();
  renderSidebar();
}

function sceneLabel(sceneMode) {
  return {
    auto: "自动判断",
    chat: "闲聊",
    work: "工作",
    project: "长程项目",
    study: "备考",
    neutral: "中性",
  }[sceneMode] || "自动判断";
}

function emotionLabel(emotion) {
  return {
    neutral: "中性",
    warm: "温暖",
    cheerful: "轻快",
    serious: "认真",
    concerned: "关切",
    curious: "好奇",
    calm: "平静",
  }[emotion] || "中性";
}

function emotionIntensityLabel(value) {
  return ["关闭", "温和", "明显"][Number(value)] || "温和";
}

function readNumberChinese(raw) {
  const text = String(raw);
  if (!/^\d+(?:\.\d+)?$/.test(text)) return text;
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  const units = ["", "十", "百", "千"];
  const bigUnits = ["", "万", "亿"];

  function underTenThousand(value) {
    let result = "";
    let pendingZero = false;
    const chars = String(value).split("");
    const length = chars.length;
    for (let index = 0; index < length; index += 1) {
      const digit = Number(chars[index]);
      const place = length - index - 1;
      if (digit === 0) {
        pendingZero = Boolean(result);
        continue;
      }
      if (pendingZero) result += "零";
      if (digit === 1 && place === 1 && !result) result += units[place];
      else result += `${digits[digit]}${units[place]}`;
      pendingZero = false;
    }
    return result;
  }

  function integerPart(value) {
    if (value === 0) return "零";
    let result = "";
    let rest = value;
    let groupIndex = 0;
    while (rest > 0) {
      const group = rest % 10000;
      if (group > 0) {
        result = `${underTenThousand(group)}${bigUnits[groupIndex]}${result}`;
      }
      rest = Math.floor(rest / 10000);
      groupIndex += 1;
    }
    return result || "零";
  }

  const [integer, decimal] = text.split(".");
  const integerValue = Number(integer);
  const integerText = integerPart(Number.isSafeInteger(integerValue) ? integerValue : 0);
  const decimalText = decimal
    ? `点${[...decimal].map((digit) => digits[Number(digit)]).join("")}`
    : "";
  return `${integerText}${decimalText}`;
}

function applyStrategyPreview(source) {
  if (!state.config) return { text: "", chunks: [], scene: "auto" };
  const strategy = state.config.speech.strategy;
  const emotion = state.config.speech.emotion;
  let text = String(source || "");

  if (state.config.selectionMode === "quotedOnly") {
    const matches = [...text.matchAll(/[“"「『]([^”"」』]+)[”"」』]/g)];
    text = matches.map((match) => match[1]).join("\n");
  } else if (state.config.selectionMode === "outsideParentheses") {
    text = text.replace(/[\(（][^\)）]*[\)）]/g, " ");
  } else if (state.config.selectionMode === "italicOnly") {
    const matches = [...text.matchAll(/(?:^|[^*])\*([^*\n]+)\*(?!\*)/g)];
    text = matches.map((match) => match[1]).join("\n");
  } else if (state.config.selectionMode === "nonItalic") {
    text = text.replace(/(?:^|[^*])\*([^*\n]+)\*(?!\*)/g, " ");
  }

  text = text.replace(/<(mood|thinking|analysis|reflection|tool|tools|actions?)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");

  if (strategy.enabled) {
    text = text.replace(/```([\w-]*)\s*\n([\s\S]*?)```/g, (_match, _language, code) => {
      if (strategy.codeMode === "skip") return " ";
      if (strategy.codeMode === "read") return code.replace(/^\s*[#/]{1,3}\s*/gm, "");
      return code.trim().split("\n").length > 6 ? " 一段较长的代码。 " : " 一段代码。 ";
    });
    text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
      const call = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(code.trim());
      return call ? `函数 ${call[1]}` : code;
    });
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt) => alt || " ");
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

    if (strategy.skipUrls) {
      text = text.replace(EMAIL_RE, "邮箱地址");
      text = text.replace(URL_RE, "链接");
    }
    if (strategy.skipEmoji) text = text.replace(EMOJI_RE, " ");

    if (strategy.technicalMode === "skip") {
      text = text
        .replace(UUID_RE, " ")
        .replace(HASH_RE, " ")
        .replace(/(?:[A-Za-z]:\\|\/)[^\s`"'，。；、）)]{2,}/g, " ");
    } else if (strategy.technicalMode === "pronoun") {
      text = text.replace(UUID_RE, "编号");
      text = text.replace(HASH_RE, (match, offset, whole) =>
        /提交号\s*$/.test(whole.slice(0, offset)) ? "" : "提交号",
      );
      text = text.replace(/(?:[A-Za-z]:\\|\/)[^\s`"'，。；、）)]{2,}/g, (match) => {
        const file = match.split(/[\\/]/).filter(Boolean).pop() || "";
        return file ? `路径 ${file}` : "路径";
      });
      text = text.replace(/\b[A-Za-z0-9+/=_-]{16,}\b/g, (token) =>
        /[A-Za-z]/.test(token) && /\d/.test(token) ? "一段标识" : token,
      );
    }

    if (strategy.numberMode === "smart") {
      text = text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_match, year, month, day) => {
        return `${readNumberChinese(year)}年${readNumberChinese(month)}月${readNumberChinese(day)}日`;
      });
      text = text.replace(/(\d+(?:\.\d+)?)%/g, (_match, value) => `百分之${readNumberChinese(value)}`);
      text = text.replace(/(\d+(?:\.\d+)?)\s*°C/gi, (_match, value) => `${readNumberChinese(value)}摄氏度`);
      text = text.replace(/(\d+(?:\.\d+)?)\s*MB\b/gi, (_match, value) => `${readNumberChinese(value)}兆`);
      text = text.replace(/(\d+(?:\.\d+)?)\s*s\b/gi, (_match, value) => `${readNumberChinese(value)}秒`);
    }

    text = text
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d+[.)]\s+/gm, "")
      .replace(/[*_~]{1,3}/g, "")
      .replace(/\|/g, "，");
  }

  text = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/，{2,}/g, "，")
    .replace(/[ \t]+([，。！？、；：])/g, "$1")
    .trim();

  const scene =
    emotion.sceneMode === "auto"
      ? /[？?]|好奇|试试|怎么/.test(text)
        ? "curious"
        : /晚安|辛苦|陪|抱抱/.test(text)
          ? "chat"
          : /注意|必须|警告|失败/.test(text)
            ? "work"
            : "neutral"
      : emotion.sceneMode;
  return { text, chunks: splitPreviewChunks(text), scene };
}

function splitPreviewChunks(text) {
  if (!text) return [];
  const max = Math.max(40, Number(state.config?.maxChunkLength) || 220);
  const sentences =
    text.match(/[^。！？!?；;\n]+[。！？!?；;]?/g)?.map((item) => item.trim()).filter(Boolean) || [text];
  const chunks = [];
  let current = "";

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const sentence of sentences) {
    const limit = chunks.length === 0 ? Math.min(48, max) : max;
    if (!current && sentence.length > limit) {
      let rest = sentence;
      while (rest.length > limit) {
        chunks.push(rest.slice(0, limit).trim());
        rest = rest.slice(limit).trim();
      }
      current = rest;
      continue;
    }
    if ((current + sentence).length <= limit) {
      current += sentence;
    } else {
      flush();
      const nextLimit = chunks.length === 0 ? Math.min(48, max) : max;
      if (sentence.length > nextLimit) {
        let rest = sentence;
        while (rest.length > nextLimit) {
          chunks.push(rest.slice(0, nextLimit).trim());
          rest = rest.slice(nextLimit).trim();
        }
        current = rest;
      } else {
        current = sentence;
      }
    }
  }
  flush();
  return chunks.filter(Boolean);
}

function detectEmotion(chunk, fallbackScene) {
  if (/抱歉|遗憾|担心|失败|可惜/.test(chunk)) return "concerned";
  if (/注意|必须|警告|重要|安全/.test(chunk)) return "serious";
  if (/哈哈|开心|太好了|恭喜|！/.test(chunk)) return "cheerful";
  if (/晚安|辛苦|抱抱|陪|温暖/.test(chunk)) return "warm";
  if (/[？?]|怎么|为什么|试试/.test(chunk)) return "curious";
  if (fallbackScene === "chat") return "warm";
  if (fallbackScene === "study") return "calm";
  return chunk.length > 80 ? "calm" : "neutral";
}

function renderPreview() {
  if (!state.config) return;
  const input = $("preview-input");
  const output = $("preview-output");
  const empty = $("preview-empty");
  const count = $("preview-chunk-count");
  const sceneNote = $("preview-scene-note");
  const emotions = $("preview-emotions");
  const play = $("preview-play");
  const playNote = $("preview-play-note");
  const error = $("preview-error");
  if (!input || !output || !empty || !count || !sceneNote || !emotions || !play || !playNote || !error) {
    return;
  }

  const preview = applyStrategyPreview(input.value);
  output.textContent = preview.chunks.join("\n\n");
  output.hidden = preview.chunks.length === 0;
  empty.hidden = preview.chunks.length > 0;
  count.textContent = `${preview.chunks.length} 段 · ${preview.text.length} 字`;
  const emotion = state.config.speech.emotion;
  const sceneText =
    emotion.sceneMode === "auto"
      ? `自动判断（预览：${sceneLabel(preview.scene)}）`
      : sceneLabel(emotion.sceneMode);
  sceneNote.textContent = `情绪：${sceneText} · ${
    emotion.enabled ? `强度 ${emotionIntensityLabel(emotion.intensity)}` : "已关闭"
  }`;

  emotions.replaceChildren();
  for (let index = 0; index < preview.chunks.length; index += 1) {
    const emotionTag = emotion.enabled
      ? detectEmotion(preview.chunks[index], preview.scene)
      : "neutral";
    const chip = createElement("span", "chip", `${index + 1} · ${emotionLabel(emotionTag)}`);
    if (emotionTag === "warm" || emotionTag === "cheerful") chip.dataset.tone = "warm";
    if (index === 0) chip.dataset.tone = chip.dataset.tone || "accent";
    emotions.append(chip);
  }

  const scheme = activeSchemeForPreview();
  const canPlay = Boolean(scheme && preview.chunks.length && !state.previewBusy && state.apiSupport.test);
  play.disabled = !canPlay;
  play.textContent = state.previewBusy ? "合成中…" : "试听第一段";
  if (!scheme) {
    play.title = "先在「服务」里添加并启用一个语音合成模型。";
    playNote.textContent = "还没有可用的语音合成方案。";
  } else if (!preview.chunks.length) {
    play.title = "当前策略下没有可朗读的文字。";
    playNote.textContent = "当前策略下没有可朗读的文字。";
  } else if (!state.apiSupport.test) {
    play.title = "后端未提供 /test 合成试听接口。";
    playNote.textContent = "当前后端没有提供试听接口。";
  } else {
    play.title = "";
    playNote.textContent = `使用「${scheme.name}」实际合成第一段。`;
  }
}

async function runPreviewTest() {
  if (state.previewBusy) return;
  const input = $("preview-input");
  const scheme = activeSchemeForPreview();
  const preview = applyStrategyPreview(input?.value || "");
  const firstChunk = preview.chunks[0];
  const error = $("preview-error");
  const audio = $("preview-audio");
  if (!scheme || !firstChunk || !state.apiSupport.test) return;

  state.previewBusy = true;
  if (error) error.hidden = true;
  renderPreview();
  try {
    const data = await request("/test", {
      method: "POST",
      body: JSON.stringify({ scheme: scheme.id, text: firstChunk }),
    });
    if (!data.audio) throw new Error(data.error || "服务没有返回音频。");
    audio.src = `data:${data.mime || "audio/mp3"};base64,${data.audio}`;
    audio.hidden = false;
    try {
      await audio.play();
    } catch {
      if (error) {
        error.textContent = "音频已生成，但浏览器拒绝播放；请点下方播放器手动播放。";
        error.hidden = false;
      }
    }
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.test = false;
    if (error) {
      error.textContent = isUnsupported(failure)
        ? "后端未提供 /test 合成试听接口。"
        : errorMessage(failure);
      error.hidden = false;
    }
  } finally {
    state.previewBusy = false;
    renderPreview();
  }
}

function renderSpeechControls() {
  if (!state.config) return;
  const config = state.config;
  const strategy = config.speech.strategy;
  const emotion = config.speech.emotion;
  $("auto-speak").checked = config.autoSpeak;
  $("stop-on-switch").checked = config.stopOnSessionSwitch;
  $("global-speed").value = String(config.speed);
  $("global-speed-value").textContent = `${config.speed.toFixed(2)}×`;
  $("max-chunk").value = String(config.maxChunkLength);
  setSelectValue($("selection-mode"), config.selectionMode);
  $("strategy-enabled").checked = strategy.enabled;
  setSelectValue($("strategy-code"), strategy.codeMode);
  setSelectValue($("strategy-technical"), strategy.technicalMode);
  setSelectValue($("strategy-numbers"), strategy.numberMode);
  setSelectValue($("strategy-emphasis"), strategy.emphasis);
  $("strategy-paragraph-pause").value = String(strategy.paragraphPauseMs);
  $("strategy-sentence-pause").value = String(strategy.sentencePauseMs);
  $("strategy-urls").checked = strategy.skipUrls;
  $("strategy-emoji").checked = strategy.skipEmoji;
  $("emotion-enabled").checked = emotion.enabled;
  $("emotion-intensity").value = String(emotion.intensity);
  $("emotion-intensity-value").textContent = emotionIntensityLabel(emotion.intensity);
  setSelectValue($("emotion-scene"), emotion.sceneMode);
  renderPersona();
  renderPreview();
}

/** 性格与搞怪：只有「自定义」才显示文本框。 */
function renderPersona() {
  const persona = state.config?.speech?.persona || { mode: "", custom: "", quirk: "off" };
  setSelectValue($("persona-mode"), persona.mode || "");
  setSelectValue($("persona-quirk"), persona.quirk || "off");
  const custom = $("persona-custom");
  if (custom) custom.value = persona.custom || "";
  const field = $("persona-custom-field");
  if (field) field.hidden = persona.mode !== "custom";
}

function populateFormatOptions(protocol, selected) {
  const formats = protocol?.formats?.length ? protocol.formats : ["mp3", "wav", "pcm"];
  fillSelect(
    $("scheme-format"),
    formats.map((format) => ({ value: format, label: format.toUpperCase() })),
    selected || formats[0],
  );
}

function syncSchemeFieldVisibility(protocol) {
  const fields = new Set(protocol?.fields || []);
  $("scheme-language-field").hidden = !fields.has("language");
  $("scheme-emotion-field").hidden = !fields.has("emotion");
  $("scheme-pitch-field").hidden = !fields.has("pitch");
  $("scheme-volume-field").hidden = !fields.has("volume");
  $("scheme-language-boost-field").hidden = !fields.has("languageBoost");
  $("scheme-instruction-field").hidden = !fields.has("instruction");
  $("scheme-output-format-field").hidden = !fields.has("outputFormat");
}

function syncSchemeProtocolUi() {
  const dialog = state.schemeDialog;
  if (!dialog) return;
  const protocol = protocolOf($("scheme-protocol").value);
  const hint = $("scheme-protocol-hint");
  const defaultSpeed = protocol?.speed || [0.25, 4];
  $("scheme-speed").min = String(defaultSpeed[0]);
  $("scheme-speed").max = String(defaultSpeed[1]);
  hint.textContent = protocol?.hint || (protocol ? "" : "协议清单中找不到这个协议。");
  $("scheme-base-url").placeholder = protocol?.defaultBaseUrl || "https://…";
  $("scheme-model").placeholder = protocol?.defaultModel || "模型 ID";
  $("scheme-protocol").disabled = !protocol;

  populateFormatOptions(protocol, dialog.draft.format || $("scheme-format").value);
  syncSchemeFieldVisibility(protocol);
  fillDatalist($("scheme-models"), protocol?.models || []);
  fillVoiceSelect(
    $("scheme-voice"),
    dialog.voices.length ? dialog.voices : protocol?.voices || [],
    currentVoiceValue() || dialog.draft.voice || protocol?.defaultVoice || "",
  );
  $("scheme-voice-status").textContent = dialog.voices.length
    ? `已获取 ${dialog.voices.length} 个音色`
    : protocol?.voices?.length
      ? `内置 ${protocol.voices.length} 个音色；点「获取」可向服务商取完整清单`
      : "";

  const keyState = $("scheme-key-state");
  keyState.textContent = dialog.draft.hasApiKey ? "已配置" : "未配置";
  keyState.classList.toggle("accent", dialog.draft.hasApiKey);
  $("scheme-api-key").placeholder = dialog.draft.hasApiKey
    ? "已配置；留空不修改"
    : "sk-…";
  $("scheme-key-hint").textContent = dialog.draft.hasApiKey
    ? "密钥已配置。留空保存会沿用旧密钥；输入新值会覆盖。获取模型或音色清单若需要鉴权，请临时输入密钥。"
    : "密钥只保存在本机，不会进入对话记录。";

  const modelsUnsupported = !state.apiSupport.models;
  const voicesUnsupported = !state.apiSupport.voices;
  $("scheme-fetch-models").disabled = modelsUnsupported;
  $("scheme-fetch-voices").disabled = voicesUnsupported;
  $("scheme-fetch-models").title = modelsUnsupported ? "后端未提供 /models 接口。" : "";
  $("scheme-fetch-voices").title = voicesUnsupported ? "后端未提供 /voices 接口。" : "";
  $("scheme-fetch-status").textContent = modelsUnsupported
    ? "当前后端未提供模型列表接口，请手动填写模型 ID。"
    : voicesUnsupported
      ? "当前后端未提供音色列表接口，请手动填写音色 ID。"
      : "";
  const preview = $("scheme-voice-preview");
  const previewStatus = $("scheme-preview-status");
  if (preview) {
    const canPreview = Boolean(dialog.editingId && state.apiSupport.test);
    preview.disabled = !canPreview || dialog.previewBusy;
    preview.setAttribute("aria-label", dialog.previewBusy ? "正在试听音色" : "试听音色");
    preview.title = dialog.previewBusy
      ? ""
      : !dialog.editingId
        ? "先保存方案，再用已保存的参数试听音色。"
        : !state.apiSupport.test
          ? "后端未提供 /test 试听接口。"
          : "使用已保存的方案参数试听第一段文案；修改后请先保存。";
    if (!dialog.editingId) previewStatus.textContent = "保存后可试听";
  }
}

function applySchemeDefaults(protocolId) {
  const dialog = state.schemeDialog;
  const defaults = schemeDefaultsFor(protocolId);
  if (!dialog || !defaults) return;
  dialog.draft = {
    ...dialog.draft,
    ...defaults,
    id: dialog.draft.id,
    clearApiKey: Boolean(dialog.draft.hasApiKey || dialog.draft.clearApiKey),
    apiKey: "",
    hasApiKey: false,
  };
  dialog.voices = [];
  $("scheme-name").value = defaults.name;
  $("scheme-base-url").value = defaults.baseUrl;
  $("scheme-model").value = defaults.model;
  setVoiceValue(defaults.voice);
  $("scheme-language").value = defaults.language;
  $("scheme-emotion").value = defaults.emotion;
  $("scheme-instruction").value = defaults.instruction;
  $("scheme-output-format").value = defaults.outputFormat;
  $("scheme-api-key").value = "";
  $("scheme-api-key").type = "password";
  $("scheme-key-toggle").textContent = "显示";
  $("scheme-speed-follow").checked = true;
  $("scheme-speed").value = "";
  $("scheme-speed").disabled = true;
  syncSchemeProtocolUi();
}

function openSchemeDialog(schemeId) {
  const existing = schemeId
    ? (state.config?.schemes || []).find((item) => item.id === schemeId)
    : null;
  const protocol = existing ? protocolOf(existing.serviceId) : state.protocols[0];
  if (!protocol || (schemeId && !existing)) return;

  const draft = existing
    ? { ...existing, id: existing.id }
    : { ...schemeDefaultsFor(protocol.id), id: "" };
  state.schemeDialog = {
    editingId: existing?.id || null,
    originalServiceId: draft.serviceId,
    returnFocusKey: focusKeyOf(document.activeElement),
    draft,
    voices: [],
    busyModels: false,
    busyVoices: false,
    previewBusy: false,
  };

  fillSelect(
    $("scheme-protocol"),
    state.protocols.map((item) => ({ value: item.id, label: item.label })),
    draft.serviceId,
  );
  $("scheme-dialog-title").textContent = existing ? "编辑模型" : "添加模型";
  $("scheme-name").value = draft.name;
  $("scheme-base-url").value = draft.baseUrl;
  $("scheme-model").value = draft.model;
  setVoiceValue(draft.voice);
  $("scheme-language").value = draft.language;
  $("scheme-emotion").value = draft.emotion;
  $("scheme-pitch").value = draft.pitch;
  $("scheme-volume").value = draft.volume;
  $("scheme-language-boost").value = draft.languageBoost;
  $("scheme-instruction").value = draft.instruction;
  $("scheme-output-format").value = draft.outputFormat;
  $("scheme-api-key").value = "";
  $("scheme-api-key").type = "password";
  $("scheme-key-toggle").textContent = "显示";
  $("scheme-speed-follow").checked = draft.speed === "";
  $("scheme-speed").value = draft.speed === "" ? "" : String(draft.speed);
  $("scheme-speed").disabled = draft.speed === "";
  $("scheme-delete").hidden = !existing;
  $("scheme-delete").disabled = false;
  $("scheme-error").hidden = true;
  $("scheme-error").textContent = "";
  setInlineStatus($("scheme-preview-status"), existing ? "" : "保存后可试听");
  $("scheme-preview-audio").hidden = true;
  $("scheme-preview-audio").removeAttribute("src");
  syncSchemeProtocolUi();
  rememberDialogFocus();
  $("scheme-dialog").showModal();
  focusDialogTitle("scheme-dialog-title");
}

function readSchemeDialog() {
  const dialog = state.schemeDialog;
  const protocol = protocolOf($("scheme-protocol").value);
  if (!dialog || !protocol) throw new Error("请选择一个可用协议。");
  const typedApiKey = $("scheme-api-key").value.trim();
  const apiKey = typedApiKey || asString(dialog.draft.apiKey).trim();
  const speedText = $("scheme-speed").value.trim();
  const speed =
    $("scheme-speed-follow").checked || !speedText
      ? ""
      : numberInRange(speedText, protocol.speed?.[0] ?? 0.25, protocol.speed?.[1] ?? 4, 1);
  return {
    ...dialog.draft,
    serviceId: protocol.id,
    name: $("scheme-name").value.trim() || protocol.label,
    baseUrl: $("scheme-base-url").value.trim(),
    model: $("scheme-model").value.trim(),
    voice: currentVoiceValue(),
    format: $("scheme-format").value || protocol.formats?.[0] || "mp3",
    speed,
    language: $("scheme-language").value.trim(),
    emotion: $("scheme-emotion").value.trim(),
    pitch: $("scheme-pitch").value.trim(),
    volume: $("scheme-volume").value.trim(),
    languageBoost: $("scheme-language-boost").value.trim(),
    instruction: $("scheme-instruction").value.trim(),
    outputFormat: $("scheme-output-format").value.trim(),
    apiKey,
    hasApiKey: Boolean(apiKey) || dialog.draft.hasApiKey,
    clearApiKey: Boolean(
      dialog.draft.clearApiKey && !typedApiKey && protocol.id !== dialog.originalServiceId,
    ),
  };
}

async function submitScheme(event) {
  event.preventDefault();
  const dialog = state.schemeDialog;
  const error = $("scheme-error");
  const save = $("scheme-save");
  if (!dialog || !state.config) return;
  error.hidden = true;

  let next;
  try {
    next = readSchemeDialog();
  } catch (failure) {
    error.textContent = errorMessage(failure);
    error.hidden = false;
    return;
  }
  if (!next.name) {
    error.textContent = "请给这个模型起一个名字。";
    error.hidden = false;
    return;
  }

  const schemes = [...state.config.schemes];
  let id = dialog.editingId;
  if (id) {
    const index = schemes.findIndex((item) => item.id === id);
    if (index >= 0) schemes[index] = { ...schemes[index], ...next, id };
  } else {
    id = makeId("sch");
    schemes.push({ ...next, id, enabled: true });
    dialog.editingId = id;
    $("scheme-delete").hidden = false;
  }
  state.config.schemes = schemes;
  if (!state.config.activeSchemeId) state.config.activeSchemeId = id;
  dialog.draft = { ...next, id };

  save.disabled = true;
  save.textContent = "保存中…";
  touchConfig();
  try {
    await saveLatest();
    const returnFocusKey = dialog.returnFocusKey;
    $("scheme-dialog").close();
    markSaved();
    renderSchemes();
    focusByKey(returnFocusKey);
  } catch (failure) {
    error.textContent = errorMessage(failure);
    error.hidden = false;
  } finally {
    save.disabled = false;
    save.textContent = "保存方案";
  }
}

async function deleteScheme(schemeId, { fromDialog = false } = {}) {
  const scheme = (state.config?.schemes || []).find((item) => item.id === schemeId);
  if (!scheme) return;
  const confirmed = await askConfirm({
    title: "删除语音方案",
    message: `删除「${scheme.name}」？它也会从 Hana 的语音合成列表里消失。`,
    confirmLabel: "删除",
  });
  if (!confirmed) return;

  state.config.schemes = state.config.schemes.filter((item) => item.id !== schemeId);
  if (state.config.activeSchemeId === schemeId) {
    state.config.activeSchemeId = state.config.schemes[0]?.id || "";
  }
  renderSchemes();
  touchConfig();
  try {
    await saveLatest();
    markSaved();
    if (fromDialog && $("scheme-dialog").open) $("scheme-dialog").close();
  } catch (failure) {
    if (fromDialog) {
      const error = $("scheme-error");
      error.textContent = errorMessage(failure);
      error.hidden = false;
    }
  }
}

async function fetchSchemeModels() {
  const dialog = state.schemeDialog;
  const button = $("scheme-fetch-models");
  if (!dialog || dialog.busyModels) return;
  const protocol = protocolOf($("scheme-protocol").value);
  const baseUrl = $("scheme-base-url").value.trim() || protocol?.defaultBaseUrl || "";
  const error = $("scheme-error");
  error.hidden = true;
  if (!baseUrl) {
    error.textContent = "先填接口地址，才能获取模型列表。";
    error.hidden = false;
    return;
  }

  dialog.busyModels = true;
  button.disabled = true;
  button.textContent = "获取中…";
  try {
    const data = await request(
      "/models",
      {
        method: "POST",
        body: JSON.stringify({
          serviceId: $("scheme-protocol").value,
          baseUrl,
          apiKey: $("scheme-api-key").value.trim(),
        }),
      },
      { tolerateError: true },
    );
    const models = (Array.isArray(data.models) ? data.models : [])
      .map((item) =>
        typeof item === "string"
          ? { id: item, name: item }
          : { id: String(item?.id || item?.model || ""), name: String(item?.name || item?.id || "") },
      )
      .filter((item) => item.id);
    if (!models.length) {
      error.textContent = data.error
        ? `没取到模型列表（${data.error}），可以直接手填模型 ID。`
        : "这个服务没有返回模型列表，可以直接手填模型 ID。";
      error.hidden = false;
      return;
    }
    fillDatalist($("scheme-models"), models);
    if (!$("scheme-model").value.trim()) $("scheme-model").value = models[0].id;
    button.textContent = `已取 ${models.length} 个`;
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.models = false;
    error.textContent = isUnsupported(failure)
      ? "后端未提供 /models 模型列表接口。"
      : errorMessage(failure);
    error.hidden = false;
  } finally {
    dialog.busyModels = false;
    button.disabled = !state.apiSupport.models;
    if (button.textContent === "获取中…") button.textContent = "获取";
  }
}

async function fetchSchemeVoices() {
  const dialog = state.schemeDialog;
  const button = $("scheme-fetch-voices");
  if (!dialog || dialog.busyVoices) return;
  const protocol = protocolOf($("scheme-protocol").value);
  const status = $("scheme-voice-status");
  const error = $("scheme-error");
  error.hidden = true;

  dialog.busyVoices = true;
  button.disabled = true;
  button.textContent = "获取中…";
  status.textContent = "正在向服务商获取音色清单…";
  try {
    const data = await request(
      "/voices",
      {
        method: "POST",
        body: JSON.stringify({
          serviceId: $("scheme-protocol").value,
          baseUrl: $("scheme-base-url").value.trim() || protocol?.defaultBaseUrl || "",
          model: $("scheme-model").value.trim(),
          apiKey: $("scheme-api-key").value.trim(),
        }),
      },
      { tolerateError: true },
    );
    const voices = (Array.isArray(data.voices) ? data.voices : [])
      .map((item) =>
        typeof item === "string"
          ? { id: item, displayName: item }
          : {
              id: String(item?.id || ""),
              displayName: String(item?.displayName || item?.name || item?.id || ""),
              language: asString(item?.language),
            },
      )
      .filter((item) => item.id);
    if (!voices.length) {
      status.textContent = data.error
        ? `没取到音色：${data.error}。可以直接手填音色 ID。`
        : "没取到音色，可以直接手填音色 ID。";
      if (data.error) error.textContent = data.error;
      error.hidden = !data.error;
      return;
    }
    dialog.voices = voices;
    fillVoiceSelect($("scheme-voice"), voices, currentVoiceValue() || voices[0].id);
    status.textContent = data.source
      ? `已获取 ${voices.length} 个音色（来源：${data.source}）`
      : `已获取 ${voices.length} 个音色`;
    if (data.error) {
      error.textContent = `没能向服务商取到清单（${data.error}），当前显示内置音色。`;
      error.hidden = false;
    }
    button.textContent = "重新获取";
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.voices = false;
    status.textContent = isUnsupported(failure)
      ? "后端未提供 /voices 接口。"
      : `获取失败：${errorMessage(failure)}`;
    error.textContent = status.textContent;
    error.hidden = false;
  } finally {
    dialog.busyVoices = false;
    button.disabled = !state.apiSupport.voices;
    if (button.textContent === "获取中…") button.textContent = "获取";
  }
}

async function previewSchemeVoice() {
  const dialog = state.schemeDialog;
  if (!dialog || dialog.previewBusy || !state.apiSupport.test) return;
  if (!dialog.editingId) {
    setInlineStatus($("scheme-preview-status"), "先保存方案，再试听音色。", "error");
    return;
  }
  const scheme = (state.config?.schemes || []).find((item) => item.id === dialog.editingId);
  if (!scheme) {
    setInlineStatus($("scheme-preview-status"), "找不到已保存的方案，请重新打开。", "error");
    return;
  }
  const status = $("scheme-preview-status");
  const audio = $("scheme-preview-audio");
  dialog.previewBusy = true;
  syncSchemeProtocolUi();
  setInlineStatus(status, "正在合成音色试听…");
  try {
    const previewText =
      applyStrategyPreview($("preview-input")?.value || "").chunks[0] ||
      "你好，这是一段音色试听，听听语速和语气是否合适。";
    const data = await request("/test", {
      method: "POST",
      body: JSON.stringify({
        scheme: scheme.id,
        text: previewText,
      }),
    });
    if (!data.audio) throw new Error(data.error || "服务没有返回音频。");
    audio.src = `data:${data.mime || "audio/mp3"};base64,${data.audio}`;
    audio.hidden = false;
    try {
      await audio.play();
      setInlineStatus(status, "试听使用已保存参数；修改后请先保存。", "ok");
    } catch {
      setInlineStatus(status, "音频已生成，请用下方播放器手动播放。", "");
    }
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.test = false;
    setInlineStatus(
      status,
      isUnsupported(failure) ? "后端未提供 /test 试听接口。" : errorMessage(failure),
      "error",
    );
  } finally {
    dialog.previewBusy = false;
    syncSchemeProtocolUi();
  }
}

function focusKeyOf(element) {
  if (!(element instanceof HTMLElement)) return "";
  if (element.id) return `#${element.id}`;
  return element.dataset.focusKey || "";
}

function focusByKey(key) {
  if (!key) return;
  const target = key.startsWith("#")
    ? document.getElementById(key.slice(1))
    : document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
  if (target?.isConnected) target.focus({ preventScroll: true });
}

function rememberDialogFocus() {
  const active = document.activeElement;
  dialogReturnFocus =
    active instanceof HTMLElement && !active.closest("dialog")
      ? { element: active, key: focusKeyOf(active) }
      : null;
}

function restoreDialogFocus() {
  const record = dialogReturnFocus;
  dialogReturnFocus = null;
  if (!record) return;
  if (record.element?.isConnected) record.element.focus({ preventScroll: true });
  else focusByKey(record.key);
}

function focusDialogTitle(id) {
  const title = $(id);
  if (!title) return;
  title.focus({ preventScroll: true });
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

function formatDate(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "2-digit",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return "—";
  }
}

function renderCache() {
  if (!state.config) return;
  $("cache-enabled").checked = state.config.cache.enabled;
  $("cache-max-mb").value = String(state.config.cache.maxMB);
  $("cache-max-age").value = String(state.config.cache.maxAgeDays);
  $("cache-files").textContent = state.hasCacheStats ? String(state.cacheStats.files) : "—";
  $("cache-size").textContent = state.hasCacheStats ? formatBytes(state.cacheStats.bytes) : "—";
  $("cache-oldest").textContent = state.hasCacheStats ? formatDate(state.cacheStats.oldestMs) : "—";
  $("cache-newest").textContent = state.hasCacheStats ? formatDate(state.cacheStats.newestMs) : "—";
  const hitRate = state.hasCacheStats ? state.cacheStats.hitRate : null;
  const hitRateValue = $("cache-hit-rate");
  const hitRateDetail = $("cache-hit-rate-detail");
  const hitRateMetric = $("cache-hit-rate-metric");
  hitRateValue.textContent =
    Number.isFinite(hitRate) ? `${hitRate >= 10 ? hitRate.toFixed(0) : hitRate.toFixed(1)}%` : "—";
  const parts = [];
  const titleParts = [];
  if (Number.isFinite(state.cacheStats.hits) && Number.isFinite(state.cacheStats.misses)) {
    const hitText = `${state.cacheStats.hits} 命中 · ${state.cacheStats.misses} 未命中`;
    parts.push(hitText);
    titleParts.push(hitText);
  }
  if (Number.isFinite(state.cacheStats.memoryHits) || Number.isFinite(state.cacheStats.diskHits)) {
    titleParts.push(
      `内存 ${Number.isFinite(state.cacheStats.memoryHits) ? state.cacheStats.memoryHits : "—"} · 磁盘 ${
        Number.isFinite(state.cacheStats.diskHits) ? state.cacheStats.diskHits : "—"
      }`,
    );
  }
  hitRateDetail.textContent = parts.join(" · ");
  hitRateMetric.title = Number.isFinite(hitRate)
    ? `缓存命中率${titleParts.length ? `：${titleParts.join("，")}` : ""}`
    : "后端未返回命中率统计。";
  const unsupported = !state.apiSupport.cachePrune;
  $("cache-prune").disabled = state.cacheBusy || unsupported;
  $("cache-clear").disabled = state.cacheBusy || !state.apiSupport.cacheClear;
  $("cache-prune").title = unsupported ? "后端未提供缓存清理接口。" : "";
  $("cache-clear").title = !state.apiSupport.cacheClear ? "后端未提供缓存清空接口。" : "";
  renderSidebar();
}

async function refreshCacheStats({ quiet = false } = {}) {
  if (!state.apiSupport.cacheStats) {
    if (!quiet || !state.hasCacheStats) {
      setInlineStatus($("cache-status"), "后端未提供缓存统计接口。", "error");
    }
    renderCache();
    return;
  }
  try {
    const data = await request("/cache-stats");
    state.cacheStats = normalizeStats(data);
    state.hasCacheStats = true;
    state.apiSupport.cacheStats = true;
    renderCache();
  } catch (failure) {
    if (isUnsupported(failure)) {
      state.apiSupport.cacheStats = false;
      state.apiSupport.cachePrune = false;
      state.apiSupport.cacheClear = false;
    }
    if (!quiet || !state.hasCacheStats) {
      setInlineStatus(
        $("cache-status"),
        isUnsupported(failure) ? "后端未提供缓存统计接口。" : errorMessage(failure),
        "error",
      );
    }
    renderCache();
  }
}

async function runCacheAction(action) {
  if (state.cacheBusy || !state.config) return;
  if (action === "clear") {
    const confirmed = await askConfirm({
      title: "清空音频缓存",
      message: "删除缓存目录里的所有音频？已有配置和密钥不会受影响。",
      confirmLabel: "清空",
    });
    if (!confirmed) return;
  }
  if (action === "prune" && !state.apiSupport.cachePrune) return;
  if (action === "clear" && !state.apiSupport.cacheClear) return;

  state.cacheBusy = true;
  renderCache();
  setInlineStatus($("cache-status"), action === "clear" ? "正在清空…" : "正在清理…");
  try {
    const data = await request(action === "clear" ? "/cache-clear" : "/cache-prune", {
      method: "POST",
      body: JSON.stringify({
        maxMB: state.config.cache.maxMB,
        maxAgeDays: state.config.cache.maxAgeDays,
      }),
    });
    if (data.stats) {
      state.cacheStats = normalizeStats(data.stats);
      state.hasCacheStats = true;
    } else {
      await refreshCacheStats({ quiet: true });
    }
    setInlineStatus(
      $("cache-status"),
      action === "clear" ? "缓存已清空。" : "已按当前上限清理。",
      "ok",
    );
  } catch (failure) {
    if (isUnsupported(failure)) {
      if (action === "clear") state.apiSupport.cacheClear = false;
      else state.apiSupport.cachePrune = false;
    }
    setInlineStatus(
      $("cache-status"),
      isUnsupported(failure)
        ? `后端未提供缓存${action === "clear" ? "清空" : "清理"}接口。`
        : errorMessage(failure),
      "error",
    );
  } finally {
    state.cacheBusy = false;
    renderCache();
  }
}

function patchUi(kind) {
  const byKind = {
    icon: {
      badge: $("patch-icon-badge"),
      message: $("patch-icon-message"),
      apply: $("patch-icon-apply"),
      restore: $("patch-icon-restore"),
    },
    csp: {
      badge: $("patch-csp-badge"),
      message: $("patch-csp-message"),
      apply: $("patch-csp-apply"),
      restore: $("patch-csp-restore"),
    },
    autoplay: {
      badge: $("patch-autoplay-badge"),
      message: $("patch-autoplay-message"),
      apply: $("patch-autoplay-apply"),
      restore: $("patch-autoplay-restore"),
    },
  };
  return byKind[kind];
}

/**
 * 说明页的两条状态摘要。
 *
 * 第一次用的人不该靠猜：补丁装没装、方案添没添，直接在步骤旁边写清楚，
 * 并把下一步按钮置灰，避免点进维护页才发现少一步。
 */
function renderGuideSummary() {
  const patchHost = $("guide-patch-summary");
  const serviceHost = $("guide-service-summary");

  if (patchHost) {
    if (state.patchError) {
      patchHost.textContent = `补丁状态读取失败：${state.patchError}`;
      patchHost.dataset.state = "error";
    } else if (!state.hasPatches) {
      patchHost.textContent = "正在读取补丁状态…";
      delete patchHost.dataset.state;
    } else {
      const installed = PATCH_KINDS.filter((kind) => state.patches[kind]?.installed);
      const missing = PATCH_KINDS.filter((kind) => !state.patches[kind]?.installed);
      if (!missing.length) {
        patchHost.textContent = `${PATCH_KINDS.length} 个补丁都已安装。装完补丁后需要重启一次 Hana。`;
        patchHost.dataset.state = "ok";
      } else if (installed.length) {
        patchHost.textContent = `已安装 ${installed.length}/${PATCH_KINDS.length}，还差：${missing
          .map((kind) => state.patches[kind]?.label || kind)
          .join("、")}。`;
        patchHost.dataset.state = "warn";
      } else {
        patchHost.textContent = "还没有安装任何补丁。";
        patchHost.dataset.state = "warn";
      }
    }
  }

  if (serviceHost) {
    if (!state.loaded) {
      serviceHost.textContent = "正在读取方案…";
      delete serviceHost.dataset.state;
    } else {
      const schemes = state.config?.schemes || [];
      const usable = schemes.filter((scheme) => scheme.enabled && scheme.hasApiKey);
      if (!schemes.length) {
        serviceHost.textContent = "还没有添加 TTS 方案。";
        serviceHost.dataset.state = "warn";
      } else if (!usable.length) {
        serviceHost.textContent = `已添加 ${schemes.length} 个方案，但没有一个既启用又填好密钥。`;
        serviceHost.dataset.state = "warn";
      } else {
        const active = schemes.find((scheme) => scheme.id === state.config?.activeSchemeId);
        serviceHost.textContent = active
          ? `当前默认：${active.name}；共 ${usable.length} 个可用方案。`
          : `有 ${usable.length} 个可用方案，但还没有选默认。`;
        serviceHost.dataset.state = active ? "ok" : "warn";
      }
    }
  }

  const installAll = $("guide-install-all");
  if (installAll) {
    const missing = state.hasPatches
      ? PATCH_KINDS.filter((kind) => !state.patches[kind]?.installed)
      : [];
    const busy = Boolean(state.patchBusy);
    installAll.disabled = busy || !state.apiSupport.patches || (state.hasPatches && !missing.length);
    installAll.textContent = busy
      ? "安装中…"
      : state.hasPatches && !missing.length
        ? "补丁已全部安装"
        : "一键安装全部补丁";
  }

  renderSidebar();
}

/**
 * 右侧栏概览。
 *
 * 只读现有状态，不发起新请求：补丁、缓存、自动朗读和默认方案都已在别处渲染过，
 * 这里把它们压成一眼能扫完的几行。
 */
function renderSidebar() {
  const patchRows = [
    ["side-patch-icon", "icon"],
    ["side-patch-csp", "csp"],
    ["side-patch-autoplay", "autoplay"],
  ];
  for (const [id, kind] of patchRows) {
    const target = $(id);
    if (!target) continue;
    const patch = state.patches[kind];
    let text = "读取中…";
    let tone = "";
    if (state.patchError && !patch) {
      text = "读取失败";
      tone = "bad";
    } else if (patch) {
      if (patch.platformSupported === false) {
        text = "当前平台未验证";
        tone = "muted";
      } else if (!patch.available) {
        text = "不可用";
        tone = "warn";
      } else if (patch.installed) {
        text = "已安装";
        tone = "ok";
      } else {
        text = "未安装";
        tone = "warn";
      }
    }
    target.textContent = text;
    target.classList.toggle("ok", tone === "ok");
    target.classList.toggle("bad", tone === "bad");
    target.classList.toggle("warn", tone === "warn");
    target.classList.toggle("muted", tone === "muted");
  }

  const cache = $("side-cache");
  if (cache) {
    const enabled = Boolean(state.config?.cache?.enabled);
    let text = "读取中…";
    let tone = "muted";
    if (state.config) {
      if (!enabled) {
        text = "已关闭";
        tone = "muted";
      } else if (state.hasCacheStats) {
        text = `${state.cacheStats.files} 个文件 · ${formatBytes(state.cacheStats.bytes)}`;
        tone = "ok";
      } else {
        text = "已开启";
        tone = "ok";
      }
    }
    cache.textContent = text;
    cache.classList.toggle("ok", tone === "ok");
    cache.classList.toggle("bad", false);
    cache.classList.toggle("warn", false);
    cache.classList.toggle("muted", tone === "muted");
  }

  const autoSpeak = $("side-auto-speak");
  if (autoSpeak) {
    const enabled = Boolean(state.config?.autoSpeak);
    autoSpeak.textContent = state.config ? (enabled ? "已开启" : "已关闭") : "读取中…";
    autoSpeak.classList.toggle("ok", Boolean(state.config) && enabled);
    autoSpeak.classList.toggle("bad", false);
    autoSpeak.classList.toggle("warn", false);
    autoSpeak.classList.toggle("muted", !state.config || !enabled);
  }

  const active = $("side-active-scheme");
  if (active) {
    let text = "读取中…";
    let tone = "muted";
    if (state.loaded) {
      const schemes = state.config?.schemes || [];
      const current = schemes.find((scheme) => scheme.id === state.config?.activeSchemeId);
      if (!schemes.length) {
        text = "未添加方案";
        tone = "warn";
      } else if (!current) {
        text = "未选默认";
        tone = "warn";
      } else {
        text = current.name;
        tone = current.enabled ? "ok" : "muted";
      }
    }
    active.textContent = text;
    active.title = text;
    active.classList.toggle("ok", tone === "ok");
    active.classList.toggle("bad", tone === "bad");
    active.classList.toggle("warn", tone === "warn");
    active.classList.toggle("muted", tone === "muted");
  }

  const installAll = $("side-install-all");
  if (installAll) {
    const missing = state.hasPatches
      ? PATCH_KINDS.filter((kind) => !state.patches[kind]?.installed)
      : [];
    const busy = Boolean(state.patchBusy);
    installAll.disabled = busy || !state.apiSupport.patches || (state.hasPatches && !missing.length);
    installAll.textContent = busy
      ? "安装中…"
      : state.hasPatches && !missing.length
        ? "补丁已全部安装"
        : "一键安装 / 修复";
  }

  const installHint = $("side-install-hint");
  if (installHint) {
    installHint.textContent = state.patchError
      ? `补丁状态读取失败：${state.patchError}`
      : "装完补丁后需要重启一次 Hana。macOS 与 Linux 未实测前只显示状态。";
  }
}

function renderPatches() {
  const busy = Boolean(state.patchBusy);
  for (const kind of PATCH_KINDS) {
    const els = patchUi(kind);
    const patch = state.patches[kind];
    const note = state.patchNotes[kind];
    if (!patch) {
      setBadge(els.badge, state.patchError ? "状态未知" : "读取中", state.patchError ? "warn" : "");
      els.message.textContent = state.patchError
        ? `无法读取补丁状态：${state.patchError}`
        : "正在读取补丁状态…";
      els.apply.disabled = true;
      els.restore.disabled = true;
      els.apply.title = "补丁状态尚未读取。";
      els.restore.title = "补丁状态尚未读取。";
      continue;
    }

    const platformBlocked = patch.platformSupported === false;
    const available = patch.available && !platformBlocked;
    const unverifiedInstalled = patch.installed && patch.verified === false;
    if (platformBlocked) {
      setBadge(els.badge, "当前平台未验证", "warn");
    } else if (!patch.available) {
      setBadge(els.badge, "不可用", "warn");
    } else if (unverifiedInstalled) {
      setBadge(els.badge, "已安装", "accent");
    } else if (patch.installed) {
      setBadge(els.badge, "已安装", "accent");
    } else {
      setBadge(els.badge, "未安装");
    }

    const message =
      note?.text ||
      patch.message ||
      (platformBlocked
        ? "当前平台未验证，不能从设置页安装或还原。"
        : patch.installed
          ? "补丁已安装。安装或还原后请重启 Hana。"
          : "补丁尚未安装。");
    els.message.textContent = message;
    if (note?.tone) els.message.dataset.state = note.tone;
    else delete els.message.dataset.state;

    const unsupported = !state.apiSupport.patches;
    els.apply.disabled = !available || (patch.installed && !unverifiedInstalled) || busy || unsupported;
    els.restore.disabled = !available || !patch.restorable || busy || unsupported;
    els.apply.textContent =
      state.patchBusy === `${kind}:apply` ? "安装中…" : "安装";
    els.restore.textContent =
      state.patchBusy === `${kind}:restore` ? "还原中…" : "还原";
    els.apply.title = unsupported
      ? "后端未提供补丁安装接口。"
      : !available
        ? patch.message || "当前平台不可用。"
        : patch.installed && !unverifiedInstalled
          ? "已经安装。需要重装时先还原。"
          : unverifiedInstalled
            ? "当前 App 读不到服务端目录；点击会重新核验并安装到当前 Hana 版本。"
            : "";
    els.restore.title = unsupported
      ? "后端未提供补丁还原接口。"
      : !patch.restorable
        ? "没有可用的还原备份。"
        : "";
  }

  $("patch-platform-note").textContent =
    state.patchError
      ? state.patchError
      : "安装或还原会写入 Hana 的渲染器、应用包或服务端 bundle；完成后请重启 Hana。macOS 与 Linux 在未实测前只显示状态，不显示成可安装。";

  renderGuideSummary();
}

async function refreshPatchStatus({ quiet = false } = {}) {
  if (!state.apiSupport.patches) {
    renderPatches();
    return;
  }
  try {
    const data = await request("/patch-status");
    const source = data.patches && typeof data.patches === "object" ? data.patches : data;
    state.patches = {
      icon: normalizePatch(source.icon || data.iconPatch),
      csp: normalizePatch(source.csp),
      autoplay: normalizePatch(source.autoplay),
    };
    state.hasPatches = PATCH_KINDS.some((kind) => Boolean(state.patches[kind]));
    state.patchError = "";
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.patches = false;
    state.patchError = errorMessage(failure);
    if (!quiet) {
      state.patchNotes = { icon: null, csp: null, autoplay: null };
    }
  }
  renderPatches();
}

async function operatePatch(kind, action) {
  if (!PATCH_KINDS.includes(kind) || !["apply", "restore"].includes(action)) return;
  if (state.patchBusy || !state.apiSupport.patches) return;
  const patch = state.patches[kind];
  if (!patch?.available || patch.platformSupported === false) return;
  if (action === "apply" && patch.installed && patch.verified !== false) return;
  if (action === "restore" && !patch.restorable) return;

  state.patchBusy = `${kind}:${action}`;
  state.patchNotes[kind] = {
    text: action === "apply" ? "正在安装补丁，请稍候…" : "正在还原补丁，请稍候…",
    tone: "busy",
  };
  renderPatches();
  try {
    const data = await request(action === "apply" ? "/patch-apply" : "/patch-restore", {
      method: "POST",
      body: JSON.stringify({ kind }),
    });
    state.patchNotes[kind] = {
      text: data.message || (action === "apply" ? "补丁已安装。" : "补丁已还原。"),
      tone: "ok",
    };
    await refreshPatchStatus({ quiet: true });
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.patches = false;
    state.patchNotes[kind] = {
      text: isUnsupported(failure)
        ? "后端未提供补丁操作接口。"
        : errorMessage(failure),
      tone: "error",
    };
    renderPatches();
  } finally {
    state.patchBusy = "";
    renderPatches();
  }
}

async function loadDiagnostics({ quiet = false } = {}) {
  if (!state.apiSupport.diag) {
    renderDiagnostics("后端未提供诊断日志接口。");
    return;
  }
  state.diagBusy = true;
  if (!quiet) {
    setInlineStatus($("diag-status"), "正在刷新…");
    $("diag-refresh").disabled = true;
  }
  try {
    const data = await request("/diag");
    state.diagLines = Array.isArray(data.lines) ? data.lines.map(String) : [];
    state.diagError = "";
    if (!quiet) {
      setInlineStatus($("diag-status"), "已刷新", "ok");
    }
  } catch (failure) {
    if (isUnsupported(failure)) state.apiSupport.diag = false;
    state.diagError = isUnsupported(failure)
      ? "后端未提供诊断日志接口。"
      : errorMessage(failure);
    if (!quiet) setInlineStatus($("diag-status"), state.diagError, "error");
  } finally {
    state.diagBusy = false;
    $("diag-refresh").disabled = false;
    renderDiagnostics();
  }
}

function renderDiagnostics(explicitError = "") {
  const log = $("diag-log");
  const empty = $("diag-empty");
  const copy = $("diag-copy");
  const clear = $("diag-clear");
  const text = state.diagLines.join("\n");
  log.textContent = text || "";
  log.hidden = !text;
  empty.hidden = Boolean(text);
  empty.textContent = explicitError || state.diagError || "暂无诊断日志。";
  copy.disabled = !text || state.diagBusy;
  clear.disabled = !text || state.diagBusy;
  const sideLog = $("side-log");
  if (sideLog) {
    const lines = state.diagLines.slice(-40).join("\n");
    sideLog.textContent = lines || "";
    sideLog.hidden = !lines;
  }
  const sideEmpty = $("side-log-empty");
  if (sideEmpty) {
    sideEmpty.hidden = Boolean(text);
    sideEmpty.textContent = explicitError || state.diagError || "暂无诊断日志。";
  }
  copy.title = !state.apiSupport.diag ? "后端未提供诊断日志接口。" : "";
  clear.title = text ? "只清空当前页面上的日志视图，不改动日志文件。" : "";
}

async function copyDiagnostics() {
  const text = state.diagLines.join("\n");
  if (!text) return;
  try {
    await hana.clipboard.writeText(text);
    setInlineStatus($("diag-status"), "已复制到剪贴板。", "ok");
  } catch (failure) {
    setInlineStatus($("diag-status"), `复制失败：${errorMessage(failure)}`, "error");
  }
}

function clearDiagnosticsView() {
  if (!state.diagLines.length) return;
  state.diagLines = [];
  setInlineStatus($("diag-status"), "已清空当前视图；日志文件未改动。", "ok");
  renderDiagnostics();
}

function askConfirm({ title, message, confirmLabel = "确认" }) {
  if (state.confirmResolver) {
    const previous = state.confirmResolver;
    state.confirmResolver = null;
    previous(false);
  }
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    $("confirm-title").textContent = title || "确认操作";
    $("confirm-message").textContent = message || "";
    $("confirm-ok").textContent = confirmLabel;
    $("confirm-dialog").showModal();
    $("confirm-cancel").focus();
  });
}

function resolveConfirm(value) {
  const resolve = state.confirmResolver;
  if (!resolve) return;
  state.confirmResolver = null;
  if ($("confirm-dialog").open) $("confirm-dialog").close();
  resolve(value);
}

const SUBNAV_BY_TAB = {
  guide: "subnav-guide",
  speech: "subnav-speech",
  maintenance: "subnav-maintenance",
};

function stickyHeaderOffset() {
  return (document.querySelector(".sticky-head")?.getBoundingClientRect().height || 0) + 12;
}

function setActiveRegion(tab, regionId) {
  activeSubnavRegion = regionId;
  const nav = $(SUBNAV_BY_TAB[tab]);
  if (!nav) return;
  for (const link of nav.querySelectorAll("[data-scroll-target]")) {
    if (link.dataset.scrollTarget === regionId) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

function syncSubnavVisibility(tab) {
  for (const [name, id] of Object.entries(SUBNAV_BY_TAB)) {
    const nav = $(id);
    if (nav) nav.hidden = name !== tab;
  }
}

function scrollToRegion(regionId) {
  const region = document.querySelector(`.tab-panel:not([hidden]) [data-region="${regionId}"]`);
  if (!region) return;
  const top = region.getBoundingClientRect().top + window.scrollY - stickyHeaderOffset();
  const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  window.scrollTo({ top: Math.max(0, top), behavior });
  setActiveRegion(state.currentTab, regionId);
}

function updateScrollSpy() {
  scrollSpyFrame = 0;
  const panel = document.querySelector(".tab-panel:not([hidden])");
  if (!panel) return;
  const regions = [...panel.querySelectorAll("[data-region]")];
  if (!regions.length) return;
  const probe = stickyHeaderOffset() + 16;
  let current = regions[0];
  for (const region of regions) {
    if (region.getBoundingClientRect().top <= probe) current = region;
    else break;
  }
  const nearBottom =
    window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 3;
  if (nearBottom) current = regions[regions.length - 1];
  if (current.dataset.region !== activeSubnavRegion) {
    setActiveRegion(state.currentTab, current.dataset.region);
  }
}

function scheduleScrollSpy() {
  if (scrollSpyFrame) return;
  scrollSpyFrame = window.requestAnimationFrame(updateScrollSpy);
}

function selectTab(tabId, { focus = false, scrollTop = false } = {}) {
  const tabs = [...document.querySelectorAll(".tab")];
  // 识别页已迁到「语音输入」扩展：旧入口指向已删除的标签时回退到朗读页，避免空面板。
  const target =
    tabs.find((tab) => tab.dataset.tab === tabId) ||
    tabs.find((tab) => tab.dataset.tab === "speech") ||
    tabs[0];
  if (!target) return;
  const id = target.dataset.tab;
  state.currentTab = id;
  for (const tab of tabs) {
    const selected = tab === target;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = $(tab.getAttribute("aria-controls"));
    if (panel) panel.hidden = !selected;
  }
  syncSubnavVisibility(id);
  const panel = $(target.getAttribute("aria-controls"));
  const firstRegion = panel?.querySelector("[data-region]");
  if (firstRegion) {
    setActiveRegion(id, firstRegion.dataset.region);
  }
  if (scrollTop) window.scrollTo({ top: 0, behavior: "auto" });
  if (focus) target.focus();
}

function bindSubnavs() {
  for (const link of document.querySelectorAll(".subnav-link[data-scroll-target]")) {
    link.addEventListener("click", () => scrollToRegion(link.dataset.scrollTarget));
  }
  for (const nav of document.querySelectorAll(".subnav")) {
    const links = [...nav.querySelectorAll(".subnav-link")];
    for (const link of links) {
      link.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const index = links.indexOf(link);
        let next = index;
        if (event.key === "ArrowLeft") next = (index - 1 + links.length) % links.length;
        if (event.key === "ArrowRight") next = (index + 1) % links.length;
        if (event.key === "Home") next = 0;
        if (event.key === "End") next = links.length - 1;
        links[next].focus();
        scrollToRegion(links[next].dataset.scrollTarget);
      });
    }
  }
  window.addEventListener("scroll", scheduleScrollSpy, { passive: true });
  window.addEventListener("resize", scheduleScrollSpy);
}

function bindTabKeyboard(selector, activate) {
  const tabs = [...document.querySelectorAll(selector)];
  for (const tab of tabs) {
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(tab);
      let next = index;
      if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      activate(tabs[next]);
    });
  }
}

async function refreshMetaOnly() {
  const data = await request("/config");
  applyMeta(data);
  renderCache();
  renderPatches();
  renderSchemeAddState();
}

function closeSurface() {
  try {
    if (typeof window.hanaAppWindow?.close === "function") {
      window.hanaAppWindow.close();
      return;
    }
  } catch {
  }
  try {
    window.close();
  } catch {
  }
  window.setTimeout(() => {
    if (document.hidden) return;
    saveState.textContent = "请用 Hana 关闭";
    saveState.dataset.state = "";
    saveState.title = "当前设置页不能从页面内关闭，请使用 Hana 面板右上角的关闭按钮。";
  }, 160);
}

async function closeSettings() {
  if (hasUnsavedChanges()) {
    try {
      await saveLatest();
    } catch {
      setPageError("还有未保存的修改，保存失败后没有关闭设置页。", "save");
      return;
    }
  }
  closeSurface();
}

async function loadPage() {
  setPageError("");
  setContentInteractive(false);
  markSaving();
  saveState.textContent = "读取中…";
  saveState.dataset.state = "";
  await loadThemeStylesheet();
  try {
    const data = await request("/config");
    applyMeta(data);
    state.config = normalizeConfig(data.config || data);
    state.loaded = true;
    savedVersion = 0;
    editVersion = 0;
    autoSpeakDirty = false;
    renderAll();
    setContentInteractive(true);
    markSaved();

    const tasks = [loadDiagnostics({ quiet: false })];
    if (!state.hasCacheStats) tasks.push(refreshCacheStats({ quiet: true }));
    if (!state.hasPatches) tasks.push(refreshPatchStatus({ quiet: true }));
    Promise.allSettled(tasks).then(() => {
      renderCache();
      renderPatches();
    });
  } catch (failure) {
    state.loaded = false;
    state.config = null;
    markFailed(errorMessage(failure));
    saveState.textContent = "读取失败";
    setPageError(errorMessage(failure), "load");
    setContentInteractive(false);
  }
}

function renderAll() {
  if (!state.config) return;
  renderSpeechControls();
  renderSchemes();
  renderCache();
  renderPatches();
  renderDiagnostics();
  renderSchemeAddState();
}

function bindSpeech() {
  $("auto-speak").addEventListener("change", (event) => {
    state.config.autoSpeak = event.target.checked;
    touchConfig({ autoSpeak: true });
  });
  $("stop-on-switch").addEventListener("change", (event) => {
    state.config.stopOnSessionSwitch = event.target.checked;
    touchConfig();
  });
  $("global-speed").addEventListener("input", (event) => {
    const value = numberInRange(event.target.value, 0.5, 2, 1);
    state.config.speed = value;
    $("global-speed-value").textContent = `${value.toFixed(2)}×`;
    touchConfig();
  });
  $("max-chunk").addEventListener("change", (event) => {
    const value = numberInRange(event.target.value, 40, 1200, state.config.maxChunkLength, {
      integer: true,
    });
    state.config.maxChunkLength = value;
    event.target.value = String(value);
    renderPreview();
    touchConfig();
  });
  $("selection-mode").addEventListener("change", (event) => {
    state.config.selectionMode = event.target.value;
    renderPreview();
    touchConfig();
  });
  $("strategy-enabled").addEventListener("change", (event) => {
    state.config.speech.strategy.enabled = event.target.checked;
    renderPreview();
    touchConfig();
  });
  for (const [id, key] of [
    ["strategy-code", "codeMode"],
    ["strategy-technical", "technicalMode"],
    ["strategy-numbers", "numberMode"],
    ["strategy-emphasis", "emphasis"],
  ]) {
    $(id).addEventListener("change", (event) => {
      state.config.speech.strategy[key] = event.target.value;
      renderPreview();
      touchConfig();
    });
  }
  for (const [id, key] of [
    ["strategy-urls", "skipUrls"],
    ["strategy-emoji", "skipEmoji"],
  ]) {
    $(id).addEventListener("change", (event) => {
      state.config.speech.strategy[key] = event.target.checked;
      renderPreview();
      touchConfig();
    });
  }
  for (const [id, key, min, max] of [
    ["strategy-paragraph-pause", "paragraphPauseMs", 0, 1200],
    ["strategy-sentence-pause", "sentencePauseMs", 0, 600],
  ]) {
    $(id).addEventListener("change", (event) => {
      const value = numberInRange(
        event.target.value,
        min,
        max,
        state.config.speech.strategy[key],
        { integer: true },
      );
      state.config.speech.strategy[key] = value;
      event.target.value = String(value);
      touchConfig();
    });
  }
  $("emotion-enabled").addEventListener("change", (event) => {
    state.config.speech.emotion.enabled = event.target.checked;
    renderPreview();
    touchConfig();
  });
  $("emotion-intensity").addEventListener("input", (event) => {
    const value = numberInRange(event.target.value, 0, 2, 1, { integer: true });
    state.config.speech.emotion.intensity = value;
    $("emotion-intensity-value").textContent = emotionIntensityLabel(value);
    renderPreview();
    touchConfig();
  });
  $("emotion-scene").addEventListener("change", (event) => {
    state.config.speech.emotion.sceneMode = event.target.value;
    renderPreview();
    touchConfig();
  });
  $("persona-mode").addEventListener("change", (event) => {
    state.config.speech.persona = state.config.speech.persona || {
      mode: "",
      custom: "",
      quirk: "off",
    };
    state.config.speech.persona.mode = event.target.value;
    renderPersona();
    renderPreview();
    touchConfig();
  });
  $("persona-quirk").addEventListener("change", (event) => {
    state.config.speech.persona = state.config.speech.persona || {
      mode: "",
      custom: "",
      quirk: "off",
    };
    state.config.speech.persona.quirk = event.target.value;
    renderPreview();
    touchConfig();
  });
  $("persona-custom").addEventListener("input", (event) => {
    state.config.speech.persona = state.config.speech.persona || {
      mode: "custom",
      custom: "",
      quirk: "off",
    };
    state.config.speech.persona.custom = String(event.target.value || "").slice(0, 160);
    renderPreview();
    touchConfig();
  });
  $("preview-input").addEventListener("input", () => {
    $("preview-error").hidden = true;
    renderPreview();
  });
  $("preview-play").addEventListener("click", runPreviewTest);
  for (const trigger of document.querySelectorAll('[data-empty-action="scheme"]')) {
    trigger.addEventListener("click", () => openSchemeDialog(null));
  }
}

function bindSchemeDialog() {
  const dialog = $("scheme-dialog");
  $("scheme-form").addEventListener("submit", submitScheme);
  $("scheme-cancel").addEventListener("click", () => dialog.close());
  $("scheme-dialog-close").addEventListener("click", () => dialog.close());
  $("scheme-delete").addEventListener("click", () => {
    const id = state.schemeDialog?.editingId;
    if (id) deleteScheme(id, { fromDialog: true });
  });
  $("scheme-protocol").addEventListener("change", (event) => {
    applySchemeDefaults(event.target.value);
  });
  $("scheme-speed-follow").addEventListener("change", (event) => {
    const follows = event.target.checked;
    $("scheme-speed").disabled = follows;
    if (follows) $("scheme-speed").value = "";
    else if (!$("scheme-speed").value) $("scheme-speed").value = String(state.config?.speed || 1);
  });
  $("scheme-key-toggle").addEventListener("click", () => {
    const input = $("scheme-api-key");
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    $("scheme-key-toggle").textContent = hidden ? "隐藏" : "显示";
  });
  $("scheme-fetch-models").addEventListener("click", fetchSchemeModels);
  $("scheme-fetch-voices").addEventListener("click", fetchSchemeVoices);
  $("scheme-voice").addEventListener("change", () => {
    syncVoiceCustomVisibility();
    const custom = $("scheme-voice-custom");
    if (!$("scheme-voice").hidden && $("scheme-voice").value === VOICE_CUSTOM_VALUE) {
      custom?.focus();
    }
  });
  $("scheme-voice-preview").addEventListener("click", previewSchemeVoice);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
    }
  });
  dialog.addEventListener("close", () => {
    $("scheme-api-key").value = "";
    $("scheme-api-key").type = "password";
    $("scheme-key-toggle").textContent = "显示";
    $("scheme-preview-audio").pause();
    $("scheme-preview-audio").hidden = true;
    $("scheme-preview-audio").removeAttribute("src");
    setInlineStatus($("scheme-preview-status"), "");
    state.schemeDialog = null;
    restoreDialogFocus();
  });
}

/**
 * 说明页的四个入口。
 *
 * 「一键安装」按顺序装补丁，遇到失败立刻停下并说明是哪一项，
 * 不把剩下的补丁继续往下装——半装状态最难排查。
 */
async function installAllPatches() {
  if (state.patchBusy) return;
  const missing = PATCH_KINDS.filter((kind) => !state.patches[kind]?.installed);
  if (!missing.length) return;
  for (const kind of missing) {
    await operatePatch(kind, "apply");
    if (!state.patches[kind]?.installed) {
      const label = state.patches[kind]?.label || kind;
      setInlineStatus($("save-state"), `${label}没有装上，已停止后续安装。`, "error");
      return;
    }
  }
  setInlineStatus($("save-state"), "补丁已全部安装，请重启一次 Hana。", "ok");
}

function bindGuide() {
  $("guide-install-all").addEventListener("click", () => {
    installAllPatches().catch(() => {});
  });
  $("guide-goto-patches").addEventListener("click", () => {
    selectTab("maintenance", { scrollTop: true });
    scrollToRegion("region-maintenance-patches");
  });
  $("guide-add-scheme").addEventListener("click", () => {
    selectTab("speech", { scrollTop: true });
    scrollToRegion("region-speech-services");
    openSchemeDialog(null);
  });
  $("guide-refresh-hana").addEventListener("click", () => {
    refreshMetaOnly()
      .then(() => setInlineStatus($("save-state"), "已重新读取模型登记。", "ok"))
      .catch((failure) => setInlineStatus($("save-state"), errorMessage(failure), "error"));
  });
}

function bindMaintenance() {
  $("cache-enabled").addEventListener("change", (event) => {
    state.config.cache.enabled = event.target.checked;
    touchConfig();
  });
  for (const [id, key, min, max] of [
    ["cache-max-mb", "maxMB", 20, 4000],
    ["cache-max-age", "maxAgeDays", 1, 90],
  ]) {
    $(id).addEventListener("change", (event) => {
      const value = numberInRange(event.target.value, min, max, state.config.cache[key], {
        integer: true,
      });
      state.config.cache[key] = value;
      event.target.value = String(value);
      touchConfig();
    });
  }
  $("cache-prune").addEventListener("click", () => runCacheAction("prune"));
  $("cache-clear").addEventListener("click", () => runCacheAction("clear"));
  for (const button of document.querySelectorAll("[data-patch-row]")) {
    const kind = button.dataset.patchRow;
    const els = patchUi(kind);
    els.apply.addEventListener("click", () => operatePatch(kind, "apply"));
    els.restore.addEventListener("click", () => operatePatch(kind, "restore"));
  }
  $("diag-refresh").addEventListener("click", () => loadDiagnostics());
  $("diag-copy").addEventListener("click", copyDiagnostics);
  $("diag-clear").addEventListener("click", clearDiagnosticsView);
}

function bindConfirmDialog() {
  const dialog = $("confirm-dialog");
  $("confirm-form").addEventListener("submit", (event) => {
    event.preventDefault();
    resolveConfirm(true);
  });
  $("confirm-cancel").addEventListener("click", () => resolveConfirm(false));
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirm(false);
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) resolveConfirm(false);
  });
  dialog.addEventListener("close", () => {
    if (state.confirmResolver) resolveConfirm(false);
  });
}

function bindPage() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => selectTab(tab.dataset.tab, { scrollTop: true }));
  }
  bindTabKeyboard(".tab", (tab) => selectTab(tab.dataset.tab, { focus: true, scrollTop: true }));
  $("add-scheme").addEventListener("click", () => openSchemeDialog(null));
  $("refresh").addEventListener("click", () => {
    refreshMetaOnly()
      .then(() => {
        setInlineStatus($("save-state"), "已刷新", "ok");
        return Promise.allSettled([loadDiagnostics({ quiet: true })]);
      })
      .catch((failure) => setInlineStatus($("save-state"), errorMessage(failure), "error"));
  });
  $("side-refresh").addEventListener("click", () => {
    refreshMetaOnly()
      .then(() => loadDiagnostics({ quiet: true }))
      .catch(() => {});
  });
  $("side-install-all").addEventListener("click", () => {
    installAllPatches().catch(() => {});
  });
  $("side-open-patches").addEventListener("click", () => {
    selectTab("maintenance", { scrollTop: true });
    scrollToRegion("region-maintenance-patches");
  });
  $("side-diag-refresh").addEventListener("click", () => {
    loadDiagnostics().catch(() => {});
  });
  $("save-retry").addEventListener("click", () => {
    if (errorMode === "load" || !state.config) loadPage();
    else saveLatest().catch(() => {});
  });
  pageErrorRetry.addEventListener("click", () => {
    if (errorMode === "load") loadPage();
    else saveLatest().catch(() => {});
  });
  $("close-settings").addEventListener("click", closeSettings);

  bindSpeech();
  bindGuide();
  bindSchemeDialog();
  bindMaintenance();
  bindConfirmDialog();
  bindSubnavs();

  selectTab("guide");
  renderSchemeAddState();
  renderPatches();
  renderDiagnostics();
  loadPage();
}

bindPage();
