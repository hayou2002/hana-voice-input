(() => {
  "use strict";

  if (window.__hnaVoiceShortcutInstalled) return;
  window.__hnaVoiceShortcutInstalled = true;
  window.__hnaVoiceShortcut = true;

  const BASE = "/api/apps/voice-input/routes";

  async function hanaFetch(path, options = {}) {
    const bridge = window.hana;
    if (!bridge || typeof bridge.getServerPort !== "function" || typeof bridge.getServerToken !== "function") {
      throw new Error("Hana 桌面桥不可用");
    }
    const [port, token] = await Promise.all([bridge.getServerPort(), bridge.getServerToken()]);
    return fetch(`http://127.0.0.1:${port}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }

  async function handleHostBridgeRequest(event) {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(event.origin)) return;
    const request = event.data;
    if (!request || request.type !== "hana-voice-request" || typeof request.id !== "string") return;
    if (!/^\/api\/[A-Za-z0-9_?=&/:.%-]+$/.test(request.path || "")) return;
    try {
      const response = await hanaFetch(request.path, {
        method: request.method || "GET",
        ...(request.body !== undefined ? { body: request.body } : {}),
        headers: request.headers || {},
      });
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        event.source?.postMessage(
          {
            type: "hana-voice-response",
            id: request.id,
            status: response.status,
            contentType,
            body: await response.json().catch(() => null),
          },
          "*",
        );
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        event.source?.postMessage(
          {
            type: "hana-voice-response",
            id: request.id,
            status: response.status,
            contentType,
            bodyBase64: bytesToBase64(bytes),
          },
          "*",
        );
      }
    } catch (error) {
      event.source?.postMessage(
        {
          type: "hana-voice-response",
          id: request.id,
          status: 502,
          error: error instanceof Error ? error.message : String(error),
        },
        "*",
      );
    }
  }

  window.addEventListener("message", (event) => {
    if (event.data?.type === "hana-voice-request") void handleHostBridgeRequest(event);
  });

  function visibleVoiceButton() {
    const buttons = [
      ...document.querySelectorAll(
        'button[data-mode="voice"], button[data-mode="recording"]',
      ),
    ];
    return (
      buttons.find((button) => {
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && button.offsetParent !== null;
      }) || null
    );
  }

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
        const button = visibleVoiceButton();
        if (!button) return;
        const now = Date.now();
        if (now - lastHandled < 250) return;
        lastHandled = now;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        button.click();
      },
      true,
    );
  }

  function boot() {
    installShortcut();
  }

  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", boot, { once: true });
})();
