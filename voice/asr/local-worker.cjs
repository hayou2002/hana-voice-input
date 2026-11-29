/*
 * 本地 ASR 子进程。
 *
 * 由 App 主进程 spawn，参数：
 *   --runtime <sherpa-onnx 包目录>
 *   --model-dir <模型目录>
 *   --model-id <模型 id>
 *   --audio <16k 单声道 PCM16 WAV>
 *   --language <auto|zh|en|...>
 *
 * 输出一行 JSON 到 stdout，绝不把模型日志混进结果（日志走 stderr）。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("不是 RIFF/WAVE 文件");
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && size >= 16) {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = { offset: body, length: size };
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAV 缺少 fmt/data");
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error("只支持 PCM16 WAV");
  const frames = Math.floor(Math.min(data.length, buf.length - data.offset) / (fmt.channels * 2));
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c += 1) {
      const index = data.offset + (i * fmt.channels + c) * 2;
      sum += buf.readInt16LE(index) / 32768;
    }
    samples[i] = sum / fmt.channels;
  }
  return { sampleRate: fmt.sampleRate, samples };
}

function main() {
  const runtime = arg("runtime");
  const modelDir = arg("model-dir");
  const modelId = arg("model-id");
  const audioPath = arg("audio");
  const language = arg("language", "auto");
  let sherpa;
  try {
    sherpa = require(path.join(runtime, "index.js"));
  } catch (error) {
    const wasm = path.join(runtime, "sherpa-onnx-wasm-nodejs.wasm");
    let wasmSize = -1;
    try {
      wasmSize = fs.statSync(wasm).size;
    } catch {
      /* ignore */
    }
    throw new Error(
      `加载 sherpa-onnx 失败：${error instanceof Error ? error.message : String(error)}` +
        `（node=${process.version} execArgv=${JSON.stringify(process.execArgv)} wasm=${wasmSize}` +
        ` NODE_OPTIONS=${JSON.stringify(process.env.NODE_OPTIONS || "")}` +
        ` NODE_PATH=${JSON.stringify(process.env.NODE_PATH || "")}` +
        ` ELECTRON_RUN_AS_NODE=${JSON.stringify(process.env.ELECTRON_RUN_AS_NODE || "")}）`,
    );
  }
  const audio = readWav(audioPath);
  if (audio.sampleRate !== 16000) {
    throw new Error(`本地模型需要 16k 音频，当前是 ${audio.sampleRate}`);
  }

  const commonModel = {
    tokens: path.join(modelDir, "tokens.txt"),
    numThreads: 1,
    provider: "cpu",
    debug: 0,
  };
  const featConfig = { sampleRate: 16000, featureDim: 80 };

  let text = "";
  if (modelId === "zipformer-zh-en-mobile-2023-02-20") {
    const recognizer = sherpa.createOnlineRecognizer({
      featConfig,
      modelConfig: {
        ...commonModel,
        transducer: {
          encoder: path.join(modelDir, "encoder-epoch-99-avg-1.int8.onnx"),
          decoder: path.join(modelDir, "decoder-epoch-99-avg-1.onnx"),
          joiner: path.join(modelDir, "joiner-epoch-99-avg-1.int8.onnx"),
        },
      },
      decodingMethod: "greedy_search",
      enableEndpoint: 0,
    });
    const stream = recognizer.createStream();
    const chunk = 1600;
    for (let start = 0; start < audio.samples.length; start += chunk) {
      stream.acceptWaveform(16000, audio.samples.subarray(start, start + chunk));
      while (recognizer.isReady(stream)) recognizer.decode(stream);
    }
    stream.inputFinished();
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    text = String(recognizer.getResult(stream)?.text || "");
    recognizer.free?.();
  } else {
    const modelConfig = { ...commonModel };
    if (modelId.startsWith("sense-voice")) {
      modelConfig.senseVoice = {
        model: path.join(modelDir, "model.int8.onnx"),
        language: language || "auto",
        useInverseTextNormalization: 1,
      };
    } else {
      modelConfig.paraformer = { model: path.join(modelDir, "model.int8.onnx") };
    }
    const recognizer = sherpa.createOfflineRecognizer({
      featConfig,
      modelConfig,
      decodingMethod: "greedy_search",
    });
    const stream = recognizer.createStream();
    stream.acceptWaveform(16000, audio.samples);
    recognizer.decode(stream);
    text = String(recognizer.getResult(stream)?.text || "");
    recognizer.free?.();
  }

  process.stdout.write(`${JSON.stringify({ ok: true, text: text.trim() })}\n`);
}

try {
  main();
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
