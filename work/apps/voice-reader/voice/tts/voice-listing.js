/**
 * 音色清单：把「每个 TTS 供应商能选哪些音色」做成自包含能力。
 *
 * 数据来源优先级：
 *   1. Kelivo 源码（lib/core/services/tts/network_tts.dart、
 *      lib/desktop/setting/tts_services_pane.dart）里的默认音色与枚举；
 *   2. 本应用 voice/tts-catalog.js 的内置音色表，全量收录，不遗漏；
 *   3. 供应商官方文档里长期稳定存在的常用音色。
 *
 * 只收录确认存在的 id：不确定的供应商宁可留空，也不编造，
 * 免得用户选到一个合成时才报错的音色。
 */

const PRESET = "preset";
const API = "api";
const NO_LISTING_NOTE = "该供应商不提供音色列表，请手动填写音色 ID";

function voice(id, displayName, extra) {
  return { id, displayName: displayName || id, ...(extra || {}), source: PRESET };
}

function apiVoice(id, displayName, extra) {
  return { id, displayName: displayName || id, ...(extra || {}), source: API };
}

function locale(language, gender) {
  const extra = { language };
  if (gender) extra.gender = gender;
  return extra;
}

/* ── OpenAI 兼容 ── */

const OPENAI_VOICES = [
  voice("alloy", "Alloy"),
  voice("ash", "Ash"),
  voice("ballad", "Ballad"),
  voice("coral", "Coral"),
  voice("echo", "Echo"),
  voice("fable", "Fable"),
  voice("nova", "Nova"),
  voice("onyx", "Onyx"),
  voice("sage", "Sage"),
  voice("shimmer", "Shimmer"),
  voice("verse", "Verse"),
];

/** Realtime 不支持 fable / nova / onyx，Kelivo 也把它们回退成 alloy。 */
const OPENAI_REALTIME_VOICES = [
  voice("alloy", "Alloy"),
  voice("ash", "Ash"),
  voice("ballad", "Ballad"),
  voice("coral", "Coral"),
  voice("echo", "Echo"),
  voice("sage", "Sage"),
  voice("shimmer", "Shimmer"),
  voice("verse", "Verse"),
];

/* ── DeepSeek（Kelivo DeepSeekTtsOptions.voiceIds） ── */

const DEEPSEEK_VOICES = [voice("stella", "Stella"), voice("tide", "Tide")];

/* ── Gemini：官方 30 个 prebuilt voice ── */

const GEMINI_VOICES = [
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
].map((id) => voice(id, id, { language: "multi" }));

/* ── Azure：catalog 9 个 + 常用中英文 neural 音色 ── */

const AZURE_VOICES = [
  voice("zh-CN-XiaoxiaoNeural", "晓晓（女）", locale("zh-CN", "female")),
  voice("zh-CN-XiaoyiNeural", "晓伊（女）", locale("zh-CN", "female")),
  voice("zh-CN-XiaochenNeural", "晓辰（女）", locale("zh-CN", "female")),
  voice("zh-CN-YunxiNeural", "云希（男）", locale("zh-CN", "male")),
  voice("zh-CN-YunyangNeural", "云扬（男）", locale("zh-CN", "male")),
  voice("zh-CN-YunjianNeural", "云健（男）", locale("zh-CN", "male")),
  voice("zh-CN-YunxiaNeural", "云夏（男）", locale("zh-CN", "male")),
  voice("zh-CN-liaoning-XiaobeiNeural", "晓北（东北女）", locale("zh-CN-liaoning", "female")),
  voice("zh-CN-shaanxi-XiaoniNeural", "晓妮（陕西女）", locale("zh-CN-shaanxi", "female")),
  voice("zh-HK-HiuMaanNeural", "曉曼（粤语女）", locale("zh-HK", "female")),
  voice("zh-HK-WanLungNeural", "雲龍（粤语男）", locale("zh-HK", "male")),
  voice("zh-TW-HsiaoChenNeural", "曉臻（台湾女）", locale("zh-TW", "female")),
  voice("zh-TW-HsiaoYuNeural", "曉雨（台湾女）", locale("zh-TW", "female")),
  voice("zh-TW-YunJheNeural", "雲哲（台湾男）", locale("zh-TW", "male")),
  voice("en-US-JennyNeural", "Jenny (US)", locale("en-US", "female")),
  voice("en-US-AriaNeural", "Aria (US)", locale("en-US", "female")),
  voice("en-US-GuyNeural", "Guy (US)", locale("en-US", "male")),
  voice("en-US-DavisNeural", "Davis (US)", locale("en-US", "male")),
  voice("en-GB-SoniaNeural", "Sonia (UK)", locale("en-GB", "female")),
  voice("en-GB-RyanNeural", "Ryan (UK)", locale("en-GB", "male")),
  voice("ja-JP-NanamiNeural", "Nanami (JP)", locale("ja-JP", "female")),
  voice("ja-JP-KeitaNeural", "Keita (JP)", locale("ja-JP", "male")),
  voice("ko-KR-SunHiNeural", "SunHi (KR)", locale("ko-KR", "female")),
  voice("ko-KR-InJoonNeural", "InJoon (KR)", locale("ko-KR", "male")),
];

/* ── MiniMax ── */

const MINIMAX_VOICES = [
  voice("female-shaonv", "少女音色", { language: "zh-CN", gender: "female" }),
  voice("female-yujie", "御姐音色", { language: "zh-CN", gender: "female" }),
  voice("female-chengshu", "成熟女性", { language: "zh-CN", gender: "female" }),
  voice("female-tianmei", "甜美女性", { language: "zh-CN", gender: "female" }),
  voice("male-qn-qingse", "青涩青年", { language: "zh-CN", gender: "male" }),
  voice("male-qn-jingying", "精英青年", { language: "zh-CN", gender: "male" }),
  voice("male-qn-badao", "霸道青年", { language: "zh-CN", gender: "male" }),
  voice("male-qn-daxuesheng", "青年大学生", { language: "zh-CN", gender: "male" }),
  voice("presenter_male", "男性主持人", { language: "zh-CN", gender: "male" }),
  voice("presenter_female", "女性主持人", { language: "zh-CN", gender: "female" }),
  voice("audiobook_male_1", "男性有声书 1", { language: "zh-CN", gender: "male" }),
  voice("audiobook_female_1", "女性有声书 1", { language: "zh-CN", gender: "female" }),
];

/* ── 通义千问 ── */

const QWEN_VOICES = [
  voice("Cherry", "Cherry", { language: "zh-CN", gender: "female" }),
  voice("Serena", "Serena", { language: "zh-CN", gender: "female" }),
  voice("Ethan", "Ethan", { language: "zh-CN", gender: "male" }),
  voice("Chelsie", "Chelsie", { language: "zh-CN", gender: "female" }),
  voice("Dylan", "Dylan", { language: "zh-CN", gender: "male" }),
  voice("Jada", "Jada", { language: "zh-CN" }),
  voice("Sunny", "Sunny", { language: "zh-CN" }),
];

/* ── Groq Orpheus ── */

const GROQ_VOICES = [
  voice("autumn", "Autumn", { language: "en", gender: "female" }),
  voice("diana", "Diana", { language: "en", gender: "female" }),
  voice("hannah", "Hannah", { language: "en", gender: "female" }),
  voice("austin", "Austin", { language: "en", gender: "male" }),
  voice("daniel", "Daniel", { language: "en", gender: "male" }),
  voice("troy", "Troy", { language: "en", gender: "male" }),
];

/* ── xAI ── */

const XAI_VOICES = ["eve", "ara", "rex", "sal", "leo"].map((id) =>
  voice(id, id.charAt(0).toUpperCase() + id.slice(1), { language: "multi" }),
);

/* ── ElevenLabs：官方预置音色的常用兜底，API 可列时以 API 为准 ── */

const ELEVENLABS_VOICES = [
  voice("21m00Tcm4TlvDq8ikWAM", "Rachel", { language: "multi", gender: "female" }),
  voice("AZnzlk1XvdvUeBnXmlld", "Domi", { language: "multi", gender: "female" }),
  voice("EXAVITQu4vr4xnSDxMaL", "Bella", { language: "multi", gender: "female" }),
  voice("ErXwobaYiN019PkySvjV", "Antoni", { language: "multi", gender: "male" }),
  voice("MF3mGyEYCl7XYWbV9V6O", "Elli", { language: "multi", gender: "female" }),
  voice("TxGEqnHWrfWFTfGW9XjX", "Josh", { language: "multi", gender: "male" }),
  voice("VR6AewLTigWG4xSOukaG", "Arnold", { language: "multi", gender: "male" }),
  voice("pNInz6obpgDQGcFmaJgB", "Adam", { language: "multi", gender: "male" }),
  voice("yoZ06aMxZJJ28mfd3POQ", "Sam", { language: "multi", gender: "male" }),
];

/* ── 小米 MiMo ── */

const MIMO_VOICES = [
  voice("mimo_default", "MiMo 默认", { language: "zh-CN" }),
  voice("冰糖", "冰糖", { language: "zh-CN" }),
  voice("茉莉", "茉莉", { language: "zh-CN" }),
  voice("苏打", "苏打", { language: "zh-CN" }),
  voice("白桦", "白桦", { language: "zh-CN" }),
  voice("Mia", "Mia", { language: "zh-CN" }),
  voice("Chloe", "Chloe", { language: "zh-CN" }),
  voice("Milo", "Milo", { language: "zh-CN" }),
  voice("Dean", "Dean", { language: "zh-CN" }),
];

/* ── 阶跃星辰 ── */

const STEP_VOICES = [
  voice("cixingnansheng", "磁性男声", { language: "zh-CN", gender: "male" }),
  voice("qingniandaxuesheng", "青年大学生", { language: "zh-CN" }),
  voice("yuanqinvsheng", "元气女声", { language: "zh-CN", gender: "female" }),
  voice("wenrounvsheng", "温柔女声", { language: "zh-CN", gender: "female" }),
];

/**
 * serviceId -> 内置音色清单。
 * 每一项都是 { id, displayName, language?, gender?, source: "preset" }。
 */
export const BUILTIN_VOICES = {
  "vr-openai": OPENAI_VOICES,
  "vr-openai-realtime": OPENAI_REALTIME_VOICES,
  "vr-deepseek": DEEPSEEK_VOICES,
  "vr-gemini": GEMINI_VOICES,
  "vr-azure": AZURE_VOICES,
  "vr-minimax": MINIMAX_VOICES,
  "vr-qwen": QWEN_VOICES,
  "vr-groq": GROQ_VOICES,
  "vr-xai": XAI_VOICES,
  "vr-elevenlabs": ELEVENLABS_VOICES,
  "vr-mimo": MIMO_VOICES,
  "vr-step": STEP_VOICES,
  "vr-fish-audio": [],
};

/** 内置清单为空时给用户的说明。 */
const EMPTY_NOTES = {
  "vr-fish-audio":
    "Fish Audio 的 reference_id 需要先在控制台复制，官方没有公开的预置音色清单；" + NO_LISTING_NOTE + "。",
};

function emptyNote(serviceId) {
  return EMPTY_NOTES[serviceId] || NO_LISTING_NOTE + "。";
}

function dedupe(voices) {
  const seen = new Set();
  const result = [];
  for (const item of voices) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

/* ── 能列音色的供应商：真实 API ── */

async function listElevenLabsVoices({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://api.elevenlabs.io").replace(/\/+$/, "");
  const apiBase = /\/v1$/i.test(base) ? base : `${base}/v1`;
  const response = await fetchImpl(`${apiBase}/voices?page_size=100`, {
    method: "GET",
    headers: { "xi-api-key": apiKey || "" },
  });
  if (!response || !response.ok) {
    throw new Error(`ElevenLabs 返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.voices) ? payload.voices : [];
  return list
    .filter((item) => item && item.voice_id)
    .map((item) => {
      const extra = {};
      const language = item.labels?.language || item.labels?.accent;
      if (language) extra.language = String(language);
      if (item.labels?.gender) extra.gender = String(item.labels.gender).toLowerCase();
      return apiVoice(String(item.voice_id), String(item.name || item.voice_id), extra);
    });
}

async function listAzureVoices({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://eastasia.tts.speech.microsoft.com").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/cognitiveservices/voices/list`, {
    method: "GET",
    headers: { "Ocp-Apim-Subscription-Key": apiKey || "" },
  });
  if (!response || !response.ok) {
    throw new Error(`Azure 返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload) ? payload : [];
  return list
    .filter((item) => item && (item.ShortName || item.Name))
    .map((item) => {
      const id = String(item.ShortName || item.Name);
      const extra = {};
      if (item.Locale) extra.language = String(item.Locale);
      if (item.Gender) extra.gender = String(item.Gender).toLowerCase();
      return apiVoice(id, String(item.LocalName || item.DisplayName || id), extra);
    });
}

/**
 * MiniMax：官方 `POST /v1/get_voice`，请求体 `{ "voice_type": "all" }`，
 * 返回 `{ system_voice: [{ voice_id, voice_name, description, created_time }] }`。
 * 这是 MiniMax 唯一公开的音色清单端点，只用于音色，不用于模型。
 */
async function listMinimaxVoices({ baseUrl, apiKey }, fetchImpl) {
  const raw = String(baseUrl || "https://api.minimaxi.com/v1").replace(/\/+$/, "");
  const apiBase = /\/v1$/i.test(raw) ? raw : `${raw}/v1`;
  const response = await fetchImpl(`${apiBase}/get_voice`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey || ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ voice_type: "all" }),
  });
  if (!response || !response.ok) {
    throw new Error(`MiniMax 返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.system_voice) ? payload.system_voice : [];
  return list
    .filter((item) => item && item.voice_id)
    .map((item) => apiVoice(String(item.voice_id), String(item.voice_name || item.voice_id)));
}

/**
 * Fish Audio：官方 OpenAPI 只有 `GET /model`（音色模型列表），没有独立音色端点。
 * 返回 `{ total, items: [{ _id, title, description, state, languages }] }`，
 * 每个音色模型的 `_id` 就是 TTS 需要的 `reference_id`。
 */
async function listFishAudioVoices({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://api.fish.audio").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/model`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey || ""}` },
  });
  if (!response || !response.ok) {
    throw new Error(`Fish Audio 返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : [];
  return list
    .filter((item) => item && (item._id || item.id))
    .map((item) => apiVoice(String(item._id || item.id), String(item.title || item._id || item.id)));
}

/* ── 模型列表：只接入有官方接口的供应商 ── */

/** OpenAI 兼容 `GET /models`：OpenAI、Groq、xAI、DeepSeek 都走这个形状。 */
async function listOpenAiCompatibleModels({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/models`, {
    method: "GET",
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  if (!response || !response.ok) {
    throw new Error(`模型列表返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];
  return list
    .map((item) => (typeof item === "string" ? item : item?.id || item?.model || ""))
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => ({ id: id.trim(), displayName: id.trim() }));
}

/** Gemini `GET /models?key=...`：返回 `{ models: [{ name, ... }] }`。 */
async function listGeminiModels({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const query = apiKey ? `?key=${encodeURIComponent(apiKey)}` : "";
  const response = await fetchImpl(`${base}/models${query}`, { method: "GET" });
  if (!response || !response.ok) {
    throw new Error(`Gemini 模型列表返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.models) ? payload.models : Array.isArray(payload) ? payload : [];
  return list
    .map((item) => {
      const name = String(item?.name || "").replace(/^models\//, "");
      return name ? { id: name, displayName: String(item?.displayName || name) } : "";
    })
    .filter(Boolean);
}

/** ElevenLabs `GET /v1/models`：返回 `{ data: [{ id, name, ... }] }`。 */
async function listElevenLabsModels({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://api.elevenlabs.io").replace(/\/+$/, "");
  const apiBase = /\/v1$/i.test(base) ? base : `${base}/v1`;
  const response = await fetchImpl(`${apiBase}/models`, {
    method: "GET",
    headers: { "xi-api-key": apiKey || "" },
  });
  if (!response || !response.ok) {
    throw new Error(`ElevenLabs 模型列表返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  return list
    .filter((item) => item && item.id)
    .map((item) => ({ id: String(item.id), displayName: String(item.name || item.id) }));
}

/** Fish Audio `GET /model`：既是音色模型清单，也是可用 TTS 模型清单。 */
async function listFishAudioModels({ baseUrl, apiKey }, fetchImpl) {
  const base = String(baseUrl || "https://api.fish.audio").replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/model`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey || ""}` },
  });
  if (!response || !response.ok) {
    throw new Error(`Fish Audio 模型列表返回 HTTP ${response?.status ?? "错误"}`);
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : [];
  return list
    .filter((item) => item && (item._id || item.id))
    .map((item) => ({
      id: String(item._id || item.id),
      displayName: String(item.title || item._id || item.id),
    }));
}

/** 有可靠公开音色列表接口的供应商；其余一律用内置表。 */
const API_LISTERS = {
  "vr-elevenlabs": listElevenLabsVoices,
  "vr-azure": listAzureVoices,
  "vr-minimax": listMinimaxVoices,
  "vr-fish-audio": listFishAudioVoices,
};

const LABELS = {
  "vr-elevenlabs": "ElevenLabs",
  "vr-azure": "Azure",
  "vr-minimax": "MiniMax",
  "vr-fish-audio": "Fish Audio",
};

/** 有官方模型列表接口的供应商。 */
const MODEL_LISTERS = {
  "vr-openai": listOpenAiCompatibleModels,
  "vr-groq": listOpenAiCompatibleModels,
  "vr-xai": listOpenAiCompatibleModels,
  "vr-deepseek": listOpenAiCompatibleModels,
  "vr-gemini": listGeminiModels,
  "vr-elevenlabs": listElevenLabsModels,
  "vr-fish-audio": listFishAudioModels,
};

const MODEL_LABELS = {
  "vr-openai": "OpenAI",
  "vr-groq": "Groq",
  "vr-xai": "xAI",
  "vr-deepseek": "DeepSeek",
  "vr-gemini": "Gemini",
  "vr-elevenlabs": "ElevenLabs",
  "vr-fish-audio": "Fish Audio",
};

/**
 * 取某个供应商的内置音色清单。
 * 永远返回数组，永远不抛错；未知 serviceId 返回空数组。
 */
export function builtinVoicesFor(serviceId) {
  try {
    const list = BUILTIN_VOICES[String(serviceId || "").trim()];
    if (!Array.isArray(list)) return [];
    return list.map((item) => ({ ...item }));
  } catch {
    return [];
  }
}

/**
 * 列出某个供应商可选的音色。
 *
 * @param {string} serviceId 例如 "vr-azure"
 * @param {{ baseUrl?: string, apiKey?: string }} [config]
 * @param {(url: string, init?: object) => Promise<Response>} [fetchImpl]
 *        宿主受控网络通道；不要传全局 fetch。没有它时只返回内置表。
 * @returns {Promise<{ voices: Array<{id: string, displayName: string, language?: string, gender?: string, source: string}>, source: "api" | "builtin", error?: string }>}
 */
export async function listVoices(serviceId, config, fetchImpl) {
  const id = String(serviceId || "").trim();
  const baseUrl = String(config?.baseUrl || "").trim();
  const apiKey = String(config?.apiKey || "").trim();
  const builtin = builtinVoicesFor(id);
  const lister = API_LISTERS[id];

  if (!lister) {
    const result = { voices: builtin, source: "builtin" };
    if (!builtin.length) result.error = emptyNote(id);
    return result;
  }

  if (typeof fetchImpl !== "function") {
    return {
      voices: builtin,
      source: "builtin",
      error: "当前运行环境没有可用的网络通道，已使用内置音色。",
    };
  }

  const label = LABELS[id] || id;
  try {
    const voices = dedupe(await lister({ baseUrl, apiKey }, fetchImpl));
    if (!voices.length) {
      return {
        voices: builtin,
        source: "builtin",
        error: `${label} 没有返回音色，已使用内置音色。`,
      };
    }
    return { voices, source: "api" };
  } catch (error) {
    // lister 抛出的错误只带 HTTP 状态，不含密钥；这里再兜底脱敏一次。
    const reason = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
    return {
      voices: builtin,
      source: "builtin",
      error: `${label} 获取音色失败（${reason}），已使用内置音色。`,
    };
  }
}

/**
 * 把可能泄露的密钥片段从错误信息里抹掉。
 * 列表函数抛出的错误本就不带密钥，这里只是防御性兜底。
 */
function redactSecret(message, apiKey) {
  const text = String(message || "");
  const key = String(apiKey || "").trim();
  if (!key) return text;
  return text.split(key).join("[REDACTED]");
}

/**
 * 列出某个供应商可选的模型（TTS 模型或音色模型）。
 *
 * 只接入有官方列表接口的供应商：OpenAI 兼容、Gemini、ElevenLabs、Fish Audio。
 * 没有公开接口的供应商返回空数组并说明原因，不伪造模型。
 *
 * @param {string} serviceId 例如 "vr-openai"
 * @param {{ baseUrl?: string, apiKey?: string }} [config]
 * @param {(url: string, init?: object) => Promise<Response>} [fetchImpl]
 * @returns {Promise<{ models: Array<{id: string, displayName: string}>, source: "api" | "builtin", error?: string }>}
 */
export async function listModels(serviceId, config, fetchImpl) {
  const id = String(serviceId || "").trim();
  const baseUrl = String(config?.baseUrl || "").trim();
  const apiKey = String(config?.apiKey || "").trim();
  const lister = MODEL_LISTERS[id];
  if (!lister) {
    return {
      models: [],
      source: "builtin",
      error: `${MODEL_LABELS[id] || id} 没有公开的模型列表接口，请手动填写模型 ID。`,
    };
  }
  if (typeof fetchImpl !== "function") {
    return {
      models: [],
      source: "builtin",
      error: "当前运行环境没有可用的网络通道，无法获取模型列表。",
    };
  }
  const label = MODEL_LABELS[id] || id;
  try {
    const models = dedupeModel(await lister({ baseUrl, apiKey }, fetchImpl));
    if (!models.length) {
      return { models, source: "builtin", error: `${label} 没有返回模型。` };
    }
    return { models, source: "api" };
  } catch (error) {
    const reason = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
    return {
      models: [],
      source: "builtin",
      error: `${label} 获取模型失败（${reason}）。`,
    };
  }
}

function dedupeModel(models) {
  const seen = new Set();
  const result = [];
  for (const item of models) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}
