/* 由 scripts/build-patch.mjs 生成；请改 installer/src/voice-mic-app.js，不要手改本文件。 */
/**
 * Hana 智能补丁运行时（浏览器侧）。
 *
 * 这一层只解决「宿主界面里的按钮补丁」这一件事：
 *   - 找到输入框所在的 composer / toolbar；
 *   - 给宿主自带的语音、发送、停止按钮做角色标记；
 *   - 按设置决定显示自己的按钮，还是隐藏宿主话筒；
 *   - React 重渲染后自动补挂，出错不影响宿主；
 *   - 把「双话筒、按钮丢了、设置过期」写进 status()，不再静默失效。
 *
 * 不负责录音、转写、网络请求，这些仍然留在各 App 自己的脚本里。
 *
 * 浏览器里用 <script src="./smart-patch.js"></script> 加载后会得到
 * window.HanaSmartPatch；Node 测试直接 import 本文件也会挂到 globalThis。
 */
(function (root, factory) {
  "use strict";
  if (root.HanaSmartPatch && root.HanaSmartPatch.version >= 1) return;
  const api = factory(root);
  root.HanaSmartPatch = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const VERSION = 1;
  const DEFAULT_INTERVAL_MS = 2000;
  const DEFAULT_EDITOR_SELECTORS = [
    "[contenteditable='true']",
    "[role='textbox']",
    "textarea",
  ];
  const DEFAULT_VOICE_LABEL =
    /录音|语音输入|语音转文字|record|voice|dictation|microphone/i;
  const DEFAULT_SEND_LABEL = /发送|send/i;
  const DEFAULT_STOP_LABEL = /停止|stop|cancel|取消|结束/i;
  const DEFAULT_LABELS = {
    idle: "语音输入",
    starting: "正在启动",
    recording: "停止录音",
    transcribing: "正在识别",
  };

  const BUTTON_ATTR = "data-hana-smart-button";
  const NATIVE_ATTR = "data-hana-smart-native";
  const NATIVE_ROLE_ATTR = "data-hana-smart-native-role";

  const registry =
    root.__hanaSmartPatch ||
    (root.__hanaSmartPatch = {
      version: VERSION,
      instances: Object.create(null),
    });

  function asString(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function attr(element, name) {
    try {
      return element && typeof element.getAttribute === "function"
        ? element.getAttribute(name) || ""
        : "";
    } catch {
      return "";
    }
  }

  function hasAttr(element, name) {
    try {
      return Boolean(
        element && typeof element.hasAttribute === "function"
          ? element.hasAttribute(name)
          : false,
      );
    } catch {
      return false;
    }
  }

  function matches(element, selector) {
    try {
      return Boolean(
        element && typeof element.matches === "function"
          ? element.matches(selector)
          : false,
      );
    } catch {
      return false;
    }
  }

  function buttonLabel(button) {
    return [
      attr(button, "aria-label"),
      attr(button, "title"),
      asString(button && button.textContent),
    ]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isVisible(element) {
    if (!element) return false;
    if (element.isConnected === false) return false;
    try {
      const rect =
        typeof element.getBoundingClientRect === "function"
          ? element.getBoundingClientRect()
          : null;
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    } catch {
      return false;
    }
    return true;
  }

  function displayOf(element, getStyle) {
    if (!element) return "none";
    try {
      const style = typeof getStyle === "function" ? getStyle(element) : null;
      return style && style.display ? String(style.display) : "";
    } catch {
      return "";
    }
  }

  /**
   * 把宿主按钮分成 self / voice / send / stop / other。
   *
   * 顺序很重要：
   *   - data-mode=recording 是「正在录音、可以停止」，必须归到 stop；
   *   - “停止录音”同时命中“录音”和“停止”时，先判 stop，避免被当成话筒藏掉；
   *   - 只有 voice 角色允许在 split 模式下隐藏。
   */
  function classifyHostButton(button, options = {}) {
    if (!button) return "other";
    if (options.excludeAttribute && hasAttr(button, options.excludeAttribute)) {
      return "self";
    }
    if (options.ignoreAttribute && hasAttr(button, options.ignoreAttribute)) {
      return "other";
    }
    const mode = asString(attr(button, "data-mode")).toLowerCase();
    if (mode === "send") return "send";
    if (mode === "stop" || mode === "recording") return "stop";
    const label = buttonLabel(button);
    if ((options.sendLabelRe || DEFAULT_SEND_LABEL).test(label)) return "send";
    if ((options.stopLabelRe || DEFAULT_STOP_LABEL).test(label)) return "stop";
    if (mode === "voice") return "voice";
    if ((options.voiceLabelRe || DEFAULT_VOICE_LABEL).test(label)) return "voice";
    for (const selector of options.voiceSelectors || []) {
      if (matches(button, selector)) return "voice";
    }
    return "other";
  }

  function findEditor(doc, options = {}) {
    const selectors = options.editorSelectors || DEFAULT_EDITOR_SELECTORS;
    const candidates = [];
    for (const selector of selectors) {
      let found = [];
      try {
        found = [...doc.querySelectorAll(selector)];
      } catch {
        found = [];
      }
      candidates.push(...found);
    }
    const unique = [...new Set(candidates)].filter(isVisible);
    if (!unique.length) return null;
    return unique.sort((left, right) => {
      const a = left.getBoundingClientRect().top || 0;
      const b = right.getBoundingClientRect().top || 0;
      return b - a;
    })[0];
  }

  function findComposer(doc, editor, options = {}) {
    if (!editor) return doc.querySelector("[data-composer]") || null;
    let tagged = null;
    try {
      tagged = editor.closest("[data-composer]");
    } catch {
      tagged = null;
    }
    if (tagged) return tagged;
    const maxDepth = options.maxDepth || 8;
    let node = editor.parentElement || null;
    for (let depth = 0; node && depth < maxDepth; depth += 1) {
      const buttons = [...node.querySelectorAll("button")];
      if (buttons.some((button) => classifyHostButton(button, options) !== "other")) {
        return node;
      }
      node = node.parentElement;
    }
    return doc.querySelector("[data-composer]") || editor.parentElement || null;
  }

  function pickAnchor(buttons, editor, options) {
    if (!buttons.length) return null;
    const order = { send: 0, stop: 1, voice: 2 };
    const top = editor ? editor.getBoundingClientRect().top || 0 : 0;
    return [...buttons]
      .map((button) => ({
        button,
        role: classifyHostButton(button, options),
      }))
      .filter((item) => item.role !== "other" && item.role !== "self")
      .sort((left, right) => {
        const byRole = (order[left.role] ?? 9) - (order[right.role] ?? 9);
        if (byRole) return byRole;
        const leftTop = left.button.getBoundingClientRect().top || 0;
        const rightTop = right.button.getBoundingClientRect().top || 0;
        return Math.abs(leftTop - top) - Math.abs(rightTop - top);
      })[0]?.button || null;
  }

  function findToolbar(composer, editor, options) {
    if (!composer) return null;
    const buttons = [...composer.querySelectorAll("button")];
    const anchor = pickAnchor(buttons, editor, options);
    return anchor ? anchor.parentElement : composer;
  }

  function markNativeButtons(doc, composer, options) {
    const marked = [];
    const seen = new Set();
    if (composer) {
      for (const button of composer.querySelectorAll("button")) {
        const role = classifyHostButton(button, options);
        if (role === "self" || role === "other") continue;
        seen.add(button);
        if (attr(button, options.nativeAttribute) !== options.id) {
          button.setAttribute(options.nativeAttribute, options.id);
        }
        if (attr(button, options.nativeRoleAttribute) !== role) {
          button.setAttribute(options.nativeRoleAttribute, role);
        }
        marked.push({ button, role });
      }
    }
    for (const button of doc.querySelectorAll(
      `[${options.nativeAttribute}="${options.id}"]`,
    )) {
      if (seen.has(button)) continue;
      button.removeAttribute(options.nativeAttribute);
      button.removeAttribute(options.nativeRoleAttribute);
    }
    return marked;
  }

  function ensureStyle(doc, id, extraCss) {
    const styleId = `hana-smart-patch-style-${id}`;
    let style = doc.getElementById(styleId);
    if (!style) {
      style = doc.createElement("style");
      style.id = styleId;
      (doc.head || doc.documentElement).appendChild(style);
    }
    const css = buildCss(id, extraCss);
    if (style.textContent !== css) style.textContent = css;
    return style;
  }

  function buildCss(id, extraCss) {
    const button = `[${BUTTON_ATTR}="${id}"]`;
    return `
      ${button} {
        display: inline-flex; align-items: center; justify-content: center; gap: 2px;
        min-width: 32px; height: 32px; padding: 0 6px; margin-right: 2px;
        border: 0; border-radius: 8px; background: transparent;
        color: var(--text-muted, inherit); cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      ${button}:hover {
        background: var(--overlay-subtle, rgba(0,0,0,.06));
        color: var(--text, inherit);
      }
      ${button} svg { width: 16px; height: 16px; }
      ${button}[data-state="recording"] { color: var(--danger, #d14343); }
      ${button}[data-state="starting"],
      ${button}[data-state="transcribing"] { opacity: .6; }
      ${button} [data-hana-smart-timer] {
        font-size: 10px; font-variant-numeric: tabular-nums;
      }
      html[data-hana-smart-${id}-button-visible="false"] ${button},
      html[data-hana-smart-${id}-native-hidden="true"] [${NATIVE_ATTR}="${id}"][${NATIVE_ROLE_ATTR}="voice"] {
        display: none !important;
      }
      ${extraCss || ""}
    `;
  }

  function resolve(value, key) {
    if (typeof value === "function") return value(key);
    if (value && typeof value === "object") return value[key];
    return value;
  }

  function createSettingsSync(options) {
    const intervalMs = options.intervalMs || DEFAULT_INTERVAL_MS;
    const normalize = options.normalize || ((raw) => raw);
    const keyOf = options.keyOf || ((value) => JSON.stringify(value));
    const initial = options.initialValue === undefined ? {} : options.initialValue;
    let current = initial;
    let key = keyOf(initial);
    let inFlight = null;
    let lastAt = 0;
    let lastError = null;
    let disposed = false;

    async function refresh() {
      if (disposed) return current;
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const raw = await options.load();
          if (disposed) return current;
          const next = normalize(raw, current);
          const nextKey = keyOf(next);
          lastAt = Date.now();
          lastError = null;
          if (nextKey !== key) {
            key = nextKey;
            current = next;
            options.apply(next, raw);
          }
          if (typeof options.onSuccess === "function") {
            options.onSuccess(next, raw);
          }
          return next;
        } catch (error) {
          lastError = error;
          if (typeof options.onError === "function") options.onError(error);
          return current;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    }

    return {
      refresh,
      intervalMs,
      get current() {
        return current;
      },
      get lastAt() {
        return lastAt;
      },
      get lastError() {
        return lastError;
      },
      dispose() {
        disposed = true;
      },
    };
  }

  function createSmartPatch(options = {}) {
    const id = asString(options.id).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw new Error("smart-patch id 只能包含小写字母、数字和连字符");
    }
    if (registry.instances[id]) return registry.instances[id];

    const doc = options.document || root.document;
    if (!doc) throw new Error("smart-patch 需要 document");
    const win = options.window || doc.defaultView || root;
    const raf =
      options.requestAnimationFrame ||
      (win.requestAnimationFrame && win.requestAnimationFrame.bind(win)) ||
      ((callback) => setTimeout(callback, 16));
    const Observer = options.MutationObserver || win.MutationObserver;
    const setTimer =
      options.setInterval === null
        ? null
        : options.setInterval ||
          (win.setInterval && win.setInterval.bind(win)) ||
          null;
    const clearTimer =
      options.clearInterval === null
        ? null
        : options.clearInterval ||
          (win.clearInterval && win.clearInterval.bind(win)) ||
          null;
    const intervalMs =
      options.intervalMs || options.settings?.intervalMs || DEFAULT_INTERVAL_MS;
    const getStyle =
      options.getComputedStyle ||
      ((element) => {
        try {
          return win.getComputedStyle
            ? win.getComputedStyle(element)
            : { display: element.style?.display || "" };
        } catch {
          return { display: "" };
        }
      });
    const consoleObject = win.console || (typeof console !== "undefined" ? console : null);

    const buttonAttr = BUTTON_ATTR;
    const nativeAttr = NATIVE_ATTR;
    const nativeRoleAttr = NATIVE_ROLE_ATTR;
    const buttonVisibleAttr = `data-hana-smart-${id}-button-visible`;
    const nativeHiddenAttr = `data-hana-smart-${id}-native-hidden`;

    const state = {
      settings: options.settings?.initialValue ?? {},
      buttonState: options.button?.initialState || "idle",
      button: null,
      editor: null,
      composer: null,
      scheduled: false,
      started: false,
      startedAt: 0,
      timer: null,
      observer: null,
      lastWarningKey: "",
      lastError: null,
      onFocus: null,
      onVisibility: null,
    };

    const nativeOptions = () => ({
      ...(options.native || {}),
      excludeAttribute: buttonAttr,
    });

    const settingsSync = options.settings?.load
      ? createSettingsSync({
          load: options.settings.load,
          normalize: options.settings.normalize,
          keyOf: options.settings.keyOf,
          initialValue: options.settings.initialValue ?? {},
          intervalMs: options.settings.intervalMs || intervalMs,
          onSuccess: () => {
            schedule();
            publishStatus();
          },
          onError: (error) => {
            if (typeof options.settings.onError === "function") {
              options.settings.onError(error);
            }
            schedule();
            publishStatus();
          },
          apply: (next, raw) => applySettings(next, raw, { fromSync: true }),
        })
      : null;

    function buttonVisible(settings) {
      if (!options.button?.visible) return true;
      try {
        return options.button.visible(settings) !== false;
      } catch (error) {
        state.lastError = error;
        return true;
      }
    }

    function nativeHidden(settings) {
      /*
       * 误配置保护：自己的按钮已经隐藏时，绝不再隐藏宿主按钮。
       * 否则两个条件同时为 true，会得到一个「一个话筒都没有」的输入框。
       */
      if (!buttonVisible(settings)) return false;
      if (!options.native?.hideWhen) return false;
      try {
        return options.native.hideWhen(settings) === true;
      } catch (error) {
        state.lastError = error;
        return false;
      }
    }

    function setHtmlAttribute(name, value) {
      const element = doc.documentElement;
      if (!element) return;
      if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    }

    function applySettings(next, raw, meta = {}) {
      const previous = state.settings;
      state.settings = next && typeof next === "object" ? next : {};
      setHtmlAttribute(buttonVisibleAttr, String(buttonVisible(state.settings)));
      setHtmlAttribute(nativeHiddenAttr, String(nativeHidden(state.settings)));
      if (typeof options.onSettings === "function") {
        try {
          options.onSettings(state.settings, raw, previous, meta);
        } catch (error) {
          state.lastError = error;
        }
      }
      schedule();
      publishStatus();
      return api;
    }

    function createButton() {
      const button = doc.createElement("button");
      button.setAttribute("type", "button");
      button.setAttribute(buttonAttr, id);
      if (typeof button.addEventListener === "function") {
        button.addEventListener("click", (event) => {
          try {
            if (event && event.preventDefault) event.preventDefault();
            if (event && event.stopPropagation) event.stopPropagation();
          } catch {
            /* ignore */
          }
          if (typeof options.button?.onClick === "function") {
            try {
              options.button.onClick(button, event, api);
            } catch (error) {
              state.lastError = error;
              if (consoleObject?.warn) {
                consoleObject.warn(`[smart-patch:${id}] onClick failed`, error);
              }
            }
          }
        });
      }
      return button;
    }

    function renderButton(button, nextState) {
      if (!button) return;
      try {
        /*
         * innerHTML 只在状态真正变化时重写。业务脚本会在同一个
         * recording 状态里持续更新计时文字，如果每次 ensure() 都重写，
         * 计时会被 2 秒兜底刷新反复打回 0:00。
         */
        const stateChanged = attr(button, "data-state") !== nextState;
        if (stateChanged) {
          button.setAttribute("data-state", nextState);
        }
        const label =
          resolve(options.button?.label, nextState) ??
          resolve(options.button?.labels, nextState) ??
          DEFAULT_LABELS[nextState] ??
          nextState;
        if (label) {
          if (attr(button, "aria-label") !== String(label)) {
            button.setAttribute("aria-label", String(label));
          }
          if (attr(button, "title") !== String(label)) {
            button.setAttribute("title", String(label));
          }
        }
        const disabledValue = resolve(options.button?.disabled, nextState);
        const disabled = Boolean(disabledValue);
        if (button.disabled !== disabled) button.disabled = disabled;
        const html =
          resolve(options.button?.html, nextState) ??
          resolve(options.button?.icons, nextState);
        if (
          html !== undefined &&
          html !== null &&
          (stateChanged || !button.innerHTML)
        ) {
          button.innerHTML = html;
        }
        if (typeof options.button?.render === "function") {
          options.button.render(button, nextState, api);
        }
      } catch (error) {
        state.lastError = error;
        if (consoleObject?.warn) {
          consoleObject.warn(`[smart-patch:${id}] render failed`, error);
        }
      }
    }

    function removeButton() {
      for (const button of doc.querySelectorAll(`[${buttonAttr}="${id}"]`)) {
        if (typeof button.remove === "function") button.remove();
      }
      state.button = null;
    }

    function ensure() {
      try {
        const editor = findEditor(doc, options);
        const composer = findComposer(doc, editor, nativeOptions());
        state.editor = editor;
        state.composer = composer;
        markNativeButtons(doc, composer, {
          id,
          nativeAttribute: nativeAttr,
          nativeRoleAttribute: nativeRoleAttr,
          ...nativeOptions(),
        });

        if (!buttonVisible(state.settings)) {
          removeButton();
          return publishStatus();
        }
        if (!composer) {
          removeButton();
          return publishStatus();
        }

        const toolbar = findToolbar(composer, editor, nativeOptions());
        if (!toolbar) {
          removeButton();
          return publishStatus();
        }

        let button = doc.querySelector(`[${buttonAttr}="${id}"]`);
        if (button && button.parentElement !== toolbar) {
          button.remove();
          button = null;
        }
        if (!button) {
          button = createButton();
          const anchor = pickAnchor(
            [...toolbar.querySelectorAll("button")],
            editor,
            nativeOptions(),
          );
          if (anchor && anchor !== button && typeof toolbar.insertBefore === "function") {
            toolbar.insertBefore(button, anchor);
          } else if (typeof toolbar.appendChild === "function") {
            toolbar.appendChild(button);
          }
        }
        state.button = button;
        renderButton(button, state.buttonState);
        return publishStatus();
      } catch (error) {
        state.lastError = error;
        if (consoleObject?.warn) {
          consoleObject.warn(`[smart-patch:${id}] ensure failed`, error);
        }
        return collectStatus();
      }
    }

    function schedule() {
      if (state.scheduled) return;
      state.scheduled = true;
      raf(() => {
        state.scheduled = false;
        ensure();
      });
    }

    function collectStatus() {
      const button = doc.querySelector(`[${buttonAttr}="${id}"]`);
      const natives = [...doc.querySelectorAll(`[${nativeAttr}="${id}"]`)].map(
        (element) => ({
          role: attr(element, nativeRoleAttr),
          label: buttonLabel(element),
          display: displayOf(element, getStyle),
        }),
      );
      const ourDisplay = button ? displayOf(button, getStyle) : "none";
      const visibleVoice =
        (ourDisplay !== "none" ? 1 : 0) +
        natives.filter(
          (item) => item.role === "voice" && item.display !== "none",
        ).length;
      const hasComposer = Boolean(state.composer);
      const gracePassed = Date.now() - state.startedAt > 3000;
      const warnings = [];
      if (hasComposer && visibleVoice > 1) warnings.push("duplicate-voice");
      if (
        hasComposer &&
        buttonVisible(state.settings) &&
        (!button || button.isConnected === false)
      ) {
        warnings.push("button-missing");
      }
      if (hasComposer && gracePassed && visibleVoice === 0) {
        warnings.push("no-voice-button");
      }
      if (settingsSync?.lastError) warnings.push("settings-error");
      if (
        settingsSync &&
        gracePassed &&
        (!settingsSync.lastAt ||
          Date.now() - settingsSync.lastAt >
            (settingsSync.intervalMs || intervalMs) * 4)
      ) {
        warnings.push("settings-stale");
      }
      return {
        id,
        version: VERSION,
        settings: state.settings,
        buttonVisible: buttonVisible(state.settings),
        nativeHidden: nativeHidden(state.settings),
        editor: Boolean(state.editor),
        composer: hasComposer,
        mounted: Boolean(button && button.isConnected !== false),
        button: button
          ? {
              state: state.buttonState,
              label: buttonLabel(button),
              display: ourDisplay,
            }
          : null,
        native: natives,
        visibleVoiceButtons: visibleVoice,
        warnings,
        healthy: warnings.length === 0,
        lastError: state.lastError
          ? asString(state.lastError.message || state.lastError)
          : null,
      };
    }

    function publishStatus() {
      const status = collectStatus();
      const key = status.warnings.join(",");
      if (key !== state.lastWarningKey) {
        state.lastWarningKey = key;
        if (status.warnings.length) {
          if (consoleObject?.warn) {
            consoleObject.warn(`[smart-patch:${id}]`, status.warnings, status);
          }
        } else if (consoleObject?.info) {
          consoleObject.info(`[smart-patch:${id}] healthy`, status);
        }
      }
      return status;
    }

    const api = {
      id,
      version: VERSION,
      start() {
        if (state.started) return api;
        state.started = true;
        state.startedAt = Date.now();
        ensureStyle(doc, id, options.style?.extraCss || "");
        applySettings(state.settings);
        if (settingsSync) void settingsSync.refresh();
        if (doc.readyState === "loading" && doc.addEventListener) {
          doc.addEventListener("DOMContentLoaded", () => ensure(), {
            once: true,
          });
        } else {
          ensure();
        }
        if (Observer && doc.body) {
          state.observer = new Observer(() => schedule());
          state.observer.observe(doc.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [
              "data-mode",
              "aria-label",
              "title",
              "data-composer",
            ],
          });
        }
        state.onFocus = () => {
          if (settingsSync) void settingsSync.refresh();
          schedule();
        };
        state.onVisibility = () => {
          if (doc.visibilityState === "visible") {
            if (settingsSync) void settingsSync.refresh();
            schedule();
          }
        };
        if (win.addEventListener) win.addEventListener("focus", state.onFocus);
        if (doc.addEventListener) {
          doc.addEventListener("visibilitychange", state.onVisibility);
        }
        if (setTimer) {
          state.timer = setTimer(() => {
            if (settingsSync) void settingsSync.refresh();
            schedule();
          }, intervalMs);
        }
        return api;
      },
      stop() {
        if (state.observer) state.observer.disconnect();
        if (state.timer && clearTimer) clearTimer(state.timer);
        if (win.removeEventListener) {
          win.removeEventListener("focus", state.onFocus);
        }
        if (doc.removeEventListener) {
          doc.removeEventListener("visibilitychange", state.onVisibility);
        }
        removeButton();
        for (const button of doc.querySelectorAll(`[${nativeAttr}="${id}"]`)) {
          button.removeAttribute(nativeAttr);
          button.removeAttribute(nativeRoleAttr);
        }
        doc.documentElement?.removeAttribute(buttonVisibleAttr);
        doc.documentElement?.removeAttribute(nativeHiddenAttr);
        const style = doc.getElementById(`hana-smart-patch-style-${id}`);
        if (style && typeof style.remove === "function") style.remove();
        if (settingsSync) settingsSync.dispose();
        delete registry.instances[id];
        state.started = false;
        return api;
      },
      ensure() {
        return ensure();
      },
      schedule,
      setState(nextState) {
        state.buttonState = nextState;
        if (state.button) renderButton(state.button, nextState);
        else schedule();
        return api;
      },
      setSettings(next, raw) {
        return applySettings(next, raw, { manual: true });
      },
      refreshSettings() {
        return settingsSync ? settingsSync.refresh() : Promise.resolve(state.settings);
      },
      status() {
        return collectStatus();
      },
      findEditor() {
        return findEditor(doc, options);
      },
      findComposer() {
        return findComposer(doc, findEditor(doc, options), nativeOptions());
      },
      get button() {
        return state.button;
      },
      get settings() {
        return state.settings;
      },
    };

    registry.instances[id] = api;
    return api;
  }

  return {
    version: VERSION,
    createSmartPatch,
    classifyHostButton,
    buttonLabel,
    isVisible,
    findEditor,
    findComposer,
    findToolbar,
  };
});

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
