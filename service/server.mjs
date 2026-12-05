import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import OpusScript from "opusscript";

const APP_KEY = "OrnqKvSSrs";
const SERVICE_VERSION = "0.3.1";
const DEFAULT_PORT = 41999;
const LOCAL_HOST = "127.0.0.1";
const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320;
const FRAME_BYTES = FRAME_SAMPLES * 2;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const APP = {
  aid: "401734",
  app_name: "oime",
  channel: "official",
  version_code: "100406010",
  version_name: "1.4.6",
  manifest_version_code: "100406010",
  update_version_code: "100406010",
  package: "com.bytedance.android.doubaoime",
};

const PHONES = [
  {
    brand: "google",
    model: "Pixel 7 Pro",
    os: "16",
    api: "36",
    build: "BP2A.250605.031.A2",
    resolution: "1080*2340",
    dpi: "420",
  },
  {
    brand: "google",
    model: "Pixel 8",
    os: "15",
    api: "35",
    build: "AP4A.250205.002",
    resolution: "1080*2400",
    dpi: "420",
  },
  {
    brand: "samsung",
    model: "SM-S9210",
    os: "14",
    api: "34",
    build: "UP1A.231005.007",
    resolution: "1080*2340",
    dpi: "480",
  },
];

const globalKey = Symbol.for("hana.nativeVoiceButton.doubaoService");

function nowMs() {
  return Date.now();
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString("hex");
}

function userAgent(phone) {
  return `com.bytedance.android.doubaoime/${APP.version_code} (Linux; U; Android ${phone.os}; en_US; ${phone.model}; Build/${phone.build}; Cronet/TTNetVersion:94cf429a 2025-11-17 QuicVersion:1f89f732 2025-05-08)`;
}

function appParams(cdid, phone) {
  return {
    ...APP,
    device_platform: "android",
    os: "android",
    os_api: phone.api,
    os_version: phone.os,
    device_type: phone.model,
    device_brand: phone.brand,
    device_model: phone.model,
    resolution: phone.resolution,
    dpi: phone.dpi,
    language: "zh",
    timezone: "8",
    access: "wifi",
    rom: phone.build,
    rom_version: phone.build,
    ssmix: "a",
    _rticket: String(nowMs()),
    cdid,
    ac: "wifi",
  };
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 读取 multipart/form-data 里第一个文件字段。
 * Hana 的 openai-audio-transcriptions 适配器只发一个 file 字段，够用。
 */
function readMultipartAudio(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers["content-type"] || "");
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!boundaryMatch) {
      reject(new Error("multipart 缺少 boundary"));
      return;
    }
    const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("录音文件过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const body = Buffer.concat(chunks);
        const delimiter = Buffer.from(boundary);
        const fields = {};
        let file = null;
        let offset = body.indexOf(delimiter);
        while (offset >= 0) {
          const headerStart = offset + delimiter.length + 2;
          const headerEnd = body.indexOf("\r\n\r\n", headerStart);
          if (headerEnd < 0) break;
          const header = body.toString("utf8", headerStart, headerEnd);
          const next = body.indexOf(delimiter, headerEnd + 4);
          if (next < 0) break;
          const dataEnd = Math.max(headerEnd + 4, next - 2);
          const fieldName = /name="([^"]*)"/i.exec(header)?.[1] || "";
          if (/filename=/i.test(header)) {
            const mime =
              /content-type:\s*([^\r\n]+)/i.exec(header)?.[1]?.trim() || "audio/wav";
            const name = /filename="([^"]*)"/i.exec(header)?.[1] || "audio.wav";
            file = { bytes: body.subarray(headerEnd + 4, dataEnd), mime, name };
          } else if (fieldName) {
            fields[fieldName] = body.toString("utf8", headerEnd + 4, dataEnd);
          }
          offset = next;
        }
        if (!file) {
          reject(new Error("multipart 里没有 file 字段"));
          return;
        }
        resolve({ ...file, model: fields.model || "", language: fields.language || "" });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function makeLogger(dataDir, base) {
  const logFile = path.join(dataDir, "doubao-service.log");
  fs.mkdirSync(dataDir, { recursive: true });
  const write = (level, message) => {
    const line = `${new Date().toISOString()} [${level}] ${message}`;
    try {
      fs.appendFileSync(logFile, `${line}\n`, "utf8");
    } catch {
      // Logging must never break dictation.
    }
    try {
      const target = base?.[level] || base?.info || base?.log;
      if (typeof target === "function") target.call(base, `[doubao] ${message}`);
    } catch {
      // Host logger is best effort.
    }
  };
  return {
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
    logFile,
  };
}

function varint(value) {
  const out = [];
  let n = Number(value);
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

function fieldString(field, value) {
  const data = Buffer.from(value, "utf8");
  return Buffer.concat([varint((field << 3) | 2), varint(data.length), data]);
}

function fieldBytes(field, data) {
  return Buffer.concat([varint((field << 3) | 2), varint(data.length), data]);
}

function fieldVarint(field, value) {
  return Buffer.concat([varint(field << 3), varint(value)]);
}

function encodeRequest({ token = "", method, payload = "", audio = null, requestId, frame = 0 }) {
  const parts = [];
  if (token) parts.push(fieldString(2, token));
  parts.push(fieldString(3, "ASR"));
  parts.push(fieldString(5, method));
  if (payload) parts.push(fieldString(6, payload));
  if (audio && audio.length) parts.push(fieldBytes(7, audio));
  parts.push(fieldString(8, requestId));
  if (frame) parts.push(fieldVarint(9, frame));
  return Buffer.concat(parts);
}

function readVarint(buffer, offset) {
  let result = 0;
  let factor = 1;
  for (let i = offset; i < buffer.length && i < offset + 10; i += 1) {
    const byte = buffer[i];
    result += (byte & 0x7f) * factor;
    if (!(byte & 0x80)) return [result, i + 1];
    factor *= 128;
  }
  throw new Error("truncated varint");
}

function parseFields(buffer) {
  const fields = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const [key, next] = readVarint(buffer, offset);
    offset = next;
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let value;
    if (wire === 0) {
      const [number, after] = readVarint(buffer, offset);
      value = number;
      offset = after;
    } else if (wire === 2) {
      const [length, after] = readVarint(buffer, offset);
      value = buffer.subarray(after, after + length);
      offset = after + length;
    } else if (wire === 5) {
      value = buffer.subarray(offset, offset + 4);
      offset += 4;
    } else if (wire === 1) {
      value = buffer.subarray(offset, offset + 8);
      offset += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return fields;
}

function parseResponse(buffer) {
  const fields = parseFields(buffer);
  const text = (field) => {
    const value = fields.get(field)?.[0];
    return value ? Buffer.from(value).toString("utf8") : "";
  };
  return {
    event: text(4),
    status: Number(fields.get(5)?.[0] || 0),
    message: text(6),
    result: text(7),
  };
}

function joinText(parts) {
  const clean = parts.map((part) => String(part || "").trim()).filter(Boolean);
  let result = "";
  for (const part of clean) {
    if (!result) {
      result = part;
      continue;
    }
    const left = result[result.length - 1];
    const right = part[0];
    const needsSpace = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right);
    result += `${needsSpace ? " " : ""}${part}`;
  }
  return result;
}

class Transcript {
  constructor() {
    this.sentences = new Map();
    this.current = "";
    this.nextIndex = 0;
  }

  result() {
    const parts = [...this.sentences.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, text]) => text);
    if (this.current) parts.push(this.current);
    return joinText(parts);
  }

  update(resultJson) {
    const parsed = safeJsonParse(resultJson);
    const results = parsed?.results;
    if (!Array.isArray(results)) return null;
    const hasIndex = results.some((item) => item && item.index !== undefined);
    if (!hasIndex) {
      const text = results.find((item) => item && typeof item.text === "string" && item.text.trim())?.text || "";
      if (!text) return null;
      this.sentences.clear();
      this.current = text;
      return this.result();
    }
    for (const item of results) {
      if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
      const extra = item.extra || {};
      const final =
        extra.nonstream_result === true ||
        (item.is_interim === false && item.is_vad_finished === true);
      if (final) {
        const index = Number.isFinite(Number(item.index)) ? Number(item.index) : this.nextIndex;
        this.sentences.set(index, item.text);
        this.nextIndex = Math.max(this.nextIndex, index + 1);
        this.current = "";
      } else {
        this.current = item.text;
      }
    }
    return this.result();
  }
}

function parseWav(buffer) {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("not a RIFF/WAVE file");
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buffer.subarray(body, Math.min(body + size, buffer.length));
    }
    offset = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("missing WAV fmt/data chunk");
  if (fmt.format !== 1 || fmt.bits !== 16) {
    throw new Error(`unsupported WAV format (format=${fmt.format}, bits=${fmt.bits})`);
  }
  if (!fmt.channels || !fmt.sampleRate) throw new Error("invalid WAV metadata");
  const frameCount = Math.floor(data.length / 2 / fmt.channels);
  const mono = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < fmt.channels; channel += 1) {
      sum += data.readInt16LE((frame * fmt.channels + channel) * 2) / 32768;
    }
    mono[frame] = sum / fmt.channels;
  }
  return { ...fmt, samples: mono, durationMs: Math.round((frameCount / fmt.sampleRate) * 1000) };
}

function resampleTo16k(input, sourceRate) {
  if (sourceRate === SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = Math.max(-32768, Math.min(32767, Math.round(input[i] * 32767)));
    }
    return out;
  }
  const ratio = sourceRate / SAMPLE_RATE;
  const length = Math.max(0, Math.floor(input.length / ratio));
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(input.length - 1, left + 1);
    const value = input[left] + (input[right] - input[left]) * (position - left);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
  }
  return out;
}

function decodeAudioBase64(input) {
  if (typeof input !== "string" || !input.trim()) throw new Error("missing audio data");
  const comma = input.indexOf(",");
  const payload = input.startsWith("data:") && comma >= 0 ? input.slice(comma + 1) : input;
  return Buffer.from(payload, "base64");
}

class DoubaoCredentials {
  constructor(dataDir, logger) {
    this.file = path.join(dataDir, "doubao-credentials.json");
    this.logger = logger;
  }

  load() {
    const data = readJson(this.file);
    return data && typeof data.deviceId === "string" && data.deviceId ? data : null;
  }

  save(data) {
    atomicWriteJson(this.file, data);
  }

  reset() {
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      // Best effort.
    }
  }

  async ensure() {
    const existing = this.load();
    if (existing) return existing;
    const credentials = await this.register();
    this.save(credentials);
    return credentials;
  }

  async register() {
    const phone = PHONES[Math.floor(Math.random() * PHONES.length)];
    const cdid = crypto.randomUUID();
    const openudid = randomHex(8);
    const clientudid = crypto.randomUUID();
    const query = appParams(cdid, phone);
    const header = {
      ...query,
      device_id: 0,
      install_id: 0,
      cdid,
      openudid,
      clientudid,
      region: "CN",
      tz_name: "Asia/Shanghai",
      tz_offset: 28800,
      sim_region: "cn",
      carrier_region: "cn",
      cpu_abi: "arm64-v8a",
      build_serial: "unknown",
      not_request_sender: 0,
      sig_hash: "",
      google_aid: "",
      mc: "",
      serial_number: "",
    };
    const body = { magic_tag: "ss_app_log", header, _gen_time: nowMs() };
    const endpoints = [
      "https://log-klink.zijieapi.com/service/2/device_register/",
      "https://log.snssdk.com/service/2/device_register/",
    ];
    let lastError = null;
    for (const endpoint of endpoints) {
      try {
        const response = await fetch(`${endpoint}?${new URLSearchParams(query)}`, {
          method: "POST",
          headers: {
            "User-Agent": userAgent(phone),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12000),
        });
        const text = await response.text();
        this.logger.warn(`device register ${new URL(endpoint).hostname}: HTTP ${response.status}`);
        if (!response.ok) {
          lastError = new Error(`device registration failed: HTTP ${response.status}`);
          continue;
        }
        const json = safeJsonParse(text);
        const deviceId =
          (typeof json?.device_id_str === "string" && json.device_id_str) ||
          (json?.device_id ? String(json.device_id) : "");
        if (!deviceId || deviceId === "0") {
          lastError = new Error("device registration returned no device_id");
          continue;
        }
        this.logger.info(`registered Doubao IME device ${deviceId.slice(0, 6)}…`);
        return {
          deviceId,
          installId:
            (typeof json?.install_id_str === "string" && json.install_id_str) ||
            (json?.install_id ? String(json.install_id) : ""),
          cdid,
          openudid,
          clientudid,
          phone,
          appKey: APP_KEY,
          createdAt: new Date().toISOString(),
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("device registration failed");
  }
}

class DoubaoSession {
  constructor({ credentials, language, logger, onPartial }) {
    this.credentials = credentials;
    this.language = language || "";
    this.logger = logger;
    this.onPartial = onPartial;
    this.socket = null;
    this.requestId = crypto.randomUUID();
    this.transcript = new Transcript();
    this.encoder = new OpusScript(SAMPLE_RATE, 1, OpusScript.Application.AUDIO);
    this.ready = false;
    this.closed = false;
    this.frameIndex = 0;
    this.startedAt = nowMs();
    this.queue = [];
    this.waiters = new Map();
    this.finished = null;
  }

  async open() {
    const url = `wss://frontier-audio-ime-ws.doubao.com/ocean/api/v1/ws?aid=${APP.aid}&device_id=${encodeURIComponent(this.credentials.deviceId)}`;
    this.socket = new WebSocket(url, {
      headers: {
        "User-Agent": userAgent(this.credentials.phone || PHONES[0]),
        "proto-version": "v2",
        "x-custom-keepalive": "true",
      },
      handshakeTimeout: 12000,
      perMessageDeflate: false,
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Doubao WebSocket connect timeout")), 12000);
      this.socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      this.socket.once("close", (code, reason) => {
        clearTimeout(timer);
        reject(new Error(`Doubao WebSocket closed during connect: ${code} ${String(reason || "")}`));
      });
    });
    this.socket.on("message", (data) => this.handleMessage(Buffer.from(data)));
    this.socket.on("close", () => {
      this.closed = true;
      this.resolveWaiters(new Error("Doubao WebSocket closed"));
    });
    this.socket.on("error", (error) => this.resolveWaiters(error));

    this.send({
      token: this.credentials.appKey || APP_KEY,
      method: "StartTask",
      requestId: this.requestId,
    });
    await this.waitForEvent("TaskStarted", 12000);
    const session = {
      audio_info: { channel: 1, format: "speech_opus", sample_rate: SAMPLE_RATE },
      enable_punctuation: true,
      enable_speech_rejection: true,
      extra: {
        app_name: "oime",
        cell_compress_rate: 8,
        did: this.credentials.deviceId,
        enable_asr_threepass: false,
        enable_asr_twopass: true,
        input_mode: "stream",
      },
    };
    this.send({
      token: this.credentials.appKey || APP_KEY,
      method: "StartSession",
      payload: JSON.stringify(session),
      requestId: this.requestId,
    });
    await this.waitForEvent("SessionStarted", 12000);
    this.ready = true;
    for (const samples of this.queue.splice(0)) this.pushPcm(samples);
  }

  send({ token = "", method, payload = "", audio = null, requestId, frame = 0 }) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(encodeRequest({ token, method, payload, audio, requestId, frame }));
  }

  pushPcm(samples) {
    if (this.closed) return;
    if (!this.ready) {
      this.queue.push(samples);
      return;
    }
    const packet = this.encoder.encode(Buffer.from(samples.buffer), FRAME_SAMPLES);
    const frame = this.frameIndex === 0 ? 1 : 3;
    const timestamp = this.startedAt + this.frameIndex * 20;
    this.send({
      method: "TaskRequest",
      payload: JSON.stringify({ extra: {}, timestamp_ms: timestamp }),
      audio: packet,
      requestId: this.requestId,
      frame,
    });
    this.frameIndex += 1;
  }

  handleMessage(buffer) {
    let response;
    try {
      response = parseResponse(buffer);
    } catch (error) {
      this.logger.warn(`failed to parse Doubao response: ${error.message}`);
      return;
    }
    if (!response.event && !response.result) return;
    if (response.event.endsWith("Failed")) {
      const error = new Error(
        `Doubao ${response.event} ${response.status}: ${response.message || "unknown error"}`,
      );
      this.resolveWaiters(error);
      return;
    }
    if (response.result) {
      const text = this.transcript.update(response.result);
      if (text && text !== this.lastPartial) {
        this.lastPartial = text;
        try {
          this.onPartial?.(text);
        } catch {
          // UI callback must not break the session.
        }
      }
    }
    const waiter = this.waiters.get(response.event);
    if (waiter) {
      this.waiters.delete(response.event);
      waiter.resolve(response);
    }
    if (response.event === "SessionFinished") {
      this.finishResolver?.resolve(this.transcript.result());
    }
  }

  waitForEvent(event, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(event);
        reject(new Error(`Doubao ${event} timeout`));
      }, timeoutMs);
      this.waiters.set(event, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  resolveWaiters(error) {
    for (const [event, waiter] of this.waiters) {
      this.waiters.delete(event);
      waiter.reject(error);
    }
    this.finishResolver?.reject(error);
  }

  async finish() {
    if (this.closed) return this.transcript.result();
    const timestamp = this.startedAt + this.frameIndex * 20;
    this.send({
      method: "TaskRequest",
      payload: JSON.stringify({ extra: {}, timestamp_ms: timestamp }),
      requestId: this.requestId,
      frame: 9,
    });
    this.send({
      token: this.credentials.appKey || APP_KEY,
      method: "FinishSession",
      requestId: this.requestId,
    });
    const timeoutMs = 10000 + Math.ceil((this.frameIndex * 20) / 200);
    const text = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const partial = this.transcript.result();
        if (partial) resolve(partial);
        else reject(new Error("Doubao final transcript timeout"));
      }, timeoutMs);
      this.finishResolver = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
    this.close();
    return text;
  }

  close() {
    this.closed = true;
    try {
      this.encoder.delete?.();
    } catch {
      // Ignore encoder cleanup errors.
    }
    try {
      this.socket?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

class LiveTranscription {
  constructor({ service, socket, language }) {
    this.service = service;
    this.socket = socket;
    this.language = language || "";
    this.session = null;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.finalSent = false;
  }

  async start() {
    try {
      const credentials = await this.service.credentials.ensure();
      this.session = new DoubaoSession({
        credentials,
        language: this.language,
        logger: this.service.logger,
        onPartial: (text) => this.send({ type: "partial", text }),
      });
      await this.session.open();
      this.service.logger.info("live session started");
      this.send({ type: "started" });
    } catch (error) {
      this.service.logger.error(`live session failed to start: ${error.message}`);
      this.send({ type: "error", message: error.message });
      this.close();
    }
  }

  pushPcm(buffer) {
    if (!this.session || this.closed) return;
    this.buffer = Buffer.concat([this.buffer, buffer]);
    while (this.buffer.length >= FRAME_BYTES) {
      const frame = this.buffer.subarray(0, FRAME_BYTES);
      this.buffer = this.buffer.subarray(FRAME_BYTES);
      const samples = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i += 1) samples[i] = frame.readInt16LE(i * 2);
      this.session.pushPcm(samples);
    }
  }

  async finish() {
    if (this.finalSent) return;
    this.finalSent = true;
    if (this.buffer.length > 0) {
      const padded = Buffer.alloc(FRAME_BYTES);
      this.buffer.copy(padded);
      const samples = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i += 1) samples[i] = padded.readInt16LE(i * 2);
      this.session?.pushPcm(samples);
      this.buffer = Buffer.alloc(0);
    }
    try {
      const text = this.session ? await this.session.finish() : "";
      this.send({ type: "final", text: text || "" });
      this.service.logger.info(`live session finished (${text.length} chars)`);
    } catch (error) {
      this.service.logger.error(`live session finish failed: ${error.message}`);
      this.send({ type: "error", message: error.message });
    } finally {
      this.close();
      setTimeout(() => {
        try {
          if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1000, "done");
        } catch {
          // Ignore socket close errors.
        }
      }, 50);
    }
  }

  send(payload) {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(payload));
  }

  close() {
    this.closed = true;
    this.session?.close();
  }
}

/**
 * 把 Hana 的 OpenAI Realtime transcription WebSocket 协议接到豆包流式会话。
 *
 * Hana 的 openai-realtime-transcription 适配器固定送 24kHz PCM，这里做
 * 有状态线性重采样到豆包需要的 16kHz，再把豆包的累计 partial 转成
 * OpenAI 的 delta 事件。
 */
class Pcm24To16Resampler {
  constructor() {
    this.pending = new Float32Array(0);
    this.position = 0;
    this.ratio = 24000 / SAMPLE_RATE;
  }

  push(buffer) {
    const count = Math.floor(buffer.length / 2);
    if (!count) return new Int16Array(0);
    const incoming = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      incoming[index] = buffer.readInt16LE(index * 2) / 32768;
    }
    const data = new Float32Array(this.pending.length + incoming.length);
    data.set(this.pending);
    data.set(incoming, this.pending.length);
    return this.resample(data);
  }

  flush() {
    return this.resample(this.pending, true);
  }

  resample(data, flush = false) {
    const output = [];
    let position = this.position;
    const limit = flush ? data.length - 1 : data.length - 2;
    while (position <= limit) {
      const left = Math.floor(position);
      const right = Math.min(data.length - 1, left + 1);
      const value = data[left] + (data[right] - data[left]) * (position - left);
      output.push(Math.max(-32768, Math.min(32767, Math.round(value * 32767))));
      position += this.ratio;
    }
    const consumed = Math.max(0, Math.min(data.length, Math.floor(position)));
    this.pending = data.slice(consumed);
    this.position = Math.max(0, position - consumed);
    return new Int16Array(output);
  }
}

class RealtimeTranscription {
  constructor({ service, socket, language, sampleRate }) {
    this.service = service;
    this.socket = socket;
    this.language = language || "";
    this.sampleRate = sampleRate || 24000;
    this.resampler = new Pcm24To16Resampler();
    this.session = null;
    this.startPromise = null;
    this.pcmBuffer = Buffer.alloc(0);
    this.lastPartial = "";
    this.closed = false;
    this.finalSent = false;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const credentials = await this.service.credentials.ensure();
      this.session = new DoubaoSession({
        credentials,
        language: this.language,
        logger: this.service.logger,
        onPartial: (text) => this.partial(text),
      });
      await this.session.open();
      this.service.logger.info("realtime ASR session started");
    })().catch((error) => {
      this.service.logger.error(`realtime ASR failed to start: ${error.message}`);
      this.send({ type: "error", error: { message: error.message } });
      this.close();
      throw error;
    });
    return this.startPromise;
  }

  partial(text) {
    const next = String(text || "");
    if (!next || next === this.lastPartial) return;
    if (!next.startsWith(this.lastPartial)) return;
    const delta = next.slice(this.lastPartial.length);
    this.lastPartial = next;
    if (!delta) return;
    this.send({
      type: "conversation.item.input_audio_transcription.delta",
      delta,
    });
  }

  pushBase64(encoded) {
    if (this.closed || typeof encoded !== "string" || !encoded) return;
    const samples = this.resampler.push(Buffer.from(encoded, "base64"));
    this.pushPcm(samples);
  }

  pushPcm(samples) {
    if (!samples?.length) return;
    this.pcmBuffer = Buffer.concat([
      this.pcmBuffer,
      Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
    ]);
    while (this.pcmBuffer.length >= FRAME_BYTES) {
      const frame = this.pcmBuffer.subarray(0, FRAME_BYTES);
      this.pcmBuffer = this.pcmBuffer.subarray(FRAME_BYTES);
      const frameSamples = new Int16Array(FRAME_SAMPLES);
      for (let index = 0; index < FRAME_SAMPLES; index += 1) {
        frameSamples[index] = frame.readInt16LE(index * 2);
      }
      this.session?.pushPcm(frameSamples);
    }
  }

  async commit() {
    if (this.finalSent) return;
    this.finalSent = true;
    try {
      await this.start();
      const tail = this.resampler.flush();
      this.pushPcm(tail);
      if (this.pcmBuffer.length > 0) {
        const padded = Buffer.alloc(FRAME_BYTES);
        this.pcmBuffer.copy(padded);
        const samples = new Int16Array(FRAME_SAMPLES);
        for (let index = 0; index < FRAME_SAMPLES; index += 1) {
          samples[index] = padded.readInt16LE(index * 2);
        }
        this.session?.pushPcm(samples);
        this.pcmBuffer = Buffer.alloc(0);
      }
      const transcript = this.session ? await this.session.finish() : "";
      this.send({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: transcript || "",
      });
      this.service.logger.info(`realtime ASR finished (${transcript.length} chars)`);
    } catch (error) {
      if (!this.closed) {
        this.send({ type: "error", error: { message: error.message } });
      }
    } finally {
      this.close();
    }
  }

  send(payload) {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(payload));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.session?.close();
  }
}

export class DoubaoService {
  constructor({ dataDir, port = DEFAULT_PORT, logger = null }) {
    if (!dataDir) throw new Error("DoubaoService requires dataDir");
    this.dataDir = dataDir;
    this.port = port;
    this.logger = makeLogger(dataDir, logger);
    this.credentials = new DoubaoCredentials(dataDir, this.logger);
    this.server = null;
    this.wss = null;
    this.activeLives = new Set();
    this.startedAt = null;
    this.lastError = null;
  }

  get address() {
    return `http://${LOCAL_HOST}:${this.port}`;
  }

  async start() {
    if (this.server?.listening) return this;
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url || "/", this.address);
      if (url.pathname === "/v1/realtime") {
        this.wss.handleUpgrade(req, socket, head, (ws) =>
          this.handleRealtime(ws, url),
        );
        return;
      }
      if (url.pathname !== "/stream") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleStream(ws, url));
    });
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, LOCAL_HOST);
    });
    this.startedAt = new Date().toISOString();
    this.lastError = null;
    this.logger.info(`service listening on ${this.address}`);
    return this;
  }

  async stop() {
    for (const live of this.activeLives) live.close();
    this.activeLives.clear();
    await new Promise((resolve) => this.wss?.close(() => resolve()));
    await new Promise((resolve) => this.server?.close(() => resolve()));
    this.server = null;
    this.wss = null;
  }

  status() {
    return {
      ok: true,
      engine: "doubao-ime",
      version: SERVICE_VERSION,
      port: this.port,
      address: this.address,
      running: Boolean(this.server?.listening),
      deviceRegistered: Boolean(this.credentials.load()),
      activeSessions: this.activeLives.size,
      startedAt: this.startedAt,
      lastError: this.lastError,
      logFile: this.logger.logFile,
      pid: process.pid,
    };
  }

  resetDevice() {
    this.credentials.reset();
    this.logger.info("Doubao device credentials reset");
  }

  async handleHttp(req, res) {
    this.setCors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url || "/", this.address);
    try {
      if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/status")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(this.status()));
        return;
      }
      if (req.method === "POST" && url.pathname === "/reset") {
        this.credentials.reset();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, deviceRegistered: false }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/gateway/activate") {
        const result = await this.activateGateway();
        res.writeHead(result.ok ? 200 : 500, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(result));
        return;
      }
      if (req.method === "POST" && url.pathname === "/gateway/sync-models") {
        const result = await this.syncGatewayModels();
        res.writeHead(result.ok ? 200 : 500, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(result));
        return;
      }
      if (
        req.method === "POST" &&
        (url.pathname === "/api/v3/auc/bigmodel/recognize/flash" ||
          url.pathname === "/v1/audio/transcriptions" ||
          url.pathname === "/audio/transcriptions")
      ) {
        if (
          url.pathname === "/v1/audio/transcriptions" ||
          url.pathname === "/audio/transcriptions"
        ) {
          const handled = await this.handleGatewayTranscription(req, res);
          if (handled) return;
        }
        const body = await this.readBody(req);
        const json = safeJsonParse(body.toString("utf8")) || {};
        const base64 =
          json?.audio?.data ||
          json?.audio ||
          json?.file ||
          json?.data ||
          (!url.pathname.includes("/v1/") ? null : null);
        if (!base64 || typeof base64 !== "string") {
          throw new Error("missing audio.data");
        }
        const audio = decodeAudioBase64(base64);
        const result = await this.transcribeAudio(audio, {
          language: json?.language || json?.request?.language || "",
        });
        if (url.pathname === "/v1/audio/transcriptions") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ text: result.text }));
        } else {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "X-Api-Status-Code": "20000000",
            "X-Api-Message": "OK",
          });
          res.end(
            JSON.stringify({
              result: { text: result.text },
              audio_info: { duration: result.durationMs },
            }),
          );
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not found" }));
    } catch (error) {
      this.lastError = error.message;
      this.logger.error(`HTTP ${url.pathname} failed: ${error.message}`);
      res.writeHead(500, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Api-Status-Code": "50000000",
        "X-Api-Message": encodeURIComponent(error.message),
      });
      res.end(JSON.stringify({ error: error.message }));
    }
  }

  setCors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Api-Key");
    res.setHeader("Access-Control-Max-Age", "600");
  }

  /**
   * OpenAI 兼容网关：Hana 原生的 openai-audio-transcriptions 适配器会把
   * multipart 音频 POST 到 /v1/audio/transcriptions。这里把音频转交给
   * App 自己的 /asr/host-transcribe 路由，让所有识别协议只保留一份实现。
   *
   * 返回 true 表示已经写出响应；false 表示不是网关请求，交回原处理。
   */
  async handleGatewayTranscription(req, res) {
    const contentType = String(req.headers["content-type"] || "");
    if (!contentType.includes("multipart/form-data")) return false;

    // dataDir 是 <hanaHome>/app-data/voice-input/service
    const hanaHome = path.resolve(this.dataDir, "..", "..", "..");
    const serverInfo = path.join(hanaHome, "server-info.json");
    let info;
    try {
      info = JSON.parse(fs.readFileSync(serverInfo, "utf8"));
    } catch {
      return false;
    }
    if (!info?.port || !info?.token) return false;

    const file = await readMultipartAudio(req);
    const requestedModel = file.model || "";
    const response = await fetch(
      `http://127.0.0.1:${info.port}/api/apps/voice-input/routes/asr/host-transcribe`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${info.token}`,
        },
        body: JSON.stringify({
          base64Data: file.bytes.toString("base64"),
          mime: file.mime,
          name: file.name,
          profileId: requestedModel,
          language: file.language || "",
        }),
      },
    );
    const started = await response.json().catch(() => null);
    if (!response.ok || !started?.ok || !started.jobId) {
      res.writeHead(response.status || 500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: started?.error || "语音识别启动失败" }));
      return true;
    }

    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const polled = await fetch(
        `http://127.0.0.1:${info.port}/api/apps/voice-input/routes/asr/host-transcribe/${started.jobId}`,
        { headers: { authorization: `Bearer ${info.token}` } },
      );
      const state = await polled.json().catch(() => null);
      if (polled.status === 202 || state?.status === "running") continue;
      if (!polled.ok || !state?.ok) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: state?.error || "语音识别失败" }));
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ text: String(state.text || "") }));
      return true;
    }

    res.writeHead(504, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "语音识别超时" }));
    return true;
  }

  /**
   * 把 Hana 的语音识别默认模型切到本网关。
   * 需要读 server-info.json 拿端口和 token，所以只能由本地服务做。
   */
  async activateGateway() {
    /* 先同步模型列表，避免刚加的方案还没出现在供应商里就切换。 */
    await this.syncGatewayModels().catch(() => {});
    const hanaHome = path.resolve(this.dataDir, "..", "..", "..");
    let info;
    try {
      info = JSON.parse(fs.readFileSync(path.join(hanaHome, "server-info.json"), "utf8"));
    } catch (error) {
      return { ok: false, error: `读取 Hana 服务信息失败：${error.message}` };
    }
    const storage = path.join(hanaHome, "app-data", "voice-input", "storage", "global.json");
    let config = null;
    try {
      const raw = JSON.parse(fs.readFileSync(storage, "utf8"));
      config = raw?.entries?.["voice-input-asr-v1"] || null;
    } catch {
      config = null;
    }
    const profiles = Array.isArray(config?.profiles) ? config.profiles : [];
    const active =
      profiles.find((item) => item.id === config?.activeProfileId && item.enabled !== false) ||
      profiles.find((item) => item.enabled !== false) ||
      null;
    if (!active) {
      return { ok: false, error: "还没有启用的识别方案" };
    }
    const modelId = active.presetId === "doubao-ime" ? "doubao-ime-asr" : active.id;

    const response = await fetch(`http://127.0.0.1:${info.port}/api/speech-recognition/config`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify({
        enabled: true,
        defaultModel: { provider: "doubao-ime", id: modelId },
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, error: payload?.error || `切换失败（HTTP ${response.status}）` };
    }
    return { ok: true, config: payload?.config || null };
  }

  /**
   * 把 App 里保存的识别方案同步成 Hana 供应商「语音输入」下的模型。
   *
   * 每个方案一个模型，模型 id 就是方案 id，这样 Hana 调用时能把
   * `model` 带回来，网关再按 id 找到对应方案。
   */
  async syncGatewayModels() {
    const hanaHome = path.resolve(this.dataDir, "..", "..", "..");
    let info;
    try {
      info = JSON.parse(fs.readFileSync(path.join(hanaHome, "server-info.json"), "utf8"));
    } catch (error) {
      return { ok: false, error: `读取 Hana 服务信息失败：${error.message}` };
    }
    const storage = path.join(hanaHome, "app-data", "voice-input", "storage", "global.json");
    let config = null;
    try {
      const raw = JSON.parse(fs.readFileSync(storage, "utf8"));
      config = raw?.entries?.["voice-input-asr-v1"] || null;
    } catch {
      config = null;
    }
    const profiles = Array.isArray(config?.profiles)
      ? config.profiles.filter((item) => item?.enabled !== false && item?.id)
      : [];

    const providerId = "doubao-ime";
    const base = `http://127.0.0.1:${info.port}`;
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${info.token}`,
    };

    let existing = [];
    try {
      const response = await fetch(`${base}/api/speech-recognition/providers/${providerId}/models`, {
        headers,
      });
      const payload = await response.json().catch(() => null);
      existing = Array.isArray(payload?.models) ? payload.models : [];
    } catch {
      existing = [];
    }

    const keep = new Set(["doubao-ime-asr", "doubao-ime-streaming"]);
    const errors = [];
    for (const profile of profiles) {
      keep.add(profile.id);
      const body = {
        id: profile.id,
        displayName: profile.name || profile.id,
        protocolId: "openai-audio-transcriptions",
        inputs: ["audio"],
        outputs: ["text"],
      };
      const known = existing.find((item) => item.id === profile.id);
      const url = `${base}/api/speech-recognition/providers/${providerId}/models`;
      const response = await fetch(url, {
        method: known ? "PUT" : "POST",
        headers,
        body: JSON.stringify({ model: body }),
      }).catch(() => null);
      if (!response?.ok) errors.push(profile.name || profile.id);
    }

    for (const model of existing) {
      if (keep.has(model.id)) continue;
      await fetch(`${base}/api/speech-recognition/providers/${providerId}/models`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ id: model.id }),
      }).catch(() => {});
    }

    return {
      ok: errors.length === 0,
      synced: profiles.length,
      ...(errors.length ? { error: `以下方案同步失败：${errors.join("、")}` } : {}),
    };
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(new Error("audio body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  handleStream(ws, url) {
    ws.on("message", async (data, isBinary) => {
      if (isBinary) {
        ws.live?.pushPcm(Buffer.from(data));
        return;
      }
      const message = safeJsonParse(Buffer.from(data).toString("utf8"));
      if (message?.type === "start") {
        if (ws.live) {
          ws.send(JSON.stringify({ type: "error", message: "session already started" }));
          return;
        }
        ws.live = new LiveTranscription({
          service: this,
          socket: ws,
          language: message.language || url.searchParams.get("language") || "",
        });
        this.activeLives.add(ws.live);
        ws.send(JSON.stringify({ type: "starting" }));
        await ws.live.start();
        return;
      }
      if (message?.type === "stop") {
        if (!ws.live) return;
        const live = ws.live;
        ws.live = null;
        this.activeLives.delete(live);
        await live.finish();
        return;
      }
      if (message?.type === "cancel") {
        if (!ws.live) return;
        const live = ws.live;
        ws.live = null;
        this.activeLives.delete(live);
        live.close();
        return;
      }
    });
    ws.on("close", () => {
      if (!ws.live) return;
      this.activeLives.delete(ws.live);
      ws.live.close();
      ws.live = null;
    });
    ws.on("error", (error) => this.logger.warn(`stream socket error: ${error.message}`));
    ws.send(JSON.stringify({ type: "ready", version: SERVICE_VERSION }));
  }

  handleRealtime(ws, url) {
    const realtime = new RealtimeTranscription({
      service: this,
      socket: ws,
      language: url.searchParams.get("language") || "",
      sampleRate: 24000,
    });
    this.activeLives.add(realtime);

    ws.on("message", async (data, isBinary) => {
      if (isBinary) return;
      const message = safeJsonParse(Buffer.from(data).toString("utf8"));
      if (!message || typeof message !== "object") return;
      if (message.type === "session.update") {
        const language = message?.session?.audio?.input?.transcription?.language;
        if (typeof language === "string") realtime.language = language;
        ws.send(JSON.stringify({ type: "session.updated", session: message.session }));
        void realtime.start().catch(() => {});
        return;
      }
      if (message.type === "input_audio_buffer.append") {
        realtime.pushBase64(message.audio);
        return;
      }
      if (message.type === "input_audio_buffer.commit") {
        await realtime.commit();
        return;
      }
      if (
        message.type === "input_audio_buffer.clear" ||
        message.type === "session.close"
      ) {
        realtime.close();
      }
    });
    ws.on("close", () => {
      this.activeLives.delete(realtime);
      realtime.close();
    });
    ws.on("error", (error) =>
      this.logger.warn(`realtime socket error: ${error.message}`),
    );
    ws.send(
      JSON.stringify({
        type: "session.created",
        session: { type: "transcription" },
      }),
    );
  }

  async transcribeAudio(audioBuffer, { language = "" } = {}) {
    const wav = parseWav(audioBuffer);
    const samples = resampleTo16k(wav.samples, wav.sampleRate);
    const frames = [];
    for (let offset = 0; offset < samples.length; offset += FRAME_SAMPLES) {
      const frame = new Int16Array(FRAME_SAMPLES);
      frame.set(samples.subarray(offset, offset + FRAME_SAMPLES));
      frames.push(frame);
    }
    if (frames.length === 0) throw new Error("empty audio");
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const credentials = await this.credentials.ensure();
        const session = new DoubaoSession({
          credentials,
          language,
          logger: this.logger,
          onPartial: null,
        });
        await session.open();
        for (const frame of frames) {
          session.pushPcm(frame);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const text = await session.finish();
        if (!text) throw new Error("Doubao returned an empty transcript");
        return { text, durationMs: wav.durationMs };
      } catch (error) {
        lastError = error;
        this.logger.warn(`transcription attempt ${attempt + 1} failed: ${error.message}`);
        if (/service discovery failure|SessionFailed/i.test(error.message)) {
          this.credentials.reset();
          continue;
        }
        break;
      }
    }
    throw lastError || new Error("transcription failed");
  }
}

export async function ensureDoubaoService(options) {
  const port = Number(options?.port || DEFAULT_PORT);
  const dataDir = options?.dataDir;
  if (!dataDir) throw new Error("ensureDoubaoService requires dataDir");
  const existing = globalThis[globalKey];
  if (existing && existing.dataDir === dataDir && existing.port === port && existing.server?.listening) {
    return existing;
  }
  if (existing) {
    try {
      await existing.stop();
    } catch {
      // Ignore stopping the previous instance.
    }
  }
  const service = new DoubaoService({
    dataDir,
    port,
    logger: options?.logger,
  });
  await service.start();
  globalThis[globalKey] = service;
  return service;
}
