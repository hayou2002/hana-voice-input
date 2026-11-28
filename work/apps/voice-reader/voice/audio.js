/**
 * 音频字节工具：PCM→WAV、WAV 合并、mime 推断。
 * 迁移自 Kelivo lib/core/services/tts/network_tts.dart 的同名辅助逻辑。
 */

const PCM_SAMPLE_RATE_DEFAULT = 24000;

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}

/** 把 16-bit 小端单/多声道 PCM 包成 WAV。 */
export function pcmToWav(pcm, { sampleRate = PCM_SAMPLE_RATE_DEFAULT, channels = 1 } = {}) {
  const bytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const dataLength = bytes.length;
  const blockAlign = channels * 2;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataLength, true);

  const out = new Uint8Array(44 + dataLength);
  out.set(new Uint8Array(header), 0);
  out.set(bytes, 44);
  return out;
}

function isRiff(bytes) {
  return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
}

function readChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let fmt = null;
  const data = [];
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = Math.min(start + size, bytes.length);
    if (id === "fmt ") fmt = bytes.slice(start, end);
    else if (id === "data") data.push(bytes.slice(start, end));
    offset = start + size + (size % 2);
  }
  return { fmt, data };
}

/** 合并多个 WAV 的音频数据；格式不一致时退回拼接第一个。 */
export function combineWav(parts) {
  const decoded = parts.filter((part) => isRiff(part)).map((part) => readChunks(part));
  if (decoded.length === 0) return concatBytes(parts);
  const fmt = decoded[0].fmt;
  const sameFormat = decoded.every((item) => item.fmt && fmt && item.fmt.length === fmt.length && item.fmt.every((value, index) => value === fmt[index]));
  if (!sameFormat || !fmt) return parts[0];

  const body = concatBytes(decoded.flatMap((item) => item.data));
  const header = new ArrayBuffer(12);
  const headerView = new DataView(header);
  writeAscii(headerView, 0, "RIFF");
  headerView.setUint32(4, 4 + 8 + fmt.length + 8 + body.length, true);
  writeAscii(headerView, 8, "WAVE");

  const fmtHeader = new Uint8Array(8);
  const fmtView = new DataView(fmtHeader.buffer);
  writeAscii(fmtView, 0, "fmt ");
  fmtView.setUint32(4, fmt.length, true);

  const dataHeader = new Uint8Array(8);
  const dataView = new DataView(dataHeader.buffer);
  writeAscii(dataView, 0, "data");
  dataView.setUint32(4, body.length, true);

  return concatBytes([new Uint8Array(header), fmtHeader, fmt, dataHeader, body]);
}

/**
 * 在每段 WAV 之间插入一小段静音，避免段与段「贴着读」听感发赶。
 *
 * 只对格式一致的 WAV 生效；MP3/Ogg 无法在不重编码的前提下插静音，
 * 原样返回，由调用方按字节拼接。
 *
 * @param {Uint8Array[]} parts
 * @param {{ silenceMs?: number, sampleRate?: number, channels?: number }} [options]
 */
export function combineWavWithGaps(parts, { silenceMs = 120, sampleRate = 24000, channels = 1 } = {}) {
  if (parts.length <= 1) return combineWav(parts);
  const decoded = parts.filter((part) => isRiff(part)).map((part) => readChunks(part));
  if (decoded.length !== parts.length || decoded.length === 0) return combineWav(parts);

  const fmt = decoded[0].fmt;
  const sameFormat = decoded.every(
    (item) => item.fmt && fmt && item.fmt.length === fmt.length && item.fmt.every((v, i) => v === fmt[i]),
  );
  if (!sameFormat || !fmt) return combineWav(parts);

  // 从 fmt 块读真实采样率/声道，读不到就用调用方给的默认值。
  const fmtView = new DataView(fmt.buffer, fmt.byteOffset, fmt.byteLength);
  const realChannels = fmt.length >= 4 ? fmtView.getUint16(2, true) || channels : channels;
  const realRate = fmt.length >= 8 ? fmtView.getUint32(4, true) || sampleRate : sampleRate;
  const frameBytes = Math.max(2, realChannels * 2);
  const safeRate = Number.isFinite(realRate) && realRate > 0 ? realRate : sampleRate;
  const safeMs = Number.isFinite(silenceMs) ? Math.max(0, silenceMs) : 0;
  const gapFrames = Math.round((safeRate * safeMs) / 1000);
  const gapBytes = Number.isFinite(gapFrames) ? Math.floor(gapFrames) * frameBytes : 0;
  const gap = new Uint8Array(Math.max(0, Math.min(gapBytes, 48000 * 4)));

  const pieces = [];
  decoded.forEach((item, index) => {
    if (index > 0 && gap.length) pieces.push(gap);
    pieces.push(concatBytes(item.data));
  });
  const body = concatBytes(pieces);

  const header = new ArrayBuffer(12);
  const headerView = new DataView(header);
  writeAscii(headerView, 0, "RIFF");
  headerView.setUint32(4, 4 + 8 + fmt.length + 8 + body.length, true);
  writeAscii(headerView, 8, "WAVE");

  const fmtHeader = new Uint8Array(8);
  const fmtView2 = new DataView(fmtHeader.buffer);
  writeAscii(fmtView2, 0, "fmt ");
  fmtView2.setUint32(4, fmt.length, true);

  const dataHeader = new Uint8Array(8);
  const dataView = new DataView(dataHeader.buffer);
  writeAscii(dataView, 0, "data");
  dataView.setUint32(4, body.length, true);

  return concatBytes([new Uint8Array(header), fmtHeader, fmt, dataHeader, body]);
}

/**
 * 重写 WAV 头：只保留 fmt 与 data，长度字段按实际字节重算。
 *
 * DashScope 流式返回的 WAV 头里 RIFF/data 长度常是占位值（0 或 0xFFFFFFFF），
 * 播放器据此算不出时长，拖到中段就会断。原样透传会把这个毛病带进 Hana。
 * 不是合法 RIFF 时原样返回，交给调用方按 PCM 处理。
 */
export function normalizeWav(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isRiff(source)) return source;
  const { fmt, data } = readChunks(source);
  if (!fmt || !fmt.length || !data.length) return source;

  const body = concatBytes(data);
  const header = new ArrayBuffer(12);
  const headerView = new DataView(header);
  writeAscii(headerView, 0, "RIFF");
  headerView.setUint32(4, 4 + 8 + fmt.length + 8 + body.length, true);
  writeAscii(headerView, 8, "WAVE");

  const fmtHeader = new Uint8Array(8);
  const fmtView = new DataView(fmtHeader.buffer);
  writeAscii(fmtView, 0, "fmt ");
  fmtView.setUint32(4, fmt.length, true);

  const dataHeader = new Uint8Array(8);
  const dataView = new DataView(dataHeader.buffer);
  writeAscii(dataView, 0, "data");
  dataView.setUint32(4, body.length, true);

  return concatBytes([new Uint8Array(header), fmtHeader, fmt, dataHeader, body]);
}

export function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function mimeForFormat(format) {
  switch (String(format || "").toLowerCase()) {
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "pcm":
      return "audio/wav";
    case "ogg_opus":
    case "opus":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    default:
      return "audio/mpeg";
  }
}

export function extensionForFormat(format) {
  const value = String(format || "mp3").toLowerCase();
  if (value === "ogg_opus" || value === "opus") return "ogg";
  if (value === "pcm") return "wav";
  return value === "wav" ? "wav" : value === "flac" ? "flac" : "mp3";
}

export function hexToBytes(hex) {
  const clean = String(hex || "").trim();
  if (!clean || clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
    throw new Error("音频数据不是合法的十六进制。");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function base64ToBytes(value) {
  return new Uint8Array(Buffer.from(String(value || ""), "base64"));
}

export function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

/** 按 SSE 的 data 行切分响应体（Kelivo 的 _sseDataStream 等价实现）。 */
export function* sseDataEvents(body) {
  const lines = String(body || "").split(/\r?\n/);
  let buffer = [];
  for (const line of lines) {
    if (line === "") {
      if (buffer.length > 0) {
        yield buffer.join("\n");
        buffer = [];
      }
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) buffer.push(line.slice(5).replace(/^ /, ""));
  }
  if (buffer.length > 0) yield buffer.join("\n");
}
