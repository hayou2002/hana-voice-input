/**
 * WAV 变速不变调（WSOLA，Waveform Similarity Overlap-Add）。
 *
 * 纯 JS、无依赖，只处理 PCM16 WAV；其它格式、空数据或损坏输入原样返回。
 * 供协议本身不支持语速参数、但返回 WAV 时做兜底变速。
 */

const FRAME_MS = 40;
const OVERLAP_MS = 10;
const SEARCH_MS = 10;
const MIN_RATE = 0.5;
const MAX_RATE = 2;
const RATE_EPSILON = 0.01;

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function ascii(bytes, offset, length) {
  let text = "";
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[offset + i]);
  return text;
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}

/**
 * 读取 RIFF/WAVE 的 fmt 与第一个 data 块。
 * 只接受 audioFormat=1、bitsPerSample=16 的 PCM；其余返回 null。
 */
function parsePcm16Wav(bytes) {
  if (!bytes || bytes.length < 44) return null;
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fmt = null;
  let dataOffset = -1;
  let dataLength = 0;
  let offset = 12;

  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const available = bytes.length - start;

    if (id === "fmt " && !fmt) {
      if (size > available) return null;
      if (size >= 16) {
        fmt = {
          audioFormat: view.getUint16(start, true),
          channels: view.getUint16(start + 2, true),
          sampleRate: view.getUint32(start + 4, true),
          blockAlign: view.getUint16(start + 12, true),
          bitsPerSample: view.getUint16(start + 14, true),
        };
      }
    } else if (id === "data" && dataOffset < 0) {
      // 部分流式 WAV 用 0 / 0xFFFFFFFF 占位，按实际剩余字节处理；
      // 其它越界视为截断/损坏，原样返回。
      if (size === 0 || size === 0xffffffff) {
        dataOffset = start;
        dataLength = available;
        break;
      }
      if (size > available) return null;
      dataOffset = start;
      dataLength = size;
    }

    offset = start + size + (size % 2);
  }

  if (!fmt || dataOffset < 0) return null;
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) return null;
  if (!fmt.channels || !fmt.sampleRate) return null;

  // 正常情况下 blockAlign = channels * 2；个别中转站会写 0，
  // 这时按声道数推导，避免把帧切错变成噪音。
  const blockAlign = fmt.blockAlign >= fmt.channels * 2 ? fmt.blockAlign : fmt.channels * 2;
  const usableLength = dataLength - (dataLength % blockAlign);
  const frames = Math.floor(usableLength / blockAlign);
  if (frames <= 0) return null;

  return {
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    dataOffset,
    dataLength: usableLength,
    blockAlign,
    frames,
  };
}

/**
 * 在搜索窗内找与 template 最相似的输入帧起点。
 * 用 SAD（绝对差之和），从中心向两侧搜，同分时偏向中心。
 * 比较长度取 overlap 与实际可用尾部的较小值，靠近结尾时也能对齐。
 */
function findBestPosition(source, length, nominal, search, template, overlap) {
  const center = Math.max(0, Math.min(length - 1, nominal));
  const from = Math.max(0, center - search);
  const to = Math.min(length - 1, center + search);
  let bestPos = center;
  let bestScore = Infinity;

  for (let step = 0; step <= search; step += 1) {
    for (let side = 0; side < 2; side += 1) {
      if (step === 0 && side === 1) continue;
      const pos = center + (side === 0 ? step : -step);
      if (pos < from || pos > to) continue;

      const compare = Math.min(overlap, length - pos);
      if (compare <= 0) continue;
      let score = 0;
      const limit = Number.isFinite(bestScore) ? bestScore * compare : Infinity;
      for (let i = 0; i < compare; i += 1) {
        score += Math.abs(source[pos + i] - template[i]);
        if (score >= limit) break;
      }
      // 比较长度不同会偏向短窗口，按长度归一化。
      score /= compare;

      if (score < bestScore) {
        bestScore = score;
        bestPos = pos;
        if (score < 1e-6) return bestPos;
      }
    }
  }

  return bestPos;
}

/**
 * 只处理 PCM16 WAV；不支持的输入原样返回。
 *
 * @param {Uint8Array} wavBytes
 * @returns {boolean}
 */
export function canTimeStretch(wavBytes) {
  try {
    return parsePcm16Wav(asBytes(wavBytes)) !== null;
  } catch {
    return false;
  }
}

/**
 * 把 16-bit PCM 的 WAV 变速，尽量保持音高不变。
 *
 * @param {Uint8Array} wavBytes 完整 WAV（RIFF/WAVE，PCM 16-bit）
 * @param {number} rate 倍速，>1 更快，<1 更慢。1 原样返回。
 * @returns {Uint8Array} 新的 WAV
 */
export function timeStretchWav(wavBytes, rate) {
  const source = asBytes(wavBytes);
  if (!source) return wavBytes;

  const speed = Number(rate);
  if (!Number.isFinite(speed) || speed <= 0) return source;
  const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, speed));
  if (Math.abs(clamped - 1) < RATE_EPSILON) return source;

  let info;
  try {
    info = parsePcm16Wav(source);
  } catch {
    return source;
  }
  if (!info) return source;

  const { channels, sampleRate, dataOffset, blockAlign, frames } = info;
  if (frames < 2) return source;

  let frame = Math.round((sampleRate * FRAME_MS) / 1000);
  frame = Math.max(2, Math.min(frame, frames));
  let overlap = Math.round((sampleRate * OVERLAP_MS) / 1000);
  overlap = Math.max(1, Math.min(overlap, Math.floor(frame / 2)));
  const hopOut = frame - overlap;
  if (hopOut < 1) return source;

  const search = Math.max(1, Math.round((sampleRate * SEARCH_MS) / 1000));
  // rate>1 时输入步进更大，输出更短。
  const hopIn = Math.max(1, Math.round(hopOut * clamped));
  const targetFrames = Math.max(1, Math.round(frames / clamped));

  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const input = new Array(channels);
  for (let channel = 0; channel < channels; channel += 1) {
    const samples = new Float32Array(frames);
    let readOffset = dataOffset + channel * 2;
    for (let i = 0; i < frames; i += 1) {
      samples[i] = view.getInt16(readOffset, true) / 32768;
      readOffset += blockAlign;
    }
    input[channel] = samples;
  }

  const outputLength = targetFrames + frame + 1;
  const output = new Array(channels);
  for (let channel = 0; channel < channels; channel += 1) {
    output[channel] = new Float32Array(outputLength);
  }

  // 用第 0 声道做对齐搜索，所有声道共用同一个偏移，保持立体声像。
  const reference = input[0];
  const template = new Float32Array(overlap);
  let previousPos = 0;
  let outputPos = 0;
  let frameIndex = 0;

  while (outputPos < targetFrames) {
    let inputPos;
    if (frameIndex === 0) {
      inputPos = 0;
    } else {
      const nominal = frameIndex * hopIn;
      const templateStart = previousPos + hopOut;
      for (let i = 0; i < overlap; i += 1) {
        const index = templateStart + i;
        template[i] = index >= 0 && index < frames ? reference[index] : 0;
      }
      inputPos = findBestPosition(reference, frames, nominal, search, template, overlap);
    }

    for (let channel = 0; channel < channels; channel += 1) {
      const src = input[channel];
      const dst = output[channel];
      const base = outputPos;

      // 第一帧没有前文，不做淡入，避免开头被压低。
      const headLength = base > 0 ? overlap : 0;
      for (let i = 0; i < headLength; i += 1) {
        const index = inputPos + i;
        const value = index < frames ? src[index] : 0;
        dst[base + i] += value * (i / overlap);
      }

      const middleEnd = frame - overlap;
      for (let i = headLength; i < middleEnd; i += 1) {
        const index = inputPos + i;
        dst[base + i] += index < frames ? src[index] : 0;
      }

      // 尾部线性淡出，与下一帧头部淡入相加为 1。
      for (let i = middleEnd; i < frame; i += 1) {
        const index = inputPos + i;
        const value = index < frames ? src[index] : 0;
        dst[base + i] += value * ((frame - i) / overlap);
      }
    }

    previousPos = inputPos;
    outputPos += hopOut;
    frameIndex += 1;
  }

  const outBlockAlign = channels * 2;
  const dataLength = targetFrames * outBlockAlign;
  const result = new Uint8Array(44 + dataLength);
  const resultView = new DataView(result.buffer);

  writeAscii(resultView, 0, "RIFF");
  resultView.setUint32(4, 36 + dataLength, true);
  writeAscii(resultView, 8, "WAVE");
  writeAscii(resultView, 12, "fmt ");
  resultView.setUint32(16, 16, true);
  resultView.setUint16(20, 1, true);
  resultView.setUint16(22, channels, true);
  resultView.setUint32(24, sampleRate, true);
  resultView.setUint32(28, sampleRate * outBlockAlign, true);
  resultView.setUint16(32, outBlockAlign, true);
  resultView.setUint16(34, 16, true);
  writeAscii(resultView, 36, "data");
  resultView.setUint32(40, dataLength, true);

  let writeOffset = 44;
  for (let i = 0; i < targetFrames; i += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      let value = output[channel][i];
      if (value > 1) value = 1;
      else if (value < -1) value = -1;
      const sample = value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
      resultView.setInt16(writeOffset, sample, true);
      writeOffset += 2;
    }
  }

  return result;
}
