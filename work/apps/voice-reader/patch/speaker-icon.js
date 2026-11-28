/*
 * Hana 的消息操作行按钮图标由宿主写死，App 清单里的 icon 对它们不生效。
 * 这里只做一件事：把标题为「朗读」的那颗按钮里的图标换成喇叭。
 * 用 MutationObserver 跟随 React 的重渲染，不碰其它任何按钮和文案。
 *
 * 另外接管一件事：宿主的播放实现是
 *   new Audio(`data:audio/wav;base64,<几 MB>`).play().catch(() => {})
 * 它把失败整个吞掉，所以「合成成功、接口 200、却一点声音都没有」时无从查起。
 * Chromium 对超大 data: URL 的媒体加载本身也不稳。这里在 play() 之前把
 * data: 音频换成 blob: 再交给原来的 play，并把真实结果回报给 App 的诊断路由。
 */
(() => {
  "use strict";

  const FLAG = "__hanaVoiceReaderSpeakerIcon";
  if (window[FLAG]) return;
  window[FLAG] = true;

  const TITLES = new Set(["朗读", "朗读这条回复", "Read aloud"]);
  const MARK = "data-voice-reader-speaker";

  const BUILD = "29";
  window.__hanaVoiceReaderBuild = BUILD;
  const EMPHASIS_OPEN = "\uE100";
  const EMPHASIS_CLOSE = "\uE101";

  const SPEAKER = [
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"',
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<path d="M11 5 6.5 9H3v6h3.5L11 19V5Z"/>',
    '<path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
    '<path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
    "</svg>",
  ].join("");

  const STOP_ICON = [
    '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">',
    '<rect x="7" y="7" width="10" height="10" rx="2"/>',
    "</svg>",
  ].join("");

  const AUTO_ON_ICON = [
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"',
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<path d="M11 5 6.5 9H3v6h3.5L11 19V5Z"/>',
    '<path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
    '<path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
    "</svg>",
  ].join("");

  const AUTO_OFF_ICON = [
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"',
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<path d="M11 5 6.5 9H3v6h3.5L11 19V5Z"/>',
    '<line x1="16" y1="9" x2="22" y2="15"/>',
    '<line x1="22" y1="9" x2="16" y2="15"/>',
    "</svg>",
  ].join("");

  /* ── 音频接管 ── */

  const AUDIO_MARK = "__hanaVoiceReaderAudio";

  /** 宿主内联提示；没有通知通道时静默，不打断朗读。 */
  function notice(text, type = "warn") {
    try {
      window.dispatchEvent(
        new CustomEvent("hana-inline-notice", { detail: { text, type } }),
      );
    } catch {
      /* ignore */
    }
  }

  function report(event, detail) {
    try {
      const bridge = window.hana;
      if (!bridge || typeof bridge.getServerPort !== "function") return;
      Promise.all([bridge.getServerPort(), bridge.getServerToken()]).then(([port, token]) => {
        fetch(`http://127.0.0.1:${port}/api/apps/voice-reader/routes/diag`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ event, detail, at: new Date().toISOString() }),
        }).catch(() => {});
      }).catch(() => {});
    } catch {
      /* 诊断失败不影响播放 */
    }
  }

  /** 渲染层到 App 后端的小客户端：借桌面桥拿端口和令牌。 */
  function api(path, init = {}) {
    const bridge = window.hana;
    if (!bridge || typeof bridge.getServerPort !== "function" || typeof bridge.getServerToken !== "function") {
      return Promise.reject(new Error("Hana 桌面桥不可用"));
    }
    return Promise.all([bridge.getServerPort(), bridge.getServerToken()]).then(([port, token]) =>
      fetch(`http://127.0.0.1:${port}/api/apps/voice-reader/routes${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers || {}),
        },
      }).then((response) => response.json()),
    );
  }

  function loadAutoSpeak() {
    lastAutoSpeakCheck = Date.now();
    return api("/status")
      .then((data) => {
        if (typeof data?.autoSpeak === "boolean") autoSpeakOn = data.autoSpeak;
        if (typeof data?.stopOnSessionSwitch === "boolean") {
          stopOnSessionSwitch = data.stopOnSessionSwitch;
        }
        autoSpeakReady = true;
        updateAutoButton();
      })
      .catch(() => {
        autoSpeakReady = true;
      });
  }

  /* ── 多媒体参数 ↔ 语音朗读方案 双向同步 ── */

  let syncTimer = null;
  let syncInFlight = false;
  let lastAppSig = "";
  let lastHostSig = "";

  /** 直接访问 Hana 本机 API（渲染层已有桌面桥和令牌）。 */
  function hostApi(path, init = {}) {
    const bridge = window.hana;
    if (!bridge || typeof bridge.getServerPort !== "function" || typeof bridge.getServerToken !== "function") {
      return Promise.reject(new Error("Hana 桌面桥不可用"));
    }
    return Promise.all([bridge.getServerPort(), bridge.getServerToken()]).then(([port, token]) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers || {}),
        },
      }).then(async (response) => {
        const text = await response.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { error: text.slice(0, 300) };
        }
        if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
        return data;
      }),
    );
  }

  function hostModelsOf(config) {
    const models = config?.providerDefaults?.["voice-reader"]?.models;
    return models && typeof models === "object" && !Array.isArray(models) ? models : {};
  }

  function hostParamsOf(models, schemeId) {
    const mode = models?.[schemeId]?.modes?.text2speech || {};
    return {
      voice: typeof mode.voice === "string" ? mode.voice.trim() : "",
      speed: Number.isFinite(Number(mode.speed)) && Number(mode.speed) > 0 ? Number(mode.speed) : null,
      format: typeof mode.format === "string" ? mode.format.trim() : "",
    };
  }

  function appSigOf(state) {
    return JSON.stringify({
      globalSpeed: Number(state.globalSpeed) || 1,
      active: state.activeSchemeId || "",
      schemes: (state.schemes || [])
        .map((scheme) => ({
          id: scheme.id,
          voice: scheme.voice || "",
          speed: scheme.speed == null ? null : Number(scheme.speed),
          follow: scheme.followGlobal === true,
          format: scheme.format || "",
          enabled: scheme.enabled !== false,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    });
  }

  function hostSigOf(config, schemes) {
    const models = hostModelsOf(config);
    return JSON.stringify({
      models: (schemes || [])
        .map((scheme) => ({ id: scheme.id, ...hostParamsOf(models, scheme.id) }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      default:
        config?.defaultSpeechModel?.provider === "voice-reader"
          ? config.defaultSpeechModel.id
          : null,
    });
  }

  async function pushToHost(state, hostData) {
    const config = JSON.parse(JSON.stringify(hostData?.config || {}));
    config.providerDefaults = config.providerDefaults || {};
    config.providerDefaults["voice-reader"] = config.providerDefaults["voice-reader"] || {};
    const reader = config.providerDefaults["voice-reader"];
    reader.models = reader.models && typeof reader.models === "object" ? reader.models : {};
    const schemes = state.schemes || [];
    for (const scheme of schemes) {
      const entry = reader.models[scheme.id] || (reader.models[scheme.id] = {});
      entry.modes = entry.modes && typeof entry.modes === "object" ? entry.modes : {};
      const mode = entry.modes.text2speech || (entry.modes.text2speech = {});
      if (scheme.voice) mode.voice = String(scheme.voice).trim();
      const speed =
        scheme.followGlobal || scheme.speed == null
          ? Number(state.globalSpeed) || 1
          : Number(scheme.speed);
      if (Number.isFinite(speed) && speed > 0) mode.speed = speed;
      if (scheme.format) mode.format = String(scheme.format).trim();
    }

    /*
     * 不强行改别的供应商的默认模型；只有默认已经是「语音朗读」或为空时，
     * 才跟着扩展的当前方案走。
     */
    const currentDefault = config.defaultSpeechModel;
    if (!currentDefault || currentDefault.provider === "voice-reader") {
      const id = state.activeSchemeId || schemes[0]?.id;
      if (id) config.defaultSpeechModel = { provider: "voice-reader", id };
    }

    const desiredSig = hostSigOf(config, schemes);
    if (desiredSig !== lastHostSig) {
      await hostApi("/api/media/speech/config", {
        method: "PUT",
        body: JSON.stringify({ values: config }),
      });
    }
    lastAppSig = appSigOf(state);
    lastHostSig = desiredSig;
  }

  async function pullFromHost(state, hostData) {
    const models = hostModelsOf(hostData?.config);
    const updates = [];
    let globalSpeed = null;
    for (const scheme of state.schemes || []) {
      const host = hostParamsOf(models, scheme.id);
      const update = { id: scheme.id };
      let has = false;
      if (host.voice && host.voice !== scheme.voice) {
        update.voice = host.voice;
        has = true;
      }
      if (host.format && host.format !== scheme.format) {
        update.format = host.format;
        has = true;
      }
      if (host.speed != null) {
        if (scheme.followGlobal) {
          if (scheme.id === state.activeSchemeId || globalSpeed == null) globalSpeed = host.speed;
        } else if (host.speed !== scheme.speed) {
          update.speed = host.speed;
          has = true;
        }
      }
      if (has) updates.push(update);
    }

    let activeSchemeId = null;
    const defaultModel = hostData?.config?.defaultSpeechModel;
    if (
      defaultModel?.provider === "voice-reader" &&
      defaultModel.id &&
      defaultModel.id !== state.activeSchemeId &&
      (state.schemes || []).some((scheme) => scheme.id === defaultModel.id)
    ) {
      activeSchemeId = defaultModel.id;
    }

    if (!updates.length && globalSpeed == null && !activeSchemeId) return null;
    const nextState = await api("/sync-host", {
      method: "POST",
      body: JSON.stringify({
        schemes: updates,
        ...(globalSpeed != null ? { globalSpeed } : {}),
        ...(activeSchemeId ? { activeSchemeId } : {}),
      }),
    });
    report("sync-pull", {
      updates: updates.length,
      globalSpeed,
      activeSchemeId,
    });
    return nextState?.ok ? nextState : null;
  }

  async function syncNow() {
    if (syncInFlight || document.visibilityState === "hidden") return;
    syncInFlight = true;
    try {
      const [state, hostData] = await Promise.all([
        api("/sync-state"),
        hostApi("/api/media/speech/providers"),
      ]);
      if (!state?.ok || !Array.isArray(state.schemes) || !hostData?.config) return;
      if (typeof state.stopOnSessionSwitch === "boolean") {
        stopOnSessionSwitch = state.stopOnSessionSwitch;
      }
      const appSig = appSigOf(state);
      const hostSig = hostSigOf(hostData.config, state.schemes);

      if (!lastAppSig && !lastHostSig) {
        /* 第一次同步以扩展设置为准，把多媒体里的旧值纠正过来。 */
        await pushToHost(state, hostData);
        report("sync-init", { schemes: state.schemes.length });
        return;
      }

      const appChanged = appSig !== lastAppSig;
      const hostChanged = hostSig !== lastHostSig;
      if (appChanged || !hostChanged) {
        await pushToHost(state, hostData);
        return;
      }
      if (hostChanged) {
        const pulled = await pullFromHost(state, hostData);
        if (pulled) {
          // 拉回后立刻更新基线，否则下一轮会把刚拉下来的值再推回宿主，
          // 覆盖用户在多媒体里紧接着做的第二次修改。
          lastAppSig = appSigOf(pulled);
          lastHostSig = hostSig;
        } else {
          lastAppSig = appSig;
          lastHostSig = hostSig;
        }
      }
    } catch (error) {
      report("sync-fail", {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      syncInFlight = false;
    }
  }

  function startSyncBridge() {
    if (syncTimer) return;
    setTimeout(syncNow, 1800);
    syncTimer = setInterval(syncNow, 4000);
    window.addEventListener("focus", syncNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") syncNow();
    });
  }

  /* ── 标题栏的自动朗读开关 ── */

  const AUTO_BTN_MARK = "data-voice-reader-auto";
  const AUTO_STYLE_ID = "voice-reader-auto-style";

  function ensureAutoStyle() {
    if (document.getElementById(AUTO_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = AUTO_STYLE_ID;
    style.textContent = `
      .voice-reader-auto-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        margin: 0;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--text-muted, var(--text));
        cursor: default;
        -webkit-app-region: no-drag;
        transition: background var(--duration-fast, 120ms) ease, color var(--duration-fast, 120ms) ease;
      }
      .voice-reader-auto-btn:hover {
        background: var(--overlay-subtle, var(--overlay-light, rgba(0, 0, 0, .06)));
        color: var(--text);
      }
      .voice-reader-auto-btn:active {
        background: var(--overlay-medium, var(--overlay-light, rgba(0, 0, 0, .1)));
      }
      .voice-reader-auto-btn svg {
        width: 17px;
        height: 17px;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function updateAutoButton(button = null) {
    const target = button || document.querySelector(`[${AUTO_BTN_MARK}]`);
    if (!target) return;
    const state = autoSpeakOn ? "on" : "off";
    if (target.getAttribute("data-auto-state") !== state) {
      target.innerHTML = autoSpeakOn ? AUTO_ON_ICON : AUTO_OFF_ICON;
    }
    target.setAttribute("data-auto-state", state);
    const title = autoSpeakOn ? "关闭自动朗读" : "开启自动朗读";
    const pressed = autoSpeakOn ? "true" : "false";
    if (target.getAttribute("title") !== title) target.setAttribute("title", title);
    if (target.getAttribute("aria-label") !== title) target.setAttribute("aria-label", title);
    if (target.getAttribute("aria-pressed") !== pressed) target.setAttribute("aria-pressed", pressed);
  }

  function ensureAutoButton() {
    const island = document.querySelector('[data-titlebar-action-island="right"]');
    const header = document.querySelector("header[data-window-titlebar]");
    const trailing = header?.lastElementChild;
    const host = island || (trailing instanceof Element ? trailing : null);
    if (!host) return;
    ensureAutoStyle();

    let button = document.querySelector(`[${AUTO_BTN_MARK}]`);
    if (button && button.parentElement !== host) {
      button.remove();
      button = null;
    }
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "voice-reader-auto-btn";
      button.setAttribute(AUTO_BTN_MARK, "1");
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const next = !autoSpeakOn;
        autoSpeakOn = next;
        /* 关掉自动朗读 = 立刻取消待朗读，不能让下一次回复还读出来。 */
        if (!next) clearPendingAutoSpeak("toggle-off");
        updateAutoButton(button);
        report("auto-speak-toggle", { enabled: next });
        api("/auto-speak", { method: "POST", body: JSON.stringify({ enabled: next }) })
          .then((data) => {
            if (typeof data?.autoSpeak === "boolean") autoSpeakOn = data.autoSpeak;
            autoSpeakReady = true;
            updateAutoButton(button);
          })
          .catch((error) => {
            autoSpeakOn = !next;
            updateAutoButton(button);
            report("auto-speak-failed", {
              message: error instanceof Error ? error.message : String(error),
            });
          });
      });
      if (island) {
        /* 紧挨在文件夹/图层图标左侧，和用户截图里的位置一致。 */
        island.insertBefore(button, island.firstChild);
      } else {
        const controls = trailing.lastElementChild;
        if (controls) trailing.insertBefore(button, controls);
        else trailing.appendChild(button);
      }
    }
    updateAutoButton(button);
  }

  /* ── 新回复自动朗读 ──
   *
   * 只由「用户真的发了一条消息」触发：发送时记下 pendingAutoSpeak，
   * 等这个会话里出现一条流式结束的新助手回复就读它，读完立刻清掉。
   * 不设时间窗，隔多久回复都能读；历史消息、切换会话、重复渲染都不读。
   */

  function markExistingReadButtons() {
    for (const button of document.querySelectorAll("button[title]")) {
      const title = (button.getAttribute("title") || "").trim();
      if (!TITLES.has(title)) continue;
      const messageId = button.closest("[data-message-id]")?.getAttribute("data-message-id");
      if (messageId) autoReadMessages.add(messageId);
      else autoReadButtons.add(button);
    }
  }

  /**
   * 当前会话路径。
   *
   * 1.5.118-beta 的真实结构：路径在 `div.chat-area[data-session-path]`（CardShell），
   * 而 `[data-chat-selection-root]`（role="log"）只是消息列表容器，它自己没有
   * `data-session-path`。旧写法 `[data-chat-selection-root][data-session-path]` 只在
   * 卡片/侧栏面板里成立，主聊天区永远取不到 → 切会话不停朗读、新会话首条不朗读。
   *
   * 依次尝试：选择根最近的带路径祖先 → `.chat-area` → 活动预览 → 侧栏高亮会话。
   * 结果缓存；`invalidateSessionPath()` 后下一次调用重新计算。
   */
  const PENDING_SESSION = "__pending__";

  let sessionPathCache = "";
  let sessionPathDirty = true;
  let emptyPathTimer = null;

  function invalidateSessionPath() {
    sessionPathDirty = true;
  }

  function readSessionPath(element) {
    const raw = element?.getAttribute?.("data-session-path");
    return typeof raw === "string" ? raw.trim() : "";
  }

  /** 侧栏会话按钮的活动态：CSS Module 类名带 sessionItemActive，没有 aria-current。 */
  function isActiveSessionButton(button) {
    const classes = typeof button.className === "string" ? button.className : "";
    return /sessionItemActive/.test(classes);
  }

  function activeSidebarSessionPath() {
    for (const button of document.querySelectorAll("button[data-session-path]")) {
      if (!isActiveSessionButton(button)) continue;
      const path = readSessionPath(button);
      if (path) return path;
    }
    return "";
  }

  /** 隐藏面板（aria-hidden / inert / data-active="false"）里的路径不算当前会话。 */
  function isHiddenByHost(element) {
    if (!element?.isConnected) return true;
    return !!element.closest('[aria-hidden="true"], [inert], [data-active="false"]');
  }

  /** 主聊天区：`.chat-area`、`main-content` 或 CardShell 的聊天窗格内。 */
  function isMainChatRegion(element) {
    return !!element.closest(".chat-area, .main-content, [data-chat-surface-pane]");
  }

  function currentSessionPath() {
    if (!sessionPathDirty) return sessionPathCache;
    sessionPathCache = resolveSessionPath();
    sessionPathDirty = false;
    return sessionPathCache;
  }

  function resolveSessionPath() {
    /*
     * 1) 选择根最近的带路径祖先。侧栏的会话预览面板也带 data-chat-selection-root，
     *    所以优先取主聊天区里的那一个，别把预览里的别的会话当成当前会话。
     */
    const roots = [...document.querySelectorAll("[data-chat-selection-root]")];
    for (const pass of [true, false]) {
      for (const root of roots) {
        if (pass && !isMainChatRegion(root)) continue;
        if (isHiddenByHost(root)) continue;
        const path = readSessionPath(root.closest("[data-session-path]"));
        if (path) return path;
      }
    }
    /* 2) CardShell 的 div.chat-area[data-session-path]。 */
    for (const area of document.querySelectorAll(".chat-area[data-session-path]")) {
      if (isHiddenByHost(area)) continue;
      const path = readSessionPath(area);
      if (path) return path;
    }
    /* 3) 活动预览（与 chat-area 同节点，留作结构变化时的兜底）。 */
    for (const preview of document.querySelectorAll("[data-activity-preview-session]")) {
      if (isHiddenByHost(preview)) continue;
      const path = readSessionPath(preview);
      if (path) return path;
    }
    /* 4) 侧栏高亮会话按钮（CSS Module 类名 sessionItemActive，无 aria-current）。 */
    return activeSidebarSessionPath();
  }

  function syncSession() {
    /*
     * 流式输出时 DOM 每秒会变几十次，每次都全量解析路径太贵。
     * 250ms 一次足够让「切会话」在人的感知里是即时的。
     */
    const now = Date.now();
    if (now - lastSyncAt < 250) return false;
    lastSyncAt = now;
    const changed = syncSessionPath();
    /* 顶栏开关每次同步后刷新一次，避免切会话后按钮停在旧状态。 */
    updateAutoButton();
    return changed;
  }

  /**
   * 会话切换。
   *
   * 1.5.118-beta 的主聊天区把每个会话渲染成一个池化面板
   * `div[data-active] > div.sessionPanel[data-chat-selection-root][data-session-path]`，
   * 切会话时只翻转 `data-active` 和内联 `visibility`，`.chat-area` 本身不换节点、
   * 也没有 `data-session-path`。旧实现只在 `data-session-path` / 子节点变化时同步，
   * 所以「切换会话不停朗读」——切走那一刻根本没人调用这里。
   * 现在除了属性监听，还有 600ms 轮询兜底。
   */
  function syncSessionPath() {
    // MutationObserver 每次回调都重新解析一次：宿主可能原地改属性而不换节点。
    invalidateSessionPath();
    const path = currentSessionPath();
    /*
     * 取不到路径时沿用上一个已知路径。
     * React 换面板 / 首屏挂载会让 chat-area 短暂消失，若把它当成「切到空会话」，
     * 会白白清掉刚武装的自动朗读，新会话首条回复就又被吞了。
     */
    if (!path) {
      scheduleEmptyPathCheck();
      return false;
    }
    if (emptyPathTimer) {
      clearTimeout(emptyPathTimer);
      emptyPathTimer = null;
    }
    if (path === lastSessionPath) return false;
    const previous = lastSessionPath;
    lastSessionPath = path;

    /*
     * 待朗读迁移：新建会话时用户先发消息、宿主随后才建出会话路径，
     * 这类「由本次发送引起的路径变化」要继续保留待朗读状态。
     * 判据只看结构（日志还很短 = 刚建出来的会话），不看时间 —— 宿主建会话
     * 慢一点也不能让这次朗读失效。
     */
    if (pendingAutoSpeak && pendingAutoSpeak.path === PENDING_SESSION && isFreshSessionLog()) {
      pendingAutoSpeak.path = path;
      pendingAutoSpeak.lastId = chatLogGroups().at(-1)?.getAttribute("data-message-id") || pendingAutoSpeak.lastId;
      report("pending-migrated", { from: previous, path });
      return true;
    }

    const wasPlaying = !!(activeButton || activeSpeakToken || activeAudio);
    /* 切会话一律取消待朗读：不能在别的会话里补读上一条。 */
    clearPendingAutoSpeak("session-switch");
    sessionSwitchAt = Date.now();
    /* 新会话里的历史回复全部记为已读，避免被当成新回复。 */
    markExistingReadButtons();
    if (wasPlaying && stopOnSessionSwitch) {
      report("stop-on-session-switch", { from: previous, path });
      stopSpeaking();
    } else if (!wasPlaying) {
      /*
       * 没在播也要复位按钮：React 重渲染可能留下「停止朗读」方块，
       * 用户看到的就是「卡在停止按钮」。
       */
      clearStaleButtons(null);
    }
    return true;
  }

  /** 新会话的日志很短：刚发的用户消息，最多再跟一条助手回复。 */
  function isFreshSessionLog() {
    const groups = chatLogGroups();
    if (!groups.length) return true;
    return groups.length <= 2;
  }

  /**
   * 当前聊天日志容器。
   * 侧栏的 casual 面板也带 role="log" + data-chat-selection-root，
   * 优先取主聊天区里的那个，别把它的消息算进当前会话。
   */
  function currentLog() {
    const logs = [
      ...document.querySelectorAll('[role="log"][data-chat-selection-root]'),
      ...document.querySelectorAll('[role="log"]'),
      ...document.querySelectorAll("[data-chat-selection-root]"),
    ];
    return (
      logs.find((item) => isMainChatRegion(item) && !isHiddenByHost(item)) ||
      logs.find((item) => !isHiddenByHost(item)) ||
      null
    );
  }

  /**
   * 当前聊天日志里的消息分组。
   * 新建会话只有刚发的那条用户消息（最多再带一条刚出现的回复），
   * 打开旧会话则是一整段历史 —— 用它把「新会话落地」和「切到旧会话」分开。
   */
  function chatLogGroups() {
    const log = currentLog();
    if (!log) return [];
    return [...log.querySelectorAll("[data-message-id]")];
  }

  /**
   * 待朗读：用户刚发出一条消息，等这个会话里出现一条「流式结束」的新助手回复。
   *
   * 只有显式发送动作会写入它；没有超时 —— 用户发完隔多久才收到回复都照读。
   * `afterId` 记录发送那一刻最后一条助手回复，它及其之前的回复都算历史。
   * `lastId` 记录发送那一刻最后一条消息，连发时用它把基线往前推。
   */
  function armPendingAutoSpeak(source, { explicit = false } = {}) {
    /* 发送这一刻的路径要现算：缓存最多可能落后一次轮询。 */
    invalidateSessionPath();
    const path = currentSessionPath();
    const groups = chatLogGroups();
    const lastGroup = groups[groups.length - 1];
    const lastId = lastGroup?.getAttribute("data-message-id") || "";
    /*
     * 已经有一条待朗读：
     *   - 同一条用户气泡重渲染（user-bubble 兜底）→ 不重复记；
     *   - 用户真的又发了一条（explicit）→ 把基线推到这条新用户消息之后，
     *     这样它对应的回复才不会被当成「已读」跳过。
     */
    if (pendingAutoSpeak) {
      if (!explicit) return;
      if (pendingAutoSpeak.path === path && pendingAutoSpeak.lastId === lastId) return;
      /* 仍是占位值时保持占位，等真实路径落地后再认领。 */
      if (pendingAutoSpeak.path !== PENDING_SESSION) {
        pendingAutoSpeak.path = path;
        /* 基线推到这条新用户消息之后，它对应的回复才不会被当成已读。 */
        pendingAutoSpeak.afterId = lastId;
      }
      pendingAutoSpeak.lastId = lastId;
      streamWatch = { id: "", length: -1, since: 0 };
      ensureAutoReadTimer();
      report("pending-rearmed", { session: pendingAutoSpeak.path, source });
      return;
    }
    /*
     * 欢迎页发第一条消息时，`.chat-area` 可能还挂着上一个会话的路径。
     * 日志里还没有任何消息就说明新会话尚未渲染，用占位值记着，
     * 等真实路径落地再迁移；否则会把待朗读错误地绑到旧会话上。
     */
    const lastAssistant = [...groups]
      .reverse()
      .find((item) => item.matches('[class*="messageGroupAssistant"]'));
    pendingAutoSpeak = {
      path: path && groups.length > 0 ? path : PENDING_SESSION,
      afterId: lastAssistant?.getAttribute("data-message-id") || "",
      lastId,
      source,
    };
    streamWatch = { id: "", length: -1, since: 0 };
    ensureAutoReadTimer();
    report("pending-armed", { session: pendingAutoSpeak.path, source });
  }

  function clearPendingAutoSpeak(reason) {
    if (!pendingAutoSpeak) return;
    report("pending-cleared", { reason, session: pendingAutoSpeak.path });
    pendingAutoSpeak = null;
    stopAutoReadTimer();
  }

  function ensureAutoReadTimer() {
    if (autoReadTimer) return;
    autoReadTimer = setInterval(() => {
      if (!pendingAutoSpeak) {
        stopAutoReadTimer();
        return;
      }
      /* 会话可能刚落地（占位 → 真实路径），每次轮询都顺带同步一次。 */
      syncSession();
      considerAutoRead();
    }, AUTO_READ_POLL_MS);
  }

  function stopAutoReadTimer() {
    if (!autoReadTimer) return;
    clearInterval(autoReadTimer);
    autoReadTimer = null;
  }

  /**
   * 离开聊天页（欢迎页 / 其它页面）时 chat-area 会整块消失。
   * 给 1.5 秒宽限避开 React 换面板的瞬断，仍为空才算真的离开。
   * 占位待朗读（刚发送、会话还没挂载）期间不处理，否则会吞掉首条朗读。
   */
  function scheduleEmptyPathCheck() {
    if (emptyPathTimer) return;
    if (!activeButton && !activeSpeakToken && !activeAudio) return;
    emptyPathTimer = setTimeout(() => {
      emptyPathTimer = null;
      invalidateSessionPath();
      if (currentSessionPath()) return;
      if (!lastSessionPath) return;
      /* 刚发送、新会话还在挂载：这不是离开聊天，别把朗读停掉。 */
      if (pendingAutoSpeak?.path === PENDING_SESSION) return;
      report("stop-on-session-switch", { from: lastSessionPath, path: "" });
      lastSessionPath = "";
      clearPendingAutoSpeak("left-chat");
      stopSpeaking();
    }, 1500);
  }

  /**
   * 用户气泡出现时补一次待朗读。
   *
   * 主路径是 Enter / 发送按钮；这一条只兜住「语音发送」这类不经过上述事件的
   * 发送方式。判据是结构：这条气泡必须是日志里最后一条，后面还没有回复。
   * 打开旧会话时 syncSessionPath 先清待朗读，这里再用 sessionSwitchAt
   * 挡住「同一批 DOM 变化里刚清掉又被历史气泡重新点起来」。
   */
  function maybeArmAutoRead(root, bulk) {
    if (bulk) return;
    if (Date.now() - sessionSwitchAt < 1200) return;
    if (!(root instanceof Element)) return;
    const userGroup = root.matches('[class*="messageGroupUser"]')
      ? root
      : root.querySelector('[class*="messageGroupUser"]');
    if (!userGroup) return;
    const log = userGroup.closest('[role="log"], [data-chat-selection-root], .chat-area');
    if (!log) return;
    /* 只认最新一条用户消息：历史批量挂载时更早的节点不该记待朗读。 */
    const groups = log.querySelectorAll("[data-message-id]");
    const last = groups[groups.length - 1];
    if (last && last !== userGroup) return;
    if (pendingAutoSpeak?.path === currentSessionPath()) return;
    /*
     * 同一条用户气泡被 React 重新挂载时会再走一遍这里。
     * 已经为它记过待朗读（或已经读完）就不能再记，否则会把
     * 「刚读完的那条回复」当成新回复，留下一个永远等不到的死状态。
     */
    const userKey = `${currentSessionPath()}|${userGroup.getAttribute("data-message-id") || ""}`;
    if (userKey === lastAutoArmUserKey) return;
    lastAutoArmUserKey = userKey;
    armPendingAutoSpeak("user-bubble");
  }

  function armAutoReadFromSend(source) {
    armPendingAutoSpeak(source, { explicit: true });
  }

  /** Enter 或发送按钮才是真正的“用户发了新消息”；历史渲染不会经过这里。 */
  function installSendArm() {
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        const editor = target.closest("#inputBox, textarea, [contenteditable='true']");
        if (!editor) return;
        /* 空输入按 Enter 不会发消息，不能武装，否则会把旧会话的新回复读出来。 */
        if (!editorText(editor).trim()) return;
        armAutoReadFromSend("enter");
      },
      true,
    );
    window.addEventListener(
      "click",
      (event) => {
        const button = event.target instanceof Element ? event.target.closest("button") : null;
        if (!button) return;
        const label = (button.getAttribute("title") || button.getAttribute("aria-label") || "").trim();
        if (label !== "发送" && !/^send$/i.test(label)) return;
        const composer = button.closest(
          "#inputBox, [class*='input-'], [class*='composer'], [class*='send']",
        );
        if (!composer) return;
        /* 发送按钮可能是禁用的空输入状态，禁用时不记待朗读。 */
        if (button.disabled) return;
        armAutoReadFromSend("send-button");
      },
      true,
    );
  }

  /** 读输入框里的文本：TipTap 的编辑器根是 contenteditable 容器。 */
  function editorText(editor) {
    if (typeof editor.value === "string") return editor.value;
    return editor.textContent || "";
  }

  function collectReadButtons(root) {
    const found = [];
    if (!(root instanceof Element)) return found;
    const title = (root.getAttribute("title") || "").trim();
    if (root.matches("button") && TITLES.has(title)) found.push(root);
    for (const button of root.querySelectorAll("button[title]")) {
      if (TITLES.has((button.getAttribute("title") || "").trim())) found.push(button);
    }
    return found;
  }

  /**
   * 最近一条助手回复。
   *
   * 只看当前日志里最后一个助手分组：它在流式生成时会持续变长，
   * 播报时机就靠「内容不再增长」判定，而不是靠固定延时。
   */
  function latestAssistantReply() {
    const log = currentLog();
    if (!log) return null;
    const groups = [...log.querySelectorAll("[data-message-id]")];
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const group = groups[index];
      if (!group.matches('[class*="messageGroupAssistant"]')) continue;
      const button = collectReadButtons(group).find(
        (item) => item.closest("[data-message-actions]") && !item.disabled,
      );
      if (!button) continue;
      return {
        id: group.getAttribute("data-message-id") || "",
        index,
        text: extractReadableText(button),
        button,
      };
    }
    return null;
  }

  /** 日志里某条消息的位置；找不到返回 -1。 */
  function indexOfMessage(messageId) {
    if (!messageId) return -1;
    const log = currentLog();
    if (!log) return -1;
    return [...log.querySelectorAll("[data-message-id]")].findIndex(
      (item) => item.getAttribute("data-message-id") === messageId,
    );
  }

  /**
   * 判定「这条回复已经流式结束」。
   *
   * 宿主没有给流式状态加属性，但正文节点会在每个 token 到达时重建。
   * 正文长度稳定超过 900ms 就认为生成结束。
   */
  function streamSettled(reply) {
    const length = reply.text.length;
    if (streamWatch.id !== reply.id || streamWatch.length !== length) {
      streamWatch = { id: reply.id, length, since: Date.now() };
      return false;
    }
    return Date.now() - streamWatch.since >= 900;
  }

  function considerAutoRead() {
    if (!pendingAutoSpeak) return;
    if (!autoSpeakReady) return;
    if (!autoSpeakOn) {
      clearPendingAutoSpeak("auto-speak-off");
      return;
    }
    const path = currentSessionPath();
    /*
     * 占位待朗读（发送时会话还没建出来）：真实路径一落地就认领。
     * 不能只等 syncSessionPath —— 欢迎页发首条消息时 lastSessionPath 本来就空，
     * 「空 → 有路径」也可能被当成首次同步，占位值就永远悬着。
     */
    if (pendingAutoSpeak.path === PENDING_SESSION) {
      if (!path) return;
      pendingAutoSpeak.path = path;
      report("pending-migrated", { from: PENDING_SESSION, path });
    } else if (pendingAutoSpeak.path !== path) {
      /* 已切到别的会话：不能在这里补读。 */
      clearPendingAutoSpeak("session-mismatch");
      return;
    }

    const reply = latestAssistantReply();
    if (!reply || !reply.text.trim()) return;
    /*
     * 必须严格排在「发送那一刻的最后一条助手回复」之后。
     * 只比 id 不够：切会话后新会话里更早的历史回复也可能恰好是最后一条。
     */
    const afterIndex = indexOfMessage(pendingAutoSpeak.afterId);
    if (reply.index <= afterIndex) return;
    /* 同一条消息只读一次，React 重建节点也不会重复。 */
    if (reply.id && autoReadMessages.has(reply.id)) {
      clearPendingAutoSpeak("already-read");
      return;
    }
    if (!streamSettled(reply)) return;

    /*
     * 正在播别的（用户手动点了另一条，或上一段还没读完）就先不抢。
     * 待朗读保留，下一轮再试 —— 不能在这里清掉，否则这次朗读就丢了。
     */
    if (activeAudio || activeButton) {
      report("auto-read-wait", { reason: "busy" });
      return;
    }

    const session = pendingAutoSpeak.path;
    /* 已经读完这条，立刻消掉待朗读，避免下一条回复被连带读出来。 */
    if (reply.id) autoReadMessages.add(reply.id);
    clearPendingAutoSpeak("spoken");
    report("auto-read", { session, chars: reply.text.length });
    /*
     * 直接用正文朗读，不依赖按钮 onClick：按钮重渲染后可能已换节点，
     * 但正文和 speakDirect 的接管逻辑不受影响。
     */
    speakDirect(reply.button, reply.text);
  }

  /** data:audio/... → blob:，避免 Chromium 对超大 data URL 的媒体加载失败。 */
  function toBlobUrl(dataUrl) {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return null;
    const header = dataUrl.slice(0, comma);
    const mime = /^data:([^;,]+)/.exec(header)?.[1] || "audio/wav";
    const isBase64 = /;base64/i.test(header);
    const body = dataUrl.slice(comma + 1);
    let bytes;
    if (isBase64) {
      const binary = atob(body);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(body));
    }
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  }

  /**
   * data:audio/... → 原始字节。
   *
   * 朗读不能走媒体元素：实测 <audio src="blob:..."> 在这个 file:// 页面里
   * 能加载、play() 也 resolve，但完全没有声音；而 fetch(blob:) 还会被
   * connect-src 拦掉。直接把 base64 解成字节交给 decodeAudioData，
   * 就同时绕开媒体加载管线和 CSP。
   */
  function dataUrlToBytes(dataUrl) {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return null;
    const header = dataUrl.slice(0, comma);
    const body = dataUrl.slice(comma + 1);
    if (/;base64/i.test(header)) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes;
    }
    return new TextEncoder().encode(decodeURIComponent(body));
  }

  /* ── 手势过期的播放 ──
   *
   * 宿主是「点按钮 → 等合成 → new Audio(...).play()」。合成要 3~18 秒，
   * 点击带来的 transient activation 早就过期了，Chromium 会把这次播放挂起，
   * 直到页面再次拿到用户手势（比如去点一下麦克风）才真正出声。
   * 所以这里在「点击那一刻」就把 AudioContext 激活并一直保持 running，
   * 之后音频改走 WebAudio 出声，不再受手势时限影响。
   */
  let sharedCtx = null;
  const playing = new WeakMap();

  /** 正在朗读的那颗按钮与它的音频：再次点击 = 停止。 */
  let activeButton = null;
  let activeAudio = null;
  /** 分段朗读：当前队列令牌、当前正在播的 WebAudio source、当前等待结束的回调。 */
  let activeSpeakToken = null;
  let activeChunkSource = null;
  let activeChunkResolve = null;
  /** 合成等待上限：超时说明这次朗读根本没拿到音频，必须把按钮还回去。 */
  let armTimer = null;

  /** 顶栏开关状态：true = 新回复自动朗读。启动时向 App 问一次。 */
  let autoSpeakOn = true;
  let stopOnSessionSwitch = true;
  let autoSpeakReady = false;
  let lastAutoSpeakCheck = 0;

  /** 已经自动读过的消息：用消息 id 去重，避免 React 重渲染后同一个按钮再触发一次。 */
  const autoReadMessages = new Set();
  const autoReadButtons = new WeakSet();

  /**
   * 待朗读：用户刚发出一条消息，等这个会话里出现一条流式结束的新回复。
   * null = 没有待朗读。没有任何超时 —— 只要用户真的发过，就必须能播。
   * path 为 PENDING_SESSION 表示发送时会话还没建出来，等路径落地后迁移。
   * afterId 是发送那一刻的最后一条消息，用来排除历史回复。
   */
  let pendingAutoSpeak = null;
  /** 流式结束判定：上一条观察到的回复 id、正文长度、该长度从何时开始保持不变。 */
  let streamWatch = { id: "", length: -1, since: 0 };
  /** 待朗读期间的低频轮询。宿主没有给流式状态加属性，只能靠内容稳定度判断。 */
  let autoReadTimer = null;
  const AUTO_READ_POLL_MS = 500;
  /** 最近一次真正切会话的时间：挡住「刚切完又被历史气泡记成待朗读」。 */
  let sessionSwitchAt = 0;
  /** 最近一次为哪条用户气泡记过待朗读：防止 React 重挂载时重复记。 */
  let lastAutoArmUserKey = "";

  /** 上一次解析到的会话路径；与 currentSessionPath() 分开，避免函数/变量同名。 */
  let lastSessionPath = "";
  /** syncSession 的节流时间戳：流式输出时 DOM 变化太密。 */
  let lastSyncAt = 0;

  function clearArmTimer() {
    if (armTimer) {
      clearTimeout(armTimer);
      armTimer = null;
    }
  }

  function ensureCtx() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!sharedCtx) sharedCtx = new Ctor();
    if (sharedCtx.state === "suspended") sharedCtx.resume().catch(() => {});
    return sharedCtx;
  }

  /**
   * 用一个静音 buffer 把通道真正“解锁”。
   * 只调 resume() 有时要等到下一次事件循环才生效，期间启动的 source 会先
   * 静默排队 —— 表现就是「点了没声，过一会儿突然冒出来」。
   */
  function unlockCtx(ctx) {
    try {
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 24000);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      /* 解锁失败不影响后续播放 */
    }
  }

  function primeOnGesture() {
    const prime = () => {
      const ctx = ensureCtx();
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
    };
    for (const type of ["pointerdown", "keydown", "click"]) {
      window.addEventListener(type, prime, { capture: true, passive: true });
    }
    // 浏览器要求「同一个用户手势里」创建并 resume 才算激活，这里再补一次同步调用。
    window.addEventListener(
      "pointerdown",
      () => {
        const ctx = ensureCtx();
        if (!ctx) return;
        unlockCtx(ctx);
        report("ctx-primed", { state: ctx.state });
        if (Date.now() - lastAutoSpeakCheck > 5000) loadAutoSpeak();
      },
      { capture: true, passive: true },
    );
  }

  /**
   * 从消息 DOM 取正文。
   *
   * 宿主的 messageText 会带 <mood>/<thinking>，而且旧会话的 messageId
   * 可能根本没有 sourceEntryId，导致宿主连请求都不发。这里只取助手气泡的
   * 正文，显式删掉 MOOD、思考、工具、头像和操作行。
   */
  function extractReadableText(button) {
    const group =
      button.closest("[data-message-id]") ||
      button.closest('[class*="messageGroupAssistant"]');
    if (!group) return "";
    const body =
      group.querySelector('[class*="messageAssistant"] .md-content') ||
      group.querySelector(".md-content") ||
      group.querySelector('[class*="messageAssistant"]');
    if (!body) return "";
    const clone = body.cloneNode(true);
    const drop = [
      '[class*="mood"]',
      '[class*="thinking"]',
      '[class*="tool"]',
      "[data-message-actions]",
      '[class*="messageFooter"]',
      '[class*="avatar"]',
      '[class*="messageReceipt"]',
      "button",
      "time",
    ].join(",");
    for (const node of clone.querySelectorAll(drop)) node.remove();
    // 保留加粗边界：后端据此生成重读提示。私有区字符不会被 Markdown 清洗误删。
    for (const node of clone.querySelectorAll("strong, b")) {
      try {
        node.insertAdjacentText("beforebegin", EMPHASIS_OPEN);
        node.insertAdjacentText("afterend", EMPHASIS_CLOSE);
      } catch {
        /* 极端 DOM 结构下忽略 */
      }
    }
    let text = clone.innerText || clone.textContent || "";
    text = text
      .replace(/^\s*[›>]\s*.*MOOD.*$/gim, " ")
      .replace(/\bMOOD\b/gi, " ")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return text;
  }

  /**
   * 播放一段已经合成好的音频，返回“这段播完”的 Promise。
   * 停止朗读时由 stopSpeaking() 主动 settle，避免队列卡住。
   *
   * 播放前先等 AudioContext 真的 running：没有用户手势时它是 suspended，
   * 此时 source.start() 只会把音频静默排队，表现就是「按钮变方块、一点声没有」。
   * 起来之后再 start，并用 3 秒看门狗确认时钟真的在走，否则按失败处理，
   * 让按钮复位并给出提示，不会一直卡在「停止朗读」。
   */
  function playChunkAudio(dataUrl, token) {
    const ctx = ensureCtx();
    if (!ctx) return Promise.reject(new Error("音频通道不可用。"));
    const bytes = dataUrlToBytes(dataUrl);
    if (!bytes?.length) return Promise.reject(new Error("音频数据是空的。"));
    return ctx
      .decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
      .then(
        (decoded) =>
          new Promise((resolve, reject) => {
            if (token.cancelled) return resolve(0);
            let settled = false;
            let startedAt = 0;
            let watchdog = null;
            const settle = (playedMs) => {
              if (settled) return;
              settled = true;
              if (watchdog) {
                clearTimeout(watchdog);
                watchdog = null;
              }
              if (activeChunkSource === source) activeChunkSource = null;
              if (activeChunkResolve === settle) activeChunkResolve = null;
              // 返回真实播放时长，调用方用它校准分段时长估算。
              const played = Number.isFinite(playedMs)
                ? playedMs
                : startedAt
                  ? Date.now() - startedAt
                  : 0;
              resolve(played || Math.round((decoded.duration || 0) * 1000));
            };
            const fail = (error) => {
              if (settled) return;
              settled = true;
              if (watchdog) {
                clearTimeout(watchdog);
                watchdog = null;
              }
              if (activeChunkSource === source) activeChunkSource = null;
              if (activeChunkResolve === settle) activeChunkResolve = null;
              reject(error);
            };

            const source = ctx.createBufferSource();
            source.buffer = decoded;
            source.connect(ctx.destination);
            source.onended = () => settle();
            activeChunkSource = source;
            activeChunkResolve = settle;

            const start = () => {
              if (settled || token.cancelled) {
                settle(0);
                return;
              }
              const clockAt = ctx.currentTime;
              try {
                startedAt = Date.now();
                source.start();
              } catch (error) {
                fail(error);
                return;
              }
              /*
               * 看门狗：3 秒后通道仍不是 running，或时钟几乎没走，
               * 说明这段音频根本没出声（被挂起/被静默）。
               */
              watchdog = setTimeout(() => {
                watchdog = null;
                if (settled) return;
                const advanced = ctx.currentTime - clockAt;
                if (ctx.state === "running" && advanced > 0.05) return;
                report("play-stalled", { state: ctx.state, advanced });
                notice("音频通道没有启动，朗读已取消。点一下喇叭重试。", "error");
                try {
                  source.stop();
                } catch {
                  /* ignore */
                }
                fail(new Error("音频通道没有启动。"));
              }, 3000);
            };

            /* suspended 时先 resume：能起来就正常播，起不来交给看门狗。 */
            if (ctx.state === "running") {
              start();
              return;
            }
            ctx
              .resume()
              .then(() => start())
              .catch(() => start());
          }),
      );
  }

  function speakDirect(button, rawText) {
    stopSpeaking();
    activeButton = button;
    setButtonState(button, true);
    clearStaleButtons(button);
    const ctx = ensureCtx();
    if (ctx) {
      unlockCtx(ctx);
      report("ctx-armed", { state: ctx.state });
    }
    const token = {
      cancelled: false,
      abort: typeof AbortController === "function" ? new AbortController() : null,
    };
    activeSpeakToken = token;
    button.__voiceReaderSpeakToken = token;
    clearArmTimer();
    armTimer = setTimeout(() => {
      armTimer = null;
      if (activeSpeakToken === token && activeButton === button) {
        token.cancelled = true;
        try {
          token.abort?.abort();
        } catch {
          /* ignore */
        }
        activeSpeakToken = null;
        report("direct-timeout", {});
        setButtonState(button, false);
        activeButton = null;
      }
    }, 300000);

    report("direct-speak", { chars: rawText.length });
    api("/plan-speech", {
      method: "POST",
      body: JSON.stringify({
        text: rawText,
        sessionPath: currentSessionPath(),
        surface: "chat",
      }),
      ...(token.abort ? { signal: token.abort.signal } : {}),
    })
      .then((plan) => {
        if (token.cancelled) return;
        if (!plan?.ok || !Array.isArray(plan.chunks) || !plan.chunks.length) {
          throw new Error(plan?.error || "没有可朗读的分段。");
        }
        const chunks = plan.chunks
          .map((chunk) => ({
            text: String(chunk?.text || ""),
            instruction: String(chunk?.instruction || ""),
            emotion: String(chunk?.emotion || ""),
            intensity: Number(chunk?.intensity) || 0,
            speedScale: Number(chunk?.speedScale) || 1,
            pauseAfterMs: Number(chunk?.pauseAfterMs) || 0,
          }))
          .filter((chunk) => chunk.text);
        if (!chunks.length) throw new Error("没有可朗读的分段。");
        /*
         * 智能预取。
         *
         * 固定「后面 3 段」在生成式 TTS 上不够稳：一段 180 字可能要 9~35 秒，
         * 而播完只要 40 秒左右，窗口太浅就会在段与段之间出现明显空等。
         * 这里改成按「还能播多久」来决定要不要继续合成：
         *
         *   - 每段先按字数估一个播放时长（中英混排约 4.2 字/秒）；
         *   - 始终让「已就绪 + 正在合成」的总时长不低于目标缓冲；
         *   - 目标缓冲 = 实测平均合成耗时的 2 倍，夹在 6~24 秒之间，
         *     所以合成越快缓冲越小，不会白占带宽；
         *   - 在途请求上限 3，避免一次性把整篇都发出去。
         *
         * 效果就是：当前这段在播时，后面的段已经按组提前备好；
         * 播到组尾时下一组已经在路上，听感上不再有「念完等一会儿」。
         */
        const CHARS_PER_SECOND = 4.2;
        const MAX_INFLIGHT = 3;
        const MIN_BUFFER_SECONDS = 6;
        const MAX_BUFFER_SECONDS = 24;
        const estimateSeconds = (chunk) =>
          Math.max(1.2, String(chunk.text || "").length / CHARS_PER_SECOND);

        const playSeconds = chunks.map(estimateSeconds);
        const state = new Array(chunks.length).fill("idle"); // idle | loading | ready | failed
        const audioByIndex = new Map();
        const pendingByIndex = new Map();
        let inflight = 0;
        let averageSynthMs = 4000;
        let cancelled = false;

        const targetBufferSeconds = () =>
          Math.min(
            MAX_BUFFER_SECONDS,
            Math.max(MIN_BUFFER_SECONDS, (averageSynthMs / 1000) * 2),
          );

        /** 从 from 起，连续「已就绪」的段还能播多久；遇到未就绪就停。 */
        const readySecondsFrom = (from) => {
          let total = 0;
          for (let index = from; index < chunks.length; index += 1) {
            if (state[index] !== "ready") break;
            total += playSeconds[index];
          }
          return total;
        };

        /** 正在合成中的段，完成后预计能补上多少秒。 */
        const loadingSecondsFrom = (from) => {
          let total = 0;
          for (let index = from; index < chunks.length; index += 1) {
            if (state[index] === "loading") total += playSeconds[index];
          }
          return total;
        };

        const load = (index) => {
          if (state[index] === "ready") return Promise.resolve(audioByIndex.get(index));
          if (state[index] === "loading") return pendingByIndex.get(index);
          if (state[index] === "failed") return Promise.reject(new Error("这一段之前合成失败了。"));
          if (index < 0 || index >= chunks.length) return Promise.reject(new Error("分段越界。"));

          const chunk = chunks[index];
          state[index] = "loading";
          inflight += 1;
          const startedAt = Date.now();
          const promise = api("/speak-chunk", {
            method: "POST",
            body: JSON.stringify({
              text: chunk.text,
              instruction: chunk.instruction,
              emotion: chunk.emotion,
              speedScale: chunk.speedScale,
            }),
            ...(token.abort ? { signal: token.abort.signal } : {}),
          })
            .then((data) => {
              if (token.cancelled || cancelled) throw new DOMException("Aborted", "AbortError");
              if (!data?.ok || typeof data.audio !== "string") {
                throw new Error(data?.error || "语音合成没有返回音频。");
              }
              if (data.warning) notice(String(data.warning), "warn");
              const url = `data:${data.mime || "audio/wav"};base64,${data.audio}`;
              // 用实测耗时平滑更新，避免单次抖动把缓冲目标带偏。
              const elapsed = Date.now() - startedAt;
              averageSynthMs = averageSynthMs * 0.6 + elapsed * 0.4;
              state[index] = "ready";
              audioByIndex.set(index, url);
              return url;
            })
            .catch((error) => {
              if (error?.name !== "AbortError") state[index] = "failed";
              throw error;
            })
            .finally(() => {
              inflight -= 1;
              pendingByIndex.delete(index);
            });
          pendingByIndex.set(index, promise);
          return promise;
        };

        /** 补足缓冲：只在「已就绪 + 在途」不足目标时才继续发请求。 */
        const pump = (from) => {
          if (cancelled || token.cancelled) return;
          let guard = 0;
          while (inflight < MAX_INFLIGHT && guard < chunks.length) {
            guard += 1;
            const buffered = readySecondsFrom(from) + loadingSecondsFrom(from);
            if (buffered >= targetBufferSeconds()) break;
            let next = from;
            while (next < chunks.length && state[next] !== "idle") next += 1;
            if (next >= chunks.length) break;
            load(next).catch(() => {});
          }
        };

        pump(0);
        report("plan-ready", {
          chunks: chunks.length,
          firstChars: chunks[0].text.length,
          chars: chunks.reduce((sum, chunk) => sum + chunk.text.length, 0),
          scene: plan.scene || "",
          bufferSeconds: Math.round(targetBufferSeconds()),
        });

        return (async () => {
          for (let index = 0; index < chunks.length; index += 1) {
            if (token.cancelled) return;
            // 播之前先确认这一段的音频，同时把后面的缓冲补起来。
            const dataUrl = await load(index);
            if (token.cancelled) return;
            if (index === 0) clearArmTimer();
            pump(index + 1);
            report("chunk-play", {
              index,
              total: chunks.length,
              chars: chunks[index].text.length,
              emotion: chunks[index].emotion,
              buffered: Math.round(readySecondsFrom(index)),
            });
            const playedMs = await playChunkAudio(dataUrl, token);
            if (Number.isFinite(playedMs) && playedMs > 0) {
              // 用真实播放时长校准字数估算，长句/英文比例不同也能自适应。
              playSeconds[index] = playedMs / 1000;
            }
            if (!token.cancelled && chunks[index].pauseAfterMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, Math.min(600, chunks[index].pauseAfterMs)),
              );
            }
            pump(index + 1);
          }
          report("plan-ended", { chunks: chunks.length });
        })();
      })
      .then(() => {
        if (token.cancelled) return;
        if (activeSpeakToken === token) activeSpeakToken = null;
        clearArmTimer();
        if (activeButton === button) {
          activeButton = null;
          setButtonState(button, false);
        }
      })
      .catch((error) => {
        if (token.cancelled || error?.name === "AbortError") return;
        token.cancelled = true;
        try {
          token.abort?.abort();
        } catch {
          /* ignore */
        }
        if (activeSpeakToken === token) activeSpeakToken = null;
        clearArmTimer();
        if (activeButton === button) {
          activeButton = null;
          setButtonState(button, false);
        }
        const message = error instanceof Error ? error.message : String(error);
        report("direct-fail", { message: message.slice(0, 300) });
        console.warn("[voice-reader] 朗读失败:", message);
        try {
          window.dispatchEvent(
            new CustomEvent("hana-inline-notice", {
              detail: { text: `朗读失败：${message}`, type: "error" },
            }),
          );
        } catch {
          /* 宿主没有通知通道时只留控制台 */
        }
      });
  }

  /**
   * 按钮点击：第一次点开始朗读，朗读中再点 = 停止。
   * 用捕获阶段，先于 React 的 onClick 执行，才能拦住宿主重复发起合成。
   */
  function installButtonToggle() {
    window.addEventListener(
      "click",
      (event) => {
        const button = event.target instanceof Element ? event.target.closest("button[title]") : null;
        if (!button) return;
        if (button.getAttribute("data-voice-reader-speaking") === "1") {
          event.preventDefault();
          event.stopImmediatePropagation();
          /* 手动停止 = 用户不要这次朗读了，待朗读一并取消。 */
          clearPendingAutoSpeak("manual-stop");
          stopSpeaking();
          return;
        }
        const label = (button.getAttribute("title") || "").trim();
        if (TITLES.has(label)) {
          const text = extractReadableText(button);
          if (text) {
            /*
             * 不走宿主的 messageAction：旧会话的 sourceEntryId 可能为空，
             * 宿主会直接放弃，连合成请求都不发。扩展自己取正文、调 App
             * 合成路由，播放仍由本脚本接管。
             */
            event.preventDefault();
            event.stopImmediatePropagation();
            speakDirect(button, text);
            return;
          }
          /* 取不到正文时才让宿主按它自己的 messageAction 尝试。 */
          armButton(button);
        }
      },
      true,
    );
  }

  /**
   * 取回音频字节。
   *
   * 优先用创建 <audio> 时保存下来的原始 data:（纯内存解码，不碰网络和媒体管线）。
   * 只有拿不到时，才退回 fetch —— blob: 会被 connect-src 拦，所以只对 file:/http: 有意义。
   */
  function loadBytes(element, src) {
    const original = element.__voiceReaderSrc;
    if (typeof original === "string" && original.startsWith("data:audio/")) {
      try {
        const bytes = dataUrlToBytes(original);
        if (bytes?.length) return Promise.resolve(bytes);
      } catch (error) {
        report("decode-bytes-failed", { message: error instanceof Error ? error.message : String(error) });
      }
    }
    return fetch(src)
      .then((response) => response.arrayBuffer())
      .then((buffer) => new Uint8Array(buffer));
  }

  function playViaWebAudio(element, src) {
    const ctx = ensureCtx();
    if (!ctx) return null;
    const token = {};
    element.__voiceReaderToken = token;
    activeAudio = element;
    clearArmTimer();
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    unlockCtx(ctx);
    loadBytes(element, src)
      .then((bytes) => ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)))
      .then((decoded) => {
        if (element.__voiceReaderToken !== token) return;
        const source = ctx.createBufferSource();
        source.buffer = decoded;
        source.playbackRate.value = element.playbackRate || 1;
        source.connect(ctx.destination);
        playing.set(element, source);
        source.onended = () => {
          if (playing.get(element) === source) {
            playing.delete(element);
            if (activeAudio === element) {
              activeAudio = null;
              setButtonState(activeButton, false);
              activeButton = null;
            }
            try {
              element.dispatchEvent(new Event("ended"));
            } catch {
              /* ignore */
            }
          }
        };
        source.start();
        report("play-ok", { via: "webaudio", duration: decoded.duration, ctx: ctx.state });
      })
      .catch((error) => {
        if (element.__voiceReaderToken === token) {
          activeAudio = null;
          setButtonState(activeButton, false);
          activeButton = null;
        }
        report("play-failed", {
          via: "webaudio",
          name: error?.name || "",
          message: error?.message || String(error),
        });
      });
    return Promise.resolve();
  }

  function installAudioBridge() {
    if (window[AUDIO_MARK]) return;
    window[AUDIO_MARK] = true;

    /**
     * 宿主的写法是 `new Audio(dataUrl)`。构造函数按 HTML 规范直接设 content
     * attribute，不一定经过下面那个 IDL setter，所以这里也拦一道。
     */
    const NativeAudio = window.Audio;
    if (typeof NativeAudio === "function") {
      const PatchedAudio = function Audio(src) {
        if (typeof src === "string" && src.startsWith("data:audio/")) {
          /*
           * 不改写成 blob:。
           *
           * 设置页用 <audio src="data:audio/..."> 播放是正常的（用户实测），
           * 而在主窗口把同一份音频改写成 blob: 后，日志里 play() 会 resolve、
           * 时长也读得出来，却完全没声音。blob: 媒体在 file:// 渲染进程里
           * 就是这个表现。保留原始 data: 才和设置页走同一条通路。
           */
          const element = new NativeAudio(src);
          element.__voiceReaderSrc = src;
          report("audio-created", { src: "data", bytes: src.length });
          return element;
        }
        return new NativeAudio(src);
      };
      PatchedAudio.prototype = NativeAudio.prototype;
      Object.setPrototypeOf(PatchedAudio, NativeAudio);
      window.Audio = PatchedAudio;
    }

    const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (!proto) return;

    const descriptor = Object.getOwnPropertyDescriptor(proto, "src");
    if (!descriptor || !descriptor.set) return;

    const owned = new WeakMap();

    Object.defineProperty(proto, "src", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) {
        if (typeof value === "string" && value.startsWith("data:audio/")) {
          // 同样保留 data:，只记下原文供 WebAudio 兜底解码。
          this.__voiceReaderSrc = value;
        }
        descriptor.set.call(this, value);
      },
    });

    const play = proto.play;
    if (typeof play === "function") {
      proto.play = function patchedPlay(...args) {
        const element = this;
        /*
         * 朗读音频一律走 WebAudio 解码播放，不再交给原生媒体元素。
         *
         * 实测对照（同一窗口、同一份 data: WAV）：
         *   - 设置页 iframe 里原生播放：有声；
         *   - 主窗口顶层文档里原生播放：play() resolve、时间轴也走，但完全无声；
         *   - 主窗口里经 AudioContext 解码播放：有声。
         * 所以顶层文档的原生媒体通道不可信，直接用点击时解锁过的 AudioContext。
         * 语音条等其它音频不带 __voiceReaderSrc，仍走原生播放，不受影响。
         */
        if (typeof element.__voiceReaderSrc === "string" && element.__voiceReaderSrc.startsWith("data:audio/")) {
          activeAudio = element;
          clearArmTimer();
          const viaWebAudio = playViaWebAudio(element, element.__voiceReaderSrc);
          if (viaWebAudio) return viaWebAudio;
        }
        const result = play.apply(this, args);
        if (result && typeof result.then === "function") {
          result.then(
            () => report("play-ok", { src: String(element.currentSrc || element.src || "").slice(0, 32), duration: element.duration }),
            (error) => {
              if (activeAudio === element) {
                activeAudio = null;
                setButtonState(activeButton, false);
                activeButton = null;
              }
              report("play-failed", {
                name: error?.name || "",
                message: error?.message || String(error),
                src: String(element.currentSrc || element.src || "").slice(0, 32),
              });
            },
          );
        }
        return result;
      };
    }

    const pause = proto.pause;
    if (typeof pause === "function") {
      proto.pause = function patchedPause(...args) {
        if (this.ended) {
          if (activeAudio === this) {
            activeAudio = null;
            setButtonState(activeButton, false);
            activeButton = null;
          }
        }
        const source = playing.get(this);
        if (source) {
          playing.delete(this);
          this.__voiceReaderToken = {};
          try {
            source.stop();
          } catch {
            /* ignore */
          }
          if (activeAudio === this) {
            activeAudio = null;
            setButtonState(activeButton, false);
            activeButton = null;
          }
        }
        return pause.apply(this, args);
      };
    }

    document.addEventListener(
      "error",
      (event) => {
        const target = event.target;
        if (target instanceof HTMLMediaElement) {
          if (activeAudio === target) {
            activeAudio = null;
            setButtonState(activeButton, false);
            activeButton = null;
          }
          report("media-error", {
            tag: target.tagName,
            errorCode: target.error?.code ?? null,
            errorMessage: target.error?.message ?? "",
            src: String(target.currentSrc || target.src || "").slice(0, 32),
          });
        }
      },
      true,
    );

    /*
     * 自然播完必须把方块换回小喇叭。
     * 原生 <audio> 走的是 ended 事件；WebAudio 那条在 source.onended 里已经复位，
     * 这里再兜一层，避免任何一条路径漏掉后按钮一直停在「停止朗读」。
     */
    document.addEventListener(
      "ended",
      (event) => {
        const target = event.target;
        if (!(target instanceof HTMLMediaElement)) return;
        if (activeAudio === target) {
          activeAudio = null;
          setButtonState(activeButton, false);
          activeButton = null;
          report("play-ended", { src: String(target.currentSrc || target.src || "").slice(0, 32) });
        }
      },
      true,
    );
  }

  primeOnGesture();
  installButtonToggle();
  installAudioBridge();

  function setButtonState(button, speaking) {
    if (!button) return;
    const icon = button.querySelector("svg");
    if (icon) {
      const holder = document.createElement("span");
      holder.innerHTML = speaking ? STOP_ICON : SPEAKER;
      const next = holder.firstElementChild;
      if (next) {
        next.setAttribute("width", "16");
        next.setAttribute("height", "16");
        icon.replaceWith(next);
      }
    }
    if (speaking) {
      button.setAttribute("data-voice-reader-speaking", "1");
      button.setAttribute("title", "停止朗读");
      button.setAttribute("aria-label", "停止朗读");
    } else {
      button.removeAttribute("data-voice-reader-speaking");
      button.setAttribute("title", "朗读");
      button.setAttribute("aria-label", "朗读");
    }
  }

  function stopSpeaking() {
    clearArmTimer();
    if (activeSpeakToken) {
      activeSpeakToken.cancelled = true;
      try {
        activeSpeakToken.abort?.abort();
      } catch {
        /* ignore */
      }
      activeSpeakToken = null;
    }
    if (activeChunkSource) {
      try {
        activeChunkSource.stop();
      } catch {
        /* ignore */
      }
      activeChunkSource = null;
    }
    if (activeChunkResolve) {
      const resolve = activeChunkResolve;
      activeChunkResolve = null;
      resolve();
    }
    if (activeButton) activeButton.__voiceReaderSpeakToken = null;
    const audio = activeAudio;
    activeAudio = null;
    if (audio) {
      try {
        audio.pause();
        audio.src = "";
      } catch {
        /* ignore */
      }
    }
    const button = activeButton;
    activeButton = null;
    setButtonState(button, false);
    clearStaleButtons(button);
  }

  /**
   * React 重渲染会造出新节点，旧节点上留着的「停止朗读」标记不该继续传染。
   * 除了正在播的那颗，其余一律恢复成小喇叭。
   */
  function clearStaleButtons(keep) {
    for (const button of document.querySelectorAll("[data-voice-reader-speaking='1']")) {
      if (button === keep) continue;
      button.removeAttribute("data-voice-reader-speaking");
      button.setAttribute("title", "朗读");
      button.setAttribute("aria-label", "朗读");
      const icon = button.querySelector("svg");
      if (icon?.querySelector("rect")) {
        const holder = document.createElement("span");
        holder.innerHTML = SPEAKER;
        const next = holder.firstElementChild;
        if (next) {
          next.setAttribute("width", "16");
          next.setAttribute("height", "16");
          icon.replaceWith(next);
        }
      }
    }
  }

  /** 点朗读时接管：停止正在播的，记住这颗按钮，等宿主的 <audio> 出现后接管它。 */
  function armButton(button) {
    stopSpeaking();
    activeButton = button;
    setButtonState(button, true);
    clearStaleButtons(button);
    /*
     * 这次点击就是唯一可靠的手势。必须在这里把音频通道建好并解锁，
     * 否则等合成回来（几秒后）再建，Chromium 会把整段音频静默挂起。
     */
    const ctx = ensureCtx();
    if (ctx) {
      unlockCtx(ctx);
      report("ctx-armed", { state: ctx.state });
    }
    /*
     * 合成失败 / 超时 / 宿主没吐音频时，按钮会永远停在方块上。
     * 这里挂一个上限：到期还没开始播，就当作失败复位。
     * 宿主的工具超时是 30 秒，给到 60 秒足够覆盖慢合成。
     */
    clearArmTimer();
    armTimer = setTimeout(() => {
      armTimer = null;
      if (activeButton === button && !activeAudio) {
        report("arm-timeout", {});
        setButtonState(button, false);
        activeButton = null;
      }
    }, 60000);
  }

  function patch(button) {
    const title = button.getAttribute("title") || button.getAttribute("aria-label") || "";
    const speaking = button.getAttribute("data-voice-reader-speaking") === "1";
    if (!TITLES.has(title.trim()) && !speaking) return;

    // React 重渲染可能把图标换回宿主的默认图标，这里每次都按当前状态校正。
    const wantStop = speaking;
    const already = button.getAttribute(MARK) === "1";
    if (already) {
      const icon = button.querySelector("svg");
      const isStop = icon?.querySelector("rect") != null;
      if (!icon || isStop === wantStop) return;
    }

    const host = button.querySelector("svg")?.parentElement ?? button;
    const holder = document.createElement("span");
    holder.innerHTML = wantStop ? STOP_ICON : SPEAKER;
    const icon = holder.firstElementChild;
    if (!icon) return;
    icon.setAttribute("width", "16");
    icon.setAttribute("height", "16");

    const existing = button.querySelector("svg");
    if (existing) existing.replaceWith(icon);
    else host.appendChild(icon);

    button.setAttribute(MARK, "1");
  }

  function scan(root, options = {}) {
    if (!(root instanceof Element) && root !== document) return;
    const scope = root instanceof Element ? root : document;
    maybeArmAutoRead(scope, options.bulk === true);
    if (scope.matches?.("[data-voice-reader-speaking='1']")) patch(scope);
    if (scope.matches?.("button[title]")) patch(scope);
    for (const button of scope.querySelectorAll?.("[data-voice-reader-speaking='1']") ?? []) patch(button);
    for (const button of scope.querySelectorAll?.("button[title]") ?? []) patch(button);
  }

  function start() {
    markExistingReadButtons();
    invalidateSessionPath();
    lastSessionPath = currentSessionPath();
    ensureAutoButton();
    loadAutoSpeak();
    startSyncBridge();
    installSendArm();
    scan(document);
    const observer = new MutationObserver((records) => {
      const sessionChanged = syncSession();
      ensureAutoButton();
      for (const record of records) {
        if (record.type === "attributes") {
          /*
           * style / data-active 这类切换会高频触发，不能每次都当成图标要修。
           * 只有 title 变化（宿主重渲染按钮）或目标本身在朗读按钮里才需要 patch。
           */
          const target = record.target;
          if (!(target instanceof Element)) continue;
          if (record.attributeName === "title") patch(target.closest("button[title]") || target);
          else {
            const button = target.closest("button[title]");
            if (button) patch(button);
          }
          continue;
        }
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            scan(node, {
              bulk: sessionChanged || record.addedNodes.length > 2,
            });
          }
        }
      }
      /* 新回复正文是原地改文本，childList 会漏；每批 DOM 变化后都查一次。 */
      considerAutoRead();
    });
    observer.observe(document.body ?? document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      /*
       * 会话切换的三种真实写法：
       *   - 池化面板翻 data-active（data-session-path 不变，也不换节点）；
       *   - 面板内联 style.visibility 切换；
       *   - 原地改 .chat-area / 面板的 data-session-path。
       * 少监听任何一种都会漏掉切会话，朗读就停不下来。
       */
      attributeFilter: ["title", "data-session-path", "data-active", "style", "aria-hidden", "inert"],
    });
    /*
     * 轮询兜底：切会话若只改了 CSS 类或某个未监听的属性，MutationObserver
     * 不会回调。这里 600ms 查一次路径，代价是两次 getAttribute。
     */
    setInterval(() => {
      syncSession();
    }, 600);
    window.addEventListener("focus", () => {
      loadAutoSpeak();
      syncSession();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }

  // 启动即上报版本：没有这条记录，就说明页面跑的还是旧脚本。
  report("script-loaded", { build: BUILD });
})();






