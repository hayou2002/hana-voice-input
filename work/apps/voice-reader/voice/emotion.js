export const EMOTIONS = [
  "neutral",
  "warm",
  "cheerful",
  "serious",
  "concerned",
  "curious",
  "calm",
];

const SCENES = new Set(["chat", "work", "project", "study", "neutral"]);

const STRONG_QUOTA_BY_SCENE = {
  chat: 3,
  study: 3,
  work: 2,
  project: 2,
  neutral: 2,
};
const STRONG_HISTORY_WINDOW = 4;

const SCENE_LABELS = {
  chat: "闲聊",
  work: "工作",
  project: "项目",
  study: "学习",
  neutral: "通用",
};

const SCENE_DIRECTIONS = {
  chat: "自然、放松，语速略慢",
  work: "清晰、稳定，少夸张",
  project: "平稳、专业，段落清楚",
  study: "耐心、鼓励，重点清楚",
  neutral: "中性偏温暖，自然清楚",
};

const EMOTION_LABELS = {
  neutral: "中性",
  warm: "温暖",
  cheerful: "轻快",
  serious: "严肃",
  concerned: "关切",
  curious: "好奇",
  calm: "平稳",
};

const EMOTION_DIRECTIONS = {
  neutral: "平稳陈述",
  warm: "亲切柔和",
  cheerful: "轻快明亮",
  serious: "沉稳明确",
  concerned: "放慢一点，表达关切",
  curious: "带一点探索感",
  calm: "平稳克制",
};

const STUDY_RE =
  /(备考|复习|学习|课程|教材|题目|错题|知识点|教招|考试|数学|作业|\bstudy\b|\bexam\b|\brevision\b|\bhomework\b|\bquiz\b|\blesson\b|\bcourse\b|\btutor\b)/i;
const CHAT_RE =
  /(闲聊|聊天|聊一聊|陪伴|语音对话|早安|晚安|问候|随便聊|\bchat\b|\bcasual\b|\bcompanion\b|\bhello\b|\bgreeting\b|\bsmalltalk\b)/i;
const WORK_RE =
  /(工作|办公|任务|代码|开发|修复|调试|部署|运维|审查|交付|清单|\bdesk\b|\bwork\b|\btask\b|\bcode\b|\bcoding\b|\bdebug\b|\bdeploy\b|\bops\b|\breview\b|\btodo\b|\bchecklist\b)/i;
const PROJECT_RE =
  /(项目|工程|仓库|长程|持续迭代|\bproject\b|\brepository\b|\brepo\b|\bworkspace\b|\bcodebase\b|\bfeature\b|\bbranch\b|\bmilestone\b)/i;
const PROJECT_PATH_RE =
  /(^|[/\\])(projects?|repos?|repositories|workspaces?|worktrees?)([/\\]|$)/i;
const CHAT_PATH_RE = /(^|[/\\])(chats?|conversations?|messages?)([/\\]|$)/i;
const WORK_PATH_RE = /(^|[/\\])(work|desk|ops|工作|办公)([/\\]|$)/i;

const EXPLICIT_RULES = [
  {
    emotion: "serious",
    phrases: [
      ["警告", 5],
      ["危险", 5],
      ["小心", 4],
      ["不要", 3],
      ["别删", 4],
      ["不能", 3],
      ["千万", 3],
      ["删除", 2],
      ["重要", 4],
      ["必须", 4],
      ["注意", 3],
      ["安全", 3],
      ["风险", 3],
      ["严重", 4],
      ["谨慎", 3],
      ["禁止", 4],
      ["warning", 5],
      ["danger", 5],
      ["important", 4],
      ["must", 3],
      ["attention", 3],
      ["security", 3],
      ["risk", 3],
    ],
  },
  {
    emotion: "concerned",
    phrases: [
      ["抱歉", 4],
      ["对不起", 4],
      ["遗憾", 4],
      ["担心", 3],
      ["失败", 4],
      ["出错", 4],
      ["故障", 4],
      ["难受", 3],
      ["焦虑", 3],
      ["坏了", 3],
      ["sorry", 4],
      ["concern", 3],
      ["worry", 3],
      ["fail", 4],
      ["error", 4],
      ["afraid", 3],
    ],
  },
  {
    emotion: "cheerful",
    phrases: [
      ["太好了", 5],
      ["好消息", 5],
      ["恭喜", 4],
      ["哈哈", 4],
      ["开心", 4],
      ["高兴", 4],
      ["真棒", 4],
      ["棒极了", 5],
      ["成功", 3],
      ["完成", 3],
      ["搞定", 4],
      ["可以了", 3],
      ["great", 3],
      ["awesome", 4],
      ["happy", 3],
      ["congrat", 4],
      ["good news", 5],
      ["haha", 4],
    ],
  },
  {
    emotion: "warm",
    phrases: [
      ["别担心", 6],
      ["不用担心", 6],
      ["别怕", 5],
      ["有我在", 6],
      ["我在", 4],
      ["慢慢来", 5],
      ["辛苦了", 5],
      ["抱抱", 5],
      ["早安", 4],
      ["午安", 4],
      ["晚安", 4],
      ["你好", 3],
      ["陪伴", 3],
      ["温暖", 3],
      ["good morning", 4],
      ["good night", 4],
      ["hello", 3],
      ["take your time", 5],
      ["here with you", 6],
    ],
  },
  {
    emotion: "curious",
    phrases: [
      ["为什么", 4],
      ["怎么", 3],
      ["是否", 3],
      ["要不要", 3],
      ["可以吗", 3],
      ["试试", 3],
      ["探索", 4],
      ["想知道", 4],
      ["问题", 2],
      ["why", 4],
      ["how", 2],
      ["whether", 3],
      ["curious", 4],
      ["explore", 3],
      ["wonder", 3],
    ],
  },
  {
    emotion: "calm",
    phrases: [
      ["总结", 4],
      ["步骤", 4],
      ["说明", 3],
      ["分析", 3],
      ["首先", 3],
      ["其次", 3],
      ["最后", 2],
      ["结论", 4],
      ["概述", 4],
      ["流程", 3],
      ["代码", 3],
      ["表格", 3],
      ["summary", 4],
      ["step", 3],
      ["explain", 3],
      ["analysis", 3],
      ["conclusion", 4],
    ],
  },
];

const HAPPY_EMOJI =
  /(?:😊|😄|😁|😀|🙂|😃|😆|😂|🤣|😹|🤗|😉|😍|🥳|🎉|✨|😎|🤩|👍|🙌|💪)/u;
const SAD_EMOJI = /(?:😢|😭|😞|😔|😟|🥺|😩|😫|😖|☹|💔)/u;
const CURIOUS_EMOJI = /(?:🤔|🧐|🤨|❓|❔|😮|😲)/u;
const WARM_EMOJI = /(?:❤️?|💕|💗|🫶|🫂|😌|💞)/u;

function clampIntensity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.max(0, Math.min(2, Math.round(number)));
}

/**
 * 强情绪额度按「连续爆发」而不是固定第 3 段降级。
 *
 * 同一情绪连续两段强情绪后再出现强情绪就收敛一档；不同情绪交替时
 * 由场景窗口额度限制（闲聊/学习 3 段，工作/项目/通用 2 段）。
 */
function strongBurstLimit(level, emotion, scene, history) {
  if (level < 2 || !Array.isArray(history) || history.length === 0) {
    return { level, note: "" };
  }
  const recent = history
    .filter((item) => item && typeof item === "object")
    .slice(-STRONG_HISTORY_WINDOW);
  let sameRun = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const item = recent[index];
    if (item.emotion === emotion && clampIntensity(item.intensity) >= 2) sameRun += 1;
    else break;
  }
  const strongCount = recent.filter((item) => clampIntensity(item.intensity) >= 2).length;
  const quota = STRONG_QUOTA_BY_SCENE[scene] ?? 2;
  if (sameRun >= 2 || strongCount >= quota) {
    return { level: 1, note: "；连续强情绪收敛一档" };
  }
  return { level, note: "" };
}

function asText(value) {
  return String(value || "");
}

function normalizedScene(scene) {
  return SCENES.has(scene) ? scene : "neutral";
}

function hasStructuredContent(text) {
  // 行内代码只是句子里的一个词，不应把整段判成「代码/表格/步骤」而强制平稳。
  if (/```|~~~|<pre\b|<\/pre>/i.test(text)) return true;

  const lines = text.split(/\r?\n/);
  const tableLines = lines.filter((line) => /^\s*\|.*\|\s*$/.test(line));
  if (tableLines.length >= 2 || lines.some((line) => /\|/.test(line) && /^\s*\|?\s*:?-{3,}/.test(line))) {
    return true;
  }

  const numbered = lines.filter((line) => /^\s*(?:\d+[.)、]|[-*+]\s+)/.test(line));
  if (numbered.length >= 2) return true;
  const chineseOrdinals = lines.filter((line) =>
    /^\s*第[一二三四五六七八九十百零\d]+[，,、]/.test(line),
  );
  if (chineseOrdinals.length >= 2) return true;
  const chineseSteps = text.match(/第[一二三四五六七八九十\d]+步/g);
  if (chineseSteps && chineseSteps.length >= 2) return true;
  if (/(^|\n)\s*(?:步骤|流程|操作顺序)[：:]\s*\n/.test(text)) return true;

  return false;
}

function explicitEmotion(text) {
  const lower = text.toLowerCase();
  let best = null;

  for (const rule of EXPLICIT_RULES) {
    let score = 0;
    for (const [phrase, weight] of rule.phrases) {
      let cursor = 0;
      let hits = 0;
      const needle = phrase.toLowerCase();
      while (hits < 2) {
        const found = lower.indexOf(needle, cursor);
        if (found < 0) break;
        hits += 1;
        cursor = found + needle.length;
      }
      score += hits * weight;
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { emotion: rule.emotion, score };
    }
  }

  return best;
}

function punctuationEmotion(text) {
  // 单个感叹号太常见，不能直接当轻快；连续感叹号或开心表情才算。
  if (HAPPY_EMOJI.test(text) || /[!！]{2,}/.test(text)) return "cheerful";
  if (SAD_EMOJI.test(text)) return "concerned";
  if (WARM_EMOJI.test(text)) return "warm";
  if (CURIOUS_EMOJI.test(text) || /[?？]/.test(text)) return "curious";
  if (/(?:\.{3,}|…{1,2})/.test(text)) return "calm";
  return null;
}

/*
 * 中文语气词：句末的「吗/呢」是疑问，「吧/嘛」是商量或缓和，
 * 「啊/呀/哇」才带轻快。只看标点会把「先这样吧。」读成陈述，
 * 也会把「真的吗？」读成普通疑问，情绪层就丢了。
 *
 * 只取分句末尾 1 个字，避免「什么」「这么」这类词中间的字误判；
 * 同时排除「酒吧/网吧/贴吧」这类名词。
 */
const PARTICLE_RULES = [
  { emotion: "curious", weight: 2, char: "吗" },
  { emotion: "curious", weight: 1.2, char: "呢" },
  { emotion: "curious", weight: 1, char: "么", excludePrev: "这那多要怎什" },
  { emotion: "warm", weight: 2, char: "吧", soft: true, nouns: ["酒吧", "网吧", "贴吧", "书吧", "氧吧"] },
  { emotion: "warm", weight: 1.5, char: "嘛", soft: true },
  { emotion: "cheerful", weight: 1.6, char: "啊" },
  { emotion: "cheerful", weight: 1.6, char: "呀" },
  { emotion: "cheerful", weight: 2, char: "哇" },
];

const CLAUSE_SPLIT_RE = /[。！？；!?;，,、：:…\n]+/;
const TRAILING_MARKS_RE = /[\s"'”’」』）】》〉)\]}]/;

function clauseTails(text) {
  return String(text)
    .split(CLAUSE_SPLIT_RE)
    .map((clause) => clause.replace(TRAILING_MARKS_RE, "").trim())
    .filter((clause) => clause.length >= 2);
}

/**
 * 「吧/嘛」是缓和语气，不是情绪本身。
 * 工作和项目场景里本来就该平稳，不能被一个「吧」拉成温暖；
 * 闲聊和通用场景才让它生效。疑问和感叹语气词不受此限制。
 */
const SOFT_PARTICLE_SCENES = new Set(["chat", "neutral"]);

function particleEmotion(text, scene) {
  const tails = clauseTails(text);
  if (!tails.length) return null;

  const scores = new Map();
  for (const clause of tails) {
    const last = clause[clause.length - 1];
    for (const rule of PARTICLE_RULES) {
      if (last !== rule.char) continue;
      if (rule.soft && !SOFT_PARTICLE_SCENES.has(scene)) continue;
      if (rule.excludePrev && rule.excludePrev.includes(clause[clause.length - 2] || "")) continue;
      if (rule.nouns?.some((noun) => clause.endsWith(noun))) continue;
      scores.set(rule.emotion, (scores.get(rule.emotion) || 0) + rule.weight);
    }
  }
  if (!scores.size) return null;

  let best = null;
  for (const [emotion, score] of scores) {
    if (!best || score > best.score) best = { emotion, score };
  }
  return best.emotion;
}

function sceneDefault(scene) {
  if (scene === "chat" || scene === "study") return "warm";
  if (scene === "work" || scene === "project") return "calm";
  return "neutral";
}

export function detectScene(context = {}) {
  const title = asText(context?.sessionTitle || context?.title);
  const sessionPath = asText(context?.sessionPath || context?.path).replace(/\\/g, "/");
  const surface = asText(context?.surface);
  const mode = asText(context?.mode);
  const ambient = `${surface} ${mode}`;

  if (STUDY_RE.test(title) || STUDY_RE.test(sessionPath) || STUDY_RE.test(ambient)) return "study";
  if (CHAT_RE.test(title) || /(?:^|\s)(?:chat|casual|companion)(?:\s|$)/i.test(ambient)) return "chat";
  if (WORK_RE.test(title)) return "work";
  if (PROJECT_PATH_RE.test(sessionPath) || PROJECT_RE.test(title)) return "project";
  if (PROJECT_RE.test(ambient)) return "project";
  if (CHAT_PATH_RE.test(sessionPath)) return "chat";
  if (WORK_PATH_RE.test(sessionPath)) return "work";
  if (WORK_RE.test(ambient)) return "work";
  if (CHAT_RE.test(ambient)) return "chat";
  if (PROJECT_RE.test(sessionPath)) return "project";
  return "neutral";
}

export function classifyEmotion(
  text,
  { scene = "neutral", intensity = 1, index = 0, history = [] } = {},
) {
  const source = asText(text).trim();
  const safeScene = normalizedScene(scene);
  let level = clampIntensity(intensity);

  if (!source) {
    return { emotion: "neutral", intensity: 0, reason: "空文本" };
  }
  if (level === 0) {
    return { emotion: "neutral", intensity: 0, reason: "情绪增强已关闭" };
  }
  if (hasStructuredContent(source)) {
    level = Math.min(level, 1);
    return {
      emotion: "calm",
      intensity: level,
      reason: "代码、表格或步骤内容强制平稳朗读",
    };
  }

  const explicit = explicitEmotion(source);
  const particle = explicit ? null : particleEmotion(source, safeScene);
  let emotion = explicit?.emotion || particle || punctuationEmotion(source) || sceneDefault(safeScene);
  let reason = explicit
    ? `显式语义：${EMOTION_LABELS[emotion]}`
    : particle
      ? `句末语气词：${EMOTION_LABELS[emotion]}`
      : "标点、表情或场景默认";

  // 否定/危险优先：即使句子里还有「太好了」，也不能读成轻快。
  if (
    ["cheerful", "curious"].includes(emotion) &&
    /(危险|警告|禁止|不要|别删|千万|小心)/.test(source)
  ) {
    emotion = "serious";
    reason = "否定或危险表述优先";
  }

  if (/[!！]{2,}/.test(source) && ["cheerful", "serious", "concerned", "curious"].includes(emotion)) {
    if (level < 2) {
      level += 1;
      reason += "；连续感叹号提升一级";
    }
  }

  if (["work", "project"].includes(safeScene) && source.length > 240 && level > 1) {
    level -= 1;
    reason += "；长程场景自动降一档";
  }

  const limited = strongBurstLimit(level, emotion, safeScene, history);
  if (limited.level !== level) {
    level = limited.level;
    reason += limited.note;
  }

  return { emotion, intensity: level, reason };
}

/* ── 性格（persona）与即兴搞怪（quirk） ──
 *
 * 业界做法（OpenAI Advanced Voice / ElevenLabs Voice Design / 火山）都是把
 * 「长期人设」和「当下语气」分成两层，而不是把性格塞进情绪枚举里。
 * 所以这里：
 *   - persona 是一段稳定的中文人设，作为 instruction 前缀，每段重复；
 *   - quirk 是一次性的即兴语气，复用强情绪那套配额与场景黑名单；
 *   - 两者都不改台词，只影响表演。
 */

export const PERSONA_PRESETS = [
  {
    id: "calm-pro",
    label: "沉稳专业",
    instruction: "声音是一位沉稳、可靠的成年助手：语速偏稳，吐字清楚，情绪克制，不卖萌。",
  },
  {
    id: "warm-friend",
    label: "温和朋友",
    instruction: "声音是一位温和、耐心的朋友：语气自然亲近，像日常聊天，不端着，也不腻。",
  },
  {
    id: "playful-kid",
    label: "轻快小辈",
    instruction: "声音是一位轻快、有活力的年轻人：语调略高、起伏明显，愿意表达情绪，但不做作。",
  },
  {
    id: "dry-witty",
    label: "冷幽默",
    instruction: "声音是一位话少、冷幽默的人：语调平缓，偶尔一句轻描淡写的调侃，不喧哗。",
  },
  {
    id: "gentle-teacher",
    label: "耐心讲解",
    instruction: "声音是一位耐心的讲解者：节奏清楚，重点处稍作停顿，鼓励但不夸张。",
  },
];

export const PERSONA_IDS = new Set(["", ...PERSONA_PRESETS.map((item) => item.id), "custom"]);

/** 反油腻护栏：照抄 OpenAI 语音提示词的两条硬约束，中文化。 */
const PERSONA_GUARDRAILS =
  "不要过度讨好或反复道歉；不使用调情、暧昧或恋爱式表达，即使被要求也不做。";

export function personaInstruction(persona = {}) {
  const mode = String(persona?.mode || "");
  if (!mode) return "";
  if (mode === "custom") {
    const custom = String(persona?.custom || "").trim().slice(0, 160);
    if (!custom) return "";
    return `${custom}${PERSONA_GUARDRAILS}`;
  }
  const preset = PERSONA_PRESETS.find((item) => item.id === mode);
  if (!preset) return "";
  return `${preset.instruction}${PERSONA_GUARDRAILS}`;
}

export const QUIRK_MODES = ["off", "tease", "cute"];

const QUIRK_LABELS = { off: "不搞怪", tease: "轻调侃", cute: "小撒娇" };
const QUIRK_DIRECTIONS = {
  tease: "可以在句首或句尾加一句轻描淡写的调侃，不拿对方本人、外貌、能力或失败开玩笑。",
  cute: "可以带一点点撒娇的尾音，但只对事不对人，不黏人、不重复。",
};

/**
 * 这一段要不要真的搞怪。
 *
 * 公开研究（Not All Jokes Land, 2025）的结论是「让模型自己判断玩笑合不合适
 * 经常判错」，所以这里用规则 + 配额兜底：
 *   - work / project 场景直接不搞怪；
 *   - 命中严肃或关切情绪时不搞怪；
 *   - 每 4 段最多 1 次，第 1 段不放行。
 */
export function quirkFor({
  mode = "off",
  scene = "neutral",
  emotion = "neutral",
  index = 0,
  intensity = 1,
} = {}) {
  const safeMode = QUIRK_MODES.includes(mode) ? mode : "off";
  if (safeMode === "off") return { mode: "off", instruction: "", reason: "未开启" };
  if (!["chat", "neutral", "study"].includes(normalizedScene(scene))) {
    return { mode: "off", instruction: "", reason: "工作或项目场景不搞怪" };
  }
  if (["serious", "concerned"].includes(emotion)) {
    return { mode: "off", instruction: "", reason: "严肃或关切时不搞怪" };
  }
  if (clampIntensity(intensity) === 0) {
    return { mode: "off", instruction: "", reason: "情绪增强已关闭" };
  }
  if (index < 1 || index % 4 !== 1) {
    return { mode: "off", instruction: "", reason: "本轮配额未到" };
  }
  return {
    mode: safeMode,
    instruction: QUIRK_DIRECTIONS[safeMode],
    label: QUIRK_LABELS[safeMode],
    reason: "按配额放行",
  };
}

export function buildStyleInstruction({
  scene = "neutral",
  emotion = "neutral",
  intensity = 1,
  emphasis = false,
  pauseAfterMs = 0,
  persona = null,
  quirk = null,
} = {}) {
  const safeScene = normalizedScene(scene);
  const safeEmotion = EMOTIONS.includes(emotion) ? emotion : "neutral";
  const level = clampIntensity(intensity);
  const pause = Math.max(0, Math.round(Number(pauseAfterMs) || 0));
  const personaText = persona ? personaInstruction(persona) : "";
  const quirkText = quirk?.instruction ? quirk.instruction : "";

  if (level === 0) {
    const base = `场景：${SCENE_LABELS[safeScene]}。不添加情绪表演，按标点自然朗读。`;
    return [personaText, base].filter(Boolean).join("");
  }

  const stress = emphasis
    ? "重读加粗部分，但不要夸张。"
    : "按自然语气朗读，无需刻意强调。";
  const body = `场景：${SCENE_LABELS[safeScene]}，${SCENE_DIRECTIONS[safeScene]}。本段情绪：${EMOTION_LABELS[safeEmotion]}，强度 ${level}/2，${EMOTION_DIRECTIONS[safeEmotion]}。${quirkText}${stress}段末停顿约 ${pause} 毫秒。`;
  return [personaText, body].filter(Boolean).join("");
}

export function emotionParamFor(serviceId, emotion) {
  if (serviceId !== "vr-minimax") return null;

  const allowed = new Set([
    "happy",
    "sad",
    "angry",
    "fearful",
    "disgusted",
    "surprised",
    "calm",
    "fluent",
    "whisper",
  ]);
  if (allowed.has(emotion)) return emotion;

  const mapping = {
    neutral: "fluent",
    warm: "calm",
    cheerful: "happy",
    serious: "calm",
    concerned: "sad",
    curious: "surprised",
    calm: "calm",
  };
  return mapping[emotion] || null;
}

export function capabilityForService(serviceId) {
  const mapping = {
    "vr-openai-realtime": "instruction",
    "vr-mimo": "instruction",
    "vr-step": "instruction",
    "vr-minimax": "emotion",
    // Azure 目前只用到 prosody 语速；没有实现 mstts:express-as 的稳定风格映射，
    // 因此不宣称具备情绪能力，避免 UI 显示“支持 SSML 情绪”而实际静默丢弃。
    "vr-azure": "none",
  };
  return mapping[serviceId] || "none";
}

function instructionClauses(value) {
  return asText(value)
    .split(/[\n。；;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function clauseKey(value) {
  return asText(value)
    .replace(/[\s，,。；;：:！!？?、]+/g, "")
    .toLowerCase();
}

export function applyEmotionToInstruction(baseInstruction, style) {
  const base = asText(baseInstruction).trim();
  const extra = asText(style?.instruction || style).trim();

  if (!base) return extra;
  if (!extra) return base;

  const baseKey = clauseKey(base);
  const extraKey = clauseKey(extra);
  if (baseKey === extraKey || baseKey.includes(extraKey)) return base;
  if (extraKey.includes(baseKey)) return extra;

  const known = new Set(instructionClauses(base).map(clauseKey));
  const additions = instructionClauses(extra).filter((part) => {
    const key = clauseKey(part);
    return key && !known.has(key) && !baseKey.includes(key);
  });

  if (!additions.length) return base;
  return `${base} ${additions.join("；")}`;
}
