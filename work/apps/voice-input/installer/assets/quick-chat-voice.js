(() => {
  "use strict";

  if (window.__hnaQuickVoiceInstalled) return;
  window.__hnaQuickVoiceInstalled = true;

  const SERVICE_URL = "http://127.0.0.1:41999";
  const BLUETOOTH_DEVICE_KEY = "hana-voice-bluetooth-device";
  const BLUETOOTH_RE =
    /蓝牙|Bluetooth|耳机|Headset|Hands-Free|AirPods|Beats|Bose|Jabra|Galaxy Buds|FreeBuds|WH-1000|Buds|荣耀|HONOR/i;

  const state = {
    available: false,
    recording: false,
    busy: false,
    elapsed: 0,
    timer: null,
    session: null,
    button: null,
    config: null,
    lastRenderKey: "",
  };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function hanaFetch(path) {
    const hana = window.hana;
    if (!hana?.getServerPort || !hana?.getServerToken) {
      throw new Error("Hana server API unavailable");
    }
    const [port, token] = await Promise.all([
      hana.getServerPort(),
      hana.getServerToken(),
    ]);
    if (!port || !token) throw new Error("Hana server credentials unavailable");
    return fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  async function checkAvailability() {
    try {
      const [configResponse, asrResponse] = await Promise.all([
        hanaFetch("/api/apps/voice-input/routes/settings"),
        hanaFetch("/api/speech-recognition/providers"),
      ]);
      if (!configResponse.ok || !asrResponse.ok) {
        throw new Error("ASR configuration unavailable");
      }
      const config = await configResponse.json();
      const asr = await asrResponse.json();
      const provider = asr?.config?.defaultModel?.provider;
      const model = asr?.config?.defaultModel?.id;
      const providerReady =
        typeof provider === "string" &&
        typeof model === "string" &&
        asr?.providers?.[provider]?.hasCredentials === true &&
        (asr.providers[provider].models || []).some((item) => item.id === model);
      let health = null;
      try {
        health = await fetch(`${SERVICE_URL}/health`, {
          signal: AbortSignal.timeout(800),
        }).then((response) => response.json());
      } catch {
        health = null;
      }
      const serviceReady = health?.ok === true && health?.running === true;
      state.available =
        config?.enabled === true &&
        asr?.config?.enabled === true &&
        provider === "doubao-ime" &&
        providerReady &&
        serviceReady;
      state.config = config;
    } catch (error) {
      state.available = false;
      console.warn("[quick-voice] availability check failed", error);
    }
    ensureButton();
    updateButton();
  }

  function findComposer() {
    const textarea = document.querySelector("textarea");
    if (!textarea) return null;
    const wrapper =
      textarea.closest('[class*="input-wrapper"]') || textarea.parentElement;
    const controls = wrapper?.querySelector('[class*="input-controls"]');
    const send = controls?.querySelector('button[class*="send-btn"]');
    if (!controls || !send) return null;
    return { textarea, wrapper, controls, send };
  }

  function ensureButton() {
    const composer = findComposer();
    if (!composer || !state.available) {
      state.button?.remove();
      state.button = null;
      return null;
    }
    let button = state.button;
    if (!button || !button.isConnected) {
      button = document.createElement("button");
      button.type = "button";
      button.dataset.hanaQuickMic = "";
      button.style.cssText = [
        "width:30px",
        "height:30px",
        "min-width:30px",
        "padding:0",
        "margin-right:4px",
        "display:inline-flex",
        "align-items:center",
        "justify-content:center",
        "border:0",
        "border-radius:8px",
        "background:transparent",
        "color:inherit",
        "cursor:pointer",
        "font-family:inherit",
        "line-height:1",
        "vertical-align:middle",
      ].join(";");
      button.addEventListener("click", () => {
        if (state.recording) void stop();
        else void start();
      });
      state.button = button;
    }
    if (button.parentElement !== composer.controls || button.nextElementSibling !== composer.send) {
      composer.controls.insertBefore(button, composer.send);
    }
    updateButton(true);
    return button;
  }

  function updateButton(force = false) {
    const button = state.button;
    if (!button) return;
    const renderKey = `${state.recording}|${state.busy}|${
      state.recording ? Math.floor(state.elapsed / 1000) : 0
    }`;
    if (!force && renderKey === state.lastRenderKey) return;
    state.lastRenderKey = renderKey;
    const label = state.recording ? "结束录音" : "录音";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.disabled = state.busy && !state.recording;
    button.style.opacity = button.disabled ? "0.55" : "1";
    if (state.recording) {
      const time = `${Math.floor(state.elapsed / 60000)}:${String(
        Math.floor(state.elapsed / 1000) % 60,
      ).padStart(2, "0")}`;
      button.style.background = "#fdecec";
      button.style.color = "#d9534f";
      button.innerHTML =
        '<span style="display:inline-flex;flex-direction:column;align-items:center;gap:1px;line-height:1">' +
        '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>' +
        `<span style="font-size:8px;font-variant-numeric:tabular-nums">${time}</span>` +
        "</span>";
    } else {
      button.style.background = "transparent";
      button.style.color = "inherit";
      button.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>' +
        '<path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>' +
        '<line x1="12" x2="12" y1="19" y2="22"></line>' +
        "</svg>";
    }
  }

  function setTextarea(textarea, value) {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    );
    descriptor.set.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function applyText(session, text) {
    const merged = session.prefix + text + session.suffix;
    setTextarea(session.textarea, merged);
    const caret = (session.prefix + text).length;
    try {
      session.textarea.setSelectionRange(caret, caret);
    } catch {
      // Selection is best-effort.
    }
  }

  async function pickBluetoothMic() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter(
        (device) => device.kind === "audioinput" && device.deviceId,
      );
      const hit = inputs.find((device) => BLUETOOTH_RE.test(device.label || ""));
      if (hit?.deviceId) {
        localStorage.setItem(BLUETOOTH_DEVICE_KEY, hit.deviceId);
        return hit.deviceId;
      }
      return localStorage.getItem(BLUETOOTH_DEVICE_KEY) || null;
    } catch {
      return null;
    }
  }

  function startTimer() {
    stopTimer();
    const startedAt = Date.now();
    state.elapsed = 0;
    state.timer = window.setInterval(() => {
      state.elapsed = Date.now() - startedAt;
      updateButton();
    }, 250);
  }

  function stopTimer() {
    if (state.timer !== null) {
      window.clearInterval(state.timer);
      state.timer = null;
    }
  }

  async function start() {
    if (state.recording || state.busy) return;
    const composer = findComposer();
    if (!composer) return;
    state.busy = true;
    updateButton();
    let stream = null;
    let context = null;
    let socket = null;
    try {
      const deviceId = await pickBluetoothMic();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
        },
      });
      context = new AudioContext();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const gain = context.createGain();
      gain.gain.value = 0;
      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);

      socket = new WebSocket(
        `${SERVICE_URL.replace(/^http/, "ws")}/stream`,
      );
      socket.binaryType = "arraybuffer";

      const textarea = composer.textarea;
      const startPosition = textarea.selectionStart ?? textarea.value.length;
      const endPosition = textarea.selectionEnd ?? startPosition;
      const session = {
        textarea,
        prefix: textarea.value.slice(0, startPosition),
        suffix: textarea.value.slice(endPosition),
        partial: "",
        finalText: "",
        done: false,
        started: false,
        pending: [],
        stream,
        context,
        source,
        processor,
        gain,
        socket,
        resolveFinal: null,
        finalPromise: null,
      };
      session.finalPromise = new Promise((resolve) => {
        session.resolveFinal = resolve;
      });

      let sourceRate = context.sampleRate || 48000;
      let buffer = new Float32Array(0);
      let position = 0;
      const sendPcm = (arrayBuffer) => {
        if (socket.readyState === WebSocket.OPEN && session.started) {
          socket.send(arrayBuffer);
        } else {
          session.pending.push(arrayBuffer);
        }
      };
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const merged = new Float32Array(buffer.length + input.length);
        merged.set(buffer);
        merged.set(input, buffer.length);
        buffer = merged;
        const ratio = sourceRate / 16000;
        const pcm = [];
        while (position + 1 < buffer.length) {
          const index = Math.floor(position);
          const next = Math.min(buffer.length - 1, index + 1);
          const value =
            buffer[index] + (buffer[next] - buffer[index]) * (position - index);
          pcm.push(Math.max(-32768, Math.min(32767, Math.round(value * 32767))));
          position += ratio;
        }
        if (pcm.length) sendPcm(new Int16Array(pcm).buffer);
        const consumed = Math.max(0, Math.floor(position) - 1);
        if (consumed > 0) {
          buffer = buffer.slice(consumed);
          position -= consumed;
        }
      };

      socket.onopen = () => {
        try {
          socket.send(
            JSON.stringify({
              type: "start",
              language: state.config?.language || "auto",
            }),
          );
        } catch (error) {
          session.resolveFinal?.(null);
          console.warn("[quick-voice] start failed", error);
        }
      };
      socket.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(
            typeof event.data === "string"
              ? event.data
              : new TextDecoder().decode(event.data),
          );
        } catch {
          return;
        }
        if (message.type === "started") {
          session.started = true;
          for (const chunk of session.pending.splice(0)) {
            try {
              socket.send(chunk);
            } catch {
              // Ignore a closed stream.
            }
          }
          return;
        }
        if (message.type === "partial" && typeof message.text === "string") {
          session.partial = message.text;
          applyText(session, message.text);
          return;
        }
        if (message.type === "final" && typeof message.text === "string") {
          session.finalText = message.text;
          session.done = true;
          session.resolveFinal?.(message.text);
          try {
            socket.close();
          } catch {
            // Ignore close failures.
          }
          return;
        }
        if (message.type === "error") {
          session.resolveFinal?.(null);
          console.warn("[quick-voice] ASR error", message.message || message);
        }
      };
      socket.onerror = () => {
        session.resolveFinal?.(null);
        console.warn("[quick-voice] stream error");
      };
      socket.onclose = () => {
        if (!session.done) session.resolveFinal?.(null);
      };

      state.session = session;
      state.recording = true;
      state.busy = false;
      startTimer();
      updateButton();
    } catch (error) {
      try {
        socket?.close();
      } catch {
        // Ignore cleanup failures.
      }
      stream?.getTracks?.().forEach((track) => track.stop());
      try {
        await context?.close();
      } catch {
        // Ignore cleanup failures.
      }
      state.busy = false;
      state.recording = false;
      updateButton();
      if (state.button) {
        const message = "麦克风不可用，请检查系统权限";
        state.button.title = message;
        state.button.setAttribute("aria-label", message);
        window.setTimeout(() => updateButton(true), 3000);
      }
      console.warn("[quick-voice] microphone start failed", error);
    }
  }

  function cleanup(session) {
    stopTimer();
    try {
      session.socket?.close();
    } catch {
      // Ignore cleanup failures.
    }
    session.stream?.getTracks?.().forEach((track) => track.stop());
    try {
      session.processor?.disconnect();
      session.source?.disconnect();
      session.gain?.disconnect();
    } catch {
      // Ignore cleanup failures.
    }
    try {
      session.context?.close();
    } catch {
      // Ignore cleanup failures.
    }
  }

  async function stop() {
    const session = state.session;
    if (!session) return;
    state.busy = true;
    updateButton();
    try {
      if (session.socket?.readyState === WebSocket.OPEN) {
        session.socket.send(JSON.stringify({ type: "stop" }));
      }
    } catch (error) {
      console.warn("[quick-voice] stop failed", error);
    }
    let final = null;
    try {
      final = await Promise.race([
        session.finalPromise,
        sleep(15000).then(() => null),
      ]);
    } catch {
      final = null;
    }
    const text = final || session.partial;
    if (text) {
      applyText(session, text);
    }
    cleanup(session);
    state.session = null;
    state.recording = false;
    state.busy = false;
    state.elapsed = 0;
    updateButton();
  }

  function install() {
    ensureButton();
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.repeat || event.altKey) return;
        if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
        if (String(event.key || "").toLowerCase() !== "m") return;
        if (!state.available) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (state.recording) void stop();
        else void start();
      },
      true,
    );
    window.setInterval(() => {
      if (!state.recording) ensureButton();
    }, 500);
    window.addEventListener("focus", () => void checkAvailability());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void checkAvailability();
      } else if (state.recording) {
        void stop();
      }
    });
    window.addEventListener("pagehide", () => {
      if (state.session) cleanup(state.session);
    });
    void checkAvailability();
    window.setInterval(() => {
      if (document.visibilityState === "visible") void checkAvailability();
    }, 4000);
  }

  if (window.hana?.getServerPort) {
    install();
  } else {
    window.setTimeout(install, 300);
  }
})();
