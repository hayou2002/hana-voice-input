/**
 * 流式链路自检：连 /stream，推一段合成 PCM，看服务是否回 started/partial/final。
 *
 * 用来在没有麦克风的环境里验证「客户端推 PCM16 → 服务 → 豆包」这条路是否通。
 * 用法：node probe-stream.mjs [--url ws://127.0.0.1:41999/stream] [--seconds 2]
 */

import process from "node:process";

const args = process.argv.slice(2);
const urlArg = args.indexOf("--url");
const secArg = args.indexOf("--seconds");
const url = urlArg >= 0 ? args[urlArg + 1] : "ws://127.0.0.1:41999/stream";
const seconds = secArg >= 0 ? Number(args[secArg + 1]) || 2 : 2;

const RATE = 16000;
const FRAME_SAMPLES = 320;
const FRAME_BYTES = FRAME_SAMPLES * 2;

const ws = new WebSocket(url);
ws.binaryType = "arraybuffer";

const events = [];
function log(kind, payload) {
  events.push({ kind, payload });
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  console.log(`${kind}: ${text}`);
}

ws.onopen = () => {
  log("open", url);
  ws.send(JSON.stringify({ type: "start", language: "auto" }));
};

let started = false;
let done = false;

ws.onmessage = (event) => {
  let data;
  try {
    data = JSON.parse(typeof event.data === "string" ? event.data : "");
  } catch {
    return;
  }
  log("recv", data);
  if (data.type === "started" && !started) {
    started = true;
    pushTone(seconds);
  }
  if (data.type === "final" || data.type === "error") {
    done = true;
    ws.close();
  }
};

ws.onerror = () => log("error", "websocket error");
ws.onclose = () => {
  const gotStarted = events.some((e) => e.kind === "recv" && e.payload?.type === "started");
  const gotFinal = events.some((e) => e.kind === "recv" && e.payload?.type === "final");
  console.log(
    JSON.stringify({ ok: gotStarted, started: gotStarted, final: gotFinal, done }, null, 2),
  );
  process.exit(gotStarted ? 0 : 1);
};

/** 推一段 16kHz 单声道 Int16 的正弦波（不是真人声，只验证链路）。 */
function pushTone(sec) {
  const total = RATE * sec;
  let sent = 0;
  const timer = setInterval(() => {
    if (done || ws.readyState !== WebSocket.OPEN) {
      clearInterval(timer);
      return;
    }
    const frame = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) {
      const t = (sent + i) / RATE;
      frame[i] = Math.round(Math.sin(2 * Math.PI * 220 * t) * 6000);
    }
    ws.send(frame.buffer);
    sent += FRAME_SAMPLES;
    if (sent >= total) {
      clearInterval(timer);
      setTimeout(() => ws.send(JSON.stringify({ type: "stop" })), 300);
    }
  }, 20);
}

setTimeout(() => {
  if (!done) {
    log("timeout", "no final within 20s");
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}, 20000);
