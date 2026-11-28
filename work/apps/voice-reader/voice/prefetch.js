/**
 * 朗读预取调度器。
 *
 * 生成式 TTS 的单段耗时波动很大（同一段 180 字，实测 9 秒到 35 秒都出现过），
 * 而播放时长基本由字数决定。所以「固定预取后 3 段」并不稳：慢的时候窗口
 * 太浅，段与段之间会出现明显空等；快的时候又白白多发请求。
 *
 * 这里改成按「还能播多久」调度：
 *   - 每段按字数估一个播放时长，播完后用真实时长校准；
 *   - 让「已就绪 + 在途」的总时长不低于目标缓冲；
 *   - 目标缓冲 = 实测平均合成耗时的 2 倍，夹在 6~24 秒；
 *   - 在途请求上限 3，避免一次把整篇发出去。
 *
 * 这个文件是唯一的实现来源：浏览器里的 `patch/speaker-icon.js` 内联了
 * 同一份逻辑，`tests/prefetch.test.mjs` 会断言两边一致，防止改漏。
 */

export const CHARS_PER_SECOND = 4.2;
export const MAX_INFLIGHT = 3;
export const MIN_BUFFER_SECONDS = 6;
export const MAX_BUFFER_SECONDS = 24;
export const INITIAL_SYNTH_MS = 4000;

export function estimateSeconds(text) {
  return Math.max(1.2, String(text || "").length / CHARS_PER_SECOND);
}

export function targetBufferSeconds(averageSynthMs) {
  return Math.min(
    MAX_BUFFER_SECONDS,
    Math.max(MIN_BUFFER_SECONDS, (Number(averageSynthMs) || INITIAL_SYNTH_MS) / 1000 * 2),
  );
}

/** 从 from 起连续「已就绪」的段还能播多久；遇到未就绪就停。 */
export function readySecondsFrom(states, seconds, from) {
  let total = 0;
  for (let index = from; index < states.length; index += 1) {
    if (states[index] !== "ready") break;
    total += seconds[index] || 0;
  }
  return total;
}

/** 正在合成中的段，完成后预计能补上多少秒。 */
export function loadingSecondsFrom(states, seconds, from) {
  let total = 0;
  for (let index = from; index < states.length; index += 1) {
    if (states[index] === "loading") total += seconds[index] || 0;
  }
  return total;
}

/**
 * 选出这一轮应该启动的段下标。
 *
 * 纯函数：只读状态，返回要加载的下标列表，便于单测覆盖边界。
 *
 * @param {{states: string[], seconds: number[], from: number, inflight: number, averageSynthMs: number}} input
 * @returns {number[]}
 */
export function planPrefetch({ states, seconds, from, inflight, averageSynthMs }) {
  const picks = [];
  let active = Math.max(0, Number(inflight) || 0);
  const target = targetBufferSeconds(averageSynthMs);
  const total = states.length;
  let cursor = from;

  while (active < MAX_INFLIGHT && picks.length < total) {
    const buffered =
      readySecondsFrom(states, seconds, from) +
      loadingSecondsFrom(states, seconds, from) +
      picks.reduce((sum, index) => sum + (seconds[index] || 0), 0);
    if (buffered >= target) break;

    while (cursor < total && states[cursor] !== "idle") cursor += 1;
    if (cursor >= total) break;
    picks.push(cursor);
    cursor += 1;
    active += 1;
  }
  return picks;
}

/** 平滑更新平均合成耗时，避免单次抖动把缓冲目标带偏。 */
export function blendSynthMs(previous, sample) {
  const prev = Number(previous) > 0 ? Number(previous) : INITIAL_SYNTH_MS;
  const next = Number(sample) > 0 ? Number(sample) : prev;
  return prev * 0.6 + next * 0.4;
}
