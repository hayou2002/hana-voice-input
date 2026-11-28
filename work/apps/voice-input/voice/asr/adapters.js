/**
 * ASR 协议适配器。
 *
 * Hana 宿主的识别服务按 model.protocolId 找适配器；本 App 用同一个
 * `voice-reader-asr` 协议注册所有用户方案，再按 model.id（= 方案 id）
 * 分发到具体供应商。这样：
 *   - 一个供应商卡片下可以放多家云端、设备端、本地模型；
 *   - 每家的 baseUrl / apiKey 互不覆盖；
 *   - 宿主不需要认识所有协议。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { base64ToBytes, bytesToBase64 } from "../audio.js";
import { extractPcm16, pcm16ToWav, resamplePcm16, sniffAudio, toWav16kMono } from "./audio-file.js";

const DEFAULT_TIMEOUT_MS = 120000;
const AUDIO_MAX_BYTES = 32 * 1024 * 1024;

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function joinUrl(base, suffix) {
  return `${trimSlash(base)}${suffix}`;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error || "");
}

function redact(message, apiKey) {
  const key = String(apiKey || "").trim();
  if (!key || key.length < 4) return message;
  return String(message).split(key).join("[REDACTED]");
}

function assertHttpUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} 的接口地址无效：${value || "(空)"}`);
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error(`${label} 需要 http/https 接口地址，当前是 ${url.protocol}`);
  }
  return url;
}

function coerceBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Buffer.isBuffer?.(value)) return new Uint8Array(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (typeof value === "object") {
    for (const key of ["bytes", "data", "content", "buffer", "body"]) {
      if (value[key] !== undefined) {
        const nested = coerceBytes(value[key]);
        if (nested) return nested;
      }
    }
  }
  return null;
}

/**
 * 读取宿主交给适配器的音频。
 *
 * 先试同机路径；App 沙箱拒绝时，用 ResourceIO 按 session-file 读取。
 */
export async function loadAudio(input, sdk) {
  const file = input?.file || {};
  if (file.bytes?.length) {
    return {
      bytes: file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes),
      name: file.filename || file.displayName || "recording.wav",
      mime: file.mime || "",
      file,
    };
  }
  const candidates = [file.realPath, file.filePath].filter((item) => typeof item === "string" && item);
  for (const candidate of candidates) {
    try {
      const bytes = new Uint8Array(fs.readFileSync(candidate));
      if (bytes.length) {
        return {
          bytes,
          name: file.filename || file.displayName || path.basename(candidate),
          mime: file.mime || "",
          file,
        };
      }
    } catch {
      /* 继续尝试 ResourceIO */
    }
  }

  const fileId = file.id || file.fileId;
  const sessionId = file.sessionId;
  const sessionPath = file.sessionPath;
  if (fileId && sdk?.resources?.read) {
    const attempts = [
      {
        kind: "session-file",
        fileId,
        ...(sessionId ? { sessionId } : {}),
        ...(sessionPath ? { sessionPath } : {}),
      },
      {
        kind: "session-file",
        id: fileId,
        ...(sessionId ? { sessionId } : {}),
        ...(sessionPath ? { sessionPath } : {}),
      },
    ];
    for (const ref of attempts) {
      try {
        const result = await sdk.resources.read(ref);
        const bytes = coerceBytes(result);
        if (bytes?.length) {
          return {
            bytes,
            name: file.filename || file.displayName || "audio.wav",
            mime: file.mime || "",
            file,
          };
        }
      } catch {
        /* 继续下一个 ref 形状 */
      }
    }
  }

  throw new Error(`无法读取录音文件${file.filename ? `：${file.filename}` : ""}。`);
}

function multipartBody(fields, file) {
  const boundary = `----voiceReader${crypto.randomBytes(12).toString("hex")}`;
  const encoder = new TextEncoder();
  const parts = [];
  for (const [name, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
    ));
  }
  if (file?.bytes?.length) {
    const filename = String(file.name || "recording.wav").replace(/["\r\n]/g, "_");
    parts.push(encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || "file"}"; filename="${filename}"\r\n` +
      `Content-Type: ${file.mime || "application/octet-stream"}\r\n\r\n`,
    ));
    parts.push(file.bytes);
    parts.push(encoder.encode("\r\n"));
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const body = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function parseJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`服务返回的不是 JSON：${text.slice(0, 200)}`);
  }
}

function errorMessageOf(payload) {
  if (!payload) return "";
  if (typeof payload === "string") return payload;
  const candidates = [
    payload.error?.message,
    payload.error?.detail,
    payload.detail,
    payload.message,
    payload.msg,
    payload.base_resp?.status_msg,
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return "";
}

async function assertOk(response, label, apiKey) {
  if (response.ok) return;
  let body = "";
  try {
    body = await response.text();
  } catch {
    /* ignore */
  }
  let detail = body;
  try {
    detail = errorMessageOf(JSON.parse(body)) || body;
  } catch {
    /* 保留原始文本 */
  }
  throw new Error(redact(`${label} 转写失败：HTTP ${response.status}${detail ? ` · ${String(detail).slice(0, 400)}` : ""}`, apiKey));
}

function fetchOf(input) {
  if (typeof input?.fetch === "function") return input.fetch;
  if (typeof globalThis.fetch === "function") return globalThis.fetch;
  throw new Error("当前运行环境没有可用的 fetch。");
}

function withTimeout(promise, timeoutMs, label) {
  if (!(timeoutMs > 0)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${Math.round(timeoutMs / 1000)} 秒）。`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function languageField(profile) {
  const value = String(profile?.language || "").trim();
  return value && value.toLowerCase() !== "auto" ? value : "";
}

function extractChatText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
      .join("")
      .trim();
  }
  return "";
}

function extractSseText(body) {
  const pieces = [];
  for (const event of String(body || "").split(/\r?\n/)) {
    const trimmed = event.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const json = JSON.parse(data);
      const text = json?.text ?? json?.delta ?? json?.content ?? json?.transcript ??
        json?.data?.text ?? json?.result?.text ?? json?.output?.text;
      if (typeof text === "string" && text.trim()) pieces.push(text);
    } catch {
      /* 非 JSON 的 data 行忽略 */
    }
  }
  return pieces.join("").trim();
}

function realtimeUrl(value) {
  let url;
  try {
    url = new URL(String(value || "wss://api.openai.com/v1/realtime").trim());
  } catch {
    throw new Error(`OpenAI Realtime 的接口地址无效：${value || "(空)"}`);
  }
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (!/^wss?:$/.test(url.protocol)) {
    throw new Error(`OpenAI Realtime 需要 wss/ws 接口地址，当前是 ${url.protocol}`);
  }
  if (!url.searchParams.has("intent")) url.searchParams.set("intent", "transcription");
  return url.toString();
}

function toPcm24kMono(bytes) {
  const wav = extractPcm16(bytes);
  if (!wav) {
    throw new Error("OpenAI Realtime 文件转写只支持 PCM16 WAV，当前录音格式无法转换为 24kHz 单声道 PCM。");
  }
  const pcm = resamplePcm16(wav.pcm, {
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    targetRate: 24000,
  });
  if (!pcm.length) throw new Error("OpenAI Realtime 转换录音后没有得到有效音频。");
  return pcm;
}

async function realtimeWebSocketClient() {
  if (typeof globalThis.WebSocket === "function") {
    return { Ctor: globalThis.WebSocket, source: "global" };
  }
  try {
    const module = await import("ws");
    const Ctor = module.WebSocket || module.default;
    if (typeof Ctor === "function") return { Ctor, source: "ws" };
  } catch {
    /* 没有安装 ws 时继续给出明确错误 */
  }
  throw new Error("当前运行环境没有可用的 WebSocket 客户端；请使用 Node 22+，或在 App 运行环境中安装 ws。");
}

function realtimeSocket(client, url, apiKey) {
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (client.source === "ws") {
    return new client.Ctor(url, { headers });
  }
  // Node 22+ 的 WebSocketInit 支持握手 Header；带上 realtime 子协议兼容 OpenAI。
  return new client.Ctor(url, { protocols: ["realtime"], headers });
}

function realtimeStatusError(status) {
  switch (Number(status)) {
    case 401:
      return "OpenAI Realtime 认证失败（401）：接口密钥无效或已过期。";
    case 403:
      return "OpenAI Realtime 访问被拒绝（403）：当前密钥无权使用该接口或模型。";
    case 404:
      return "OpenAI Realtime 接口不存在（404）：请检查 Realtime 地址、模型或账号权限。";
    default:
      return "";
  }
}

function realtimeHttpStatus(text) {
  const match = String(text || "").match(/\b(401|403|404)\b/);
  return match ? Number(match[1]) : 0;
}

function realtimeServerError(payload) {
  const error = payload?.error;
  const status = Number(error?.status || payload?.status || error?.status_code || 0);
  const statusMessage = realtimeStatusError(status);
  if (statusMessage) return statusMessage;
  const code = String(error?.code || error?.type || "").toLowerCase();
  if (code === "invalid_api_key") {
    return "OpenAI Realtime 认证失败：接口密钥无效或已过期。";
  }
  if (code === "insufficient_quota") {
    return "OpenAI Realtime 额度不足，请检查账户余额。";
  }
  const detail = typeof error === "string" ? error : errorMessageOf(payload);
  return `OpenAI Realtime 返回错误${detail ? `：${String(detail).slice(0, 400)}` : "。"}`;
}

/* ── 各家协议 ── */

async function openAiCompatible(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = String(profile.baseUrl || "").trim();
  assertHttpUrl(base, "语音识别");
  const url = joinUrl(base, "/audio/transcriptions");
  const multipart = multipartBody(
    {
      model: profile.model,
      language: languageField(profile),
      response_format: profile.presetId === "groq" ? "json" : "",
    },
    {
      bytes: audio.bytes,
      name: audio.name,
      mime: audio.mime || sniffAudio(audio.bytes, audio.name).mime,
    },
  );
  const response = await withTimeout(
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey || ""}`,
        "Content-Type": multipart.contentType,
      },
      body: multipart.body,
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "语音识别",
  );
  await assertOk(response, "语音识别", profile.apiKey);
  const payload = await parseJson(response);
  const text = String(payload?.text || "").trim();
  if (!text) throw new Error("语音识别返回了空文本。");
  return { text, language: languageField(profile) || undefined };
}

async function deepSeekTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = trimSlash(profile.baseUrl || "https://api.deepseek.com/v1");
  const url = base.endsWith("/v1") ? `${base}/tools/asr` : `${base}/v1/tools/asr`;
  const wav = toWav16kMono(audio.bytes);
  if (!wav) throw new Error("DeepSeek 识别只接受 PCM16 WAV，当前录音格式无法转换。");
  const multipart = multipartBody({}, { bytes: wav.bytes, name: "recording.wav", mime: "audio/wav" });
  const response = await withTimeout(
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey || ""}`,
        "Content-Type": multipart.contentType,
      },
      body: multipart.body,
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "DeepSeek 识别",
  );
  await assertOk(response, "DeepSeek", profile.apiKey);
  const payload = await parseJson(response);
  const text = String(payload?.text || payload?.data?.text || "").trim();
  if (!text) throw new Error("DeepSeek 识别返回了空文本。");
  return { text };
}

async function elevenLabsTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = String(profile.baseUrl || "https://api.elevenlabs.io").trim();
  assertHttpUrl(base, "ElevenLabs 识别");
  const multipart = multipartBody(
    {
      model_id: profile.model,
      tag_audio_events: "false",
      timestamps_granularity: "none",
      language_code: languageField(profile),
    },
    {
      bytes: audio.bytes,
      name: audio.name,
      mime: audio.mime || sniffAudio(audio.bytes, audio.name).mime,
    },
  );
  const response = await withTimeout(
    fetch(joinUrl(base, "/speech-to-text"), {
      method: "POST",
      headers: {
        "xi-api-key": profile.apiKey || "",
        "Content-Type": multipart.contentType,
      },
      body: multipart.body,
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "ElevenLabs 识别",
  );
  await assertOk(response, "ElevenLabs", profile.apiKey);
  const payload = await parseJson(response);
  const text = String(payload?.text || payload?.transcript || "").trim();
  if (!text) throw new Error("ElevenLabs 识别返回了空文本。");
  return { text };
}

function audioDataUrl(audio, mime = "audio/wav") {
  return `data:${mime};base64,${bytesToBase64(audio.bytes)}`;
}

async function dashScopeTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = String(profile.baseUrl || "https://dashscope.aliyuncs.com/compatible-mode/v1").trim();
  assertHttpUrl(base, "DashScope 识别");
  const response = await withTimeout(
    fetch(joinUrl(base, "/chat/completions"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey || ""}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: profile.model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: { data: audioDataUrl(audio, audio.mime || "audio/wav") },
              },
            ],
          },
        ],
        stream: false,
        asr_options: {
          ...(languageField(profile) ? { language: languageField(profile) } : {}),
          enable_itn: false,
        },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "DashScope 识别",
  );
  await assertOk(response, "DashScope", profile.apiKey);
  const payload = await parseJson(response);
  const text = extractChatText(payload);
  if (!text) throw new Error("DashScope 识别返回了空文本。");
  return { text };
}

async function qwenAudioTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = trimSlash(profile.baseUrl || "https://dashscope.aliyuncs.com/api/v1");
  const endpoint = base.endsWith("/api/v1")
    ? `${base}/services/aigc/multimodal-generation/generation`
    : `${base}/api/v1/services/aigc/multimodal-generation/generation`;
  const wav = toWav16kMono(audio.bytes);
  const bytes = wav?.bytes || audio.bytes;
  const response = await withTimeout(
    fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey || ""}`,
        "Content-Type": "application/json",
        "X-DashScope-SSE": "disable",
      },
      body: JSON.stringify({
        model: profile.model,
        input: {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "input_audio",
                  input_audio: { data: `data:audio/wav;base64,${bytesToBase64(bytes)}` },
                },
              ],
            },
          ],
        },
        parameters: {
          format: "wav",
          sample_rate: String(wav?.sampleRate || 16000),
          ...(languageField(profile) ? { language_hints: [languageField(profile)] } : {}),
        },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "Qwen Audio 识别",
  );
  await assertOk(response, "Qwen Audio", profile.apiKey);
  const payload = await parseJson(response);
  const text = String(payload?.output?.text || payload?.text || "").trim();
  if (!text) throw new Error("Qwen Audio 识别返回了空文本。");
  return { text };
}

async function mimoTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = String(profile.baseUrl || "https://api.xiaomimimo.com/v1").trim();
  assertHttpUrl(base, "MiMo 识别");
  const response = await withTimeout(
    fetch(joinUrl(base, "/chat/completions"), {
      method: "POST",
      headers: {
        "api-key": profile.apiKey || "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: profile.model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: { data: audioDataUrl(audio, audio.mime || "audio/wav") },
              },
            ],
          },
        ],
        asr_options: { language: languageField(profile) || "auto" },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "MiMo 识别",
  );
  await assertOk(response, "MiMo", profile.apiKey);
  const payload = await parseJson(response);
  const text = extractChatText(payload);
  if (!text) throw new Error("MiMo 识别返回了空文本。");
  return { text };
}

async function stepTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = trimSlash(profile.baseUrl || "https://api.stepfun.com");
  const wav = toWav16kMono(audio.bytes);
  if (!wav) throw new Error("阶跃星辰识别只接受 PCM16 WAV，当前录音格式无法转换。");
  const pcm = extractPcm16(wav.bytes);
  if (!pcm) throw new Error("阶跃星辰识别无法读取 WAV 数据。");
  const response = await withTimeout(
    fetch(`${base}/v1/audio/asr/sse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey || ""}`,
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        audio: {
          data: bytesToBase64(pcm.pcm),
          input: {
            transcription: {
              model: profile.model,
              enable_itn: true,
              enable_timestamp: false,
              ...(languageField(profile) ? { language: languageField(profile) } : {}),
              ...(Array.isArray(profile.options?.hotwords) && profile.options.hotwords.length
                ? { hotwords: profile.options.hotwords }
                : {}),
            },
            format: {
              type: "pcm",
              codec: "pcm_s16le",
              rate: pcm.sampleRate,
              bits: 16,
              channel: 1,
            },
          },
        },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "阶跃星辰识别",
  );
  await assertOk(response, "阶跃星辰", profile.apiKey);
  const body = await response.text();
  const text = extractSseText(body) || String(JSON.parse(body || "{}")?.text || "").trim();
  if (!text) throw new Error("阶跃星辰识别返回了空文本。");
  return { text };
}

async function volcengineTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = String(profile.baseUrl || "https://openspeech.bytedance.com").trim();
  assertHttpUrl(base, "火山识别");
  const wav = toWav16kMono(audio.bytes);
  if (!wav) throw new Error("火山识别只接受 PCM16 WAV，当前录音格式无法转换。");
  const response = await withTimeout(
    fetch(joinUrl(base, "/api/v3/auc/bigmodel/recognize/flash"), {
      method: "POST",
      headers: {
        "X-Api-Key": profile.apiKey || "",
        "X-Api-Resource-Id": profile.options?.resourceId || "volc.bigasr.auc_turbo",
        "X-Api-Request-Id": crypto.randomUUID(),
        "X-Api-Sequence": "-1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user: { uid: profile.apiKey || "voice-reader" },
        audio: {
          data: bytesToBase64(wav.bytes),
          format: "wav",
          rate: 16000,
          bits: 16,
          channel: 1,
          ...(languageField(profile) ? { language: languageField(profile) } : {}),
        },
        request: {
          model_name: "bigmodel",
          enable_itn: true,
          enable_punc: true,
          enable_timestamp: false,
        },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "火山识别",
  );
  await assertOk(response, "火山", profile.apiKey);
  const payload = await parseJson(response);
  const utterances = payload?.result?.utterances;
  const text = String(
    payload?.text ||
    payload?.result?.text ||
    (Array.isArray(utterances) ? utterances.map((item) => item?.text || "").join("") : ""),
  ).trim();
  if (!text) throw new Error("火山识别返回了空文本。");
  return { text };
}

async function doubaoImeTranscribe(profile, audio, input) {
  const fetch = fetchOf(input);
  const base = trimSlash(profile.baseUrl || "http://127.0.0.1:41999");
  assertHttpUrl(base, "豆包输入法识别");
  const wav = toWav16kMono(audio.bytes);
  if (!wav) throw new Error("豆包输入法识别只接受 PCM16 WAV，当前录音格式无法转换。");
  const response = await withTimeout(
    fetch(joinUrl(base, "/api/v3/auc/bigmodel/recognize/flash"), {
      method: "POST",
      headers: {
        "X-Api-Key": "",
        "X-Api-Resource-Id": profile.options?.resourceId || "volc.bigasr.auc_turbo",
        "X-Api-Request-Id": crypto.randomUUID(),
        "X-Api-Sequence": "-1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user: { uid: "voice-reader" },
        audio: {
          data: bytesToBase64(wav.bytes),
          format: "wav",
          rate: 16000,
          bits: 16,
          channel: 1,
          ...(languageField(profile) ? { language: languageField(profile) } : {}),
        },
        request: {
          model_name: "bigmodel",
          enable_itn: true,
          enable_punc: true,
          enable_timestamp: false,
        },
      }),
    }),
    input.timeoutMs || DEFAULT_TIMEOUT_MS,
    "豆包输入法识别",
  );
  await assertOk(response, "豆包输入法", "");
  const payload = await parseJson(response);
  const utterances = payload?.result?.utterances;
  const text = String(
    payload?.text ||
    payload?.result?.text ||
    (Array.isArray(utterances) ? utterances.map((item) => item?.text || "").join("") : ""),
  ).trim();
  if (!text) throw new Error("豆包输入法识别返回了空文本。");
  return { text };
}

async function openAiRealtimeTranscribe(profile, audio, input) {
  const apiKey = String(profile.apiKey || "").trim();
  if (!apiKey) throw new Error("OpenAI Realtime 需要填写接口密钥。");
  const pcm = toPcm24kMono(audio.bytes);
  const model = String(profile.model || "gpt-live-transcribe").trim() || "gpt-live-transcribe";
  const url = realtimeUrl(profile.options?.websocketUrl || profile.baseUrl);
  const client = await realtimeWebSocketClient();
  const timeoutMs = Number(input?.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_TIMEOUT_MS;

  return await new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    let httpStatus = 0;
    let deltaText = "";
    let timer;

    const closeSocket = (code, reason) => {
      if (!socket) return;
      try {
        if (socket.readyState === 1) socket.close(code, reason);
        else if (socket.readyState === 0) {
          if (typeof socket.terminate === "function") socket.terminate();
          else socket.close(code, reason);
        }
      } catch {
        /* 连接可能已由服务端关闭 */
      }
    };

    const fail = (message, closeCode = 4000) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSocket(closeCode, "failed");
      reject(new Error(message));
    };

    const succeed = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSocket(1000, "done");
      resolve({ text });
    };

    const sendJson = (payload) => {
      if (!socket || socket.readyState !== 1) {
        throw new Error("WebSocket 连接尚未就绪。");
      }
      socket.send(JSON.stringify(payload));
    };

    const sendAudio = async () => {
      try {
        if (settled) {
          closeSocket(1000, "done");
          return;
        }
        sendJson({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24000 },
                transcription: { model },
                turn_detection: null,
              },
            },
          },
        });

        for (let offset = 0; offset < pcm.length; offset += 4096) {
          if (settled) return;
          if (offset > 0) await new Promise((done) => setTimeout(done, 1));
          sendJson({
            type: "input_audio_buffer.append",
            audio: bytesToBase64(pcm.subarray(offset, offset + 4096)),
          });
        }
        if (!settled) sendJson({ type: "input_audio_buffer.commit" });
      } catch (error) {
        fail(`OpenAI Realtime 发送音频失败：${errorText(error)}`);
      }
    };

    const handleMessage = (event) => {
      if (settled) return;
      if (typeof event?.data !== "string") {
        fail("OpenAI Realtime 返回了不支持的消息格式。");
        return;
      }
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        fail("OpenAI Realtime 返回了无法解析的消息。");
        return;
      }
      switch (payload?.type) {
        case "conversation.item.input_audio_transcription.delta":
          deltaText += String(payload.delta || "");
          break;
        case "conversation.item.input_audio_transcription.text":
          if (typeof payload.text === "string" && payload.text) deltaText = payload.text;
          break;
        case "conversation.item.input_audio_transcription.completed": {
          const transcript = typeof payload.transcript === "string" ? payload.transcript.trim() : "";
          const text = transcript || deltaText.trim();
          if (!text) {
            fail("OpenAI Realtime 没有识别到文字。");
            return;
          }
          succeed(text);
          break;
        }
        case "conversation.item.input_audio_transcription.failed":
        case "error":
          fail(realtimeServerError(payload));
          break;
        default:
          break;
      }
    };

    const handleError = (event) => {
      if (settled) return;
      const detail = String(event?.error?.message || event?.message || event?.error || "").trim();
      const status = httpStatus || realtimeHttpStatus(detail);
      const statusMessage = realtimeStatusError(status);
      fail(statusMessage || `OpenAI Realtime WebSocket 连接失败${detail ? `：${detail}` : "。"}`);
    };

    const handleClose = (event) => {
      if (settled) return;
      const statusMessage = realtimeStatusError(httpStatus);
      if (statusMessage) {
        fail(statusMessage);
        return;
      }
      const code = Number(event?.code || 0);
      const reason = String(event?.reason || "").trim();
      fail(
        `OpenAI Realtime 连接在转写完成前关闭（WebSocket 关闭码 ${code || "未知"}${reason ? `：${reason}` : ""}）。`,
      );
    };

    try {
      socket = realtimeSocket(client, url, apiKey);
    } catch (error) {
      reject(new Error(`OpenAI Realtime WebSocket 创建失败：${errorText(error)}`));
      return;
    }

    timer = setTimeout(() => {
      fail(`OpenAI Realtime 转写超时（${Math.round(timeoutMs / 1000)} 秒）。`);
    }, timeoutMs);

    socket.addEventListener("open", () => {
      void sendAudio();
    });
    socket.addEventListener("message", handleMessage);
    socket.addEventListener("error", handleError);
    socket.addEventListener("close", handleClose);

    if (typeof socket.on === "function") {
      socket.on("unexpected-response", (request, response) => {
        httpStatus = Number(response?.statusCode || 0);
        try {
          request?.destroy();
        } catch {
          /* ignore */
        }
        fail(
          realtimeStatusError(httpStatus) ||
          `OpenAI Realtime WebSocket 握手失败（HTTP ${httpStatus || "未知"}）。`,
        );
      });
    }
  });
}

/**
 * 按方案分发。返回 { text, language?, durationMs? }。
 * 失败时抛出带供应商名、但不含密钥的错误。
 */
export async function transcribeProfile(profile, input, deps = {}) {
  if (!profile) throw new Error("找不到要使用的语音识别方案。");
  const requestInput =
    input?.fetch || typeof deps?.sdk?.network?.fetch !== "function"
      ? input
      : { ...input, fetch: (url, init) => deps.sdk.network.fetch(url, init) };
  const audio = await loadAudio(requestInput, deps.sdk);
  if (audio.bytes.length > AUDIO_MAX_BYTES) {
    throw new Error(`录音文件超过 ${Math.round(AUDIO_MAX_BYTES / 1024 / 1024)}MB，无法转写。`);
  }
  const sniffed = sniffAudio(audio.bytes, audio.name);
  const normalized = {
    ...audio,
    mime: audio.mime || sniffed.mime,
    name: audio.name || `recording.${sniffed.ext}`,
  };

  try {
    switch (profile.presetId) {
      case "openai-whisper":
      case "openai-gpt4o":
      case "groq":
      case "mistral":
        return await openAiCompatible(profile, normalized, requestInput);
      case "deepseek":
        return await deepSeekTranscribe(profile, normalized, requestInput);
      case "elevenlabs":
        return await elevenLabsTranscribe(profile, normalized, requestInput);
      case "dashscope":
        return await dashScopeTranscribe(profile, normalized, requestInput);
      case "qwen-audio":
        return await qwenAudioTranscribe(profile, normalized, requestInput);
      case "mimo":
        return await mimoTranscribe(profile, normalized, requestInput);
      case "step":
        return await stepTranscribe(profile, normalized, requestInput);
      case "volcengine":
        return await volcengineTranscribe(profile, normalized, requestInput);
      case "doubao-ime":
        return await doubaoImeTranscribe(profile, normalized, requestInput);
      case "system":
        throw new Error("系统语音识别暂不支持文件转写；请改用云端方案或本地模型。");
      case "local-sherpa": {
        const { transcribeLocal } = await import("./local.js");
        return await transcribeLocal(profile, requestInput, deps);
      }
      case "openai-realtime":
        return await openAiRealtimeTranscribe(profile, normalized, requestInput);
      default:
        throw new Error(`尚未实现该识别协议：${profile.presetId}`);
    }
  } catch (error) {
    throw new Error(redact(errorText(error), profile.apiKey));
  }
}

export { pcm16ToWav, base64ToBytes };
