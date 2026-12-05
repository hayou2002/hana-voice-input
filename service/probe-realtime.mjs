/**
 * OpenAI Realtime transcription 链路自检。
 *
 * 模拟 Hana 的 openai-realtime-transcription 适配器：送 24kHz PCM，
 * 检查本地服务是否回 session.updated、delta 或 completed。
 *
 * 用法：node probe-realtime.mjs [--url ws://127.0.0.1:41999/v1/realtime]
 *        [--seconds 2] [--wav 24k-16bit-mono.wav]
 */

import process from "node:process";
import fs from "node:fs";

const args = process.argv.slice(2);
const urlArg = args.indexOf("--url");
const secArg = args.indexOf("--seconds");
const wavArg = args.indexOf("--wav");
const url = urlArg >= 0
  ? args[urlArg + 1]
  : "ws://127.0.0.1:41999/v1/realtime?intent=transcription";
const seconds = secArg >= 0 ? Number(args[secArg + 1]) || 2 : 2;
const wavFile = wavArg >= 0 ? args[wavArg + 1] : "";

const RATE = 24000;
const FRAME_SAMPLES = 480;
const events = [];

const ws = new WebSocket(url);
ws.binaryType = "arraybuffer";

function log(kind, payload) {
  events.push({ kind, payload });
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  console.log(`${kind}: ${text}`);
}

ws.onopen = () => {
  log("open", url);
  ws.send(JSON.stringify({
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: RATE },
          transcription: { model: "doubao-ime-streaming", language: "auto" },
          turn_detection: null,
        },
      },
    },
  }));
};

let started = false;
let done = false;

ws.onmessage = (event) => {
  let data;
  try {
    data = JSON.parse(String(event.data));
  } catch {
    return;
  }
  log("recv", data);
  if (data.type === "session.updated" && !started) {
    started = true;
    pushTone(seconds);
  }
  if (data.type === "conversation.item.input_audio_transcription.completed") {
    done = true;
    ws.close();
  }
  if (data.type === "error") {
    done = true;
    ws.close();
  }
};

ws.onerror = () => log("error", "websocket error");
ws.onclose = () => {
  const updated = events.some((event) =>
    event.kind === "recv" && event.payload?.type === "session.updated"
  );
  const completed = events.some((event) =>
    event.kind === "recv" &&
    event.payload?.type === "conversation.item.input_audio_transcription.completed"
  );
  console.log(JSON.stringify({ ok: updated, updated, completed, done }, null, 2));
  process.exit(updated ? 0 : 1);
};

function pushTone(secondsToSend) {
  const pcm = wavFile ? readWav(wavFile) : makeTone(secondsToSend);
  let offset = 0;
  const timer = setInterval(() => {
    if (done || ws.readyState !== WebSocket.OPEN) {
      clearInterval(timer);
      return;
    }
    const frame = pcm.subarray(offset, offset + FRAME_SAMPLES * 2);
    ws.send(JSON.stringify({
      type: "input_audio_buffer.append",
      audio: Buffer.from(frame).toString("base64"),
    }));
    offset += frame.length;
    if (offset >= pcm.length) {
      clearInterval(timer);
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        }
      }, 120);
    }
  }, 20);
}

function makeTone(secondsToSend) {
  const total = RATE * secondsToSend;
  const buffer = Buffer.alloc(total * 2);
  for (let index = 0; index < total; index += 1) {
    const time = index / RATE;
    buffer.writeInt16LE(
      Math.round(Math.sin(2 * Math.PI * 220 * time) * 6000),
      index * 2,
    );
  }
  return buffer;
}

function readWav(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`${file} 不是 WAV 文件`);
  }
  let offset = 12;
  let format = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt ") {
      format = {
        channels: buffer.readUInt16LE(start + 2),
        rate: buffer.readUInt32LE(start + 4),
        bits: buffer.readUInt16LE(start + 14),
      };
    }
    if (id === "data") {
      data = buffer.subarray(start, Math.min(buffer.length, start + size));
    }
    offset = start + size + (size % 2);
  }
  if (!format || !data) throw new Error("WAV 缺少 fmt/data 块");
  if (format.channels !== 1 || format.rate !== RATE || format.bits !== 16) {
    throw new Error(
      `WAV 需要 24kHz / 16-bit / 单声道，实际为 ${format.rate}Hz / ${format.bits}-bit / ${format.channels} 声道`,
    );
  }
  return data;
}

setTimeout(() => {
  if (!done) {
    log("timeout", "no completed event within 20s");
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}, 20000);
