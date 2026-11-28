/**
 * ASR 输入音频的轻量处理。
 *
 * 云端文件转写大多接受 mp3/wav/webm；少数供应商（DeepSeek、Step、火山）
 * 只认 WAV / PCM。这里不引入 ffmpeg，只处理最常见的 PCM16 WAV：
 *   - 读取采样率、声道、位深；
 *   - 下混单声道、线性重采样到 16k；
 *   - 重新封装为 WAV。
 * 非 WAV 容器保持原样，交给能接受它的供应商；需要 PCM 的供应商会得到明确错误。
 */

const RIFF = 0x46464952;
const WAVE = 0x45564157;

export function sniffAudio(bytes, name = "") {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const lower = String(name || "").toLowerCase();
  if (b.length >= 12 && readU32(b, 0) === RIFF && readU32(b, 8) === WAVE) {
    return { format: "wav", mime: "audio/wav", ext: "wav" };
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return { format: "webm", mime: "audio/webm", ext: "webm" };
  }
  if (b.length >= 4 && String.fromCharCode(b[0], b[1], b[2], b[3]) === "OggS") {
    return { format: "ogg", mime: "audio/ogg", ext: "ogg" };
  }
  if (b.length >= 3 && String.fromCharCode(b[0], b[1], b[2]) === "ID3") {
    return { format: "mp3", mime: "audio/mpeg", ext: "mp3" };
  }
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    return { format: "mp3", mime: "audio/mpeg", ext: "mp3" };
  }
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) {
    return { format: "m4a", mime: "audio/mp4", ext: "m4a" };
  }
  if (lower.endsWith(".flac") || (b.length >= 4 && String.fromCharCode(b[0], b[1], b[2], b[3]) === "fLaC")) {
    return { format: "flac", mime: "audio/flac", ext: "flac" };
  }
  return { format: "bin", mime: "application/octet-stream", ext: lower.split(".").pop() || "bin" };
}

function readU16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

/** 解析 PCM WAV；不是 PCM/结构损坏时返回 null。 */
export function parseWav(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (b.length < 44 || readU32(b, 0) !== RIFF || readU32(b, 8) !== WAVE) return null;
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= b.length) {
    const id = String.fromCharCode(b[offset], b[offset + 1], b[offset + 2], b[offset + 3]);
    const size = readU32(b, offset + 4);
    const body = offset + 8;
    if (body + size > b.length + 1) break;
    if (id === "fmt " && size >= 16) {
      let format = readU16(b, body);
      const channels = readU16(b, body + 2);
      const sampleRate = readU32(b, body + 4);
      const bitsPerSample = readU16(b, body + 14);
      if (format === 0xfffe && size >= 26) {
        // WAVE_FORMAT_EXTENSIBLE：子格式 GUID 的前两字节就是真正的 format tag。
        format = readU16(b, body + 24);
      }
      fmt = { format, channels, sampleRate, bitsPerSample };
    } else if (id === "data") {
      data = { offset: body, length: size };
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) return null;
  if (fmt.format !== 1 || fmt.bitsPerSample !== 16) return null;
  if (!fmt.channels || !fmt.sampleRate) return null;
  const available = Math.min(data.length, b.length - data.offset);
  if (available <= 0) return null;
  return {
    ...fmt,
    dataOffset: data.offset,
    dataLength: available,
    pcm: b.subarray(data.offset, data.offset + available),
    durationMs: Math.round((available / (fmt.channels * 2)) / fmt.sampleRate * 1000),
  };
}

/** PCM16 多声道 -> 单声道 16k PCM16。 */
export function resamplePcm16(pcm, { sampleRate, channels, targetRate = 16000 }) {
  if (!pcm?.length || !sampleRate || !channels) return new Uint8Array(0);
  const frames = Math.floor(pcm.length / (channels * 2));
  if (frames <= 0) return new Uint8Array(0);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) {
      const index = (i * channels + c) * 2;
      const value = (pcm[index] | (pcm[index + 1] << 8)) << 16 >> 16;
      sum += value / 32768;
    }
    mono[i] = sum / channels;
  }
  if (sampleRate === targetRate) {
    const out = new Int16Array(frames);
    for (let i = 0; i < frames; i += 1) out[i] = Math.max(-32768, Math.min(32767, Math.round(mono[i] * 32768)));
    return new Uint8Array(out.buffer);
  }
  const ratio = sampleRate / targetRate;
  const outFrames = Math.max(1, Math.round(frames / ratio));
  const out = new Int16Array(outFrames);
  for (let i = 0; i < outFrames; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(frames - 1, left + 1);
    const frac = position - left;
    const value = mono[left] * (1 - frac) + mono[right] * frac;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
  }
  return new Uint8Array(out.buffer);
}

/** 把任意 PCM16 WAV 转成 16k 单声道 WAV；不支持时返回 null。 */
export function toWav16kMono(bytes) {
  const parsed = parseWav(bytes);
  if (!parsed) return null;
  const pcm = resamplePcm16(parsed.pcm, {
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    targetRate: 16000,
  });
  return { bytes: pcm16ToWav(pcm, 16000), sampleRate: 16000, durationMs: Math.round((pcm.length / 2) / 16000 * 1000) };
}

export function pcm16ToWav(pcm, sampleRate = 16000) {
  const data = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm || []);
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  writeAscii(header, 0, "RIFF");
  view.setUint32(4, 36 + data.length, true);
  writeAscii(header, 8, "WAVE");
  writeAscii(header, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(header, 36, "data");
  view.setUint32(40, data.length, true);
  const out = new Uint8Array(44 + data.length);
  out.set(header, 0);
  out.set(data, 44);
  return out;
}

function writeAscii(bytes, offset, text) {
  for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
}

/** 从 WAV 里取 PCM；不是 PCM16 WAV 时返回 null。 */
export function extractPcm16(bytes) {
  const parsed = parseWav(bytes);
  if (!parsed) return null;
  return {
    pcm: parsed.pcm,
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    durationMs: parsed.durationMs,
  };
}
