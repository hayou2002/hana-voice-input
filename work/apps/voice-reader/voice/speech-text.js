import {
  replaceOrderedListMarkers,
  selectText,
  stripHostMetadata,
  stripTagBlocks,
} from "./text.js";
import {
  buildStyleInstruction,
  classifyEmotion,
  personaInstruction,
  quirkFor,
  detectScene,
} from "./emotion.js";

export const SPEECH_POLICY_VERSION = 2;
export const EMPHASIS_OPEN = "\uE100";
export const EMPHASIS_CLOSE = "\uE101";
export const TRUNCATION_NOTICE = "后文省略。";

export const DEFAULT_STRATEGY = {
  enabled: true,
  codeMode: "announce",
  technicalMode: "pronoun",
  skipUrls: true,
  skipEmoji: true,
  numberMode: "smart",
  /*
   * 停顿按「正常对话」标定，而不是按「逐句念稿」。
   * 生成式 TTS 本身会在句末自带收尾停顿，再叠加 220ms/80ms 会明显发拖；
   * 120ms/45ms 与真人换气、换句的间隔接近，长段落也不会越读越慢。
   */
  paragraphPauseMs: 120,
  sentencePauseMs: 45,
  emphasis: "moderate",
  // 计划器默认保持原分段；应用配置默认在 store 中开启 reduce。
  breathMode: "natural",
  maxChars: 12000,
};

export const DEFAULT_EMOTION = {
  enabled: true,
  intensity: 1,
  sceneMode: "auto",
};

const CODE_MODES = new Set(["announce", "skip", "read"]);
const TECHNICAL_MODES = new Set(["pronoun", "literal", "skip"]);
const EMPHASIS_MODES = new Set(["off", "moderate", "strong"]);
const BREATH_MODES = new Set(["natural", "reduce", "off"]);
const SCENES = new Set(["chat", "work", "project", "study", "neutral"]);
const SENTENCE_END = new Set([..."。！？；!?;"]);
const CLOSERS = new Set([..."”’」』）】》〉)]}\"'"]);
const PHRASE_END = new Set([..."，、：,:…—"]);
const TOKEN_START = "\uE300";
const TOKEN_END = "\uE301";
const LIST_ITEM_PAUSE_MS = 80;

const EXTRA_INTERNAL_TAGS = [
  "tool",
  "tool_call",
  "tool_use",
  "tool-call",
  "function_call",
  "action",
  "actions",
  "invoke",
];

const FENCED_CODE_RE =
  /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\n]*)\n([\s\S]*?)\n?[ \t]*\2[ \t]*(?=\n|$)/g;
const UNCLOSED_CODE_RE = /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\n]*)\n([\s\S]*)$/g;

const URL_RE =
  /\b(?:https?:\/\/|www\.)[^\s<>"'`，。；！？、）】》)\]}\[\]\u3400-\u9fff]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const WINDOWS_PATH_RE = /(?:[A-Za-z]:\\|\\\\)[^\s<>"'`，。；！？、）】》)\]}\]]+/g;
const UNIX_PATH_RE =
  /\/(?:home|Users|var|usr|etc|opt|mnt|tmp|root|srv|private|Applications|Volumes|workspace)\/[^\s<>"'`，。；！？、）】》)\]}\]]+/gi;
const RELATIVE_PATH_RE =
  /(?<![A-Za-z0-9_.~\/-])(?:(?:~\/|\.{1,2}\/)[A-Za-z0-9_.@+\/-]+|(?=[A-Za-z0-9_.@+\/-]*[A-Za-z])(?:[A-Za-z0-9_.@+-]+\/){2,}[A-Za-z0-9_.@+-]*(?:\.[A-Za-z0-9]{1,8})?)/g;
const UUID_RE = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const CLI_ARG_RE = /(^|[\s（(])--[A-Za-z][A-Za-z0-9_-]*(?:=[^\s，。；！？、）)]*)?/g;
const FUNCTION_CALL_RE =
  /(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\)(?![A-Za-z0-9_$])/g;
const IP_RE = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])/g;
const LOCAL_PORT_RE = /\b(?:localhost|127\.0\.0\.1):\d{2,5}\b/gi;
const VERSION_RE =
  /(?<![\w.])v\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?![\w.])|(?<![\w.])\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?![\w.])/g;
const FILE_NAME_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\.(js|mjs|cjs|jsx|ts|tsx|json|md|markdown|txt|log|py|rb|go|rs|java|kt|kts|c|h|cpp|hpp|cs|php|swift|sh|bash|zsh|ps1|bat|cmd|html|htm|css|scss|sass|less|yml|yaml|toml|ini|conf|env|xml|sql|db|sqlite|zip|tar|gz|rar|7z|png|jpg|jpeg|gif|webp|svg|ico|mp3|wav|ogg|m4a|flac|mp4|mov|webm|pdf|doc|docx|xls|xlsx|ppt|pptx|apk|exe|msi)(?![A-Za-z0-9])/gi;
const SHA_RE = /\b[0-9a-fA-F]{7,40}\b/g;
const BASE64_RE = /(?<![A-Za-z0-9+/])([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/g;
const RANDOM_TOKEN_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;
const LONG_NUMBER_RE = /(?<![A-Za-z0-9])\d{10,}(?![A-Za-z0-9])/g;
const JSON_BLOCK_RE = /\{(?:[^{}]|\{[^{}]*\})*\}|\[(?:[^[\]]|\[[^[\]]*\])*\]/g;

const NATURAL_HEX_WORDS = new Set([
  "accede",
  "beaded",
  "cascade",
  "decade",
  "defaced",
  "facade",
  "faded",
]);

const UNIT_WORDS = ["", "十", "百", "千"];
const GROUP_WORDS = ["", "万", "亿", "兆"];
const DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

function resolveStrategy(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    ...DEFAULT_STRATEGY,
    ...source,
    codeMode: CODE_MODES.has(source.codeMode) ? source.codeMode : DEFAULT_STRATEGY.codeMode,
    technicalMode: TECHNICAL_MODES.has(source.technicalMode)
      ? source.technicalMode
      : DEFAULT_STRATEGY.technicalMode,
    emphasis: EMPHASIS_MODES.has(source.emphasis) ? source.emphasis : DEFAULT_STRATEGY.emphasis,
    breathMode: BREATH_MODES.has(source.breathMode)
      ? source.breathMode
      : DEFAULT_STRATEGY.breathMode,
    maxChars: Number.isFinite(Number(source.maxChars))
      ? Math.max(0, Math.round(Number(source.maxChars)))
      : DEFAULT_STRATEGY.maxChars,
    paragraphPauseMs: Number.isFinite(Number(source.paragraphPauseMs))
      ? Math.max(0, Math.round(Number(source.paragraphPauseMs)))
      : DEFAULT_STRATEGY.paragraphPauseMs,
    sentencePauseMs: Number.isFinite(Number(source.sentencePauseMs))
      ? Math.max(0, Math.round(Number(source.sentencePauseMs)))
      : DEFAULT_STRATEGY.sentencePauseMs,
  };
}

function resolveEmotion(value) {
  const source = value && typeof value === "object" ? value : {};
  const intensity = Math.max(0, Math.min(2, Math.round(Number(source.intensity))));
  return {
    ...DEFAULT_EMOTION,
    ...source,
    intensity: Number.isFinite(intensity) ? intensity : DEFAULT_EMOTION.intensity,
    sceneMode:
      source.sceneMode && source.sceneMode !== "auto"
        ? SCENES.has(source.sceneMode)
          ? source.sceneMode
          : "auto"
        : "auto",
  };
}

function resolveScene(context, emotion) {
  if (emotion.sceneMode !== "auto" && SCENES.has(emotion.sceneMode)) return emotion.sceneMode;
  return detectScene(context);
}

function stripExtraInternalBlocks(input) {
  return stripTagBlocks(stripHostMetadata(input), EXTRA_INTERNAL_TAGS);
}

function codeSummary(language, body) {
  const lang = String(language || "").trim().toLowerCase().split(/\s+/)[0];
  if (lang === "json" || lang === "jsonc") return "一段数据";
  const trimmedBody = String(body || "").replace(/^\n+|\n+$/g, "");
  const lines = trimmedBody ? trimmedBody.split(/\r?\n/).length : 0;
  return lines > 6 ? "一段较长的代码" : "一段代码";
}

function replaceCodeFences(input, codeMode, warnings) {
  const replaceBlock = (prefix, body, language) => {
    if (codeMode === "skip") return prefix;
    if (codeMode === "read") return `${prefix}${body}`;
    return `${prefix}${codeSummary(language, body)}`;
  };

  let text = input.replace(FENCED_CODE_RE, (match, prefix, fence, language, body) =>
    replaceBlock(prefix, body, language),
  );
  text = text.replace(UNCLOSED_CODE_RE, (match, prefix, fence, language, body) => {
    warnings.add("unclosed-code-fence");
    return replaceBlock(prefix, body, language);
  });
  return text;
}

function replaceHtmlCodeBlocks(input, codeMode) {
  return input.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (match, body) => {
    const code = body
      .replace(/<[^>]*>/g, "")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&amp;/gi, "&");
    if (codeMode === "skip") return "\n";
    if (codeMode === "read") return `\n${code}\n`;
    return `\n${codeSummary("", code)}\n`;
  });
}

function replaceImages(input) {
  return input.replace(/!\[([^\]]*)\]\([^)]*\)/g, (match, alt) => alt.trim());
}

function replaceHtmlImages(input) {
  return input.replace(/<img\b[^>]*>/gi, (tag) => {
    const match = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const alt = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
    return alt.trim();
  });
}

function replaceHtmlTables(input) {
  return input.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (table) => {
    const rows = table.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    const headerCells = rows[0]?.match(/<t[hd]\b[^>]*>/gi) || [];
    const columns = headerCells.length;
    const rowCount = Math.max(0, rows.length - 1);
    return columns ? `\n一张${columns}列的表格，共${rowCount}行\n` : "\n一张表格\n";
  });
}

function replaceMarkdownLinks(input) {
  return input.replace(/\[([^\]]*)\]\([^)]*\)/g, (match, label) => label);
}

function normalizeHtmlBlocks(input) {
  return input
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(
      /<\/(?:p|div|li|ul|ol|h[1-6]|section|article|blockquote|tr)\s*>/gi,
      "\n",
    )
    .replace(
      /<(?:p|div|li|ul|ol|h[1-6]|section|article|blockquote|tr)\b[^>]*>/gi,
      "\n",
    );
}

function tableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function replaceTables(input) {
  const lines = input.split(/\r?\n/);
  const output = [];

  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index];
    const separator = lines[index + 1];
    if (!header?.includes("|") || !separator || !tableSeparator(separator)) {
      output.push(header);
      continue;
    }

    const columns = tableCells(header).length;
    let rowCount = 0;
    let cursor = index + 2;
    while (cursor < lines.length && lines[cursor].includes("|") && lines[cursor].trim()) {
      rowCount += 1;
      cursor += 1;
    }
    output.push(`一张${columns}列的表格，共${rowCount}行`);
    index = cursor - 1;
  }

  return output.join("\n");
}

function createTokenStore() {
  const items = [];
  return {
    add(item) {
      const index = items.push(item) - 1;
      return `${TOKEN_START}${index.toString(36)}${TOKEN_END}`;
    },
    finalize(text, strategy) {
      return text.replace(
        new RegExp(`${TOKEN_START}([0-9a-z]+)${TOKEN_END}`, "g"),
        (match, index) => {
          const item = items[Number.parseInt(index, 36)];
          return item ? resolveToken(item, strategy) : "";
        },
      );
    },
  };
}

function tokenWithTrailingPunctuation(store, type, value) {
  const trailing = /[.,;:!?)\]}>]+$/.exec(value)?.[0] || "";
  const core = trailing ? value.slice(0, -trailing.length) : value;
  if (!core) return value;
  return `${store.add({ type, value: core })}${trailing}`;
}

function protectInlineCode(input, store, codeMode, selectionMode) {
  return input.replace(/`([^`\n]+)`/g, (match, body) => {
    if (codeMode === "skip" || selectionMode === "nonCode") return "";
    return store.add({ type: "inline-code", value: body });
  });
}

function looksLikeJson(value) {
  const text = value.trim();
  if (text.startsWith("{")) return /["'][^"']+["']\s*:/.test(text);
  if (text.startsWith("[")) {
    return /^\s*\[\s*(?:["'\d[{]|-\d)/.test(text) && /,/.test(text);
  }
  return false;
}

function protectTechnical(input, store) {
  let text = input.replace(JSON_BLOCK_RE, (match) =>
    looksLikeJson(match) ? store.add({ type: "json", value: match }) : match,
  );

  text = text.replace(URL_RE, (match) =>
    tokenWithTrailingPunctuation(store, "url", match),
  );
  text = text.replace(EMAIL_RE, (match) => store.add({ type: "email", value: match }));
  text = text.replace(WINDOWS_PATH_RE, (match) =>
    tokenWithTrailingPunctuation(store, "path", match),
  );
  text = text.replace(UNIX_PATH_RE, (match) =>
    tokenWithTrailingPunctuation(store, "path", match),
  );
  text = text.replace(RELATIVE_PATH_RE, (match) =>
    tokenWithTrailingPunctuation(store, "relative-path", match),
  );
  text = text.replace(UUID_RE, (match) => store.add({ type: "uuid", value: match }));
  text = text.replace(CLI_ARG_RE, (match, prefix) =>
    `${prefix}${store.add({ type: "cli", value: match.slice(prefix.length) })}`,
  );
  text = text.replace(FUNCTION_CALL_RE, (match, name) =>
    store.add({ type: "function", value: name, raw: match }),
  );
  text = text.replace(IP_RE, (match) => {
    const host = match.split(":")[0];
    if (host.split(".").some((part) => Number(part) > 255)) return match;
    return store.add({ type: "ip", value: match });
  });
  text = text.replace(LOCAL_PORT_RE, (match) => store.add({ type: "ip", value: match }));
  text = text.replace(VERSION_RE, (match, offset, whole) => {
    const before = whole.slice(Math.max(0, offset - 12), offset);
    const labelled = /(?:版本号?|version)\s*[:：]?\s*$/i.test(before);
    return store.add({ type: "version", value: match, omitLabel: labelled });
  });
  text = text.replace(FILE_NAME_RE, (match) => store.add({ type: "filename", value: match }));
  // 「提交号 a1b2c3d」整体替换一次，避免留下标签再补一个「提交号」。
  text = text.replace(/(提交号\s*[:：]?\s*)([0-9a-fA-F]{7,40})/g, (match, label, hash) => {
    if (NATURAL_HEX_WORDS.has(hash.toLowerCase())) return match;
    if (!/[a-f]/i.test(hash)) return match;
    return store.add({ type: "sha", value: hash });
  });
  text = text.replace(SHA_RE, (match, offset, whole) => {
    const lower = match.toLowerCase();
    if (NATURAL_HEX_WORDS.has(lower)) return match;
    const before = whole.slice(Math.max(0, offset - 20), offset);
    const explicit = /(?:commit|sha|提交|哈希|revision)\s*[:：]?\s*$/i.test(before);
    // 纯数字不是哈希：7 位以上数字交给长数字规则，避免把订单号读成提交号。
    if (!explicit && !/[a-f]/i.test(match)) return match;
    const type = explicit || match.length <= 15 || match.length === 40 ? "sha" : "long-token";
    return store.add({ type, value: match });
  });
  text = text.replace(LONG_NUMBER_RE, (match) =>
    store.add({ type: "long-number", value: match }),
  );
  text = text.replace(BASE64_RE, (match) =>
    looksLikeRandomToken(match)
      ? store.add({ type: "long-token", value: match })
      : match,
  );
  text = text.replace(RANDOM_TOKEN_RE, (match) =>
    looksLikeRandomToken(match)
      ? store.add({ type: "long-token", value: match })
      : match,
  );
  return text;
}

function looksLikeRandomToken(value) {
  if (value.length < 16) return false;
  const compact = value.replace(/[^A-Za-z0-9]/g, "");
  if (compact.length < 12) return false;
  if (/[+/=]/.test(value)) return true;
  if (/\d/.test(compact) && /[A-Za-z]/.test(compact)) return true;
  if (compact.length >= 16 && /[A-Z]/.test(compact) && /[a-z]/.test(compact)) return true;
  if (compact.length >= 16 && !/[aeiouy]/i.test(compact)) return true;
  if (
    compact.length >= 16 &&
    /^(?:abcdefghijklmnop|qwertyuiop|asdfghjkl|zxcvbnm)/i.test(compact)
  ) {
    return true;
  }
  return false;
}

function versionReading(value, { omitLabel = false } = {}) {
  const core = value.replace(/^v/i, "");
  const [base, ...prerelease] = core.split("-");
  const suffix = prerelease.join(" ").replace(/[.-]+/g, " ").trim();
  return `${omitLabel ? "" : "版本 "}${base}${suffix ? ` ${suffix}` : ""}`.trim();
}

function fileReading(value) {
  const base = value.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
  return `${base || "一个"} 文件`;
}

function relativePathReading(value) {
  const parts = String(value || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]+/)
    .filter(Boolean);
  const last = parts[parts.length - 1] || "";
  if (last && last !== "." && last !== ".." && last !== "~" && /\.[A-Za-z0-9]{1,8}$/.test(last)) {
    return `路径 ${fileReading(last)}`;
  }
  return "路径";
}

function resolveToken(item, strategy) {
  if (item.type === "url") return strategy.skipUrls ? "链接" : item.value;
  if (item.type === "email") return strategy.skipUrls ? "邮箱地址" : item.value;
  if (item.type === "inline-code") {
    if (strategy.technicalMode === "skip") {
      return item.value.replace(FUNCTION_CALL_RE, "");
    }
    if (strategy.technicalMode === "literal") return item.value;
    return item.value.replace(FUNCTION_CALL_RE, (match, name) => `函数 ${name}`);
  }
  if (item.type === "function") {
    if (strategy.technicalMode === "literal") return item.raw;
    if (strategy.technicalMode === "skip") return "";
    return `函数 ${item.value}`;
  }
  if (strategy.technicalMode === "literal") return item.value;
  if (strategy.technicalMode === "skip") return "";

  switch (item.type) {
    case "json":
      return "一段数据";
    case "path":
      return "路径";
    case "relative-path":
      return relativePathReading(item.value);
    case "uuid":
      return "编号";
    case "cli":
      return "一个参数";
    case "ip":
      return "IP 地址";
    case "version":
      return versionReading(item.value, { omitLabel: item.omitLabel === true });
    case "filename":
      return fileReading(item.value);
    case "sha":
      return "提交号";
    case "long-token":
      return "一段标识";
    case "long-number":
      return "编号";
    default:
      return item.value;
  }
}

function convertEmphasis(input, mode) {
  let text = input
    .replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, (match, body) =>
      mode === "off" ? body : `${EMPHASIS_OPEN}${body}${EMPHASIS_CLOSE}`,
    )
    .replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, (match, body) =>
      mode === "off" ? body : `${EMPHASIS_OPEN}${body}${EMPHASIS_CLOSE}`,
    );

  if (/<strong\b|<b\b/i.test(text)) {
    text = text.replace(/<\/?strong\b[^>]*>|<\/?b\b[^>]*>/gi, "");
  }

  text = text
    .replace(/\*\*(?!\s)([\s\S]*?\S)\*\*/g, (match, body) =>
      mode === "off" ? body : `${EMPHASIS_OPEN}${body}${EMPHASIS_CLOSE}`,
    )
    .replace(/__(?!\s)([\s\S]*?\S)__/g, (match, body) =>
      mode === "off" ? body : `${EMPHASIS_OPEN}${body}${EMPHASIS_CLOSE}`,
    );
  return text;
}

function selectParagraphs(input, selectionMode) {
  const blocks = input.split(/\n{2,}/);
  const selected = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    if (selectionMode === "fullText") {
      const lines = block
        .split(/\n/)
        .map((line) => selectText(line, selectionMode))
        .filter(Boolean);
      if (lines.length) selected.push(lines.join("\n"));
    } else {
      const value = selectText(block, selectionMode);
      if (value) selected.push(value);
    }
  }
  return selected.join("\n\n");
}

function stripEmoji(input) {
  return input
    .replace(
      /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]+/gu,
      "",
    )
    .replace(
      /[（(][^（）()\n]{0,20}(?:ω|∀|≧|≦|▽|△|°|´|｀|・|益|ㅂ|ㅅ)[^（）()\n]{0,20}[）)]/g,
      "",
    )
    .replace(
      /[（(]\s*(?:\^[._-]?[\^oO]|[Tt][._-][Tt]|[Oo][._-][Oo]|[;:][-_]?[DDPp)])\s*[）)]/g,
      "",
    );
}

function cleanMarkdown(input) {
  let text = replaceOrderedListMarkers(input)
    .replace(/\r\n?/g, "\n")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, " 和 ")
    .replace(/&lt;/gi, " ")
    .replace(/&gt;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~`]{1,3}/g, "")
    .replace(/\|/g, " ");

  text = text
    .split("\n")
    .filter((line) => {
      const compact = line.trim();
      return !compact || /[A-Za-z0-9０-９\u3400-\u9fff]/.test(compact);
    })
    .join("\n");

  return text.replace(/^\s*(?:[-—_=*]\s*){3,}$/gm, "");
}

function integerToChinese(value) {
  const number = Math.trunc(Number(value));
  if (!Number.isSafeInteger(number) || number < 0) return DIGITS.map(() => "").join("");
  if (number === 0) return "零";
  if (number >= 10 && number < 20) return `十${number === 10 ? "" : DIGITS[number % 10]}`;

  const groups = [];
  let rest = number;
  while (rest > 0) {
    groups.push(rest % 10000);
    rest = Math.floor(rest / 10000);
  }

  let output = "";
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
    const group = groups[groupIndex];
    if (group === 0) {
      if (output && !output.endsWith("零")) output += "零";
      continue;
    }
    if (output && group < 1000 && !output.endsWith("零")) output += "零";

    let part = "";
    let zeroPending = false;
    for (let position = 3; position >= 0; position -= 1) {
      const digit = Math.floor(group / 10 ** position) % 10;
      if (digit === 0) {
        if (part) zeroPending = true;
        continue;
      }
      if (zeroPending) {
        part += "零";
        zeroPending = false;
      }
      part += `${DIGITS[digit]}${UNIT_WORDS[position]}`;
    }
    output += `${part}${GROUP_WORDS[groupIndex]}`;
  }
  return output.replace(/零+$/g, "");
}

function digitReading(value) {
  return [...String(value)].map((digit) => DIGITS[Number(digit)]).join("");
}

function numberReading(value) {
  const text = String(value);
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [integer, fraction] = unsigned.split(".");
  const integerPart = integerToChinese(integer);
  const fractionPart = fraction ? digitReading(fraction) : "";
  return `${negative ? "负" : ""}${integerPart}${fraction ? `点${fractionPart}` : ""}`;
}

function normalizeDates(input) {
  return input.replace(
    /(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/g,
    (match, year, month, day) =>
      `${digitReading(year)}年${integerToChinese(month)}月${integerToChinese(day)}日`,
  );
}

function normalizeTimes(input) {
  return input.replace(
    /(?<!\d)([01]?\d|2[0-3])[:：]([0-5]\d)(?!\d)/g,
    (match, hour, minute) => {
      const minuteText =
        Number(minute) === 0
          ? "整"
          : Number(minute) < 10
            ? `零${DIGITS[Number(minute)]}分`
            : `${integerToChinese(minute)}分`;
      return `${integerToChinese(hour)}点${minuteText}`;
    },
  );
}

function normalizeNumbers(input) {
  let text = input
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/．/g, ".")
    .replace(/(\d)－(?=\d)/g, "$1-")
    .replace(/(\d)，(?=\d{3}(?:\D|$))/g, "$1,");
  text = normalizeDates(text);
  text = normalizeTimes(text);
  text = text.replace(
    /(?<![\w.])(-?\d+(?:\.\d+)?)\s*[%％]/g,
    (match, value) => {
      if (value.startsWith("-")) return `负百分之${numberReading(value.slice(1))}`;
      return `百分之${numberReading(value)}`;
    },
  );
  text = text.replace(
    /(-?\d+(?:\.\d+)?)\s*(?:°C|℃|摄氏度)/gi,
    (match, value) => {
      if (value.startsWith("-")) return `零下${numberReading(value.slice(1))}摄氏度`;
      return `${numberReading(value)}摄氏度`;
    },
  );
  text = text.replace(
    /\b(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB|B)\b/gi,
    (match, value, unit) => {
      const reading = {
        B: "字节",
        KB: "千字节",
        MB: "兆",
        GB: "吉字节",
        TB: "太字节",
      }[unit.toUpperCase()];
      return `${numberReading(value)}${reading}`;
    },
  );
  text = text.replace(
    /\b(\d+(?:\.\d+)?)\s*(ms|s)\b/gi,
    (match, value, unit) => `${numberReading(value)}${unit.toLowerCase() === "ms" ? "毫秒" : "秒"}`,
  );
  text = text.replace(
    /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g,
    (match) => numberReading(match.replace(/,/g, "")),
  );
  text = text.replace(
    /(?<![\w.])(\d+\.\d+)(?![\w.])/g,
    (match) => numberReading(match),
  );
  return text;
}

function cleanupWhitespace(input) {
  let text = input
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+([，。！？；：、])/g, "$1")
    .replace(/([（【])\s+/g, "$1")
    .replace(/\s+([）】])/g, "$1")
    .trim();

  text = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

function extractEmphasis(input) {
  let text = "";
  const ranges = [];
  const open = [];
  let unmatched = false;

  for (const char of input) {
    if (char === EMPHASIS_OPEN) {
      open.push(text.length);
      continue;
    }
    if (char === EMPHASIS_CLOSE) {
      const start = open.pop();
      if (start === undefined) {
        unmatched = true;
        continue;
      }
      if (text.length > start) ranges.push({ start, end: text.length });
      continue;
    }
    text += char;
  }
  if (open.length) unmatched = true;

  const trimmed = [];
  for (const range of ranges.sort((left, right) => left.start - right.start)) {
    let { start, end } = range;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (start >= end) continue;
    const previous = trimmed[trimmed.length - 1];
    if (previous && start <= previous.end) {
      previous.end = Math.max(previous.end, end);
    } else {
      trimmed.push({ start, end });
    }
  }

  return { text, ranges: trimmed, unmatched };
}

function truncationCut(text, budget) {
  if (budget <= 0) return 0;
  let sentence = -1;
  let phrase = -1;
  let space = -1;

  for (let index = 0; index < budget && index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1] || "";
    const previous = text[index - 1] || "";
    const isSentence =
      SENTENCE_END.has(char) ||
      (char === "." &&
        !/\d/.test(previous) &&
        !/\d/.test(next) &&
        (index + 1 === text.length || /\s/.test(next)));
    if (isSentence) {
      let end = index + 1;
      while (end < budget && CLOSERS.has(text[end])) end += 1;
      sentence = Math.max(sentence, end);
    }
    if (PHRASE_END.has(char)) phrase = Math.max(phrase, index + 1);
    if (/\s/.test(char)) space = Math.max(space, index + 1);
  }

  // 句末太靠前（不足预算一半）时退到逗号/空格，避免为了一个句号丢掉大半段。
  const minimum = Math.max(1, Math.floor(budget / 2));
  if (sentence >= minimum) return sentence;
  if (phrase >= minimum) return phrase;
  if (space >= minimum) return space;
  if (sentence > 0) return sentence;
  if (phrase > 0) return phrase;
  if (space > 0) return space;

  let cut = budget;
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut -= 1;
  return Math.max(0, cut);
}

function truncateSpeech(text, ranges, maxChars) {
  const limit = Math.max(0, Math.round(Number(maxChars)));
  if (text.length <= limit) return { text, ranges, truncated: false };
  if (limit === 0) return { text: "", ranges: [], truncated: true };

  // 给「，后文省略。」预留位置，保证结果不超过 maxChars。
  const reserve = TRUNCATION_NOTICE.length + 1;
  const budget = Math.max(1, limit - reserve);
  let cut = truncationCut(text, budget);
  if (cut <= 0) cut = Math.min(limit, budget);
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut -= 1;

  const shortened = text
    .slice(0, cut)
    .replace(/\s+$/g, "")
    .replace(/[，、：,:;；\s]+$/g, "");
  const needsSeparator = shortened.length > 0 && !/[。！？；.!?;]$/.test(shortened);
  const suffix = needsSeparator ? `，${TRUNCATION_NOTICE}` : TRUNCATION_NOTICE;
  const trimmedBySuffix = limit - shortened.length - suffix.length;
  const safeShortened = trimmedBySuffix < 0
    ? shortened.slice(0, Math.max(0, shortened.length + trimmedBySuffix))
    : shortened;
  const finalSuffix = safeShortened.length > 0 && !/[。！？；.!?;]$/.test(safeShortened)
    ? `，${TRUNCATION_NOTICE}`
    : TRUNCATION_NOTICE;
  return {
    text: `${safeShortened}${finalSuffix}`.slice(0, limit),
    ranges: ranges
      .filter((range) => range.start < safeShortened.length)
      .map((range) => ({
        start: range.start,
        end: Math.min(range.end, safeShortened.length),
      }))
      .filter((range) => range.start < range.end),
    truncated: true,
  };
}

export function normalizeForSpeech(
  raw,
  {
    selectionMode = "fullText",
    strategy = DEFAULT_STRATEGY,
    emotion = DEFAULT_EMOTION,
    context = {},
  } = {},
) {
  const resolvedStrategy = resolveStrategy(strategy);
  const resolvedEmotion = resolveEmotion(emotion);
  const scene = resolveScene(context, resolvedEmotion);
  const warnings = new Set();
  const strategyEnabled = resolvedStrategy.enabled !== false;

  // 内部块永远不读；其余清理只在「启用文本清理」时执行。
  let text = stripExtraInternalBlocks(String(raw ?? ""));
  let emphasis = { text, ranges: [], unmatched: false };

  if (strategyEnabled) {
    const codeMode = selectionMode === "fullText" ? resolvedStrategy.codeMode : "skip";
    text = replaceCodeFences(text, codeMode, warnings);
    text = replaceHtmlCodeBlocks(text, codeMode);
    text = replaceHtmlTables(text);
    text = replaceImages(text);
    text = replaceHtmlImages(text);
    text = replaceMarkdownLinks(text);
    text = replaceTables(text);
    text = normalizeHtmlBlocks(text);

    const tokens = createTokenStore();
    text = protectInlineCode(text, tokens, codeMode, selectionMode);
    text = protectTechnical(text, tokens);
    text = convertEmphasis(text, resolvedStrategy.emphasis);
    if (resolvedStrategy.skipEmoji) text = stripEmoji(text);
    text = selectParagraphs(text, selectionMode);
    text = cleanMarkdown(text);
    text = tokens.finalize(text, resolvedStrategy);
    text = text.replace(new RegExp(`${TOKEN_START}[0-9a-z]+${TOKEN_END}`, "g"), "");

    if (resolvedStrategy.skipEmoji) text = stripEmoji(text);
    if (resolvedStrategy.numberMode !== "literal") text = normalizeNumbers(text);
    text = cleanupWhitespace(text);

    emphasis = extractEmphasis(text);
    if (emphasis.unmatched) warnings.add("unbalanced-emphasis");
    text = emphasis.text;
    if (resolvedStrategy.emphasis === "off") emphasis.ranges.length = 0;
  } else {
    if (selectionMode !== "fullText") text = selectText(text, selectionMode);
    text = cleanupWhitespace(text);
    emphasis = { text, ranges: [], unmatched: false };
  }

  const truncated = truncateSpeech(
    text,
    emphasis.ranges,
    resolvedStrategy.maxChars,
  );
  text = truncated.text;
  if (truncated.truncated) warnings.add("text-truncated");
  if (!text) warnings.add("empty-after-filter");

  return {
    text,
    scene,
    emphasisRanges: truncated.ranges,
    warnings: [...warnings],
  };
}

function chooseCut(text, start, hardEnd, minimum) {
  let paragraph = -1;
  let sentence = -1;
  let phrase = -1;
  let space = -1;
  const longEnough = (end) => {
    let trimmedEnd = end;
    while (trimmedEnd > start && /\s/.test(text[trimmedEnd - 1])) trimmedEnd -= 1;
    return trimmedEnd - start >= Math.min(minimum, hardEnd - start);
  };

  for (let index = start; index < hardEnd; index += 1) {
    const char = text[index];
    if (char === "\n") {
      let end = index + 1;
      if (text[index + 1] === "\n") end += 1;
      end = Math.min(end, hardEnd);
      paragraph = Math.max(paragraph, end);
    }

    const next = text[index + 1] || "";
    const previous = text[index - 1] || "";
    const isSentence =
      SENTENCE_END.has(char) ||
      (char === "." &&
        !/\d/.test(previous) &&
        !/\d/.test(next) &&
        (index + 1 === text.length || /\s/.test(next)));
    if (isSentence) {
      let end = index + 1;
      while (end < hardEnd && CLOSERS.has(text[end])) end += 1;
      if (longEnough(end)) sentence = Math.max(sentence, end);
    }

    if (PHRASE_END.has(char) && longEnough(index + 1)) {
      phrase = Math.max(phrase, index + 1);
    }
    if (/\s/.test(char) && longEnough(index + 1)) {
      space = Math.max(space, index + 1);
    }
  }

  if (paragraph > 0) return paragraph;
  if (sentence > 0) return sentence;
  if (phrase > 0) return phrase;
  if (space > 0) return space;

  let cut = hardEnd;
  if (cut > start && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut -= 1;
  return Math.max(start + 1, cut);
}

function boundaryType(raw) {
  if (/\n{2,}$/.test(raw)) return "paragraph";
  if (/\n$/.test(raw)) return "list";
  const trimmed = raw.trim().replace(/[”’」』）】》〉)\]}"']+$/g, "");
  const last = trimmed[trimmed.length - 1] || "";
  if (SENTENCE_END.has(last) || last === ".") return "sentence";
  if (PHRASE_END.has(last)) return "phrase";
  return "soft";
}

function buildChunkSpans(text, { firstMaxChars, maxChunkChars, hardMaxChars, strategy }) {
  const hardMax = Math.max(1, Math.min(positiveInteger(hardMaxChars, 220), 2000));
  const restMax = Math.min(positiveInteger(maxChunkChars, 140), hardMax);
  const firstMax = Math.min(positiveInteger(firstMaxChars, 48), restMax);
  const chunks = [];
  let cursor = 0;

  while (cursor < text.length) {
    let start = cursor;
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;

    const limit = chunks.length === 0 ? firstMax : restMax;
    const hardEnd = Math.min(text.length, start + limit);
    const end =
      hardEnd >= text.length
        ? text.length
        : chooseCut(text, start, hardEnd, Math.min(10, limit));
    const raw = text.slice(start, end);
    const value = raw.trim();
    if (!value) {
      cursor = Math.max(end, cursor + 1);
      continue;
    }

    chunks.push({
      text: value,
      start,
      end,
      type: boundaryType(raw),
    });
    cursor = end;
  }

  return chunks.map((chunk, index) => {
    const last = index === chunks.length - 1;
    const pauseAfterMs = last
      ? 0
      : chunk.type === "paragraph"
        ? strategy.paragraphPauseMs
        : chunk.type === "list"
          ? LIST_ITEM_PAUSE_MS
          : chunk.type === "sentence"
            ? strategy.sentencePauseMs
            : chunk.type === "phrase"
              ? Math.max(0, Math.round(strategy.sentencePauseMs / 2))
              : 0;
    return {
      text: chunk.text,
      start: chunk.start,
      end: chunk.end,
      pauseAfterMs,
    };
  });
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.floor(number)) : fallback;
}

function joinSpeechText(left, right) {
  if (!left) return right;
  if (!right) return left;
  // 中文和已有标点直接相接；英文相邻词才补一个空格。
  if (/[\u3400-\u9fff，。！？；：、…—]$/.test(left) || /^[\u3400-\u9fff，。！？；：、…—]/.test(right)) {
    return left + right;
  }
  return `${left} ${right}`;
}

/**
 * 短句连续送入同一个 TTS 请求，减少每个分段起始处的吸气声。
 * 只在合并后不超过单次上限时合并；段落边界保留，避免把结构读成一大段。
 */
function mergeSpansForBreath(spans, maxChars) {
  const merged = [];
  for (const span of spans) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      span.type !== "paragraph" &&
      previous.type !== "paragraph" &&
      previous.text.length + span.text.length + 1 <= maxChars
    ) {
      previous.text = joinSpeechText(previous.text, span.text);
      previous.end = span.end;
      previous.type = span.type;
      previous.pauseAfterMs = span.pauseAfterMs;
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

export function planSpeech(
  raw,
  {
    selectionMode = "fullText",
    strategy = DEFAULT_STRATEGY,
    emotion = DEFAULT_EMOTION,
    persona = null,
    quirkMode = "off",
    context = {},
    maxChunkChars = 140,
    firstMaxChars = 32,
    hardMaxChars = 220,
  } = {},
) {
  const resolvedStrategy = resolveStrategy(strategy);
  const resolvedEmotion = resolveEmotion(emotion);
  const normalized = normalizeForSpeech(raw, {
    selectionMode,
    strategy: resolvedStrategy,
    emotion: resolvedEmotion,
    context,
  });
  const builtSpans = buildChunkSpans(normalized.text, {
    firstMaxChars,
    maxChunkChars,
    hardMaxChars,
    strategy: resolvedStrategy,
  });
  const spans = resolvedStrategy.breathMode === "reduce"
    ? [
        /* 第一段保持短切，先把声音尽快送出去；换气合并只处理后面的段。 */
        ...builtSpans.slice(0, 1),
        ...mergeSpansForBreath(
          builtSpans.slice(1),
          Math.max(40, positiveInteger(maxChunkChars, 100)),
        ),
      ]
    : builtSpans;
  const warnings = [...normalized.warnings];
  const emotionIntensity = resolvedEmotion.enabled ? resolvedEmotion.intensity : 0;
  const emotionInstructionsEnabled =
    resolvedStrategy.enabled !== false && resolvedEmotion.enabled;
  const emotionHistory = [];

  const chunks = spans.map((span, index) => {
    const classified = classifyEmotion(span.text, {
      scene: normalized.scene,
      intensity: emotionIntensity,
      index,
      history: emotionHistory,
    });
    emotionHistory.push({ emotion: classified.emotion, intensity: classified.intensity });
    const emphasis = normalized.emphasisRanges.some(
      (range) => range.start < span.end && range.end > span.start,
    );
    const quirk = quirkFor({
      mode: quirkMode,
      scene: normalized.scene,
      emotion: classified.emotion,
      index,
      intensity: classified.intensity,
    });
    const instruction =
      emotionInstructionsEnabled && classified.intensity > 0
        ? buildStyleInstruction({
            scene: normalized.scene,
            emotion: classified.emotion,
            intensity: classified.intensity,
            emphasis,
            pauseAfterMs: span.pauseAfterMs,
            persona,
            quirk,
          })
        : personaInstruction(persona);
    return {
      index,
      text: span.text,
      chars: span.text.length,
      emotion: classified.emotion,
      intensity: classified.intensity,
      quirk: quirk.mode,
      emphasis,
      style:
        resolvedEmotion.enabled && classified.intensity > 0
          ? `${normalized.scene}/${classified.emotion}/${classified.intensity}`
          : "",
      instruction,
      pauseAfterMs: span.pauseAfterMs,
    };
  });

  const chunkChars = chunks.reduce((sum, chunk) => sum + chunk.chars, 0);
  const droppedChars = normalized.text.length - chunkChars;
  const charsAccountedFor = chunkChars + droppedChars === normalized.text.length;
  const stats = {
    inputChars: String(raw ?? "").length,
    normalizedChars: normalized.text.length,
    chunkCount: chunks.length,
    chunkChars,
    droppedChars,
    charsAccountedFor,
    firstChunkChars: chunks[0]?.chars || 0,
    maxChunkChars: chunks.reduce((max, chunk) => Math.max(max, chunk.chars), 0),
    maxAllowedChars: Math.min(
      positiveInteger(maxChunkChars, 140),
      Math.max(positiveInteger(hardMaxChars, 220), 0),
    ),
    strongEmotionChunks: chunks.filter((chunk) => chunk.intensity >= 2).length,
    truncated: warnings.includes("text-truncated"),
  };

  return {
    ok: true,
    text: normalized.text,
    scene: normalized.scene,
    chunks,
    stats,
    warnings: [...new Set(warnings)],
  };
}
