/**
 * 各家文字转语音协议实现。
 * 迁移自 Kelivo lib/core/services/tts/network_tts.dart 的 NetworkTtsService。
 *
 * 每个函数只做一件事：拿配置和文本，返回音频字节。
 * 由 index.js 同时用于 Hana 媒体适配器和消息朗读按钮。
 */

import {
  base64ToBytes,
  bytesToBase64,
  combineWav,
  hexToBytes,
  mimeForFormat,
  normalizeWav,
  pcmToWav,
  sseDataEvents,
} from "./audio.js";

const DEFAULT_TIMEOUT_MS = 60000;

/** Fish Audio 的采样率按输出格式取合法值，写死会直接被服务端拒绝。 */
const SAMPLE_RATE_BY_FORMAT = { mp3: 44100, opus: 48000, wav: 24000, pcm: 24000 };

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function joinUrl(base, path) {
  return `${trimSlash(base)}${path}`;
}

function authHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

function describeFailure(label, status, body) {
  const text = String(body || "").slice(0, 400);
  return new Error(`${label} 合成失败：HTTP ${status}${text ? ` · ${text}` : ""}`);
}

async function readBytes(response) {
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

async function readText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function openAiSpeechBody({ model, text, voice, format, speed, instruction }) {
  const body = {
    model,
    input: text,
    voice,
    response_format: format === "ogg_opus" ? "opus" : format === "wav" ? "wav" : "mp3",
  };
  if (typeof speed === "number" && Number.isFinite(speed)) body.speed = speed;
  if (instruction) body.instructions = instruction;
  return body;
}

async function openAiSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.openai.com/v1", "/audio/speech");
  const format = options.format || "mp3";
  // tts-1 / tts-1-hd 不接受 instructions；只有 gpt-4o 系列支持。
  const supportsInstruction = /gpt-4o/i.test(String(options.model || ""));
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(config.apiKey) },
    body: JSON.stringify(openAiSpeechBody({
      model: options.model,
      text,
      voice: options.voice,
      format,
      speed: options.speed,
      instruction: supportsInstruction ? config.instruction : "",
    })),
  });
  if (!response.ok) throw describeFailure("OpenAI", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("OpenAI 没有返回音频数据。");
  return { bytes, mime: mimeForFormat(format), format };
}

/**
 * OpenAI Realtime 语音合成。
 *
 * 新协议（gpt-realtime-*）只认 `session.audio.output` 结构：
 * 旧的 `modalities` / `output_audio_format` 会被服务端拒绝，
 * 而且必须先等 `session.updated` 再发内容，否则文本会被丢掉。
 * 这里按 Kelivo 的 network_tts.dart 实现对齐。
 */
async function openAiRealtime(config, text, options) {
  if (typeof WebSocket !== "function") throw new Error("当前运行环境不支持 WebSocket，无法使用 OpenAI Realtime。");
  const base = trimSlash(config.baseUrl || "wss://api.openai.com/v1/realtime");
  const url = `${base}?model=${encodeURIComponent(options.model)}`;
  const socket = new WebSocket(url, { headers: authHeaders(config.apiKey) });
  const chunks = [];
  const REALTIME_TIMEOUT_MS = 120000;

  await new Promise((resolve, reject) => {
    let sessionReady = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error("OpenAI Realtime 合成超时（120 秒）。")), REALTIME_TIMEOUT_MS);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      if (error) reject(error);
      else resolve();
    };
    socket.binaryType = "arraybuffer";
    socket.addEventListener("error", () => finish(new Error("OpenAI Realtime 连接失败，请检查地址与密钥。")));
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        chunks.push(new Uint8Array(event.data));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      const type = payload?.type;
      if (type === "session.updated") {
        if (sessionReady) return;
        sessionReady = true;
        // 文本必须包在 <text> 里，Realtime 才会把它当朗读内容而不是对话输入。
        socket.send(JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `<text>${text}</text>` }],
          },
        }));
        socket.send(JSON.stringify({ type: "response.create" }));
        return;
      }
      if (type === "response.audio.delta" || type === "response.output_audio.delta") {
        if (payload.delta) chunks.push(base64ToBytes(payload.delta));
        return;
      }
      if (type === "response.done") {
        const status = payload?.response?.status;
        if (status && status !== "completed") {
          const reason = payload?.response?.status_details?.error?.message || status;
          finish(new Error(`OpenAI Realtime 合成未完成：${reason}`));
          return;
        }
        finish();
        return;
      }
      if (type === "error") {
        finish(new Error(`OpenAI Realtime 返回错误：${payload?.error?.message || "未知错误"}`));
      }
    });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["audio"],
          instructions: config.instruction || "Read the given text aloud naturally.",
          audio: {
            output: {
              format: { type: "audio/pcm", rate: 24000 },
              ...(options.voice ? { voice: options.voice } : {}),
            },
          },
        },
      }));
    });
  });

  if (!chunks.length) throw new Error("OpenAI Realtime 没有返回音频。");
  const pcm = chunks.reduce((all, chunk) => {
    const merged = new Uint8Array(all.length + chunk.length);
    merged.set(all);
    merged.set(chunk, all.length);
    return merged;
  }, new Uint8Array(0));
  if (pcm.length % 2 !== 0) throw new Error("OpenAI Realtime 返回的 PCM 字节数为奇数，音频不完整。");
  return { bytes: pcmToWav(pcm, { sampleRate: 24000 }), mime: "audio/wav", format: "wav" };
}

function deepSeekToolEndpoint(baseUrl, tool) {
  const url = new URL(baseUrl || "https://api.deepseek.com/v1");
  const path = url.pathname.replace(/\/+$/, "");
  const suffix = `/tools/${tool}`;
  url.pathname = path.endsWith(suffix) ? path : `${path.endsWith("/v1") ? path : `${path}/v1`}${suffix}`;
  return url.toString();
}

async function deepSeekSpeech(config, text, options) {
  const url = deepSeekToolEndpoint(config.baseUrl, "tts");
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(config.apiKey) },
    body: JSON.stringify({
      text,
      voice_id: options.voice,
      format: "pcm",
      filter_markdown: false,
    }),
  });
  if (!response.ok) throw describeFailure("DeepSeek", response.status, await readText(response));
  // 中转站出错时常回 JSON 而不是 PCM，直接当 PCM 包成 WAV 会得到一段噪音。
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType && !/audio\/pcm|application\/octet-stream/.test(contentType)) {
    throw new Error(`DeepSeek 返回的不是音频（Content-Type: ${contentType}）。`);
  }
  const pcm = await readBytes(response);
  if (!pcm.length || pcm.length % 2 !== 0) throw new Error("DeepSeek 返回的 PCM 数据不完整。");
  return { bytes: pcmToWav(pcm, { sampleRate: 24000 }), mime: "audio/wav", format: "wav" };
}

async function geminiSpeech(config, text, options) {
  const base = trimSlash(config.baseUrl || "https://generativelanguage.googleapis.com/v1beta");
  const url = `${base}/models/${encodeURIComponent(options.model)}:generateContent`;
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": config.apiKey || "" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } },
      },
      model: options.model,
    }),
  });
  if (!response.ok) throw describeFailure("Gemini", response.status, await readText(response));
  const payload = await response.json();
  const parts = payload?.candidates?.[0]?.content?.parts;
  const inline = Array.isArray(parts) ? parts.find((part) => part?.inlineData || part?.inline_data) : null;
  const data = inline?.inlineData?.data || inline?.inline_data?.data;
  if (!data) throw new Error("Gemini 没有返回音频数据。");
  const pcm = base64ToBytes(data);
  return { bytes: pcmToWav(pcm, { sampleRate: 24000 }), mime: "audio/wav", format: "wav" };
}

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function azureSpeech(config, text, options) {
  const base = trimSlash(config.baseUrl || "https://eastasia.tts.speech.microsoft.com");
  const url = `${base}${base.endsWith("/cognitiveservices/v1") ? "" : "/cognitiveservices/v1"}`;
  const language = config.language || "zh-CN";
  // SSML 的相对语速必须带正负号：`20%` 是「原速的 20%」，`+20%` 才是「快 20%」。
  const delta = options.speed && options.speed !== 1 ? Math.round((options.speed - 1) * 100) : 0;
  const rate = delta ? ` rate="${delta > 0 ? "+" : ""}${delta}%"` : "";
  const ssml =
    `<speak version="1.0" xml:lang="${escapeXml(language)}">` +
    `<voice name="${escapeXml(options.voice)}">` +
    `<prosody${rate}>${escapeXml(text)}</prosody>` +
    "</voice></speak>";
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": config.apiKey || "",
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-96kbitrate-mono-mp3",
      "User-Agent": "voice-reader",
    },
    body: ssml,
  });
  if (!response.ok) throw describeFailure("Azure", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("Azure 没有返回音频数据。");
  return { bytes, mime: "audio/mpeg", format: "mp3" };
}

async function miniMaxSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.minimaxi.com/v1", "/t2a_v2");
  const format = options.format === "pcm" ? "pcm" : "mp3";
  const body = {
    model: options.model,
    text,
    stream: true,
    output_format: "hex",
    stream_options: { exclude_aggregated_audio: true },
    voice_setting: {
      voice_id: options.voice,
      speed: options.speed ?? 1,
      vol: Number(config.volume) || 1,
      pitch: Number(config.pitch) || 0,
      ...(config.emotion ? { emotion: config.emotion } : {}),
    },
    audio_setting: { sample_rate: 32000, bitrate: 128000, format, channel: 1 },
    subtitle_enable: false,
  };
  if (config.languageBoost) body.language_boost = config.languageBoost;
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw describeFailure("MiniMax", response.status, await readText(response));

  const collected = [];
  for (const data of sseDataEvents(await readText(response))) {
    if (data === "[DONE]") continue;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    const code = payload?.base_resp?.status_code;
    if (typeof code === "number" && code !== 0) {
      throw new Error(`MiniMax 合成失败：${payload?.base_resp?.status_msg || code}`);
    }
    const hex = payload?.data?.audio;
    if (hex) collected.push(hexToBytes(hex));
  }
  if (!collected.length) throw new Error("MiniMax 没有返回音频数据。");
  const merged = collected.reduce((all, chunk) => {
    const out = new Uint8Array(all.length + chunk.length);
    out.set(all);
    out.set(chunk, all.length);
    return out;
  }, new Uint8Array(0));
  if (format === "pcm") {
    return { bytes: pcmToWav(merged, { sampleRate: 32000 }), mime: "audio/wav", format: "wav" };
  }
  return { bytes: merged, mime: "audio/mpeg", format: "mp3" };
}

async function qwenSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://dashscope.aliyuncs.com/api/v1", "/services/aigc/multimodal-generation/generation");
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DashScope-SSE": "enable",
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify({
      model: options.model,
      input: { text, voice: options.voice, language_type: config.language || "Auto" },
    }),
  });
  if (!response.ok) throw describeFailure("通义千问", response.status, await readText(response));

  const collected = [];
  for (const data of sseDataEvents(await readText(response))) {
    if (data === "[DONE]") continue;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    const base64 = payload?.output?.audio?.data;
    if (base64) collected.push(base64ToBytes(base64));
  }
  if (!collected.length) throw new Error("通义千问没有返回音频数据。");
  const merged = collected.reduce((all, chunk) => {
    const out = new Uint8Array(all.length + chunk.length);
    out.set(all);
    out.set(chunk, all.length);
    return out;
  }, new Uint8Array(0));
  const isWav = merged.length > 4 && merged[0] === 0x52 && merged[1] === 0x49 && merged[2] === 0x46 && merged[3] === 0x46;
  // 流式返回的 WAV 头长度字段多是占位值，重写一遍播放器才算得出时长。
  if (isWav) return { bytes: normalizeWav(merged), mime: "audio/wav", format: "wav" };
  return { bytes: pcmToWav(merged, { sampleRate: 24000 }), mime: "audio/wav", format: "wav" };
}

async function groqSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.groq.com/openai/v1", "/audio/speech");
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(config.apiKey) },
    body: JSON.stringify({ model: options.model, input: text, voice: options.voice, response_format: "wav" }),
  });
  if (!response.ok) throw describeFailure("Groq", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("Groq 没有返回音频数据。");
  return { bytes, mime: "audio/wav", format: "wav" };
}

async function xaiSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.x.ai/v1", "/tts");
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(config.apiKey) },
    body: JSON.stringify({ text, voice_id: options.voice, language: config.language || "auto" }),
  });
  if (!response.ok) throw describeFailure("xAI", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("xAI 没有返回音频数据。");
  return { bytes, mime: "audio/mpeg", format: "mp3" };
}

async function elevenLabsSpeech(config, text, options) {
  const base = trimSlash(config.baseUrl || "https://api.elevenlabs.io");
  const apiBase = base.toLowerCase().endsWith("/v1") ? base : `${base}/v1`;
  const outputFormat = config.outputFormat || "mp3_44100_128";
  const url = `${apiBase}/text-to-speech/${encodeURIComponent(options.voice)}?output_format=${encodeURIComponent(outputFormat)}`;
  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "xi-api-key": config.apiKey || "" },
    body: JSON.stringify({ text, model_id: options.model }),
  });
  if (!response.ok) throw describeFailure("ElevenLabs", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("ElevenLabs 没有返回音频数据。");
  if (outputFormat.startsWith("pcm_")) {
    const rate = Number.parseInt(outputFormat.slice(4), 10) || 44100;
    if (bytes.length % 2 !== 0) throw new Error("ElevenLabs 返回的 PCM 字节数为奇数，音频不完整。");
    return { bytes: pcmToWav(bytes, { sampleRate: rate }), mime: "audio/wav", format: "wav" };
  }
  // opus_* 返回的是 Ogg 容器，不是 MP3；mime 写错会让播放器直接拒绝。
  if (outputFormat.startsWith("opus_")) return { bytes, mime: "audio/ogg", format: "ogg" };
  if (outputFormat.startsWith("mp3_")) return { bytes, mime: "audio/mpeg", format: "mp3" };
  return { bytes, mime: mimeForFormat(options.format || "mp3"), format: options.format || "mp3" };
}

async function mimoSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.xiaomimimo.com/v1", "/chat/completions");
  const isDesign = String(options.model || "").includes("voicedesign");
  const isClone = String(options.model || "").includes("voiceclone");
  const instruction = String(config.instruction || "").trim();
  if (isDesign && !instruction) throw new Error("MiMo 声音设计需要填写风格描述。");
  if (!isDesign && !isClone && !options.voice) throw new Error("MiMo 需要选择音色。");
  if (isClone) {
    // voiceclone 的「音色」是一段参考音频的 data URI，不是名字；
    // 不校验就会把空串或半个 id 发出去，换来一个难懂的 400。
    const reference = String(options.voice || "").trim();
    if (!/^data:audio\/(mpeg|mp3|wav);base64,[A-Za-z0-9+/=]+$/i.test(reference)) {
      throw new Error("MiMo 声音克隆需要参考音频（data:audio/wav;base64,…），请检查填写的音色。");
    }
    if (reference.length > 10 * 1024 * 1024) throw new Error("MiMo 参考音频超过 10MB。");
  }

  const messages = [];
  if (instruction || isClone) messages.push({ role: "user", content: instruction || "使用参考音色朗读。" });
  messages.push({ role: "assistant", content: text });

  const audio = { format: "wav" };
  if (isDesign) audio.optimize_text_preview = false;
  else audio.voice = options.voice;

  const response = await options.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": config.apiKey || "" },
    body: JSON.stringify({ model: options.model, messages, audio, stream: false }),
  });
  if (!response.ok) throw describeFailure("MiMo", response.status, await readText(response));
  const payload = await response.json();
  const data = payload?.choices?.[0]?.message?.audio?.data;
  if (!data) throw new Error("MiMo 没有返回音频数据。");
  return { bytes: base64ToBytes(data), mime: "audio/wav", format: "wav" };
}

async function stepSpeech(config, text, options) {
  // 官方端点是 /v1/audio/speech；少了 /v1 会 404。
  const url = joinUrl(config.baseUrl || "https://api.stepfun.com/v1", "/audio/speech");
  const format = options.format || "mp3";
  const body = {
    model: options.model,
    input: text,
    voice: options.voice,
    response_format: format,
    speed: options.speed ?? 1,
    volume: 1,
    sample_rate: 24000,
  };
  if (String(options.model).trim() === "stepaudio-2.5-tts" && config.instruction) body.instruction = config.instruction;
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/octet-stream",
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw describeFailure("阶跃星辰", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("阶跃星辰没有返回音频数据。");
  if (format === "pcm") return { bytes: pcmToWav(bytes, { sampleRate: 24000 }), mime: "audio/wav", format: "wav" };
  return { bytes, mime: mimeForFormat(format), format };
}

async function fishAudioSpeech(config, text, options) {
  const url = joinUrl(config.baseUrl || "https://api.fish.audio", "/v1/tts");
  const format = options.format || "mp3";
  const voice = String(options.voice || "").trim();
  if (!voice) throw new Error("Fish Audio 需要填写参考音色（reference_id）。");
  // Fish Audio 按格式限制采样率：mp3 只接受 32000/44100，opus 只接受 48000。
  // 之前写死 24000 会让默认的 mp3 组合直接被拒。
  const sampleRate = SAMPLE_RATE_BY_FORMAT[format] || 24000;
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      model: options.model,
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify({
      text,
      format,
      temperature: 0.7,
      top_p: 0.7,
      prosody: { speed: options.speed ?? 1 },
      sample_rate: sampleRate,
      latency: "normal",
      reference_id: voice,
    }),
  });
  if (!response.ok) throw describeFailure("Fish Audio", response.status, await readText(response));
  const bytes = await readBytes(response);
  if (!bytes.length) throw new Error("Fish Audio 没有返回音频数据。");
  if (format === "pcm") return { bytes: pcmToWav(bytes, { sampleRate }), mime: "audio/wav", format: "wav" };
  return { bytes, mime: mimeForFormat(format), format };
}

/**
 * Volcengine 豆包语音合成 2.0。
 *
 * Hana 自带供应商也走同一条 `/api/v3/tts/unidirectional` 流式接口；
 * 这里复用相同请求形状，但把返回的 JSON 对象拼成一份 MP3，
 * 供 App 自己的播放器和 Hana 的语音合成适配器共同使用。
 */
function volcengineJsonObjects(text) {
  const objects = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (start < 0) {
      if (char === "{") {
        start = index;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char !== "}") continue;
    depth -= 1;
    if (depth !== 0) continue;
    try {
      objects.push(JSON.parse(text.slice(start, index + 1)));
    } catch {
      throw new Error("豆包语音合成返回了无法解析的流式数据。");
    }
    start = -1;
  }
  if (start >= 0) throw new Error("豆包语音合成返回的数据不完整。");
  return objects;
}

async function volcengineSpeech(config, text, options) {
  const base = trimSlash(config.baseUrl || "https://openspeech.bytedance.com");
  const url = joinUrl(base, "/api/v3/tts/unidirectional");
  const speed = Math.min(2, Math.max(0.5, Number(options.speed) || 1));
  const requestId =
    globalThis.crypto?.randomUUID?.() ||
    `vr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const response = await options.fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": config.apiKey || "",
      "X-Api-Resource-Id": "seed-tts-2.0",
      "X-Api-Request-Id": requestId,
      "X-Control-Require-Usage-Tokens-Return": "*",
    },
    body: JSON.stringify({
      user: { uid: requestId },
      req_params: {
        text,
        model: options.model || "seed-tts-2.0-standard",
        speaker: options.voice || "zh_female_vv_uranus_bigtts",
        audio_params: {
          format: "mp3",
          sample_rate: 24000,
          speech_rate: Math.round((speed - 1) * 100),
        },
      },
    }),
  });
  if (!response.ok) {
    const detail = String(await readText(response) || "").slice(0, 400);
    throw new Error(`豆包语音合成失败：HTTP ${response.status}${detail ? ` · ${detail}` : ""}`);
  }
  const raw = await readText(response);
  const objects = volcengineJsonObjects(raw);
  const chunks = [];
  let completed = false;
  for (const item of objects) {
    const code = Number(item?.code);
    if (code === 0 || code === 20000000) {
      if (typeof item?.data === "string" && item.data) chunks.push(base64ToBytes(item.data));
      if (code === 20000000) completed = true;
      continue;
    }
    const message = String(item?.message || item?.msg || "").trim();
    throw new Error(`豆包语音合成失败（code ${Number.isFinite(code) ? code : "未知"}）${message ? `：${message}` : ""}`);
  }
  if (!chunks.length) throw new Error("豆包语音合成没有返回音频数据。");
  if (!completed) {
    // 服务端偶尔在最后一帧前关流；有声数据仍可使用，但不能把截断伪装成成功。
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (total < 256) throw new Error("豆包语音合成提前结束，没有拿到完整音频。");
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, mime: "audio/mpeg", format: "mp3" };
}

/**
 * Qwen Audio TTS：DashScope WebSocket 三帧协议。
 *   run-task -> continue-task(文本) -> finish-task
 * 音频以二进制帧返回；PCM 需要本地包成 WAV。
 */
async function qwenAudioSpeech(config, text, options) {
  if (typeof WebSocket !== "function") throw new Error("当前运行环境不支持 WebSocket，无法使用 Qwen Audio。");
  const url = String(config.baseUrl || "wss://dashscope.aliyuncs.com/api-ws/v1/inference").trim();
  const socket = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${config.apiKey || ""}`,
    },
  });
  const taskId = `vr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const chunks = [];
  const format = String(options.format || "mp3").toLowerCase();
  const sampleRate = 22050;

  await new Promise((resolve, reject) => {
    let started = false;
    let finished = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error("Qwen Audio 合成超时（120 秒）。")), 120000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      if (error) reject(error);
      else resolve();
    }
    socket.binaryType = "arraybuffer";
    socket.addEventListener("error", () => finish(new Error("Qwen Audio 连接失败，请检查地址与密钥。")));
    socket.addEventListener("close", () => {
      if (!finished) finish(new Error("Qwen Audio 在 task-finished 前断开连接。"));
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        chunks.push(new Uint8Array(event.data));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        finish(new Error("Qwen Audio 返回了无法解析的控制帧。"));
        return;
      }
      const header = payload?.header || {};
      const name = String(header.event || "");
      if (name === "task-started") {
        started = true;
        socket.send(JSON.stringify({
          header: { action: "continue-task", task_id: taskId, streaming: "duplex" },
          payload: { input: { text } },
        }));
        socket.send(JSON.stringify({
          header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
          payload: { input: {} },
        }));
        return;
      }
      if (name === "task-finished") {
        finished = true;
        finish();
        return;
      }
      if (name === "task-failed" || name === "error") {
        const message = header.error_message || header.error_code || payload?.payload?.message || name;
        finish(new Error(`Qwen Audio 合成失败：${message}`));
      }
    });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        header: { action: "run-task", task_id: taskId, streaming: "duplex" },
        payload: {
          task_group: "audio",
          task: "tts",
          function: "SpeechSynthesizer",
          model: options.model,
          parameters: {
            text_type: "PlainText",
            voice: options.voice,
            format,
            sample_rate: sampleRate,
          },
          input: {},
        },
      }));
      setTimeout(() => {
        if (!started) finish(new Error("Qwen Audio 30 秒内没有进入 task-started。"));
      }, 30000);
    });
  });

  if (!chunks.length) throw new Error("Qwen Audio 没有返回音频。");
  const bytes = chunks.reduce((all, chunk) => {
    const merged = new Uint8Array(all.length + chunk.length);
    merged.set(all, 0);
    merged.set(chunk, all.length);
    return merged;
  }, new Uint8Array(0));
  if (format === "pcm") return { bytes: pcmToWav(bytes, { sampleRate }), mime: "audio/wav", format: "wav" };
  return { bytes, mime: mimeForFormat(format), format };
}

const IMPLEMENTATIONS = {
  "vr-volcengine-speech": volcengineSpeech,
  "vr-openai-speech": openAiSpeech,
  "vr-openai-realtime": openAiRealtime,
  "vr-deepseek-speech": deepSeekSpeech,
  "vr-gemini-speech": geminiSpeech,
  "vr-azure-speech": azureSpeech,
  "vr-minimax-speech": miniMaxSpeech,
  "vr-qwen-speech": qwenSpeech,
  "vr-groq-speech": groqSpeech,
  "vr-xai-speech": xaiSpeech,
  "vr-elevenlabs-speech": elevenLabsSpeech,
  "vr-mimo-speech": mimoSpeech,
  "vr-step-speech": stepSpeech,
  "vr-fish-audio-speech": fishAudioSpeech,
  "vr-qwen-audio-speech": qwenAudioSpeech,
};

/** 某些服务商能列出可用音色，交给设置页直接下拉选。 */
export const VOICE_LISTING = {
  "vr-elevenlabs": async (config, fetch) => {
    const base = trimSlash(config.baseUrl || "https://api.elevenlabs.io");
    const apiBase = base.toLowerCase().endsWith("/v1") ? base : `${base}/v1`;
    const response = await fetch(`${apiBase}/voices`, {
      method: "GET",
      headers: { "xi-api-key": config.apiKey || "" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    return (payload?.voices || [])
      .filter((voice) => voice?.voice_id)
      .map((voice) => ({ id: voice.voice_id, displayName: voice.name || voice.voice_id }));
  },
};

export function hasImplementation(protocolId) {
  return Object.prototype.hasOwnProperty.call(IMPLEMENTATIONS, protocolId);
}

/**
 * 合成一段文字。
 * @returns {Promise<{bytes: Uint8Array, mime: string, format: string}>}
 */
export async function synthesize(protocolId, config, text, options = {}) {
  const impl = IMPLEMENTATIONS[protocolId];
  if (!impl) throw new Error(`不支持的语音协议：${protocolId}`);
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境没有可用的 fetch。");
  const clean = String(text || "").trim();
  if (!clean) throw new Error("要朗读的文字是空的。");

  let result;
  try {
    result = await impl(config || {}, clean, {
      fetch: fetchImpl,
      model: options.model,
      voice: options.voice,
      speed: options.speed,
      format: options.format,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const apiKey = String(config?.apiKey || "").trim();
    throw new Error(apiKey ? message.split(apiKey).join("[REDACTED]") : message);
  }
  if (!result?.bytes?.length) throw new Error("合成结果没有音频数据。");
  return result;
}

export { combineWav, bytesToBase64 };
