/**
 * 朗读文本预处理：Markdown 清理、选区模式、按句分块。
 * 迁移自 Kelivo：
 *   lib/core/services/tts/tts_text_selection.dart
 *   lib/core/services/tts/tts_text_chunker.dart
 */

export const SELECTION_MODES = [
  "fullText",
  "quotedOnly",
  "outsideParentheses",
  "italicOnly",
  "nonItalic",
  "nonCode",
];

import { splitForSpeech } from "./sentence.js";

const SENTENCE_BOUNDARIES = new Set(["。", "！", "？", "；", "!", "?", ";", ".", "\n"]);

/**
 * 宿主把整条回复交给按钮时，前面常带角色自用的内部块：
 *   <mood>…</mood>、<thinking>…</thinking>、<analysis>…</analysis> 等。
 * 这些是给模型自己看的，不该念出来。整块删掉，不参与任何选区模式。
 */
const HOST_METADATA_BLOCKS = [
  "mood",
  "thinking",
  "think",
  "analysis",
  "reasoning",
  "reflection",
  "reflections",
  "internal",
  "scratchpad",
];

/**
 * 删除内部标签块。
 *
 * 关闭标签优先整块删除；未闭合的开标签只删到最近的空行为止。
 * 没有空行时（例如 `<thinking>思考\n正文`）只删标签所在的第一行，
 * 不能一路吞到文末。原先 `(?:\\n\\s*\\n|$)` 里的 `$` 会在无空行时
 * 把整段正文一起吃掉，这里拆成两步：先删「到空行」，再删「单行」。
 */
export function stripTagBlocks(input, tags) {
  let text = String(input || "");
  for (const tag of tags || []) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), " ");
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?\\n[ \\t]*\\n`, "gi"), " ");
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[^\\n]*(?:\\n|$)`, "gi"), " ");
  }
  return text;
}

export function stripHostMetadata(input) {
  return stripTagBlocks(input, HOST_METADATA_BLOCKS);
}

const LIST_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

function listNumberReading(value) {
  const number = Math.trunc(Number(value));
  if (!Number.isSafeInteger(number) || number <= 0 || number > 999) return String(value);
  if (number < 10) return LIST_DIGITS[number];
  if (number < 20) return `十${number === 10 ? "" : LIST_DIGITS[number % 10]}`;
  if (number < 100) {
    const tens = Math.floor(number / 10);
    return `${LIST_DIGITS[tens]}十${number % 10 ? LIST_DIGITS[number % 10] : ""}`;
  }
  const hundreds = Math.floor(number / 100);
  const rest = number % 100;
  if (!rest) return `${LIST_DIGITS[hundreds]}百`;
  if (rest < 10) return `${LIST_DIGITS[hundreds]}百零${LIST_DIGITS[rest]}`;
  if (rest < 20) return `${LIST_DIGITS[hundreds]}百一十${rest === 10 ? "" : LIST_DIGITS[rest % 10]}`;
  return `${LIST_DIGITS[hundreds]}百${listNumberReading(rest)}`;
}

/**
 * 有序列表标记改读成「第一，」「第二，」。
 *
 * 直接删掉 `1.`/`2.` 会让听众丢失步骤顺序；保留阿拉伯数字又会被
 * 各供应商读成英文 one/two。这里统一转成中文序数。
 */
export function replaceOrderedListMarkers(input) {
  return String(input || "").replace(
    /^([ \t]*)(\d{1,3})([.)、])[ \t]+/gm,
    (match, indent, number) => `${indent}第${listNumberReading(number)}，`,
  );
}

/** 去掉围栏代码块与行内代码，保留其余原文。 */
export function removeCode(input) {
  return String(input || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** 去 Markdown 记号，保留可朗读的文字。 */
export function stripMarkdown(input) {
  let text = removeCode(input);
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, "");
  text = text.replace(/^\s{0,3}>\s?/gm, "");
  text = replaceOrderedListMarkers(text);
  text = text.replace(/^\s*[-*+]\s+/gm, "");
  text = text.replace(/^\s*\|?[\s:-]*\|[\s:|-]*$/gm, " ");
  text = text.replace(/[*_~]{1,3}/g, "");
  text = text.replace(/\|/g, " ");
  text = text.replace(/<br\s*\/?>/gi, " ");
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, " ");
  return text.replace(/\s+/g, " ").trim();
}

/** 先把链接/图片换成它们可见的文字，再做括号判断，避免误删链接地址。 */
function normalizeLinks(input) {
  return input
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

function quotedRanges(input) {
  const ranges = [];
  const paired = { "“": "”", "‘": "’", "「": "」", "『": "』" };
  let i = 0;
  while (i < input.length) {
    const char = input[i];
    const close = paired[char];
    if (close) {
      const end = input.indexOf(close, i + 1);
      if (end > i + 1) {
        ranges.push([i + 1, end]);
        i = end + 1;
        continue;
      }
    } else if (char === '"' || char === "'") {
      const end = input.indexOf(char, i + 1);
      if (end > i + 1) {
        ranges.push([i + 1, end]);
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }
  return ranges;
}

function outsideParenthesesRanges(input) {
  const ranges = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char === "(" || char === "（") {
      if (depth === 0 && start < i) ranges.push([start, i]);
      depth += 1;
    } else if ((char === ")" || char === "）") && depth > 0) {
      depth -= 1;
      if (depth === 0) start = i + 1;
    }
  }
  if (depth === 0 && start < input.length) ranges.push([start, input.length]);
  return ranges;
}

function joinRanges(input, ranges) {
  return ranges.map(([start, end]) => input.slice(start, end)).join(" ").replace(/\s+/g, " ").trim();
}

/**
 * 找出斜体片段：Markdown 的 `*x*` / `_x_` 与 HTML 的 `<em>` / `<i>`。
 *
 * 必须在原始语法串上匹配，不能先 stripMarkdown —— 一旦去掉 `*_` 记号，
 * 就再也分不出哪段原本是斜体了。返回 [start, end) 区间，内容已去掉标记。
 */
function italicRanges(input) {
  const ranges = [];
  const html = /<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = html.exec(input)) !== null) {
    const start = match.index + match[0].indexOf(">") + 1;
    ranges.push([start, start + match[2].length]);
  }
  // Markdown：**bold** 不是斜体，所以排除连续两个标记。
  const markdown = /(?<![*_])([*_])(?!\1)([^*_\n]+?)\1(?![*_])/g;
  while ((match = markdown.exec(input)) !== null) {
    const start = match.index + 1;
    ranges.push([start, start + match[2].length]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** 斜体的补集：把斜体区间挖掉，剩下的连成一段。 */
function outsideItalicRanges(input) {
  const ranges = [];
  let cursor = 0;
  for (const [start, end] of italicRanges(input)) {
    if (start > cursor) ranges.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < input.length) ranges.push([cursor, input.length]);
  return ranges;
}

/**
 * 按模式挑出要朗读的文字；挑不出内容时回退到整段原文，
 * 与 Kelivo 的 fallbackToOriginal 行为一致。
 */
export function selectText(input, mode = "fullText") {
  const original = stripHostMetadata(input).trim();
  if (!original) return "";
  const source = mode === "fullText" ? original : removeCode(original).trim();
  if (!source) return "";

  if (mode === "fullText") return stripMarkdown(source) || source;

  const readable = normalizeLinks(source);
  let selected = "";
  if (mode === "quotedOnly") selected = joinRanges(readable, quotedRanges(readable));
  else if (mode === "outsideParentheses") selected = joinRanges(readable, outsideParenthesesRanges(readable));
  else if (mode === "italicOnly") selected = joinRanges(readable, italicRanges(readable));
  else if (mode === "nonItalic") selected = joinRanges(readable, outsideItalicRanges(readable));
  else selected = readable;

  const normalized = stripMarkdown(selected);
  return normalized || stripMarkdown(readable) || readable;
}

/**
 * 按句末标点切块（Kelivo TtsTextChunker.split）。
 *
 * 调用方给的 maxLength 是总上限；单段实际长度再受 maxSegmentChars 约束，
 * 避免长段合成时间过长、拖垮消息按钮的 30 秒超时。
 */
export function splitText(text, maxLength = 220, options = {}) {
  const requestedMax = Math.max(2, Number(maxLength) || 220);
  const segmentMax = Math.max(2, Number(options?.maxSegmentChars) || 220);
  const safeMax = Math.min(requestedMax, segmentMax);
  // 交给分句器：它懂引号深度、缩写、小数，超长时逐级回退。
  return splitForSpeech(text, { maxChars: safeMax, minChars: 8 });
}

/**
 * 长文朗读的分段计划（借鉴 Kelivo 的 network prefetch 与常见
 * sentence-pacer 思路）：
 *   - 第一段刻意很短，先合成、先出声，避免首段等十几秒；
 *   - 后续段控制在 80–140 字，兼顾请求次数与每段合成时长；
 *   - 仍然按原顺序返回，播放端可以边播边预取后面的段。
 */
export function planSpeechChunks(
  input,
  { firstMaxChars = 48, restMaxChars = 140, hardMaxChars = 220 } = {},
) {
  const text = stripMarkdown(stripHostMetadata(String(input || ""))).trim();
  if (!text) return [];
  const restMax = Math.max(24, Math.min(Number(restMaxChars) || 140, Number(hardMaxChars) || 220));
  const firstMax = Math.max(8, Math.min(Number(firstMaxChars) || 48, restMax));

  const base = splitForSpeech(text, { maxChars: restMax, minChars: 8 });
  if (!base.length) return [];

  const first = base[0];
  if (first.length <= firstMax) return base;

  // 在首段里找一个尽量靠后的句末；没有句末再退到逗号/顿号。
  let cut = -1;
  for (const mark of ["。", "！", "？", "；", "!", "?", ";"]) {
    const index = first.indexOf(mark);
    if (index >= 0 && index + 1 <= firstMax) cut = Math.max(cut, index + 1);
  }
  if (cut < 0) {
    const head = first.slice(0, firstMax);
    const index = Math.max(head.lastIndexOf("，"), head.lastIndexOf("、"), head.lastIndexOf("："));
    cut = index > 0 ? index + 1 : firstMax;
  }

  const head = first.slice(0, cut).trim();
  const tail = first.slice(cut).trim();
  if (!head) return base;

  const out = [head];
  const rest = tail ? [tail, ...base.slice(1)] : base.slice(1);
  let current = "";
  for (const segment of rest) {
    const next = current ? `${current}${segment}` : segment;
    if (next.length <= restMax) {
      current = next;
    } else {
      if (current) out.push(current);
      current = segment;
    }
  }
  if (current) out.push(current);
  return out;
}
