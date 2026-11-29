/**
 * 此文件由 scripts/sync-hana-patch.mjs 生成，请勿手改。
 * 源码：tools/hana-patch/index.mjs
 */
/**
 * Hana 智能补丁核心。
 *
 * 只负责「找到该注入的页面」和「插入/移除一行 script」，
 * 不关心脚本内容，也不改宿主打包代码。
 *
 * 定位全部按锚点，不写死路径：
 *   - 渲染器根目录支持多候选（--home / HANA_HOME / ~/.hanako / 平台默认）；
 *   - 渲染器目录按 mtime 取最新，不看目录名里的版本号；
 *   - 聊天页不认文件名，认页面里是否有 `</body>` 和 module 入口脚本。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Hana 主目录候选，按优先级排列。 */
export function hanaHomeCandidates(explicit) {
  const list = [
    explicit,
    process.env.HANA_HOME,
    path.join(os.homedir(), ".hanako"),
  ].filter(Boolean);
  const seen = new Set();
  return list.filter((item) => {
    const key = path.resolve(item).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 第一个存在的 Hana 主目录。 */
export function resolveHanaHome(explicit) {
  const candidates = hanaHomeCandidates(explicit);
  return candidates.find((item) => safeExists(item)) || candidates[0] || "";
}

function safeExists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function writeTextIfChanged(file, text) {
  if (readText(file) === text) return false;
  fs.writeFileSync(file, text, "utf8");
  return true;
}

/** 目录下所有 html 文件。 */
export function htmlFiles(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /\.html$/i.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/**
 * 页面是不是「聊天页」。
 *
 * 判据只有两个锚点：能插入（有 `</body>`）＋ 有 module 入口脚本。
 * 入口前缀可配置：默认只认 `main-`（主窗口），
 * 因为 mobile / pad 壳没有消息操作行与标题栏。
 */
export function isChatPage(html, { entryPrefixes = ["main"] } = {}) {
  if (typeof html !== "string") return false;
  if (!/<\/body>/i.test(html)) return false;
  const pattern = new RegExp(
    `<script[^>]+type="module"[^>]+src="\\./assets/(?:${entryPrefixes.join("|")})-[^"]+\\.js"`,
    "i",
  );
  return pattern.test(html);
}

/**
 * 找出所有可注入的渲染器。
 *
 * 返回按目录 mtime 倒序排列，调用方通常只需要第一个，
 * 但升级期间新旧两版可能并存，所以全部返回、全部注入。
 */
export function findChatRenderers(hanaHome, options = {}) {
  const root = path.join(hanaHome, "artifacts", "renderer");
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const renderers = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const pages = htmlFiles(dir).filter((file) =>
      isChatPage(readText(file) || "", options),
    );
    if (!pages.length) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    renderers.push({ dir, pages, mtimeMs });
  }
  renderers.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return renderers;
}

/** 注入标签；版本号进 query，改脚本内容时递增即可绕开缓存。 */
export function scriptTag({ scriptName, marker, version }) {
  return `<script src="./${scriptName}?v=${version}" ${marker}></script>`;
}

function scriptTagPattern(scriptName) {
  const escaped = scriptName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `<script src="\\./${escaped}(?:\\?v=[^"]*)?"[^>]*></script>\\s*`,
    "g",
  );
}

/**
 * 插入或更新注入行。
 *
 * 已注入时只替换那一行（推版本号），不会重复插入；
 * 未注入时插在最后一个 `</body>` 之前。
 */
export function injectScriptTag(html, options) {
  const { marker } = options;
  const tag = scriptTag(options);
  const pattern = scriptTagPattern(options.scriptName);
  if (html.includes(marker)) {
    return html.replace(pattern, `${tag}\n`);
  }
  const at = html.lastIndexOf("</body>");
  if (at < 0) return html;
  return `${html.slice(0, at)}    ${tag}\n${html.slice(at)}`;
}

/** 移除注入行（幂等）。 */
export function removeScriptTag(html, { scriptName }) {
  return html.replace(scriptTagPattern(scriptName), "");
}

/** 页面里是否已有本 App 的注入标记。 */
export function hasMarker(html, marker) {
  return typeof html === "string" && html.includes(marker);
}

/**
 * 一次性完成注入。
 *
 * 返回结构化结果，调用方负责决定怎么报告；
 * 任一页面写后校验失败会抛错，避免留下半套补丁。
 */
export function applyInjection({
  hanaHome,
  appDir,
  sourceFile,
  scriptName,
  marker,
  version,
  entryPrefixes,
}) {
  const source = readText(sourceFile);
  if (source === null) throw new Error(`补丁脚本不存在：${sourceFile}`);
  const renderers = findChatRenderers(hanaHome, { entryPrefixes });
  if (!renderers.length) {
    throw new Error(
      `没有在 ${path.join(hanaHome, "artifacts", "renderer")} 下找到聊天页面，可能 Hana 目录结构变了。`,
    );
  }

  const report = [];
  let changed = 0;
  for (const renderer of renderers) {
    const scriptTarget = path.join(renderer.dir, scriptName);
    const scriptChanged = writeTextIfChanged(scriptTarget, source);
    if (scriptChanged) changed += 1;

    const pages = [];
    for (const page of renderer.pages) {
      const html = readText(page) || "";
      const next = injectScriptTag(html, { scriptName, marker, version });
      if (next === html) continue;
      fs.writeFileSync(page, next, "utf8");
      if (!hasMarker(readText(page) || "", marker)) {
        throw new Error(`写入后校验失败：${page}`);
      }
      pages.push(path.basename(page));
      changed += 1;
    }
    report.push({ renderer: path.basename(renderer.dir), scriptChanged, pages });
  }

  return { renderers: renderers.length, changed, report };
}

/**
 * 一次性完成移除。
 *
 * 移除时扫目录下全部 html：旧版本可能把脚本注进了别的页面，
 * 只扫主聊天页会留下永远加载不到的残行。
 */
export function removeInjection({ hanaHome, scriptName, marker, entryPrefixes }) {
  const renderers = findChatRenderers(hanaHome, { entryPrefixes });
  let changed = 0;
  for (const renderer of renderers) {
    for (const page of htmlFiles(renderer.dir)) {
      const html = readText(page) || "";
      if (!hasMarker(html, marker) && !html.includes(scriptName)) continue;
      const next = removeScriptTag(html, { scriptName });
      if (next === html) continue;
      fs.writeFileSync(page, next, "utf8");
      changed += 1;
    }
    const target = path.join(renderer.dir, scriptName);
    if (safeExists(target)) {
      fs.rmSync(target, { force: true });
      changed += 1;
    }
  }
  return { renderers: renderers.length, changed };
}
