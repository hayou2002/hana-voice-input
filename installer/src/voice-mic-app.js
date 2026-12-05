/**
 * 语音输入：录音、流式转写和写入输入框。
 *
 * 这个文件只放业务逻辑。按钮挂载、宿主按钮角色识别、模式切换和
 * 失效诊断由 bundle-script 合入的 HanaSmartPatch 运行时负责。
 */
(() => {
  "use strict";

  if (window.__hanaVoiceMicInstalled) return;
  const HanaSmartPatch = window.HanaSmartPatch;
  if (!HanaSmartPatch || typeof HanaSmartPatch.createSmartPatch !== "function") {
    console.warn("[voice-input] 缺少 HanaSmartPatch 运行时");
    return;
  }
  window.__hanaVoiceMicInstalled = true;

  const BASE = "/api/apps/voice-input/routes";
  const MAX_SECONDS = 120;
  /* 豆包流式固定 16kHz 单声道，服务端按 320 采样一帧。 */
  const TARGET_RATE = 16000;
  const BUTTON_ID = "voice-input";

  let patch = null;
  let timer = null;

  const rec = {
    active: false,
    busy: false,
    stream: null,
    ctx: null,
    source: null,
    processor: null,
    gain: null,
    ws: null,
    recorder: null,
    mime: "",
    startedAt: 0,
    finalText: "",
    partialText: "",
    failed: "",
    chunks: [],
  };

  /* ── 与宿主通信 ── */

  async function bridgeInfo() {
    const bridge = window.hana;
    if (!bridge?.getServerPort || !bridge?.getServerToken) {
      throw new Error("Hana 桌面桥不可用");
    }
    const [port, token] = await Promise.all([
      bridge.getServerPort(),
      bridge.getServerToken(),
    ]);
    return { port, token };
  }

  async function api(path, init = {}) {
    const { port, token } = await bridgeInfo();
    const response = await fetch(`http://127.0.0.1:${port}${BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
      throw new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  /** 当前方案是不是「豆包本地流式」。不是就走整段转写。 */
  async function readPlan() {
    const config = await api("/asr/config").catch(() => null);
    const profile =
      (config?.config?.profiles || []).find(
        (item) => item.id === config?.config?.activeProfileId,
      ) || null;
    const presetId = profile?.presetId || "";
    const baseUrl = String(profile?.baseUrl || "http://127.0.0.1:41999").replace(/\/+$/, "");
    const language = profile?.language || "auto";
    return {
      streaming: presetId === "doubao-ime",
      baseUrl,
      language,
      profile,
    };
  }

  function setButtonState(state) {
    patch?.setState(state);
  }

  /* ── 录音 ── */

  async function startRecording() {
    if (rec.busy) return;
    if (rec.active) {
      await stopRecording();
      return;
    }
    rec.busy = true;
    setButtonState("starting");
    try {
      const plan = await readPlan();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      rec.stream = stream;
      rec.startedAt = Date.now();
      rec.finalText = "";
      rec.partialText = "";
      rec.failed = "";
      rec.chunks = [];

      if (plan.streaming) {
        await openStream(plan, stream);
      } else {
        await openRecorder(stream);
      }

      rec.active = true;
      rec.busy = false;
      setButtonState("recording");
      startTimer();
    } catch (error) {
      rec.busy = false;
      setButtonState("idle");
      cleanup();
      toast(`无法开始录音：${error?.message || error}`);
    }
  }

  /** 流式：WebSocket + 手工降采样到 16kHz PCM。 */
  async function openStream(plan, stream) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error("当前环境不支持音频采集");
    const ctx = new Ctx();
    rec.ctx = ctx;
    const source = ctx.createMediaStreamSource(stream);
    rec.source = source;

    const ws = new WebSocket(
      plan.baseUrl.replace(/^http/, "ws") +
        "/stream" +
        (plan.language && plan.language !== "auto"
          ? `?language=${encodeURIComponent(plan.language)}`
          : ""),
    );
    rec.ws = ws;
    ws.binaryType = "arraybuffer";

    const opened = new Promise((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "start", language: plan.language || "auto" }));
        resolve();
      };
      ws.onerror = () => reject(new Error("连不上本地识别服务"));
      setTimeout(() => reject(new Error("本地识别服务连接超时")), 8000);
    });
    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(typeof event.data === "string" ? event.data : "");
      } catch {
        return;
      }
      if (data.type === "partial" && typeof data.text === "string") {
        rec.partialText = data.text;
        showPreview(data.text);
      } else if (data.type === "final" && typeof data.text === "string") {
        rec.finalText = data.text;
      } else if (data.type === "error") {
        rec.failed = data.message || "识别失败";
      }
    };
    await opened;

    /*
     * ScriptProcessor 虽然被标记为过时，但它在所有 Electron 版本都可用，
     * 不需要额外打包 worklet 文件。这里只做「降采样 + 转 Int16」。
     */
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    rec.processor = processor;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    rec.gain = gain;
    const ratio = ctx.sampleRate / TARGET_RATE;
    let carry = 0;
    processor.onaudioprocess = (event) => {
      if (!rec.active || !rec.ws || rec.ws.readyState !== WebSocket.OPEN) return;
      const input = event.inputBuffer.getChannelData(0);
      const out = [];
      for (let index = 0; index < input.length; index += 1) {
        carry += 1;
        if (carry >= ratio) {
          carry -= ratio;
          const sample = Math.max(-1, Math.min(1, input[index]));
          out.push(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
        }
      }
      if (!out.length) return;
      const pcm = new Int16Array(out);
      try {
        rec.ws.send(pcm.buffer);
      } catch {
        /* 连接断了，等停止时统一报错 */
      }
    };
    source.connect(processor);
    processor.connect(gain);
    gain.connect(ctx.destination);
  }

  /** 非流式方案：先录成整段音频，停止后再提交。 */
  async function openRecorder(stream) {
    if (typeof MediaRecorder === "undefined") throw new Error("当前环境不支持录音");
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
      "audio/mp4",
    ];
    const mime = candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    rec.recorder = recorder;
    rec.mime = mime || recorder.mimeType || "audio/webm";
    rec.chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) rec.chunks.push(event.data);
    };
    recorder.start();
  }

  async function stopRecording() {
    if (!rec.active) return;
    rec.active = false;
    stopTimer();
    setButtonState("transcribing");
    try {
      let text = "";
      if (rec.ws) {
        text = await finishStream();
      } else if (rec.recorder) {
        text = await finishRecorder();
      }
      if (rec.failed) throw new Error(rec.failed);
      if (!text) throw new Error("没有识别出文字");
      insertText(text);
      clearPreview();
      setButtonState("idle");
    } catch (error) {
      clearPreview();
      setButtonState("idle");
      toast(`识别失败：${error?.message || error}`);
    } finally {
      cleanup();
    }
  }

  function finishStream() {
    return new Promise((resolve, reject) => {
      const ws = rec.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error("识别连接已断开"));
        return;
      }
      const done = () => {
        clearTimeout(waitTimer);
        resolve((rec.finalText || rec.partialText || "").trim());
      };
      const waitTimer = setTimeout(done, 15000);
      const previous = ws.onmessage;
      ws.onmessage = (event) => {
        previous?.(event);
        let data;
        try {
          data = JSON.parse(typeof event.data === "string" ? event.data : "");
        } catch {
          return;
        }
        if (data.type === "final" || data.type === "error") done();
      };
      ws.onclose = () => done();
      try {
        ws.send(JSON.stringify({ type: "stop" }));
      } catch {
        reject(new Error("发送停止指令失败"));
      }
    });
  }

  function finishRecorder() {
    return new Promise((resolve, reject) => {
      const recorder = rec.recorder;
      recorder.onstop = async () => {
        try {
          const blob = new Blob(rec.chunks, { type: rec.mime });
          const base64Data = await blobToBase64(blob);
          const started = await api("/asr/host-transcribe", {
            method: "POST",
            body: JSON.stringify({
              base64Data,
              name: "voice-input.webm",
              mime: rec.mime,
            }),
          });
          resolve(await pollJob(started.jobId));
        } catch (error) {
          reject(error);
        }
      };
      try {
        recorder.stop();
      } catch (error) {
        reject(error);
      }
    });
  }

  async function pollJob(jobId) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const data = await api(`/asr/host-transcribe/${encodeURIComponent(jobId)}`);
      if (data.status === "done") return String(data.text || "").trim();
      if (data.status === "error") throw new Error(data.error || "识别失败");
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw new Error("识别超时");
  }

  function cleanup() {
    stopTimer();
    try {
      rec.processor?.disconnect();
      rec.gain?.disconnect();
      rec.source?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      rec.stream?.getTracks().forEach((track) => track.stop());
    } catch {
      /* ignore */
    }
    try {
      rec.ctx?.close();
    } catch {
      /* ignore */
    }
    try {
      rec.ws?.close();
    } catch {
      /* ignore */
    }
    rec.processor = null;
    rec.gain = null;
    rec.source = null;
    rec.stream = null;
    rec.ctx = null;
    rec.ws = null;
    rec.recorder = null;
    rec.chunks = [];
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        resolve(result.slice(result.indexOf(",") + 1));
      };
      reader.onerror = () => reject(reader.error || new Error("读取录音失败"));
      reader.readAsDataURL(blob);
    });
  }

  /* ── 写入输入框 ── */

  function findEditor() {
    return patch?.findEditor() || null;
  }

  function insertText(text) {
    const editor = findEditor();
    if (!editor) {
      toast("没找到输入框，文字已复制到剪贴板");
      navigator.clipboard?.writeText(text).catch(() => {});
      return;
    }
    editor.focus();
    const selection = window.getSelection();
    if (selection && editor.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    if (document.execCommand?.("insertText", false, text)) {
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      return;
    }
    toast("文字已复制到剪贴板");
    navigator.clipboard?.writeText(text).catch(() => {});
  }

  /* ── 中间结果预览 ── */

  const PREVIEW_ID = "hana-voice-mic-preview";

  function showPreview(text) {
    let element = document.getElementById(PREVIEW_ID);
    if (!element) {
      element = document.createElement("div");
      element.id = PREVIEW_ID;
      element.setAttribute("aria-live", "polite");
      element.style.cssText =
        "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);" +
        "max-width:min(680px,86vw);padding:8px 12px;border-radius:10px;" +
        "font-size:13px;line-height:1.5;background:rgba(20,20,20,.82);" +
        "color:#fff;z-index:2147483000;pointer-events:none;" +
        "box-shadow:0 6px 24px rgba(0,0,0,.22);white-space:pre-wrap;";
      document.body.appendChild(element);
    }
    if (element.textContent !== text) element.textContent = text;
  }

  function clearPreview() {
    document.getElementById(PREVIEW_ID)?.remove();
  }

  /* ── 按钮图标与计时 ── */

  const ICON_MIC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11.5v.5a6.5 6.5 0 0 0 13 0v-.5"/><path d="M12 18.5v3"/></svg>`;
  const ICON_STOP = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>`;

  function buttonHtml(state) {
    return state === "recording"
      ? `${ICON_STOP}<span data-hana-smart-timer>0:00</span>`
      : ICON_MIC;
  }

  function startTimer() {
    stopTimer();
    timer = window.setInterval(() => {
      if (!rec.active) return;
      const timeElement = patch?.button?.querySelector("[data-hana-smart-timer]");
      const seconds = Math.floor((Date.now() - rec.startedAt) / 1000);
      const label = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      if (timeElement && timeElement.textContent !== label) {
        timeElement.textContent = label;
      }
      if (seconds >= MAX_SECONDS) void stopRecording();
    }, 250);
  }

  function stopTimer() {
    if (timer) window.clearInterval(timer);
    timer = null;
  }

  function toast(text) {
    try {
      window.dispatchEvent(
        new CustomEvent("hana-inline-notice", { detail: { text, type: "warn" } }),
      );
    } catch {
      console.warn(`[voice-input] ${text}`);
    }
  }

  /* ── 启动 ── */

  /**
   * 快捷键 Ctrl/Cmd + Shift + M：开始录音，再按一次结束并上屏。
   *
   * 只驱动本扩展自己的按钮；原生模式没有本扩展按钮时不抢快捷键。
   */
  function installShortcut() {
    let lastHandled = 0;
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.repeat || event.altKey) return;
        if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
        if (String(event.key || "").toLowerCase() !== "m") return;
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog && dialog.offsetParent !== null) return;
        const now = Date.now();
        if (now - lastHandled < 300) return;

        let button = patch?.button;
        if (!button) {
          try {
            patch?.ensure();
          } catch {
            return;
          }
          button = patch?.button;
        }
        if (!button) return;

        lastHandled = now;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void startRecording();
      },
      true,
    );
  }

  function start() {
    patch = HanaSmartPatch.createSmartPatch({
      id: BUTTON_ID,
      settings: {
        initialValue: { buttonMode: "split" },
        intervalMs: 2000,
        load: () => api("/settings"),
        normalize: (raw) => ({
          buttonMode: raw?.buttonMode === "native" ? "native" : "split",
        }),
      },
      button: {
        initialState: "idle",
        labels: {
          idle: "语音输入",
          starting: "正在启动",
          recording: "停止录音",
          transcribing: "正在识别",
        },
        html: buttonHtml,
        disabled: (state) => state === "starting" || state === "transcribing",
        visible: (settings) => settings.buttonMode !== "native",
        onClick: () => void startRecording(),
      },
      native: {
        hideWhen: (settings) => settings.buttonMode === "split",
        voiceSelectors: ['button[data-mode="voice"]'],
      },
    });
    patch.start();
    installShortcut();

    window.__hanaVoiceMic = {
      get patch() {
        return patch;
      },
      status: () => patch.status(),
      startRecording,
      stopRecording,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
