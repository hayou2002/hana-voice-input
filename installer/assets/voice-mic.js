/**
 * 语音输入：在输入框工具栏挂一颗麦克风，边说边出字。
 *
 * 和 Hana 的 React 代码完全解耦：
 *   - 只往 DOM 插一个自己的按钮，不改任何宿主节点；
 *   - MutationObserver 用 rAF 合并、状态幂等，绝不形成写 DOM 的死循环；
 *   - 录音与转写全部走本扩展自己的服务。
 *
 * 豆包是**流式**识别：不能等录完再上传整段音频。
 * 这里用 Web Audio 抓 16kHz 单声道 PCM，边录边通过 WebSocket 推给
 * 本地服务（/stream），服务实时回 partial，点停止时回 final。
 */
(() => {
  "use strict";

  if (window.__hanaVoiceMicInstalled) return;
  window.__hanaVoiceMicInstalled = true;

  const BASE = "/api/apps/voice-input/routes";
  const BTN_MARK = "data-hana-voice-mic";
  const MAX_SECONDS = 120;
  /* 豆包流式固定 16kHz 单声道，服务端按 320 采样一帧。 */
  const TARGET_RATE = 16000;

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

  /* ── 录音状态 ── */

  const rec = {
    active: false,
    busy: false,
    stream: null,
    ctx: null,
    source: null,
    processor: null,
    gain: null,
    ws: null,
    startedAt: 0,
    finalText: "",
    partialText: "",
    failed: "",
    chunks: [],
  };

  async function startRecording(button) {
    if (rec.busy) return;
    if (rec.active) {
      await stopRecording();
      return;
    }
    rec.busy = true;
    setButton(button, "starting");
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
      setButton(button, "recording");
      startTimer(button);
    } catch (error) {
      rec.busy = false;
      setButton(button, "idle");
      cleanup();
      toast(`无法开始录音：${error?.message || error}`);
    }
  }

  /** 流式：WebSocket + AudioWorklet 级别的手工降采样。 */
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
      for (let i = 0; i < input.length; i += 1) {
        carry += 1;
        if (carry >= ratio) {
          carry -= ratio;
          const sample = Math.max(-1, Math.min(1, input[i]));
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
    const mime = candidates.find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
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
    const button = document.querySelector(`[${BTN_MARK}]`);
    setButton(button, "transcribing");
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
      setButton(button, "idle");
    } catch (error) {
      clearPreview();
      setButton(button, "idle");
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
        clearTimeout(timer);
        resolve((rec.finalText || rec.partialText || "").trim());
      };
      const timer = setTimeout(done, 15000);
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
      await new Promise((r) => setTimeout(r, 350));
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
    const candidates = [
      ...document.querySelectorAll(
        "[contenteditable='true'], [role='textbox'], textarea",
      ),
    ].filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (!candidates.length) return null;
    return candidates.sort(
      (a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top,
    )[0];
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
    let el = document.getElementById(PREVIEW_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = PREVIEW_ID;
      el.setAttribute("aria-live", "polite");
      el.style.cssText =
        "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);" +
        "max-width:min(680px,86vw);padding:8px 12px;border-radius:10px;" +
        "font-size:13px;line-height:1.5;background:rgba(20,20,20,.82);" +
        "color:#fff;z-index:2147483000;pointer-events:none;" +
        "box-shadow:0 6px 24px rgba(0,0,0,.22);white-space:pre-wrap;";
      document.body.appendChild(el);
    }
    if (el.textContent !== text) el.textContent = text;
  }

  function clearPreview() {
    document.getElementById(PREVIEW_ID)?.remove();
  }

  /* ── 按钮 ── */

  const ICON_MIC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11.5v.5a6.5 6.5 0 0 0 13 0v-.5"/><path d="M12 18.5v3"/></svg>`;
  const ICON_STOP = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>`;

  const STYLE_ID = "hana-voice-mic-style";

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      [${BTN_MARK}] {
        display: inline-flex; align-items: center; justify-content: center; gap: 2px;
        min-width: 32px; height: 32px; padding: 0 6px; margin-right: 2px;
        border: 0; border-radius: 8px; background: transparent;
        color: var(--text-muted, inherit); cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      [${BTN_MARK}]:hover { background: var(--overlay-subtle, rgba(0,0,0,.06)); color: var(--text, inherit); }
      [${BTN_MARK}] svg { width: 16px; height: 16px; }
      [${BTN_MARK}][data-state="recording"] { color: var(--danger, #d14343); }
      [${BTN_MARK}][data-state="starting"],
      [${BTN_MARK}][data-state="transcribing"] { opacity: .6; }
      [${BTN_MARK}] [data-hana-voice-mic-time] { font-size: 10px; font-variant-numeric: tabular-nums; }
    `;
    document.head.appendChild(style);
  }

  function setButton(button, state) {
    if (!button) return;
    /*
     * 幂等闸门：状态没变直接返回，不碰 DOM。
     * 写 innerHTML 会触发 MutationObserver，没有这道闸门会死循环。
     */
    if (button.dataset.state === state) return;
    button.dataset.state = state;
    const label =
      state === "recording" ? "停止录音" : state === "transcribing" ? "正在识别" : "语音输入";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.disabled = state === "starting" || state === "transcribing";
    button.innerHTML = state === "recording" ? `${ICON_STOP}<span data-hana-voice-mic-time>0:00</span>` : ICON_MIC;
  }

  let timer = null;

  function startTimer(button) {
    stopTimer();
    const timeEl = button?.querySelector("[data-hana-voice-mic-time]");
    timer = window.setInterval(() => {
      if (!rec.active) return;
      const seconds = Math.floor((Date.now() - rec.startedAt) / 1000);
      const label = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      if (timeEl && timeEl.textContent !== label) timeEl.textContent = label;
      if (seconds >= MAX_SECONDS) void stopRecording();
    }, 250);
  }

  function stopTimer() {
    if (timer) window.clearInterval(timer);
    timer = null;
  }

  function isSendButton(button) {
    if (!button) return false;
    const rect = button.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`;
    return /send|发送/i.test(label);
  }

  function findToolbar() {
    const sends = [...document.querySelectorAll("button")].filter(isSendButton);
    if (!sends.length) return null;
    const editor = findEditor();
    const anchor = editor
      ? sends.sort((a, b) => {
          const top = editor.getBoundingClientRect().top;
          return (
            Math.abs(a.getBoundingClientRect().top - top) -
            Math.abs(b.getBoundingClientRect().top - top)
          );
        })[0]
      : sends.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0];
    return anchor?.parentElement || null;
  }

  function ensureButton() {
    const toolbar = findToolbar();
    if (!toolbar) return;
    ensureStyle();
    let button = document.querySelector(`[${BTN_MARK}]`);
    if (button && button.parentElement !== toolbar) {
      button.remove();
      button = null;
    }
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.setAttribute(BTN_MARK, "1");
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void startRecording(button);
      });
      const send = [...toolbar.querySelectorAll("button")].find(isSendButton);
      if (send) toolbar.insertBefore(button, send);
      else toolbar.appendChild(button);
    }
    setButton(button, rec.active ? "recording" : "idle");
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

  let scheduled = false;
  function scheduleEnsure() {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      try {
        ensureButton();
      } catch (error) {
        /* 补丁自身出错绝不影响宿主界面 */
        console.warn("[voice-input] ensureButton failed", error);
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  function start() {
    try {
      ensureButton();
    } catch (error) {
      console.warn("[voice-input] initial mount failed", error);
    }
    installShortcut();
    const observer = new MutationObserver(() => scheduleEnsure());
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });
    window.addEventListener("focus", () => scheduleEnsure());
    setInterval(() => scheduleEnsure(), 2000);
  }

  /**
   * 快捷键 Ctrl/Cmd + Shift + M：开始录音，再按一次结束并上屏。
   *
   * 旧版靠 `button[data-mode="voice"]` 找宿主原生按钮，1.6 起没有这个属性，
   * 所以失效。现在直接驱动本扩展自己的麦克风按钮，不依赖宿主结构。
   *
   * 用捕获阶段 + stopImmediatePropagation，避免和宿主的快捷键抢同一个组合。
   */
  function installShortcut() {
    let lastHandled = 0;
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.repeat || event.altKey) return;
        if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
        if (String(event.key || "").toLowerCase() !== "m") return;
        /* 弹窗里打字时不抢快捷键，避免干扰设置页输入。 */
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog && dialog.offsetParent !== null) return;
        const now = Date.now();
        if (now - lastHandled < 300) return;

        let button = document.querySelector(`[${BTN_MARK}]`);
        if (!button) {
          /* 按钮可能刚被 React 冲掉，先补一次再点。 */
          try {
            ensureButton();
          } catch {
            return;
          }
          button = document.querySelector(`[${BTN_MARK}]`);
        }
        if (!button) return;

        lastHandled = now;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void startRecording(button);
      },
      true,
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
