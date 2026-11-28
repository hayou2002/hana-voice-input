/**
 * 输入设置（话筒开关、流式、按钮模式、插入位置、语言）。
 *
 * 存在 App 私有存储里，不再占用 Hana 设置页。
 */

const STORAGE_KEY = "input-settings-v1";

const DEFAULTS = {
  enabled: true,
  streaming: true,
  buttonMode: "split",
  insertMode: "cursor",
  language: "auto",
};

export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: input.enabled !== false,
    streaming: input.streaming !== false,
    buttonMode: input.buttonMode === "native" ? "native" : "split",
    insertMode: input.insertMode === "append" ? "append" : "cursor",
    language: ["auto", "zh", "en"].includes(input.language) ? input.language : "auto",
  };
}

export async function loadSettings(sdk) {
  const stored = await sdk.storage.global.get(STORAGE_KEY, null);
  return normalizeSettings(stored);
}

export async function saveSettings(sdk, patch) {
  const current = await loadSettings(sdk);
  const input = patch && typeof patch === "object" ? patch : {};
  const next = normalizeSettings(current);

  if (typeof input.enabled === "boolean") next.enabled = input.enabled;
  if (typeof input.streaming === "boolean") next.streaming = input.streaming;
  if (["split", "native"].includes(input.buttonMode)) next.buttonMode = input.buttonMode;
  if (["cursor", "append"].includes(input.insertMode)) next.insertMode = input.insertMode;
  if (["auto", "zh", "en"].includes(input.language)) next.language = input.language;

  await sdk.storage.global.set(STORAGE_KEY, next);
  return next;
}
