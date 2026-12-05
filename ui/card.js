import { hana } from "./assets/sdk.js";

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const PROTOCOL_TAGS = {
    "openai-whisper": "Whisper",
    "openai-gpt4o": "GPT-4o",
    "openai-realtime": "Realtime",
    deepseek: "DeepSeek",
    groq: "Groq",
    mistral: "Mistral",
    elevenlabs: "ElevenLabs",
    dashscope: "DashScope",
    "qwen-audio": "Qwen Audio",
    volcengine: "火山引擎",
    mimo: "MiMo",
    step: "Step",
    "doubao-ime": "豆包",
    system: "系统",
    "local-sherpa": "本地",
  };

  const PROTOCOL_GROUPS = [
    {
      label: "设备端",
      ids: ["system", "local-sherpa"],
    },
    {
      label: "云端",
      ids: [
        "openai-whisper",
        "openai-gpt4o",
        "openai-realtime",
        "deepseek",
        "groq",
        "mistral",
        "elevenlabs",
        "dashscope",
        "qwen-audio",
        "volcengine",
        "mimo",
        "step",
      ],
    },
    {
      label: "现成服务",
      ids: ["doubao-ime"],
    },
  ];

  const DEFAULT_RESOURCE_ID = "volc-seedasr.sauc.duration";
  const MODEL_POLL_MS = 800;
  const DOWNLOAD_PHASES = new Set(["downloading", "extracting"]);

  const state = {
    settings: null,
    settingsSnapshot: "",
    settingsSaving: false,
    config: { enabled: false, activeProfileId: "", profiles: [] },
    configLoaded: false,
    presets: [],
    presetById: new Map(),
    localModels: [],
    modelsLoaded: false,
    runtimeInstalled: false,
    runtimeVersion: "",
    asrBusy: false,
    gatewayActivated: false,
    form: null,
    deleteArmedId: "",
    deleteTimer: null,
    modelDeleteArmedId: "",
    modelDeleteTimer: null,
    modelPollTimer: null,
    modelPollBusy: false,
    logsOpen: false,
    logsLoaded: false,
    status: null,
    patch: null,
    busy: new Set(),
  };

  /* ── 传输 ── */

  async function apiFetch(path, init = {}) {
    const options = {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
    };
    if (typeof hana?.api?.fetch === "function") return hana.api.fetch(path, options);
    return fetch(path, { credentials: "same-origin", ...options });
  }

  async function api(path, init = {}) {
    let response;
    try {
      response = await apiFetch(path, init);
    } catch (error) {
      throw new Error(error?.message || "无法连接到 App 服务");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
      throw new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  const post = (path, body) =>
    api(path, { method: "POST", body: JSON.stringify(body ?? {}) });

  /* ── 小工具 ── */

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = text;
    return element;
  }

  function setText(id, text) {
    const element = $(id);
    if (element) element.textContent = text;
  }

  function setBadge(element, text, tone = "") {
    if (!element) return;
    element.textContent = text;
    element.classList.remove("ok", "bad", "warn");
    if (tone) element.classList.add(tone);
  }

  function setHint(id, text, tone = "") {
    const element = $(id);
    if (!element) return;
    element.textContent = text;
    element.classList.remove("ok", "bad");
    if (tone) element.classList.add(tone);
  }

  function setInline(id, text, tone = "bad") {
    const element = $(id);
    if (!element) return;
    element.hidden = !text;
    element.textContent = text || "";
    element.classList.remove("ok", "bad");
    if (text && tone) element.classList.add(tone);
  }

  function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.label) button.dataset.label = button.textContent;
      button.textContent = label;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    } else {
      if (button.dataset.label) button.textContent = button.dataset.label;
      delete button.dataset.label;
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  function formatBytes(value) {
    const bytes = Number(value) || 0;
    if (!bytes) return "—";
    const mb = bytes / 1_000_000;
    if (mb >= 1000) return `${(mb / 1000).toFixed(2)} GB`;
    return `${Math.round(mb)} MB`;
  }

  function progressPercent(download, fallbackTotal = 0) {
    if (!download) return 0;
    const total = Number(download.total) || Number(fallbackTotal) || 0;
    const received = Number(download.received) || 0;
    if (!total) return download.phase === "extracting" ? 100 : 0;
    return Math.max(0, Math.min(100, Math.round((received / total) * 100)));
  }

  const pick = (name) =>
    document.querySelector(`input[name="${name}"]:checked`)?.value || "";

  function check(name, value) {
    const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (input) input.checked = true;
  }

  /* ── 输入设置 ── */

  function readSettingsForm() {
    return {
      streaming: $("streaming").checked,
      buttonMode: pick("buttonMode") || "split",
      insertMode: pick("insertMode") || "cursor",
      language: pick("language") || "auto",
    };
  }

  function settingsToForm(settings) {
    return {
      streaming: settings?.streaming !== false,
      buttonMode: settings?.buttonMode === "native" ? "native" : "split",
      insertMode: settings?.insertMode === "append" ? "append" : "cursor",
      language: ["zh", "en"].includes(settings?.language) ? settings.language : "auto",
    };
  }

  function settingsDirty() {
    return Boolean(state.settings) &&
      JSON.stringify(readSettingsForm()) !== state.settingsSnapshot;
  }

  function syncModeState() {
    const native = pick("buttonMode") === "native";
    $("appSettingsGroup").hidden = native;
    $("nativeSettingsNote").hidden = !native;
    $("buttonModeHint").textContent = native
      ? "Hana 原生按钮跟随宿主当前语音识别模型；是否流式取决于宿主设置。"
      : "使用本应用的识别方案，豆包免费流式；边说边写进输入框，不自动发送。";
  }

  function syncSettingsDirty() {
    const dirty = settingsDirty();
    $("applyBtn").disabled = !dirty || state.settingsSaving;
    $("revertBtn").disabled = !dirty || state.settingsSaving;
    if (!state.settingsSaving) {
      setBadge($("saveBadge"), dirty ? "有未应用的改动" : "已同步", dirty ? "warn" : "");
      if (!dirty) setHint("applyHint", "");
    }
  }

  function fillSettings(settings) {
    state.settings = settings;
    const form = settingsToForm(settings);
    $("streaming").checked = form.streaming;
    check("buttonMode", form.buttonMode);
    check("insertMode", form.insertMode);
    check("language", form.language);
    state.settingsSnapshot = JSON.stringify(form);
    syncModeState();
    syncSettingsDirty();
    renderService();
    renderSummary();
  }

  async function loadSettings() {
    const settings = await api("/settings");
    if (settingsDirty()) {
      state.settings = settings;
      state.settingsSnapshot = JSON.stringify(settingsToForm(settings));
      syncModeState();
      syncSettingsDirty();
      return;
    }
    fillSettings(settings);
  }

  async function applySettings() {
    if (state.settingsSaving || !settingsDirty()) return;
    state.settingsSaving = true;
    $("applyBtn").disabled = true;
    $("revertBtn").disabled = true;
    setBusy($("applyBtn"), true, "保存中…");
    setBadge($("saveBadge"), "保存中…");
    try {
      const result = await post("/settings", readSettingsForm());
      state.settings = { ...(state.settings || {}), ...readSettingsForm() };
      state.settingsSnapshot = JSON.stringify(readSettingsForm());
      const changed = Array.isArray(result?.changed) ? result.changed.join("、") : "";
      setBadge($("saveBadge"), "已生效", "ok");
      setHint("applyHint", changed ? `已应用：${changed}` : "设置已应用。", "ok");
      window.setTimeout(() => {
        if (!settingsDirty()) setBadge($("saveBadge"), "已同步");
      }, 2200);
    } catch (error) {
      setBadge($("saveBadge"), "保存失败", "bad");
      setHint("applyHint", error.message, "bad");
    } finally {
      state.settingsSaving = false;
      setBusy($("applyBtn"), false);
      syncSettingsDirty();
    }
  }

  function revertSettings() {
    if (!state.settings) return;
    fillSettings(settingsToForm(state.settings));
    setHint("applyHint", "已恢复为当前生效的设置。");
  }

  /* ── 状态摘要 ── */

  const activeProfile = () => {
    const profiles = state.config.profiles || [];
    return profiles.find((item) => item.id === state.config.activeProfileId) ||
      profiles.find((item) => item.enabled) ||
      null;
  };

  const serviceRunning = () =>
    state.status?.service?.running === true || state.settings?.service?.running === true;

  const serviceKnown = () =>
    Boolean(state.status?.service || state.settings?.service);

  const servicePort = () =>
    state.status?.service?.port || state.settings?.service?.port || "";

  function renderSummary() {
    const profile = activeProfile();
    const probeFailed = state.status?.probe?.ok === false;
    const running = serviceRunning();
    const dot = $("statusDot");
    const name = !state.config.enabled
      ? "识别已停用"
      : profile
        ? `${profile.name}${profile.enabled ? "" : "（已停用）"}`
        : "未选择方案";

    if (probeFailed) {
      dot.dataset.tone = "bad";
      setText("summary", "状态检测出错");
    } else if (running) {
      dot.dataset.tone = "ok";
      const port = servicePort();
      setText("summary", `${name} · 运行中${port ? ` · 端口 ${port}` : ""}`);
    } else {
      dot.dataset.tone = "idle";
      setText("summary", `${name} · 服务未启动`);
    }

    setBadge(
      $("serviceBadge"),
      running ? "运行中" : probeFailed ? "检测失败" : "未启动",
      running ? "ok" : probeFailed ? "bad" : "",
    );
  }

  function renderService() {
    const service = state.status?.service || state.settings?.service || {};
    const running = service.running === true;
    const probeFailed = state.status?.probe?.ok === false;

    setText("svcState", running ? "运行中" : probeFailed ? "检测失败" : "未启动");
    setText("svcPort", service.port ? String(service.port) : "—");
    setText("svcPid", service.pid ? String(service.pid) : "—");
    $("startBtn").disabled = running || state.busy.has("service");
    $("stopBtn").disabled = !running || state.busy.has("service");

    const hint = $("serviceHint");
    if (!hint) return;
    hint.classList.remove("ok", "bad");
    const profile = activeProfile();
    if (probeFailed) {
      hint.textContent = state.status?.probe?.error || "服务状态检测失败，可以尝试重启服务。";
      hint.classList.add("bad");
    } else if (running) {
      hint.textContent = `本地服务已就绪${service.port ? `，端口 ${service.port}` : ""}。`;
    } else if (profile?.presetId === "doubao-ime") {
      hint.textContent = "当前豆包方案需要本地服务，请先启动。";
    } else {
      hint.textContent = "豆包方案需要本地服务；云端和本地模型不依赖它。";
    }
  }

  /* ── 渲染层补丁 ── */

  const PATCH_TONE = {
    installed: ["已安装", "ok"],
    stale: ["需要修复", "warn"],
    missing: ["未安装", "warn"],
    restricted: ["无法核验", "warn"],
    unavailable: ["不可用", "bad"],
  };

  function renderPatch() {
    const info = state.patch;
    const badge = $("patchBadge");
    const hint = $("patchHint");
    const apply = $("patchApplyBtn");
    if (!info) {
      if (badge) setBadge(badge, "检查中", "");
      if (hint) hint.textContent = "正在检查…";
      return;
    }
    const patched = info.patch?.patched === true;
    const stale = info.stale?.needed === true;
    const key = patched && !stale ? "installed" : patched ? "stale" : "missing";
    const [label, tone] = PATCH_TONE[key];
    if (badge) setBadge(badge, label, tone);
    if (hint) {
      hint.textContent = patched && !stale
        ? "话筒和实时转写已经就位。"
        : stale
          ? info.stale?.reason || "Hana 更新后需要重新打补丁。"
          : "补丁没打上，输入框不会出现话筒。";
    }
    if (apply) {
      apply.disabled = state.busy.has("patch");
      apply.textContent = patched && !stale ? "重新安装" : "修复";
    }
  }

  async function loadPatch() {
    try {
      state.patch = await api("/patch?fresh=1");
    } catch (error) {
      state.patch = { patch: { patched: false }, stale: { needed: true, reason: error.message } };
    }
    renderPatch();
  }

  async function repairPatch() {
    const button = $("patchApplyBtn");
    state.busy.add("patch");
    setBusy(button, true, "修复中…");
    setHint("patchHint", "正在重新打补丁，完成后重开一次 Hana 窗口生效…");
    try {
      const result = await post("/patch/repair", {});
      await loadPatch();
      setHint(
        "patchHint",
        result?.ok === false
          ? result.error || "修复失败，请查看运行日志。"
          : "补丁已更新，重开一次 Hana 窗口后生效。",
        result?.ok === false ? "bad" : "ok",
      );
    } catch (error) {
      setHint("patchHint", error.message, "bad");
    } finally {
      state.busy.delete("patch");
      setBusy(button, false);
      renderPatch();
    }
  }

  /* ── 识别方案：数据 ── */

  function normalizeConfig(config) {
    return {
      enabled: config?.enabled === true,
      activeProfileId:
        typeof config?.activeProfileId === "string" ? config.activeProfileId : "",
      profiles: Array.isArray(config?.profiles) ? config.profiles : [],
    };
  }

  const presetOf = (profile) =>
    state.presetById.get(profile?.presetId) || null;

  function protocolTag(profile) {
    return PROTOCOL_TAGS[profile?.presetId] || presetOf(profile)?.label || profile?.presetId || "未知";
  }

  function profileModelLabel(profile) {
    if (profile?.presetId === "local-sherpa") {
      const model = state.localModels.find((item) => item.id === profile.localModelId);
      return model?.name || (profile.localModelId ? profile.localModelId : "未选择本地模型");
    }
    if (profile?.presetId === "doubao-ime") return "本地流式服务";
    if (profile?.presetId === "system") return "系统自带识别";
    return profile?.model || presetOf(profile)?.model || "—";
  }

  function profileStatus(profile) {
    if (!profile.enabled) return { text: "已停用", tone: "warn" };
    if (!state.config.enabled) return { text: "等待总开关", tone: "warn" };

    const preset = presetOf(profile);
    if (preset?.category === "cloud" && !profile.hasApiKey) {
      return { text: "缺少密钥", tone: "bad" };
    }
    if (preset?.category === "local") {
      const model = state.localModels.find((item) => item.id === profile.localModelId);
      if (!profile.localModelId) return { text: "未选模型", tone: "bad" };
      if (DOWNLOAD_PHASES.has(model?.download?.phase)) {
        return { text: "模型下载中", tone: "warn" };
      }
      if (!model?.installed) return { text: "模型未下载", tone: "bad" };
      if (!state.runtimeInstalled) return { text: "运行时未安装", tone: "warn" };
    }
    if (profile.presetId === "doubao-ime" && serviceKnown() && !serviceRunning()) {
      return { text: "服务未运行", tone: "bad" };
    }
    if (profile.id === state.config.activeProfileId) {
      return { text: "当前使用", tone: "ok" };
    }
    return { text: "已配置", tone: "" };
  }

  async function applyConfigResult(result) {
    if (result?.config) {
      state.config = normalizeConfig(result.config);
      state.configLoaded = true;
      renderSummary();
      renderProfiles();
      return;
    }
    await loadAsrConfig();
  }

  /**
   * 切换方案后让 Hana 的默认识别模型指向本 App 的网关。
   * 只有服务在跑、且确实切换过方案时才提示失败，避免噪音。
   */
  async function ensureHanaUsesGateway() {
    if (state.gatewayActivated) return;
    try {
      const result = await post("/asr/activate", {});
      if (result?.ok) {
        state.gatewayActivated = true;
        return;
      }
      showBanner(result?.error || "Hana 尚未切换到本扩展的识别模型");
    } catch (error) {
      showBanner(`Hana 尚未切换到本扩展的识别模型：${error.message}`);
    }
  }

  function clearAsrError() {
    setInline("asrError", "");
  }

  function showAsrError(message) {
    setInline("asrError", message, "bad");
  }

  async function loadAsrConfig() {
    try {
      const data = await api("/asr/config");
      state.config = normalizeConfig(data.config);
      state.configLoaded = true;
      state.presets = Array.isArray(data.presets) ? data.presets : [];
      state.presetById = new Map(state.presets.map((item) => [item.id, item]));
      state.localModels = Array.isArray(data.localModels) ? data.localModels : [];
      state.modelsLoaded = true;
      state.runtimeInstalled = data.runtimeInstalled === true;
      clearAsrError();
      renderAsrAll();
    } catch (error) {
      if (!state.config.profiles.length) state.configLoaded = false;
      showAsrError(`读取识别方案失败：${error.message}`);
      throw error;
    }
  }

  /* ── 识别方案：列表 ── */

  function createCheckIcon() {
    return `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m5 12.5 4.5 4.5L19 7.5" />
      </svg>
    `;
  }

  function createProfileRow(profile) {
    const isActive = profile.id === state.config.activeProfileId;
    const status = profileStatus(profile);
    const listItem = node("li", "profile-row");
    listItem.classList.toggle("is-active", isActive);
    listItem.classList.toggle("is-disabled", !profile.enabled);
    listItem.setAttribute("aria-current", isActive ? "true" : "false");

    const top = node("div", "profile-top");
    const pickButton = node("button", "profile-current");
    pickButton.type = "button";
    pickButton.title = isActive ? "当前方案" : "设为当前方案";
    pickButton.setAttribute("aria-label", isActive ? "当前方案" : `将${profile.name}设为当前方案`);
    pickButton.innerHTML = createCheckIcon();
    pickButton.disabled =
      isActive ||
      !profile.enabled ||
      state.busy.has("active") ||
      state.busy.has(`toggle:${profile.id}`);
    pickButton.addEventListener("click", () => setActiveProfile(profile.id));

    const copy = node("div", "profile-copy");
    const title = node("div", "profile-title");
    title.append(
      node("strong", "profile-name", profile.name),
      node("span", "profile-tag", protocolTag(profile)),
    );
    copy.append(title, node("p", "profile-model", profileModelLabel(profile)));

    const switchLabel = node("label", "switch compact");
    const switchInput = document.createElement("input");
    switchInput.type = "checkbox";
    switchInput.role = "switch";
    switchInput.checked = profile.enabled;
    switchInput.disabled =
      state.busy.has(`toggle:${profile.id}`) || state.busy.has("active");
    switchInput.setAttribute("aria-label", `启用${profile.name}`);
    switchInput.addEventListener("change", () => toggleProfile(profile, switchInput.checked));
    switchLabel.append(
      switchInput,
      node("span", "switch-track", ""),
    );
    switchLabel.querySelector(".switch-track").append(
      node("span", "switch-thumb", ""),
    );

    top.append(pickButton, copy, switchLabel);

    const bottom = node("div", "profile-bottom");
    const stateBadge = node(
      "span",
      `profile-state${status.tone ? ` ${status.tone}` : ""}`,
      status.text,
    );
    const actions = node("div", "profile-actions");
    const editButton = node("button", "link-button", "编辑");
    editButton.type = "button";
    editButton.addEventListener("click", () => openEditForm(profile));
    const armed = state.deleteArmedId === profile.id;
    const deleteButton = node(
      "button",
      `link-button danger${armed ? " is-armed" : ""}`,
      armed ? "确认删除" : "删除",
    );
    deleteButton.type = "button";
    deleteButton.addEventListener("click", () => requestDeleteProfile(profile));
    actions.append(editButton, deleteButton);
    bottom.append(stateBadge, actions);

    listItem.append(top, bottom);
    return listItem;
  }

  function renderProfiles() {
    const list = $("profileList");
    if (!list) return;
    list.replaceChildren();
    const profiles = state.config.profiles || [];
    for (const profile of profiles) list.append(createProfileRow(profile));

    const empty = $("profileEmpty");
    empty.hidden = profiles.length > 0;
    if (!profiles.length) {
      empty.textContent = state.configLoaded
        ? "还没有识别方案。点右上角「添加方案」开始配置。"
        : "正在读取识别方案…";
    }

    const profile = activeProfile();
    if (!state.configLoaded) {
      setBadge($("activeBadge"), "读取中");
    } else if (!state.config.enabled) {
      setBadge($("activeBadge"), "已停用", "warn");
    } else if (profile) {
      const status = profileStatus(profile);
      setBadge($("activeBadge"), profile.name, status.tone || "ok");
    } else {
      setBadge($("activeBadge"), "未选择", "warn");
    }

    if (!state.asrBusy) $("asrEnabled").checked = state.config.enabled;
    $("addProfileBtn").disabled = Boolean(state.form) || state.asrBusy;
  }

  async function setActiveProfile(profileId) {
    if (state.busy.has("active")) return;
    state.busy.add("active");
    clearAsrError();
    renderProfiles();
    try {
      const result = await post("/asr/config", { activeProfileId: profileId });
      await applyConfigResult(result);
      await ensureHanaUsesGateway();
    } catch (error) {
      showAsrError(`切换方案失败：${error.message}`);
    } finally {
      state.busy.delete("active");
      renderProfiles();
    }
  }

  async function toggleProfile(profile, enabled) {
    const key = `toggle:${profile.id}`;
    state.busy.add(key);
    clearAsrError();
    renderProfiles();
    try {
      const patch = {
        profile: { ...profile, enabled },
      };
      if (!enabled && profile.id === state.config.activeProfileId) {
        const next = (state.config.profiles || []).find(
          (item) => item.id !== profile.id && item.enabled,
        );
        patch.activeProfileId = next?.id || "";
      }
      const result = await post("/asr/config", patch);
      await applyConfigResult(result);
    } catch (error) {
      showAsrError(`保存方案开关失败：${error.message}`);
      await loadAsrConfig().catch(() => {});
    } finally {
      state.busy.delete(key);
      renderProfiles();
    }
  }

  function requestDeleteProfile(profile) {
    if (state.deleteArmedId === profile.id) {
      if (state.deleteTimer) window.clearTimeout(state.deleteTimer);
      state.deleteTimer = null;
      state.deleteArmedId = "";
      void deleteProfile(profile);
      return;
    }
    if (state.deleteTimer) window.clearTimeout(state.deleteTimer);
    state.deleteArmedId = profile.id;
    renderProfiles();
    state.deleteTimer = window.setTimeout(() => {
      state.deleteTimer = null;
      state.deleteArmedId = "";
      renderProfiles();
    }, 4000);
  }

  async function deleteProfile(profile) {
    const key = `delete:${profile.id}`;
    state.busy.add(key);
    clearAsrError();
    try {
      const remaining = (state.config.profiles || []).filter(
        (item) => item.id !== profile.id,
      );
      let activeId = state.config.activeProfileId;
      if (activeId === profile.id) {
        activeId = remaining.find((item) => item.enabled)?.id || remaining[0]?.id || "";
      }
      const result = await post("/asr/config", {
        profiles: remaining,
        activeProfileId: activeId,
      });
      await applyConfigResult(result);
    } catch (error) {
      showAsrError(`删除方案失败：${error.message}`);
    } finally {
      state.busy.delete(key);
      renderProfiles();
    }
  }

  /* ── 识别方案：表单 ── */

  function buildDraft(preset, existing = null, seed = null) {
    const same = Boolean(existing && existing.presetId === preset.id);
    const draft = {
      id: existing?.id || seed?.id || "",
      presetId: preset.id,
      name: existing?.name || seed?.name || preset.label,
      category: preset.category,
      protocolId: existing?.protocolId || seed?.protocolId || "voice-input-asr",
      baseUrl: preset.baseUrl || "",
      model: preset.model || "",
      apiKey: "",
      hasApiKey: same ? Boolean(existing.hasApiKey) : false,
      language: same ? existing.language || "auto" : "auto",
      streaming: existing?.streaming === true,
      enabled: existing?.enabled !== false,
      localModelId: "",
      websocketUrl: "",
      resourceId: "",
      sampleRate: 16000,
      segmentDurationSec: 30,
      options: {},
    };

    if (same) {
      draft.baseUrl = existing.baseUrl ?? preset.baseUrl ?? "";
      draft.model = existing.model ?? preset.model ?? "";
      draft.localModelId = existing.localModelId || "";
      draft.sampleRate =
        Number(existing.sampleRate ?? existing.options?.sampleRate) || 16000;
      draft.segmentDurationSec =
        Number(existing.segmentDurationSec ?? existing.options?.segmentDurationSec) || 30;
      draft.options = { ...(existing.options || {}) };
    }

    draft.websocketUrl = same
      ? existing.websocketUrl ||
        existing.options?.websocketUrl ||
        (preset.id === "openai-realtime" ? preset.baseUrl || "" : "")
      : preset.id === "openai-realtime"
        ? preset.baseUrl || ""
        : "";
    draft.resourceId = same
      ? existing.resourceId ||
        existing.options?.resourceId ||
        (preset.id === "volcengine" ? DEFAULT_RESOURCE_ID : "")
      : preset.id === "volcengine"
        ? DEFAULT_RESOURCE_ID
        : "";

    if (seed) {
      for (const key of ["name", "language", "localModelId", "sampleRate"]) {
        if (seed[key] !== undefined && seed[key] !== "") draft[key] = seed[key];
      }
    }

    return draft;
  }

  function openCreateForm(seed = null) {
    state.form = {
      mode: "create",
      step: "protocol",
      draft: null,
      original: null,
      test: null,
    };
    const preset = seed?.presetId ? state.presetById.get(seed.presetId) : null;
    if (preset) {
      state.form.draft = buildDraft(preset, null, seed);
      state.form.step = "fields";
    }
    clearFormErrors();
    renderForm();
    revealForm();
  }

  function openEditForm(profile) {
    const preset = presetOf(profile);
    if (!preset) {
      showAsrError("找不到这个方案对应的识别协议。");
      return;
    }
    state.form = {
      mode: "edit",
      step: "fields",
      draft: buildDraft(preset, profile),
      original: profile,
      test: null,
    };
    clearFormErrors();
    renderForm();
    revealForm();
  }

  function revealForm() {
    window.requestAnimationFrame(() => {
      const form = $("profileForm");
      if (!form || form.hidden) return;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      form.scrollIntoView({
        block: "nearest",
        behavior: reduced ? "auto" : "smooth",
      });
    });
  }

  function closeForm() {
    state.form = null;
    clearFormErrors();
    renderFormShell();
    renderProfiles();
  }

  function renderFormShell() {
    const open = Boolean(state.form);
    $("profileForm").hidden = !open;
    $("profileListView").hidden = open;
    $("addProfileBtn").disabled = open || state.asrBusy;
    if (!open) return;
    $("profileFormTitle").textContent =
      state.form.mode === "edit" ? "编辑识别方案" : "添加识别方案";
    $("profileFormStep").textContent =
      state.form.step === "protocol" ? "选择协议" : "填写参数";
    $("presetStep").hidden = state.form.step !== "protocol";
    $("fieldStep").hidden = state.form.step !== "fields";
  }

  function renderForm() {
    renderFormShell();
    if (!state.form) return;
    if (state.form.step === "protocol") {
      renderPresetGroups();
      return;
    }
    renderFields();
  }

  function renderPresetGroups() {
    const host = $("presetGroups");
    host.replaceChildren();
    setInline("presetError", "");
    if (!state.presets.length) {
      setInline("presetError", "识别协议列表未加载，请刷新后重试。", "bad");
      return;
    }

    const known = new Set(PROTOCOL_GROUPS.flatMap((group) => group.ids));
    const groups = PROTOCOL_GROUPS.map((group) => ({ ...group }));
    const extras = state.presets.filter((preset) => !known.has(preset.id));
    if (extras.length) {
      groups.push({ label: "其他", ids: extras.map((preset) => preset.id) });
    }

    const selectedId = state.form?.draft?.presetId || "";
    for (const group of groups) {
      const presets = group.ids
        .map((id) => state.presetById.get(id))
        .filter(Boolean);
      if (!presets.length) continue;

      const section = node("div", "protocol-group");
      section.append(node("span", "protocol-group-title", group.label));
      const grid = node("div", "protocol-grid");
      for (const preset of presets) {
        const tile = node("button", "protocol-tile");
        tile.type = "button";
        tile.dataset.preset = preset.id;
        tile.setAttribute("aria-pressed", preset.id === selectedId ? "true" : "false");
        tile.title = preset.hint || "";

        const title = node("span", "protocol-tile-name", preset.label);
        tile.append(title);
        if (preset.hint) {
          tile.append(node("span", "protocol-tile-hint", preset.hint));
        }
        if (preset.experimental) {
          tile.classList.add("has-flag");
          tile.append(node("span", "protocol-tile-flag", "实验"));
        }
        tile.addEventListener("click", () => choosePreset(preset.id));
        grid.append(tile);
      }
      section.append(grid);
      host.append(section);
    }
  }

  function choosePreset(presetId) {
    const preset = state.presetById.get(presetId);
    if (!preset || !state.form) return;
    if (state.form.draft?.presetId === preset.id) {
      state.form.step = "fields";
      clearFormErrors();
      renderForm();
      return;
    }
      state.form.draft = buildDraft(preset, state.form.draft || state.form.original || null);
    state.form.step = "fields";
    state.form.test = null;
    clearFormErrors();
    renderForm();
  }

  function renderFields() {
    const form = state.form;
    const draft = form?.draft;
    const preset = draft ? state.presetById.get(draft.presetId) : null;
    if (!form || !draft || !preset) {
      setInline("profileError", "识别方案数据不完整，请返回重试。", "bad");
      return;
    }

    const isCloud = preset.category === "cloud";
    const isLocal = preset.category === "local";
    const isDevice = preset.category === "device";
    const isService = preset.category === "service";
    const isRealtime = preset.id === "openai-realtime";
    const isVolcengine = preset.id === "volcengine";

    $("pickedName").textContent = preset.label;
    $("pickedHint").textContent = preset.hint || "";

    $("keyField").hidden = !isCloud;
    $("baseField").hidden = !isCloud || isRealtime || isVolcengine;
    $("wsField").hidden = !(isRealtime || isVolcengine);
    $("resourceField").hidden = !isVolcengine;
    $("modelField").hidden = !isCloud;
    $("languageField").hidden = !(isCloud || isLocal);
    $("modelLanguageGrid").hidden = !(isCloud || isLocal);
    $("localModelField").hidden = !isLocal;
    $("sampleRateField").hidden = !isLocal;
    $("noConfigNote").hidden = !(isDevice || isService);

    $("profileName").value = draft.name || "";
    $("profileApiKey").value = draft.apiKey || "";
    $("profileApiKey").placeholder = draft.hasApiKey
      ? "已保存密钥，留空表示不修改"
      : "sk-…";
    $("keyNote").textContent = draft.hasApiKey
      ? "已保存密钥，留空表示不修改"
      : "尚未保存密钥；云端方案通常必须填写";
    $("profileBaseUrl").value = draft.baseUrl || "";
    $("profileWsUrl").value =
      draft.websocketUrl || draft.options?.websocketUrl || "";
    $("profileResourceId").value =
      draft.resourceId || draft.options?.resourceId || "";
    $("profileModel").value = draft.model || preset.model || "";
    $("profileLanguage").value = ["zh", "en"].includes(draft.language)
      ? draft.language
      : "auto";
    $("profileSampleRate").value = String(
      Number(draft.sampleRate ?? draft.options?.sampleRate) || 16000,
    );

    if (isLocal) renderLocalModelSelect();
    else $("profileLocalModel").replaceChildren();

    if (isDevice || isService) {
      $("noConfigNote").textContent = noConfigText(preset);
    } else {
      $("noConfigNote").textContent = "";
    }

    $("testProfileBtn").hidden = !(form.mode === "edit" && form.original?.id);
    $("testProfileBtn").disabled =
      $("testProfileBtn").getAttribute("aria-busy") === "true";
    renderTestResult();
  }

  function renderLocalModelSelect() {
    const select = $("profileLocalModel");
    const draft = state.form?.draft;
    if (!select || !draft) return;
    select.replaceChildren();

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = state.localModels.some((model) => model.installed)
      ? "选择已下载的本地模型"
      : "还没有已下载的模型";
    select.append(placeholder);

    for (const model of state.localModels) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = `${model.name}${model.installed ? "" : "（未下载）"}`;
      option.disabled = !model.installed;
      select.append(option);
    }

    select.disabled = !state.localModels.some((model) => model.installed);
    select.value = draft.localModelId || "";
    const chosen = state.localModels.find((model) => model.id === draft.localModelId);
    if (!chosen) draft.localModelId = "";
    const note = $("localModelNote");
    if (!note) return;
    if (!state.localModels.some((model) => model.installed)) {
      note.textContent = "请先在下方「本地模型」区下载一个模型。";
    } else if (!chosen) {
      note.textContent = "选择一个已经下载到本机的模型。";
    } else if (!chosen.installed) {
      note.textContent = "这个模型还没有下载完成，请换一个或先下载。";
    } else {
      note.textContent = `已下载 · ${formatBytes(chosen.downloadBytes || chosen.bytes)}`;
    }
  }

  function noConfigText(preset) {
    if (preset.id === "doubao-ime") {
      const service = serviceRunning() ? "本地服务运行中" : "本地服务未启动";
      return `${preset.hint || "复用本地流式识别服务，无需密钥。"} ${service}。`;
    }
    if (preset.id === "system") {
      return `${preset.hint || "使用操作系统自带语音识别。"} 当前平台是否支持文件转写取决于系统能力。`;
    }
    return preset.hint || "";
  }

  function syncDraftFromForm() {
    const draft = state.form?.draft;
    if (!draft) return;
    draft.name = $("profileName").value;
    draft.baseUrl = $("profileBaseUrl").value.trim();
    draft.websocketUrl = $("profileWsUrl").value.trim();
    draft.resourceId = $("profileResourceId").value.trim();
    draft.model = $("profileModel").value.trim();
    draft.language = $("profileLanguage").value || "auto";
    draft.localModelId = $("profileLocalModel").value || "";
    draft.sampleRate = Number($("profileSampleRate").value) || 0;
    draft.apiKey = $("profileApiKey").value;
  }

  function clearFormErrors() {
    setInline("profileError", "");
    setInline("presetError", "");
  }

  function clearTestResult() {
    if (state.form) state.form.test = null;
    setInline("testResult", "");
  }

  function renderTestResult() {
    const test = state.form?.test;
    const element = $("testResult");
    if (!element) return;
    element.hidden = !test;
    element.textContent = test?.text || "";
    element.classList.remove("ok", "bad");
    if (test?.tone) element.classList.add(test.tone);
  }

  function validateDraft() {
    const draft = state.form?.draft;
    const preset = draft ? state.presetById.get(draft.presetId) : null;
    if (!draft || !preset) throw new Error("识别方案数据不完整，请返回重试。");
    if (!String(draft.name || "").trim()) throw new Error("请填写方案名称。");

    if (preset.category === "cloud") {
      if (!String(draft.model || "").trim()) throw new Error("请填写模型名。");
      if (preset.id === "openai-realtime") {
        if (!draft.websocketUrl) throw new Error("请填写 WebSocket 地址。");
        if (!/^wss?:\/\//i.test(draft.websocketUrl)) {
          throw new Error("WebSocket 地址需要以 ws:// 或 wss:// 开头。");
        }
      } else if (preset.id === "volcengine") {
        if (!draft.baseUrl) throw new Error("请填写服务地址。");
        if (!/^https?:\/\//i.test(draft.baseUrl)) {
          throw new Error("服务地址需要以 http:// 或 https:// 开头。");
        }
        if (!draft.resourceId) throw new Error("请填写火山引擎的 Resource ID。");
        if (draft.websocketUrl && !/^wss?:\/\//i.test(draft.websocketUrl)) {
          throw new Error("WebSocket 地址需要以 ws:// 或 wss:// 开头。");
        }
      } else {
        if (!draft.baseUrl) throw new Error("请填写服务地址。");
        if (!/^https?:\/\//i.test(draft.baseUrl)) {
          throw new Error("服务地址需要以 http:// 或 https:// 开头。");
        }
      }
      if (!draft.hasApiKey && !String(draft.apiKey || "").trim()) {
        throw new Error("请填写 API Key。");
      }
    }

    if (preset.category === "local") {
      if (!draft.localModelId) throw new Error("请选择一个已下载的本地模型。");
      const model = state.localModels.find((item) => item.id === draft.localModelId);
      if (!model?.installed) throw new Error("所选本地模型还没有下载完成。");
      const sampleRate = Number(draft.sampleRate) || 16000;
      if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
        throw new Error("采样率需要在 8000–48000 Hz 之间。");
      }
      draft.sampleRate = sampleRate;
    }
  }

  function buildProfilePayload() {
    const form = state.form;
    const draft = form.draft;
    const preset = state.presetById.get(draft.presetId);
    const isCloud = preset.category === "cloud";
    const isLocal = preset.category === "local";
    const isRealtime = preset.id === "openai-realtime";
    const isVolcengine = preset.id === "volcengine";

    const payload = {
      ...draft,
      id: draft.id || "",
      name: String(draft.name || "").trim() || preset.label,
      presetId: preset.id,
      category: preset.category,
      protocolId: draft.protocolId || "voice-input-asr",
      baseUrl: isCloud ? String(draft.baseUrl || preset.baseUrl || "").trim() : "",
      model: isCloud ? String(draft.model || preset.model || "").trim() : "",
      language: isCloud || isLocal ? draft.language || "auto" : "",
      streaming: draft.streaming === true,
      enabled: draft.enabled !== false,
      localModelId: isLocal ? draft.localModelId || "" : "",
      segmentDurationSec: Number(draft.segmentDurationSec) || 30,
      options: { ...(draft.options || {}) },
    };
    delete payload.hasApiKey;

    const key = $("profileApiKey").value.trim();
    if (isCloud && key) payload.apiKey = key;
    else delete payload.apiKey;
    if (!isCloud && form.original?.hasApiKey) payload.clearApiKey = true;

    if (isRealtime || isVolcengine) {
      payload.websocketUrl = String(draft.websocketUrl || "").trim();
      payload.options.websocketUrl = payload.websocketUrl;
    } else {
      delete payload.websocketUrl;
      delete payload.options.websocketUrl;
    }

    if (isVolcengine) {
      payload.resourceId =
        String(draft.resourceId || "").trim() || DEFAULT_RESOURCE_ID;
      payload.options.resourceId = payload.resourceId;
    } else {
      delete payload.resourceId;
      delete payload.options.resourceId;
    }

    if (isLocal) {
      payload.sampleRate = Number(draft.sampleRate) || 16000;
      payload.options.sampleRate = payload.sampleRate;
    } else {
      delete payload.sampleRate;
      delete payload.options.sampleRate;
    }

    return payload;
  }

  async function saveProfile({ quiet = false, keepOpen = false } = {}) {
    if (!state.form) return false;
    syncDraftFromForm();
    clearFormErrors();
    try {
      validateDraft();
    } catch (error) {
      setInline("profileError", error.message, "bad");
      return false;
    }

    const payload = buildProfilePayload();
    const patch = { profile: payload };
    if (
      state.form.mode === "create" &&
      state.config.profiles.length === 0 &&
      !state.config.enabled
    ) {
      patch.enabled = true;
    }

    const button = $("saveProfileBtn");
    if (!quiet) setBusy(button, true, "保存中…");
    try {
      const result = await post("/asr/config", patch);
      await applyConfigResult(result);

      if (keepOpen) {
        const saved = (state.config.profiles || []).find(
          (item) =>
            item.id === payload.id ||
            (item.presetId === payload.presetId &&
              item.name === payload.name &&
              item.localModelId === payload.localModelId),
        );
        if (saved) {
          const preset = state.presetById.get(saved.presetId);
          state.form.original = saved;
          state.form.draft = buildDraft(preset, saved);
          renderForm();
        }
        return true;
      }

      closeForm();
      renderAsrAll();
      return true;
    } catch (error) {
      setInline("profileError", `保存失败：${error.message}`, "bad");
      return false;
    } finally {
      if (!quiet) setBusy(button, false);
    }
  }

  async function testProfile() {
    if (!state.form?.original?.id) return;
    const button = $("testProfileBtn");
    setBusy(button, true, "测试中…");
    state.form.test = null;
    renderTestResult();
    try {
      const saved = await saveProfile({ quiet: true, keepOpen: true });
      if (!saved) return;
      const profileId = state.form?.original?.id;
      if (!profileId) return;
      const result = await post("/asr/test", { profileId });
      state.form.test = {
        text: `测试通过：${result.message || "配置可用。"}`,
        tone: "ok",
      };
    } catch (error) {
      state.form.test = {
        text: `测试未通过：${error.message}`,
        tone: "bad",
      };
    } finally {
      setBusy(button, false);
      renderTestResult();
      renderProfiles();
    }
  }

  function toggleAsrEnabled(enabled) {
    if (state.asrBusy) return;
    state.asrBusy = true;
    clearAsrError();
    $("asrEnabled").disabled = true;
    post("/asr/config", { enabled })
      .then(async (result) => {
        await applyConfigResult(result);
        if (enabled) await ensureHanaUsesGateway();
      })
      .catch((error) => {
        $("asrEnabled").checked = !enabled;
        showAsrError(`保存识别总开关失败：${error.message}`);
      })
      .finally(() => {
        state.asrBusy = false;
        $("asrEnabled").disabled = false;
        renderSummary();
        renderProfiles();
      });
  }

  /* ── 本地模型 ── */

  function clearModelsError() {
    setInline("modelsError", "");
  }

  function showModelsError(message) {
    setInline("modelsError", message, "bad");
  }

  function setModelsHint(text) {
    const hint = $("modelsHint");
    if (hint) hint.textContent = text;
  }

  function hasActiveDownloads() {
    return state.localModels.some(
      (model) => !model.installed && DOWNLOAD_PHASES.has(model.download?.phase),
    );
  }

  function localLifecycleSignature() {
    return [
      state.modelsLoaded ? "loaded" : "unloaded",
      state.runtimeInstalled ? "runtime" : "no-runtime",
      state.runtimeVersion,
      ...state.localModels.map(
        (model) =>
          `${model.id}:${model.name}:${model.installed ? "installed" : "missing"}:${
            model.download?.phase || ""
          }`,
      ),
    ].join("|");
  }

  function applyModelsData(data) {
    const before = localLifecycleSignature();
    if (Array.isArray(data?.models)) state.localModels = data.models;
    else if (Array.isArray(data?.localModels)) state.localModels = data.localModels;
    if (typeof data?.runtimeInstalled === "boolean") {
      state.runtimeInstalled = data.runtimeInstalled;
    }
    if (data?.runtimeVersion) state.runtimeVersion = data.runtimeVersion;
    state.modelsLoaded = true;
    const changed = localLifecycleSignature() !== before;
    if (changed) renderLocalModels();
    else updateDownloadProgress();
    syncModelPolling();
    if (changed) {
      renderProfiles();
      if (
        state.form?.step === "fields" &&
        state.form.draft?.presetId === "local-sherpa"
      ) {
        renderLocalModelSelect();
      }
    }
  }

  async function loadLocalModels() {
    try {
      const data = await api("/asr/models");
      applyModelsData(data);
      clearModelsError();
    } catch (error) {
      showModelsError(`读取本地模型失败：${error.message}`);
      throw error;
    }
  }

  function renderLocalModels() {
    const list = $("localModelList");
    if (!list) return;
    list.replaceChildren();

    if (!state.localModels.length) {
      const empty = node(
        "li",
        "empty-state",
        state.modelsLoaded ? "暂无可用本地模型。" : "正在读取本地模型…",
      );
      list.append(empty);
    } else {
      for (const model of state.localModels) {
        list.append(createLocalModelRow(model));
      }
    }

    const badge = $("runtimeBadge");
    if (state.runtimeInstalled) {
      setBadge(
        badge,
        state.runtimeVersion ? `运行时 ${state.runtimeVersion}` : "运行时已安装",
        "ok",
      );
    } else {
      setBadge(badge, "运行时未安装", "warn");
    }
    $("runtimeNotice").hidden = state.runtimeInstalled || !state.modelsLoaded;
    $("runtimeInstallBtn").disabled = state.busy.has("runtime");
    syncModelPolling();
  }

  function downloadState(model) {
    if (model.installed) return { text: "已下载", tone: "ok", phase: "installed" };
    const download = model.download;
    if (download?.phase === "downloading") {
      return {
        text: `下载中 ${progressPercent(download, model.downloadBytes)}%`,
        tone: "warn",
        phase: "downloading",
      };
    }
    if (download?.phase === "extracting") {
      return { text: "正在解压…", tone: "warn", phase: "extracting" };
    }
    if (download?.phase === "failed") {
      return { text: "下载失败", tone: "bad", phase: "failed" };
    }
    return { text: "未下载", tone: "", phase: "idle" };
  }

  function updateDownloadProgress() {
    const list = $("localModelList");
    if (!list) return;
    const rows = new Map(
      [...list.querySelectorAll(".local-model")].map((row) => [
        row.dataset.modelId,
        row,
      ]),
    );
    for (const model of state.localModels) {
      const row = rows.get(model.id);
      if (!row) continue;
      const status = downloadState(model);
      const badge = row.querySelector(".local-model-head .badge");
      if (badge) setBadge(badge, status.text, status.tone);
      const fill = row.querySelector(".model-progress-fill");
      const text = row.querySelector(".model-progress-text");
      if (status.phase === "downloading") {
        if (fill) fill.style.width = `${progressPercent(model.download, model.downloadBytes)}%`;
        if (text) {
          text.textContent = `${formatBytes(model.download?.received || 0)} / ${formatBytes(
            model.download?.total || model.downloadBytes,
          )}`;
        }
      }
    }
  }

  function createLocalModelRow(model) {
    const status = downloadState(model);
    const listItem = node("li", "local-model");
    listItem.dataset.modelId = model.id;
    const head = node("div", "local-model-head");
    const copy = node("div", "local-model-copy");
    copy.append(node("strong", "local-model-name", model.name));
    if (model.description) {
      copy.append(node("p", "local-model-desc", model.description));
    }
    const badge = node(
      "span",
      `badge${status.tone ? ` ${status.tone}` : ""}`,
      status.text,
    );
    head.append(copy, badge);
    listItem.append(head);

    if (status.phase === "downloading" || status.phase === "extracting") {
      const percent = progressPercent(model.download, model.downloadBytes);
      const progress = node("div", "model-progress");
      const track = node(
        "div",
        `model-progress-track${status.phase === "extracting" ? " is-indeterminate" : ""}`,
      );
      const fill = node("div", "model-progress-fill");
      if (status.phase === "downloading") fill.style.width = `${percent}%`;
      track.append(fill);
      const meta = node(
        "span",
        "model-progress-text",
        status.phase === "extracting"
          ? "下载完成，正在解压"
          : `${formatBytes(model.download?.received || 0)} / ${formatBytes(
              model.download?.total || model.downloadBytes,
            )}`,
      );
      progress.append(track, meta);
      listItem.append(progress);
    }

    if (status.phase === "failed") {
      listItem.append(
        node("p", "inline-message bad", model.download?.error || "下载没有完成，可以重试。"),
      );
    }

    const foot = node("div", "local-model-foot");
    foot.append(
      node(
        "span",
        "model-size",
        `下载约 ${formatBytes(model.downloadBytes || model.bytes)}`,
      ),
    );

    const actions = node("div", "model-actions");
    const busy = state.busy.has(`model:${model.id}`);
    if (model.installed) {
      const useButton = node("button", "button primary small", "使用此模型");
      useButton.type = "button";
      useButton.disabled = busy;
      useButton.addEventListener("click", () => useLocalModel(model));

      const armed = state.modelDeleteArmedId === model.id;
      const removeButton = node(
        "button",
        `button ghost small danger${armed ? " is-armed" : ""}`,
        armed ? "确认删除" : "删除下载",
      );
      removeButton.type = "button";
      removeButton.disabled = busy;
      removeButton.addEventListener("click", () => requestRemoveModel(model));
      actions.append(useButton, removeButton);
    } else if (status.phase === "idle" || status.phase === "failed") {
      const downloadButton = node(
        "button",
        "button primary small",
        status.phase === "failed" ? "重试" : "下载",
      );
      downloadButton.type = "button";
      downloadButton.disabled = busy;
      downloadButton.addEventListener("click", () => downloadModel(model));
      actions.append(downloadButton);
    }

    foot.append(actions);
    listItem.append(foot);
    return listItem;
  }

  function useLocalModel(model) {
    const existing = (state.config.profiles || []).find(
      (profile) =>
        profile.presetId === "local-sherpa" &&
        profile.localModelId === model.id,
    );
    if (existing) {
      void activateLocalProfile(existing);
      return;
    }
    openCreateForm({
      presetId: "local-sherpa",
      name: model.name,
      localModelId: model.id,
      language: "auto",
      sampleRate: 16000,
    });
    setModelsHint(`已填入「${model.name}」，保存后即可使用。`);
  }

  async function activateLocalProfile(profile) {
    const key = `model:${profile.localModelId}`;
    if (state.busy.has(key)) return;
    state.busy.add(key);
    clearModelsError();
    renderLocalModels();
    try {
      const patch = { activeProfileId: profile.id };
      if (!profile.enabled) patch.profile = { ...profile, enabled: true };
      if (!state.config.enabled) patch.enabled = true;
      const result = await post("/asr/config", patch);
      await applyConfigResult(result);
      setModelsHint(`已切换到「${profile.name}」。`);
    } catch (error) {
      showModelsError(`切换本地方案失败：${error.message}`);
    } finally {
      state.busy.delete(key);
      renderLocalModels();
    }
  }

  async function downloadModel(model) {
    const key = `model:${model.id}`;
    if (state.busy.has(key)) return;
    state.busy.add(key);
    clearModelsError();
    renderLocalModels();
    try {
      const result = await post("/asr/models/download", { modelId: model.id });
      applyModelsData(result);
      setModelsHint(`已开始下载「${model.name}」，进度会自动刷新。`);
    } catch (error) {
      showModelsError(`下载失败：${error.message}`);
    } finally {
      state.busy.delete(key);
      renderLocalModels();
    }
  }

  function requestRemoveModel(model) {
    if (state.modelDeleteArmedId === model.id) {
      if (state.modelDeleteTimer) window.clearTimeout(state.modelDeleteTimer);
      state.modelDeleteTimer = null;
      state.modelDeleteArmedId = "";
      void removeModel(model);
      return;
    }
    if (state.modelDeleteTimer) window.clearTimeout(state.modelDeleteTimer);
    state.modelDeleteArmedId = model.id;
    renderLocalModels();
    state.modelDeleteTimer = window.setTimeout(() => {
      state.modelDeleteTimer = null;
      state.modelDeleteArmedId = "";
      renderLocalModels();
    }, 4000);
  }

  async function removeModel(model) {
    const key = `model:${model.id}`;
    if (state.busy.has(key)) return;
    state.busy.add(key);
    clearModelsError();
    renderLocalModels();
    try {
      const result = await post("/asr/models/remove", { modelId: model.id });
      applyModelsData(result);
      setModelsHint(`已删除「${model.name}」。`);
    } catch (error) {
      showModelsError(`删除模型失败：${error.message}`);
    } finally {
      state.busy.delete(key);
      renderLocalModels();
    }
  }

  function syncModelPolling() {
    if (!hasActiveDownloads()) {
      if (state.modelPollTimer) window.clearTimeout(state.modelPollTimer);
      state.modelPollTimer = null;
      return;
    }
    if (state.modelPollTimer || state.modelPollBusy) return;
    state.modelPollTimer = window.setTimeout(pollModels, MODEL_POLL_MS);
  }

  async function pollModels() {
    state.modelPollTimer = null;
    if (state.modelPollBusy) return;
    state.modelPollBusy = true;
    let ok = true;
    try {
      const data = await api("/asr/models");
      applyModelsData(data);
      clearModelsError();
    } catch (error) {
      ok = false;
      showModelsError(`刷新下载进度失败：${error.message}`);
    } finally {
      state.modelPollBusy = false;
    }
    if (ok) syncModelPolling();
  }

  async function installRuntime() {
    if (state.busy.has("runtime")) return;
    state.busy.add("runtime");
    clearModelsError();
    renderLocalModels();
    const button = $("runtimeInstallBtn");
    setBusy(button, true, "安装中…");
    try {
      const result = await post("/asr/runtime", {});
      applyModelsData(result);
      setModelsHint("识别运行时已安装，现在可以使用本地模型。");
    } catch (error) {
      showModelsError(`安装运行时失败：${error.message}`);
    } finally {
      state.busy.delete("runtime");
      setBusy(button, false);
      renderLocalModels();
    }
  }

  /* ── 服务与日志 ── */

  async function loadStatus() {
    state.status = await api("/status");
    if (state.settings && state.status?.service) {
      state.settings.service = state.status.service;
    }
    renderSummary();
    renderService();
  }

  function refreshStatus() {
    loadStatus().catch((error) => {
      setHint("serviceHint", `状态刷新失败：${error.message}`, "bad");
    });
  }

  async function serviceAction(action) {
    if (state.busy.has("service")) return;
    const button = action === "start" ? $("startBtn") : $("stopBtn");
    state.busy.add("service");
    renderService();
    setBusy(button, true, action === "start" ? "启动中…" : "停止中…");
    setHint("serviceHint", action === "start" ? "正在启动本地服务…" : "正在停止本地服务…");
    try {
      await post(`/service/${action}`, {});
      await new Promise((resolve) => setTimeout(resolve, action === "start" ? 900 : 400));
      await loadStatus();
      setHint(
        "serviceHint",
        action === "start" ? "启动指令已发送。" : "停止指令已发送。",
        "ok",
      );
      if (state.logsOpen) await loadLogs();
    } catch (error) {
      setHint("serviceHint", error.message, "bad");
    } finally {
      state.busy.delete("service");
      setBusy(button, false);
      renderService();
    }
  }

  function renderLogs(data) {
    const lines = [
      ...(data?.installer || []).map((line) => `[安装] ${line}`),
      ...(data?.service || []).map((line) => `[服务] ${line}`),
    ].slice(-40);
    const content = $("logContent");
    content.textContent = lines.length ? lines.join("\n") : "这里还没有日志。";
    content.scrollTop = content.scrollHeight;
    setText("logCount", String(lines.length));
  }

  async function loadLogs() {
    try {
      renderLogs(await api("/logs?limit=40"));
      state.logsLoaded = true;
    } catch (error) {
      $("logContent").textContent = `读取日志失败：${error.message}`;
      setText("logCount", "0");
    }
  }

  async function toggleLogs() {
    state.logsOpen = !state.logsOpen;
    $("logToggle").setAttribute("aria-expanded", state.logsOpen ? "true" : "false");
    $("logPanel").hidden = !state.logsOpen;
    if (!state.logsOpen) return;
    if (!state.logsLoaded) $("logContent").textContent = "正在读取…";
    await loadLogs();
  }

  /* ── 刷新与启动 ── */

  function showBanner(message) {
    const banner = $("banner");
    banner.hidden = !message;
    banner.textContent = message || "";
  }

  function renderAsrAll() {
    renderSummary();
    renderProfiles();
    renderLocalModels();
    if (state.form?.step === "fields" && state.form.draft?.presetId === "local-sherpa") {
      renderLocalModelSelect();
    }
    renderFormShell();
    if (state.form?.step === "protocol") renderPresetGroups();
  }

  async function refreshAll() {
    const button = $("refreshBtn");
    button.setAttribute("aria-busy", "true");
    button.disabled = true;
    const results = await Promise.allSettled([
      loadSettings(),
      loadStatus(),
      loadPatch(),
      loadAsrConfig(),
      loadLocalModels(),
    ]);
    const failures = results
      .filter((item) => item.status === "rejected")
      .map((item) => item.reason?.message)
      .filter(Boolean);
    showBanner(failures.length ? `部分数据读取失败：${failures.join("；")}` : "");
    if (state.logsOpen) await loadLogs();
    button.removeAttribute("aria-busy");
    button.disabled = false;
  }

  function bindEvents() {
    $("streaming").addEventListener("change", syncSettingsDirty);
    document
      .querySelectorAll('input[name="buttonMode"]')
      .forEach((input) =>
        input.addEventListener("change", () => {
          syncModeState();
          syncSettingsDirty();
        }),
      );
    document
      .querySelectorAll('input[name="insertMode"], input[name="language"]')
      .forEach((input) => input.addEventListener("change", syncSettingsDirty));

    $("applyBtn").addEventListener("click", applySettings);
    $("revertBtn").addEventListener("click", revertSettings);

    $("addProfileBtn").addEventListener("click", () => openCreateForm());
    $("asrEnabled").addEventListener("change", () => {
      toggleAsrEnabled($("asrEnabled").checked);
    });

    $("presetCancelBtn").addEventListener("click", closeForm);
    $("cancelProfileBtn").addEventListener("click", closeForm);
    $("changePresetBtn").addEventListener("click", () => {
      if (!state.form) return;
      state.form.step = "protocol";
      state.form.test = null;
      clearFormErrors();
      renderForm();
    });

    $("profileForm").addEventListener("submit", (event) => {
      event.preventDefault();
      if (state.form?.step === "fields") void saveProfile();
    });
    $("testProfileBtn").addEventListener("click", () => {
      void testProfile();
    });

    $("profileForm").querySelectorAll("input, select").forEach((input) => {
      input.addEventListener("input", () => {
        syncDraftFromForm();
        clearFormErrors();
        clearTestResult();
      });
      input.addEventListener("change", () => {
        syncDraftFromForm();
        clearFormErrors();
        clearTestResult();
        if (input.id === "profileLocalModel") {
          const note = $("localModelNote");
          const model = state.localModels.find(
            (item) => item.id === state.form?.draft?.localModelId,
          );
          if (note) {
            note.textContent = model?.installed
              ? `已下载 · ${formatBytes(model.downloadBytes || model.bytes)}`
              : "选择一个已经下载到本机的模型。";
          }
        }
      });
    });

    $("runtimeInstallBtn").addEventListener("click", () => {
      void installRuntime();
    });

    $("startBtn").addEventListener("click", () => serviceAction("start"));
    $("stopBtn").addEventListener("click", () => serviceAction("stop"));
    $("patchApplyBtn").addEventListener("click", () => void repairPatch());
    $("logToggle").addEventListener("click", toggleLogs);
    $("refreshBtn").addEventListener("click", refreshAll);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      refreshStatus();
      void loadPatch();
      if (state.logsOpen) loadLogs();
      syncModelPolling();
    });

    window.addEventListener("beforeunload", (event) => {
      if (!settingsDirty() && !state.form) return;
      event.preventDefault();
      event.returnValue = "";
    });
  }

  async function boot() {
    try {
      await hana.ready();
    } catch {
      // 独立浏览器预览时没有宿主，忽略握手失败。
    }
    bindEvents();
    await refreshAll().catch((error) => showBanner(error.message));
    window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refreshStatus();
      if (state.logsOpen) loadLogs();
    }, 20000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
