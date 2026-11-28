/**
 * 多段语音合成的并发执行器。
 *
 * 宿主给消息按钮工具的超时是 30 秒，串行逐段合成长回复必然超时；
 * 这里用固定大小的工作池并发合成，再按原顺序做字节预算截断。
 */

const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 6;
const DEFAULT_BUDGET_BYTES = 7 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 20000;
// 预算用到九成就不再启动新段，给已经在飞的请求留出余量。
const SOFT_BUDGET_RATIO = 0.9;
// deadline 到点后给在飞请求的宽限；超过仍不返回就丢弃它们，保证整体不超宿主 30 秒。
const DEADLINE_GRACE_MS = 3000;

const FAILED = Symbol("failed");

/**
 * 单段合成的超时与重试。
 *
 * 生成式 TTS 的延迟波动很大：同一段 180 字文字，实测 9 秒和 35 秒都出现过。
 * 所以单段必须有独立的超时，否则一个慢请求会占着并发位一直到整轮 deadline。
 *
 * 只对「可能自己好起来」的错误重试一次：超时、429、5xx。
 * 401/403/400 重试也没用，只会把 30 秒预算耗光。
 */
const DEFAULT_CHUNK_TIMEOUT_MS = 22000;
const RETRY_BACKOFF_MS = 400;

function isRetryable(error) {
  const message = String(error?.message || error || "");
  if (/HTTP\s*429|HTTP\s*5\d\d/.test(message)) return true;
  if (/超时|timeout|timed out|aborted/i.test(message)) return true;
  if (/音频数据过小|音频为空|empty audio|audio too small/i.test(message)) return true;
  return error?.name === "AbortError";
}

function withTimeout(promise, timeoutMs, label) {
  if (!(timeoutMs > 0)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} 超时（${Math.round(timeoutMs / 1000)} 秒）。`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function positiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

/** 音频字节数；无效结果返回 -1，由调用方按单段失败处理。 */
function byteLengthOf(part) {
  const bytes = part?.bytes;
  if (!bytes) return -1;
  if (typeof bytes.byteLength === "number") return bytes.byteLength;
  if (typeof bytes.length === "number") return bytes.length;
  return -1;
}

/**
 * 并发合成多段文本，并在字节预算内按顺序截断。
 *
 * `spoken` 是实际返回的段数，`total` 是传入的段数；`failures` 记录失败的段。
 * `truncated` 表示有段因为预算或时间没被纳入结果。
 *
 * @param {string[]} chunks 已切好的文本段
 * @param {(chunk: string) => Promise<{bytes: Uint8Array, mime: string, format: string}>} synthesizeOne
 * @param {{ concurrency?: number, batchSize?: number, budgetBytes?: number, deadlineMs?: number, now?: () => number, signal?: AbortSignal }} [options]
 *        `batchSize` 是分批并发：一批做完再开下一批，而不是池子一空就立刻补满。
 *        生成式 TTS 的延迟波动很大（实测同一段文字 9s 到 35s 都有），
 *        分批能避免「一批慢请求把整轮拖死」，也天然压低并发峰值。
 * @returns {Promise<{ parts: Array<{bytes, mime, format}>, spoken: number, total: number, truncated: boolean, elapsedMs: number, failures: Array<{index: number, error: Error}>, aborted: boolean }>}
 */
export async function runSpeechChunks(chunks, synthesizeOne, options = {}) {
  if (typeof synthesizeOne !== "function") {
    throw new TypeError("runSpeechChunks 需要传入合成函数 synthesizeOne。");
  }

  const list = Array.isArray(chunks) ? chunks.slice() : [];
  const total = list.length;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const startedAt = now();
  const signal = options.signal;

  const concurrency = Math.min(
    MAX_CONCURRENCY,
    Math.max(1, Math.floor(positiveNumber(options.concurrency, DEFAULT_CONCURRENCY))),
  );
  // 不传 batchSize 时退化为滚动工作池；传了就严格一批一批来。
  const batchSize = Math.max(
    1,
    Math.min(
      MAX_CONCURRENCY,
      Math.floor(positiveNumber(options.batchSize, 0)) || concurrency,
    ),
  );
  const chunkTimeoutMs = positiveNumber(options.chunkTimeoutMs, DEFAULT_CHUNK_TIMEOUT_MS);
  const retryDelayMs = positiveNumber(options.retryDelayMs, RETRY_BACKOFF_MS);

  const budgetBytes = Math.floor(positiveNumber(options.budgetBytes, DEFAULT_BUDGET_BYTES));
  const deadlineMs = positiveNumber(options.deadlineMs, DEFAULT_DEADLINE_MS);
  const softBudget = budgetBytes * SOFT_BUDGET_RATIO;

  /** 单段合成：带超时 + 一次重试，剩余时间不够就不再重试。 */
  const synthesizeWithRetry = async (index) => {
    const label = `第 ${index + 1} 段`;
    const remaining = () => deadlineMs - (now() - startedAt);
    try {
      return await withTimeout(synthesizeOne(list[index]), chunkTimeoutMs, label);
    } catch (error) {
      if (!isRetryable(error) || remaining() < chunkTimeoutMs / 2) throw error;
      await new Promise((resolve) => {
        setTimeout(resolve, retryDelayMs);
      });
      if (remaining() <= 0) throw error;
      return withTimeout(synthesizeOne(list[index]), Math.min(chunkTimeoutMs, remaining()), label);
    }
  };

  const failures = [];
  const parts = [];
  const results = new Array(total).fill(undefined);

  let nextIndex = 0;
  let commitIndex = 0;
  let committedBytes = 0;
  let resolvedBytes = 0; // 已完成段（含因顺序未轮到提交的），用于提前停止发新请求
  let running = 0;
  let truncated = false;
  let aborted = false;
  let halting = false; // 立即返回，不再等在飞请求
  let draining = false; // 不再启动新段，等在飞请求收尾
  let finished = false;
  let sealed = false;

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const finish = () => {
    if (finished) return;
    finished = true;
    resolveDone();
  };

  /**
   * 按原顺序提交：并发完成顺序与段顺序无关，必须从 commitIndex 依次放行，
   * 否则朗读会串词。失败段跳过，不占用预算。
   */
  const commitReady = () => {
    if (sealed) return;
    while (!truncated && commitIndex < total) {
      const entry = results[commitIndex];
      if (entry === undefined) return;
      if (entry === FAILED) {
        commitIndex += 1;
        continue;
      }
      if (committedBytes + entry.size > budgetBytes) {
        truncated = true;
        halting = true;
        return;
      }
      committedBytes += entry.size;
      parts.push(entry.part);
      commitIndex += 1;
    }
  };

  const maybeFinish = () => {
    if (finished) return;
    if (halting || truncated) return finish();
    if (commitIndex >= total) return finish();
    if (running === 0 && (nextIndex >= total || draining)) return finish();
  };

  const haltNow = () => {
    halting = true;
    finish();
  };

  const onAbort = () => {
    aborted = true;
    haltNow();
  };

  if (total === 0) {
    return {
      parts,
      spoken: 0,
      total,
      truncated: false,
      elapsedMs: now() - startedAt,
      failures,
      aborted: false,
    };
  }

  if (signal?.aborted) {
    return {
      parts,
      spoken: 0,
      total,
      truncated: false,
      elapsedMs: now() - startedAt,
      failures,
      aborted: true,
    };
  }

  /**
   * 滚动预取窗口（Kelivo 的 `_networkPrefetchCount = 3` 思路）。
   *
   * 始终保持最多 `batchSize` 个请求在途，**任意一段完成就立刻补下一段**，
   * 而不是等一整批全部完成。
   *
   * 为什么必须滚动：生成式 TTS 的单次延迟波动极大（同一段文字实测
   * 9s–35s 都有）。如果按批等待，一批里只要有一个慢请求，整批都得等它，
   * 后面的段全被堵住；滚动预取则是「谁先回来谁先交」，慢请求只占
   * 它自己那一个并发位，不会连累别的段。
   *
   * 顺序仍由 commitReady() 保证：按 index 依次放行，不会串词。
   */
  const runBatch = async () => {
    let active = 0;
    let wake = null;

    const pump = () => {
      if (wake) {
        const resume = wake;
        wake = null;
        resume();
      }
    };

    const startOne = () => {
      if (halting || draining) return false;
      if (nextIndex >= total) return false;
      if (now() - startedAt >= deadlineMs) {
        draining = true;
        return false;
      }
      if (committedBytes >= softBudget || resolvedBytes >= softBudget) {
        draining = true;
        return false;
      }

      const index = nextIndex;
      nextIndex += 1;
      active += 1;
      running += 1;

      synthesizeWithRetry(index)
        .then((part) => {
          const size = byteLengthOf(part);
          if (size < 0) throw new TypeError(`第 ${index + 1} 段没有返回有效的音频数据。`);
          if (halting) return;
          results[index] = { part, size };
          resolvedBytes += size;
        })
        .catch((error) => {
          if (halting) return;
          failures.push({ index, error });
          results[index] = FAILED;
        })
        .finally(() => {
          active -= 1;
          running -= 1;
          // 一段回来就立刻把能交的交出去，再补下一个。
          commitReady();
          if (nextIndex < total && (committedBytes >= softBudget || resolvedBytes >= softBudget)) draining = true;
          pump();
          maybeFinish();
        });
      return true;
    };

    // 先填满窗口。
    while (active < batchSize && startOne()) {
      /* 继续填 */
    }

    // 只要还有在途请求就等它们回来；每回来一个就补一个。
    while (active > 0) {
      await new Promise((resolve) => {
        wake = resolve;
        // 竞态保护：如果某段恰好在「检查 active」和「挂上 wake」之间完成，
        // 它的 pump() 会因为 wake 还是 null 而丢掉这次唤醒，
        // 这里补一次检查，避免整轮永远等下去。
        if (active === 0) {
          wake = null;
          resolve();
        }
      });
      while (active < batchSize && startOne()) {
        /* 继续补 */
      }
    }
  };

  runBatch()
    .catch(() => {})
    .finally(() => {
      maybeFinish();
    });

  signal?.addEventListener?.("abort", onAbort, { once: true });
  const softTimer = setTimeout(() => {
    draining = true;
    maybeFinish();
  }, deadlineMs);
  const hardTimer = setTimeout(haltNow, deadlineMs + DEADLINE_GRACE_MS);
  // 注意：这两个定时器不能 unref。它们是「整轮必须有结果」的兜底，
  // 一旦 unref，当它们是唯一挂起的句柄时事件循环会直接退出，
  // 调用方永远等不到 resolve。代价只是进程多活 deadlineMs 的时间。

  await done;
  clearTimeout(softTimer);
  clearTimeout(hardTimer);
  signal?.removeEventListener?.("abort", onAbort);
  commitReady();
  sealed = true;

  if (failures.length === total) {
    const first = failures.reduce((a, b) => (a.index <= b.index ? a : b));
    throw first.error;
  }

  // 因预算或 deadline 提前收手时，没被纳入的段也算截断。
  if (!aborted && commitIndex < total) truncated = true;

  return {
    parts,
    spoken: parts.length,
    total,
    truncated,
    elapsedMs: now() - startedAt,
    failures: failures.slice().sort((a, b) => a.index - b.index),
    aborted,
  };
}
