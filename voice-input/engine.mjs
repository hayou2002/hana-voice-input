import crypto from "node:crypto";
import https from 'node:https';
export function speechAgent(port){
  if(!port)return undefined;
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('无效代理端口');
  const agent=new https.Agent({proxyEnv:{HTTPS_PROXY:'http://127.0.0.1:'+port}});
  return agent;
}
import fs from "node:fs";
import path from "node:path";
import WebSocket from './vendor/ws/lib/websocket.js';
import OpusScript from './vendor/opusscript/index.js';
const APP_KEY = "OrnqKvSSrs";
const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320;
const FRAME_BYTES = FRAME_SAMPLES * 2;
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

export class Transcript {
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

  snapshot() {
    const committed = [...this.sentences.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, text]) => text);
    return {
      text: joinText(committed),
      unstable: String(this.current || "").trim(),
    };
  }
}

export function registrationRequest(url,init,agent){
  if(!agent)return fetch(url,init);
  return new Promise((resolve,reject)=>{
    const req=https.request(url,{agent,method:'POST',headers:init.headers,signal:init.signal},res=>{
      let body='';res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk;if(body.length>1048576)res.destroy(Error('注册响应过大'))});
      res.on('error',reject);res.on('end',()=>resolve({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode,text:async()=>body}));
    });req.on('error',reject);req.end(init.body);
  });
}
export class DoubaoCredentials {
  constructor(dataDir, logger, agent) {
    this.agent=agent;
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
        const response = await registrationRequest(`${endpoint}?${new URLSearchParams(query)}`, {
          method: "POST",
          headers: {
            "User-Agent": userAgent(phone),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          redirect: "error", signal: AbortSignal.timeout(3200),
        }, this.agent);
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

export class DoubaoSession {
  constructor({ credentials, language, logger, onPartial, agent }) {
    this.agent = agent;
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
      agent:this.agent,
      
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
      const unstable = this.transcript.snapshot().unstable;
      if (text && (text !== this.lastPartial || unstable !== this.lastUnstable)) {
        this.lastPartial = text;
        this.lastUnstable = unstable;
        try {
          this.onPartial?.(text, unstable);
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
    if (this.closed) throw Error('连接在定稿前中断');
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
        if (partial) reject(new Error("未确认最终结果"));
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
    if (this.disposed) return;
    this.disposed = true;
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