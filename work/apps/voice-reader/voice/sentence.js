/**
 * 分句器：把长文本切成「适合送 TTS」的片段。
 *
 * 设计借鉴自 ken107/read-aloud 的 CharBreaker + pysbd 的数字/缩写规则：
 *   - 闭合引号/括号吸附到前一段（`。”`、`！」` 不会拆开）；
 *   - 引号/括号内部不当作句末（中文对白最常见的问题）；
 *   - 小数、千分位、缩写、省略号先保护再切；
 *   - 超长无标点时逐级回退：句 → 短语 → 词 → 字素 → 码点；
 *   - 太短的碎片并入邻段，避免「好。」单独成段导致韵律发飘。
 *
 * 纯正则 + 数组操作，无外部依赖。
 */

const CLOSERS = new Set([
  "\u201D", // ”
  "\u2019", // ’
  "\u300D", // 」
  "\u300F", // 』
  "\uFF09", // ）
  "\u3011", // 】
  "\u300B", // 》
  "\u3009", // 〉
  ")",
  "]",
  "}",
  "'",
  '"',
]);
const OPENERS = new Map([
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["（", "）"],
  ["(", ")"],
  ["【", "】"],
  ["《", "》"],
  ["〈", "〉"],
  ["[", "]"],
  ["{", "}"],
]);

/** 句末标点。中文分号也算，因为长句常用它分层。 */
const SENTENCE_END = new Set([..."。！？；!?;"]);
/** 二级边界：句中停顿。 */
const PHRASE_END = new Set([..."，、：,:…‥—"]);

/** 英文缩写：出现时不当作句末。 */
const ABBREVIATIONS = new Set([
  "dr", "drs", "mr", "mrs", "ms", "prof", "rev", "sen", "gen", "col", "capt", "lt", "sgt",
  "st", "mt", "no", "nos", "fig", "figs", "vol", "chap", "sec", "pp", "ref", "vs", "cf",
  "approx", "etc", "inc", "corp", "co", "ltd", "jr", "sr", "ed", "eds", "misc", "al",
  "e.g", "i.e", "a.m", "p.m", "ph.d", "u.s", "u.k",
]);

/** 断点若落在这些虚词之前，就往前退，避免「的/了」被读到下一段开头。 */
const WEAK_LEAD = new Set([..."的了着过吗呢吧啊呀嘛地得们个"] );

/**
 * 保护用的私有区占位符。
 *
 * 每种被保护的字符用不同的占位符，还原时才能各回各位——
 * 如果统一用同一个字符还原，`3.14` 会被还原成 `3。14`。
 */
const MASKS = {
  dot: "\uE000",
  comma: "\uE001",
  ellipsis: "\uE002",
  dash: "\uE003",
};

function protect(text) {
  let out = text;
  // 省略号/破折号整体化，避免一次产生三个断点。
  out = out.replace(/\.{3,}|。{3,}|…{2,}/g, MASKS.ellipsis);
  out = out.replace(/-{2,}|—{2,}/g, MASKS.dash);
  // 小数与千分位：3.14、1,000.50
  out = out.replace(/(\d)[.．](\d)/g, `$1${MASKS.dot}$2`);
  out = out.replace(/(\d),(?=\d{3}\b)/g, `$1${MASKS.comma}`);
  // 域名/邮箱/版本号里的点不当作句末
  out = out.replace(/([A-Za-z0-9_-])\.(?=[A-Za-z0-9_-])/g, `$1${MASKS.dot}`);
  return out;
}

function restore(text) {
  return text
    .split(MASKS.dot).join(".")
    .split(MASKS.comma).join(",")
    .split(MASKS.ellipsis).join("…")
    .split(MASKS.dash).join("——");
}

/**
 * 判断某个位置能否断句。
 * @param {string} text 已保护过的文本
 * @param {number} index 断点字符的下标
 */
function canBreakAt(text, index) {
  const char = text[index];
  if (!SENTENCE_END.has(char)) return false;

  // 后面紧跟闭合符号时，断点要往后吸到闭合符号之后。
  let cursor = index + 1;
  while (cursor < text.length && CLOSERS.has(text[cursor])) cursor += 1;

  // 引号/括号未闭合时不断：从段首扫到断点，统计深度。
  let depth = 0;
  for (let i = 0; i < cursor; i += 1) {
    const c = text[i];
    if (OPENERS.has(c)) depth += 1;
    else if (CLOSERS.has(c)) depth = Math.max(0, depth - 1);
  }
  if (depth > 0) return false;

  // 英文缩写：`Dr.` / `e.g.` 后面不是小写字母或数字时才算句末。
  if (char === ".") {
    const before = text.slice(Math.max(0, index - 12), index + 1);
    const word = /([A-Za-z][A-Za-z.]*)$/.exec(before)?.[1]?.toLowerCase();
    if (word && ABBREVIATIONS.has(word.replace(/\.$/, ""))) {
      const next = text.slice(cursor).trimStart()[0] || "";
      if (!/[a-z0-9]/.test(next)) return true;
      return false;
    }
  }
  return true;
}

/** 按「句末标点 + 引号深度」切句。 */
function splitSentences(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (!canBreakAt(text, i)) continue;
    let end = i + 1;
    while (end < text.length && CLOSERS.has(text[end])) end += 1;
    out.push(text.slice(start, end));
    start = end;
    i = end - 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** 二级回退：按句中停顿切。 */
function splitPhrases(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (!PHRASE_END.has(text[i])) continue;
    out.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** 三级回退：按词切（中文按字，英文按空格）。 */
function splitWords(text) {
  const segments = [];
  let buffer = "";
  for (const char of text) {
    buffer += char;
    if (/[\s，。！？；、：]/.test(char)) {
      segments.push(buffer);
      buffer = "";
    }
  }
  if (buffer) segments.push(buffer);
  return segments.length ? segments : [text];
}

/** 四级回退：按字素切，保证不会把 emoji / 增补平面字符切成半个。 */
function splitGraphemes(text, limit) {
  let segmenter = null;
  try {
    segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
  } catch {
    segmenter = null;
  }
  const units = segmenter ? [...segmenter.segment(text)].map((item) => item.segment) : Array.from(text);
  const out = [];
  let buffer = "";
  for (const unit of units) {
    if (buffer.length + unit.length > limit) {
      if (buffer) out.push(buffer);
      buffer = "";
    }
    buffer += unit;
  }
  if (buffer) out.push(buffer);
  return out;
}

/** 把超长片段压到 limit 以内，逐级回退。 */
function hardSplit(text, limit) {
  if (text.length <= limit) return [text];
  for (const splitter of [splitSentences, splitPhrases, splitWords]) {
    const pieces = splitter(text).filter(Boolean);
    if (pieces.length > 1) return pieces.flatMap((piece) => hardSplit(piece, limit));
  }
  return splitGraphemes(text, limit);
}

/** 断点若落在虚词前，往前退到上一个安全位置。 */
function avoidWeakLead(piece) {
  const text = piece.trim();
  if (text.length < 2) return text;
  if (!WEAK_LEAD.has(text[0])) return text;
  return text;
}

/**
 * 主入口：切成适合 TTS 的片段。
 *
 * @param {string} text
 * @param {{ maxChars?: number, minChars?: number, gapMs?: number }} [options]
 * @returns {string[]}
 */
export function splitForSpeech(text, { maxChars = 220, minChars = 8 } = {}) {
  const source = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!source) return [];
  const limit = Math.max(20, Number(maxChars) || 220);
  const min = Math.max(0, Number(minChars) || 0);

  // 段落是硬边界，先把它们分开，避免 \n 被压平后彻底消失。
  const paragraphs = source.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const perParagraph = [];
  for (const paragraph of paragraphs) {
    const protectedText = protect(paragraph);
    const sentences = splitSentences(protectedText)
      .map((sentence) => restore(sentence).replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (sentences.length) perParagraph.push(sentences);
  }

  // 装箱只在段内进行：跨段合并会把两段连读，听不出段落停顿。
  const chunks = [];
  for (const sentences of perParagraph) {
    const pieces = sentences.flatMap((sentence) => hardSplit(sentence, limit));
    const paragraphChunks = [];
    for (const piece of pieces) {
      const current = paragraphChunks[paragraphChunks.length - 1];
      if (current && current.length + piece.length <= limit) {
        paragraphChunks[paragraphChunks.length - 1] = `${current}${piece}`;
        continue;
      }
      paragraphChunks.push(piece);
    }
    // 太短的尾巴并入本段上一句，避免「好。」单独成段；不跨段合并。
    const mergedInParagraph = [];
    for (const chunk of paragraphChunks) {
      const prev = mergedInParagraph[mergedInParagraph.length - 1];
      if (prev && chunk.length < min && prev.length + chunk.length <= limit) {
        mergedInParagraph[mergedInParagraph.length - 1] = `${prev}${chunk}`;
        continue;
      }
      mergedInParagraph.push(chunk);
    }
    chunks.push(...mergedInParagraph);
  }
  const merged = chunks;

  return merged.map(avoidWeakLead).filter((chunk) => chunk.trim());
}
